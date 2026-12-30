import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { Type } from "typebox";
import { Agent } from "#pi-performance-source/packages/agent/src/agent.ts";
import { transformMessages } from "#pi-performance-source/packages/ai/src/api/transform-messages.ts";
import { estimateContextTokens } from "#pi-performance-source/packages/ai/src/utils/estimate.ts";
import { AssistantMessageEventStream, EventStream } from "#pi-performance-source/packages/ai/src/utils/event-stream.ts";
import { repairJson } from "#pi-performance-source/packages/ai/src/utils/json-parse.ts";
import {
	getCurrentTools,
	getToolStateChanges,
	toToolDeclaration,
} from "#pi-performance-source/packages/ai/src/utils/transcript.ts";
import { validateToolArguments } from "#pi-performance-source/packages/ai/src/utils/validation.ts";
import { witness } from "../proof.mjs";

const root = process.env["PI_PERF_REPO"];
const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const option = (name, fallback) => {
	const entry = args.find((arg) => arg.startsWith(`--${name}=`));
	return entry !== undefined ? entry.slice(name.length + 3) : fallback;
};
const smoke = args.includes("--smoke");
/** @param {string} name @param {number} fallback */
const integer = (name, fallback) => {
	const value = Number(option(name, String(fallback)));
	assert.ok(Number.isSafeInteger(value) && value > 0, `${name} must be a positive integer`);
	return value;
};
const size = integer("size", smoke ? 512 : 65536);
const toolCount = integer("tools", smoke ? 4 : 128);
const messageCount = integer("messages", smoke ? 12 : 3000);
const eventCount = integer("events", smoke ? 32 : 100000);
const iterations = integer("iterations", smoke ? 1 : 5);
const samples = integer("samples", smoke ? 1 : 7);
const selected = new Set(option("cases", "repair,tools,transform,estimate,validate,queue,agent").split(","));
const usage = () => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
/** @satisfies {import("@earendil-works/pi-ai").Model<"perf">} */
const model = {
	id: "perf",
	name: "perf",
	provider: "perf",
	api: "perf",
	baseUrl: "",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000000,
	maxTokens: 100000,
};
/** @import { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-ai" */
/** @param {AssistantMessage["content"]} content @param {AssistantMessage["stopReason"]} [stopReason] @returns {AssistantMessage} */
const answer = (content, stopReason = "stop") => ({
	role: "assistant",
	content,
	api: "perf",
	provider: "perf",
	model: "perf",
	usage: usage(),
	stopReason,
	timestamp: 0,
});
const text = "abcdefgh ijklmnop qrstuvwx yz".repeat(Math.ceil(size / 27)).slice(0, size);
const payload = JSON.stringify({ path: "src/test.ts", content: text });
const tools = Array.from({ length: toolCount }, (_, i) => ({
	name: `tool_${i}`,
	description: `Tool ${i}. ${"schema documentation ".repeat(30)}`,
	parameters: Type.Object(
		Object.fromEntries(
			Array.from({ length: 8 }, (_field, p) => [
				`field_${p}`,
				Type.Optional(Type.String({ description: "field documentation ".repeat(12) })),
			]),
		),
	),
	execute: async () => ({ content: [], details: {} }),
}));
const agentTools = tools.map((tool) => ({ ...tool, label: tool.name }));
const declared = tools.map(toToolDeclaration);
/** @type {Message[]} */
const history = [{ role: "system", content: "system", toolsAdded: declared, timestamp: 0 }];
for (let i = 1; i <= messageCount; i++) {
	if (i % 3 === 1) {
		history.push({ role: "user", content: text.slice(0, 1024), timestamp: i });
	} else if (i % 3 === 2) {
		history.push({
			...answer(
				[
					{ type: "thinking", thinking: "thought", thinkingSignature: "signature".repeat(16) },
					{ type: "toolCall", id: `call_${i}`, name: "tool_0", arguments: { field_0: "value" } },
				],
				"toolUse",
			),
			timestamp: i,
		});
	} else {
		history.push({
			role: "toolResult",
			toolCallId: `call_${i - 1}`,
			toolName: "tool_0",
			content: [{ type: "text", text: text.slice(0, 1024) }],
			isError: false,
			timestamp: i,
		});
	}
}
// End on a non-assistant tail to avoid synthetic orphan output in the transform measurement.
if (history.at(-1)?.role === "assistant") {
	history.push({ role: "user", content: "continue", timestamp: messageCount + 1 });
}
const validationTool = {
	name: "write",
	description: "Write a file",
	parameters: Type.Object({ path: Type.String(), content: Type.String(), offset: Type.Optional(Type.Number()) }),
};
/** @type {ToolCall} */
const validationCall = {
	type: "toolCall",
	id: "c",
	name: "write",
	arguments: { path: "file.ts", content: text, offset: null },
};
/** @type {(tool: typeof validationTool, call: ToolCall) => import("typebox").Static<typeof validationTool.parameters>} */
const validate = validateToolArguments;
assert.deepEqual(validate(validationTool, validationCall), { path: "file.ts", content: text });
/** @type {unknown} */
let sink;
/** @type {(import("@earendil-works/pi-agent-core").AgentMessage | undefined)[]} */
const replies = [];
function verifyReplies() {
	for (const last of replies) {
		assert.ok(last?.role === "assistant");
		const first = last.content[0];
		assert.ok(first?.type === "text");
		assert.equal(first.text, "ok");
	}
	replies.length = 0;
}
const cases = {
	repair: () => {
		sink = repairJson(payload.slice(0, -1));
		assert.ok(sink === payload.slice(0, -1));
	},
	tools: () => {
		const changes = getToolStateChanges(getCurrentTools(history), tools.map(toToolDeclaration));
		sink = changes;
		assert.equal(changes.toolsAdded.length + changes.toolsRemoved.length, 0);
	},
	transform: () => {
		const transformed = transformMessages(history, model);
		sink = transformed;
		assert.equal(transformed[0]?.role, "system");
	},
	estimate: () => {
		const estimate = estimateContextTokens(history);
		sink = estimate;
		assert.ok(estimate.tokens > 0);
	},
	validate: () => {
		const validated = validate(validationTool, validationCall);
		sink = validated;
		assert.ok(validated.content === text);
		assert.equal(validated.offset, undefined);
		assert.equal(validationCall.arguments["offset"], null);
	},
	queue: async () => {
		/** @type {EventStream<number, number>} */
		const stream = new EventStream(
			() => false,
			(event) => event,
		);
		for (let i = 0; i < eventCount; i++) {
			stream.push(i);
		}
		stream.end(eventCount);
		let sum = 0;
		for await (const event of stream) {
			sum += event;
		}
		assert.ok(sum === (eventCount * (eventCount - 1)) / 2);
		sink = sum;
	},
	agent: async () => {
		const agent = new Agent({
			initialState: { model, tools: agentTools, messages: history },
			streamFn: () => {
				const stream = new AssistantMessageEventStream();
				const message = answer([{ type: "text", text: "ok" }]);
				stream.push({ type: "start", partial: message });
				stream.push({ type: "text_start", contentIndex: 0, partial: message });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
				stream.push({ type: "text_end", contentIndex: 0, content: "ok", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
				return stream;
			},
		});
		let events = 0;
		agent.subscribe(() => {
			events++;
		});
		await agent.prompt("next");
		replies.push(agent.state.messages.at(-1));
		assert.ok(events >= 8);
		sink = events;
	},
};
console.log(
	JSON.stringify({
		node: process.version,
		revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
		smoke,
		size,
		toolCount,
		messageCount,
		eventCount,
		iterations,
		samples,
	}),
);
for (const [name, run] of Object.entries(cases)) {
	if (!selected.has(name)) {
		continue;
	}
	if (!smoke) {
		await run();
		verifyReplies();
	}
	const timings = [];
	for (let sample = 0; sample < samples; sample++) {
		globalThis.gc?.();
		const cpu = process.cpuUsage();
		const heap = process.memoryUsage().heapUsed;
		const started = performance.now();
		for (let i = 0; i < iterations; i++) {
			await run();
		}
		const elapsedMs = performance.now() - started;
		const cpuUsed = process.cpuUsage(cpu);
		timings.push({
			msPerOperation: elapsedMs / iterations,
			cpuMsPerOperation: (cpuUsed.user + cpuUsed.system) / 1000 / iterations,
			transientHeapDelta: process.memoryUsage().heapUsed - heap,
		});
		verifyReplies();
	}
	const sorted = timings.map((row) => row.msPerOperation).sort((a, b) => a - b);
	console.log(JSON.stringify({ case: name, medianMs: sorted[Math.floor(sorted.length / 2)], timings }));
	witness(name, { payload, declared, history, eventCount }, sink);
}
