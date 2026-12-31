import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as streamGoogle, streamSimple as streamGoogleSimple } from "../src/api/google-generative-ai.ts";
import { stream as streamVertex } from "../src/api/google-vertex.ts";
import { isRecord } from "../src/api/json-request.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { FetchFunction, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	captureGooglePayload,
	createGoogleTestModel,
	GOOGLE_TEST_CONTEXT,
	mockSseFetch,
	sseResponse,
} from "./google-stream-test-helpers.ts";
import { asRecord, getOptionalRecord, parseJsonObject } from "./json-body-helpers.ts";

const neonStopSequences = ["\nuser\n", "\nユーザー\n", "\n \n \n \n ", "\n\n \n\n \n\n ", "\r\r"];
const okChunk = [{ candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }] }];

afterEach(() => {
	cleanupSessionResources();
});

describe("Google SDK request configuration", () => {
	it.each(["flex", "priority", "ultrafast"])(
		"projects the supported Developer API tier for %s",
		async (serviceTier) => {
			const fetch = mockSseFetch(okChunk);
			const result = await streamGoogleSimple(
				createGoogleTestModel("google-generative-ai", { provider: "google", id: "gemini-4-neon" }),
				GOOGLE_TEST_CONTEXT,
				{ apiKey: "test-key", fetch, serviceTier },
			).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(parseJsonObject(fetch.mock.calls[0][1]?.body).serviceTier).toBe(
				serviceTier === "ultrafast" ? undefined : serviceTier,
			);
		},
	);

	it("builds current system/tools config and sends payload-hook replacements through the SDK", async () => {
		const fetch = mockSseFetch([{ candidates: [{ finishReason: "STOP" }] }]);
		const controller = new AbortController();
		const transcript = normalizeContext({
			systemPrompt: "base",
			tools: [{ name: "removed", description: "old", parameters: Type.Object({}) }],
			messages: [
				...GOOGLE_TEST_CONTEXT.messages,
				{
					role: "system",
					content: "update",
					toolsRemoved: [{ name: "removed" }],
					toolsAdded: [
						{
							name: "lookup",
							description: "Find a value",
							parameters: Type.Object({ value: Type.String() }),
							constrainedSampling: { type: "json_schema", strict: "require" },
						},
					],
					timestamp: 1,
				},
			],
		});
		const vertexModel = createGoogleTestModel("google-vertex");
		const result = await streamVertex(vertexModel, transcript, {
			apiKey: "test-key",
			fetch,
			temperature: 0,
			maxTokens: 23,
			signal: controller.signal,
			thinking: { enabled: true, level: "MEDIUM", budgetTokens: 999 },
			onPayload: (payload, requestModel) => {
				expect(requestModel).toBe(vertexModel);
				const params = asRecord(payload, "payload");
				const config = getOptionalRecord(params, "config");
				expect(params).toMatchObject({
					model: "gemini-3-flash-preview",
					contents: [{ role: "user", parts: [{ text: "hello" }] }],
					config: {
						automaticContinuation: false,
						temperature: 0,
						maxOutputTokens: 23,
						systemInstruction: "base\n\nupdate",
						thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
						toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
					},
				});
				expect(config?.abortSignal).toBe(controller.signal);
				expect(config?.thinkingConfig).not.toHaveProperty("thinkingBudget");
				expect(config?.tools).toMatchObject([
					{ functionDeclarations: [{ name: "lookup", parametersJsonSchema: { required: ["value"] } }] },
				]);
				return { ...params, config: { ...config, temperature: 0.75 } };
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledOnce();
		const body = parseJsonObject(fetch.mock.calls[0][1]?.body);
		expect(body).toMatchObject({
			generationConfig: {
				temperature: 0.75,
				maxOutputTokens: 23,
				thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
			},
			toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
		});
		expect(body.tools).toMatchObject([{ functionDeclarations: [{ name: "lookup" }] }]);
		const firstToolsEntry: unknown = Array.isArray(body.tools) ? body.tools[0] : undefined;
		const declarations =
			isRecord(firstToolsEntry) && Array.isArray(firstToolsEntry.functionDeclarations)
				? firstToolsEntry.functionDeclarations
				: [];
		expect(declarations).toHaveLength(1);
	});

	it.each([
		{ api: "google-generative-ai" as const, id: "gemini-4-neon", expected: neonStopSequences },
		{ api: "google-generative-ai" as const, id: "vendor-gemini-4-neon", expected: neonStopSequences },
		{ api: "google-vertex" as const, id: "gemini-4-neon", expected: neonStopSequences },
		{ api: "google-generative-ai" as const, id: "gemini-4-carbon", expected: undefined },
	])("sets stopSequences=$expected for $api/$id", async ({ api, id, expected }) => {
		const fetch = mockSseFetch(okChunk);
		const stream =
			api === "google-generative-ai"
				? streamGoogle(createGoogleTestModel(api, { id }), GOOGLE_TEST_CONTEXT, { apiKey: "test-key", fetch })
				: streamVertex(createGoogleTestModel(api, { id }), GOOGLE_TEST_CONTEXT, { apiKey: "test-key", fetch });
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledOnce();
		const body = parseJsonObject(fetch.mock.calls[0][1]?.body);
		expect(getOptionalRecord(body, "generationConfig")?.stopSequences).toEqual(expected);
	});

	it.each([
		{
			name: "google provider via gateway",
			target: createGoogleTestModel("google-generative-ai", {
				provider: "google",
				baseUrl: "https://gateway.invalid/v1beta",
			}),
			expectedStore: false,
		},
		{
			name: "direct Gemini API host",
			target: createGoogleTestModel("google-generative-ai", {
				provider: "custom",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			}),
			expectedStore: false,
		},
		{
			name: "custom non-Gemini endpoint",
			target: createGoogleTestModel("google-generative-ai", {
				provider: "custom",
				baseUrl: "https://proxy.invalid/v1",
			}),
			expectedStore: undefined,
		},
		{
			name: "google-vertex",
			target: createGoogleTestModel("google-vertex", { provider: "google-vertex" }),
			expectedStore: undefined,
		},
	])("sets store=$expectedStore for $name", async ({ target, expectedStore }) => {
		const fetch = mockSseFetch(okChunk);
		const result =
			target.api === "google-generative-ai"
				? await streamGoogle(target, GOOGLE_TEST_CONTEXT, { apiKey: "test-key", fetch }).result()
				: await streamVertex(target, GOOGLE_TEST_CONTEXT, { apiKey: "test-key", fetch }).result();

		expect(result.stopReason).toBe("stop");
		expect(parseJsonObject(fetch.mock.calls[0][1]?.body).store).toBe(expectedStore);
	});

	it.each([
		{ id: "gemini-4-neon", compat: undefined, expected: undefined },
		{ id: "vendor-gemini-4-argon", compat: undefined, expected: undefined },
		{ id: "gemini-3.6-flash", compat: undefined, expected: undefined },
		{ id: "gemini-3.5-flash", compat: undefined, expected: 0.4 },
		{ id: "gemini-3-flash-preview", compat: undefined, expected: 0.4 },
		{ id: "gemini-4-neon", compat: { supportsTemperature: true }, expected: 0.4 },
		{ id: "gemini-3.5-flash", compat: { supportsTemperature: false }, expected: undefined },
	])("sends temperature=$expected for $id (compat=$compat)", async ({ id, compat, expected }) => {
		const fetch = mockSseFetch(okChunk);
		const result = await streamGoogle(
			{ ...createGoogleTestModel("google-generative-ai", { id }), compat },
			GOOGLE_TEST_CONTEXT,
			{ apiKey: "test-key", fetch, temperature: 0.4 },
		).result();

		expect(result.stopReason).toBe("stop");
		const body = parseJsonObject(fetch.mock.calls[0][1]?.body);
		expect(getOptionalRecord(body, "generationConfig")?.temperature).toBe(expected);
	});

	it.each([
		["google-generative-ai", "google", "gemini-helium", "none", { mode: "OFF" }],
		["google-generative-ai", "google", "gemini-4-hydrogen", "none", { mode: "OFF" }],
		["google-generative-ai", "google", "gemini-4-carbon", undefined, undefined],
		["google-generative-ai", "google", "gemini-4-carbon", "short", undefined],
		["google-generative-ai", "google", "gemini-4-carbon", "long", undefined],
		["google-generative-ai", "google", "gemini-3.8-flash", "none", undefined],
		["google-generative-ai", "custom", "gemini-4-neon", "none", undefined],
		["google-vertex", "google-vertex", "gemini-4-neon", "none", undefined],
	] as const)(
		"maps cache writes on %s %s/%s with retention %s",
		async (api, provider, id, cacheRetention, expected) => {
			const fetch = mockSseFetch(okChunk);
			const options = { apiKey: "test-key", fetch, cacheRetention };
			const stream =
				api === "google-generative-ai"
					? streamGoogle(createGoogleTestModel(api, { id, provider }), GOOGLE_TEST_CONTEXT, options)
					: streamVertex(createGoogleTestModel(api, { id, provider }), GOOGLE_TEST_CONTEXT, options);
			const result = await stream.result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
			const [input, init] = fetch.mock.calls[0];
			const body = asRecord(await new Request(input, init).json(), "request body");
			expect(body.cacheControl).toEqual(expected);
		},
	);

	it("keeps systemInstruction cache-stable on Gemini 4 by emitting mid-convo system updates inline in contents", async () => {
		const neon = createGoogleTestModel("google-generative-ai", { id: "gemini-4-neon", provider: "google" });
		const turn1 = normalizeContext({
			systemPrompt: "base prompt",
			messages: [{ role: "user", content: "step 1", timestamp: 1 }],
		});
		const assistantTurn1 = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "done 1" }],
			api: "google-generative-ai" as const,
			provider: "google",
			model: "gemini-4-neon",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: 2,
		};
		const turn2 = normalizeContext({
			systemPrompt: "base prompt",
			messages: [
				{ role: "user", content: "step 1", timestamp: 1 },
				assistantTurn1,
				{ role: "system", content: "", sections: { cwd: "/new/dir" }, timestamp: 3 },
				{ role: "user", content: "step 2", timestamp: 4 },
			],
		});
		const payload1 = await captureGooglePayload(neon, turn1);
		const payload2 = await captureGooglePayload(neon, turn2);
		expect(payload1.config?.systemInstruction).toBe("base prompt");
		expect(payload2.config?.systemInstruction).toBe("base prompt");
		expect(payload2.contents).toEqual([
			{ role: "user", parts: [{ text: "step 1" }] },
			{ role: "model", parts: [{ text: "done 1" }] },
			{
				role: "user",
				parts: [
					{ text: '<system_update>\nUpdated system prompt section "cwd":\n\n/new/dir\n</system_update>' },
					{ text: "step 2" },
				],
			},
		]);

		// A system update starts a new user Content, even without a following user message.
		const afterTool = normalizeContext({
			systemPrompt: "base prompt",
			messages: [
				{ role: "user", content: "cd", timestamp: 1 },
				{
					...assistantTurn1,
					content: [{ type: "toolCall", id: "c1", name: "change_dir", arguments: { path: "/new/dir" } }],
					stopReason: "toolUse",
				},
				{
					role: "toolResult",
					toolCallId: "c1",
					toolName: "change_dir",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 3,
				},
				{ role: "system", content: "", sections: { cwd: "/new/dir" }, timestamp: 4 },
			],
		});
		const payloadAfterTool = await captureGooglePayload(neon, afterTool);
		expect(payloadAfterTool.config?.systemInstruction).toBe("base prompt");
		const response = {
			role: "user",
			parts: [{ functionResponse: { id: "c1", name: "change_dir", response: { output: "ok" } } }],
		};
		const update = { text: '<system_update>\nUpdated system prompt section "cwd":\n\n/new/dir\n</system_update>' };
		expect(payloadAfterTool.contents?.slice(2)).toEqual([response, { role: "user", parts: [update] }]);

		const payloadAfterUser = await captureGooglePayload(
			neon,
			normalizeContext({
				messages: [...afterTool.messages, { role: "user", content: "step 2", timestamp: 5 }],
			}),
		);
		expect(payloadAfterUser.contents?.slice(2)).toEqual([
			response,
			{ role: "user", parts: [update, { text: "step 2" }] },
		]);

		// compat.supportsMidConvoSystemMessages overrides model ID detection both ways.
		const neonDisabled = await captureGooglePayload(
			{ ...neon, compat: { supportsMidConvoSystemMessages: false } },
			turn2,
		);
		expect(neonDisabled.config?.systemInstruction).toBe("base prompt\n\n/new/dir");
		expect(neonDisabled.contents).toEqual([
			{ role: "user", parts: [{ text: "step 1" }] },
			{ role: "model", parts: [{ text: "done 1" }] },
			{ role: "user", parts: [{ text: "step 2" }] },
		]);

		const gemini3Enabled = await captureGooglePayload(
			{
				...createGoogleTestModel("google-generative-ai", { id: "gemini-3-flash-preview" }),
				compat: { supportsMidConvoSystemMessages: true },
			},
			turn2,
		);
		expect(gemini3Enabled.config?.systemInstruction).toBe("base prompt");
		expect(gemini3Enabled.contents?.[2]).toEqual(payload2.contents?.[2]);
	});

	it("falls back once from VALIDATED on 400 schema rejection for prefer tools and memoizes per session", async () => {
		const preferredTool: Tool = {
			name: "lookup",
			description: "Look up a value",
			parameters: Type.Object({ value: Type.String(), optional: Type.Optional(Type.Number()) }),
			constrainedSampling: { type: "json_schema", strict: "prefer" },
		};
		const transcript = normalizeContext({
			tools: [preferredTool],
			messages: [{ role: "user", content: "hello", timestamp: 0 }],
		});
		const bodies: Array<Record<string, unknown>> = [];
		const fetch = vi.fn<FetchFunction>(async (_input, init) => {
			bodies.push(parseJsonObject(init?.body));
			if (bodies.length === 1) {
				return new Response(
					JSON.stringify({
						error: {
							code: 400,
							status: "INVALID_ARGUMENT",
							message: "The specified schema produces a constraint that has too many states for serving.",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			return sseResponse(okChunk);
		});

		const target = createGoogleTestModel("google-generative-ai", { id: "gemini-4-neon" });
		const first = await streamGoogle(target, transcript, {
			apiKey: "test-key",
			fetch,
			sessionId: "sess-strict-fallback",
		}).result();
		expect(first.stopReason).toBe("stop");
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toMatchObject({ toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } });
		expect(bodies[1].toolConfig).toBeUndefined();
		expect(first.diagnostics?.[0]).toMatchObject({
			type: "google_strict_tools_fallback",
			details: { reason: "strict_tool_schema_rejected" },
		});

		// Subsequent turn in the same session skips VALIDATED immediately.
		const second = await streamGoogle(target, transcript, {
			apiKey: "test-key",
			fetch,
			sessionId: "sess-strict-fallback",
		}).result();
		expect(second.stopReason).toBe("stop");
		expect(bodies).toHaveLength(3);
		expect(bodies[2].toolConfig).toBeUndefined();

		// Cleanup resets session memory.
		cleanupSessionResources("sess-strict-fallback");
		await streamGoogle(target, transcript, {
			apiKey: "test-key",
			fetch,
			sessionId: "sess-strict-fallback",
		}).result();
		expect(bodies).toHaveLength(4);
		expect(bodies[3]).toMatchObject({ toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } });
	});

	it("does not relax strict:require tools or downgrade unrelated 400 errors", async () => {
		const requireTool: Tool = {
			name: "must_be_strict",
			description: "Required strict tool",
			parameters: Type.Object({ value: Type.String() }),
			constrainedSampling: { type: "json_schema", strict: "require" },
		};
		const preferTool: Tool = {
			name: "prefer_strict",
			description: "Preferred strict tool",
			parameters: Type.Object({ value: Type.String(), optional: Type.Optional(Type.Number()) }),
			constrainedSampling: { type: "json_schema", strict: "prefer" },
		};
		const schemaRejection = () =>
			new Response(
				JSON.stringify({
					error: {
						code: 400,
						status: "INVALID_ARGUMENT",
						message: "The specified schema produces a constraint that has too many states for serving.",
					},
				}),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		const neon = createGoogleTestModel("google-generative-ai", { id: "gemini-4-neon" });

		// require-only: never retries.
		const requireFetch = vi.fn<FetchFunction>(async () => schemaRejection());
		const requireResult = await streamGoogle(
			neon,
			normalizeContext({ tools: [requireTool], messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
			{ apiKey: "test-key", fetch: requireFetch },
		).result();
		expect(requireResult.stopReason).toBe("error");
		expect(requireFetch).toHaveBeenCalledTimes(1);

		// Mixed prefer + require: relaxes prefer schema while keeping VALIDATED for require.
		const mixedBodies: Array<Record<string, unknown>> = [];
		const mixedFetch = vi.fn<FetchFunction>(async (_input, init) => {
			mixedBodies.push(parseJsonObject(init?.body));
			return mixedBodies.length === 1 ? schemaRejection() : sseResponse(okChunk);
		});
		const mixedResult = await streamGoogle(
			neon,
			normalizeContext({
				tools: [preferTool, requireTool],
				messages: [{ role: "user", content: "hi", timestamp: 0 }],
			}),
			{ apiKey: "test-key", fetch: mixedFetch },
		).result();
		expect(mixedResult.stopReason).toBe("stop");
		expect(mixedBodies).toHaveLength(2);
		expect(mixedBodies[1]).toMatchObject({
			toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
			tools: [
				{
					functionDeclarations: [
						{ parametersJsonSchema: { required: ["value"] } },
						{ parametersJsonSchema: { required: ["value"] } },
					],
				},
			],
		});

		// Unrelated 400 (e.g. missing thought_signature): never downgrades.
		const unrelatedFetch = vi.fn<FetchFunction>(
			async () =>
				new Response(
					JSON.stringify({
						error: {
							code: 400,
							status: "INVALID_ARGUMENT",
							message: "Function call 'bash' in the 1. content block is missing a thought_signature.",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
		);
		const unrelatedResult = await streamGoogle(
			neon,
			normalizeContext({ tools: [preferTool], messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
			{ apiKey: "test-key", fetch: unrelatedFetch },
		).result();
		expect(unrelatedResult.stopReason).toBe("error");
		expect(unrelatedFetch).toHaveBeenCalledTimes(1);
	});
});
