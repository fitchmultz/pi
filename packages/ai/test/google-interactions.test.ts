import type { Interactions } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GEMINI_4_NEON_ID } from "../src/api/google-catalog.ts";
import { fetchDeferred, type GoogleInteractionsOptions, stream, streamSimple } from "../src/api/google-interactions.ts";
import { resolveGoogleInteractionsThreadAnchor } from "../src/api/google-interactions-thread.ts";
import { getEffectiveCacheRetention } from "../src/cache-warming.ts";
import { getModel } from "../src/compat.ts";
import { createModels, getMidConvoToolSupport } from "../src/models.ts";
import { googleProvider } from "../src/providers/google.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type {
	AssistantMessage,
	Context,
	FetchFunction,
	Model,
	SystemMessage,
	Tool,
	ToolResultMessage,
	TranscriptContext,
	UserMessage,
} from "../src/types.ts";
import { isRecoverableLength } from "../src/utils/overflow.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model = {
	provider: "google",
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "google-interactions",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	input: ["text", "image", "audio"],
	reasoning: true,
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
	contextWindow: 1048576,
	maxTokens: 65536,
	cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
} satisfies Model<"google-interactions">;
const neonStopSequences = ["\nuser\n", "\nユーザー\n", "\n \n \n \n ", "\n\n \n\n \n\n ", "\r\r"];
const tool: Tool = {
	name: "lookup",
	description: "Look up a status",
	parameters: {
		type: "object",
		properties: { region: { type: "string", const: "west" }, verbose: { type: "boolean" } },
		required: ["region"],
	},
};
const strict = { ...tool, constrainedSampling: { type: "json_schema", strict: "prefer" } } satisfies Tool;
const searchTool = {
	name: "tool_search",
	description: "Find a tool",
	parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
} satisfies Tool;
const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const prompt = (content: UserMessage["content"]): UserMessage => ({ role: "user", content, timestamp: 1 });
const initial = prompt("initial prompt");
const next = prompt("follow-up");
const steer = { role: "system", content: "", sections: { format: "Reply in one word" }, timestamp: 2 } as const;
const toolUpdate = (update: Pick<SystemMessage, "toolsAdded" | "toolsRemoved">): SystemMessage => ({
	role: "system",
	content: "",
	timestamp: 2,
	...update,
});
const toolResult = (id = "call-1"): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: tool.name,
	isError: true,
	timestamp: 2,
	content: [
		{ type: "text", text: "Lookup failed" },
		{ type: "image", data: imageData, mimeType: "image/png" },
	],
});

type Lifecycle = Interactions.InteractionCompletedEvent["interaction"] & {
	errors?: Interactions.Interaction["errors"];
};
type CreateBody = Omit<Interactions.InteractionCreateParams.CreateModelInteractionParams, "input" | "tools"> & {
	input?: Interactions.Step[];
	tools?: Extract<Interactions.Tool, { type: "function" | "tool_search" }>[];
};
const completed = (
	id: string,
	status = "completed",
	more?: Partial<Lifecycle>,
): Interactions.InteractionCompletedEvent => ({
	event_type: "interaction.completed",
	interaction: { id, status, ...more },
});
const begin = (index: number, step: Interactions.Step): Interactions.StepStart => ({
	event_type: "step.start",
	index,
	step,
});
const delta = (index: number, update: Interactions.StepDelta["delta"]): Interactions.StepDelta => ({
	event_type: "step.delta",
	index,
	delta: update,
});
const end = (index: number): Interactions.StepStop => ({ event_type: "step.stop", index });

const billedUsage: Interactions.Usage = {
	total_input_tokens: 269,
	total_output_tokens: 44,
	total_thought_tokens: 73,
	total_tool_use_tokens: 409,
	total_tokens: 795,
};
const billedInputCost = ((269 + 409) * model.cost.input) / 1e6;
const billedOutputCost = ((44 + 73) * model.cost.output) / 1e6;

function sse(...events: Interactions.InteractionSSEEvent[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function answer(id: string, text = "answer"): Response {
	return sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text }), end(0), completed(id));
}

function toolAnswer(id: string, name = tool.name, args: Record<string, string> = { region: "west" }): Response {
	return sse(
		begin(0, { type: "function_call", name, id: "call-1", arguments: args }),
		end(0),
		completed(id, "requires_action"),
	);
}

function rejection(status: number, message: string): Response {
	return Response.json({ error: { code: status, message } }, { status });
}

function stub(...responses: Response[]) {
	const bodies: CreateBody[] = [];
	const requests: Request[] = [];
	const fetch: FetchFunction = async (input, init) => {
		const request = new Request(input, init);
		requests.push(request);
		if (request.method === "POST" && !request.url.endsWith("/cancel")) bodies.push(await request.json());
		const response = responses.shift();
		if (!response) throw new Error(`Unexpected ${request.method} ${request.url}`);
		return response;
	};
	return { bodies, requests, fetch };
}

function send(
	fetch: FetchFunction,
	messages: Context["messages"],
	options?: GoogleInteractionsOptions,
	tools = [tool],
	selected: Model<"google-interactions"> = model,
) {
	return stream(selected, normalizeContext({ systemPrompt: "initial system instruction", tools, messages }), {
		apiKey: "offline-key",
		fetch,
		sessionId: "session",
		maxRetries: 0,
		...options,
	});
}

afterEach(() => cleanupSessionResources());

describe("Google Interactions request projection", () => {
	it("omits function tools and tool choice when there are no declarations", async () => {
		const { fetch, bodies } = stub(answer("no-tools"));
		expect((await send(fetch, [initial], { toolChoice: "auto" }, []).result()).stopReason).toBe("stop");
		expect(bodies[0]).not.toHaveProperty("tools");
		expect(bodies[0].generation_config).not.toHaveProperty("tool_choice");
		expect(bodies[0].generation_config).not.toHaveProperty("stream_function_call_arguments");
	});

	it("enables stream_function_call_arguments on streaming v1beta tool turns and omits it when incompatible", async () => {
		const { fetch, bodies } = stub(
			answer("streaming-tools"),
			answer("tool-choice-none"),
			Response.json({ id: "bg-1", model: model.id, status: "queued" }),
			Response.json({ id: "bg-hook", model: model.id, status: "queued" }),
			answer("warm"),
			answer("v1-endpoint"),
		);

		expect((await send(fetch, [initial]).result()).stopReason).toBe("stop");
		expect((await send(fetch, [initial], { toolChoice: "none" }).result()).stopReason).toBe("stop");
		expect((await send(fetch, [initial], { background: true }).result()).stopReason).toBe("deferred");
		expect(
			(
				await send(fetch, [initial], {
					onPayload: (payload) => ({ ...(payload as object), background: true }),
				}).result()
			).stopReason,
		).toBe("deferred");
		expect((await send(fetch, [initial], { cacheWarm: true }).result()).stopReason).toBe("stop");
		const v1Model = { ...model, baseUrl: "https://generativelanguage.googleapis.com/v1" };
		expect(
			(
				await stream(v1Model, normalizeContext({ tools: [tool], messages: [initial] }), {
					apiKey: "offline-key",
					fetch,
					maxRetries: 0,
				}).result()
			).stopReason,
		).toBe("stop");

		expect(bodies[0].generation_config?.stream_function_call_arguments).toBe(true);
		expect(bodies[1].generation_config?.stream_function_call_arguments).toBeUndefined();
		expect(bodies[2].generation_config?.stream_function_call_arguments).toBeUndefined();
		expect(bodies[3].generation_config?.stream_function_call_arguments).toBeUndefined();
		expect(bodies[4].generation_config?.stream_function_call_arguments).toBeUndefined();
		expect(bodies[5].generation_config?.stream_function_call_arguments).toBeUndefined();
	});

	it("applies the Neon stop sequences to vendor-prefixed model IDs", async () => {
		const { fetch, bodies } = stub(answer("vendor-neon"));
		const vendorModel = { ...model, id: "vendor-gemini-4-neon" };
		const result = await streamSimple(vendorModel, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies[0].generation_config?.stop_sequences).toEqual(neonStopSequences);
	});

	it("keeps leading instructions, images, failed tool results, and inline updates in their wire positions", async () => {
		const { fetch, bodies } = stub(toolAnswer("first"), answer("second"));
		const user = prompt([
			{ type: "text", text: "Look up this image" },
			{ type: "image", mimeType: "image/png", data: imageData, width: 1, height: 1 },
		]);
		const first = await send(fetch, [user], { store: false }).result();
		const result = await send(fetch, [user, first, steer, toolResult(), next], { store: false }).result();
		expect(result.stopReason).toBe("stop");
		const image = { type: "image", mime_type: "image/png", data: imageData };
		expect(bodies[1]).toMatchObject({
			system_instruction: "initial system instruction",
			store: false,
			tools: [
				{
					type: "function",
					name: "lookup",
					parameters: { properties: { region: { type: "string", enum: ["west"] } } },
				},
			],
			input: [
				{ type: "user_input", content: [{ type: "text", text: "Look up this image" }, image] },
				{ type: "function_call", id: "call-1", name: "lookup", arguments: { region: "west" } },
				{
					type: "function_result",
					call_id: "call-1",
					is_error: true,
					result: [{ type: "text", text: "Lookup failed" }, image],
				},
				{ type: "user_input", content: [{ type: "text", text: expect.stringContaining("<system_update>") }] },
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			],
		});
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].tools?.[0]?.parameters).not.toHaveProperty("properties.region.const");
	});

	it("chains native system text, tool additions, removals and replacements before a user message", async () => {
		const { fetch, bodies } = stub(answer("first"), answer("second"), answer("third"));
		const obsolete = { ...tool, name: "obsolete" };
		const added = { ...tool, name: "fetch_page" };
		const redefined = { ...tool, description: "Look up the new status" };
		const tools = [tool, obsolete];
		const first = await send(fetch, [initial], undefined, tools).result();
		const history = [
			initial,
			first,
			{ ...steer, content: "Use the new definitions." },
			toolUpdate({ toolsRemoved: [{ name: obsolete.name }], toolsAdded: [added, redefined] }),
			{ role: "system", content: "Be precise.", timestamp: 2 } satisfies SystemMessage,
			next,
		];
		const second = await send(fetch, history, undefined, tools).result();
		const third = await send(
			fetch,
			[...history, second, toolUpdate({ toolsRemoved: [{ name: added.name }] }), prompt("Continue")],
			undefined,
			tools,
		).result();
		expect(third.stopReason).toBe("stop");
		expect(bodies[1]).toMatchObject({
			previous_interaction_id: "first",
			tools: bodies[0].tools,
			system_instruction: bodies[0].system_instruction,
			input: [
				{
					type: "system_input",
					content: [
						{
							type: "text",
							text: 'Use the new definitions.\n\nUpdated system prompt section "format":\n\nReply in one word\n\nBe precise.',
						},
					],
					added_tools: [
						{ type: "function", name: tool.name, description: redefined.description },
						{ type: "function", name: added.name },
					],
					removed_tools: [
						{ type: "function", name: obsolete.name },
						{ type: "function", name: tool.name },
					],
				},
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			],
		});
		expect(bodies[2].previous_interaction_id).toBe("second");
		expect(bodies[2].input).toEqual([
			{ type: "system_input", removed_tools: [{ type: "function", name: added.name }] },
			{ type: "user_input", content: [{ type: "text", text: "Continue" }] },
		]);
	});

	it.each([{ tools: [] }, { tools: [searchTool] }])(
		"keeps the leading tool list when compaction adds a tool (%#)",
		async ({ tools }) => {
			const { fetch, bodies } = stub(answer("compacted"));
			const result = await send(fetch, [toolUpdate({ toolsAdded: [tool] }), next], { store: false }, tools).result();
			expect(result.stopReason).toBe("stop");
			expect(bodies[0].tools?.map(({ name }) => name) ?? []).toEqual(tools.map(({ name }) => name));
			expect(bodies[0].input).toEqual([
				{ type: "system_input", added_tools: [expect.objectContaining({ type: "function", name: tool.name })] },
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			]);
		},
	);

	it.each(["tool_search", "lookup"] as const)(
		"chains mid-loop loads after %s and restores validated mode after promotion",
		async (calledTool) => {
			const { fetch, bodies } = stub(
				toolAnswer("first", calledTool, { query: "fetch a page" }),
				answer("second"),
				answer("third"),
			);
			const loaded = { ...tool, name: "fetch_page" };
			const tools = [strict, searchTool];
			const first = await send(fetch, [initial], undefined, tools).result();
			const result: ToolResultMessage = {
				...toolResult(),
				toolName: calledTool,
				content: [{ type: "text", text: "Tool lookup completed" }],
				isError: false,
			};
			const history = [initial, first, result, toolUpdate({ toolsAdded: [loaded] })];
			const second = await send(fetch, history, undefined, tools).result();
			const third = await send(fetch, [...history, second, next], undefined, tools).result();
			expect(third.stopReason).toBe("stop");
			expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "first", "second"]);
			expect(bodies.map((body) => body.generation_config?.tool_choice)).toEqual(["validated", "auto", "validated"]);
			expect(bodies[0].tools?.[1]).toEqual({ type: "tool_search", execution: "client", ...searchTool });
			expect(bodies[1].tools).toEqual(bodies[0].tools);
			expect(bodies[2].tools).toEqual(bodies[0].tools);
			expect(bodies.map((body) => body.generation_config?.stream_function_call_arguments)).toEqual([
				undefined,
				undefined,
				undefined,
			]);
			const declaration = expect.objectContaining({ type: "function", name: loaded.name });
			const searchText = { type: "text", text: "Tool lookup completed" };
			if (calledTool === "tool_search") {
				expect(bodies[1].input).toEqual([
					{ type: "function_result", call_id: "call-1", name: "tool_search", result: [declaration, searchText] },
				]);
			} else {
				const call = expect.objectContaining({
					type: "function_call",
					id: expect.stringMatching(/^pi_tool_search_/),
					name: "tool_search",
					arguments: { query: loaded.name },
					signature: "skip_thought_signature_validator",
				});
				const syntheticId = bodies[1].input?.[1]?.type === "function_call" ? bodies[1].input[1].id : undefined;
				expect(bodies[1].input).toEqual([
					{ type: "function_result", call_id: "call-1", name: "lookup", result: [searchText] },
					call,
					{ type: "function_result", call_id: syntheticId, name: "tool_search", result: [declaration] },
				]);
			}
			expect(bodies[2].input).toEqual([
				{ type: "system_input", added_tools: [declaration] },
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			]);
		},
	);

	it("announces removals of tools that were search-loaded but never declared", async () => {
		const { fetch, bodies } = stub(
			toolAnswer("first", searchTool.name, { query: tool.name }),
			answer("second"),
			answer("third"),
		);
		const tools = [searchTool];
		const first = await send(fetch, [initial], undefined, tools).result();
		const emptyResult = { ...toolResult(), toolName: searchTool.name, content: [], isError: false };
		const history = [initial, first, emptyResult, toolUpdate({ toolsAdded: [tool] })];
		const second = await send(fetch, history, undefined, tools).result();
		const third = await send(
			fetch,
			[...history, second, toolUpdate({ toolsRemoved: [{ name: tool.name }] }), next],
			undefined,
			tools,
		).result();
		expect(third.stopReason).toBe("stop");
		expect(bodies[1].input).toEqual([
			{
				type: "function_result",
				call_id: "call-1",
				name: "tool_search",
				result: [expect.objectContaining({ type: "function", name: tool.name })],
			},
		]);
		expect(bodies[2].input).toEqual([
			{
				type: "system_input",
				content: [
					{ type: "text", text: "The following tools are no longer available. Do not call them:\n- lookup" },
				],
			},
			{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
		]);
	});

	it("moves a pre-answer redefinition into the initial update without folding a later search result", async () => {
		const { fetch, bodies } = stub(toolAnswer("first", searchTool.name, { query: "fetch" }), answer("second"));
		const tools = [tool, searchTool];
		const replacement = { ...tool, description: "Updated lookup" };
		const loaded = { ...tool, name: "fetch_page" };
		const prefix = [
			initial,
			prompt("Session metadata"),
			{ ...toolUpdate({ toolsAdded: [replacement] }), content: "New lookup instructions" },
			next,
		];
		const first = await send(fetch, prefix, { store: false }, tools).result();
		const result: ToolResultMessage = {
			...toolResult(),
			toolName: searchTool.name,
			content: [{ type: "text", text: "Loaded fetch_page" }],
			isError: false,
		};
		const history = [...prefix, first, result, toolUpdate({ toolsAdded: [loaded] })];
		expect((await send(fetch, history, { store: false }, tools).result()).stopReason).toBe("stop");
		expect(bodies[1].tools).toEqual(bodies[0].tools);
		expect(bodies[0].tools?.map(({ name }) => name)).toEqual([tool.name, searchTool.name]);
		expect(bodies[0].input).toMatchObject([
			{
				type: "system_input",
				removed_tools: [{ name: tool.name }],
				added_tools: [{ name: tool.name, description: replacement.description }],
			},
			{ type: "user_input", content: [{ text: "initial prompt" }] },
			{ type: "user_input", content: [{ text: "Session metadata" }] },
			{ type: "user_input", content: [{ text: "<system_update>\nNew lookup instructions\n</system_update>" }] },
			{ type: "user_input", content: [{ text: "follow-up" }] },
		]);
		expect(bodies[1].input?.slice(0, bodies[0].input?.length)).toEqual(bodies[0].input);
		expect(bodies[1].input?.at(-1)).toMatchObject({
			type: "function_result",
			name: searchTool.name,
			result: [
				{ type: "function", name: loaded.name },
				{ type: "text", text: "Loaded fetch_page" },
			],
		});
	});

	it("retains client tool_search attachment across intervening user messages without folding top-level tools", async () => {
		const { fetch, bodies } = stub(
			sse(
				begin(0, {
					type: "function_call",
					id: "call-search",
					name: searchTool.name,
					arguments: { query: "fetch" },
				}),
				end(0),
				begin(1, { type: "function_call", id: "call-name", name: "name_session", arguments: { name: "audit" } }),
				end(1),
				completed("first", "requires_action"),
			),
			answer("second"),
			answer("third"),
		);
		const nameTool: Tool = { ...tool, name: "name_session" };
		const loaded = { ...tool, name: "fetch_page" };
		const tools = [strict, searchTool, nameTool];
		const first = await send(fetch, [initial], undefined, tools).result();
		const searchRes: ToolResultMessage = {
			...toolResult(),
			toolCallId: "call-search",
			toolName: searchTool.name,
			content: [{ type: "text", text: "Loaded fetch_page" }],
			isError: false,
		};
		const nameRes: ToolResultMessage = {
			...toolResult(),
			toolCallId: "call-name",
			toolName: nameTool.name,
			content: [{ type: "text", text: "Named session audit" }],
			isError: false,
		};
		const sessionMetadata = prompt('Session display-name metadata: {"currentName":"audit"}');
		const history = [initial, first, searchRes, nameRes, sessionMetadata, { ...steer, toolsAdded: [loaded] }];
		const second = await send(fetch, history, undefined, tools).result();
		const third = await send(fetch, [...history, second, next], undefined, tools).result();
		expect(second.stopReason).toBe("stop");
		expect(third.stopReason).toBe("stop");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "first", "second"]);
		expect(bodies[0].tools?.[1]).toEqual({ type: "tool_search", execution: "client", ...searchTool });
		expect(bodies[1].tools).toEqual(bodies[0].tools);
		expect(bodies[2].tools).toEqual(bodies[0].tools);
		expect(bodies.map((body) => body.generation_config?.tool_choice)).toEqual(["validated", "auto", "validated"]);
		const declaration = expect.objectContaining({ type: "function", name: loaded.name });
		expect(bodies[1].input).toEqual([
			{
				type: "function_result",
				call_id: "call-search",
				name: searchTool.name,
				result: [declaration, { type: "text", text: "Loaded fetch_page" }],
			},
			{
				type: "function_result",
				call_id: "call-name",
				name: nameTool.name,
				result: [{ type: "text", text: "Named session audit" }],
			},
			{
				type: "user_input",
				content: [{ type: "text", text: 'Session display-name metadata: {"currentName":"audit"}' }],
			},
			{
				type: "user_input",
				content: [{ type: "text", text: expect.stringContaining("<system_update>") }],
			},
		]);
		expect(bodies[2].input).toEqual([
			{ type: "system_input", added_tools: [declaration] },
			{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
		]);
	});

	it("folds tools instead of mutating a consumed search result twice when a later steer redefines a tool", async () => {
		const { fetch, bodies } = stub(toolAnswer("first", searchTool.name, { query: "status" }), answer("second"));
		const statusV1: Tool = { ...tool, name: "status", description: "Status v1" };
		const statusV2: Tool = { ...tool, name: "status", description: "Status v2" };
		const tools = [tool, searchTool];
		const first = await send(fetch, [initial], undefined, tools).result();
		const searchRes: ToolResultMessage = {
			...toolResult(),
			toolName: searchTool.name,
			content: [{ type: "text", text: "Loaded status" }],
			isError: false,
		};
		const failedAttempt: AssistantMessage = {
			...first,
			content: [],
			stopReason: "error",
			errorMessage: "transient failure",
			googleInteractionsReplay: undefined,
		};
		const history = [
			initial,
			first,
			searchRes,
			prompt('Session display-name metadata: {"currentName":"audit"}'),
			toolUpdate({ toolsAdded: [statusV1] }),
			failedAttempt,
			prompt("retry with updated status tool"),
			toolUpdate({ toolsAdded: [statusV2] }),
		];
		const second = await send(fetch, history, undefined, tools).result();
		expect(second.stopReason).toBe("stop");
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		const statusDecls = (bodies[1].tools ?? []).filter((t) => t.name === "status");
		expect(statusDecls).toHaveLength(1);
		expect(statusDecls[0]?.description).toBe("Status v2");
		expect(bodies[1].input?.[2]).toEqual({
			type: "function_result",
			call_id: "call-1",
			name: searchTool.name,
			result: [{ type: "text", text: "Loaded status" }],
		});
	});

	it("does not attach tool declarations to an errored or interrupted tool_search result across a user message", async () => {
		const { fetch, bodies } = stub(toolAnswer("first", searchTool.name, { query: "fetch" }), answer("second"));
		const loaded = { ...tool, name: "fetch_page" };
		const tools = [tool, searchTool];
		const first = await send(fetch, [initial], undefined, tools).result();
		// No toolResult recorded before the next user message -> transformMessages synthesizes isError: true "No result provided".
		const history = [initial, first, prompt("continue after abort"), toolUpdate({ toolsAdded: [loaded] })];
		const second = await send(fetch, history, undefined, tools).result();
		expect(second.stopReason).toBe("stop");
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].tools?.map(({ name }) => name)).toEqual([tool.name, searchTool.name, loaded.name]);
		expect(bodies[1].input?.[2]).toEqual({
			type: "function_result",
			call_id: "call-1",
			name: searchTool.name,
			result: [{ type: "text", text: "No result provided" }],
			is_error: true,
		});
	});

	it("still folds tools when a user message follows a non-search tool result before a mid-loop tool addition", async () => {
		const { fetch, bodies } = stub(toolAnswer("first", tool.name, { query: "status" }), answer("second"));
		const loaded = { ...tool, name: "fetch_page" };
		const tools = [tool, searchTool];
		const first = await send(fetch, [initial], undefined, tools).result();
		const history = [
			initial,
			first,
			toolResult(),
			prompt('Session display-name metadata: {"currentName":"audit"}'),
			toolUpdate({ toolsAdded: [loaded] }),
		];
		const second = await send(fetch, history, undefined, tools).result();
		expect(second.stopReason).toBe("stop");
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].tools?.map(({ name }) => name)).toEqual([tool.name, searchTool.name, loaded.name]);
		expect(bodies[1].input?.map(({ type }) => type)).toEqual([
			"user_input",
			"function_call",
			"function_result",
			"user_input",
		]);
	});

	it("keeps an update after unanswered function results legal and folds mid-loop additions without client search", async () => {
		const { fetch, bodies } = stub(toolAnswer("first"), answer("second"));
		const first = await send(fetch, [initial]).result();
		const loaded = { ...tool, name: "fetch_page" };
		const second = await send(fetch, [
			initial,
			first,
			toolResult(),
			{ ...steer, toolsAdded: [loaded] },
			next,
		]).result();
		expect(second.stopReason).toBe("stop");
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].tools?.map(({ name }) => name)).toEqual([tool.name, loaded.name]);
		expect(bodies[1].input?.map(({ type }) => type)).toEqual([
			"user_input",
			"function_call",
			"function_result",
			"user_input",
			"user_input",
		]);
		expect(bodies[1].input?.at(-2)).toMatchObject({
			type: "user_input",
			content: [{ type: "text", text: expect.stringContaining("<system_update>") }],
		});
	});

	it.each([
		{ name: "zero-byte text", content: [{ type: "text" as const, text: "" }], isError: false, expected: "" },
		{ name: "empty content array", content: [], isError: false, expected: "" },
		{
			name: "unpaired surrogate only",
			content: [{ type: "text" as const, text: "\uD800" }],
			isError: false,
			expected: "",
		},
		{
			name: "empty error result",
			content: [{ type: "text" as const, text: "" }],
			isError: true,
			expected: "",
		},
		{
			name: "empty text with image",
			content: [
				{ type: "text" as const, text: "" },
				{ type: "image" as const, mimeType: "image/png", data: imageData },
			],
			isError: false,
			expected: [{ type: "image", mime_type: "image/png", data: imageData }],
		},
		{
			name: "mixed empty and non-empty text blocks",
			content: [
				{ type: "text" as const, text: "a" },
				{ type: "text" as const, text: "" },
				{ type: "text" as const, text: "b" },
			],
			isError: false,
			expected: [
				{ type: "text", text: "a" },
				{ type: "text", text: "b" },
			],
		},
		{
			name: "whitespace-only text preserved verbatim",
			content: [{ type: "text" as const, text: "\n" }],
			isError: false,
			expected: [{ type: "text", text: "\n" }],
		},
	])("projects standard tool result for $name", async ({ content, isError, expected }) => {
		const { fetch, bodies } = stub(toolAnswer("first"), answer("second"));
		const first = await send(fetch, [initial], { store: false }).result();
		const emptyResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: tool.name,
			isError,
			timestamp: 2,
			content,
		};
		const result = await send(fetch, [initial, first, emptyResult], { store: false }).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies[1].input?.[2]).toEqual({
			type: "function_result",
			call_id: "call-1",
			name: tool.name,
			result: expected,
			...(isError ? { is_error: true } : {}),
		});
	});

	it.each([true, false])(
		"preserves signed native replay alongside a zero-byte tool result with store=%s",
		async (store) => {
			const signedThought: Interactions.ThoughtStep = {
				type: "thought",
				signature: "dGhvdWdodA==",
				summary: [{ type: "text", text: "Reading empty file" }],
			};
			const signedCall: Interactions.FunctionCallStep & { signature: string } = {
				type: "function_call",
				id: "call-1",
				name: tool.name,
				arguments: { region: "west" },
				signature: "Y2FsbA==",
			};
			const { fetch, bodies } = stub(
				sse(
					begin(0, signedThought),
					end(0),
					begin(1, signedCall),
					end(1),
					completed("signed-turn", "requires_action"),
				),
				answer("after-empty"),
			);
			const first = await send(fetch, [initial], { store }).result();
			expect(first.googleInteractionsReplay?.steps).toEqual([signedThought, signedCall]);
			const emptyRead: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: tool.name,
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "" }],
			};
			const second = await send(fetch, [initial, first, emptyRead], { store }).result();
			expect(second.stopReason).toBe("stop");
			const expectedToolResult = {
				type: "function_result",
				call_id: "call-1",
				name: tool.name,
				result: "",
			};
			if (store) {
				expect(bodies[1].previous_interaction_id).toBe("signed-turn");
				expect(bodies[1].input).toEqual([expectedToolResult]);
			} else {
				expect(bodies[1].previous_interaction_id).toBeUndefined();
				expect(bodies[1].input).toEqual([
					{ type: "user_input", content: [{ type: "text", text: "initial prompt" }] },
					signedThought,
					signedCall,
					expectedToolResult,
				]);
			}
		},
	);

	it("omits empty and surrogate-only text in user_input, system updates, model_output, and thought.summary while keeping thought signatures", async () => {
		const { fetch, bodies } = stub(toolAnswer("first"), answer("second"));
		const base = await send(fetch, [initial], { store: false }).result();
		const prior: AssistantMessage = {
			...base,
			googleInteractionsReplay: undefined,
			content: [
				{ type: "thinking", thinking: "\uD800", thinkingSignature: "dGhvdWdodA==" },
				{ type: "thinking", thinking: "\uD800" },
				{ type: "text", text: "\uD800" },
				{ type: "text", text: "" },
				{ type: "toolCall", id: "call-1", name: tool.name, arguments: { region: "west" } },
			],
		};
		const emptySystem = { role: "system", content: "\uD800", timestamp: 2 } as const;
		const imageOnlyUser = prompt([
			{ type: "text", text: "\uD800" },
			{ type: "image", mimeType: "image/png", data: imageData },
		]);
		const emptyResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: tool.name,
			isError: false,
			timestamp: 3,
			content: [{ type: "text", text: "" }],
		};
		const result = await send(
			fetch,
			[
				prompt(""),
				prompt([]),
				prompt([{ type: "text", text: "\uD800" }]),
				imageOnlyUser,
				prior,
				emptySystem,
				emptyResult,
			],
			{ store: false },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies[1].input).toEqual([
			{ type: "user_input", content: [{ type: "image", mime_type: "image/png", data: imageData }] },
			{ type: "thought", signature: "dGhvdWdodA==" },
			{
				type: "function_call",
				id: "call-1",
				name: tool.name,
				arguments: { region: "west" },
				signature: "skip_thought_signature_validator",
			},
			{ type: "function_result", call_id: "call-1", name: tool.name, result: "" },
		]);
		expect(bodies[1].input?.[1]).not.toHaveProperty("summary");
	});

	it.each([
		{ api: "google-generative-ai", provider: "google", id: model.id, replay: true },
		{ api: "google-vertex", provider: "google", id: model.id, replay: true },
		{ api: "google-interactions", provider: "google", id: model.id, replay: true },
		{ api: "google-generative-ai", provider: "google", id: "gemini-4-carbon", replay: false },
		{ api: "google-vertex", provider: "google-vertex", id: model.id, replay: false },
	] as const)("replays signatures from $provider/$id using $api: $replay", async ({ api, provider, id, replay }) => {
		const { fetch, bodies } = stub(toolAnswer("old"), answer("resumed"));
		const original = await send(fetch, [initial]).result();
		const prior: AssistantMessage = {
			...original,
			api,
			provider,
			model: id,
			googleInteractionsReplay: undefined,
			content: [
				{ type: "thinking", thinking: "Look up the status.", thinkingSignature: "dGhvdWdodA==" },
				{
					type: "toolCall",
					id: "call-1",
					name: "lookup",
					arguments: { region: "west" },
					thoughtSignature: "Y2FsbA==",
				},
				{ type: "text", text: "", textSignature: "ZW1wdHlUZXh0" },
				{ type: "text", text: "Checking.", textSignature: "dGV4dFNpZw==" },
			],
		};
		const result = await send(fetch, [initial, prior, toolResult()]).result();
		expect(result.stopReason).toBe("stop");
		const call = { type: "function_call", id: "call-1", name: "lookup", arguments: { region: "west" } };
		expect(bodies[1].input?.slice(1, -1)).toEqual(
			replay
				? [
						{
							type: "thought",
							signature: "dGhvdWdodA==",
							summary: [{ type: "text", text: "Look up the status." }],
						},
						{ type: "thought", signature: "Y2FsbA==" },
						call,
						{ type: "thought", signature: "ZW1wdHlUZXh0" },
						{ type: "thought", signature: "dGV4dFNpZw==" },
						{ type: "model_output", content: [{ type: "text", text: "Checking." }] },
					]
				: [
						{ ...call, signature: "skip_thought_signature_validator" },
						{ type: "model_output", content: [{ type: "text", text: "Checking." }] },
					],
		);
		expect(GEMINI_4_NEON_ID).toBe("gemini-4-neon");
	});

	it.each([
		{ id: model.id, needsSkip: true },
		{ id: "vendor-gemini-4-neon", needsSkip: true },
		{ id: "gemini-4-neon-preview", needsSkip: true },
		{ id: "gemini-3-pro", needsSkip: true },
		{ id: "gemini-2.5-flash", needsSkip: false },
	])("$id replays unsigned calls with matching result IDs", async ({ id, needsSkip }) => {
		const { fetch, bodies } = stub(toolAnswer("foreign"), answer("reply"));
		const original = await send(fetch, [initial]).result();
		const foreign: AssistantMessage = { ...original, api: "openai-responses", provider: "openai", model: "other" };
		const result = await stream(
			{ ...model, id },
			normalizeContext({ tools: [tool], messages: [initial, foreign, toolResult()] }),
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies[1].input?.slice(1)).toEqual([
			{
				type: "function_call",
				name: "lookup",
				id: "call-1",
				arguments: { region: "west" },
				...(needsSkip ? { signature: "skip_thought_signature_validator" } : {}),
			},
			{
				type: "function_result",
				call_id: "call-1",
				name: "lookup",
				is_error: true,
				result: toolResult().content.map((part) =>
					part.type === "text" ? part : { type: "image", mime_type: part.mimeType, data: part.data },
				),
			},
		]);
	});

	it("relaxes preferred strict schema on a pre-stream validation error and remembers the fallback only for that session", async () => {
		const { fetch, bodies } = stub(
			rejection(400, "VALIDATED constraint has too many states"),
			answer("first"),
			answer("second"),
			answer("third"),
		);
		const first = await send(fetch, [initial], undefined, [strict]).result();
		expect(first.stopReason).toBe("stop");
		expect(first.diagnostics).toMatchObject([
			{
				type: "google_strict_tools_fallback",
				error: { message: expect.stringContaining("VALIDATED constraint has too many states") },
				details: { reason: "strict_tool_schema_rejected" },
			},
		]);
		const second = await send(fetch, [initial], undefined, [strict]).result();
		expect(second.stopReason).toBe("stop");
		expect(second.diagnostics).toBeUndefined();
		cleanupSessionResources("session");
		expect((await send(fetch, [initial], undefined, [strict]).result()).stopReason).toBe("stop");
		expect(bodies.map((body) => body.generation_config?.tool_choice)).toEqual([
			"validated",
			"auto",
			"auto",
			"validated",
		]);
		expect(bodies[0].tools?.[0]?.parameters).toMatchObject({
			additionalProperties: false,
			required: ["region"],
		});
		expect(bodies[1].tools?.[0]?.parameters).toMatchObject({ required: ["region"] });
		expect(bodies[1].tools?.[0]?.parameters).not.toHaveProperty("additionalProperties");
	});

	it("joins the SDK path to the gateway and preserves credentials, custom headers, removal, and response capture", async () => {
		const { fetch, requests, bodies } = stub(answer("gateway"));
		const baseUrl = "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta";
		const reported: number[] = [];
		const result = await streamSimple(
			{
				...model,
				baseUrl,
				headers: {
					"cf-aig-authorization": "Bearer test-gateway-key",
					"cf-aig-skip-cache": "true",
					"x-remove-me": "default",
				},
			},
			normalizeContext({ messages: [initial] }),
			{
				fetch,
				reasoning: "xhigh",
				thinkingDisplay: "omitted",
				headers: { "x-remove-me": null },
				onResponse: ({ status }) => {
					reported.push(status);
				},
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(requests[0].url).toBe(`${baseUrl}/interactions`);
		expect(requests[0].headers.get("x-goog-api-key")).toBe("test-gateway-key");
		expect(requests[0].headers.get("cf-aig-authorization")).toBe("Bearer test-gateway-key");
		expect(requests[0].headers.get("cf-aig-skip-cache")).toBe("true");
		expect(requests[0].headers.has("x-remove-me")).toBe(false);
		expect(bodies[0].generation_config).toMatchObject({
			thinking_level: "xhigh",
			thinking_summaries: "none",
			stop_sequences: neonStopSequences,
		});
		expect(reported).toEqual([200]);
	});
});

describe("Google Interactions stored history", () => {
	it("opts out of cache writes for each hop of one turn without breaking or changing later turns", async () => {
		const { fetch, bodies } = stub(
			answer("first"),
			sse(completed("partial", "requires_continuation", { continuation_token: "more" })),
			answer("second"),
			answer("third"),
		);
		const first = await send(fetch, [initial]).result();
		const second = await send(fetch, [initial, first, next], { cacheRetention: "none" }).result();
		const third = await send(fetch, [initial, first, next, second, prompt("again")], {
			cacheRetention: "long",
		}).result();

		expect(third.responseId).toBe("third");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "first", "partial", "second"]);
		expect(bodies.map((body) => body.cache_control)).toEqual([
			undefined,
			{ mode: "off" },
			{ mode: "off" },
			undefined,
		]);
	});

	const helium = { ...model, id: "gemini-helium" };
	const thought = { type: "thought", signature: "dGhvdWdodA==" } as const;
	const call = {
		type: "function_call",
		id: "native:lookup/1",
		name: tool.name,
		arguments: { region: "west" },
		signature: "Y2FsbA==",
	} as const;
	const signedTurn = (id = "neon-call") =>
		sse(begin(0, thought), end(0), begin(1, call), end(1), completed(id, "requires_action"));
	const result = { ...toolResult(call.id), isError: false, content: [{ type: "text" as const, text: "Found" }] };

	it("hands a native tool result to the selected model and preserves the mixed signed prefix across resume and eviction", async () => {
		const { fetch, bodies } = stub(
			signedTurn(),
			answer("helium"),
			answer("helium-again"),
			rejection(404, "Expired"),
			answer("neon"),
			answer("continued"),
		);
		const first = await send(fetch, [initial]).result();
		const history = [initial, first, result];
		cleanupSessionResources();
		const second = await send(fetch, structuredClone(history), { thinkingLevel: "minimal" }, [tool], helium).result();
		expect(bodies[1]).toMatchObject({
			model: helium.id,
			generation_config: { thinking_level: "minimal" },
			previous_interaction_id: "neon-call",
			input: [{ type: "function_result", name: tool.name, call_id: call.id, result: result.content }],
		});
		expect(bodies[0].generation_config?.stop_sequences).toEqual(neonStopSequences);
		expect(bodies[1].generation_config?.stop_sequences).toBeUndefined();
		const followUp = [...history, second, next];
		cleanupSessionResources();
		const third = await send(fetch, followUp, undefined, [tool], helium).result();
		const back = [...followUp, third, prompt("Back to Neon")];
		const fourth = await send(fetch, back).result();
		const continued = await send(fetch, [...back, fourth, next]).result();
		expect(continued.stopReason).toBe("stop");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([
			undefined,
			"neon-call",
			"helium",
			"helium-again",
			undefined,
			"neon",
		]);
		expect(bodies[4].model).toBe(model.id);
		expect(bodies[4].input?.slice(1, 4)).toEqual([thought, call, ...bodies[1].input!]);
		expect(bodies[5].generation_config?.stop_sequences).toEqual(neonStopSequences);
	});

	it("keeps a later model's native call ID and continues the mixed thread after an empty incomplete turn", async () => {
		const { fetch, bodies } = stub(
			answer("neon"),
			signedTurn("helium-call"),
			rejection(404, "Expired"),
			answer("resolved"),
			sse(completed("empty", "incomplete")),
			answer("recovered"),
		);
		const first = await send(fetch, [initial]).result();
		const second = await send(fetch, [initial, first, next], undefined, [tool], helium).result();
		const history = [initial, first, next, second, result];
		const resolved = await send(fetch, history).result();
		expect(bodies[2]).toMatchObject({
			previous_interaction_id: "helium-call",
			input: [{ type: "function_result", call_id: call.id }],
		});
		const empty = await send(fetch, [...history, resolved, next]).result();
		await send(fetch, [...history, resolved, next, empty, prompt("Retry")]).result();
		expect(bodies[3].input?.slice(-3)).toEqual([thought, call, ...bodies[2].input!]);
		expect(bodies[5].previous_interaction_id).toBe("resolved");
	});

	it("uses the selected branch's source rather than a matching older target-side answer", async () => {
		const { fetch, bodies } = stub(answer("older"), answer("source"), answer("target"));
		await send(fetch, [initial]).result();
		const source = await send(fetch, [initial], undefined, [tool], helium).result();
		await send(fetch, [initial, source, next]).result();
		expect(bodies[2]).toMatchObject({ model: model.id, previous_interaction_id: "source" });
	});

	it("does not reach through an unrelated empty fallback to resurrect the previous model's ID", async () => {
		const { fetch, bodies } = stub(
			answer("old-target"),
			answer("source"),
			sse(completed("empty", "incomplete")),
			answer("reply"),
		);
		await send(fetch, [initial], undefined, [tool], helium).result();
		const source = await send(fetch, [initial]).result();
		const history = [initial, source, next];
		const empty = await send(fetch, history, { store: false }, [tool], helium).result();
		await send(fetch, [...history, empty, next], undefined, [tool], helium).result();
		expect(bodies[3].previous_interaction_id).toBeUndefined();
	});

	it.each(["unchained", "edited"] as const)(
		"does not resurrect the target's earlier handoff after a matching %s answer",
		async (kind) => {
			const { fetch, bodies } = stub(
				answer("source"),
				answer("old-target"),
				kind === "edited"
					? sse(
							begin(0, thought),
							end(0),
							begin(1, { type: "model_output", content: [{ type: "text", text: "answer" }] }),
							end(1),
							completed("other"),
						)
					: answer("other"),
				answer("continued"),
			);
			const first = await send(fetch, [initial]).result();
			const prefix = [initial, first, next];
			await send(fetch, prefix, undefined, [tool], helium).result();
			const other = await send(fetch, prefix, { store: false }, [tool], helium).result();
			if (kind === "edited") other.content = other.content.filter((block) => block.type !== "thinking");
			await send(fetch, [...prefix, other, next], undefined, [tool], helium).result();
			expect(bodies[1].previous_interaction_id).toBe("source");
			expect(bodies[3].previous_interaction_id).toBeUndefined();
			expect(bodies[3].input).toHaveLength(5);
		},
	);

	it.each<{
		change: string;
		target?: Model<"google-interactions">;
		options?: GoogleInteractionsOptions;
	}>([
		{ change: "endpoint", target: { ...helium, baseUrl: "https://other.example/v1beta" } },
		{ change: "key", options: { apiKey: "other-key" } },
		{ change: "gateway alias", options: { headers: { "CF-AIG-BYOK-Alias": "other" } } },
		{ change: "removed key header", options: { headers: { "x-goog-api-key": null } } },
		{ change: "user" },
		{ change: "assistant" },
		{ change: "native signature" },
		{ change: "source model" },
		{ change: "other API" },
		{ change: "other provider" },
		{ change: "incompatible model", target: { ...model, id: "gemini-3.8-flash" } },
		{ change: "storage disabled", options: { store: false } },
		{ change: "continuation disabled", options: { disableContinuation: true } },
	])(
		"uses only portable full input on the selected model after a change to $change",
		async ({ change, target = helium, options }) => {
			const { fetch, bodies } = stub(signedTurn(), answer("fresh"));
			const first = await send(fetch, [initial]).result();
			if (change === "assistant") first.content.push({ type: "text", text: "Edited" });
			if (change === "native signature")
				first.googleInteractionsReplay!.steps[0] = { ...thought, signature: "changed" };
			if (change === "source model") first.model = "gemini-4-carbon";
			if (change === "other API") first.api = "google-generative-ai";
			if (change === "other provider") first.provider = "other";
			const history = [change === "user" ? prompt("edited") : initial, first, result];
			await send(fetch, history, options, [tool], target).result();
			expect(bodies[1].model).toBe(target.id);
			expect(bodies[1].previous_interaction_id).toBeUndefined();
			expect(bodies[1].input?.[0].type).toBe("user_input");
			const projected = bodies[1].input?.[1];
			expect(projected).toMatchObject({ type: "function_call", signature: "skip_thought_signature_validator" });
			expect(bodies[1].input?.at(-1)).toMatchObject({
				type: "function_result",
				call_id: projected?.type === "function_call" ? projected.id : undefined,
			});
		},
	);

	it("keeps a portable prefix portable when switching again after a credential change", async () => {
		const { fetch, bodies } = stub(signedTurn(), answer("fresh"), answer("carbon"), answer("back"));
		const first = await send(fetch, [initial]).result();
		const history = [initial, first, result];
		const options = { apiKey: "other-key" };
		const second = await send(fetch, history, options, [tool], helium).result();
		const third = await send(fetch, [...history, second, next], options, [tool], {
			...model,
			id: "gemini-4-carbon",
		}).result();
		cleanupSessionResources();
		await send(fetch, [...history, second, next, third, next], options).result();
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, undefined, "fresh", "carbon"]);
	});

	it("preserves audio in a tool delta and the full replay after the stored turn expires", async () => {
		const { fetch, bodies } = stub(
			toolAnswer("recording"),
			rejection(404, "Requested entity was not found."),
			answer("replayed"),
		);
		const user = prompt([{ type: "audio", mimeType: "Audio/X-M4A", data: "bTRh" }]);
		const first = await send(fetch, [user]).result();
		const result = toolResult();
		result.content.splice(
			1,
			0,
			{ type: "audio", mimeType: "audio/webm; codecs=opus", data: "b3B1cw==" },
			{ type: "audio", mimeType: "application/octet-stream", data: "cmF3" },
			{ type: "audio", mimeType: "audio/amr", data: "YW1y" },
		);
		const replay = await send(fetch, [user, first, result]).result();
		expect(replay.responseId).toBe("replayed");
		const input = { type: "user_input", content: [{ type: "audio", mime_type: "audio/m4a", data: "bTRh" }] };
		const output = {
			type: "function_result",
			call_id: "call-1",
			name: tool.name,
			is_error: true,
			result: [
				{ type: "text", text: "Lookup failed" },
				{ type: "audio", mime_type: "audio/webm", data: "b3B1cw==" },
				{ type: "text", text: "(audio omitted: Gemini requires a specific audio MIME type)" },
				{ type: "audio", mime_type: "audio/amr", data: "YW1y" },
				{ type: "image", mime_type: "image/png", data: imageData },
			],
		};
		expect(bodies[0].input).toEqual([input]);
		expect(bodies[1].previous_interaction_id).toBe("recording");
		expect(bodies[1].input).toEqual([output]);
		expect(bodies[2].previous_interaction_id).toBeUndefined();
		expect(bodies[2].input).toEqual([input, expect.objectContaining({ type: "function_call" }), output]);
	});

	it("sends only tool results and new user input with the current request settings", async () => {
		const { fetch, bodies } = stub(toolAnswer("tool-interaction"), answer("resumed"));
		const first = await send(fetch, [initial]).result();
		const result = await send(fetch, [initial, first, steer, toolResult(), next], {
			serviceTier: "priority",
			thinkingLevel: "high",
		}).result();
		expect(result.responseId).toBe("resumed");
		expect(bodies[1]).toMatchObject({
			previous_interaction_id: "tool-interaction",
			store: true,
			system_instruction: bodies[0].system_instruction,
			tools: bodies[0].tools,
			service_tier: "priority",
			generation_config: { thinking_level: "high" },
		});
		expect(bodies[1].input?.map((step) => step.type)).toEqual(["function_result", "user_input", "user_input"]);
	});

	it.each([
		"edited assistant",
		"edited user",
		"branch retry",
		"compacted",
		"rollover",
		"cleanup",
		"credentials changed",
	])("replays the full projected steps after %s", async (change) => {
		const { fetch, bodies } = stub(answer("first"), answer("fresh"));
		const first = await send(fetch, [initial]).result();
		const messages = [initial, first, next];
		switch (change) {
			case "edited assistant":
				messages[1] = { ...first, content: [{ type: "text", text: "New assistant content" }] };
				break;
			case "edited user":
				messages[0] = prompt("edited prompt");
				break;
			case "branch retry":
				messages.splice(1);
				break;
			case "compacted":
				messages.splice(0, 2, prompt("Summary of the prior branch"));
				break;
			case "rollover":
				messages.splice(0, 2);
				break;
			case "cleanup":
				messages[1] = first.googleInteractionsReplay
					? {
							...first,
							googleInteractionsReplay: {
								contentHash: first.googleInteractionsReplay.contentHash,
								steps: first.googleInteractionsReplay.steps,
							},
						}
					: first;
				cleanupSessionResources("session");
				break;
		}
		const final = await send(
			fetch,
			messages,
			change === "credentials changed" ? { apiKey: "rotated-key" } : undefined,
		).result();
		expect(final.stopReason).toBe("stop");
		expect(bodies[1]).toMatchObject({
			store: true,
			input: [{ type: "user_input" }, ...Array.from({ length: messages.length - 1 }, () => expect.any(Object))],
		});
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		if (change === "edited assistant")
			expect(bodies[1].input?.[1]).toEqual({
				type: "model_output",
				content: [{ type: "text", text: "New assistant content" }],
			});
	});

	it("resumes previous_interaction_id from persisted replay metadata after process restart or session switch", async () => {
		const { fetch, bodies } = stub(answer("persisted-1"), answer("resumed-2"));
		const first = await send(fetch, [initial], { sessionId: "before-restart" }).result();
		expect(first.googleInteractionsReplay?.thread).toEqual({
			prefixCount: 2,
			prefixHash: expect.stringMatching(/^[0-9a-f]{64}$/),
		});

		// Simulate a process restart (in-memory threadState cleared) plus a mid-conversation system update.
		cleanupSessionResources();
		const serializedFirst = JSON.parse(JSON.stringify(first)) as AssistantMessage;
		const second = await send(fetch, [initial, serializedFirst, steer, next], {
			sessionId: "after-restart",
		}).result();
		expect(second.responseId).toBe("resumed-2");
		expect(bodies[1]).toMatchObject({
			previous_interaction_id: "persisted-1",
			store: true,
			input: [
				{
					type: "system_input",
					content: [
						{
							type: "text",
							text: 'Updated system prompt section "format":\n\nReply in one word',
						},
					],
				},
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			],
		});
	});

	it("falls back to full replay when persisted previous_interaction_id is evicted, keeps refusal across failed-fallback retries, and respects system prompt or option changes", async () => {
		const { fetch, bodies } = stub(
			answer("persisted-evicted"),
			Response.json({ error: { message: "Requested entity was not found.", code: "not_found" } }, { status: 404 }),
			rejection(500, "Internal error encountered."),
			answer("replayed-ok"),
		);
		const first = await send(fetch, [initial]).result();
		const serializedFirst = JSON.parse(JSON.stringify(first)) as AssistantMessage;
		cleanupSessionResources();

		// First attempt hits 404 on the persisted anchor, then the full-replay fallback fails with 500.
		const failed = await send(fetch, [initial, serializedFirst, next]).result();
		expect(failed.stopReason).toBe("error");
		expect(bodies[1].previous_interaction_id).toBe("persisted-evicted");
		expect(bodies[2].previous_interaction_id).toBeUndefined();
		expect(bodies[2].input?.length).toBe(3);

		// Retrying the same turn in the same session skips the rejected persisted ID without another 404.
		const recovered = await send(fetch, [initial, serializedFirst, next]).result();
		expect(recovered.responseId).toBe("replayed-ok");
		expect(bodies[3].previous_interaction_id).toBeUndefined();
		expect(bodies[3].input?.length).toBe(3);

		// Changed initial system prompt invalidates the persisted prefixHash and skips previous_interaction_id.
		cleanupSessionResources();
		const customSystemStub = stub(answer("after-sys"));
		const sysResult = await stream(
			model,
			normalizeContext({
				systemPrompt: "Different system prompt",
				messages: [initial, serializedFirst, next],
				tools: [tool],
			}),
			{ apiKey: "offline-key", sessionId: "sys-diff", maxRetries: 0, fetch: customSystemStub.fetch },
		).result();
		expect(sysResult.responseId).toBe("after-sys");
		expect(customSystemStub.bodies[0].previous_interaction_id).toBeUndefined();
		expect(customSystemStub.bodies[0].input?.length).toBe(3);

		// disableContinuation must also ignore the persisted anchor.
		const disabledStub = stub(answer("after-disabled"));
		const disabledResult = await send(disabledStub.fetch, [initial, serializedFirst, next], {
			sessionId: "disabled-cont",
			disableContinuation: true,
		}).result();
		expect(disabledResult.responseId).toBe("after-disabled");
		expect(disabledStub.bodies[0].previous_interaction_id).toBeUndefined();
		expect(disabledStub.bodies[0].input?.length).toBe(3);
	});

	it("replays the full projected steps after an incomplete response while preserving earlier branchable prefixes", async () => {
		const incompleteTurn = (id: string) =>
			sse(
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "Drafting..." } }),
				delta(0, { type: "thought_signature", signature: "dGhvdWdodA==" }),
				end(0),
				begin(1, { type: "model_output" }),
				delta(1, { type: "text", text: "Partial essay..." }),
				end(1),
				completed(id, "incomplete"),
			);
		const { fetch, bodies } = stub(
			answer("done-1", "first answer"),
			incompleteTurn("inc-2"),
			answer("fresh-3", "summary answer"),
			answer("chained-4", "final answer"),
		);
		const essayPrompt = prompt("write a long essay");
		const followUp3 = prompt("summarize instead");
		const followUp4 = prompt("one more");
		const turn1 = await send(fetch, [initial]).result();
		const turn2 = await send(fetch, [initial, turn1, essayPrompt]).result();
		expect(turn2).toMatchObject({ stopReason: "length", rawStopReason: "incomplete", responseId: "inc-2" });
		const turn3 = await send(fetch, [initial, turn1, essayPrompt, turn2, followUp3]).result();
		expect(turn3).toMatchObject({ stopReason: "stop", responseId: "fresh-3" });
		const turn4 = await send(fetch, [initial, turn1, essayPrompt, turn2, followUp3, turn3, followUp4]).result();
		expect(turn4).toMatchObject({ stopReason: "stop", responseId: "chained-4" });
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "done-1", undefined, "fresh-3"]);
		expect(bodies[2].input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "initial prompt" }] },
			{ type: "model_output", content: [{ type: "text", text: "first answer" }] },
			{ type: "user_input", content: [{ type: "text", text: "write a long essay" }] },
			{ type: "thought", summary: [{ type: "text", text: "Drafting..." }], signature: "dGhvdWdodA==" },
			{ type: "model_output", content: [{ type: "text", text: "Partial essay..." }] },
			{ type: "user_input", content: [{ type: "text", text: "summarize instead" }] },
		]);
		expect(bodies[3].input).toEqual([{ type: "user_input", content: [{ type: "text", text: "one more" }] }]);

		const branchStub = stub(answer("done-1", "first answer"), incompleteTurn("inc-2"), answer("branched-3"));
		const branchOpts = { sessionId: "branch-session" };
		const branchTurn1 = await send(branchStub.fetch, [initial], branchOpts).result();
		const branchTurn2 = await send(branchStub.fetch, [initial, branchTurn1, essayPrompt], branchOpts).result();
		expect(branchTurn2.rawStopReason).toBe("incomplete");
		const branched = await send(
			branchStub.fetch,
			[initial, branchTurn1, prompt("alternate follow-up")],
			branchOpts,
		).result();
		expect(branched.stopReason).toBe("stop");
		expect(branchStub.bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "done-1", "done-1"]);
		expect(branchStub.bodies[2].input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "alternate follow-up" }] },
		]);
	});

	it.each([
		{
			label: "HTTP 404 not found",
			makeError: () =>
				Response.json(
					{ error: { message: "Requested entity was not found.", code: "not_found" } },
					{ status: 404 },
				),
		},
		{
			label: "HTTP 400 incomplete or in-progress parent (flat JSON)",
			makeError: () =>
				Response.json(
					{
						error: {
							code: 400,
							message:
								"Cannot continue from an incomplete or in-progress interaction. previous_interaction_id must point to a completed interaction.",
							status: "INVALID_ARGUMENT",
						},
					},
					{ status: 400 },
				),
		},
		{
			label: "HTTP 400 incomplete or in-progress parent (array-wrapped JSON)",
			makeError: () =>
				Response.json(
					[
						{
							error: {
								code: 400,
								message:
									"Cannot continue from an incomplete or in-progress interaction. previous_interaction_id must point to a completed interaction.",
								status: "INVALID_ARGUMENT",
							},
						},
					],
					{ status: 400, statusText: "Bad Request" },
				),
		},
		{
			label: "HTTP 400 Vertex previous interaction ID not found",
			makeError: () =>
				Response.json(
					{ error: { code: 400, message: "Previous Interaction ID not found", status: "INVALID_ARGUMENT" } },
					{ status: 400 },
				),
		},
	])("evicts a rejected stored interaction and retries once pre-output on $label", async ({ makeError }) => {
		const { fetch, bodies } = stub(answer("expired"), makeError(), answer("replacement"), answer("continued"));
		const first = await send(fetch, [initial]).result();
		const second = await send(fetch, [initial, first, next]).result();
		const third = await send(fetch, [initial, first, next, second, prompt("again")]).result();
		expect(third.stopReason).toBe("stop");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([
			undefined,
			"expired",
			undefined,
			"replacement",
		]);
		expect(bodies[2].input?.map((step) => step.type)).toEqual(["user_input", "model_output", "user_input"]);
	});

	it.each([
		{ status: 500, message: "Internal error encountered." },
		{ status: 400, message: "Request contains an invalid argument." },
	])(
		"keeps threadState evicted when the invalid-parent fallback replay fails with HTTP $status",
		async ({ status, message }) => {
			const invalidParent = () =>
				rejection(
					400,
					"Cannot continue from an incomplete or in-progress interaction. previous_interaction_id must point to a completed interaction.",
				);
			const { fetch, bodies } = stub(
				answer("poisoned"),
				invalidParent(),
				rejection(status, message),
				answer("recovered"),
				answer("chained"),
			);
			const first = await send(fetch, [initial]).result();
			const failedReplay = await send(fetch, [initial, first, next]).result();
			expect(failedReplay).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringContaining(message),
			});
			const recovered = await send(fetch, [initial, first, next]).result();
			expect(recovered).toMatchObject({ stopReason: "stop", responseId: "recovered" });
			const chained = await send(fetch, [initial, first, next, recovered, prompt("after recovery")]).result();
			expect(chained).toMatchObject({ stopReason: "stop", responseId: "chained" });
			expect(bodies.map((body) => body.previous_interaction_id)).toEqual([
				undefined,
				"poisoned",
				undefined,
				undefined,
				"recovered",
			]);
		},
	);

	it("reports a generic HTTP 400 from a stored interaction without replaying the transcript", async () => {
		const { fetch, bodies } = stub(
			answer("stored"),
			Response.json(
				{ error: { message: "Request contains an invalid argument.", code: "invalid_argument" } },
				{ status: 400 },
			),
		);
		const first = await send(fetch, [initial]).result();
		const second = await send(fetch, [initial, first, next]).result();
		expect(second).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("Request contains an invalid argument."),
		});
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "stored"]);
	});

	it("replays relaxed inline strict tools without the previous_interaction_id after HTTP 400", async () => {
		const { fetch, bodies } = stub(
			answer("stored"),
			rejection(400, "VALIDATED constraint has too many states"),
			answer("continued"),
			answer("after-retry"),
		);
		const first = await send(fetch, [initial], undefined, []).result();
		const history = [initial, first, toolUpdate({ toolsAdded: [strict] }), next];
		const second = await send(fetch, history, undefined, []).result();
		const third = await send(fetch, [...history, second, prompt("Continue")], undefined, []).result();
		expect(second).toMatchObject({ stopReason: "stop", responseId: "continued" });
		expect(third.stopReason).toBe("stop");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "stored", undefined, "continued"]);
		expect(bodies.map((body) => body.generation_config?.tool_choice)).toEqual([
			undefined,
			"validated",
			"auto",
			"auto",
		]);
		expect(bodies[1].input?.[0]).toMatchObject({
			type: "system_input",
			added_tools: [{ parameters: { additionalProperties: false, required: ["region"] } }],
		});
		expect(bodies[2].input?.map(({ type }) => type)).toEqual([
			"user_input",
			"model_output",
			"system_input",
			"user_input",
		]);
		expect(bodies[2].input?.[2]).toMatchObject({
			type: "system_input",
			added_tools: [{ parameters: { required: ["region"] } }],
		});
		expect(bodies[2].input?.[2]).not.toMatchObject({
			added_tools: [{ parameters: { additionalProperties: false } }],
		});
	});

	it("does not replay open() when an SSE error arrives after partial output on a chained turn", async () => {
		const { fetch, bodies } = stub(
			answer("stored"),
			sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text: "Partial output" }), {
				event_type: "error",
				error: { code: "internal", message: "Mid-stream failure" },
			}),
		);
		const first = await send(fetch, [initial]).result();
		const second = await send(fetch, [initial, first, next]).result();
		expect(second).toMatchObject({
			stopReason: "error",
			rawStopReason: "internal",
			errorMessage: "Mid-stream failure",
		});
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "stored"]);
	});

	it("replays a signed prefix once when Google rejects the parent over SSE before output", async () => {
		const missing: Interactions.InteractionSSEEvent = {
			event_type: "error",
			error: { code: "not_found", message: "Failed to get completed interaction: Result not found." },
		};
		const { fetch, bodies } = stub(
			sse(begin(0, { type: "thought", signature: "signed" }), end(0), completed("parent")),
			sse(missing),
			answer("replacement"),
			sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text: "partial" }), missing),
		);
		const first = await send(fetch, [initial]).result();
		const history = [initial, first, next];
		const payloads: unknown[] = [];
		const response = send(fetch, history, {
			onPayload: (body) => {
				payloads.push(body);
			},
		});
		let starts = 0;
		for await (const event of response) if (event.type === "start") starts++;
		expect(starts).toBe(1);
		const second = await response.result();
		expect(second).toMatchObject({ stopReason: "stop", responseId: "replacement" });
		expect(payloads).toHaveLength(2);
		expect(bodies[2].input).toContainEqual({ type: "thought", signature: "signed" });
		expect(await send(fetch, [...history, second, next]).result()).toMatchObject({
			stopReason: "error",
			rawStopReason: "not_found",
		});
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([
			undefined,
			"parent",
			undefined,
			"replacement",
		]);
	});

	it.each([
		["priority", "standard"],
		["flex", "flex"],
		["standard", "standard"],
	])("warms %s as %s without touching the stored prefix", async (requested, expected) => {
		const { fetch, bodies } = stub(answer("real"), answer("warm"), answer("continued"));
		const first = await send(fetch, [initial]).result();
		const warm = await send(fetch, [initial], {
			cacheWarm: true,
			onPayload: (input) => ({ ...(input as object), service_tier: requested, background: true }),
		}).result();
		expect(warm.stopReason).toBe("stop");
		const result = await send(fetch, [initial, first, next]).result();
		expect(result.responseId).toBe("continued");
		expect(bodies[1]).toMatchObject({
			store: false,
			background: false,
			stream: true,
			service_tier: expected,
			generation_config: { max_output_tokens: 1 },
		});
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[2].previous_interaction_id).toBe("real");
		expect(getEffectiveCacheRetention(model, { cacheRetention: "long" })).toBe("short");
	});
});

describe("Google Interactions onPayload chaining and fallback", () => {
	const watchVideoTool: Tool = {
		name: "watch_video",
		description: "Watch a video",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	};
	const watchVideoResult = (id = "call-1"): ToolResultMessage => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "watch_video",
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: "Video summary" }],
	});
	const attachVideo = (payload: unknown): CreateBody => {
		const req = payload as CreateBody;
		if (!Array.isArray(req.input)) return req;
		let changed = false;
		const nextInput = req.input.map((step) => {
			if (step.type !== "function_result" || step.name !== "watch_video" || !Array.isArray(step.result)) {
				return step;
			}
			changed = true;
			return {
				...step,
				result: [...step.result, { type: "video", mime_type: "video/mp4", data: "dmlkZW8=" }],
			};
		});
		return changed ? ({ ...req, input: nextInput as Interactions.Step[] } as CreateBody) : req;
	};

	it("chains previous_interaction_id through onPayload delta augmentation and re-chains after a 404/400 full fallback with attached media", async () => {
		const { fetch, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2", "I see the clip."),
			answer("turn-3", "A bird appeared at 0:05."),
			rejection(400, "Previous Interaction ID not found"),
			answer("turn-4-replayed", "Recovered with full video."),
			answer("turn-5-rechained", "Still chained after recovery."),
		);
		const observedPayloads: Array<{ previousId?: string; stepTypes: string[] }> = [];
		const onPayload = (payload: unknown) => {
			const req = payload as CreateBody;
			observedPayloads.push({
				previousId: req.previous_interaction_id,
				stepTypes: (req.input ?? []).map((step) => step.type),
			});
			return attachVideo(payload);
		};

		const turn1 = await send(fetch, [initial], { onPayload }, [watchVideoTool]).result();
		expect(turn1.stopReason).toBe("toolUse");

		// Turn 2: onPayload sees ONLY Turn 2's function_result + previous_interaction_id, attaches video, and chains.
		const turn2History = [initial, turn1, watchVideoResult()];
		const turn2 = await send(fetch, turn2History, { onPayload }, [watchVideoTool]).result();
		expect(turn2.responseId).toBe("turn-2");
		expect(turn2.googleInteractionsReplay?.thread).toEqual({
			prefixCount: 4,
			prefixHash: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(bodies[1].previous_interaction_id).toBe("turn-1");
		expect(bodies[1].input).toEqual([
			{
				type: "function_result",
				call_id: "call-1",
				name: "watch_video",
				result: [
					{ type: "text", text: "Video summary" },
					{ type: "video", mime_type: "video/mp4", data: "dmlkZW8=" },
				],
			},
		]);

		// Turn 3: canonical prefixHash matches, so onPayload receives ONLY Turn 3's user_input (0 video bytes!).
		const turn3History = [...turn2History, turn2, next];
		const turn3 = await send(fetch, turn3History, { onPayload }, [watchVideoTool]).result();
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[2].previous_interaction_id).toBe("turn-2");
		expect(bodies[2].input).toEqual([{ type: "user_input", content: [{ type: "text", text: "follow-up" }] }]);

		// Turn 4: server rejects turn-3 ID; open() calls prepareFullContext, rebuilds full steps, and calls onPayload with full steps.
		let fullRefitCalls = 0;
		const turn4History = [...turn3History, turn3, prompt("What happened next?")];
		const turn4 = await send(
			fetch,
			turn4History,
			{
				onPayload,
				prepareFullContext: async () => {
					fullRefitCalls++;
					return normalizeContext({
						systemPrompt: "initial system instruction",
						tools: [watchVideoTool],
						messages: turn4History,
					});
				},
			},
			[watchVideoTool],
		).result();
		expect(turn4.responseId).toBe("turn-4-replayed");
		expect(turn4.googleInteractionsReplay?.thread).toEqual({
			prefixCount: 8,
			prefixHash: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(fullRefitCalls).toBe(1);
		expect(bodies[3].previous_interaction_id).toBe("turn-3");
		expect(bodies[4].previous_interaction_id).toBeUndefined();
		expect(bodies[4].input?.map((step) => step.type)).toEqual([
			"user_input",
			"function_call",
			"function_result",
			"model_output",
			"user_input",
			"model_output",
			"user_input",
		]);
		expect(bodies[4].input?.[2]).toMatchObject({
			type: "function_result",
			name: "watch_video",
			result: [
				{ type: "text", text: "Video summary" },
				{ type: "video", mime_type: "video/mp4", data: "dmlkZW8=" },
			],
		});

		// Turn 5: Turn 4 persisted a canonical anchor after attaching admitted media, so Turn 5 re-chains without re-sending the video.
		const turn5History = [...turn4History, turn4, prompt("Still chained?")];
		const turn5 = await send(fetch, turn5History, { onPayload }, [watchVideoTool]).result();
		expect(turn5.responseId).toBe("turn-5-rechained");
		expect(bodies[5].previous_interaction_id).toBe("turn-4-replayed");
		expect(bodies[5].input).toEqual([{ type: "user_input", content: [{ type: "text", text: "Still chained?" }] }]);

		expect(observedPayloads).toEqual([
			{ previousId: undefined, stepTypes: ["user_input"] },
			{ previousId: "turn-1", stepTypes: ["function_result"] },
			{ previousId: "turn-2", stepTypes: ["user_input"] },
			{ previousId: "turn-3", stepTypes: ["user_input"] },
			{
				previousId: undefined,
				stepTypes: [
					"user_input",
					"function_call",
					"function_result",
					"model_output",
					"user_input",
					"model_output",
					"user_input",
				],
			},
			{ previousId: "turn-4-replayed", stepTypes: ["user_input"] },
		]);
	});

	it("does not persist a continuation anchor when a full replay appends a budget-omission notice instead of media", async () => {
		const { fetch, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2-omitted", "Continued without video."),
			answer("turn-3-reattached", "Saw video once it fit again."),
			answer("turn-4-chained", "Chained after video fit."),
		);
		const attachOmission = (payload: unknown): CreateBody => {
			const req = payload as CreateBody;
			if (!Array.isArray(req.input)) return req;
			return {
				...req,
				input: req.input.map((step) =>
					step.type === "function_result" && step.name === "watch_video" && Array.isArray(step.result)
						? {
								...step,
								result: [...step.result, { type: "text", text: "[Video attachment omitted due to budget]" }],
							}
						: step,
				) as Interactions.Step[],
			};
		};

		// Turn 1 has no usable continuation anchor (e.g., came from another model before a switch), forcing a full replay on Turn 2.
		const turn1 = await send(fetch, [initial], { disableContinuation: true }, [watchVideoTool]).result();
		const turn2History = [initial, turn1, watchVideoResult()];
		const turn2 = await send(fetch, turn2History, { sessionId: "omission-replay", onPayload: attachOmission }, [
			watchVideoTool,
		]).result();
		expect(turn2.responseId).toBe("turn-2-omitted");
		expect(turn2.googleInteractionsReplay?.thread).toBeUndefined();
		expect(bodies[1].previous_interaction_id).toBeUndefined();

		// Turn 3 must NOT chain onto turn-2-omitted; once the video fits again on a full replay, it persists an anchor.
		const turn3History = [...turn2History, turn2, next];
		const turn3 = await send(fetch, turn3History, { sessionId: "omission-replay", onPayload: attachVideo }, [
			watchVideoTool,
		]).result();
		expect(turn3.responseId).toBe("turn-3-reattached");
		expect(turn3.googleInteractionsReplay?.thread).toBeDefined();
		expect(bodies[2].previous_interaction_id).toBeUndefined();
		expect(bodies[2].input?.[2]).toMatchObject({
			type: "function_result",
			name: "watch_video",
			result: [
				{ type: "text", text: "Video summary" },
				{ type: "video", mime_type: "video/mp4", data: "dmlkZW8=" },
			],
		});

		// Turn 4 chains cleanly onto turn-3-reattached without re-sending the video.
		const turn4 = await send(
			fetch,
			[...turn3History, turn3, prompt("Follow-up after reattach")],
			{ sessionId: "omission-replay", onPayload: attachVideo },
			[watchVideoTool],
		).result();
		expect(turn4.responseId).toBe("turn-4-chained");
		expect(bodies[3].previous_interaction_id).toBe("turn-3-reattached");
		expect(bodies[3].input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "Follow-up after reattach" }] },
		]);
	});

	it("keeps canonical prefixHash intact when onPayload mutates delta steps in place and returns undefined", async () => {
		const { fetch, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2", "Saw it."),
			answer("turn-3", "Follow-up ok."),
		);
		const inPlaceHook = (payload: unknown): undefined => {
			const req = payload as { input?: Array<{ type: string; name?: string; result?: unknown[] }> };
			for (const step of req.input ?? []) {
				if (step.type === "function_result" && step.name === "watch_video" && Array.isArray(step.result)) {
					step.result.push({ type: "video", mime_type: "video/mp4", data: "bXV0YXRlZA==" });
				}
			}
			return undefined;
		};

		const turn1 = await send(fetch, [initial], { onPayload: inPlaceHook }, [watchVideoTool]).result();
		const turn2History = [initial, turn1, watchVideoResult()];
		const turn2 = await send(fetch, turn2History, { onPayload: inPlaceHook }, [watchVideoTool]).result();
		const turn3 = await send(fetch, [...turn2History, turn2, next], { onPayload: inPlaceHook }, [
			watchVideoTool,
		]).result();

		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[1].previous_interaction_id).toBe("turn-1");
		expect(bodies[1].input?.[0]).toMatchObject({
			type: "function_result",
			result: [
				{ type: "text", text: "Video summary" },
				{ type: "video", mime_type: "video/mp4", data: "bXV0YXRlZA==" },
			],
		});
		expect(bodies[2].previous_interaction_id).toBe("turn-2");
		expect(bodies[2].input).toEqual([{ type: "user_input", content: [{ type: "text", text: "follow-up" }] }]);
	});

	it("preserves chaining when onPayload normalizes an empty string function_result to an augmented media array", async () => {
		const { fetch, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2", "Saw empty-text video."),
			answer("turn-3", "Chained after empty-text video."),
		);
		const emptyResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "watch_video",
			isError: false,
			timestamp: 2,
			content: [],
		};
		const attachToEmpty = (payload: unknown): CreateBody => {
			const req = payload as CreateBody;
			if (!Array.isArray(req.input)) return req;
			return {
				...req,
				input: req.input.map((step) =>
					step.type === "function_result" && step.name === "watch_video" && step.result === ""
						? { ...step, result: [{ type: "video", mime_type: "video/mp4", data: "dmlkZW8=" }] }
						: step,
				) as Interactions.Step[],
			};
		};

		const turn1 = await send(fetch, [initial], { onPayload: attachToEmpty }, [watchVideoTool]).result();
		const turn2History = [initial, turn1, emptyResult];
		const turn2 = await send(fetch, turn2History, { onPayload: attachToEmpty }, [watchVideoTool]).result();
		const turn3 = await send(fetch, [...turn2History, turn2, next], { onPayload: attachToEmpty }, [
			watchVideoTool,
		]).result();

		expect(turn2.googleInteractionsReplay?.thread).toBeDefined();
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[1].previous_interaction_id).toBe("turn-1");
		expect(bodies[2].previous_interaction_id).toBe("turn-2");
	});

	it.each([
		{
			name: "drops a delta step",
			mutate: (req: CreateBody) => ({ ...req, input: (req.input ?? []).slice(0, -1) }),
		},
		{
			name: "deletes input",
			mutate: (req: CreateBody) => {
				const copy = { ...req };
				delete copy.input;
				return copy;
			},
		},
		{
			name: "reorders delta steps",
			mutate: (req: CreateBody) => ({ ...req, input: [...(req.input ?? [])].reverse() }),
		},
		{
			name: "replaces a user_input text step",
			mutate: (req: CreateBody) => ({
				...req,
				input: (req.input ?? []).map((step) =>
					step.type === "user_input"
						? { type: "user_input" as const, content: [{ type: "text" as const, text: "rewritten" }] }
						: step,
				),
			}),
		},
		{
			name: "rewrites function_result text instead of appending",
			mutate: (req: CreateBody) => ({
				...req,
				input: (req.input ?? []).map((step) =>
					step.type === "function_result"
						? { ...step, result: [{ type: "text" as const, text: "replaced summary" }] }
						: step,
				),
			}),
		},
	])("falls back without persisting a canonical anchor when onPayload $name on a chained turn", async ({ mutate }) => {
		const { fetch, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2-rewritten"),
			answer("turn-3-fresh"),
		);
		const turn1 = await send(fetch, [initial], undefined, [watchVideoTool]).result();
		let refitCalls = 0;
		const turn2History = [initial, turn1, watchVideoResult(), next];
		const seenInputs: number[] = [];

		const turn2 = await send(
			fetch,
			turn2History,
			{
				prepareFullContext: async () => {
					refitCalls++;
					return normalizeContext({
						systemPrompt: "initial system instruction",
						tools: [watchVideoTool],
						messages: turn2History,
					});
				},
				onPayload: (payload) => {
					const req = payload as CreateBody;
					seenInputs.push(req.input?.length ?? 0);
					return mutate(req);
				},
			},
			[watchVideoTool],
		).result();

		expect(turn2.responseId).toBe("turn-2-rewritten");
		expect(refitCalls).toBe(1);
		expect(seenInputs).toEqual([2, 4]);
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		// No canonical anchor was persisted for the hook-rewritten turn.
		expect(turn2.googleInteractionsReplay?.thread).toBeUndefined();

		// Turn 3 must not chain off the unanchored turn-2-rewritten interaction.
		const turn3 = await send(fetch, [...turn2History, turn2, prompt("after rewrite")], undefined, [
			watchVideoTool,
		]).result();
		expect(turn3.responseId).toBe("turn-3-fresh");
		expect(bodies[2].previous_interaction_id).toBeUndefined();
	});

	it.each([
		{
			name: "sets store: false",
			mutate: (req: CreateBody) => ({ ...req, store: false }),
			assertBody: (body: CreateBody) => expect(body.store).toBe(false),
		},
		{
			name: "deletes previous_interaction_id",
			mutate: (req: CreateBody) => {
				const copy = { ...req };
				delete copy.previous_interaction_id;
				return copy;
			},
			assertBody: (body: CreateBody) => expect(body.store).toBe(true),
		},
		{
			name: "alters previous_interaction_id",
			mutate: (req: CreateBody) => ({ ...req, previous_interaction_id: "other-id" }),
			assertBody: (body: CreateBody) => expect(body.previous_interaction_id).toBeUndefined(),
		},
		{
			name: "changes model",
			mutate: (req: CreateBody) => ({ ...req, model: "gemini-4-carbon" }),
			assertBody: (body: CreateBody) => expect(body.model).toBe("gemini-4-carbon"),
		},
		{
			name: "changes system_instruction",
			mutate: (req: CreateBody) => ({ ...req, system_instruction: "Overridden instruction" }),
			assertBody: (body: CreateBody) => expect(body.system_instruction).toBe("Overridden instruction"),
		},
		{
			name: "changes tools",
			mutate: (req: CreateBody) => ({
				...req,
				tools: [{ type: "function" as const, name: "other", description: "Other", parameters: { type: "object" } }],
			}),
			assertBody: (body: CreateBody) => expect(body.tools?.[0]?.name).toBe("other"),
		},
		{
			name: "adds native tool search",
			mutate: (req: CreateBody): CreateBody => ({
				...req,
				tools: [...(req.tools ?? []), { type: "tool_search", execution: "client", ...searchTool }],
			}),
			assertBody: (body: CreateBody) => {
				expect(body.tools?.at(-1)?.type).toBe("tool_search");
				expect(body.generation_config?.stream_function_call_arguments).toBeUndefined();
			},
		},
	])("falls back cleanly to an unchained full request when onPayload $name", async ({ mutate, assertBody }) => {
		const { fetch, bodies } = stub(answer("turn-1"), answer("turn-2-full"));
		const turn1 = await send(fetch, [initial]).result();
		let refitCalls = 0;
		const refittedContext = normalizeContext({
			systemPrompt: "initial system instruction",
			tools: [tool],
			messages: [prompt("refitted initial"), turn1, next],
		}) as TranscriptContext;

		const seenInputs: number[] = [];
		const turn2 = await send(fetch, [initial, turn1, next], {
			prepareFullContext: async () => {
				refitCalls++;
				return refittedContext;
			},
			onPayload: (payload) => {
				const req = payload as CreateBody;
				seenInputs.push(req.input?.length ?? 0);
				return mutate(req);
			},
		}).result();

		expect(turn2.responseId).toBe("turn-2-full");
		expect(refitCalls).toBe(1);
		expect(seenInputs).toEqual([1, 3]);
		expect(bodies).toHaveLength(2);
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].input?.[0]).toEqual({
			type: "user_input",
			content: [{ type: "text", text: "refitted initial" }],
		});
		expect(bodies[1].input).toHaveLength(3);
		assertBody(bodies[1]);
	});

	it("preserves chaining when onPayload adjusts service_tier and generation_config without altering identity or model/system/tools", async () => {
		const { fetch, bodies } = stub(answer("turn-1"), answer("turn-2"));
		const turn1 = await send(fetch, [initial]).result();
		let refitCalls = 0;
		const turn2 = await send(fetch, [initial, turn1, next], {
			prepareFullContext: async () => {
				refitCalls++;
				return normalizeContext({ messages: [initial, turn1, next] });
			},
			onPayload: (payload) => {
				const req = payload as CreateBody;
				return {
					...req,
					service_tier: "priority",
					generation_config: { ...req.generation_config, max_output_tokens: 12_345 },
				};
			},
		}).result();

		expect(turn2.responseId).toBe("turn-2");
		expect(refitCalls).toBe(0);
		expect(bodies[1]).toMatchObject({
			previous_interaction_id: "turn-1",
			service_tier: "priority",
			generation_config: { max_output_tokens: 12_345 },
			input: [{ type: "user_input", content: [{ type: "text", text: "follow-up" }] }],
		});
	});

	it("runs prepareFullContext before onPayload when delta is already unavailable and on strict-tool rejection", async () => {
		const { fetch, bodies } = stub(
			answer("turn-1"),
			answer("turn-2-sys-changed"),
			answer("turn-3-strict"),
			rejection(400, "VALIDATED constraint has too many states"),
			answer("turn-4-relaxed"),
		);
		const turn1 = await send(fetch, [initial], undefined, [tool]).result();

		// System prompt changed -> delta is undefined -> prepareFullContext runs BEFORE onPayload sees the full payload.
		let sysRefitCalls = 0;
		let seenFirstPromptText: string | undefined;
		const turn2 = await stream(
			model,
			normalizeContext({ systemPrompt: "changed system prompt", tools: [tool], messages: [initial, turn1, next] }),
			{
				apiKey: "offline-key",
				fetch,
				sessionId: "session",
				maxRetries: 0,
				prepareFullContext: async () => {
					sysRefitCalls++;
					return normalizeContext({
						systemPrompt: "changed system prompt",
						tools: [tool],
						messages: [prompt("refitted for changed prompt"), turn1, next],
					});
				},
				onPayload: (payload) => {
					const req = payload as CreateBody;
					const firstStep = req.input?.[0];
					if (firstStep?.type === "user_input") {
						seenFirstPromptText = firstStep.content?.[0]?.type === "text" ? firstStep.content[0].text : undefined;
					}
					return undefined;
				},
			},
		).result();
		expect(turn2.responseId).toBe("turn-2-sys-changed");
		expect(sysRefitCalls).toBe(1);
		expect(seenFirstPromptText).toBe("refitted for changed prompt");
		expect(bodies[1].previous_interaction_id).toBeUndefined();

		// Strict tool rejection while chained: calls prepareFullContext and re-invokes onPayload on the relaxed full request.
		const strictFirst = await send(fetch, [initial], undefined, []).result();
		let strictRefitCalls = 0;
		const strictHookCalls: Array<{ previousId?: string; toolChoice?: string; steps: number }> = [];
		const strictHistory = [initial, strictFirst, toolUpdate({ toolsAdded: [strict] }), next];
		const strictTurn = await send(
			fetch,
			strictHistory,
			{
				prepareFullContext: async () => {
					strictRefitCalls++;
					return normalizeContext({
						systemPrompt: "initial system instruction",
						tools: [],
						messages: [
							prompt("refitted strict history"),
							strictFirst,
							toolUpdate({ toolsAdded: [strict] }),
							next,
						],
					});
				},
				onPayload: (payload) => {
					const req = payload as CreateBody;
					strictHookCalls.push({
						previousId: req.previous_interaction_id,
						toolChoice: req.generation_config?.tool_choice as string | undefined,
						steps: req.input?.length ?? 0,
					});
					return undefined;
				},
			},
			[],
		).result();
		expect(strictTurn.responseId).toBe("turn-4-relaxed");
		expect(strictRefitCalls).toBe(1);
		expect(strictHookCalls).toEqual([
			{ previousId: "turn-3-strict", toolChoice: "validated", steps: 2 },
			{ previousId: undefined, toolChoice: "auto", steps: 4 },
		]);
		expect(bodies[4].input?.[0]).toEqual({
			type: "user_input",
			content: [{ type: "text", text: "refitted strict history" }],
		});
	});

	it("resolves live thread anchors identically to step projection across aborted, incomplete, edited, and cross-model turns", async () => {
		const { fetch } = stub(answer("turn-1"));
		const turn1 = await send(fetch, [initial]).result();
		const baseMessages = normalizeContext({
			systemPrompt: "initial system instruction",
			tools: [tool],
			messages: [initial, turn1, next],
		}).messages;

		expect(resolveGoogleInteractionsThreadAnchor(model, baseMessages)).toEqual({
			messageIndex: 2,
			anchor: {
				id: "turn-1",
				model: model.id,
				prefixCount: turn1.googleInteractionsReplay!.thread!.prefixCount,
				prefixHash: turn1.googleInteractionsReplay!.thread!.prefixHash,
			},
		});

		// Trailing aborted/error assistant messages are skipped just like transformMessages().
		const aborted: AssistantMessage = { ...turn1, stopReason: "aborted", responseId: "aborted-id" };
		expect(
			resolveGoogleInteractionsThreadAnchor(model, [...baseMessages.slice(0, 3), aborted, next])?.anchor.id,
		).toBe("turn-1");

		// Incomplete, edited, incompatible, or google-ai-ultra messages yield undefined.
		const incomplete: AssistantMessage = { ...turn1, stopReason: "length", rawStopReason: "incomplete" };
		expect(resolveGoogleInteractionsThreadAnchor(model, [initial, incomplete, next])).toBeUndefined();
		const edited: AssistantMessage = { ...turn1, content: [{ type: "text", text: "edited" }] };
		expect(resolveGoogleInteractionsThreadAnchor(model, [initial, edited, next])).toBeUndefined();
		const otherModel: AssistantMessage = { ...turn1, model: "gemini-3.8-flash" };
		expect(resolveGoogleInteractionsThreadAnchor(model, [initial, otherModel, next])).toBeUndefined();
		expect(
			resolveGoogleInteractionsThreadAnchor({ ...model, provider: "google-ai-ultra" }, baseMessages),
		).toBeUndefined();
	});
});

describe("Google Interactions response stream", () => {
	it("preserves streamed video processing signatures when replaying a turn without stored history", async () => {
		const { fetch, bodies } = stub(
			sse(
				begin(0, { type: "processing_call", id: "video-1" }),
				delta(0, { type: "processing_call", signature: "call-signature" }),
				end(0),
				begin(1, { type: "processing_result", call_id: "video-1" }),
				delta(1, { type: "processing_result", signature: "result-signature" }),
				end(1),
				begin(2, { type: "model_output" }),
				delta(2, { type: "text", text: "A bird flies." }),
				end(2),
				completed("video"),
			),
			answer("follow-up"),
		);
		const first = await send(fetch, [initial], { store: false }).result();
		const expectedSteps = [
			{ type: "processing_call", id: "video-1", signature: "call-signature" },
			{ type: "processing_result", call_id: "video-1", signature: "result-signature" },
			{ type: "model_output", content: [{ type: "text", text: "A bird flies." }] },
		];
		expect.soft(first.googleInteractionsReplay?.steps).toEqual(expectedSteps);

		await send(fetch, [initial, first, next], { store: false }).result();
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].input?.slice(1, -1)).toEqual(expectedSteps);
	});

	it("assembles signed thought, tool search, and fragmented function steps losslessly across journal replay", async () => {
		const thinkingSignature = "dGhvdWdodA==";
		const signedCall = {
			type: "function_call",
			name: "lookup",
			id: "call-1",
			arguments: {},
			signature: "Y2FsbA==",
		} as const;
		const { fetch, bodies } = stub(
			sse(
				{ event_type: "interaction.created", interaction: { id: "tool", status: "in_progress" } },
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "Looking " } }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "up" } }),
				delta(0, { type: "thought_signature", signature: thinkingSignature }),
				end(0),
				begin(1, { type: "tool_search_call", id: "search-1", arguments: {} }),
				delta(1, {
					type: "tool_search_call",
					arguments: { function_names: ["lookup"] },
					signature: "search-signature",
				}),
				end(1),
				begin(2, { type: "tool_search_result", call_id: "search-1" }),
				delta(2, { type: "tool_search_result", result: [{ type: "function", name: "lookup" }] }),
				end(2),
				begin(3, signedCall),
				delta(3, { type: "arguments_delta", arguments: '{"region":' }),
				delta(3, { type: "arguments_delta", arguments: '"west"}' }),
				end(3),
				{ event_type: "interaction.status_update", interaction_id: "tool", status: "requires_action" },
				completed("tool", "requires_action", { usage: billedUsage }),
			),
			answer("replayed"),
			answer("edited"),
		);
		const events = send(fetch, [initial], { store: false });
		const eventTypes: string[] = [];
		for await (const event of events) eventTypes.push(event.type);
		const first = await events.result();
		expect(first.stopReason).toBe("toolUse");
		expect(first.usage).toMatchObject({
			totalTokens: 795,
			cost: { input: expect.closeTo(billedInputCost, 13), output: expect.closeTo(billedOutputCost, 13) },
		});
		expect(first.usage.cost.total).toBeCloseTo(billedInputCost + billedOutputCost, 13);
		expect(first.content).toEqual([
			{ type: "thinking", thinking: "Looking up", thinkingSignature },
			{
				type: "toolCall",
				name: "lookup",
				id: "call-1",
				arguments: { region: "west" },
				thoughtSignature: signedCall.signature,
			},
		]);
		expect(eventTypes).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);
		const result = await send(fetch, [initial, JSON.parse(JSON.stringify(first)), toolResult()], {
			store: false,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies[1].input?.slice(1, -1)).toEqual([
			{ type: "thought", summary: [{ type: "text", text: "Looking up" }], signature: thinkingSignature },
			{
				type: "tool_search_call",
				id: "search-1",
				arguments: { function_names: ["lookup"] },
				signature: "search-signature",
			},
			{ type: "tool_search_result", call_id: "search-1", result: [{ type: "function", name: "lookup" }] },
			{ ...signedCall, arguments: { region: "west" } },
		]);

		const edited: AssistantMessage = {
			...first,
			content: first.content.map((block) =>
				block.type === "toolCall" ? { ...block, arguments: { region: "east" } } : block,
			),
		};
		expect((await send(fetch, [initial, edited, toolResult()], { store: false }).result()).stopReason).toBe("stop");
		expect(bodies[2].input?.slice(1, -1)).toEqual([
			{ ...signedCall, arguments: { region: "east" }, signature: "skip_thought_signature_validator" },
		]);
	});

	// PIF-315: InteractionSteps must use ToolCallArgumentsStream so non-object deltas never expose null/array/primitive arguments.
	it("keeps partial toolCall.arguments as a plain object when arguments_delta streams null or non-object JSON", async () => {
		const { fetch } = stub(
			sse(
				{ event_type: "interaction.created", interaction: { id: "null-args", status: "in_progress" } },
				begin(0, { type: "function_call", name: "lookup", id: "call-null", arguments: {} }),
				delta(0, { type: "arguments_delta", arguments: "nu" }),
				delta(0, { type: "arguments_delta", arguments: "ll" }),
				end(0),
				begin(1, { type: "function_call", name: "lookup", id: "call-arr", arguments: {} }),
				delta(1, { type: "arguments_delta", arguments: "[1,2]" }),
				end(1),
				completed("null-args", "requires_action"),
			),
		);
		const events = send(fetch, [initial], { store: false });
		const observedDeltaArgs: unknown[] = [];
		for await (const event of events) {
			if (event.type === "toolcall_delta") {
				const block = event.partial.content[event.contentIndex];
				if (block?.type === "toolCall") observedDeltaArgs.push(block.arguments);
			}
		}
		const result = await events.result();
		expect(observedDeltaArgs).toEqual([{}, {}, {}]);
		expect(result.content).toEqual([
			{
				type: "toolCall",
				name: "lookup",
				id: "call-null",
				arguments: {},
				argumentsError: expect.stringContaining("Tool arguments must be a JSON object"),
			},
			{
				type: "toolCall",
				name: "lookup",
				id: "call-arr",
				arguments: {},
				argumentsError: expect.stringContaining("Tool arguments must be a JSON object"),
			},
		]);
	});

	it.each([true, false])(
		"retries a rate-limited continuation with store=%s and prices each hop without inflating context",
		async (store) => {
			const first = sse(
				begin(0, { type: "model_output" }),
				{
					...delta(0, { type: "text", text: "Part 1" }),
					metadata: { total_usage: { total_input_tokens: 1200, total_output_tokens: 40 } },
				},
				end(0),
				completed("hop-1", "requires_continuation", {
					continuation_token: "token-1",
					service_tier: "flex",
					usage: {
						initial_input_tokens: 1000,
						total_input_tokens: 1200,
						input_tokens_by_modality: [
							{ modality: "video", tokens: 900 },
							{ modality: "text", tokens: 100 },
						],
						cached_tokens_by_modality: [{ modality: "video", tokens: 900 }],
						total_cached_tokens: 900,
						total_output_tokens: 40,
						total_thought_tokens: 10,
						total_tool_use_tokens: 100,
					},
				}),
			);
			const second = sse(
				begin(0, { type: "model_output" }),
				{
					...delta(0, { type: "text", text: " part 2" }),
					metadata: { total_usage: { total_input_tokens: 1100, total_output_tokens: 30 } },
				},
				end(0),
				completed("hop-2", "completed", {
					usage: {
						total_input_tokens: 1100,
						total_cached_tokens: 1000,
						input_tokens_by_modality: [{ modality: "text", tokens: 1100 }],
						total_output_tokens: 30,
						total_thought_tokens: 20,
						total_tool_use_tokens: 25,
						total_tokens: 1175,
					},
				}),
			);
			second.headers.set("x-gemini-service-tier", "priority");
			const rateLimit = rejection(429, "Rate limited");
			rateLimit.headers.set("retry-after", "0");
			const { fetch, bodies } = stub(first, rateLimit, second, answer("later"));
			const result = await send(fetch, [initial], { store, maxRetries: 1 }).result();
			expect(result.stopReason).toBe("stop");
			expect(result.responseId).toBe("hop-2");
			expect(result.content).toEqual([
				{ type: "text", text: "Part 1" },
				{ type: "text", text: " part 2" },
			]);
			expect(result.usage).toMatchObject({
				input: 100,
				cacheRead: 900,
				inputTokensByModality: { video: 900, text: 100 },
				output: 100,
				reasoning: 30,
				totalTokens: 1225,
			});
			expect(result.usage.cost.input).toBeCloseTo((400 * 3 * 0.5 + 125 * 3 * 1.8) / 1e6, 13);
			expect(result.usage.cost.output).toBeCloseTo((50 * 15 * 0.5 + 50 * 15 * 1.8) / 1e6, 13);
			expect(result.usage.cost.cacheRead).toBeCloseTo((900 * 0.15 * 0.5 + 1000 * 0.15 * 1.8) / 1e6, 13);
			expect(bodies[1].continuation_token).toBe("token-1");
			expect(bodies[1].previous_interaction_id).toBe(store ? "hop-1" : undefined);
			expect(bodies[1].input).toEqual(store ? undefined : bodies[0].input);
			expect(bodies[2]).toEqual(bodies[1]);
			await send(fetch, [initial, result, next], { store }).result();
			expect(bodies[3].previous_interaction_id).toBe(store ? "hop-2" : undefined);
		},
	);

	it.each([true, false])(
		"continues a dropped foreground checkpoint with store=%s through Pi's HTTP retry policy",
		async (store) => {
			const limited = rejection(429, "Rate limited");
			limited.headers.set("retry-after", "0");
			const { fetch, bodies } = stub(
				sse(begin(0, { type: "thought", signature: "signed" }), end(0), {
					event_type: "interaction.status_update",
					interaction_id: "owner",
					status: "in_progress",
					continuation_token: "checkpoint",
					usage: { total_input_tokens: 40, total_thought_tokens: 20 },
				}),
				limited,
				sse(
					begin(0, { type: "model_output" }),
					delta(0, { type: "text", text: "continued" }),
					end(0),
					completed("final", "completed", { usage: { total_input_tokens: 60, total_output_tokens: 4 } }),
				),
			);
			const result = await send(fetch, [initial], { store, background: false, maxRetries: 1 }).result();
			expect(result).toMatchObject({
				stopReason: "stop",
				responseId: "final",
				usage: { input: 40, output: 24, reasoning: 20, totalTokens: 64 },
				content: [
					{ type: "thinking", thinkingSignature: "signed" },
					{ type: "text", text: "continued" },
				],
			});
			expect(result.googleInteractionsReplay?.steps.map((step) => step.type)).toEqual(["thought", "model_output"]);
			expect(bodies).toHaveLength(3);
			expect(bodies[1].previous_interaction_id).toBe(store ? "owner" : undefined);
			expect(bodies[1].input).toEqual(store ? undefined : bodies[0].input);
			expect(bodies[1].continuation_token).toBe("checkpoint");
			expect(bodies[2]).toEqual(bodies[1]);
		},
	);

	it("does not regenerate newer output or reuse an earlier checkpoint after a terminal snapshot", async () => {
		const checkpoint: Interactions.InteractionStatusUpdate = {
			event_type: "interaction.status_update",
			interaction_id: "owner",
			status: "in_progress",
			continuation_token: "old",
		};
		const { fetch, requests } = stub(
			sse(checkpoint, begin(0, { type: "function_call", name: tool.name, id: "partial", arguments: {} })),
			sse(begin(0, { type: "function_call", name: tool.name, id: "open", arguments: {} }), checkpoint),
			sse(checkpoint, completed("owner", "requires_continuation")),
			sse(checkpoint, { event_type: "error", error: { code: "quota_exceeded", message: "Quota exceeded" } }),
			sse(checkpoint),
		);
		const options = { store: false };
		expect((await send(fetch, [initial], options).result()).stopReason).toBe("error");
		expect((await send(fetch, [initial], options).result()).stopReason).toBe("error");
		expect((await send(fetch, [initial], options).result()).stopReason).toBe("length");
		expect((await send(fetch, [initial], options).result()).rawStopReason).toBe("quota_exceeded");
		expect((await send(fetch, [initial], { ...options, disableContinuation: true }).result()).stopReason).toBe(
			"error",
		);
		expect(requests).toHaveLength(5);
	});

	it("stops at Google's 16-segment foreground budget even if the provider keeps issuing new tokens", async () => {
		const { fetch, requests } = stub(
			...Array.from({ length: 17 }, (_, index) =>
				sse(
					completed(`hop-${index + 1}`, "requires_continuation", {
						continuation_token: `token-${index + 1}`,
					}),
				),
			),
		);
		expect(await send(fetch, [initial]).result()).toMatchObject({
			stopReason: "length",
			rawStopReason: "requires_continuation",
			responseId: "hop-16",
		});
		expect(requests).toHaveLength(16);
	});

	it.each([
		{ finalStatus: "completed" as const, expectedStop: "stop" as const },
		{ finalStatus: "requires_action" as const, expectedStop: "toolUse" as const },
	])(
		"recovers clamped empty-reply incomplete turns under streamSimple into $finalStatus and updates threadState and usage",
		async ({ finalStatus, expectedStop }) => {
			const narrowModel: Model<"google-interactions"> = { ...model, contextWindow: 400_000, maxTokens: 65_536 };
			// Prior measured usage + large unmeasured trailing message clamps Hop 1 below 65,536,
			// while Hop 1's reported initial_input_tokens proves plenty of exact context room.
			const prior: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: narrowModel.api,
				provider: narrowModel.provider,
				model: narrowModel.id,
				usage: {
					input: 200_000,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 200_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			};
			const bigFollowUp = prompt("x".repeat(140_000 * 3.5)); // 140k estimated trailing -> margin 21k -> Hop 1 clamped to 39,000
			const hop1 = sse(
				completed("inc-hop-1", "incomplete", {
					continuation_token: "inc-token-1",
					usage: {
						initial_input_tokens: 310_000,
						total_input_tokens: 310_000,
						total_cached_tokens: 300_000,
						total_output_tokens: 30_000,
						total_thought_tokens: 9_000,
						total_tokens: 349_000,
					},
				}),
			);
			const hop2 =
				finalStatus === "completed"
					? sse(
							begin(0, { type: "model_output" }),
							delta(0, { type: "text", text: "Recovered answer" }),
							end(0),
							completed("rec-hop-2", "completed", {
								usage: {
									total_input_tokens: 349_000,
									total_cached_tokens: 340_000,
									total_output_tokens: 5_000,
									total_thought_tokens: 1_000,
									total_tokens: 355_000,
								},
							}),
						)
					: sse(
							begin(0, { type: "function_call", name: tool.name, id: "call-1", arguments: { region: "west" } }),
							end(0),
							completed("rec-hop-2", "requires_action", {
								usage: {
									total_input_tokens: 349_000,
									total_cached_tokens: 340_000,
									total_output_tokens: 5_000,
									total_thought_tokens: 1_000,
									total_tokens: 355_000,
								},
							}),
						);
			const { fetch, bodies } = stub(hop1, hop2, answer("chained-after-recovery"));
			const result = await streamSimple(
				narrowModel,
				normalizeContext({ tools: [tool], messages: [initial, prior, bigFollowUp] }),
				{ apiKey: "offline-key", fetch, sessionId: `rec-${finalStatus}`, maxRetries: 0 },
			).result();
			expect(result.stopReason).toBe(expectedStop);
			expect(result.responseId).toBe("rec-hop-2");
			expect(bodies[0].generation_config?.max_output_tokens).toBe(39_000);
			expect(bodies[1]).toMatchObject({
				previous_interaction_id: "inc-hop-1",
				continuation_token: "inc-token-1",
				generation_config: { max_output_tokens: 65_536 },
			});
			expect(bodies[1].input).toBeUndefined();
			expect(result.usage).toMatchObject({
				input: 10_000,
				cacheRead: 300_000,
				output: 45_000,
				reasoning: 10_000,
				totalTokens: 355_000,
			});
			expect(result.usage.cost.input).toBeCloseTo(((10_000 + 9_000) * 3) / 1e6, 13);
			expect(result.usage.cost.cacheRead).toBeCloseTo(((300_000 + 340_000) * 0.15) / 1e6, 13);
			expect(result.usage.cost.output).toBeCloseTo((45_000 * 15) / 1e6, 13);
			const nextMessages =
				finalStatus === "requires_action"
					? [initial, prior, bigFollowUp, result, toolResult()]
					: [initial, prior, bigFollowUp, result, next];
			const chained = await streamSimple(narrowModel, normalizeContext({ tools: [tool], messages: nextMessages }), {
				apiKey: "offline-key",
				fetch,
				sessionId: `rec-${finalStatus}`,
				maxRetries: 0,
			}).result();
			expect(chained.stopReason).toBe("stop");
			expect(bodies[2].previous_interaction_id).toBe("rec-hop-2");
		},
	);

	it("allows at most one bounded Long Decode extension hop on default 65,536 empty-reply incomplete within contextWindow", async () => {
		const narrowModel: Model<"google-interactions"> = { ...model, contextWindow: 400_000, maxTokens: 65_536 };
		// At least half the budget was spent on reasoning, so this can extend to 131,072.
		const fullRoomStub = stub(
			sse(
				completed("ext-1", "incomplete", {
					continuation_token: "tok-1",
					usage: {
						initial_input_tokens: 200_000,
						total_input_tokens: 200_000,
						total_output_tokens: 32_768,
						total_thought_tokens: 32_768,
					},
				}),
			),
			answer("ext-2", "Done after extension"),
		);
		const recovered = await streamSimple(narrowModel, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: fullRoomStub.fetch,
			maxRetries: 0,
		}).result();
		expect(recovered.stopReason).toBe("stop");
		expect(recovered.content).toEqual([{ type: "text", text: "Done after extension" }]);
		expect(fullRoomStub.bodies[0].generation_config?.max_output_tokens).toBe(65_536);
		expect(fullRoomStub.bodies[1].generation_config?.max_output_tokens).toBe(131_072);

		// Tight room (100,000) -> caps extension at exactContextRoom and does NOT extend a second time.
		const tightStub = stub(
			sse(
				completed("tight-1", "incomplete", {
					continuation_token: "tok-1",
					usage: {
						initial_input_tokens: 300_000,
						total_input_tokens: 300_000,
						total_thought_tokens: 65_536,
					},
				}),
			),
			sse(
				completed("tight-2", "incomplete", {
					continuation_token: "tok-2",
					usage: {
						total_input_tokens: 365_536,
						total_thought_tokens: 34_464,
					},
				}),
			),
		);
		const capped = await streamSimple(narrowModel, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: tightStub.fetch,
			maxRetries: 0,
		}).result();
		expect(capped).toMatchObject({
			stopReason: "length",
			rawStopReason: "incomplete",
			responseId: "tight-2",
			errorMessage: "Response was truncated because available context limited output to 100,000 tokens.",
		});
		expect(tightStub.bodies).toHaveLength(2);
		expect(tightStub.bodies[1].generation_config?.max_output_tokens).toBe(100_000);

		// Even with plenty of room, never extends a second time beyond 2 * model.maxTokens.
		const singleExtStub = stub(
			sse(
				completed("one-1", "incomplete", {
					continuation_token: "tok-1",
					usage: {
						initial_input_tokens: 100_000,
						total_input_tokens: 100_000,
						total_thought_tokens: 65_536,
					},
				}),
			),
			sse(
				completed("one-2", "incomplete", {
					continuation_token: "tok-2",
					usage: {
						total_input_tokens: 165_536,
						total_thought_tokens: 65_536,
					},
				}),
			),
		);
		const stoppedAfterOne = await streamSimple(narrowModel, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: singleExtStub.fetch,
			maxRetries: 0,
		}).result();
		expect(stoppedAfterOne).toMatchObject({ stopReason: "length", rawStopReason: "incomplete", responseId: "one-2" });
		expect(stoppedAfterOne.errorMessage).toBeUndefined();
		expect(singleExtStub.bodies).toHaveLength(2);
		expect(singleExtStub.bodies[1].generation_config?.max_output_tokens).toBe(131_072);
	});

	it("never exceeds an explicit options.maxTokens or an onPayload max_output_tokens override on incomplete", async () => {
		const incompleteHop = () =>
			sse(
				completed("capped-1", "incomplete", {
					continuation_token: "tok-1",
					usage: {
						initial_input_tokens: 10_000,
						total_input_tokens: 10_000,
						total_thought_tokens: 20_000,
					},
				}),
			);
		const explicitSimple = stub(incompleteHop());
		const r1 = await streamSimple(model, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: explicitSimple.fetch,
			maxTokens: 20_000,
			maxRetries: 0,
		}).result();
		expect(r1).toMatchObject({ stopReason: "length", rawStopReason: "incomplete" });
		expect(explicitSimple.bodies).toHaveLength(1);

		const onPayloadReturn = stub(incompleteHop());
		const r2 = await streamSimple(model, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: onPayloadReturn.fetch,
			maxRetries: 0,
			onPayload: (payload) => {
				const req = payload as CreateBody;
				return { ...req, generation_config: { ...req.generation_config, max_output_tokens: 20_000 } };
			},
		}).result();
		expect(r2).toMatchObject({ stopReason: "length", rawStopReason: "incomplete" });
		expect(onPayloadReturn.bodies).toHaveLength(1);

		const onPayloadMutate = stub(incompleteHop());
		const r3 = await streamSimple(model, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: onPayloadMutate.fetch,
			maxRetries: 0,
			onPayload: (payload) => {
				(payload as CreateBody).generation_config!.max_output_tokens = 20_000;
				return undefined;
			},
		}).result();
		expect(r3).toMatchObject({ stopReason: "length", rawStopReason: "incomplete" });
		expect(onPayloadMutate.bodies).toHaveLength(1);

		// Clamped explicit options.maxTokens can recover up to the explicit cap, but never beyond it.
		const narrowModel: Model<"google-interactions"> = { ...model, contextWindow: 400_000, maxTokens: 65_536 };
		const prior: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: narrowModel.api,
			provider: narrowModel.provider,
			model: narrowModel.id,
			usage: {
				input: 200_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 200_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		const clampedExplicit = stub(
			sse(
				completed("clamped-1", "incomplete", {
					continuation_token: "tok-1",
					usage: { initial_input_tokens: 300_000, total_input_tokens: 300_000, total_thought_tokens: 39_000 },
				}),
			),
			sse(
				completed("clamped-2", "incomplete", {
					continuation_token: "tok-2",
					usage: { total_input_tokens: 339_000, total_thought_tokens: 11_000 },
				}),
			),
		);
		const r4 = await streamSimple(
			narrowModel,
			normalizeContext({ messages: [initial, prior, prompt("x".repeat(140_000 * 3.5))] }),
			{ apiKey: "offline-key", fetch: clampedExplicit.fetch, maxTokens: 50_000, maxRetries: 0 },
		).result();
		expect(r4).toMatchObject({ stopReason: "length", rawStopReason: "incomplete", responseId: "clamped-2" });
		expect(clampedExplicit.bodies.map((b) => b.generation_config?.max_output_tokens)).toEqual([39_000, 50_000]);
	});

	it.each(["requires_continuation", "incomplete"] as const)(
		"continues stateless store=false %s hops when Google omits interaction.id",
		async (firstStatus) => {
			const hop1: Interactions.InteractionSSEEvent = {
				event_type: "interaction.completed",
				interaction: {
					id: undefined as unknown as string,
					status: firstStatus,
					continuation_token: "stateless-tok",
					usage: {
						initial_input_tokens: 1_000,
						total_input_tokens: 1_000,
						total_thought_tokens: 65_536,
					},
				},
			};
			const { fetch, bodies } = stub(
				sse(hop1),
				sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text: "Stateless reply" }), end(0), {
					event_type: "interaction.completed",
					interaction: { id: undefined as unknown as string, status: "completed" },
				}),
			);
			const result = await send(fetch, [initial], { store: false }).result();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toEqual([{ type: "text", text: "Stateless reply" }]);
			expect(bodies).toHaveLength(2);
			expect(bodies[1].continuation_token).toBe("stateless-tok");
			expect(bodies[1].previous_interaction_id).toBeUndefined();
			expect(bodies[1].input).toEqual(bodies[0].input);
			if (firstStatus === "incomplete") {
				expect(bodies[1].generation_config?.max_output_tokens).toBe(131_072);
			}
		},
	);

	it("recovers incomplete turns that emitted thinking summaries with zero visible reply and preserves all thought steps", async () => {
		const hop1 = sse(
			begin(0, { type: "thought" }),
			delta(0, { type: "thought_summary", content: { type: "text", text: "Thinking part 1" } }),
			delta(0, { type: "thought_signature", signature: "c2lnMQ==" }),
			end(0),
			completed("think-1", "incomplete", {
				continuation_token: "think-tok",
				usage: {
					initial_input_tokens: 10_000,
					total_input_tokens: 10_000,
					total_output_tokens: 5_536,
					total_thought_tokens: 60_000,
				},
			}),
		);
		const hop2 = sse(
			begin(0, { type: "thought" }),
			delta(0, { type: "thought_summary", content: { type: "text", text: "Thinking part 2" } }),
			delta(0, { type: "thought_signature", signature: "c2lnMg==" }),
			end(0),
			begin(1, { type: "model_output" }),
			delta(1, { type: "text", text: "Final visible answer" }),
			end(1),
			completed("think-2", "completed", {
				usage: {
					total_input_tokens: 75_536,
					total_output_tokens: 200,
					total_thought_tokens: 500,
				},
			}),
		);
		const { fetch, bodies } = stub(hop1, hop2);
		const result = await streamSimple(model, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch,
			reasoning: "high",
			maxRetries: 0,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.responseId).toBe("think-2");
		expect(bodies[1].generation_config?.max_output_tokens).toBe(131_072);
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "Thinking part 1", thinkingSignature: "c2lnMQ==" },
			{ type: "thinking", thinking: "Thinking part 2", thinkingSignature: "c2lnMg==" },
			{ type: "text", text: "Final visible answer" },
		]);
		expect(result.googleInteractionsReplay?.steps).toEqual([
			{ type: "thought", summary: [{ type: "text", text: "Thinking part 1" }], signature: "c2lnMQ==" },
			{ type: "thought", summary: [{ type: "text", text: "Thinking part 2" }], signature: "c2lnMg==" },
			{ type: "model_output", content: [{ type: "text", text: "Final visible answer" }] },
		]);
	});

	it.each([
		{
			label: "no remaining context headroom",
			contextWindow: 400_000,
			usage: { initial_input_tokens: 340_000, total_input_tokens: 340_000, total_thought_tokens: 65_536 },
			options: {},
		},
		{
			label: "missing usage on hop 1",
			contextWindow: 400_000,
			usage: undefined,
			options: {},
		},
		{
			label: "disableContinuation is true",
			contextWindow: 400_000,
			usage: { initial_input_tokens: 10_000, total_input_tokens: 10_000, total_thought_tokens: 65_536 },
			options: { disableContinuation: true },
		},
	])(
		"stops as length/incomplete without Hop 2 or polluting threadState when $label",
		async ({ label, contextWindow, usage, options }) => {
			const testModel: Model<"google-interactions"> = { ...model, contextWindow, maxTokens: 65_536 };
			const { fetch, bodies } = stub(
				answer("good-1", "prior reply"),
				sse(completed("inc-2", "incomplete", { continuation_token: "unused-tok", usage })),
				answer("after-3", "recovered on next turn"),
			);
			const sessionId = `no-headroom-${label}`;
			const first = await streamSimple(testModel, normalizeContext({ messages: [initial] }), {
				apiKey: "offline-key",
				fetch,
				sessionId,
				maxRetries: 0,
			}).result();
			const second = await streamSimple(testModel, normalizeContext({ messages: [initial, first, next] }), {
				apiKey: "offline-key",
				fetch,
				sessionId,
				maxRetries: 0,
				...options,
			}).result();
			expect(second).toMatchObject({ stopReason: "length", rawStopReason: "incomplete", responseId: "inc-2" });
			expect(bodies).toHaveLength(2);
			const third = await streamSimple(
				testModel,
				normalizeContext({ messages: [initial, first, next, second, prompt("try again")] }),
				{ apiKey: "offline-key", fetch, sessionId, maxRetries: 0 },
			).result();
			expect(third.stopReason).toBe("stop");
			// `inc-2` produced no steps and did not pollute threadState, so turn 3 chains onto the prior valid parent `good-1`.
			expect(bodies[2].previous_interaction_id).toBe("good-1");
		},
	);

	it.each([
		{ label: "sendHop HTTP 500", detail: "Backend unavailable", hop2: () => rejection(500, "Backend unavailable") },
		{
			label: "readInteraction pre-output SSE error",
			detail: "Stream failed before output",
			hop2: () =>
				sse(
					{ event_type: "interaction.created", interaction: { id: "hop-2", status: "in_progress" } },
					{ event_type: "error", error: { code: "internal", message: "Stream failed before output" } },
				),
		},
		{
			label: "readInteraction failed status before output",
			detail: "Google Interactions stream ended with status: failed",
			hop2: () =>
				sse(completed("hop-2", "failed", { usage: { total_input_tokens: 999, total_output_tokens: 999 } })),
		},
	])("falls back cleanly to Hop 1 incomplete result when recovery hop fails with $label", async ({ detail, hop2 }) => {
		const hop1Usage: Interactions.Usage = {
			initial_input_tokens: 100_000,
			total_input_tokens: 100_000,
			total_cached_tokens: 80_000,
			total_output_tokens: 3_000,
			total_thought_tokens: 32_000,
			total_tokens: 135_000,
		};
		const narrowModel: Model<"google-interactions"> = { ...model, contextWindow: 400_000, maxTokens: 65_536 };
		const prior: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: narrowModel.api,
			provider: narrowModel.provider,
			model: narrowModel.id,
			usage: {
				input: 200_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 200_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		const bigFollowUp = prompt("x".repeat(140_000 * 3.5));
		const { fetch, bodies } = stub(
			sse(completed("inc-hop-1", "incomplete", { continuation_token: "tok-1", usage: hop1Usage })),
			hop2(),
		);
		const result = await streamSimple(narrowModel, normalizeContext({ messages: [initial, prior, bigFollowUp] }), {
			apiKey: "offline-key",
			fetch,
			maxRetries: 0,
		}).result();
		expect(bodies).toHaveLength(2);
		expect(result).toMatchObject({
			stopReason: "length",
			rawStopReason: "incomplete",
			responseId: "inc-hop-1",
			errorMessage: expect.stringContaining(detail),
			usage: {
				input: 20_000,
				cacheRead: 80_000,
				output: 35_000,
				reasoning: 32_000,
				totalTokens: 135_000,
			},
		});
		expect(isRecoverableLength(result, narrowModel.maxTokens)).toBe(true);
	});

	it("surfaces context-overflow errors and post-output failures on recovery hops instead of falling back", async () => {
		const hop1 = () =>
			sse(
				completed("inc-1", "incomplete", {
					continuation_token: "tok-1",
					usage: { initial_input_tokens: 100_000, total_input_tokens: 100_000, total_thought_tokens: 65_536 },
				}),
			);
		const overflowStub = stub(
			hop1(),
			rejection(400, "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)"),
		);
		const overflowResult = await send(overflowStub.fetch, [initial]).result();
		expect(overflowResult.stopReason).toBe("error");
		expect(overflowResult.errorMessage).toContain("exceeds the maximum");

		const postOutputStub = stub(
			hop1(),
			sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text: "Started" }), {
				event_type: "error",
				error: { code: "internal", message: "Mid-recovery failure" },
			}),
		);
		const postOutputResult = await send(postOutputStub.fetch, [initial]).result();
		expect(postOutputResult).toMatchObject({
			stopReason: "error",
			rawStopReason: "internal",
			errorMessage: "Mid-recovery failure",
		});

		const controller = new AbortController();
		const abortFetch: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			const body = (await request.json()) as CreateBody;
			if (!body.continuation_token) return hop1();
			controller.abort();
			throw new DOMException("Aborted", "AbortError");
		};
		const abortedResult = await send(abortFetch, [initial], { signal: controller.signal }).result();
		expect(abortedResult.stopReason).toBe("aborted");
	});

	it("emits only the current model steps from an echoed deferred GET", async () => {
		const currentSteps: Interactions.Step[] = [
			{ type: "thought", summary: [{ type: "text", text: "Checking both" }], signature: "new-thought" },
			{ type: "function_call", id: "call-new-1", name: tool.name, arguments: { region: "west" } },
			{ type: "function_call", id: "call-new-2", name: tool.name, arguments: { region: "west" } },
		];
		const steps: Interactions.Step[] = [
			{ type: "user_input", content: [{ type: "text", text: "Earlier question" }] },
			{ type: "model_output", content: [{ type: "text", text: "Old answer" }] },
			{ type: "user_input", content: [{ type: "text", text: "Check the status" }] },
			{ type: "thought", summary: [{ type: "text", text: "Checking west" }], signature: "old-thought" },
			{ type: "function_call", id: "call-old", name: tool.name, arguments: { region: "west" } },
			{
				type: "function_result",
				call_id: "call-old",
				name: tool.name,
				result: [{ type: "text", text: "west result" }],
			},
			...currentSteps,
		];
		const { fetch } = stub(Response.json({ id: "job-echo", model: model.id, status: "requires_action", steps }));
		const events = fetchDeferred(
			model,
			{ id: "job-echo", provider: model.provider, api: model.api, modelId: model.id },
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		);
		const calls = [];
		for await (const event of events) if (event.type === "toolcall_end") calls.push(event.toolCall);
		const result = await events.result();
		expect(result.stopReason).toBe("toolUse");
		expect(calls.map((call) => call.id)).toEqual(["call-new-1", "call-new-2"]);
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "Checking both", thinkingSignature: "new-thought" },
			{ type: "toolCall", id: "call-new-1", name: tool.name, arguments: { region: "west" } },
			{ type: "toolCall", id: "call-new-2", name: tool.name, arguments: { region: "west" } },
		]);
		expect(result.googleInteractionsReplay?.steps).toEqual(currentSteps);
	});

	it("does not inflate fetchDeferred totalTokens when multi-hop total_input_tokens exceeds initial_input_tokens", async () => {
		const deferredUsage: Interactions.Usage = {
			initial_input_tokens: 10_000,
			total_input_tokens: 25_000,
			total_cached_tokens: 18_000,
			total_output_tokens: 1_000,
			total_thought_tokens: 500,
			total_tool_use_tokens: 200,
			total_tokens: 26_700,
		};
		const { fetch } = stub(
			Response.json({
				id: "job-multi",
				model: model.id,
				status: "completed",
				usage: deferredUsage,
				steps: [{ type: "model_output", content: [{ type: "text", text: "Deferred multi-hop reply" }] }],
			}),
		);
		const result = await fetchDeferred(
			model,
			{ id: "job-multi", provider: model.provider, api: model.api, modelId: model.id },
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(result.usage).toMatchObject({
			input: 0,
			cacheRead: 18_000,
			output: 1_500,
			reasoning: 500,
			totalTokens: 11_700,
		});
		// Cost still charges for the re-prefilled uncached input (25,000 - 18,000 + 200 tool input = 7,200).
		expect(result.usage.cost.input).toBeCloseTo((7_200 * 3) / 1e6, 13);
		expect(result.usage.cost.cacheRead).toBeCloseTo((18_000 * 0.15) / 1e6, 13);
		expect(result.usage.cost.output).toBeCloseTo((1_500 * 15) / 1e6, 13);
	});

	it("preserves billed tokens and cost when aborted as the completion snapshot arrives", async () => {
		const controller = new AbortController();
		const { fetch } = stub(sse(completed("aborted", "completed", { usage: billedUsage })));
		const result = await send(fetch, [initial], {
			signal: controller.signal,
			onProviderStreamEvent: (event) => {
				if ((event as Interactions.InteractionSSEEvent).event_type === "interaction.completed") controller.abort();
			},
		}).result();
		expect(result).toMatchObject({
			stopReason: "aborted",
			usage: {
				totalTokens: 795,
				cost: { input: expect.closeTo(billedInputCost, 13), output: expect.closeTo(billedOutputCost, 13) },
			},
		});
		expect(result.usage.cost.total).toBeCloseTo(billedInputCost + billedOutputCost, 13);
	});

	it.each(["failed", "cancelled"])("preserves billed tokens and cost on terminal %s", async (status) => {
		const { fetch } = stub(
			sse(completed("stream", status, { usage: billedUsage })),
			Response.json({ id: "job", model: model.id, status, usage: billedUsage }),
		);
		const streamed = await send(fetch, [initial]).result();
		const deferred = await fetchDeferred(
			model,
			{ id: "job", provider: model.provider, api: model.api, modelId: model.id },
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		).result();
		for (const result of [streamed, deferred]) {
			expect(result).toMatchObject({
				stopReason: "error",
				rawStopReason: status,
				usage: {
					totalTokens: 795,
					cost: { input: expect.closeTo(billedInputCost, 13), output: expect.closeTo(billedOutputCost, 13) },
				},
			});
			expect(result.usage.cost.total).toBeCloseTo(billedInputCost + billedOutputCost, 13);
		}
	});

	it("honors disableContinuation and reports incomplete, terminal failures, and SSE errors", async () => {
		const { fetch } = stub(
			sse(completed("one", "requires_continuation", { continuation_token: "not-used" })),
			sse(completed("two", "incomplete")),
			sse(completed("three", "budget_exceeded")),
			sse({ event_type: "error", error: { message: "Google decode failed", code: "decode_failure" } }),
		);
		const stopped = await send(fetch, [initial], { disableContinuation: true }).result();
		expect(stopped).toMatchObject({
			stopReason: "length",
			rawStopReason: "requires_continuation",
		});
		expect(isRecoverableLength(stopped, model.maxTokens)).toBe(false);
		expect(await send(fetch, [initial]).result()).toMatchObject({
			stopReason: "length",
			rawStopReason: "incomplete",
		});
		expect(await send(fetch, [initial]).result()).toMatchObject({
			stopReason: "error",
			rawStopReason: "budget_exceeded",
		});
		expect(await send(fetch, [initial]).result()).toMatchObject({
			stopReason: "error",
			rawStopReason: "decode_failure",
			errorMessage: "Google decode failed",
		});
	});

	it("marks SSE deadline_exceeded errors retryable and recovers through retryAssistantCall", async () => {
		const { fetch, requests } = stub(
			sse({
				event_type: "error",
				error: { code: "deadline_exceeded", message: "Deadline expired before operation could complete." },
			}),
			answer("recovered"),
		);
		let attempts = 0;
		const firstErrors: boolean[] = [];
		const result = await retryAssistantCall(
			async () => {
				attempts++;
				const message = await send(fetch, [initial]).result();
				if (attempts === 1) firstErrors.push(isRetryableAssistantError(message));
				return message;
			},
			{ enabled: true, maxRetries: 2, baseDelayMs: 0 },
			undefined,
		);
		expect(firstErrors).toEqual([true]);
		expect(attempts).toBe(2);
		expect(requests).toHaveLength(2);
		expect(result).toMatchObject({ stopReason: "stop", responseId: "recovered" });
	});

	it.each([
		{ name: "zero events", events: [] as Interactions.InteractionSSEEvent[] },
		{
			name: "cutoff after interaction.created",
			events: [
				{ event_type: "interaction.created", interaction: { id: "cut-1", status: "in_progress" } },
			] as Interactions.InteractionSSEEvent[],
		},
		{
			name: "cutoff after step delta without interaction.completed",
			events: [
				{ event_type: "interaction.created", interaction: { id: "cut-2", status: "in_progress" } },
				begin(0, { type: "model_output" }),
				delta(0, { type: "text", text: "Partial" }),
			] as Interactions.InteractionSSEEvent[],
		},
	])("classifies premature HTTP 200 SSE EOF as a retryable terminal-event error ($name)", async ({ events }) => {
		const { fetch } = stub(sse(...events));
		const message = await send(fetch, [initial]).result();
		expect(message.stopReason).toBe("error");
		expect(message.rawStopReason).toBeUndefined();
		expect(message.errorMessage).toBe("Google Interactions stream ended before a terminal response event");
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it.each([
		{
			name: "retryable deadline_exceeded",
			errors: [{ code: "deadline_exceeded", message: "Deadline expired before operation could complete." }],
			expectedRawStopReason: "deadline_exceeded",
			expectedMessage: "Deadline expired before operation could complete.",
			expectedRetryable: true,
		},
		{
			name: "retryable service_unavailable",
			errors: [{ code: "service_unavailable", message: "The service is currently down." }],
			expectedRawStopReason: "service_unavailable",
			expectedMessage: "The service is currently down.",
			expectedRetryable: true,
		},
		{
			name: "retryable unavailable message",
			errors: [{ code: "unavailable", message: "The service is temporarily unavailable." }],
			expectedRawStopReason: "unavailable",
			expectedMessage: "The service is temporarily unavailable.",
			expectedRetryable: true,
		},
		{
			name: "non-retryable invalid_argument",
			errors: [{ code: "invalid_argument", message: "Invalid video format." }],
			expectedRawStopReason: "invalid_argument",
			expectedMessage: "Invalid video format.",
			expectedRetryable: false,
		},
		{
			name: "code-only non-retryable invalid_argument does not fall back to retryable failed message",
			errors: [{ code: "invalid_argument" }],
			expectedRawStopReason: "invalid_argument",
			expectedMessage: "Google Interactions error: invalid_argument",
			expectedRetryable: false,
		},
		{
			name: "code-only retryable deadline_exceeded surfaces code and stays retryable",
			errors: [{ code: "deadline_exceeded" }],
			expectedRawStopReason: "deadline_exceeded",
			expectedMessage: "Google Interactions error: deadline_exceeded",
			expectedRetryable: true,
		},
		{
			name: "missing error code preserves status",
			errors: [{ message: "Opaque failure without code." }],
			expectedRawStopReason: "failed",
			expectedMessage: "Opaque failure without code.",
			expectedRetryable: false,
		},
		{
			name: "absent errors on status failed is retryable",
			errors: undefined,
			expectedRawStopReason: "failed",
			expectedMessage: "Google Interactions stream ended with status: failed",
			expectedRetryable: true,
		},
	])(
		"extracts interaction.errors on failed interaction.completed ($name)",
		async ({ errors, expectedRawStopReason, expectedMessage, expectedRetryable }) => {
			const { fetch } = stub(sse(completed("failed-1", "failed", errors ? { errors } : undefined)));
			const message = await send(fetch, [initial]).result();
			expect(message).toMatchObject({
				stopReason: "error",
				rawStopReason: expectedRawStopReason,
				errorMessage: expectedMessage,
			});
			expect(isRetryableAssistantError(message)).toBe(expectedRetryable);
		},
	);

	it("keeps status cancelled without interaction.errors non-retryable", async () => {
		const { fetch } = stub(sse(completed("cancelled-1", "cancelled")));
		const message = await send(fetch, [initial]).result();
		expect(message).toMatchObject({
			stopReason: "error",
			rawStopReason: "cancelled",
			errorMessage: "Google Interactions stream ended with status: cancelled",
		});
		expect(isRetryableAssistantError(message)).toBe(false);
	});

	it("retries opaque mid-stream status: failed through retryAssistantCall without corrupting the stored anchor", async () => {
		const sessionId = "retry-opaque-failed-session";
		const { fetch, bodies } = stub(
			answer("turn-1"),
			sse(
				{ event_type: "interaction.created", interaction: { id: "turn-2-failed", status: "in_progress" } },
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_signature", signature: "partial-sig" }),
				begin(1, { type: "model_output" }),
				delta(1, { type: "text", text: "Partial reply" }),
				completed("turn-2-failed", "failed"),
			),
			answer("turn-2-recovered"),
		);
		const first = await send(fetch, [initial], { sessionId }).result();
		expect(first).toMatchObject({ stopReason: "stop", responseId: "turn-1" });
		const followUp: UserMessage = { role: "user", content: "continue", timestamp: 2 };
		let attempts = 0;
		const result = await retryAssistantCall(
			async () => {
				attempts++;
				return await send(fetch, [initial, first, followUp], { sessionId }).result();
			},
			{ enabled: true, maxRetries: 2, baseDelayMs: 0 },
			undefined,
		);
		expect(attempts).toBe(2);
		expect(result).toMatchObject({ stopReason: "stop", responseId: "turn-2-recovered" });
		expect(bodies).toHaveLength(3);
		expect(bodies[1]).toMatchObject({ previous_interaction_id: "turn-1" });
		expect(bodies[2]).toMatchObject({ previous_interaction_id: "turn-1" });
	});

	it("extracts interaction.errors code and message on failed fetchDeferred", async () => {
		const { fetch } = stub(
			Response.json({
				id: "job-failed",
				model: model.id,
				status: "failed",
				errors: [{ code: "deadline_exceeded", message: "Deadline expired before operation could complete." }],
			}),
		);
		const deferred = await fetchDeferred(
			model,
			{ id: "job-failed", provider: model.provider, api: model.api, modelId: model.id },
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		).result();
		expect(deferred).toMatchObject({
			stopReason: "error",
			rawStopReason: "deadline_exceeded",
			errorMessage: "Deadline expired before operation could complete.",
		});
		expect(isRetryableAssistantError(deferred)).toBe(true);
	});
});

describe("Google Interactions stored result recovery", () => {
	const created: Interactions.InteractionCreatedEvent = {
		event_type: "interaction.created",
		interaction: { id: "fg", status: "in_progress" },
	};

	it("confirms a closed signed thought and tool once when GET splits the streamed summary", async () => {
		const thought: Interactions.ThoughtStep = {
			type: "thought",
			signature: "signed",
			summary: [
				{ type: "text", text: "Checking " },
				{ type: "text", text: "the result" },
			],
		};
		const call: Interactions.FunctionCallStep = {
			type: "function_call",
			id: "edit",
			name: tool.name,
			arguments: { region: "west" },
		};
		const { fetch, requests } = stub(
			sse(
				created,
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "Checking the " } }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "result" } }),
				delta(0, { type: "thought_signature", signature: "signed" }),
				end(0),
				begin(1, call),
				end(1),
			),
			Response.json({ id: "fg", status: "requires_action", steps: [thought, call] }),
		);
		const events = send(fetch, [initial]);
		const received = [];
		for await (const event of events) received.push(event.type);
		const result = await events.result();
		expect(result.stopReason).toBe("toolUse");
		expect(result.googleInteractionsReplay?.steps).toEqual([thought, call]);
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "Checking the result", thinkingSignature: "signed" },
			{ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments },
		]);
		expect(received).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"toolcall_start",
			"toolcall_end",
			"done",
		]);
		expect(requests.map((request) => request.method)).toEqual(["POST", "GET"]);
	});

	it.each(["text", "metadata", "image", "signature"])("rejects a stored thought with different %s", async (change) => {
		const { fetch, requests } = stub(
			sse(
				created,
				begin(0, { type: "thought", signature: "signed", summary: [{ type: "text", text: "one two" }] }),
				end(0),
			),
			Response.json({
				id: "fg",
				status: "completed",
				steps: [
					{
						type: "thought",
						signature: change === "signature" ? "other" : "signed",
						summary: [
							{ type: "text", text: "one " },
							...(change === "image" ? [{ type: "image", data: imageData, mime_type: "image/png" }] : []),
							{
								type: "text",
								text: change === "text" ? "too" : "two",
								...(change === "metadata" && { annotations: [] }),
							},
						],
					},
				],
			}),
		);
		const result = await send(fetch, [initial]).result();
		expect(isRetryableAssistantError(result)).toBe(true);
		expect(result.googleInteractionsReplay).toBeUndefined();
		expect(requests).toHaveLength(2);
	});

	it("recovers the missing suffix and terminal usage from the same job, even when the first GET arrives too early", async () => {
		const notReady = rejection(500, "Result not ready");
		notReady.headers.set("retry-after", "0");
		const { fetch, requests, bodies } = stub(
			sse(created, begin(0, { type: "model_output" }), delta(0, { type: "text", text: "first" })),
			notReady,
			Response.json({
				id: "fg",
				status: "completed",
				usage: billedUsage,
				steps: [
					{
						type: "model_output",
						content: [
							{ type: "text", text: "fir" },
							{ type: "text", text: "st last" },
						],
					},
				],
			}),
			answer("following"),
		);
		const stream = streamSimple(model, normalizeContext({ messages: [initial] }), {
			apiKey: "offline",
			fetch,
			sessionId: "fg",
		});
		const deltas = [];
		for await (const event of stream) if (event.type === "text_delta") deltas.push(event.delta);
		const result = await stream.result();
		expect(deltas).toEqual(["first", " last"]);
		expect(result.recoveryDurationMs).toBeUndefined();
		expect(result).toMatchObject({
			stopReason: "stop",
			responseId: "fg",
			content: [{ type: "text", text: "first last" }],
			usage: { totalTokens: 795 },
		});
		expect(requests.map((request) => request.method)).toEqual(["POST", "GET", "GET"]);
		expect(new URL(requests[1].url).pathname).toBe("/v1beta/interactions/fg");
		expect(new URL(requests[1].url).searchParams.get("stream")).not.toBe("true");
		expect(bodies[0]).toMatchObject({ background: false, stream: true });
		await streamSimple(model, normalizeContext({ messages: [initial, result, next] }), {
			apiKey: "offline",
			fetch,
			sessionId: "fg",
		}).result();
		expect(bodies[1].previous_interaction_id).toBe("fg");
	});

	it("confirms a completed streamed tool once, excluding historical calls from the stored result", async () => {
		const call: Interactions.FunctionCallStep = {
			type: "function_call",
			name: tool.name,
			id: "new",
			arguments: { region: "west" },
		};
		const prior = await send(stub(toolAnswer("prior")).fetch, [initial], { store: false }).result();
		const resultMessage: ToolResultMessage = {
			...toolResult(),
			isError: false,
			content: [{ type: "text", text: "done" }],
		};
		const { fetch, requests } = stub(
			sse(
				created,
				begin(0, { ...call, arguments: {} }),
				delta(0, { type: "arguments_delta", arguments: '{"region":"west"}' }),
				end(0),
			),
			Response.json({
				id: "fg",
				status: "requires_action",
				steps: [
					{ type: "user_input", content: [{ type: "text", text: "initial prompt" }] },
					{ ...call, id: "call-1" },
					{ type: "function_result", call_id: "call-1", name: tool.name, result: resultMessage.content },
					call,
				],
			}),
		);
		const events = send(fetch, [initial, prior, resultMessage]);
		const calls = [];
		for await (const event of events) if (event.type === "toolcall_end") calls.push(event.toolCall);
		const result = await events.result();
		expect(result).toMatchObject({ stopReason: "toolUse", googleInteractionsReplay: { steps: [call] } });
		expect(calls).toEqual([{ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments }]);
		expect(requests).toHaveLength(2);
	});

	it("finishes an open model step and a partial thought summary without repeating emitted text", async () => {
		const thought: Interactions.ThoughtStep = {
			type: "thought",
			summary: [
				{ type: "text", text: "che" },
				{ type: "text", text: "cking" },
			],
			signature: "signed",
		};
		const text = { type: "model_output", content: [{ type: "text", text: "answer" }] };
		const { fetch } = stub(
			sse(created, begin(0, { type: "model_output" })),
			Response.json({ id: "fg", status: "completed", steps: [text] }),
			sse(
				created,
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "check" } }),
			),
			Response.json({ id: "fg", status: "completed", steps: [thought, text] }),
		);
		expect((await send(fetch, [initial]).result()).content).toEqual([{ type: "text", text: "answer" }]);
		const events = send(fetch, [initial]);
		const deltas = [];
		for await (const event of events) if (event.type === "thinking_delta") deltas.push(event.delta);
		expect(deltas).toEqual(["check", "ing"]);
		expect((await events.result()).content).toEqual([
			{ type: "thinking", thinking: "checking", thinkingSignature: "signed" },
			{ type: "text", text: "answer" },
		]);
	});

	it.each(["west", "east"])("publishes only a proven completion of partial arguments for %s", async (region) => {
		const call: Interactions.FunctionCallStep = {
			type: "function_call",
			name: tool.name,
			id: "call",
			arguments: { region },
		};
		const { fetch } = stub(
			sse(
				created,
				begin(0, { ...call, arguments: {} }),
				delta(0, { type: "arguments_delta", arguments: '{"region":"we' }),
			),
			Response.json({ id: "fg", status: "requires_action", steps: [call] }),
		);
		const events = send(fetch, [initial]);
		const calls = [];
		for await (const event of events) if (event.type === "toolcall_end") calls.push(event.toolCall);
		const result = await events.result();
		if (region === "west") {
			expect(result.stopReason).toBe("toolUse");
			expect(calls).toEqual([{ type: "toolCall", name: tool.name, id: "call", arguments: { region } }]);
		} else {
			expect(isRetryableAssistantError(result)).toBe(true);
			expect(calls).toEqual([]);
		}
	});

	it.each(["cancelled", "mismatched", "missing", "wrong input"])(
		"preserves ordinary retry on a %s stored result without replaying an older anchor",
		async (mode) => {
			const { fetch, bodies, requests } = stub(
				answer("prior"),
				sse(created, begin(0, { type: "model_output" }), delta(0, { type: "text", text: "started" })),
				mode === "missing"
					? rejection(404, "not found")
					: Response.json({
							id: "fg",
							status: mode === "cancelled" ? "cancelled" : "completed",
							steps:
								mode === "wrong input"
									? [
											{ type: "user_input", content: [{ type: "text", text: "other" }] },
											{ type: "model_output", content: [{ type: "text", text: "started here" }] },
										]
									: [{ type: "model_output", content: [{ type: "text", text: "different" }] }],
						}),
			);
			const first = await send(fetch, [initial]).result();
			const result = await send(fetch, [initial, first, next]).result();
			expect(result.stopReason).toBe("error");
			expect(isRetryableAssistantError(result)).toBe(true);
			expect(result.recoveryDurationMs).toBeGreaterThanOrEqual(0);
			expect(result.content).toEqual([{ type: "text", text: "started" }]);
			expect(result.googleInteractionsReplay).toBeUndefined();
			expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "prior"]);
			expect(requests.map((request) => request.method)).toEqual(["POST", "POST", "GET"]);
		},
	);

	it("bounds an unresponsive readback even when the injected fetch ignores abort", async () => {
		let reads = 0;
		const result = await send(
			async (input, init) => {
				if (new Request(input, init).method !== "GET") return sse(created);
				reads++;
				return new Promise<Response>(() => {});
			},
			[initial],
			{ timeoutMs: 25 },
		).result();
		expect(reads).toBe(1);
		expect(isRetryableAssistantError(result)).toBe(true);
		expect(result.errorMessage).toContain("stream ended before a terminal response event");
	});
});

describe("Google Interactions background streams", () => {
	const live = { background: true, stream: true };
	const created: Interactions.InteractionCreatedEvent = {
		event_type: "interaction.created",
		interaction: { id: "job", status: "in_progress" },
	};
	const cursor = { ...delta(0, { type: "text", text: "first" }), event_id: "c+1" };
	const pending = () => sse(created, begin(0, { type: "model_output" }), cursor);
	const cancelled = () => Response.json({ id: "job", status: "cancelled" });

	it("keeps a hook-only opt-in foreground when continuation is disabled and always warms in the foreground", async () => {
		const { fetch, bodies } = stub(answer("no-chain"), answer("warm"));
		await send(fetch, [initial], {
			disableContinuation: true,
			onPayload: (body) => ({ ...(body as object), ...live }),
		}).result();
		await send(fetch, [initial], { ...live, cacheWarm: true }).result();
		expect(bodies[0]).toMatchObject({
			background: false,
			stream: true,
			generation_config: { stream_function_call_arguments: true },
		});
		expect(bodies[1]).toMatchObject({ background: false, stream: true, store: false });
	});

	it("reads back the explicitly requested background job without chaining turns or opening another hop", async () => {
		const call = { type: "function_call", name: tool.name, id: "call-1", arguments: { region: "west" } };
		const { fetch, requests, bodies } = stub(
			answer("prior"),
			sse(created, completed("job", "requires_action")),
			Response.json({ id: "job", status: "requires_action", steps: [call] }),
			sse(completed("bounded", "requires_continuation", { continuation_token: "not-used" })),
		);
		const first = await send(fetch, [initial]).result();
		const options = { ...live, disableContinuation: true };
		const messages = [initial, first, next];
		const result = await send(fetch, messages, options).result();
		expect(result).toMatchObject({
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: call.id, arguments: call.arguments }],
		});
		expect(result.googleInteractionsReplay?.thread).toBeUndefined();
		expect((await send(fetch, messages, options).result()).stopReason).toBe("length");
		expect(requests.map((req) => req.method)).toEqual(["POST", "POST", "GET", "POST"]);
		for (const body of bodies.slice(1)) {
			expect(body).toMatchObject({ ...live, store: true });
			expect(body.previous_interaction_id).toBeUndefined();
		}
	});

	it("reconnects from the last processed event, not a new submission, and prices a single interaction", async () => {
		const limited = rejection(429, "Rate limited");
		limited.headers.set("retry-after", "0");
		const { fetch, requests, bodies } = stub(
			pending(),
			limited,
			sse(cursor, {
				event_type: "interaction.status_update",
				interaction_id: "job",
				event_id: "status",
				status: "in_progress",
				usage: { total_input_tokens: 100, total_output_tokens: 5 },
			}),
			sse(delta(0, { type: "text", text: " last" }), end(0), completed("job", "completed", { usage: billedUsage })),
			answer("next"),
		);
		const events = send(fetch, [initial], { ...live, maxRetries: 1 });
		const deltas = [];
		for await (const event of events) if (event.type === "text_delta") deltas.push(event.delta);
		const message = await events.result();
		expect(message).toMatchObject({
			stopReason: "stop",
			responseId: "job",
			usage: { totalTokens: 795, output: 117 },
			content: [{ type: "text", text: "first last" }],
		});
		expect(deltas).toEqual(["first", " last"]);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toMatchObject({ background: true, stream: true, store: true });
		expect(
			requests.slice(1).map((request) => {
				const url = new URL(request.url);
				return [
					request.method,
					url.pathname,
					url.searchParams.get("stream"),
					url.searchParams.get("last_event_id"),
				];
			}),
		).toEqual([
			["GET", "/v1beta/interactions/job", "true", "c+1"],
			["GET", "/v1beta/interactions/job", "true", "c+1"],
			["GET", "/v1beta/interactions/job", "true", "status"],
		]);
		await send(fetch, [initial, message, next]).result();
		expect(bodies[1].previous_interaction_id).toBe("job");
	});

	it("reopens a known background job from the start before the first cursor or step", async () => {
		const { fetch, requests } = stub(
			sse(created),
			sse(created, begin(0, { type: "model_output" }), cursor, end(0), completed("job")),
		);
		const lifecycle: string[] = [];
		const result = await send(fetch, [initial], {
			...live,
			onProviderStreamEvent: (event) => {
				lifecycle.push((event as Interactions.InteractionSSEEvent).event_type);
			},
		}).result();
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "first" }] });
		expect(lifecycle).toEqual([
			"interaction.created",
			"step.start",
			"step.delta",
			"step.stop",
			"interaction.completed",
		]);
		expect(requests.map((req) => req.method)).toEqual(["POST", "GET"]);
		expect(new URL(requests[1].url).searchParams.has("last_event_id")).toBe(false);
	});

	it("retains sparse delta cursors across repeated unnumbered step boundaries", async () => {
		const text = begin(1, { type: "model_output" });
		const { fetch, requests } = stub(
			sse(
				created,
				begin(0, { type: "thought" }),
				{ ...delta(0, { type: "thought_signature", signature: "signed" }), event_id: "thought" },
				end(0),
				text,
			),
			sse(end(0), text, { ...delta(1, { type: "text", text: "answer" }), event_id: "answer" }, end(1)),
			sse(end(1), completed("job")),
		);
		const seen: string[] = [];
		const events = send(fetch, [initial], {
			...live,
			onProviderStreamEvent: (event) => {
				seen.push((event as Interactions.InteractionSSEEvent).event_type);
			},
		});
		expect(await events.result()).toMatchObject({
			stopReason: "stop",
			content: [
				{ type: "thinking", thinkingSignature: "signed" },
				{ type: "text", text: "answer" },
			],
		});
		expect(seen.filter((type) => type === "step.start" || type === "step.stop")).toEqual([
			"step.start",
			"step.stop",
			"step.start",
			"step.stop",
		]);
		expect(requests.slice(1).map((req) => new URL(req.url).searchParams.get("last_event_id"))).toEqual([
			"thought",
			"answer",
		]);
	});

	it.each(["omitted", "fragmented"])(
		"reconciles the %s background tool call against the stored result once",
		async (mode) => {
			const thought: Interactions.ThoughtStep = { type: "thought", signature: "signed" };
			const call: Interactions.FunctionCallStep = {
				type: "function_call",
				name: tool.name,
				id: "call-1",
				arguments: { region: "west" },
			};
			const { fetch, requests, bodies } = stub(
				mode === "omitted"
					? sse(created, begin(0, thought), end(0), completed("job", "requires_action"))
					: sse(created, begin(0, thought), end(0), begin(1, { ...call, arguments: {} }), {
							...delta(1, { type: "arguments_delta", arguments: '{"region":' }),
							event_id: "mid-call",
						}),
				...(mode === "fragmented"
					? [
							sse(
								delta(1, { type: "arguments_delta", arguments: '"west"}' }),
								end(1),
								completed("job", "requires_action"),
							),
						]
					: []),
				Response.json({ id: "job", status: "requires_action", steps: [thought, call], usage: billedUsage }),
			);
			const events = send(fetch, [initial], { onPayload: (body) => ({ ...(body as object), ...live }) });
			const calls = [];
			for await (const event of events) if (event.type === "toolcall_end") calls.push(event.toolCall);
			const result = await events.result();
			expect(result).toMatchObject({
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinkingSignature: "signed" },
					{ type: "toolCall", id: call.id, arguments: call.arguments },
				],
				googleInteractionsReplay: { steps: [thought, call] },
				usage: { totalTokens: 795 },
			});
			expect(calls).toEqual([result.content[1]]);
			expect(bodies[0].generation_config?.stream_function_call_arguments).toBe(true);
			expect(requests.at(-1)?.method).toBe("GET");
		},
	);

	it("never reports toolUse when Google supplied no function call", async () => {
		const { fetch } = stub(
			sse(created, completed("job", "requires_action")),
			Response.json({ id: "job", status: "requires_action", steps: [] }),
		);
		expect((await send(fetch, [initial], live).result()).stopReason).toBe("error");
	});

	it("does not execute a streamed call that differs from the stored arguments", async () => {
		const { fetch } = stub(
			toolAnswer("job"),
			Response.json({
				id: "job",
				status: "requires_action",
				steps: [{ type: "function_call", id: "call-1", name: tool.name, arguments: { region: "east" } }],
			}),
		);
		const result = await send(fetch, [initial], live).result();
		expect(result.stopReason).toBe("error");
		expect(result.googleInteractionsReplay).toBeUndefined();
	});

	it("lets Pi retry an interrupted stream when Google returned no job ID", async () => {
		const { fetch, requests } = stub(sse(), answer("retried"));
		const result = await retryAssistantCall(
			() => send(fetch, [initial], live).result(),
			{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
			undefined,
		);
		expect(result).toMatchObject({ stopReason: "stop", responseId: "retried" });
		expect(requests.map((request) => request.method)).toEqual(["POST", "POST"]);
	});

	it.each(["abort", "hook", "no progress", "unsafe cursor", "missing on GET"])(
		"abandons only the active job on %s without replaying the prompt",
		async (mode) => {
			const controller = new AbortController();
			const { fetch, requests, bodies } = stub(
				answer("previous"),
				mode === "unsafe cursor"
					? sse(created, begin(0, { type: "model_output" }), cursor, delta(0, { type: "text", text: "no cursor" }))
					: pending(),
				...(mode === "no progress"
					? [sse()]
					: mode === "missing on GET"
						? [rejection(404, "Result not found")]
						: []),
				cancelled(),
			);
			const first = await send(fetch, [initial]).result();
			const result = await send(fetch, [initial, first, next], {
				...live,
				signal: controller.signal,
				onProviderStreamEvent: (event) => {
					if ((event as Interactions.InteractionSSEEvent).event_type !== "step.delta") return;
					if (mode === "abort") controller.abort();
					if (mode === "hook") throw new Error("hook rejected the response");
				},
			}).result();
			expect(result.stopReason).toBe(mode === "abort" ? "aborted" : "error");
			if (mode === "hook") expect(result.errorMessage).toBe("hook rejected the response");
			expect(isRetryableAssistantError(result)).toBe(mode !== "abort" && mode !== "hook");
			expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "previous"]);
			expect(requests.filter((req) => req.method === "GET")).toHaveLength(
				mode === "no progress" || mode === "missing on GET" ? 1 : 0,
			);
			await vi.waitFor(() => expect(new URL(requests.at(-1)!.url).pathname).toBe("/v1beta/interactions/job/cancel"));
			expect(requests.at(-1)!.signal.aborted).toBe(false);
		},
	);
});

describe("Google Interactions provider registration", () => {
	it.each([
		{ background: true, store: false },
		{ background: true, stream: true, store: false },
		{ onPayload: () => ({ background: true, stream: true, store: false }) },
		{ background: true, onPayload: () => ({ background: true, store: false }) },
	] satisfies GoogleInteractionsOptions[])(
		"rejects background execution with storage disabled (%#)",
		async (options) => {
			const { fetch, requests } = stub(Response.json({ id: "job", status: "queued" }));
			const result = await send(fetch, [initial], options).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("Google Interactions background execution requires store: true");
			expect(requests).toHaveLength(0);
		},
	);

	it("dispatches background submission, deferred fetch and cancel through the mixed Google provider", async () => {
		const models = createModels();
		const provider = googleProvider();
		for (const gemini4Id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon"] as const) {
			expect(getModel("google", gemini4Id).api).toBe("google-interactions");
			expect(provider.getModels().find((entry) => entry.id === gemini4Id)?.api).toBe("google-interactions");
		}
		models.setProvider(provider);
		for (const gemini4Id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon"] as const) {
			const gemini4 = models.getModel("google", gemini4Id);
			expect(gemini4).toMatchObject({
				api: "google-interactions",
				compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
			});
			expect(gemini4?.promptCache).toBeUndefined();
			expect(getMidConvoToolSupport(gemini4)).toBe("changes");
		}
		const flash38 = models.getModel("google", "gemini-3.8-flash");
		expect(flash38?.api).toBe("google-generative-ai");
		expect(getMidConvoToolSupport(flash38)).toBe("none");
		expect(getMidConvoToolSupport({ ...model, provider: "google-ai-ultra" })).toBe("none");
		expect(getMidConvoToolSupport({ ...model, id: "gemini-3.8-flash" })).toBe("none");
		expect(getMidConvoToolSupport({ ...model, compat: { supportsMidConvoToolChanges: false } })).toBe("none");
		expect(getMidConvoToolSupport({ ...model, compat: { supportsMidConvoSystemMessages: false } })).toBe("none");
		expect(
			getMidConvoToolSupport(
				{ ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
				{ supportsMidConvoSystemMessages: false },
			),
		).toBe("none");
		const { fetch, bodies, requests } = stub(
			Response.json({ id: "job", model: model.id, status: "queued" }),
			Response.json({ id: "job", model: model.id, status: "in_progress" }),
			Response.json({
				id: "job",
				model: model.id,
				status: "completed",
				steps: [
					{ type: "system_input", content: [{ type: "text", text: "Do not echo these instructions" }] },
					{ type: "user_input", content: [{ type: "text", text: "Do not echo this" }] },
					{ type: "function_result", call_id: "call-1", result: "Do not echo this either" },
					{ type: "thought", signature: "deferred-signature" },
					{ type: "model_output", content: [{ type: "text", text: "Background answer" }] },
				],
			}),
			Response.json({ id: "job", status: "cancelled" }),
		);
		const options = { fetch, apiKey: "offline-key", maxRetries: 0 };
		const submitted = await models
			.streamSimple(model, { messages: [initial] }, { ...options, deferred: true })
			.result();
		expect(submitted.stopReason).toBe("deferred");
		const handle = submitted.deferred;
		if (!handle) throw new Error("Missing deferred handle");
		expect(bodies[0]).toMatchObject({ background: true, store: true, stream: false });
		const pending = await models.fetchDeferred(model, handle, options);
		expect(pending).toMatchObject({ stopReason: "deferred", deferred: handle });
		const ready = await models.fetchDeferred(model, handle, options);
		expect(ready).toMatchObject({
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: "deferred-signature" },
				{ type: "text", text: "Background answer" },
			],
		});
		expect(ready.googleInteractionsReplay?.steps.map((step) => step.type)).toEqual(["thought", "model_output"]);
		await models.cancelDeferred(model, handle, options);
		expect(new URL(requests[2].url).searchParams.has("include_input")).toBe(false);
		expect(requests.map((request) => [request.method, new URL(request.url).pathname])).toEqual([
			["POST", "/v1beta/interactions"],
			["GET", "/v1beta/interactions/job"],
			["GET", "/v1beta/interactions/job"],
			["POST", "/v1beta/interactions/job/cancel"],
		]);
	});
});
