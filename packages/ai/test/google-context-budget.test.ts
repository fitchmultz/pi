import type { Interactions } from "@google/genai";
import { describe, expect, it } from "vitest";
import { streamSimple as streamGoogle } from "../src/api/google-generative-ai.ts";
import { streamSimple as streamInteractions, stream as streamRawInteractions } from "../src/api/google-interactions.ts";
import { streamSimple as streamVertex } from "../src/api/google-vertex.ts";
import { clampMaxTokensToContext } from "../src/api/simple-options.ts";
import type {
	Api,
	Model,
	StreamFunction,
	SystemMessage,
	ToolResultMessage,
	TranscriptContext,
	UserMessage,
} from "../src/types.ts";
import { withoutContextUsageAnchor } from "../src/utils/estimate.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const legacy = "gemini-3.1-pro-preview";
const native = "gemini-4-neon";
const measured = 11_339;

function target<T extends Api>(api: T, id: string, provider: string): Model<T> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.invalid/v1beta",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 20_000,
		maxTokens: 8_192,
	};
}

const oldTool = { name: "old_probe", description: " old".repeat(3_000), parameters: { type: "object" } };
const newTool = { name: "new_probe", description: "Current tool.", parameters: { type: "object" } };
const start: SystemMessage = { role: "system", content: "Initial.", toolsAdded: [oldTool], timestamp: 0 };
const update: SystemMessage = {
	role: "system",
	content: "A new instruction.",
	toolsAdded: [newTool],
	toolsRemoved: [{ name: oldTool.name }],
	timestamp: 2,
};
const user: UserMessage = { role: "user", content: " cat".repeat(5_200), timestamp: 1 };
const next: UserMessage = { role: "user", content: "Continue.", timestamp: 3 };
const initial = normalizeContext({ messages: [start, user] });

type InteractionReply = {
	reason: "length" | "toolUse";
	usage: number;
	steps?: Interactions.Step[];
	thinkingTokens?: number;
};
const interactionStatus = { length: "incomplete", toolUse: "requires_action" };

async function capture<T extends Api>(
	stream: StreamFunction<T>,
	model: Model<T>,
	context: TranscriptContext,
	maxTokens?: number,
	reply?: InteractionReply,
) {
	const payloads: unknown[] = [];
	const usage = reply?.usage ?? measured;
	const output = reply?.reason === "length" ? 0 : 2;
	const reasoning = reply?.thinkingTokens ?? (reply?.steps?.some(({ type }) => type === "thought") === true ? 10 : 0);
	const event =
		model.api === "google-interactions"
			? {
					event_type: "interaction.completed",
					interaction: {
						id: "offline",
						status: reply ? interactionStatus[reply.reason] : "completed",
						steps: reply
							? (reply.steps ?? [])
							: [{ type: "model_output", content: [{ type: "text", text: "Done." }] }],
						usage: {
							total_input_tokens: usage - output - reasoning,
							total_output_tokens: output,
							total_thought_tokens: reasoning,
							total_tokens: usage,
						},
					},
				}
			: {
					candidates: [{ content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: measured - 2, candidatesTokenCount: 2, totalTokenCount: measured },
				};
	const result = await stream(model, context, {
		apiKey: "offline",
		headers: model.provider === "google-ai-ultra" ? { authorization: "Bearer offline" } : undefined,
		disableContinuation: true,
		maxTokens,
		maxRetries: 0,
		fetch: async (input, init) => {
			payloads.push(await new Request(input, init).json());
			return new Response(`data: ${JSON.stringify(event)}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	}).result();
	expect(result.stopReason, result.errorMessage).toBe(reply?.reason ?? "stop");
	expect(result.usage.totalTokens).toBe(usage);
	expect(payloads).toHaveLength(1);
	return { result, payload: payloads[0] };
}

describe("Google provider-visible tool budget", () => {
	it.each([
		["google-generative-ai", legacy],
		["google-generative-ai", native],
		["google-vertex", legacy],
		["google-vertex", native],
	] as const)("%s %s budgets only its current top-level declarations", async (api, id) => {
		const send = (context: TranscriptContext) =>
			api === "google-generative-ai"
				? capture(streamGoogle, target(api, id, "google"), context, 7_000)
				: capture(streamVertex, target(api, id, "google-vertex"), context, 7_000);
		const { result } = await send(initial);
		const { payload } = await send(normalizeContext({ messages: [start, user, result, update, next] }));
		expect(payload).toMatchObject({
			generationConfig: { maxOutputTokens: 7_000 },
			tools: [{ functionDeclarations: [{ name: newTool.name }] }],
		});
		expect(JSON.stringify(payload)).not.toContain(oldTool.name);
		expect(JSON.stringify(payload)).toContain("A new instruction.");
		// The globally replaced old schema was measured, but is no longer present in this request.
		expect(payload).toEqual(
			(await send(normalizeContext({ messages: [start, user, withoutContextUsageAnchor(result), update, next] })))
				.payload,
		);
	});

	it.each([
		["google", legacy, false],
		["google-ai-ultra", native, false],
		["google", native, true],
	] as const)("Interactions %s %s budgets the final folded request", async (provider, id, forceFold) => {
		const model = target("google-interactions", id, provider);
		const { result } = await capture(streamInteractions, model, initial);
		const { payload } = await capture(
			streamInteractions,
			model,
			normalizeContext({
				messages: [
					start,
					user,
					withoutContextUsageAnchor(result),
					// Consecutive user inputs cannot carry a system_input between them.
					...(forceFold ? [{ ...next, content: "An intervening user message." }] : []),
					update,
					next,
				],
			}),
		);
		expect(payload).toMatchObject({
			generation_config: { max_output_tokens: 8_192 },
			tools: [{ name: newTool.name }],
		});
		expect(JSON.stringify(payload)).not.toContain(oldTool.name);
	});

	it("keeps real inline declarations and ignores duplicate declarations that the wire omits", async () => {
		const model = target("google-interactions", native, "google");
		const { result } = await capture(streamInteractions, model, initial);
		const prefix = [start, user, withoutContextUsageAnchor(result)];
		const context = (system?: SystemMessage) =>
			normalizeContext({ messages: [...prefix, ...(system ? [system] : []), next] });
		const unchanged = await capture(streamInteractions, model, context());
		const duplicate = await capture(
			streamInteractions,
			model,
			context({ ...update, content: "", toolsAdded: [oldTool], toolsRemoved: undefined }),
		);
		expect(duplicate.payload).toEqual(unchanged.payload);

		const changed = context(update);
		const cap = clampMaxTokensToContext(model, changed, model.maxTokens);
		expect(cap).toBeLessThan(model.maxTokens);
		const { payload } = await capture(streamInteractions, model, changed);
		const input: unknown = expect.arrayContaining([
			expect.objectContaining({
				type: "system_input",
				added_tools: [expect.objectContaining({ name: newTool.name })],
				removed_tools: [{ type: "function", name: oldTool.name }],
			}),
		]);
		expect(payload).toMatchObject({
			generation_config: { max_output_tokens: cap },
			tools: [{ name: oldTool.name }],
			input,
		});
	});

	it("reuses measured usage with genuine inline updates after the receipt, even after an omitted attempt", async () => {
		const model = target("google-interactions", native, "google");
		const { result } = await capture(streamInteractions, model, initial);
		const context = normalizeContext({
			messages: [start, user, { ...result, stopReason: "aborted" }, result, update, next],
		});
		const { payload } = await capture(streamInteractions, model, context);
		const cap = clampMaxTokensToContext(model, context, model.maxTokens);
		expect(cap).toBeLessThan(5_000);
		const input: unknown = expect.arrayContaining([expect.objectContaining({ type: "system_input" })]);
		expect(payload).toMatchObject({
			generation_config: { max_output_tokens: cap },
			tools: [{ name: oldTool.name }],
			input,
		});
	});

	it("keeps an empty length receipt when the next declaration arrives after it", async () => {
		const model = target("google-interactions", native, "google");
		const hello: UserMessage = { ...user, content: "Hello." };
		const { result } = await capture(streamInteractions, model, normalizeContext({ messages: [start, hello] }));
		const steer = { ...update, toolsAdded: undefined, toolsRemoved: undefined };
		// Interactions sends the trailing steer as a user_input when it has no next user turn to attach to.
		const before = [start, hello, result, steer];
		const truncated = await capture(streamInteractions, model, normalizeContext({ messages: before }), undefined, {
			reason: "length",
			usage: 15_100,
		});
		expect(truncated.result.content).toEqual([]);
		expect(truncated.payload).toMatchObject({ tools: [{ name: oldTool.name }] });
		const context = normalizeContext({ messages: [...before, truncated.result, update, next] });
		const { payload } = await capture(streamInteractions, model, context);
		const cap = clampMaxTokensToContext(model, context, model.maxTokens);
		expect(cap).toBeLessThan(1_000);
		expect(payload).toMatchObject({ generation_config: { max_output_tokens: cap }, tools: [{ name: oldTool.name }] });

		// Old stored attempts can lack content and have no native replay metadata.
		const { googleInteractionsReplay: _replay, ...legacyAttempt } = truncated.result;
		Reflect.deleteProperty(legacyAttempt, "content");
		const legacyContext = normalizeContext({ messages: [...before, legacyAttempt, update, next] });
		expect((await capture(streamInteractions, model, legacyContext)).payload).toEqual(payload);
		expect((await capture(streamRawInteractions, model, legacyContext, 7_000)).payload).toMatchObject({
			generation_config: { max_output_tokens: 7_000 },
			tools: [{ name: oldTool.name }],
		});

		// Two genuine consecutive user turns cannot carry the inline change. The measured old catalog
		// then really is replaced at the head, so the empty reply must no longer constrain this request.
		const continued = [start, hello, result, { ...next, content: "First follow-up." }];
		const attempt = await capture(streamInteractions, model, normalizeContext({ messages: continued }), undefined, {
			reason: "length",
			usage: 15_100,
		});
		const folded = normalizeContext({ messages: [...continued, attempt.result, update, next] });
		expect((await capture(streamInteractions, model, folded)).payload).toMatchObject({
			generation_config: { max_output_tokens: 8_192 },
			tools: [{ name: newTool.name }],
		});
	});

	it("does not spend next-request output room on omitted thinking from a length stop", async () => {
		const model = {
			...target("google-interactions", native, "google"),
			contextWindow: 50_000,
			maxTokens: 50_000,
		};
		const prompt = normalizeContext({ messages: [user] });
		const thought = "Considered but not replayed.";
		const truncated = await capture(streamInteractions, model, prompt, undefined, {
			reason: "length",
			usage: 45_000,
			thinkingTokens: 20_000,
			steps: [{ type: "thought", summary: [{ type: "text", text: thought }] }],
		});
		expect(truncated.result.usage).toMatchObject({ input: 25_000, output: 20_000, totalTokens: 45_000 });
		const retry = normalizeContext({ messages: [...prompt.messages, truncated.result] });
		const { payload } = await capture(streamInteractions, model, retry);
		expect(payload).toMatchObject({ generation_config: { max_output_tokens: 20_904 } });
		expect(JSON.stringify(payload)).not.toContain(thought);
	});

	it("revalidates an empty length receipt when the next user input restores a folded declaration", async () => {
		const model = target("google-interactions", native, "google");
		const leading = { ...start, toolsAdded: [{ ...oldTool, description: " old".repeat(10_000) }] };
		const hello: UserMessage = { ...user, content: "Hello." };
		const { result } = await capture(streamInteractions, model, normalizeContext({ messages: [leading, hello] }));
		const before = [leading, hello, result, update];
		const truncated = await capture(streamInteractions, model, normalizeContext({ messages: before }), undefined, {
			reason: "length",
			usage: 50,
		});
		expect(truncated.result.content).toEqual([]);
		expect(truncated.payload).toMatchObject({
			generation_config: { max_output_tokens: 8_192 },
			tools: [{ name: newTool.name }],
		});

		const continued = normalizeContext({ messages: [...before, truncated.result, next] });
		const control = normalizeContext({ messages: [...before, next] });
		const { payload } = await capture(streamInteractions, model, continued);
		expect(payload).toEqual((await capture(streamInteractions, model, control)).payload);
		const cap = clampMaxTokensToContext(model, control, model.maxTokens);
		expect(cap).toBeLessThan(5_000);
		expect(payload).toMatchObject({ generation_config: { max_output_tokens: cap }, tools: [{ name: oldTool.name }] });
	});

	it.each([
		{ name: "lookup", thinking: false },
		{ name: "lookup", thinking: true },
		{ name: "tool_search", thinking: false },
	])(
		"keeps an incomplete reply's receipt for the same $name declarations (thinking: $thinking)",
		async ({ name, thinking }) => {
			const model = {
				...target("google-interactions", native, "google"),
				contextWindow: 105_000,
				maxTokens: 16_000,
			};
			const lookup = { ...newTool, name: "lookup" };
			const search = { ...newTool, name: "tool_search" };
			const leading = { ...start, toolsAdded: [lookup, search] };
			const hello = { ...user, content: "Hi." };
			const send = (messages: TranscriptContext["messages"], reply?: InteractionReply) =>
				capture(streamInteractions, model, normalizeContext({ messages }), undefined, reply);
			const first = await send([leading, hello], {
				reason: "toolUse",
				usage: 21_000,
				steps: [{ type: "function_call", name, id: "call-1", arguments: {} }],
			});
			const fulfilled: ToolResultMessage = {
				role: "toolResult",
				toolName: name,
				toolCallId: "call-1",
				content: [{ type: "text", text: "Found." }],
				isError: false,
				timestamp: first.result.timestamp,
			};
			const loaded = { ...newTool, description: " new".repeat(10_000) };
			const load: SystemMessage = {
				role: "system",
				content: "",
				toolsAdded: [loaded],
				timestamp: fulfilled.timestamp,
			};
			const before = [leading, hello, first.result, fulfilled, load];
			const truncated = await send(before, {
				reason: "length",
				usage: 100_010,
				steps: thinking ? [{ type: "thought", summary: [{ type: "text", text: "Considering." }] }] : [],
			});
			expect(truncated.result.content.map(({ type }) => type)).toEqual(thinking ? ["thinking"] : []);

			const call = { type: "function_call", name, id: fulfilled.toolCallId, arguments: {} };
			const result = { type: "function_result", name, call_id: fulfilled.toolCallId, result: fulfilled.content };
			const loadingSteps = (description: string) => {
				const declaration = { type: "function", ...loaded, description };
				return [
					{ type: "user_input", content: [{ type: "text", text: hello.content }] },
					call,
					...(name === search.name
						? [{ ...result, result: [declaration, ...fulfilled.content] }]
						: [
								result,
								{ type: "function_call", name: search.name, arguments: { query: loaded.name } },
								{ type: "function_result", name: search.name, result: [declaration] },
							]),
				];
			};
			const tools = [{ name: lookup.name }, { name: search.name, type: "tool_search" }];
			const followup = { type: "user_input", content: [{ type: "text", text: next.content }] };
			expect(truncated.payload).toMatchObject({ tools, input: loadingSteps(loaded.description) });
			for (const continued of [false, true]) {
				const messages = [...before, truncated.result, ...(continued ? [next] : [])];
				const cap = clampMaxTokensToContext(model, normalizeContext({ messages }), model.maxTokens);
				expect(cap).toBeLessThan(1_000);
				const { payload } = await send(messages);
				const input = [...loadingSteps(loaded.description), ...(continued ? [followup] : [])];
				expect(payload).toMatchObject({ tools, input });
				expect.soft(payload).toMatchObject({ generation_config: { max_output_tokens: cap } });
			}

			// A later change rewrites the same search result, so that receipt no longer
			// describes the declarations in this request.
			const replacement = { ...loaded, description: "Replacement declaration." };
			const { payload } = await send([...before, truncated.result, { ...load, toolsAdded: [replacement] }, next]);
			expect(payload).toMatchObject({
				generation_config: { max_output_tokens: model.maxTokens },
				tools,
				input: [...loadingSteps(replacement.description), followup],
			});
		},
	);
});
