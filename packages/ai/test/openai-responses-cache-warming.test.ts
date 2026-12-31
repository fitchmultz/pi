import { describe, expect, it } from "vitest";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import { streamSimple as openai } from "../src/api/openai-responses.ts";
import { getCacheWarmingRequestOptions, isCacheWarmingReplayable } from "../src/cache-warming.ts";
import type { SimpleStreamOptions } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { parseJsonObject } from "./json-body-helpers.ts";
import { codexApiKey as apiKey, codexModel, model, reply, user } from "./openai-responses-fixtures.ts";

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
			expect((await openai(model, normalizeContext({ messages: [user] }), req).result()).stopReason).toBe("stop");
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
		expect((await codex(uncapped, normalizeContext({ messages: [user] }), warm).result()).stopReason).toBe("stop");
		expect(requests[0]).not.toHaveProperty("max_output_tokens");
		expect(isCacheWarmingReplayable(uncapped, options)).toBe(false);
	});
});
