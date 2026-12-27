// Node 26: node --conditions=source packages/ai/scripts/benchmark-streaming.ts /path/to/baseline-checkout
// Both checkouts need the same dependencies and generated model snapshots. No provider traffic.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type * as Gemini from "../src/api/google-generative-ai.ts";
import type * as Vertex from "../src/api/google-vertex.ts";
import type * as Codex from "../src/api/openai-codex-responses.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type * as Json from "../src/utils/streaming-json.ts";

function load(root: string) {
	const require = createRequire(resolve(root, "packages/ai/src/index.ts"));
	return {
		gemini: (require("./api/google-generative-ai.ts") as typeof Gemini).stream,
		vertex: (require("./api/google-vertex.ts") as typeof Vertex).stream,
		codex: (require("./api/openai-codex-responses.ts") as typeof Codex).stream,
		Args: (require("./utils/streaming-json.ts") as typeof Json).ToolCallArgumentsStream,
	};
}

type Run = (api: ReturnType<typeof load>) => Promise<void>;
const before = load(process.argv[2]);
const after = load(resolve(import.meta.dirname, "../../.."));
assert.notEqual(before.gemini, after.gemini);
const count = Number(process.argv[3] ?? 30);

async function benchmark(name: string, run: Run) {
	for (let i = 0; i < 4; i++) await run(i % 2 ? before : after);
	const pairs = [];
	for (let i = 0; i < count; i++) {
		const order = Math.random() < 0.5 ? [before, after] : [after, before];
		const pair = [];
		for (const api of order) {
			const cpu = process.threadCpuUsage();
			const start = performance.now();
			await run(api);
			const elapsed = performance.now() - start;
			const { user, system } = process.threadCpuUsage(cpu);
			pair[api === before ? 0 : 1] = { elapsed, mainCpu: (user + system) / 1000 };
		}
		pairs.push(pair);
	}
	console.log(JSON.stringify({ name, pairs }));
}

const sample = { edits: Array.from({ length: 32 }, (_, index) => ({
	path: `src/file${index}.ts`, oldText: `const a = ${index};\n`, newText: `const b = ${index};\n`,
})) };
const deltas = JSON.stringify(sample).match(/.{1,12}/g)!;
await benchmark("tool arguments (128 calls)", async ({ Args }) => {
	for (let i = 0; i < 128; i++) {
		const args = new Args();
		for (const delta of deltas) args.append(delta);
		assert.deepEqual(args.finish().arguments, sample);
	}
});

const gemini = getModel("google", "gemini-2.5-flash");
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const encoder = new TextEncoder();
const events = Array.from({ length: 512 }, () =>
	encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\r\n\r\n'));
const terminal = 'data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"totalTokenCount":512}}\r\n\r\n';
events.push(encoder.encode(terminal));
await benchmark("Gemini (512 deltas)", async (api) => {
	let received = 0;
	const result = await api.gemini(gemini, context, {
		apiKey: "fixture",
		fetch: async () => new Response(new ReadableStream({
			start(controller) {
				for (const frame of events) controller.enqueue(frame);
				controller.close();
			},
		}), { headers: { "content-type": "text/event-stream" } }),
		onProviderStreamEvent: () => { received++; },
	}).result();
	assert.equal(result.stopReason, "stop");
	assert.equal(received, events.length);
	assert.equal(result.usage.totalTokens, 512);
	assert.equal(result.content[0].type === "text" && result.content[0].text, "hi".repeat(512));
});

const codex = getModel("openai-codex", "gpt-6-astra");
const token = `a.${Buffer.from('{"https://api.openai.com/auth":{"chatgpt_account_id":"test","chatgpt_account_user_id":"test"}}').toString("base64url")}.b`;
const large = normalizeContext({ messages: [{ role: "user", timestamp: 1,
	content: Array.from({ length: 12000 }, (_, i) => `src/test-${i}.ts:${i}: const result = await run(${i * 37});`).join("\n"),
}] });
const completed = '{"type":"response.completed","response":{"id":"test","status":"completed"}}';
let wire: Uint8Array | undefined;
await benchmark("Codex SSE (large request)", async (api) => {
	const result = await api.codex(codex, large, {
		apiKey: token, transport: "sse",
		fetch: async (_url, init) => {
			assert(init?.body instanceof Uint8Array);
			wire ??= init.body;
			assert.deepEqual(init.body, wire);
			return new Response(`data: ${completed}\n\n`);
		},
	}).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
});

const original = globalThis.WebSocket;
let sent = 0;
const heartbeat = encoder.encode('{"type":"heartbeat"}');
class Socket extends EventTarget {
	constructor() {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}
	send() {
		sent++;
		queueMicrotask(() => {
			if (sent === 1) {
				this.dispatchEvent(new MessageEvent("message", { data: '{"type":"error","code":"previous_response_not_found"}' }));
				return;
			}
			for (let i = 0; i < 512; i++) this.dispatchEvent(new MessageEvent("message", { data: heartbeat }));
			this.dispatchEvent(new MessageEvent("message", { data: completed }));
		});
	}
	close() {}
}
Object.assign(globalThis, { WebSocket: Socket });
try {
	await benchmark("Codex WebSocket (reconnect and 512 binary frames)", async (api) => {
		sent = 0;
		let seen = 0;
		const result = await api.codex(codex, large, {
			apiKey: token, transport: "websocket", timeoutMs: 30000,
			fetch: async () => { throw new Error("unexpected fallback"); },
			onProviderStreamEvent: () => { seen++; },
		}).result();
		assert.equal(result.stopReason, "stop", result.errorMessage);
		assert.equal(sent, 2);
		assert.equal(seen, 514);
	});
} finally {
	Object.assign(globalThis, { WebSocket: original });
}

const directory = mkdtempSync(join(tmpdir(), "pi-ai-adc-"));
try {
	const filename = join(directory, "adc.json");
	writeFileSync(filename, JSON.stringify({
		type: "authorized_user", client_id: "test", client_secret: "fixture", refresh_token: "fixture",
	}));
	// google-auth-library's gaxios transport selects window.fetch when available.
	Object.assign(globalThis, { window: { fetch: async () =>
		Response.json({ access_token: "fixture", expires_in: 3600, token_type: "Bearer" }) } });
	const model = getModel("google-vertex", "gemini-3-flash-preview");
	await benchmark("Vertex (16 turns, local token endpoint)", async (api) => {
		for (let i = 0; i < 16; i++) {
			const result = await api.vertex(model, context, {
				project: "fixture", location: "global", env: { GOOGLE_APPLICATION_CREDENTIALS: filename },
				fetch: async (_url, init) => {
					assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture");
					return new Response(terminal);
				},
			}).result();
			assert.equal(result.stopReason, "stop", result.errorMessage);
		}
	});
} finally {
	Reflect.deleteProperty(globalThis, "window");
	rmSync(directory, { force: true, recursive: true });
}
