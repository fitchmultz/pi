import { describe, expect, it } from "vitest";
import type { AssistantMessage, SystemMessage, Tool, ToolResultMessage } from "../src/types.ts";
import {
	answer,
	begin,
	completed,
	end,
	initial,
	next,
	prompt,
	searchTool,
	sse,
	steer,
	strict,
	stub,
	tool,
	toolAnswer,
	toolResult,
	toolUpdate,
} from "./google-interactions-fixtures.ts";

describe("Google Interactions tool updates", () => {
	it("chains native system text, tool additions, removals and replacements before a user message", async () => {
		const { send, bodies } = stub(answer("first"), answer("second"), answer("third"));
		const obsolete = { ...tool, name: "obsolete" };
		const added = { ...tool, name: "fetch_page" };
		const redefined = { ...tool, description: "Look up the new status" };
		const tools = [tool, obsolete];
		const first = await send([initial], undefined, tools).result();
		const history = [
			initial,
			first,
			{ ...steer, content: "Use the new definitions." },
			toolUpdate({ toolsRemoved: [{ name: obsolete.name }], toolsAdded: [added, redefined] }),
			{ role: "system", content: "Be precise.", timestamp: 2 } satisfies SystemMessage,
			next,
		];
		const second = await send(history, undefined, tools).result();
		const third = await send(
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
			const { send, bodies } = stub(answer("compacted"));
			const result = await send([toolUpdate({ toolsAdded: [tool] }), next], { store: false }, tools).result();
			expect(result.stopReason).toBe("stop");
			expect(bodies[0].tools?.map(({ name }) => name) ?? []).toEqual(tools.map(({ name }) => name));
			const declaration: unknown = expect.objectContaining({ type: "function", name: tool.name });
			expect(bodies[0].input).toEqual([
				{ type: "system_input", added_tools: [declaration] },
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			]);
		},
	);

	it.each(["tool_search", "lookup"] as const)(
		"chains mid-loop loads after %s and restores validated mode after promotion",
		async (calledTool) => {
			const { send, bodies } = stub(
				toolAnswer("first", calledTool, { query: "fetch a page" }),
				answer("second"),
				answer("third"),
			);
			const loaded = { ...tool, name: "fetch_page" };
			const tools = [strict, searchTool];
			const first = await send([initial], undefined, tools).result();
			const result: ToolResultMessage = {
				...toolResult(),
				toolName: calledTool,
				content: [{ type: "text", text: "Tool lookup completed" }],
				isError: false,
			};
			const history = [initial, first, result, toolUpdate({ toolsAdded: [loaded] })];
			const second = await send(history, undefined, tools).result();
			const third = await send([...history, second, next], undefined, tools).result();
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
			const declaration: unknown = expect.objectContaining({ type: "function", name: loaded.name });
			const searchText = { type: "text", text: "Tool lookup completed" };
			const syntheticIdPattern: unknown = expect.stringMatching(/^pi_tool_search_/);
			const call: unknown = expect.objectContaining({
				type: "function_call",
				id: syntheticIdPattern,
				name: "tool_search",
				arguments: { query: loaded.name },
				signature: "skip_thought_signature_validator",
			});
			const syntheticId = bodies[1].input?.[1]?.id;
			expect(bodies[1].input).toEqual(
				calledTool === "tool_search"
					? [
							{
								type: "function_result",
								call_id: "call-1",
								name: "tool_search",
								result: [declaration, searchText],
							},
						]
					: [
							{ type: "function_result", call_id: "call-1", name: "lookup", result: [searchText] },
							call,
							{ type: "function_result", call_id: syntheticId, name: "tool_search", result: [declaration] },
						],
			);
			expect(bodies[2].input).toEqual([
				{ type: "system_input", added_tools: [declaration] },
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			]);
		},
	);

	it("announces removals of tools that were search-loaded but never declared", async () => {
		const { send, bodies } = stub(
			toolAnswer("first", searchTool.name, { query: tool.name }),
			answer("second"),
			answer("third"),
		);
		const tools = [searchTool];
		const first = await send([initial], undefined, tools).result();
		const emptyResult = { ...toolResult(), toolName: searchTool.name, content: [], isError: false };
		const history = [initial, first, emptyResult, toolUpdate({ toolsAdded: [tool] })];
		const second = await send(history, undefined, tools).result();
		const third = await send(
			[...history, second, toolUpdate({ toolsRemoved: [{ name: tool.name }] }), next],
			undefined,
			tools,
		).result();
		expect(third.stopReason).toBe("stop");
		const declaration: unknown = expect.objectContaining({ type: "function", name: tool.name });
		expect(bodies[1].input).toEqual([
			{
				type: "function_result",
				call_id: "call-1",
				name: "tool_search",
				result: [declaration],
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
		const { send, bodies } = stub(toolAnswer("first", searchTool.name, { query: "fetch" }), answer("second"));
		const tools = [tool, searchTool];
		const replacement = { ...tool, description: "Updated lookup" };
		const loaded = { ...tool, name: "fetch_page" };
		const prefix = [
			initial,
			prompt("Session metadata"),
			{ ...toolUpdate({ toolsAdded: [replacement] }), content: "New lookup instructions" },
			next,
		];
		const first = await send(prefix, { store: false }, tools).result();
		const result: ToolResultMessage = {
			...toolResult(),
			toolName: searchTool.name,
			content: [{ type: "text", text: "Loaded fetch_page" }],
			isError: false,
		};
		const history = [...prefix, first, result, toolUpdate({ toolsAdded: [loaded] })];
		expect((await send(history, { store: false }, tools).result()).stopReason).toBe("stop");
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
		const { send, bodies } = stub(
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
		const first = await send([initial], undefined, tools).result();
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
		const second = await send(history, undefined, tools).result();
		const third = await send([...history, second, next], undefined, tools).result();
		expect(second.stopReason).toBe("stop");
		expect(third.stopReason).toBe("stop");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "first", "second"]);
		expect(bodies[0].tools?.[1]).toEqual({ type: "tool_search", execution: "client", ...searchTool });
		expect(bodies[1].tools).toEqual(bodies[0].tools);
		expect(bodies[2].tools).toEqual(bodies[0].tools);
		expect(bodies.map((body) => body.generation_config?.tool_choice)).toEqual(["validated", "auto", "validated"]);
		const declaration: unknown = expect.objectContaining({ type: "function", name: loaded.name });
		const systemUpdate: unknown = expect.stringContaining("<system_update>");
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
				content: [{ type: "text", text: systemUpdate }],
			},
		]);
		expect(bodies[2].input).toEqual([
			{ type: "system_input", added_tools: [declaration] },
			{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
		]);
	});

	it("folds tools instead of mutating a consumed search result twice when a later steer redefines a tool", async () => {
		const { send, bodies } = stub(toolAnswer("first", searchTool.name, { query: "status" }), answer("second"));
		const statusV1: Tool = { ...tool, name: "status", description: "Status v1" };
		const statusV2: Tool = { ...tool, name: "status", description: "Status v2" };
		const tools = [tool, searchTool];
		const first = await send([initial], undefined, tools).result();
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
		const second = await send(history, undefined, tools).result();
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
		const { send, bodies } = stub(toolAnswer("first", searchTool.name, { query: "fetch" }), answer("second"));
		const loaded = { ...tool, name: "fetch_page" };
		const tools = [tool, searchTool];
		const first = await send([initial], undefined, tools).result();
		// No toolResult recorded before the next user message -> transformMessages synthesizes isError: true "No result provided".
		const history = [initial, first, prompt("continue after abort"), toolUpdate({ toolsAdded: [loaded] })];
		const second = await send(history, undefined, tools).result();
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
		const { send, bodies } = stub(toolAnswer("first", tool.name, { query: "status" }), answer("second"));
		const loaded = { ...tool, name: "fetch_page" };
		const tools = [tool, searchTool];
		const first = await send([initial], undefined, tools).result();
		const history = [
			initial,
			first,
			toolResult(),
			prompt('Session display-name metadata: {"currentName":"audit"}'),
			toolUpdate({ toolsAdded: [loaded] }),
		];
		const second = await send(history, undefined, tools).result();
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
		const { send, bodies } = stub(toolAnswer("first"), answer("second"));
		const first = await send([initial]).result();
		const loaded = { ...tool, name: "fetch_page" };
		const second = await send([initial, first, toolResult(), { ...steer, toolsAdded: [loaded] }, next]).result();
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
		const systemUpdate: unknown = expect.stringContaining("<system_update>");
		expect(bodies[1].input?.at(-2)).toMatchObject({
			type: "user_input",
			content: [{ type: "text", text: systemUpdate }],
		});
	});
});
