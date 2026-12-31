import { describe, expect, it, vi } from "vitest";
import { type OpenAIResponsesOptions, stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { getCacheWarmingRequestOptions } from "../src/cache-warming.ts";
import { createModels } from "../src/models.ts";
import { cloudflareAIGatewayProvider } from "../src/providers/cloudflare-ai-gateway.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { markTransportFetch } from "../src/utils/transport-fetch.ts";
import {
	createOpenAIModel,
	createSseReplyResponse,
	gatewayHeaders,
	gatewayModel,
	installResponsesWebSocketHarness,
} from "./openai-responses-websocket-fixtures.ts";
import { emitSimpleReply } from "./responses-websocket.ts";

describe("Responses WebSocket transport routing", () => {
	it("authenticates the catalog's Cloudflare route and sends only an exact branch extension", async () => {
		const harness = installResponsesWebSocketHarness();
		const models = createModels();
		models.setProvider(cloudflareAIGatewayProvider());
		const model = models.getModel("cloudflare-ai-gateway", "gpt-6.3-astra");
		if (!model) {
			throw new Error("Missing Cloudflare Astra model");
		}
		const options = {
			sessionId: "gateway-session",
			env: { CLOUDFLARE_API_KEY: "gateway-token", CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_GATEWAY_ID: "gw" },
			samplingParams: { background: false },
		};
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("http", "unexpected"));
		for (const id of ["first", "warm", "second", "branch"]) {
			harness.onSend((socket) => emitSimpleReply(socket, id, `msg_${id}`, "ok"));
		}
		const prompt = { role: "user" as const, content: "one", timestamp: 1 };
		const next = { ...prompt, content: "two", timestamp: 2 };
		const first = await models.completeSimple(model, { messages: [prompt] }, options);
		expect(first.responseId, first.errorMessage).toBe("first");
		const warm = await models.completeSimple(
			model,
			{ messages: [prompt] },
			getCacheWarmingRequestOptions(options, new AbortController().signal),
		);
		expect(warm.responseId).toBe("warm");
		const second = await models.completeSimple(model, { messages: [prompt, first, next] }, options);
		await models.completeSimple(
			model,
			{ messages: [prompt, first, { ...next, content: "edit" }, second, prompt] },
			options,
		);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(harness.sent.map(({ socketId }) => socketId)).toEqual([1, 2, 1, 1]);
		expect(harness.sockets[1].closed).toBe(true);
		expect(harness.sockets[1].headers).toEqual(harness.sockets[0].headers);
		expect(harness.sockets[0].url).toBe("wss://gateway.ai.cloudflare.com/v1/acc/gw/openai/responses");
		expect(harness.sockets[0].headers).toMatchObject({
			"cf-aig-authorization": "Bearer gateway-token",
			"session-id": "gateway-session",
		});
		expect(harness.sockets[0].headers.authorization).toBeUndefined();
		expect(harness.sent[0].payload).toMatchObject({ type: "response.create", model: model.id, store: false });
		expect(harness.sent[0].payload.stream).toBeUndefined();
		expect(harness.sent[0].payload.background).toBeUndefined();
		expect(harness.sent[1].payload).toEqual({ ...harness.sent[0].payload, max_output_tokens: 16 });
		expect(harness.sent[2].payload.previous_response_id).toBe("first");
		expect(harness.sent[2].payload.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "two" }] }]);
		expect(harness.sent[3].payload.previous_response_id).toBeUndefined();
		expect(harness.sent[3].payload.input).toHaveLength(5);
	});

	it("routes upgrades by the final payload hook headers", async () => {
		const harness = installResponsesWebSocketHarness();
		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
		for (const signature of ["first", "second"]) {
			harness.onSend((socket) => emitSimpleReply(socket, signature, "msg", "ok"));
			let signed: string | undefined;
			const response = await streamOpenAIResponses(gatewayModel, context, {
				sessionId: "dynamic",
				headers: { ...gatewayHeaders, "X-Remove": "static" },
				onPayload: () => {
					signed = signature;
				},
				getPayloadHeaders: () => (signed !== undefined ? { "x-signature": signed, "x-remove": null } : undefined),
			}).result();
			expect(response.responseId, response.errorMessage).toBe(signature);
		}
		expect(harness.sockets.map(({ headers }) => headers["x-signature"])).toEqual(["first", "second"]);
		for (const { headers } of harness.sockets) {
			expect(headers["x-remove"]).toBeUndefined();
		}
	});

	it("respects the SDK's final BYOK alias and isolates sockets by signed headers", async () => {
		const harness = installResponsesWebSocketHarness();
		vi.stubEnv("OPENAI_CUSTOM_HEADERS", "Cf-Aig-Byok-Alias: named");
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => createSseReplyResponse("http", "ok"));
		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
		const options = { sessionId: "gateway-auth", headers: gatewayHeaders };
		harness.onSend((socket) => emitSimpleReply(socket, "default", "msg_1", "ok"));
		harness.onSend((socket) => emitSimpleReply(socket, "override", "msg_2", "ok"));
		const named = await streamOpenAIResponses(gatewayModel, context, options).result();
		expect(named.responseId).toBe("http");
		expect(named.diagnostics).toBeUndefined();
		expect(new Headers(fetchSpy.mock.calls[0][1]?.headers).get("cf-aig-byok-alias")).toBe("named");
		const model = { ...gatewayModel, headers: { "CF-AIG-BYOK-ALIAS": "other" } };
		for (const [alias, signature] of [
			["default", "one"],
			[null, "two"],
		] as const) {
			await streamOpenAIResponses(model, context, {
				...options,
				headers: {
					...gatewayHeaders,
					Authorization: "Bearer provider-key",
					"cf-aig-byok-alias": alias,
					"x-signature": signature,
				},
			}).result();
		}
		expect(harness.sockets.map(({ headers }) => headers["x-signature"])).toEqual(["one", "two"]);
		for (const { headers } of harness.sockets) {
			expect(headers["cf-aig-byok-alias"]).toBeUndefined();
			expect(headers.authorization).toBe("Bearer provider-key");
		}
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it.each<[string, Model<"openai-responses">, OpenAIResponsesOptions]>([
		["Cloudflare /compat", { ...gatewayModel, baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/gw/compat" }, {}],
		[
			"Cloudflare Workers AI",
			{ ...gatewayModel, baseUrl: "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1" },
			{},
		],
		["an unrelated proxy", createOpenAIModel({ provider: "opencode", baseUrl: "https://example.test/v1" }), {}],
		["explicit SSE", createOpenAIModel(), { transport: "sse" }],
		[
			"a named key with explicit WebSocket",
			gatewayModel,
			{ transport: "websocket", headers: { "Cf-Aig-Byok-Alias": "other" } },
		],
		["background execution", gatewayModel, { samplingParams: { background: true } }],
		["a provider summary with explicit SSE", gatewayModel, { providerSummary: {}, transport: "sse" }],
		[
			"a provider summary with a named key",
			gatewayModel,
			{ providerSummary: {}, headers: { "cf-aig-byok-alias": "other" } },
		],
	])("uses HTTP for %s", async (_, model, options) => {
		const harness = installResponsesWebSocketHarness();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("http", "ok"));
		harness.onSend((socket) => emitSimpleReply(socket, "unexpected", "msg", "ok"));
		const result = await streamOpenAIResponses(model, normalizeContext({ messages: [] }), {
			apiKey: "sk-test",
			...options,
		}).result();
		expect(result.responseId, result.errorMessage).toBe("http");
		expect(harness.sockets).toHaveLength(0);
	});

	it.each([createOpenAIModel(), gatewayModel])("honors an injected fetch on $provider", async (model) => {
		const harness = installResponsesWebSocketHarness();
		const customFetch = vi.fn<typeof globalThis.fetch>(async () => createSseReplyResponse("resp_custom", "custom"));
		const customResult = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 3 }] }),
			{ apiKey: "sk-test", transport: "auto", fetch: customFetch },
		).result();
		expect(customResult.stopReason).toBe("stop");
		expect(harness.sockets).toHaveLength(0);
		expect(customFetch).toHaveBeenCalledTimes(1);
	});

	it("attempts WebSocket with a Pi-tagged transport fetch and reuses that fetch on SSE fallback", async () => {
		const harness = installResponsesWebSocketHarness();
		const model = createOpenAIModel();
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			createSseReplyResponse("resp_sse_tagged", "from-tagged-sse"),
		);
		const taggedFetch = markTransportFetch(fetch);

		// 1. With a working WebSocket, Pi's tagged transport fetch still allows WebSocket transport.
		harness.onSend((socket) => emitSimpleReply(socket, "resp_ws_tagged", "msg_ws", "from-ws"));
		const wsResult = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "ws", timestamp: 1 }] }),
			{ apiKey: "sk-test-key", sessionId: "ws-tagged-ok", transport: "auto", fetch: taggedFetch },
		).result();
		expect(wsResult.stopReason).toBe("stop");
		expect(wsResult.responseId).toBe("resp_ws_tagged");
		expect(harness.sockets).toHaveLength(1);
		expect(fetch).not.toHaveBeenCalled();

		// 2. When WebSocket fails before streaming, SSE fallback uses the same Pi-tagged session fetch.
		harness.onConnect((socket) => socket.emitError("ECONNREFUSED"));
		const fallbackResult = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "fallback", timestamp: 2 }] }),
			{
				apiKey: "sk-test-key",
				sessionId: "ws-tagged-fallback",
				transport: "auto",
				fetch: taggedFetch,
				maxRetries: 0,
			},
		).result();
		expect(fallbackResult.stopReason).toBe("stop");
		expect(fallbackResult.responseId).toBe("resp_sse_tagged");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
