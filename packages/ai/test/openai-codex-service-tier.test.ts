import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stream } from "../src/api/openai-codex-responses.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { AudioContent, Model, ProviderResponse } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "gpt-6.2-sol",
	name: "GPT-6.2 Sol",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};
const context = normalizeContext({ messages: [{ role: "user", content: "Say hello", timestamp: 1 }] });
const apiKey = `aaa.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }))}.bbb`;
const rejection = {
	code: "service_tier_not_allowed",
	message:
		"Fast mode isn't available for the selected model in your workspace. Choose Standard speed or another model.",
};
const completed = {
	type: "response.completed",
	response: {
		id: "resp_success",
		status: "completed",
		usage: { input_tokens: 1_000_000, output_tokens: 1_000_000, total_tokens: 2_000_000 },
	},
};

function sse(...events: object[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function httpRequestBody(body: RequestInit["body"]): Record<string, unknown> {
	const json = body instanceof Uint8Array ? zstdDecompressSync(body).toString("utf8") : body;
	if (typeof json !== "string") {
		throw new Error("Expected a JSON request body");
	}
	const parsed: unknown = JSON.parse(json);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected a JSON object request body");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function stubWebSocket(...events: object[]): unknown[] {
	const requests: unknown[] = [];
	class MockWebSocket extends EventTarget {
		closed = false;

		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(json: string): void {
			const event = events.at(requests.length);
			requests.push(JSON.parse(json));
			if (event === undefined) {
				throw new Error("Unexpected WebSocket request");
			}
			queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) })));
		}

		close(): void {
			this.closed = true;
		}
	}
	vi.stubGlobal("WebSocket", MockWebSocket);
	return requests;
}

afterEach(() => vi.unstubAllGlobals());

describe("Codex Standard service tier fallback", () => {
	it.each([
		["options", "priority"],
		["options", "ultrafast"],
		["onPayload", "priority"],
		["onPayload", "ultrafast"],
	] as const)("retries HTTP 400 when %s sets %s and bills at the Standard rate", async (source, tier) => {
		const onPayload = vi.fn<(payload: unknown) => unknown>((payload) =>
			source === "onPayload" && typeof payload === "object" && payload !== null
				? Object.freeze({ ...payload, service_tier: tier })
				: undefined,
		);
		const onResponse = vi.fn<(response: ProviderResponse) => void>();
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(
				Response.json({ error: rejection }, { status: 400, headers: { "retry-after": "86400" } }),
			)
			.mockResolvedValueOnce(sse(completed));

		const result = await stream(model, context, {
			apiKey,
			transport: "sse",
			serviceTier: source === "options" ? tier : undefined,
			onPayload,
			onResponse,
			fetch,
			maxRetries: 0,
		}).result();

		const rejectionMessage: unknown = expect.stringContaining(rejection.message);
		expect(result).toMatchObject({
			stopReason: "stop",
			usage: { cost: { input: 1, output: 2, total: 3 } },
			diagnostics: [
				{
					type: "service_tier_fallback",
					error: { code: rejection.code, message: rejectionMessage },
					details: { rejectedTier: tier },
				},
			],
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		const first = httpRequestBody(fetch.mock.calls[0][1]?.body);
		const second = httpRequestBody(fetch.mock.calls[1][1]?.body);
		expect(first).toHaveProperty("service_tier", tier);
		expect(second).not.toHaveProperty("service_tier");
		expect(first).toEqual({ ...second, service_tier: tier });
		expect(onPayload).toHaveBeenCalledTimes(1);
		expect(onResponse.mock.calls.map(([response]) => response.status)).toEqual([400, 200]);
	});

	it.each([
		{ tier: "priority", code: "invalid_request_error", attempts: 1 },
		{ tier: undefined, code: rejection.code, attempts: 1 },
		{ tier: "default", code: rejection.code, attempts: 1 },
		{ tier: "priority", code: rejection.code, attempts: 2 },
	] as const)(
		"makes $attempts HTTP attempts for $code with requested tier $tier",
		async ({ tier, code, attempts }) => {
			const fetch = vi.fn<typeof globalThis.fetch>(async () =>
				Response.json({ error: { code, message: "Request rejected" } }, { status: 400 }),
			);
			const result = await stream(model, context, {
				apiKey,
				transport: "sse",
				serviceTier: tier,
				maxRetries: 1,
				fetch,
			}).result();

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("Request rejected");
			expect(fetch).toHaveBeenCalledTimes(attempts);
		},
	);

	it("does not resend when onResponse aborts the request", async () => {
		const controller = new AbortController();
		const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ error: rejection }, { status: 400 }));
		const result = await stream(model, context, {
			apiKey,
			transport: "sse",
			serviceTier: "priority",
			signal: controller.signal,
			onResponse: () => controller.abort(),
			fetch,
		}).result();

		expect(result.stopReason).toBe("aborted");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ servedTier: undefined, total: 3 },
		{ servedTier: "priority", total: 6 },
	])(
		"falls back after an SSE error event and honors the returned tier ($servedTier)",
		async ({ servedTier, total }) => {
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockResolvedValueOnce(sse({ type: "error", ...rejection }))
				.mockResolvedValueOnce(
					sse({ ...completed, response: { ...completed.response, service_tier: servedTier } }),
				);
			const result = await stream(model, context, { apiKey, transport: "sse", serviceTier: "fast", fetch }).result();

			expect(result).toMatchObject({ stopReason: "stop", usage: { cost: { total } } });
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(httpRequestBody(fetch.mock.calls[1][1]?.body)).not.toHaveProperty("service_tier");
		},
	);

	it.each([
		{ type: "error", error: rejection },
		{ type: "response.failed", response: { id: "resp_rejected", status: "failed", error: rejection } },
	])("retries a WebSocket $type once without a service tier", async (failure) => {
		const requests = stubWebSocket(failure, completed);
		const fetch = vi.fn<typeof globalThis.fetch>();
		const result = await stream(model, context, {
			apiKey,
			transport: "websocket",
			serviceTier: "priority",
			fetch,
		}).result();

		const rejectionMessage: unknown = expect.stringContaining(rejection.message);
		expect(result).toMatchObject({
			stopReason: "stop",
			responseId: "resp_success",
			usage: { cost: { total: 3 } },
			diagnostics: [
				{
					type: "service_tier_fallback",
					error: { code: rejection.code, message: rejectionMessage },
					details: { rejectedTier: "priority" },
				},
			],
		});
		expect(requests).toHaveLength(2);
		expect(requests[0]).toHaveProperty("service_tier", "priority");
		expect(requests[1]).not.toHaveProperty("service_tier");
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("PIF-470: Codex combined audio recovery", () => {
	const audioModel = { ...model, input: ["text", "audio"] } satisfies Model<"openai-codex-responses">;
	const audio = (data: string): AudioContent => ({ type: "audio", mimeType: "audio/m4a", data });
	const wireAudio = ({ data }: AudioContent) => ({ type: "input_audio", audio_url: `data:audio/mp4;base64,${data}` });
	const wireText = (text: string) => ({ type: "input_text", text });
	const first = audio("YQ==");
	const second = audio("Yg==");
	const third = audio("Yw==");
	const newest = audio("ZA==");
	const question = "Compare the recordings";
	const toolText = "Three recordings from read";
	const audioContext = normalizeContext({
		messages: [
			{ role: "user", content: [first, { type: "text", text: question }], timestamp: 1 },
			fauxAssistantMessage(fauxToolCall("read", { path: "clips.m4a" }, { id: "call_read" }), {
				stopReason: "toolUse",
				timestamp: 2,
			}),
			{
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				isError: false,
				timestamp: 3,
				content: [second, { type: "text", text: toolText }, third, newest],
			},
		],
	});
	const audioRejection = { code: "audio_too_large", message: "The combined audio input is too large." };
	const failure = { type: "error", error: audioRejection };
	const failedResponse = {
		type: "response.failed",
		response: { id: "resp_rejected", status: "failed", error: audioRejection },
	};
	const limit = "exceeds the combined audio input limit of 64 MiB decoded audio";
	const expectedInput = (userClip: object, firstToolClip: object, secondToolClip: object) => [
		{ role: "user", content: [userClip, wireText(question)] },
		{ type: "function_call", name: "read", call_id: "call_read" },
		{
			type: "function_call_output",
			call_id: "call_read",
			output: [firstToolClip, wireText(toolText), secondToolClip, wireAudio(newest)],
		},
	];

	it.each([
		{ route: "HTTP 400", rejections: 1, outcome: "recovers after removing the oldest clip", stop: "stop" },
		{ route: "SSE", rejections: 2, outcome: "recovers after keeping only the newest clip", stop: "stop" },
		{ route: "WebSocket", rejections: 3, outcome: "ends after two recovery attempts", stop: "error" },
	] as const)("$route $outcome", async ({ route, rejections, stop }) => {
		const websocket = route === "WebSocket";
		const requests = websocket ? stubWebSocket(failure, failure, failure) : [];
		const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
			requests.push(httpRequestBody(init?.body));
			if (requests.length > rejections) {
				return sse(completed);
			}
			if (route === "HTTP 400") {
				return Response.json({ error: audioRejection }, { status: 400 });
			}
			return sse(requests.length === 1 ? failure : failedResponse);
		});
		const onPayload = vi.fn<(payload: unknown) => undefined>();
		const result = await stream(audioModel, audioContext, {
			apiKey,
			fetch,
			onPayload,
			transport: websocket ? "websocket" : "sse",
			maxRetries: 0,
		}).result();

		const rejectionMessage: unknown = expect.stringContaining(audioRejection.message);
		expect(result, result.errorMessage).toMatchObject({
			stopReason: stop,
			...(stop === "error" ? { errorMessage: rejectionMessage } : { responseId: completed.response.id }),
		});
		expect(fetch).toHaveBeenCalledTimes(websocket ? 0 : rejections + 1);
		expect(requests).toHaveLength(rejections > 1 ? 3 : 2);
		const userNotice = wireText(`(audio omitted: ${limit})`);
		const toolNotice = wireText(`(tool audio omitted: ${limit})`);
		const original = expectedInput(wireAudio(first), wireAudio(second), wireAudio(third));
		expect(requests).toMatchObject([
			{ input: original },
			{ input: expectedInput(userNotice, wireAudio(second), wireAudio(third)) },
			...(rejections > 1 ? [{ input: expectedInput(userNotice, toolNotice, toolNotice) }] : []),
		]);
		expect(onPayload).toHaveBeenCalledTimes(1);
		expect(onPayload.mock.calls[0][0]).toMatchObject({ input: original });
	});

	it.each(["per-file", "lone clip", "after output", "abort"] as const)("does not resend on %s", async (scenario) => {
		const controller = new AbortController();
		const error =
			scenario === "per-file" ? { ...audioRejection, message: "The audio input is too large." } : audioRejection;
		const partial = [
			{ type: "response.output_item.added", item: { type: "message", role: "assistant", content: [] } },
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			{ type: "response.output_text.delta", delta: "Already started" },
		];
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			sse(...(scenario === "after output" ? partial : []), { type: "error", error }),
		);
		const lone = normalizeContext({ messages: [{ role: "user", content: [newest], timestamp: 1 }] });
		const result = await stream(audioModel, scenario === "lone clip" ? lone : audioContext, {
			apiKey,
			fetch,
			transport: "sse",
			signal: controller.signal,
			onResponse: scenario === "abort" ? () => controller.abort() : undefined,
			maxRetries: 0,
		}).result();

		const rejectionMessage: unknown = expect.stringContaining(error.message);
		expect(result).toMatchObject(
			scenario === "abort"
				? { stopReason: "aborted" }
				: {
						stopReason: "error",
						errorMessage: rejectionMessage,
						...(scenario === "after output" ? { content: [{ type: "text", text: "Already started" }] } : {}),
					},
		);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
