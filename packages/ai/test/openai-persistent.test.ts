import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { streamSimple as azure } from "../src/api/azure-openai-responses.ts";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import { streamSimple as responses } from "../src/api/openai-responses.ts";
import { buildBaseOptions } from "../src/api/simple-options.ts";
import { persistentHistory, supportsPersistentMode } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Message, SimpleStreamOptions, TranscriptContext } from "../src/types.ts";
import { isRecoverableLength } from "../src/utils/overflow.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const user: Message = { role: "user", content: "Continue", timestamp: 0 };
const deadline = { deadline: "2026-12-14T08:33:20.123456789Z", reason: "activated" };
const answer = {
	type: "message",
	id: "msg_a",
	role: "assistant",
	phase: "final_answer",
	status: "completed",
	content: [{ type: "output_text", text: "Done", annotations: [] }],
};
const timing = [
	{ type: "reasoning_deadline", id: "rd_1", ...deadline },
	{ type: "current_time_reminder", id: "time_1", current_time: "2026-12-13T08:33:20Z" },
	{ type: "clock_call", id: "cc_1", call_id: "call_1" },
	{ type: "clock_call_output", id: "co_1", call_id: "call_1", output: "2026-12-13T08:33:20Z" },
];
const reasoning = { type: "reasoning", id: "rs_a", summary: [], encrypted_content: "exact" };
const items = [...timing, reasoning, answer];
const spacedCall = {
	type: "function_call",
	id: "fc_1",
	call_id: "read_1",
	name: "read",
	status: "completed",
	arguments: '{ "n": 1 }',
};
const experimental = { persistent: { deadline: "24h" } };
const token = `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url")}.test`;
interface Payload {
	reasoning?: Record<string, unknown>;
	tools?: { type: string }[];
	input: Record<string, unknown>[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function parsePayload(body: unknown): Payload {
	if (!isRecord(body) || !Array.isArray(body.input)) {
		throw new Error("Expected payload with input array");
	}
	const input: Record<string, unknown>[] = [];
	for (const entry of body.input) {
		if (!isRecord(entry)) {
			throw new Error("Expected payload input item");
		}
		input.push(entry);
	}
	let tools: { type: string }[] | undefined;
	if (Array.isArray(body.tools)) {
		tools = [];
		for (const entry of body.tools) {
			if (!isRecord(entry) || typeof entry.type !== "string") {
				throw new Error("Expected tool with string type");
			}
			tools.push({ ...entry, type: entry.type });
		}
	}
	let reasoningValue: Record<string, unknown> | undefined;
	if (isRecord(body.reasoning)) {
		reasoningValue = body.reasoning;
	}
	return { ...body, reasoning: reasoningValue, tools, input };
}

function streamForProvider(
	provider: "openai" | "openai-codex" | "azure",
	context: TranscriptContext,
	params: SimpleStreamOptions,
) {
	if (provider === "openai-codex") {
		return codex(getBuiltinModel(provider, "gpt-6.3-astra"), context, params);
	}
	if (provider === "azure") {
		return azure(
			{ ...getBuiltinModel(provider, "gpt-6.3-astra"), baseUrl: "https://test.openai.azure.com" },
			context,
			params,
		);
	}
	return responses(getBuiltinModel(provider, "gpt-6.3-astra"), context, params);
}

function toolResult(toolName: string, toolCallId: string): Message {
	return {
		role: "toolResult",
		toolName,
		toolCallId,
		isError: false,
		content: [{ type: "text", text: "ok" }],
		timestamp: 1,
	};
}

async function request(
	messages: Message[],
	options: SimpleStreamOptions,
	output: object[] = [answer],
	expired = false,
	provider: "openai" | "openai-codex" | "azure" = "openai",
) {
	const context = normalizeContext({ messages });
	let payload: Payload | undefined;
	const status = expired ? "incomplete" : "completed";
	const events = [
		{ type: "response.created", response: { id: "resp_1" } },
		...output.flatMap((item, output_index) =>
			["added", "done"].map((kind) => ({ type: `response.output_item.${kind}`, output_index, item })),
		),
		{
			type: `response.${status}`,
			response: {
				id: "resp_1",
				status,
				output,
				incomplete_details: expired ? { reason: "reasoning_deadline_exceeded" } : null,
			},
		},
	];
	const params: SimpleStreamOptions = {
		apiKey: provider === "openai-codex" ? token : "sk-test",
		transport: "sse",
		onPayload: (body) => {
			payload = parsePayload(body);
		},
		fetch: async () =>
			new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			}),
		...options,
	};
	const message = await streamForProvider(provider, context, params).result();
	expect(message.stopReason, message.errorMessage).not.toBe("error");
	if (!payload) {
		throw new Error("Request missing");
	}
	return { message, payload };
}

describe("Astra persistent reasoning", () => {
	async function runPreparedPersistent(provider: "openai" | "azure" | "openai-codex") {
		const signIns: boolean[] = [];
		const { payload } = await request(
			[user],
			{
				persistent: true,
				preparePersistent(signIn, transcript) {
					signIns.push(signIn);
					transcript.messages.splice(0, transcript.messages.length, {
						role: "user",
						content: "prepared",
						timestamp: 0,
					});
					return true;
				},
			},
			[answer],
			false,
			provider,
		);
		return { signIns, payload };
	}

	it.each(["openai", "azure"] as const)(
		"prepares the persistent transcript once before sending to %s",
		async (provider) => {
			const { signIns, payload } = await runPreparedPersistent(provider);
			expect(signIns).toEqual([false]);
			expect(payload.input[0]).toMatchObject({ role: "user", content: [{ text: "prepared" }] });
			expect(payload.input.at(-1)).toMatchObject({ type: "configuration_update", reasoning: { experimental } });
		},
	);

	it("prepares the persistent transcript once before sending to openai-codex", async () => {
		const { signIns, payload } = await runPreparedPersistent("openai-codex");
		expect(signIns).toEqual([false]);
		expect(payload.input[0]).toMatchObject({ role: "user", content: [{ text: "prepared" }] });
	});

	it("never sends an unsent clock and prompt withdrawn by a dispatch hook, including on full replay", async () => {
		const initial: Message = {
			role: "system",
			content: "base",
			sections: { persistent_mode: "<persistent_mode>stale</persistent_mode>" },
			toolsAdded: [{ name: "clock", description: "Client clock", parameters: Type.Object({}) }],
			timestamp: 0,
		};
		const correction: Message = {
			role: "system",
			content: "",
			sections: { persistent_mode: null },
			toolsRemoved: [{ name: "clock" }],
			timestamp: 1,
		};
		const messages = [initial, user, correction];
		const options = { apiKey: token, reasoning: "high" as const };
		const first = await request(messages, options);
		expect(first.payload.input).toEqual([
			{ role: "developer", content: "base" },
			{ role: "user", content: [{ type: "input_text", text: "Continue" }] },
		]);
		const next = await request([...messages, first.message, user], options);
		expect(next.payload.input.slice(0, 2)).toEqual(first.payload.input);
	});

	it("does not add the hosted clock to a shared sampling override", async () => {
		const tools = [{ type: "web_search" }];
		const samplingParams = { tools };
		const first = await request([user], { samplingParams, persistent: true, sessionId: "a" });
		expect(first.payload.tools).toEqual([{ type: "web_search" }, { type: "clock" }]);
		expect(tools).toEqual([{ type: "web_search" }]);
		const other = await request([user], { samplingParams, reasoning: "high", sessionId: "b" });
		expect(other.payload.tools).toEqual([{ type: "web_search" }]);
	});

	it("keeps a hosted tail without its original deadline and omits all timing on non-hosted requests", async () => {
		const first = await request([user], { persistent: true }, items);
		const tail = await request([user, first.message, user], { persistent: true }, [...timing.slice(1), answer]);
		const retained = [tail.message, user];
		expect(persistentHistory(getBuiltinModel("openai", "gpt-6.3-astra"), retained)).toBe("hosted");
		const hosted = await request(retained, { persistent: true });
		expect(hosted.payload.tools).toEqual([{ type: "clock" }]);
		expect(hosted.payload.input.slice(0, -1)).toEqual([...timing.slice(1), answer]);
		for (const options of [{ cacheWarm: true }, { apiKey: token }]) {
			const other = await request([user, first.message, ...retained], { persistent: true, ...options });
			expect(other.payload.input.some((item) => timing.some((native) => native.type === item.type))).toBe(false);
		}
	});

	it.each(["openai-codex", "openai"] as const)(
		"replays disabled-effort %s calls and refusals verbatim",
		async (provider) => {
			const options = { persistent: true, apiKey: token };
			const refusal = { ...answer, content: [{ type: "refusal", refusal: "No." }] };
			const output = [reasoning, refusal, spacedCall];
			const { message } = await request([user], options, output, false, provider);
			expect(message.providerThinkingLevel).toBe("disabled");
			const { payload } = await request(
				[user, message, toolResult("read", "read_1|fc_1")],
				options,
				[answer],
				false,
				provider,
			);
			expect(payload.input.slice(1, -1)).toEqual(output);
		},
	);

	it("uses the hosted clock without an effort and replays native activity in wire order after expiration", async () => {
		const first = await request([user], { persistent: true, reasoning: "high" }, items, true);
		expect(first.payload.reasoning).toEqual({ experimental, summary: "auto" });
		expect(first.payload.tools).toEqual([{ type: "clock" }]);
		expect(first.message).toMatchObject({
			persistent: true,
			providerThinkingLevel: "persistent",
			persistentDeadline: deadline,
			stopReason: "length",
			rawStopReason: "incomplete.reasoning_deadline_exceeded",
		});
		expect(first.message.content.map((block) => block.type)).toEqual(["thinking", "text"]);
		expect(first.message.openaiResponsesReplay).toEqual({
			contentLength: 2,
			timingItems: timing.map((item) => ({ beforeContentIndex: 0, item })),
		});
		expect(isRecoverableLength(first.message, 128000)).toBe(false);
		const next = await request([user, first.message, user], { persistent: true, renewPersistentDeadline: true });
		expect(next.payload.input.slice(1, -2)).toEqual(items);
		expect(next.payload.input.at(-1)).toEqual({ type: "configuration_update", reasoning: { experimental } });
		const renewedItems = [{ ...timing[0], reason: "updated" }, answer];
		const renewed = await request(
			[user, first.message, user],
			{ persistent: true, renewPersistentDeadline: true },
			renewedItems,
		);
		const after = await request([user, first.message, user, renewed.message, user], { persistent: true });
		expect(after.payload.input.slice(0, -1)).toEqual([...renewed.payload.input, ...renewedItems]);
		const warm = await request([user, first.message, user], { cacheWarm: true, persistent: true });
		expect(warm.payload.tools).toBeUndefined();
		expect(warm.payload.input.some((item) => item.type === "reasoning_deadline")).toBe(false);
		const summary = await request([user, first.message], { providerSummary: {} });
		expect(summary.payload.reasoning).toEqual({ experimental, summary: "auto" });
		expect(summary.payload.input.at(-1)).toEqual({ type: "compaction_trigger" });
	});

	it("keeps hosted timing and a signed image layout together on replay", async () => {
		const { message: call } = await request([user], { persistent: true }, [spacedCall]);
		const result: Message = {
			role: "toolResult",
			toolCallId: "read_1|fc_1",
			toolName: "read",
			isError: false,
			timestamp: 1,
			content: [
				{ type: "text", text: "Before" },
				{ type: "image", mimeType: "image/png", data: "YQ==" },
				{ type: "text", text: "After" },
			],
		};
		const history = [user, call, result];
		const signed = await request(history, { persistent: true }, items);
		expect(signed.message.openaiResponsesReplay).toMatchObject({
			interleavedToolOutputs: ["read_1|fc_1"],
			timingItems: timing.map((item) => ({ beforeContentIndex: 0, item })),
		});
		const next = await request([...history, signed.message, user], { persistent: true }, items);
		expect(next.payload.input.slice(0, -1)).toEqual([...signed.payload.input, ...items]);
		expect(next.message.openaiResponsesReplay?.interleavedToolOutputs).toBeUndefined();
	});

	it("anchors only hosted timing items around portable blocks and retains noncanonical argument spelling", async () => {
		const output = [timing[0], reasoning, timing[1], answer, timing[2], spacedCall, timing[3]];
		const { message } = await request([user], { persistent: true }, output);
		const anyString: unknown = expect.any(String);
		expect(message.openaiResponsesReplay).toEqual({
			contentLength: 3,
			timingItems: timing.map((item, beforeContentIndex) => ({ beforeContentIndex, item })),
			rawToolArguments: { "read_1|fc_1": { raw: spacedCall.arguments, argumentsHash: anyString } },
		});
		const result = toolResult("read", "read_1|fc_1");
		const { payload } = await request([user, message, result], { persistent: true });
		expect(payload.input.slice(1, -1)).toEqual(output);
		const block = message.content.at(-1);
		if (block?.type !== "toolCall") {
			throw new Error("Missing call");
		}
		block.arguments.n = 2;
		const edited = await request([user, message, result], { persistent: true });
		expect(edited.payload.input).toContainEqual({ ...spacedCall, arguments: '{"n":2}' });
	});

	it("keeps noncanonical arguments when a hosted continuation emits only a function call", async () => {
		const first = await request([user], { persistent: true }, items);
		const history = [user, first.message, user];
		const { message } = await request(history, { persistent: true }, [spacedCall]);
		const result = toolResult("read", "read_1|fc_1");
		const { payload } = await request([...history, message, result], { persistent: true });
		expect(payload.input.at(-2)).toEqual(spacedCall);
	});

	it("reconstructs incomplete annotated text and refusal parts without storing a second copy of their text", async () => {
		const annotations = [{ type: "file_citation", file_id: "file_1", filename: "test.md", index: 1 }];
		const item = {
			...answer,
			status: "incomplete",
			content: [
				{ type: "output_text", text: "A𠮷", annotations },
				{ type: "refusal", refusal: "No." },
			],
		};
		const first = await request([user], { persistent: true }, items);
		const history = [user, first.message, user];
		const { message } = await request(history, { persistent: true }, [reasoning, item], true);
		const anyString: unknown = expect.any(String);
		expect(message.openaiResponsesReplay).toEqual({
			contentLength: 2,
			timingItems: [],
			messages: {
				1: {
					textHash: anyString,
					status: "incomplete",
					parts: [
						{ type: "output_text", length: 3, annotations },
						{ type: "refusal", length: 3 },
					],
				},
			},
		});
		const block = message.content[1];
		if (block.type !== "text") {
			throw new Error("Missing text");
		}
		expect(block.text).toBe("A𠮷No.");
		const next = await request([...history, message, user], { persistent: true });
		expect(next.payload.input.at(-2)).toEqual(item);
		block.text = "edited";
		const edited = await request([...history, message, user], { persistent: true });
		expect(edited.payload.input.at(-2)).toEqual({
			...answer,
			content: [{ type: "output_text", text: "edited", annotations: [] }],
		});
	});

	it("uses the same encoding for a deactivated grammar tool and its result", async () => {
		const system: Message = {
			role: "system",
			content: "",
			timestamp: 0,
			toolsAdded: [
				{
					name: "query",
					description: "Query",
					parameters: Type.Object({ code: Type.String() }),
					constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /[a-z]+/" } },
				},
			],
		};
		const call = {
			type: "custom_tool_call",
			id: "ctc_1",
			call_id: "query_1",
			name: "query",
			status: "completed",
			input: "test",
		};
		const { message } = await request([system, user], { persistent: true }, [timing[0], call]);
		const result = toolResult("query", "query_1|ctc_1");
		const active = await request([system, user, message, result], { persistent: true });
		expect(active.payload.input.slice(-2)).toEqual([
			call,
			expect.objectContaining({ type: "custom_tool_call_output", call_id: "query_1" }),
		]);
		const inactive = await request([user, message, result], { persistent: true });
		expect(inactive.payload.input.slice(-2)).toMatchObject([
			{ type: "function_call", call_id: "query_1", arguments: '{"code":"test"}' },
			{ type: "function_call_output", call_id: "query_1" },
		]);
	});

	it("falls back to portable blocks on edit or provenance mismatch", async () => {
		const { message } = await request([user], { persistent: true }, items);
		for (const changed of [
			{ ...message, provider: "other" },
			{ ...message, api: "openai-codex-responses" },
			{ ...message, model: "other" },
		]) {
			const { payload } = await request([user, changed, user], { reasoning: "high" });
			expect(payload.input.some((item) => item.type === "clock_call")).toBe(false);
		}
		message.content = [{ type: "text", text: "Edited" }];
		const { payload } = await request([user, message, user], { persistent: true });
		expect(payload.input[1]).toMatchObject({ type: "message", content: [{ text: "Edited" }] });
	});

	it("disables effort on OAuth and uses an update for API keys with fixed history", async () => {
		const fixed = await request([user], { reasoning: "high" });
		expect(fixed.message).not.toHaveProperty("openaiResponsesReplay");
		const mid = await request([user, fixed.message, user], { persistent: true });
		expect(mid.payload.tools).toBeUndefined();
		expect(mid.payload.input.at(-1)).toEqual({ type: "configuration_update", reasoning: { effort: "disabled" } });
		expect(mid.message.providerThinkingLevel).toBe("disabled");
		const oauth = await request([user, fixed.message, user], { apiKey: token, persistent: true });
		expect(oauth.payload.reasoning).toEqual({ effort: "disabled", summary: "auto" });
		expect(oauth.payload.tools).toBeUndefined();
		expect(oauth.payload.input.some((item) => item.type === "configuration_update")).toBe(false);
		expect(oauth.message).toMatchObject({ persistent: true, providerThinkingLevel: "disabled" });
	});

	it("pins the Codex baseline across high → disabled → high", async () => {
		const history: Message[] = [];
		for (const persistent of [false, true, false]) {
			history.push(user);
			const { payload, message } = await request(
				history,
				persistent ? { persistent } : { reasoning: "high" },
				[answer],
				false,
				"openai-codex",
			);
			expect(payload.reasoning?.effort).toBe("high");
			expect(message.providerThinkingLevel).toBe(persistent ? "disabled" : "high");
			expect(message).not.toHaveProperty("openaiResponsesReplay");
			const changes = payload.input.filter((item) => item.type === "configuration_update");
			expect(changes).toEqual(
				["disabled", "high"]
					.slice(0, history.length >> 1)
					.map((effort) => ({ type: "configuration_update", reasoning: { effort } })),
			);
			history.push(message);
		}
		const fresh = await request([user], { persistent: true }, [answer], false, "openai-codex");
		expect(fresh.payload.reasoning?.effort).toBe("disabled");
	});

	it("gates the capability on the generated model and strips both options when warming", async () => {
		for (const provider of ["openai", "openai-codex", "cloudflare-ai-gateway", "azure"] as const) {
			expect(supportsPersistentMode(getBuiltinModel(provider, "gpt-6.3-astra")), provider).toBe(true);
		}
		expect(supportsPersistentMode(getBuiltinModel("openai", "gpt-6.2-astra"))).toBe(false);
		const options = { persistent: true, renewPersistentDeadline: true, cacheWarm: true };
		const base = buildBaseOptions(
			getBuiltinModel("openai", "gpt-6.3-astra"),
			normalizeContext({ messages: [user] }),
			options,
		);
		expect(base).not.toHaveProperty("persistent");
		expect(base).not.toHaveProperty("renewPersistentDeadline");
		const warm = await request([user], options);
		expect(warm.payload.tools).toBeUndefined();
		expect(warm.payload.input).toHaveLength(1);
		expect(warm.payload).not.toHaveProperty("reasoning.experimental");
	});
});
