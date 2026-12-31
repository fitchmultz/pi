import type { Interactions } from "@google/genai";
import { describe, expect, it } from "vitest";
import { type GoogleInteractionsOptions, streamSimple } from "../src/api/google-interactions.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, ToolResultMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	answer,
	begin,
	completed,
	end,
	imageData,
	initial,
	model,
	neonStopSequences,
	next,
	parseCreateBody,
	prompt,
	rejection,
	sse,
	steer,
	strict,
	stub,
	tool,
	toolAnswer,
	toolResult,
} from "./google-interactions-fixtures.ts";

describe("Google Interactions request projection", () => {
	it.each<{
		name: string;
		options?: GoogleInteractionsOptions;
		baseUrl?: string;
		deferred?: boolean;
		streamArguments?: true;
	}>([
		{ name: "v1beta streaming with tools", streamArguments: true },
		{ name: "tool choice none", options: { toolChoice: "none" } },
		{ name: "background option", options: { background: true }, deferred: true },
		{
			name: "background payload hook",
			options: { onPayload: (payload) => ({ ...parseCreateBody(payload), background: true }) },
			deferred: true,
		},
		{ name: "cache warm", options: { cacheWarm: true } },
		{ name: "v1 endpoint", baseUrl: "https://generativelanguage.googleapis.com/v1" },
	])(
		"projects stream_function_call_arguments for $name",
		async ({ options, baseUrl = model.baseUrl, deferred = false, streamArguments }) => {
			const { send, bodies } = stub(
				deferred ? Response.json({ id: "job", model: model.id, status: "queued" }) : answer("reply"),
			);
			const result = await send([initial], options, [tool], { ...model, baseUrl }).result();
			expect(result.stopReason, result.errorMessage).toBe(deferred ? "deferred" : "stop");
			expect(bodies[0].generation_config?.stream_function_call_arguments).toBe(streamArguments);
		},
	);

	it("omits function tools and tool choice when there are no declarations", async () => {
		const { send, bodies } = stub(answer("no-tools"));
		expect((await send([initial], { toolChoice: "auto" }, []).result()).stopReason).toBe("stop");
		expect(bodies[0]).not.toHaveProperty("tools");
		expect(bodies[0].generation_config).not.toHaveProperty("tool_choice");
		expect(bodies[0].generation_config).not.toHaveProperty("stream_function_call_arguments");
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
		const { send, bodies } = stub(toolAnswer("first"), answer("second"));
		const user = prompt([
			{ type: "text", text: "Look up this image" },
			{ type: "image", mimeType: "image/png", data: imageData, width: 1, height: 1 },
		]);
		const first = await send([user], { store: false }).result();
		const result = await send([user, first, steer, toolResult(), next], { store: false }).result();
		expect(result.stopReason).toBe("stop");
		const image = { type: "image", mime_type: "image/png", data: imageData };
		const systemUpdate: unknown = expect.stringContaining("<system_update>");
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
				{ type: "user_input", content: [{ type: "text", text: systemUpdate }] },
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			],
		});
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].tools?.[0]?.parameters).not.toHaveProperty("properties.region.const");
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
		const { send, bodies } = stub(toolAnswer("first"), answer("second"));
		const first = await send([initial], { store: false }).result();
		const emptyResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: tool.name,
			isError,
			timestamp: 2,
			content,
		};
		const result = await send([initial, first, emptyResult], { store: false }).result();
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
			const { send, bodies } = stub(
				sse(
					begin(0, signedThought),
					end(0),
					begin(1, signedCall),
					end(1),
					completed("signed-turn", "requires_action"),
				),
				answer("after-empty"),
			);
			const first = await send([initial], { store }).result();
			expect(first.googleInteractionsReplay?.steps).toEqual([signedThought, signedCall]);
			const emptyRead: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: tool.name,
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "" }],
			};
			const second = await send([initial, first, emptyRead], { store }).result();
			expect(second.stopReason).toBe("stop");
			const expectedToolResult = {
				type: "function_result",
				call_id: "call-1",
				name: tool.name,
				result: "",
			};
			expect(bodies[1].previous_interaction_id).toBe(store ? "signed-turn" : undefined);
			expect(bodies[1].input).toEqual([
				...(store
					? []
					: [
							{ type: "user_input", content: [{ type: "text", text: "initial prompt" }] },
							signedThought,
							signedCall,
						]),
				expectedToolResult,
			]);
		},
	);

	it("omits empty and surrogate-only text in user_input, system updates, model_output, and thought.summary while keeping thought signatures", async () => {
		const { send, bodies } = stub(toolAnswer("first"), answer("second"));
		const base = await send([initial], { store: false }).result();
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

	it("relaxes preferred strict schema on a pre-stream validation error and remembers the fallback only for that session", async () => {
		const { send, bodies, sessionId } = stub(
			rejection(400, "VALIDATED constraint has too many states"),
			answer("first"),
			answer("second"),
			answer("third"),
		);
		const first = await send([initial], undefined, [strict]).result();
		expect(first.stopReason).toBe("stop");
		const strictError: unknown = expect.stringContaining("VALIDATED constraint has too many states");
		expect(first.diagnostics).toMatchObject([
			{
				type: "google_strict_tools_fallback",
				error: { message: strictError },
				details: { reason: "strict_tool_schema_rejected" },
			},
		]);
		const second = await send([initial], undefined, [strict]).result();
		expect(second.stopReason).toBe("stop");
		expect(second.diagnostics).toBeUndefined();
		cleanupSessionResources(sessionId);
		expect((await send([initial], undefined, [strict]).result()).stopReason).toBe("stop");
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
