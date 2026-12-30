import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimple as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as streamAzureOpenAIResponses } from "../src/api/azure-openai-responses.ts";
import { streamSimple as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { createGoogleFetch } from "../src/api/google-client.ts";
import { streamSimple as streamGoogleGenerativeAI } from "../src/api/google-generative-ai.ts";
import { streamSimple as streamGoogleVertex } from "../src/api/google-vertex.ts";
import { streamSimple as streamMistral } from "../src/api/mistral-conversations.ts";
import { streamSimple as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import { streamSimple as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { streamSimple as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { generateImages as generateOpenRouterChatImages } from "../src/api/openrouter-chat-images.ts";
import { generateImages as generateOpenRouterImages } from "../src/api/openrouter-images.ts";
import { streamSimple as streamPiMessages } from "../src/api/pi-messages.ts";
import type { Api, FetchFunction, ImageModel, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const context = normalizeContext({
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
});

function createModel<TApi extends Api>(api: TApi): Model<TApi> {
	return {
		id: "test-model",
		name: "Test Model",
		api,
		provider: "test-provider",
		baseUrl: "https://upstream.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 10_000,
		maxTokens: 1_000,
	};
}

function mockFetches() {
	const fallback = vi.fn<FetchFunction>(async () => {
		throw new Error("ambient fetch must not be called");
	});
	const custom = vi.fn<FetchFunction>(
		async () =>
			new Response(JSON.stringify({ error: { message: "upstream rejected request" } }), {
				status: 401,
				headers: { "content-type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fallback);
	return { custom, fallback };
}

function expectOnlyCustomFetch(
	custom: ReturnType<typeof vi.fn<FetchFunction>>,
	fallback: ReturnType<typeof vi.fn<FetchFunction>>,
) {
	expect(custom).toHaveBeenCalled();
	expect(fallback).not.toHaveBeenCalled();
	expect(globalThis.fetch).toBe(fallback);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("fetch stream option", () => {
	it("IMP-123: times out a Google fetch that ignores abort and cancels its late body", async () => {
		vi.useFakeTimers();
		const late = Promise.withResolvers<Response>();
		const cancel = vi.fn<() => void>();
		try {
			const fetch = createGoogleFetch("Google", createModel("google-generative-ai"), {
				fetch: () => late.promise,
				timeoutMs: 20,
			});
			const result = fetch("https://upstream.test/");
			const rejection = vi.fn<(error: unknown) => void>();
			void result.catch(rejection);
			await vi.advanceTimersByTimeAsync(20);
			expect(rejection).toHaveBeenCalledWith(new Error("Google response headers timed out after 20ms"));

			late.resolve(new Response(new ReadableStream({ cancel })));
			await vi.advanceTimersByTimeAsync(0);
			expect(cancel).toHaveBeenCalledOnce();
		} finally {
			late.resolve(new Response());
			vi.useRealTimers();
		}
	});

	it.each([
		["IMP-132", "azure-openai-responses"],
		["IMP-133", "openai-completions"],
	] as const)("%s: cancels the unread %s body when onResponse rejects", async (_id, api) => {
		const cancel = vi.fn<() => void>();
		const onResponse = vi.fn(async () => {
			throw new Error("response hook failed");
		});
		const options = {
			apiKey: "test-key",
			maxRetries: 0,
			fetch: async () =>
				new Response(new ReadableStream({ cancel }), { headers: { "content-type": "text/event-stream" } }),
			onResponse,
		};
		const stream =
			api === "azure-openai-responses"
				? streamAzureOpenAIResponses(createModel(api), context, options)
				: streamOpenAICompletions(createModel(api), context, options);
		const result = await stream.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("response hook failed");
		expect(onResponse).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("passes fetch through to the Anthropic SDK with Pi's existing request format", async () => {
		const { custom, fallback } = mockFetches();
		await streamAnthropic(createModel("anthropic-messages"), context, {
			apiKey: "test-key",
			fetch: custom,
			maxRetries: 0,
			temperature: 0.5,
		}).result();
		expectOnlyCustomFetch(custom, fallback);
		const request = new Request(...custom.mock.calls[0]!);
		expect(request.headers.get("anthropic-version")).toBe("2023-06-01");
		expect(request.headers.get("x-api-key")).toBe("test-key");
		expect(request.headers.has("authorization")).toBe(false);
		expect(await request.json()).toMatchObject({ temperature: 0.5 });
	});

	it("passes fetch through streamSimple to OpenAI SDK adapters", async () => {
		const adapters = [
			() =>
				streamOpenAICompletions(createModel("openai-completions"), context, {
					apiKey: "test-key",
					fetch: custom,
					maxRetries: 0,
				}).result(),
			() =>
				streamOpenAIResponses(createModel("openai-responses"), context, {
					apiKey: "test-key",
					fetch: custom,
					maxRetries: 0,
				}).result(),
			() =>
				streamAzureOpenAIResponses(createModel("azure-openai-responses"), context, {
					apiKey: "test-key",
					fetch: custom,
					maxRetries: 0,
				}).result(),
		];
		const { custom, fallback } = mockFetches();
		for (const run of adapters) {
			await run();
		}
		expect(custom).toHaveBeenCalledTimes(adapters.length);
		expect(fallback).not.toHaveBeenCalled();
		expect(globalThis.fetch).toBe(fallback);
	});

	it("uses fetch for Mistral, Codex SSE, and pi-messages HTTP requests", async () => {
		const { custom, fallback } = mockFetches();
		await streamMistral(createModel("mistral-conversations"), context, {
			apiKey: "test-key",
			fetch: custom,
		}).result();
		await streamOpenAICodexResponses(createModel("openai-codex-responses"), context, {
			apiKey: `header.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } }))}.signature`,
			fetch: custom,
			transport: "sse",
			maxRetries: 0,
		}).result();
		await streamPiMessages(createModel("pi-messages"), context, {
			apiKey: "test-key",
			fetch: custom,
		}).result();
		expect(custom).toHaveBeenCalledTimes(3);
		expect(fallback).not.toHaveBeenCalled();
		expect(globalThis.fetch).toBe(fallback);
	});

	// Regression test for #12097: the Google adapters rejected a custom fetch.
	it("passes fetch through streamSimple to the Google GenAI SDK adapters", async () => {
		const { custom, fallback } = mockFetches();
		const google = await streamGoogleGenerativeAI(createModel("google-generative-ai"), context, {
			apiKey: "test-key",
			fetch: custom,
			maxRetries: 0,
		}).result();
		const vertex = await streamGoogleVertex(createModel("google-vertex"), context, {
			apiKey: "test-key",
			fetch: custom,
			maxRetries: 0,
		}).result();

		expect(google.errorMessage).toContain("upstream rejected request");
		expect(vertex.errorMessage).toContain("upstream rejected request");
		expect(custom).toHaveBeenCalledTimes(2);
		expect(custom.mock.calls[0]?.[0].toString()).toContain("https://upstream.test/v1");
		expect(custom.mock.calls[1]?.[0].toString()).toContain("https://upstream.test/v1");
		expect(fallback).not.toHaveBeenCalled();
		expect(globalThis.fetch).toBe(fallback);
	});

	// #12097: without a fetch, @google/genai adds a per-request dispatcher that disables the
	// global dispatcher's header and body timeouts.
	it("keeps the global dispatcher for Google adapters when no fetch is given", async () => {
		const ambient = vi.fn<FetchFunction>(
			async () =>
				new Response(JSON.stringify({ error: { message: "upstream rejected request" } }), {
					status: 401,
					headers: { "content-type": "application/json" },
				}),
		);
		vi.stubGlobal("fetch", ambient);
		await streamGoogleGenerativeAI(createModel("google-generative-ai"), context, { apiKey: "test-key" }).result();
		await streamGoogleVertex(createModel("google-vertex"), context, { apiKey: "test-key" }).result();

		expect(ambient).toHaveBeenCalledTimes(2);
		for (const [, init] of ambient.mock.calls) {
			expect(init).not.toHaveProperty("dispatcher");
		}
	});

	it.each([
		{ api: "google-generative-ai" as const, mode: "continue" as const },
		{ api: "google-generative-ai" as const, mode: "cancel" as const },
		{ api: "google-generative-ai" as const, mode: "disable" as const },
		{ api: "google-vertex" as const, mode: "continue" as const },
		{ api: "google-vertex" as const, mode: "cancel" as const },
		{ api: "google-vertex" as const, mode: "disable" as const },
	])("controls $api continuation inside Pi (mode=$mode)", async ({ api, mode }) => {
		const ambient = vi
			.fn<FetchFunction>()
			.mockResolvedValueOnce(
				new Response(
					`data: ${JSON.stringify({
						candidates: [
							{
								content: { parts: [{ text: "partial" }] },
								finishReason: "CONTINUATION",
								continuationToken: "checkpoint",
							},
						],
					})}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				),
			)
			.mockResolvedValue(
				new Response(
					`data: ${JSON.stringify({
						candidates: [{ content: { parts: [{ text: "resumed" }] }, finishReason: "STOP" }],
					})}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				),
			);
		vi.stubGlobal("fetch", ambient);

		const controller = new AbortController();
		let sdkAutoContinuation: boolean | undefined;
		const options = {
			apiKey: "test-key",
			maxRetries: 0,
			signal: controller.signal,
			...(mode === "disable" && { disableContinuation: true }),
			onPayload: (payload: unknown) => {
				sdkAutoContinuation = (payload as { config?: { automaticContinuation?: boolean } }).config
					?.automaticContinuation;
			},
			onProviderStreamEvent: () => {
				if (mode === "cancel") controller.abort();
			},
		};
		const result =
			api === "google-generative-ai"
				? await streamGoogleGenerativeAI(createModel(api), context, options).result()
				: await streamGoogleVertex(createModel(api), context, options).result();

		expect(sdkAutoContinuation).toBe(false);
		if (mode === "continue") {
			expect(ambient).toHaveBeenCalledTimes(2);
			expect(result.stopReason).toBe("stop");
			expect(result.rawStopReason).toBe("STOP");
			expect(result.content).toEqual([{ type: "text", text: "partialresumed" }]);
			const hop1Body = JSON.parse(String(ambient.mock.calls[0]?.[1]?.body));
			const hop2Body = JSON.parse(String(ambient.mock.calls[1]?.[1]?.body));
			expect(hop1Body.continuationToken).toBeUndefined();
			expect(hop2Body.continuationToken).toBe("checkpoint");
			expect(hop2Body.contents).toEqual(hop1Body.contents);
		} else {
			expect(ambient).toHaveBeenCalledOnce();
			expect(result.stopReason).toBe(mode === "cancel" ? "aborted" : "length");
			expect(result.rawStopReason).toBe("CONTINUATION");
			expect(result.content).toEqual([{ type: "text", text: "partial" }]);
		}
	});

	it("uses fetch for image generation", async () => {
		const { custom, fallback } = mockFetches();
		const chatImageModel: ImageModel<"openrouter-chat-images"> = {
			...createModel("openrouter-chat-images"),
			type: "image",
			provider: "openrouter",
			output: ["image"],
		};
		const imagesModel: ImageModel<"openrouter-images"> = {
			...createModel("openrouter-images"),
			type: "image",
			provider: "openrouter",
			output: ["image"],
		};
		await generateOpenRouterChatImages(
			chatImageModel,
			{ input: [{ type: "text", text: "draw" }] },
			{
				apiKey: "test-key",
				fetch: custom,
				maxRetries: 0,
			},
		);
		await generateOpenRouterImages(
			imagesModel,
			{ input: [{ type: "text", text: "draw" }] },
			{
				apiKey: "test-key",
				fetch: custom,
				maxRetries: 0,
			},
		);
		expect(custom).toHaveBeenCalledTimes(2);
		expect(fallback).not.toHaveBeenCalled();
		expect(globalThis.fetch).toBe(fallback);
	});

	// #12746: the AWS SDK has no fetch hook, so a custom fetch must not be dropped silently.
	it("rejects a custom fetch for Amazon Bedrock", async () => {
		const { custom, fallback } = mockFetches();
		const result = await streamBedrock(createModel("bedrock-converse-stream"), context, {
			fetch: custom,
			maxRetries: 0,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Custom fetch is not supported by the Amazon Bedrock adapter");
		expect(custom).not.toHaveBeenCalled();
		expect(fallback).not.toHaveBeenCalled();
	});
});
