import { describe, expect, it, vi } from "vitest";
import { type AnthropicOptions, stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import type { Model, ProviderHeaders } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// Runs the real Anthropic SDK against a fake fetch to verify header merging,
// auth header omission/override, and case-insensitive anthropic-version overrides.

function sseResponse(): Response {
	const body = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: { id: "msg_test", usage: { input_tokens: 1, output_tokens: 0 } },
		})}\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 1 },
		})}\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n`,
	].join("\n");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const context = normalizeContext({
	systemPrompt: "System prompt.",
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
});

const anthropicModel: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Claude Test",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100000,
	maxTokens: 4096,
};

async function requestHeaders(options: AnthropicOptions, model = anthropicModel): Promise<Headers> {
	const fetch = vi.fn<typeof globalThis.fetch>(async () => sseResponse());
	const message = await streamAnthropic(model, context, { ...options, fetch }).result();
	expect(message.stopReason, message.errorMessage).toBe("stop");
	expect(fetch).toHaveBeenCalledOnce();
	const [input, init] = fetch.mock.calls[0];
	return new Request(input, init).headers;
}

describe("Anthropic Messages headers with the real SDK", () => {
	it.each<{ name: string; options: AnthropicOptions; expected: Record<string, string | null> }>([
		{
			name: "a custom gateway header and a null x-api-key",
			options: { apiKey: "resolved-key", headers: { "x-api-key": null, "x-custom": "gateway-token" } },
			expected: { authorization: null, "x-custom": "gateway-token" },
		},
		{
			name: "explicit Authorization and a null X-Api-Key",
			options: { apiKey: "resolved-key", headers: { "X-Api-Key": null, Authorization: "Bearer custom-token" } },
			expected: { authorization: "Bearer custom-token" },
		},
		{
			name: "cf-aig-authorization without Authorization: null",
			options: { headers: { "cf-aig-authorization": "Bearer cf-token" } },
			expected: { authorization: null, "cf-aig-authorization": "Bearer cf-token" },
		},
	])("accepts $name without sending an API key", async ({ options, expected }) => {
		const headers = await requestHeaders(options);
		expect(headers.get("x-api-key")).toBeNull();
		for (const [name, value] of Object.entries(expected)) {
			expect(headers.get(name)).toBe(value);
		}
	});

	it("uses the resolved apiKey when x-api-key is explicitly undefined in headers", async () => {
		const headers: ProviderHeaders = {};
		Object.defineProperty(headers, "x-api-key", {
			value: undefined,
			enumerable: true,
			configurable: true,
			writable: true,
		});

		const sent = await requestHeaders({ apiKey: "resolved-key", headers });
		expect(sent.get("x-api-key")).toBe("resolved-key");
	});

	it.each(["2025-01-01", null])(
		"lets anthropic-version: %s replace or remove a differently cased model header",
		async (version) => {
			const headers = await requestHeaders(
				{ apiKey: "resolved-key", headers: { "anthropic-version": version } },
				{ ...anthropicModel, headers: { "Anthropic-Version": "2024-01-01" } },
			);
			expect(headers.get("anthropic-version")).toBe(version);
		},
	);

	const fastBeta = "fast-mode-2026-02-01";
	it.each<{ name: string; options: AnthropicOptions; keepBeta: string | null }>([
		{
			name: "appends to OAuth betas",
			options: { apiKey: "sk-ant-oat-test-token" },
			keepBeta: "oauth-2025-04-20",
		},
		{
			name: "deduplicates a caller-provided fast beta",
			options: { apiKey: "resolved-key", headers: { "anthropic-beta": `custom-beta-1,${fastBeta}` } },
			keepBeta: "custom-beta-1",
		},
		{
			name: "respects a null beta header",
			options: { apiKey: "resolved-key", headers: { "Anthropic-Beta": null } },
			keepBeta: null,
		},
	])("speed: fast in onPayload $name", async ({ options, keepBeta }) => {
		const headers = await requestHeaders({
			...options,
			onPayload: (payload) => {
				if (typeof payload !== "object" || payload === null) {
					throw new Error("Expected object payload");
				}
				return { ...payload, speed: "fast" };
			},
		});
		const betas = headers.get("anthropic-beta")?.split(",") ?? null;
		expect(betas === null).toBe(keepBeta === null);
		expect(betas?.find((beta) => beta === keepBeta) ?? null).toBe(keepBeta);
		expect(betas?.filter((beta) => beta === fastBeta).length ?? 0).toBe(keepBeta === null ? 0 : 1);
	});
});
