import { describe, expect, it, vi } from "vitest";
import { streamSimple as azure } from "../src/api/azure-openai-responses.ts";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import { streamSimple as openai } from "../src/api/openai-responses.ts";
import { getCacheWarmingRequestOptions, isCacheWarmingReplayable } from "../src/cache-warming.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { AssistantMessage, AudioContent, Message, SimpleStreamOptions, TranscriptContext } from "../src/types.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { projectGatewayMessages, transformMessages } from "../src/utils/transform-messages.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function asRecord(value: unknown, label = "object"): Record<string, unknown> {
	if (!isRecord(value) || Array.isArray(value)) {
		throw new Error(`Expected ${label}`);
	}
	return Object.fromEntries(Object.entries(value));
}

function asRecordArray(value: unknown, label = "array of objects"): Record<string, unknown>[] {
	if (!Array.isArray(value)) {
		throw new Error(`Expected ${label}`);
	}
	return value.map((entry) => asRecord(entry, label));
}

function parseJsonObject(body: RequestInit["body"]): Record<string, unknown> {
	if (typeof body !== "string") {
		throw new Error("Expected JSON string request body");
	}
	return asRecord(JSON.parse(body), "JSON object body");
}

function parseRequestInput(body: RequestInit["body"]): Record<string, unknown>[] {
	return asRecordArray(parseJsonObject(body).input, "request input");
}

function streamForRoute(
	route: "openai" | "azure" | "codex",
	transcript: TranscriptContext,
	options: SimpleStreamOptions,
) {
	if (route === "codex") {
		return codex(codexModel, transcript, options);
	}
	if (route === "azure") {
		return azure(
			{
				...model,
				api: "azure-openai-responses",
				provider: "azure",
				baseUrl: "https://example.openai.azure.com",
			},
			transcript,
			options,
		);
	}
	return openai(model, transcript, options);
}

const model = getBuiltinModel("openai", "gpt-6.3-astra");
const codexModel = { ...getBuiltinModel("openai-codex", "gpt-6.3-astra"), baseUrl: "https://example.test" };
const account = { "https://api.openai.com/auth": { chatgpt_account_id: "test" } };
const apiKey = `test.${Buffer.from(JSON.stringify(account)).toString("base64url")}.test`;
const user = { role: "user", content: "hello", timestamp: 1 } as const;
const context = normalizeContext({ messages: [user] });

function reply(events: object[] = [], transformations: object[] = []) {
	const terminal = {
		type: "response.completed",
		response: { id: "resp_1", status: "completed", input_transformations: transformations },
	};
	return new Response([...events, terminal].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

it("PIF-409: sends inline files in user order without exposing local references", async () => {
	const pdf = { type: "document", filename: "/private/report.pdf", mimeType: "application/pdf" } as const;
	const transcript = normalizeContext({
		messages: [
			{
				...user,
				content: [
					{ ...pdf, data: "JVBERg==" },
					{ type: "text", text: "Compare" },
					{ ...pdf, source: { kind: "file", path: pdf.filename, size: 4, mtimeMs: 1 } },
				],
			},
		],
	});
	const requests: Record<string, unknown>[][] = [];
	const result = await openai(model, transcript, {
		apiKey: "sk-test",
		transport: "sse",
		fetch: async (_, init) => {
			requests.push(parseRequestInput(init?.body));
			return reply();
		},
	}).result();
	expect(result.stopReason, result.errorMessage).toBe("stop");
	expect(requests[0]).toEqual([
		{
			role: "user",
			content: [
				{ type: "input_file", filename: "report.pdf", file_data: "data:application/pdf;base64,JVBERg==" },
				{ type: "input_text", text: "Compare" },
				{ type: "input_text", text: "(document omitted: model requires inline document data)" },
			],
		},
	]);
});

it.each(["openai", "codex"])("PIF-405: sends recordings in place on %s and omits unplayable history", async (route) => {
	const transcript = normalizeContext({
		messages: [
			{
				...user,
				content: [
					{ type: "audio", mimeType: "audio/flac", data: "RkxBQw==" },
					{ type: "audio", mimeType: "audio/pcm", data: "UENN" },
				],
			},
			{
				...user,
				content: [
					{ type: "audio", mimeType: "audio/x-m4a", data: "YQ==" },
					{ type: "text", text: "Compare these clips" },
					{ type: "audio", mimeType: "audio/mp3", data: "Yg==" },
					{ type: "audio", mimeType: "audio/webm; codecs=opus", data: "Yw==" },
				],
			},
		],
	});
	const requests: Record<string, unknown>[][] = [];
	const options: SimpleStreamOptions = {
		apiKey: route === "codex" ? apiKey : "sk-test",
		transport: "sse",
		fetch: async (_, init) => {
			requests.push(parseRequestInput(init?.body));
			return reply();
		},
	};
	const stream = route === "codex" ? codex(codexModel, transcript, options) : openai(model, transcript, options);
	const result = await stream.result();
	expect(result.stopReason, result.errorMessage).toBe("stop");
	const omittedAudio: unknown = expect.stringContaining("audio omitted");
	expect(requests[0].filter((item) => item.role === "user")).toEqual([
		{
			role: "user",
			content: [
				{ type: "input_text", text: omittedAudio },
				{ type: "input_text", text: omittedAudio },
			],
		},
		{
			role: "user",
			content: [
				{ type: "input_audio", audio_url: "data:audio/mp4;base64,YQ==" },
				{ type: "input_text", text: "Compare these clips" },
				{ type: "input_audio", audio_url: "data:audio/mpeg;base64,Yg==" },
				{ type: "input_audio", audio_url: "data:audio/webm;base64,Yw==" },
			],
		},
	]);
});

it("bounds each inline recording by its complete 50 MiB Responses data URL, including the canonical prefix", () => {
	const limit = 50 * 1024 * 1024;
	const prefix = "data:audio/wav;base64,";
	const data = "A".repeat(4 * Math.floor((limit - prefix.length) / 4));
	const fitting = { type: "audio", mimeType: "audio/x-wav", data, durationSec: 705 } as const;
	const oversized = { ...fitting, data: `${data}AAAA` };
	const messages: Message[] = [{ ...user, content: [fitting, oversized] }];
	const [projected] = transformMessages(messages, model);
	if (typeof projected.content === "string") {
		throw new Error("Expected audio blocks");
	}
	expect(projected.content.map((part) => part.type)).toEqual(["audio", "text"]);
	const sizeLimitText: unknown = expect.stringContaining("50 MiB");
	expect(projected.content[1]).toMatchObject({ text: sizeLimitText });
	expect(messages[0].content).toEqual([fitting, oversized]);
});

it.each(["openai", "azure", "codex"] as const)(
	"PIF-470: fits measured user and tool recordings newest first within the decoded audio limit on %s",
	async (route) => {
		// Duration metadata models hydrated 24 kHz mono PCM16; the wire stubs stay tiny.
		const clip = (data: string, samples: number): AudioContent => ({
			type: "audio",
			mimeType: "audio/m4a",
			data,
			durationSec: samples / 24_000,
		});
		// These counts sum to exactly 64 MiB of PCM. Dividing then multiplying the
		// first count by 24,000 rounds slightly above the integer in JavaScript.
		const fitting = clip("YQ==", 16_000_010);
		const crossing = clip("Yg==", 16_000_010.25); // One extra 96 kHz source sample.
		const olderToolClip = clip("Yw==", 17_554_422);
		const newestToolClip = clip("ZA==", 17_554_422);
		const unsupported = { ...clip("ZQ==", 24_000_000), mimeType: "audio/flac" };
		const unmeasured: AudioContent = { type: "audio", mimeType: "audio/m4a", data: "Zg==" };
		const gemini = getBuiltinModel("google", "gemini-4-neon");
		const messages: Message[] = [
			{ ...user, content: [fitting, { type: "text", text: "Compare with the read result" }, crossing] },
			{
				...fauxAssistantMessage(fauxToolCall("read", { path: "clips.m4a" }, { id: "call_read" }), {
					stopReason: "toolUse",
					timestamp: 2,
				}),
				api: gemini.api,
				provider: gemini.provider,
				model: gemini.id,
			},
			{
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				isError: false,
				timestamp: 3,
				content: [
					olderToolClip,
					{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
					{ type: "text", text: "Latest recording" },
					newestToolClip,
					unsupported,
					unmeasured,
				],
			},
		];
		const original = structuredClone(messages);
		const requests: Record<string, unknown>[][] = [];
		const result = await streamForRoute(route, normalizeContext({ messages }), {
			apiKey: route === "codex" ? apiKey : "sk-test",
			transport: "sse",
			fetch: async (_, init) => {
				requests.push(parseRequestInput(init?.body));
				return reply();
			},
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");

		const combinedLimit: unknown = expect.stringContaining("combined audio input limit");
		const unsupportedFormat: unknown = expect.stringContaining("Responses requires WAV, MP3, M4A, WebM or Ogg");
		expect(requests[0].find((item) => item.role === "user")?.content).toEqual([
			{ type: "input_audio", audio_url: "data:audio/mp4;base64,YQ==" },
			{ type: "input_text", text: "Compare with the read result" },
			{ type: "input_text", text: combinedLimit },
		]);
		expect(requests[0].find((item) => item.type === "function_call_output")).toEqual({
			type: "function_call_output",
			call_id: "call_read",
			output: [
				{ type: "input_text", text: combinedLimit },
				{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,aW1hZ2U=" },
				{ type: "input_text", text: "Latest recording" },
				{ type: "input_audio", audio_url: "data:audio/mp4;base64,ZA==" },
				{ type: "input_text", text: unsupportedFormat },
				{ type: "input_audio", audio_url: "data:audio/mp4;base64,Zg==" },
			],
		});
		const gateway = projectGatewayMessages(messages, model);
		expect(gateway[0].content[2]).toEqual({ type: "text", text: combinedLimit });
		expect(gateway[2].content[3]).toEqual({ type: "audio", mimeType: "audio/mp4", data: "ZA==" });
		expect(messages).toEqual(original);
		const backOnGemini = transformMessages(messages, gemini);
		expect(backOnGemini[0].content).toEqual(original[0].content);
		expect(backOnGemini[2].content).toEqual(original[2].content);
	},
);

describe("PIF-366: cache warming needs a capped, reproducible prompt", () => {
	async function runPair(requestKey: string, persistent: boolean) {
		const requests: Record<string, unknown>[] = [];
		const options: SimpleStreamOptions = {
			apiKey: requestKey,
			persistent,
			reasoning: "high",
			fetch: async (_, init) => {
				requests.push(parseJsonObject(init?.body));
				return reply();
			},
		};
		const warm = getCacheWarmingRequestOptions(options, new AbortController().signal);
		for (const req of [options, warm]) {
			expect((await openai(model, context, req).result()).stopReason).toBe("stop");
		}
		return { options, original: requests[0], replay: requests[1] };
	}

	it("replays an eligible sk-key non-persistent request with max_output_tokens=16", async () => {
		const { options, original, replay } = await runPair("sk-key", false);
		expect(replay).toEqual({ ...original, max_output_tokens: 16 });
		expect(isCacheWarmingReplayable(model, options)).toBe(true);
	});

	it("marks chatgpt-sign-in non-persistent requests ineligible without capping max_output_tokens", async () => {
		const { options, replay } = await runPair("chatgpt-sign-in", false);
		expect(replay).not.toHaveProperty("max_output_tokens");
		expect(isCacheWarmingReplayable(model, options)).toBe(false);
	});

	it("marks persistent requests ineligible and strips clock/persistent reasoning on warm", async () => {
		const { options, original, replay } = await runPair("sk-key", true);
		expect(original.tools).toContainEqual({ type: "clock" });
		expect(replay.tools).toBeUndefined();
		expect(replay.reasoning).not.toEqual(original.reasoning);
		expect(isCacheWarmingReplayable(model, options)).toBe(false);
	});

	it("excludes Codex routes that omit max_output_tokens", async () => {
		const uncapped = { ...codexModel, compat: { ...codexModel.compat, supportsMaxOutputTokens: false } };
		const requests: Record<string, unknown>[] = [];
		const options: SimpleStreamOptions = {
			apiKey,
			transport: "sse",
			fetch: async (_, init) => {
				requests.push(parseJsonObject(init?.body));
				return reply();
			},
		};
		const warm = getCacheWarmingRequestOptions(options, new AbortController().signal);
		expect((await codex(uncapped, context, warm).result()).stopReason).toBe("stop");
		expect(requests[0]).not.toHaveProperty("max_output_tokens");
		expect(isCacheWarmingReplayable(uncapped, options)).toBe(false);
	});
});

describe("PIF-368: Codex HTTP retries", () => {
	it.each([
		[403, "forbidden", undefined],
		[413, "payload_too_large", undefined],
		[429, "usage_limit_reached", undefined],
		[429, "usage_not_included", undefined],
		// PIF-473: explicit no-retry advice must also reach the shared turn policy.
		[503, "server_is_overloaded", { "x-should-retry": "false" }],
	] as const)("stops at the first %i %s", async (status, code, retryAdvice) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json(
				{ error: { code, message: "Rejected" } },
				{
					status,
					headers: { "retry-after": "0", ...retryAdvice },
				},
			),
		);
		const result = await codex(codexModel, context, { apiKey, transport: "sse", fetch, maxRetries: 1 }).result();
		expect(result.stopReason).toBe("error");
		expect(isRetryableAssistantError(result)).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each([0, 1])("recovers from transient throttling with %i provider retries", async (maxRetries) => {
		const fetch = vi
			.fn<typeof globalThis.fetch>(async () => reply())
			.mockResolvedValueOnce(
				Response.json(
					{
						error: { code: "rate_limit_exceeded", message: "Please slow down" },
					},
					{ status: 429, headers: { "retry-after": "0" } },
				),
			);
		const result = await retryAssistantCall(
			() => codex(codexModel, context, { apiKey, transport: "sse", fetch, maxRetries }).result(),
			{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
			undefined,
		);
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});

function failedResponseEvent(error: object) {
	return {
		type: "response.failed",
		response: {
			id: "resp_failed",
			status: "failed",
			error,
			output: [],
			usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
		},
	};
}

async function replaySseFailure(
	route: Parameters<typeof streamForRoute>[0],
	transcript: TranscriptContext,
	event: object,
	serviceTier?: SimpleStreamOptions["serviceTier"],
) {
	const requests: Record<string, unknown>[][] = [];
	const attempts: AssistantMessage[] = [];
	const result = await retryAssistantCall(
		async () => {
			const attempt = await streamForRoute(route, transcript, {
				apiKey: route === "codex" ? apiKey : "sk-test",
				transport: "sse",
				maxRetries: 0,
				serviceTier,
				fetch: async (_, init) => {
					requests.push(parseRequestInput(init?.body));
					return requests.length === 1
						? new Response(`data: ${JSON.stringify(event)}\n\n`, {
								headers: { "content-type": "text/event-stream" },
							})
						: reply();
				},
			}).result();
			attempts.push(attempt);
			return attempt;
		},
		{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
		undefined,
	);
	return { result, attempts, requests };
}

it.each([
	{
		name: "temporary audio processing code",
		code: "audio_processing_unavailable",
		message: "Unable to process audio.",
		retryable: true,
	},
	{
		name: "temporary audio processing code in a failed response",
		code: "audio_processing_unavailable",
		message: "Unable to process audio.",
		failedResponse: true,
		retryable: true,
	},
	{
		name: "temporary audio failure without a code",
		code: undefined,
		message: "Audio processing is temporarily unavailable. Please try again.",
		retryable: true,
	},
	{
		name: "oversized audio file",
		code: "audio_too_large",
		message: "The audio input is too large.",
		retryable: false,
	},
	{ name: "generic retry wording", code: "invalid_request_error", message: "Please try again.", retryable: false },
	{ name: "flat server error", code: "server_error", message: "boom", flat: true, retryable: true },
	{
		name: "nested overloaded server",
		code: "server_is_overloaded",
		errorType: "service_unavailable_error",
		message: "We could not process this request.",
		retryable: true,
	},
	{
		name: "service unavailable without a code",
		errorType: "service_unavailable_error",
		message: "We could not process this request.",
		retryable: true,
	},
	{
		name: "failed response with service-unavailable type only",
		errorType: "service_unavailable_error",
		message: "We could not process this request.",
		failedResponse: true,
		retryable: true,
	},
	{
		name: "rate limit without retry wording",
		code: "rate_limit_exceeded",
		message: "We could not process this request.",
		retryable: true,
	},
	{
		name: "quota exhaustion with throttle wording",
		code: "insufficient_quota",
		errorType: "insufficient_quota",
		message: "Rate limit exceeded",
		retryable: false,
	},
	{
		name: "failed response with quota-exhaustion type only",
		errorType: "insufficient_quota",
		message: "Rate limit exceeded.",
		failedResponse: true,
		retryable: false,
	},
	{
		name: "plan limit with throttle wording",
		code: "usage_limit_reached",
		message: "Rate limit exceeded",
		retryable: false,
	},
	{ name: "Codex content rejection", code: "prohibited_content", message: "Request blocked.", retryable: false },
	{
		name: "combined audio limit with retry veto",
		code: "audio_too_large",
		message: "The combined audio input is too large.",
		noRetry: true,
		retryable: false,
	},
	{
		name: "service tier rejection with retry veto",
		code: "service_tier_not_allowed",
		message:
			"Fast mode isn't available for the selected model in your workspace. Choose Standard speed or another model.",
		serviceTier: "priority",
		noRetry: true,
		retryable: false,
	},
])("PIF-472/PIF-473: Codex SSE $name has retryable=$retryable", async (scenario) => {
	const { code, errorType, message, failedResponse = false, serviceTier, retryable } = scenario;
	const clips = ["YQ==", "Yg=="].map((data): AudioContent => ({ type: "audio", mimeType: "audio/m4a", data }));
	const transcript = normalizeContext({ messages: [{ ...user, content: clips }] });
	const error = {
		code,
		type: errorType,
		message,
		...(scenario.noRetry === true ? { headers: { "x-should-retry": "false" } } : {}),
	};
	let event: object = { type: "error", error };
	if (scenario.flat === true) {
		event = { type: "error", code, message };
	} else if (failedResponse) {
		event = failedResponseEvent(error);
	}
	const { result, attempts, requests } = await replaySseFailure("codex", transcript, event, serviceTier);
	const failedMessage = code === undefined ? message : `${code}: ${message}`;
	expect(attempts[0]).toMatchObject({
		stopReason: "error",
		errorMessage: failedResponse ? failedMessage : `Codex error: ${message}`,
		content: [],
		...(failedResponse ? { responseId: "resp_failed", usage: { input: 7, output: 1, totalTokens: 8 } } : {}),
	});
	expect(result.stopReason, result.errorMessage).toBe(retryable ? "stop" : "error");
	expect(isRetryableAssistantError(attempts[0])).toBe(retryable);
	expect(attempts[0].rawStopReason).toBe(failedResponse ? "failed" : (code ?? errorType));
	expect(attempts).toHaveLength(retryable ? 2 : 1);
	const input = [
		{
			role: "user",
			content: clips.map(({ data }) => ({ type: "input_audio", audio_url: `data:audio/mp4;base64,${data}` })),
		},
	];
	expect(requests).toEqual(retryable ? [input, input] : [input]);
});

describe.each(["openai", "azure"] as const)("PIF-473: %s SSE error policy", (route) => {
	it.each([
		["service_unavailable_error", "We could not process this request.", true],
		["insufficient_quota", "Rate limit exceeded.", false],
	] as const)("uses %s from response.failed without changing terminal status", async (type, message, retryable) => {
		const { result, attempts, requests } = await replaySseFailure(
			route,
			context,
			failedResponseEvent({ type, message }),
		);
		expect(attempts[0]).toMatchObject({
			stopReason: "error",
			rawStopReason: "failed",
			responseId: "resp_failed",
			errorMessage: `unknown: ${message}`,
			usage: { input: 7, output: 1, totalTokens: 8 },
		});
		expect(result.stopReason, result.errorMessage).toBe(retryable ? "stop" : "error");
		expect(requests).toHaveLength(retryable ? 2 : 1);
	});

	it.each(["invalid_request_error", "prohibited_content"])(
		"does not retry nested %s despite temporary wording",
		async (code) => {
			const message = "The service is temporarily unavailable.";
			const { result, requests } = await replaySseFailure(route, context, {
				type: "error",
				error: { code, message },
			});
			expect(result.stopReason, result.errorMessage).toBe("error");
			expect(result.rawStopReason).toBe(code);
			expect(result.errorMessage).toContain(message);
			expect(requests).toHaveLength(1);
		},
	);
});

it.each(["openai", "azure", "codex"] as const)(
	"PIF-370: evicts only the rejected post-hook prefix on %s",
	async (route) => {
		const messages: Message[] = [user];
		const sent: Record<string, unknown>[][] = [];
		const options: SimpleStreamOptions = {
			apiKey: route === "codex" ? apiKey : "sk-test",
			transport: "sse",
			fetch: async (_, init) => {
				sent.push(parseRequestInput(init?.body));
				if (sent.length === 1) {
					return reply([
						{
							type: "response.output_item.done",
							output_index: 0,
							item: { type: "reasoning", id: "rs_dead", summary: [], encrypted_content: "opaque" },
						},
					]);
				}
				if (sent.length === 2) {
					return reply([], [{ type: "reasoning", id: "rs_dead", action: "removed", reason: "prefix_mismatch" }]);
				}
				return reply();
			},
		};
		const turn = async () => {
			const transcript = normalizeContext({ messages });
			const stream = streamForRoute(route, transcript, options);
			const output = await stream.result();
			expect(output.stopReason, output.errorMessage).toBe("stop");
			messages.push(output, user);
		};
		await turn();
		options.onPayload = (payload) => {
			const body = asRecord(payload, "payload");
			const input = asRecordArray(body.input, "payload input");
			return Object.freeze({ ...body, input: Object.freeze([{ role: "developer", content: "edit" }, ...input]) });
		};
		await turn();
		await turn();
		await turn();
		delete options.onPayload;
		await turn();
		expect(sent.map((input) => input.flatMap((item) => (item.type === "reasoning" ? [item.id] : [])))).toEqual([
			[],
			["rs_dead"],
			[],
			[],
			["rs_dead"],
		]);
	},
);

it("PIF-470: does not replay rejected reasoning under the same trimmed audio prefix", async () => {
	const reasoning = { type: "reasoning", id: "rs_audio", summary: [], encrypted_content: "opaque" };
	const removal = { type: "reasoning", id: reasoning.id, action: "removed", reason: "prefix_mismatch" };
	const rejectAudio = () =>
		new Response(
			`data: ${JSON.stringify({
				type: "error",
				error: { code: "audio_too_large", message: "The combined audio input is too large." },
			})}\n\n`,
			{ headers: { "content-type": "text/event-stream" } },
		);
	const responses = [
		reply([{ type: "response.output_item.done", output_index: 0, item: reasoning }]),
		rejectAudio(),
		reply([], [removal]),
		rejectAudio(),
		reply(),
	];
	const messages: Message[] = [{ ...user, content: [{ type: "audio", mimeType: "audio/m4a", data: "YQ==" }] }];
	const sent: Record<string, unknown>[][] = [];
	const onPayload = vi.fn<(payload: unknown) => undefined>();
	const turn = async () => {
		onPayload.mockClear();
		const result = await codex(codexModel, normalizeContext({ messages }), {
			apiKey,
			transport: "sse",
			onPayload,
			fetch: async (_, init) => {
				sent.push(parseRequestInput(init?.body));
				return responses.shift() ?? reply();
			},
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(onPayload).toHaveBeenCalledOnce();
		return result;
	};
	const seed = await turn();
	messages.push(seed, { ...user, timestamp: 2, content: [{ type: "audio", mimeType: "audio/m4a", data: "Yg==" }] });
	const rejected = await turn();
	const recordedHash: unknown = expect.any(String);
	expect(rejected.diagnostics).toMatchObject([
		{
			type: "openai_input_transformations",
			details: { transformations: [removal], prefixHashes: { [reasoning.id]: recordedHash } },
		},
	]);
	messages.push(rejected, { ...user, content: "Compare again", timestamp: 3 });
	await turn();

	expect(sent.map((input) => asRecordArray(input.find((item) => item.role === "user")?.content)[0].type)).toEqual([
		"input_audio",
		"input_audio",
		"input_text",
		"input_audio",
		"input_text",
	]);
	expect(sent.map((input) => input.flatMap((item) => (item.type === "reasoning" ? [item.id] : [])))).toEqual([
		[],
		[reasoning.id],
		[reasoning.id],
		[reasoning.id],
		[],
	]);
});

it("cancels the unread Responses body when an onResponse hook rejects", async () => {
	const cancel = vi.fn<() => void>();
	const result = await openai(model, context, {
		apiKey: "sk-test",
		transport: "sse",
		fetch: async () => new Response(new ReadableStream({ cancel })),
		onResponse: async () => {
			throw new Error("hook rejected");
		},
	}).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("hook rejected");
	expect(cancel).toHaveBeenCalledOnce();
});
