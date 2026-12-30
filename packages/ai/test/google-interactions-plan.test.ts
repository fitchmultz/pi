import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { stream, streamSimple } from "../src/api/google-interactions.ts";
import { getPromptCacheTtlMs } from "../src/cache-warming.ts";
import { builtinProviders } from "../src/providers/all.ts";
import { googleProvider } from "../src/providers/google.ts";
import { GOOGLE_AI_ULTRA_MODELS } from "../src/providers/google-ai-ultra.models.ts";
import { googleAiUltraProvider } from "../src/providers/google-ai-ultra.ts";
import type { Context, FetchFunction, Model } from "../src/types.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model = GOOGLE_AI_ULTRA_MODELS["gemini-4-hydrogen"];
const context = normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 0 }] });
const headers = { Authorization: "Bearer token" };
const encoder = new TextEncoder();

/** One SSE frame in the shape Google sends (`event:` line plus `data:` JSON). */
function frame(data: { event_type: string } & Record<string, unknown>): string {
	return `event: ${data.event_type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sseResponse(frames: string[]): Response {
	return new Response(frames.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

const completion = { event_type: "interaction.completed", interaction: { id: "i1", status: "completed" } };
const completed = frame(completion);
const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

function requestUrl(input: string | URL | Request): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.href;
	}
	return input.url;
}

function parseJsonObject(body: RequestInit["body"]): Record<string, unknown> {
	if (typeof body !== "string") {
		throw new Error("Expected JSON string request body");
	}
	const parsed: unknown = JSON.parse(body);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object request body");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireGoogleInteractionsModel(id: string): Model<"google-interactions"> {
	const found = googleProvider()
		.getModels()
		.find((entry) => entry.id === id);
	if (!found || found.api !== "google-interactions") {
		throw new Error(`Expected google-interactions model ${id}`);
	}
	return { ...found, api: "google-interactions" };
}

describe("Google AI Ultra plan streaming", () => {
	// Event shapes from a recorded gemini-4-hydrogen tool turn, plus a summary and a text step.
	it("turns thought, text and function_call steps into one message", async () => {
		const frames = [
			frame({ event_type: "step.start", index: 0, step: { type: "thought" } }),
			frame({
				event_type: "step.delta",
				index: 0,
				delta: { type: "thought_summary", content: { type: "text", text: "Need the file." } },
			}),
			frame({ event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "c2ln" } }),
			frame({ event_type: "step.stop", index: 0 }),
			frame({ event_type: "step.start", index: 1, step: { type: "model_output" } }),
			frame({ event_type: "step.delta", index: 1, delta: { type: "text", text: "Reading it." } }),
			frame({ event_type: "step.stop", index: 1 }),
			frame({
				event_type: "step.start",
				index: 2,
				step: { type: "function_call", id: "call_1", name: "read_file", arguments: {} },
			}),
			frame({ event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '{"path":' } }),
			frame({ event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '"a.py"}' } }),
			frame({ event_type: "step.stop", index: 2 }),
			frame({
				event_type: "interaction.completed",
				interaction: {
					id: "tool-turn",
					model: model.id,
					status: "requires_action",
					usage: {
						total_tokens: 184,
						total_input_tokens: 114,
						total_cached_tokens: 10,
						total_output_tokens: 26,
						total_thought_tokens: 44,
					},
				},
			}),
			"event: done\ndata: [DONE]\n\n",
		];
		const fetch: FetchFunction = async () => sseResponse(frames);

		const message = await stream(model, context, { headers, fetch }).result();

		expect(message.content).toEqual([
			{ type: "thinking", thinking: "Need the file.", thinkingSignature: "c2ln" },
			{ type: "text", text: "Reading it." },
			{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
		]);
		expect(message.stopReason).toBe("toolUse");
		expect(message.responseId).toBe("tool-turn");
		expect(message.usage).toMatchObject({ input: 104, cacheRead: 10, output: 70, reasoning: 44, totalTokens: 184 });
		expect(message.usage.cost).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
	});

	it.each([
		{ name: "zero events", frames: [] },
		{
			name: "cutoff after interaction.created",
			frames: [frame({ event_type: "interaction.created", interaction: { id: "i1", status: "in_progress" } })],
		},
		{
			name: "status_update without interaction.completed",
			frames: [
				frame({ event_type: "step.start", index: 0, step: { type: "model_output" } }),
				frame({ event_type: "step.delta", index: 0, delta: { type: "text", text: "Partial" } }),
				frame({ event_type: "interaction.status_update", interaction_id: "i1", status: "completed" }),
			],
		},
	])("fails retryably when the stream closes before interaction.completed ($name)", async ({ frames }) => {
		const fetch: FetchFunction = async () => sseResponse(frames);

		const message = await stream(model, context, { headers, fetch, maxRetries: 0 }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("Google Interactions stream ended before a terminal response event");
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("extracts interaction.errors on failed interaction.completed and rejects requires_continuation", async () => {
		const failedFetch: FetchFunction = async () =>
			sseResponse([
				frame({
					event_type: "interaction.completed",
					interaction: {
						id: "i-fail",
						status: "failed",
						errors: [{ code: "deadline_exceeded", message: "Deadline expired before operation could complete." }],
					},
				}),
			]);
		const failed = await stream(model, context, { headers, fetch: failedFetch, maxRetries: 0 }).result();
		expect(failed).toMatchObject({
			stopReason: "error",
			rawStopReason: "deadline_exceeded",
			errorMessage: "Deadline expired before operation could complete.",
		});
		expect(isRetryableAssistantError(failed)).toBe(true);

		const continuationFetch: FetchFunction = async () =>
			sseResponse([
				frame({
					event_type: "interaction.completed",
					interaction: { id: "i-cont", status: "requires_continuation" },
				}),
			]);
		const continuation = await stream(model, context, { headers, fetch: continuationFetch, maxRetries: 0 }).result();
		expect(continuation).toMatchObject({
			stopReason: "error",
			rawStopReason: "requires_continuation",
			errorMessage: "Google Interactions stream ended with status: requires_continuation",
		});
		expect(isRetryableAssistantError(continuation)).toBe(false);
	});

	it("cancels the open body at completion without reading later events", async () => {
		let canceled = false;
		const response = new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encoder.encode(`${completed}event: error\ndata: {"event_type":"error"}\n\n`));
				},
				cancel() {
					canceled = true;
				},
			}),
		);
		const observed: unknown[] = [];
		const result = await stream(model, context, {
			headers,
			fetch: async () => response,
			onProviderStreamEvent: (event) => {
				observed.push(event);
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(observed).toEqual([completion]);
		expect(canceled).toBe(true);
		expect(response.body?.locked).toBe(false);
	});

	it("cancels a pending plan SSE read when aborted", async () => {
		const abort = new AbortController();
		const cancel = vi.fn<() => void>();
		const pending = Promise.withResolvers<undefined>();
		const body = new ReadableStream<Uint8Array>({
			pull() {
				abort.abort();
				return pending.promise;
			},
			cancel,
		});
		const result = await stream(model, context, {
			headers,
			fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
			signal: abort.signal,
			maxRetries: 0,
		}).result();
		expect(result.stopReason).toBe("aborted");
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	});

	it.each([
		{ name: "null", data: "null" },
		{ name: "array", data: "[]" },
		{ name: "missing event_type", data: JSON.stringify({ event_type: 123 }) },
	])("throws a protocol error for an invalid SSE event ($name)", async ({ data }) => {
		const result = await stream(model, context, {
			headers,
			fetch: async () => new Response(`data: ${data}\n\n`, { status: 200 }),
			maxRetries: 0,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Invalid Google Interactions SSE event");
	});

	it("keeps the raw SSE error code", async () => {
		const fetch: FetchFunction = async () =>
			sseResponse([frame({ event_type: "error", error: { code: "model_overloaded", message: "Overloaded" } })]);
		const result = await stream(model, context, { headers, fetch }).result();
		expect(result).toMatchObject({
			stopReason: "error",
			rawStopReason: "model_overloaded",
			errorMessage: "Overloaded",
		});
	});
});

describe("Google AI Ultra plan requests", () => {
	it.each([undefined, "none"] as const)("sends the quota request with tool choice %s", async (toolChoice) => {
		let body: Record<string, unknown> = {};
		let request: { url: string; method: string | undefined; headers: Headers } | undefined;
		const fetch: FetchFunction = async (url, init) => {
			body = parseJsonObject(init?.body);
			request = { url: requestUrl(url), method: init?.method, headers: new Headers(init?.headers) };
			return sseResponse([completed]);
		};
		const tool = {
			name: "read_file",
			description: "Read a file",
			parameters: Type.Object({ path: Type.String() }),
		} as const;

		const result = await streamSimple(
			{
				...model,
				baseUrl: `${model.baseUrl}/`,
				headers: { authorization: "Bearer model-token", "x-custom": "model-header", "x-remove": "old" },
			},
			normalizeContext({
				systemPrompt: "Be brief.",
				tools: [tool],
				messages: [
					{ role: "user", content: "Hi", timestamp: 0 },
					{ role: "system", content: "Use plain English.", timestamp: 1 },
				],
			}),
			// Gemini 4 rejects "minimal" with a 400; the nearest supported level is sent instead.
			{
				headers: { ...headers, "x-remove": null, DPoP: "proof", "x-goog-api-key": "unused-header" },
				apiKey: "unused",
				fetch,
				...(toolChoice !== undefined ? { toolChoice } : {}),
				reasoning: "minimal",
				thinkingDisplay: "omitted",
				temperature: 0.5,
				samplingParams: { topP: 0.8 },
				maxTokens: 123,
				cacheWarm: true,
				deferred: true,
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(request).toMatchObject({
			url: `${model.baseUrl}/interactions:createPerUserQuota`,
			method: "POST",
		});
		if (!request) {
			throw new Error("Expected captured request");
		}
		const userAgentMatcher: unknown = expect.stringMatching(/^pi\//);
		expect(Object.fromEntries(request.headers)).toEqual({
			accept: "text/event-stream",
			authorization: "Bearer token",
			"content-type": "application/json",
			"user-agent": userAgentMatcher,
			"x-custom": "model-header",
		});
		expect(body).toEqual({
			model: "gemini-4-hydrogen",
			store: false,
			stream: true,
			system_instruction: "Be brief.\n\nUse plain English.",
			tools: [
				{
					type: "function",
					name: "read_file",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				},
			],
			input: [{ type: "user_input", content: [{ type: "text", text: "Hi" }] }],
			generation_config: {
				max_output_tokens: 123,
				...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
				thinking_level: "low",
				thinking_summaries: "none",
			},
		});
	});

	it("requests automatic thinking summaries by default when reasoning is enabled", async () => {
		let body: Record<string, unknown> = {};
		const fetch: FetchFunction = async (_url, init) => {
			body = parseJsonObject(init?.body);
			return sseResponse([completed]);
		};
		const result = await streamSimple(model, context, { headers, fetch, reasoning: "high" }).result();
		expect(result.stopReason).toBe("stop");
		expect(body.generation_config).toMatchObject({ thinking_level: "high", thinking_summaries: "auto" });
	});

	it("enforces strict JSON-schema tool sampling and rejects strict: require when unsupported", async () => {
		let body: Record<string, unknown> = {};
		const fetch: FetchFunction = async (_url, init) => {
			body = parseJsonObject(init?.body);
			return sseResponse([completed]);
		};
		const strictTool = {
			name: "read_file",
			description: "Read a file",
			parameters: Type.Object({ path: Type.String() }),
			constrainedSampling: { type: "json_schema", strict: "require" },
		} as const;
		const toolContext = normalizeContext({
			tools: [strictTool],
			messages: [{ role: "user", content: "Hi", timestamp: 0 }],
		});

		const ok = await streamSimple(model, toolContext, { headers, fetch }).result();
		expect(ok.stopReason).toBe("stop");
		expect(body).toMatchObject({
			tools: [
				{
					type: "function",
					name: "read_file",
					parameters: {
						type: "object",
						properties: { path: { type: "string" } },
						required: ["path"],
						additionalProperties: false,
					},
				},
			],
			generation_config: { tool_choice: "validated" },
		});

		let sent = false;
		const rejected = await streamSimple(model, toolContext, {
			headers,
			toolChoice: "none",
			fetch: async () => {
				sent = true;
				return sseResponse([completed]);
			},
		}).result();
		expect(rejected.stopReason).toBe("error");
		expect(rejected.errorMessage).toContain('Tool "read_file" requires JSON-schema constrained sampling');
		expect(sent).toBe(false);
	});

	it("IMP-126: reruns the payload hook when retrying a rejected preferred schema", async () => {
		const requests: Record<string, unknown>[] = [];
		const fetch: FetchFunction = async (_url, init) => {
			requests.push(parseJsonObject(init?.body));
			return requests.length === 1
				? Response.json(
						{ error: { code: 400, message: "VALIDATED constraint has too many states" } },
						{ status: 400 },
					)
				: sseResponse([completed]);
		};
		const toolContext = normalizeContext({
			tools: [
				{
					name: "read_file",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					constrainedSampling: { type: "json_schema", strict: "prefer" },
				},
			],
			messages: [{ role: "user", content: "Hi", timestamp: 0 }],
		});

		const onPayload = vi.fn<(payload: unknown) => Record<string, unknown>>((payload) => {
			if (!isRecord(payload) || !Array.isArray(payload.input) || !Array.isArray(payload.tools)) {
				throw new Error("Expected input and tools");
			}
			const [tool] = Array.from<unknown>(payload.tools);
			if (!isRecord(tool)) {
				throw new Error("Expected tool");
			}
			const strict = isRecord(payload.generation_config) && payload.generation_config.tool_choice === "validated";
			const label = strict ? "strict hook" : "fallback hook";
			payload.input.push({ type: "user_input", content: [{ type: "text", text: label }] });
			tool.description = label;
			return { ...payload, system_instruction: label };
		});
		const result = await streamSimple(model, toolContext, { headers, fetch, maxRetries: 0, onPayload }).result();
		expect(result.stopReason).toBe("stop");
		expect(onPayload).toHaveBeenCalledTimes(2);
		expect(requests).toHaveLength(2);
		expect(requests[0]).toMatchObject({
			generation_config: { tool_choice: "validated" },
			system_instruction: "strict hook",
			tools: [{ description: "strict hook", parameters: { additionalProperties: false } }],
		});
		expect(requests[1]).toMatchObject({
			system_instruction: "fallback hook",
			tools: [{ description: "fallback hook" }],
		});
		expect(requests[1]?.generation_config).not.toHaveProperty("tool_choice");
		expect(requests[1]?.tools).not.toMatchObject([{ parameters: { additionalProperties: false } }]);
		expect(requests[1]?.input).toMatchObject([
			{ content: [{ text: "Hi" }] },
			{ content: [{ text: "fallback hook" }] },
		]);
		const messageMatcher: unknown = expect.stringContaining("VALIDATED constraint has too many states");
		expect(result.diagnostics).toMatchObject([
			{
				type: "google_strict_tools_fallback",
				error: { message: messageMatcher },
				details: { reason: "strict_tool_schema_rejected" },
			},
		]);
	});

	it.each([null, "Basic abc", "Bearer"])("rejects merged Authorization %j before making the request", async (auth) => {
		let sent = false;
		const result = await stream({ ...model, headers }, context, {
			headers: { authorization: auth },
			apiKey: "not-a-plan-credential",
			fetch: async () => {
				sent = true;
				return sseResponse([completed]);
			},
		}).result();
		expect(result.errorMessage).toContain("No Bearer credentials for provider: google-ai-ultra");
		expect(sent).toBe(false);
	});

	it("requires an app OAuth client and exposes no deferred operations or cache-warming TTL", () => {
		const provider = googleAiUltraProvider({ clientId: "app-client", clientSecret: "app-secret" });
		expect(builtinProviders().map(({ id }) => id)).not.toContain(provider.id);
		expect(provider).not.toHaveProperty("fetchDeferred");
		expect(provider).not.toHaveProperty("cancelDeferred");
		expect(getPromptCacheTtlMs(model, { cacheRetention: "short" })).toBeUndefined();
	});
});

describe("Google AI Ultra plan request timeout", () => {
	it("covers only the wait for the response headers, not a long stream", async () => {
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				controller.enqueue(
					encoder.encode(frame({ event_type: "step.start", index: 0, step: { type: "model_output" } })),
				);
				await sleep(100);
				controller.enqueue(
					encoder.encode(frame({ event_type: "step.delta", index: 0, delta: { type: "text", text: "Hello" } })),
				);
				controller.enqueue(encoder.encode(frame({ event_type: "step.stop", index: 0 })));
				controller.enqueue(
					encoder.encode(frame({ event_type: "interaction.completed", interaction: { status: "completed" } })),
				);
				controller.close();
			},
		});
		const fetch: FetchFunction = async () => new Response(body, { status: 200 });

		const message = await stream(model, context, { headers, fetch, timeoutMs: 20 }).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "Hello" }]);
	});

	it("fails when the response headers do not arrive in time", async () => {
		const fetch: FetchFunction = (_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					const reason: unknown = init.signal?.reason;
					reject(reason instanceof Error ? reason : new Error(String(reason)));
				});
			});

		const message = await stream(model, context, { headers, fetch, timeoutMs: 20, maxRetries: 0 }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("Google response headers timed out after 20ms");
	});

	it("keeps the caller's abort signal attached after response headers", async () => {
		const controller = new AbortController();
		const reading = Promise.withResolvers();
		const fetch: FetchFunction = async (_url, init) =>
			new Response(
				new ReadableStream({
					start(body) {
						body.enqueue(
							encoder.encode(frame({ event_type: "step.start", index: 0, step: { type: "thought" } })),
						);
						init?.signal?.addEventListener("abort", () => body.error(init.signal?.reason), { once: true });
					},
				}),
			);
		const result = stream(model, context, {
			headers,
			fetch,
			signal: controller.signal,
			timeoutMs: 500,
			onProviderStreamEvent: () => reading.resolve(undefined),
		}).result();
		await reading.promise;
		controller.abort();
		expect((await result).stopReason).toBe("aborted");
	});
});

describe("Google AI Ultra plan replay", () => {
	const planNeon = GOOGLE_AI_ULTRA_MODELS["gemini-4-neon"];
	const googleNeon = requireGoogleInteractionsModel(planNeon.id);
	const signedSteps = [
		{ type: "thought", signature: "c2ln", summary: [{ type: "text", text: "Read the file." }] },
		{ type: "function_call", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
	];

	it.each([
		{
			source: planNeon,
			target: planNeon,
			expected: signedSteps,
			result: "one\ntwo",
		},
		{
			source: googleNeon,
			target: planNeon,
			expected: [{ type: "thought", signature: "skip_thought_signature_validator" }, signedSteps[1]],
			result: "one\ntwo",
		},
		{
			source: planNeon,
			target: googleNeon,
			expected: [{ ...signedSteps[1], signature: "skip_thought_signature_validator" }],
			result: [
				{ type: "text", text: "one" },
				{ type: "text", text: "two" },
			],
		},
	])("projects a $source.provider turn for $target.provider on the same Neon model", async (test) => {
		const previous = await stream(test.source, context, {
			headers,
			apiKey: "google-key",
			fetch: async () =>
				sseResponse([
					frame({
						event_type: "interaction.completed",
						interaction: { id: "tool-turn", status: "requires_action", steps: signedSteps },
					}),
				]),
		}).result();
		expect(previous.stopReason).toBe("toolUse");
		expect(previous.googleInteractionsReplay?.steps).toEqual(signedSteps);
		const history: Context = {
			messages: [
				...context.messages,
				previous,
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "read_file",
					content: [
						{ type: "text", text: "one" },
						{ type: "text", text: "two" },
					],
					isError: false,
					timestamp: 2,
				},
			],
		};
		let body: unknown;
		const result = await stream(test.target, normalizeContext(history), {
			headers,
			apiKey: "google-key",
			sessionId: "same-model-replay",
			fetch: async (url, init) => {
				body = await new Request(url, init).json();
				return sseResponse([completed]);
			},
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(body).toHaveProperty("input", [
			{ type: "user_input", content: [{ type: "text", text: "Hi" }] },
			...test.expected,
			{ type: "function_result", call_id: "call_1", name: "read_file", result: test.result },
		]);
		expect(body).not.toHaveProperty("previous_interaction_id");
	});

	it("replays signed thoughts and projects grouped text and an unsigned call from two same-plan turns", async () => {
		const unsignedCall = { type: "function_call", id: "call_2", name: "read_file", arguments: { path: "b.py" } };
		const firstText = { type: "text", text: "one" };
		const secondText = { type: "text", text: "two" };
		const messages: Context["messages"] = [...context.messages];
		for (const { callId, steps } of [
			{ callId: "call_1", steps: signedSteps },
			{
				callId: unsignedCall.id,
				steps: [
					{ type: "model_output", content: [firstText] },
					{ type: "model_output", content: [secondText] },
					unsignedCall,
				],
			},
		]) {
			const previous = await stream(planNeon, normalizeContext({ messages }), {
				headers,
				fetch: async () =>
					sseResponse([
						frame({
							event_type: "interaction.completed",
							interaction: { id: callId, status: "requires_action", steps },
						}),
					]),
			}).result();
			expect(previous.stopReason, previous.errorMessage).toBe("toolUse");
			messages.push(previous, {
				role: "toolResult",
				toolCallId: callId,
				toolName: "read_file",
				content: [{ type: "text", text: "file contents" }],
				isError: false,
				timestamp: 2,
			});
		}

		let body: unknown;
		const result = await stream(planNeon, normalizeContext({ messages }), {
			headers,
			fetch: async (url, init) => {
				body = await new Request(url, init).json();
				return sseResponse([completed]);
			},
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(body).toHaveProperty("input", [
			{ type: "user_input", content: [{ type: "text", text: "Hi" }] },
			...signedSteps,
			{ type: "function_result", call_id: "call_1", name: "read_file", result: "file contents" },
			{ type: "model_output", content: [firstText, secondText] },
			{ type: "thought", signature: "skip_thought_signature_validator" },
			unsignedCall,
			{ type: "function_result", call_id: "call_2", name: "read_file", result: "file contents" },
		]);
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
			name: "multiple empty text blocks without phantom newline",
			content: [
				{ type: "text" as const, text: "" },
				{ type: "text" as const, text: "" },
			],
			isError: false,
			expected: "",
		},
		{
			name: "grouped text followed by audio and image in their original media order",
			content: [
				{ type: "text" as const, text: "one" },
				{ type: "audio" as const, mimeType: "audio/mp4", data: "bTRh" },
				{ type: "image" as const, mimeType: "image/png", data: imageData },
				{ type: "text" as const, text: "two" },
			],
			isError: false,
			expected: [
				{ type: "text", text: "one\ntwo" },
				{ type: "audio", mime_type: "audio/m4a", data: "bTRh" },
				{ type: "image", mime_type: "image/png", data: imageData },
			],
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
			name: "empty error result",
			content: [{ type: "text" as const, text: "" }],
			isError: true,
			expected: "",
		},
		{
			name: "whitespace-only text preserved verbatim",
			content: [{ type: "text" as const, text: "\n" }],
			isError: false,
			expected: "\n",
		},
	])("projects plan tool result for $name", async ({ content, isError, expected }) => {
		const previous = await stream(planNeon, context, {
			headers,
			fetch: async () =>
				sseResponse([
					frame({
						event_type: "interaction.completed",
						interaction: { id: "tool-turn", status: "requires_action", steps: signedSteps },
					}),
				]),
		}).result();
		let body: unknown;
		const result = await stream(
			planNeon,
			normalizeContext({
				messages: [
					...context.messages,
					previous,
					{
						role: "toolResult",
						toolCallId: "call_1",
						toolName: "read_file",
						content,
						isError,
						timestamp: 2,
					},
				],
			}),
			{
				headers,
				fetch: async (url, init) => {
					body = await new Request(url, init).json();
					return sseResponse([completed]);
				},
			},
		).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(body).toHaveProperty("input", [
			{ type: "user_input", content: [{ type: "text", text: "Hi" }] },
			...signedSteps,
			{
				type: "function_result",
				call_id: "call_1",
				name: "read_file",
				result: expected,
				...(isError ? { is_error: true } : {}),
			},
		]);
	});
});
