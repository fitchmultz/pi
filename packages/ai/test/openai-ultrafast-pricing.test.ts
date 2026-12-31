import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as codexStream } from "../src/api/openai-codex-responses.ts";
import { stream as responsesStream } from "../src/api/openai-responses.ts";
import { applyServiceTierPricing } from "../src/api/openai-responses-shared.ts";
import type { Model, Usage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { mockToken } from "./openai-codex-stream-fixtures.ts";
import { FakeWebSocketHarness } from "./responses-websocket.ts";

const baseModel = {
	id: "gpt-6-astra",
	name: "GPT-6 Astra",
	baseUrl: "https://offline.test/v1",
	reasoning: false,
	input: ["text"],
	cost: {
		input: 2,
		output: 3,
		cacheRead: 1,
		cacheWrite: 4,
		tiers: [{ inputTokensAbove: 10, input: 4, output: 6, cacheRead: 2, cacheWrite: 8 }],
	},
	contextWindow: 1000,
	maxTokens: 100,
} satisfies Omit<Model<"openai-responses">, "provider" | "api">;

const beforeCutover = "2027-03-01T07:59:59Z";
const atCutover = "2027-03-01T08:00:00Z";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("OpenAI service-tier rates", () => {
	it.each([
		["gpt-6-astra", "ultrafast", 6],
		["gpt-6-sol-preview", "ultrafast", 1],
		["gpt-6.1-sol", "ultrafast", 6],
		["gpt-6.2-astra", "ultrafast", 3, beforeCutover],
		["gpt-6.2-sol", "ultrafast", 3, beforeCutover],
		["gpt-6.2-astra", "ultrafast", 6, atCutover],
		["gpt-6.2-sol", "ultrafast", 6, atCutover],
		["gpt-6.3-astra", "fast", 2],
		["gpt-6.3-astra", "ultrafast", 1],
		["gpt-5.5", "fast", 2.5],
	] as const)("prices %s at the %s rate (%sx)", (id, tier, multiplier, now?: string) => {
		if (now !== undefined) {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(now));
		}
		const usage: Usage = {
			input: 1,
			output: 1,
			cacheRead: 1,
			cacheWrite: 1,
			totalTokens: 4,
			cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 4 },
		};
		applyServiceTierPricing(usage, tier, { id });
		expect(usage.cost.total).toBe(4 * multiplier);
	});
});

// #155: only the terminal response confirms Ultrafast; other requested tiers can still supply the fallback rate.
it.each([
	["responses", "ultrafast", "ultrafast", 6],
	["responses", "ultrafast", undefined, 1],
	["responses", "ultrafast", "unknown", 1],
	["responses", "ultrafast", "fast", 2],
	["codex-sse", "ultrafast", "ultrafast", 6],
	["codex-sse", "ultrafast", undefined, 1],
	["codex-sse", "ultrafast", "default", 1],
	["codex-sse", "fast", "default", 2],
	["codex-websocket", "ultrafast", "ultrafast", 6],
	["codex-websocket", "ultrafast", undefined, 1],
	["codex-websocket", "fast", undefined, 2],
] as const)("%s prices requested %s and returned %s at %sx", async (transport, requested, returned, multiplier) => {
	const events = [
		{ type: "response.created", response: { id: "offline", service_tier: "ultrafast" } },
		{
			type: "response.completed",
			response: {
				id: "offline",
				status: "completed",
				service_tier: returned,
				usage: {
					input_tokens: 20,
					output_tokens: 7,
					total_tokens: 27,
					input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 },
				},
			},
		},
	];
	const fetch = vi.fn<typeof globalThis.fetch>(
		async () =>
			new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			}),
	);
	if (transport === "codex-websocket") {
		const socket = new FakeWebSocketHarness();
		socket.onSend((connection) => {
			for (const event of events) {
				connection.emitMessage(event);
			}
		});
		socket.install();
	}
	const context = normalizeContext({ messages: [] });
	const stream =
		transport === "responses"
			? responsesStream({ ...baseModel, api: "openai-responses", provider: "openai" }, context, {
					apiKey: "sk-test",
					fetch,
					serviceTier: requested,
				})
			: codexStream({ ...baseModel, api: "openai-codex-responses", provider: "openai-codex" }, context, {
					apiKey: mockToken(),
					fetch,
					serviceTier: requested,
					transport: transport === "codex-sse" ? "sse" : "websocket",
					env: {},
				});
	const result = await stream.result();
	expect(result.stopReason).toBe("stop");
	expect(fetch).toHaveBeenCalledTimes(transport === "codex-websocket" ? 0 : 1);
	expect(result.usage.cost.input).toBeCloseTo(0.00006 * multiplier, 10);
	expect(result.usage.cost.output).toBeCloseTo(0.000042 * multiplier, 10);
	expect(result.usage.cost.cacheRead).toBeCloseTo(0.000004 * multiplier, 10);
	expect(result.usage.cost.cacheWrite).toBeCloseTo(0.000024 * multiplier, 10);
	expect(result.usage.cost.total).toBeCloseTo(0.00013 * multiplier, 10);
});
