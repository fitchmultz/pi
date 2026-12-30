import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
	closeOpenAICodexWebSocketSessions,
	stream,
} from "#pi-performance-source/packages/ai/src/api/openai-codex-responses.ts";
import { normalizeContext } from "#pi-performance-source/packages/ai/src/utils/transcript.ts";
import { witness } from "../proof.mjs";

// Exercises actual native conversion, immutable baselines, continuation comparison and socket queues. No real transport.
const smoke = process.argv.includes("--smoke");
/** @param {string} name @param {number} fallback */
const option = (name, fallback) =>
	Number(process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
const messages = option("messages", smoke ? 4 : 3000);
const bytes = option("bytes", smoke ? 128 : 1024);
const samples = option("samples", smoke ? 1 : 7);
const burst = option("burst", smoke ? 4 : 1);
for (const value of [messages, bytes, samples, burst]) {
	assert.ok(Number.isSafeInteger(value) && value > 0);
}
/** @satisfies {import("@earendil-works/pi-ai").Model<"openai-codex-responses">} */
const model = {
	id: "perf",
	name: "perf",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000000,
	maxTokens: 1000,
};
/** @type {import("@earendil-works/pi-ai").UserMessage[]} */
const history = Array.from({ length: messages }, (_, i) => ({
	role: "user",
	content: `message ${i}: ${"x".repeat(bytes)}`,
	timestamp: i + 1,
}));
const token = `aaa.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fake-benchmark-account" } })).toString("base64")}.bbb`;
/** @type {string[]} */
let sends = [];
class MockWebSocket extends EventTarget {
	static OPEN = 1;
	readyState = 1;
	constructor() {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}
	/** @param {string} data */
	send(data) {
		sends.push(data);
		const id = `resp_${sends.length}`;
		queueMicrotask(() => {
			// Non-output heartbeat events make a controlled queue backlog without changing the response input baseline.
			for (let i = 0; i < burst; i++) {
				this.dispatchEvent(
					Object.assign(new Event("message"), {
						data: JSON.stringify({ type: "response.created", response: { id } }),
					}),
				);
			}
			this.dispatchEvent(
				Object.assign(new Event("message"), {
					data: JSON.stringify({
						type: "response.completed",
						response: {
							id,
							status: "completed",
							output: [],
							usage: {
								input_tokens: 5,
								output_tokens: 0,
								total_tokens: 5,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					}),
				}),
			);
		});
	}
	close() {
		this.readyState = 3;
	}
}
Object.assign(globalThis, { WebSocket: MockWebSocket });
globalThis.fetch = async () => {
	throw new Error("network disabled in offline benchmark");
};
/** @satisfies {import("#pi-performance-source/packages/ai/src/api/openai-codex-responses.ts").OpenAICodexResponsesOptions} */
const options = {
	apiKey: token,
	sessionId: "offline-performance",
	transport: "websocket-cached",
	maxRetries: 0,
	fetch: globalThis.fetch,
};
async function run() {
	sends = [];
	closeOpenAICodexWebSocketSessions();
	/** @type {unknown} */
	let retained;
	const first = await stream(model, normalizeContext({ systemPrompt: "system", messages: history }), {
		...options,
		onPayload: (payload) => {
			retained = payload;
		},
	}).result();
	assert.equal(first.stopReason, "stop", first.errorMessage);
	// Required fork guarantee: retaining and mutating a hook's payload must not alter continuation state.
	assert.ok(typeof retained === "object" && retained !== null);
	Object.assign(retained, { instructions: "mutated after first request" });
	const second = await stream(
		model,
		normalizeContext({
			systemPrompt: "system",
			messages: [...history, first, { role: "user", content: "next", timestamp: messages + 2 }],
		}),
		options,
	).result();
	assert.equal(second.stopReason, "stop", second.errorMessage);
	closeOpenAICodexWebSocketSessions();
	return sends;
}
const rows = [];
try {
	if (!smoke) {
		await run();
	}
	for (let i = 0; i < samples; i++) {
		globalThis.gc?.();
		const cpu = process.cpuUsage();
		const heap = process.memoryUsage().heapUsed;
		const start = performance.now();
		const envelopes = await run();
		const ms = performance.now() - start;
		const cpuUsed = process.cpuUsage(cpu);
		const heapDelta = process.memoryUsage().heapUsed - heap;
		// Decode mock wire receipts outside measured time.
		assert.equal(envelopes.length, 2);
		const [first, second] = envelopes;
		assert.ok(first !== undefined && second !== undefined);
		/** @type {unknown} */
		const full = JSON.parse(first);
		/** @type {unknown} */
		const delta = JSON.parse(second);
		assert.ok(typeof full === "object" && full !== null && !("previous_response_id" in full));
		assert.ok(typeof delta === "object" && delta !== null && "input" in delta && Array.isArray(delta.input));
		assert.ok(delta.input.length === 1);
		assert.ok("previous_response_id" in delta && delta.previous_response_id === "resp_1");
		/** @type {unknown} */
		const input = delta.input[0];
		assert.ok(typeof input === "object" && input !== null && "content" in input && Array.isArray(input.content));
		/** @type {unknown} */
		const block = input.content[0];
		assert.ok(typeof block === "object" && block !== null && "text" in block && block.text === "next");
		witness("codex", { messages, bytes, burst, history }, envelopes);
		rows.push({
			msPerPair: ms,
			cpuMsPerPair: (cpuUsed.user + cpuUsed.system) / 1000,
			transientHeapDelta: heapDelta,
			firstEnvelopeChars: first.length,
			deltaEnvelopeChars: second.length,
		});
	}
} finally {
	closeOpenAICodexWebSocketSessions();
}
console.log(
	JSON.stringify({
		node: process.version,
		revision: execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: process.env["PI_PERF_REPO"],
			encoding: "utf8",
		}).trim(),
		smoke,
		messages,
		bytes,
		burst,
		samples,
		rows,
	}),
);
