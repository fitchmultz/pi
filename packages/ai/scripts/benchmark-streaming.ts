// Node 26: node --conditions=source packages/ai/scripts/benchmark-streaming.ts /path/to/baseline-checkout
// Both checkouts need the same dependencies and generated model snapshots. No provider traffic.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type * as Codex from "../src/api/openai-codex-responses.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type * as Json from "../src/utils/streaming-json.ts";

function load(root: string) {
	const require = createRequire(resolve(root, "packages/ai/src/index.ts"));
	return {
		codex: (require("./api/openai-codex-responses.ts") as typeof Codex).stream,
		Args: (require("./utils/streaming-json.ts") as typeof Json).ToolCallArgumentsStream,
	};
}

type Run = (api: ReturnType<typeof load>) => Promise<void>;
const before = load(process.argv[2]);
const after = load(resolve(import.meta.dirname, "../../.."));
assert.notEqual(before.codex, after.codex);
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
const heartbeat = new TextEncoder().encode('{"type":"heartbeat"}');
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
