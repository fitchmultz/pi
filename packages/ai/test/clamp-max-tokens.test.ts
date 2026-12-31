import { describe, expect, it, vi } from "vitest";
import { buildBaseOptions, clampMaxTokensToContext } from "../src/api/simple-options.ts";
import { getModel } from "../src/compat.ts";
import type { AssistantMessage, Message, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const WINDOW = 1_048_576;

function openRouterModelWith(maxTokens: number, contextWindow = WINDOW): Model<"openai-completions"> {
	const { compat: _compat, ...base } = getModel("openai", "gpt-4o-mini")!;
	return {
		...base,
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		api: "openai-completions",
		contextWindow,
		maxTokens,
	};
}

function directNeonModelWith(maxTokens = 65_536, contextWindow = 400_000): Model<"google-interactions"> {
	const base = getModel("google", "gemini-4-neon")!;
	return { ...base, api: "google-interactions", contextWindow, maxTokens };
}

// The last assistant usage anchors the estimate, so the estimated input is `inputTokens` plus any trailing text.
function contextWithInput(
	model: Pick<Model<"openai-completions" | "google-interactions">, "api" | "provider" | "id">,
	inputTokens: number,
	trailingChars = 0,
) {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: inputTokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: inputTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
	const messages =
		trailingChars > 0
			? [
					{ role: "user" as const, content: "hi", timestamp: 1 },
					assistant,
					{ role: "user" as const, content: "x".repeat(trailingChars), timestamp: 3 },
				]
			: [{ role: "user" as const, content: "hi", timestamp: 1 }, assistant];
	return normalizeContext({ messages });
}

describe("clampMaxTokensToContext", () => {
	it("leaves 15% of the input unused so an OpenRouter overcount still fits (#10497)", () => {
		// The failing request from #10497: OpenRouter counted 229,747 input tokens where pi estimated 220,815.
		const model = openRouterModelWith(943_718);
		const maxTokens = clampMaxTokensToContext(model, contextWithInput(model, 220_815), 943_718);
		expect(maxTokens).toBe(WINDOW - 220_815 - 33_123);
		expect(229_747 + maxTokens).toBeLessThanOrEqual(WINDOW);
	});

	it("leaves at least 4096 tokens unused for small inputs", () => {
		const model = openRouterModelWith(WINDOW);
		expect(clampMaxTokensToContext(model, contextWithInput(model, 10_000), WINDOW)).toBe(WINDOW - 10_000 - 4096);
	});

	it("keeps the model output limit when it already fits", () => {
		const model = openRouterModelWith(64_000);
		expect(clampMaxTokensToContext(model, contextWithInput(model, 100_000), 64_000)).toBe(64_000);
	});

	it("uses the lazy replay for an unmeasured transcript and skips it for a stable receipt", () => {
		const model = directNeonModelWith(8_000, 20_000);
		const budget = vi.fn<() => readonly Message[]>(
			() => normalizeContext({ systemPrompt: "x".repeat(70_000), messages: [] }).messages,
		);
		const measured = contextWithInput(model, 10_000, 3_500);
		expect(buildBaseOptions(model, measured, undefined, undefined, budget).maxTokens).toBe(4_904);
		expect(budget).not.toHaveBeenCalled();
		const unmeasured = normalizeContext({ messages: [{ role: "user", content: "new", timestamp: 1 }] });
		expect(buildBaseOptions(model, unmeasured, undefined, undefined, budget).maxTokens).toBe(1);
		expect(budget).toHaveBeenCalledTimes(1);
		expect(buildBaseOptions(model, unmeasured, { maxTokens: 4321 }).maxTokens).toBe(4321);
	});

	it("sends up to 32768 tokens for OpenRouter when the proportional margin leaves no room", () => {
		const model = openRouterModelWith(943_718);
		expect(clampMaxTokensToContext(model, contextWithInput(model, 912_000), 943_718)).toBe(32_768);
	});

	it("uses the real room minus 4096 for OpenRouter when less than 32768 tokens fit", () => {
		const model = openRouterModelWith(943_718);
		expect(clampMaxTokensToContext(model, contextWithInput(model, 1_030_000), 943_718)).toBe(
			WINDOW - 1_030_000 - 4096,
		);
	});

	it("keeps only the fixed 4096 margin for small windows", () => {
		const openRouter = openRouterModelWith(32_768, 32_768);
		expect(clampMaxTokensToContext(openRouter, contextWithInput(openRouter, 20_000), 32_768)).toBe(
			32_768 - 20_000 - 4096,
		);
		const direct = directNeonModelWith(32_768, 32_768);
		expect(clampMaxTokensToContext(direct, contextWithInput(direct, 20_000), 32_768)).toBe(32_768 - 20_000 - 4096);
	});

	it("sends 1 token when the input already exceeds the window", () => {
		const openRouter = openRouterModelWith(943_718);
		expect(clampMaxTokensToContext(openRouter, contextWithInput(openRouter, 1_050_000), 943_718)).toBe(1);
		const direct = directNeonModelWith(65_536, 400_000);
		expect(clampMaxTokensToContext(direct, contextWithInput(direct, 410_000), 65_536)).toBe(1);
	});

	it("avoids taxing measured direct-provider prefixes or hitting a 32768 cliff (PIF-292)", () => {
		const neon = directNeonModelWith(65_536, 400_000);
		// 321,035 measured tokens + 4096 fixed margin leaves 74,869 tokens -> full 65,536 output budget.
		expect(clampMaxTokensToContext(neon, contextWithInput(neon, 321_035), 65_536)).toBe(65_536);
		// 333,372 measured tokens + 4096 fixed margin leaves 62,532 tokens (not clamped to 32,768).
		expect(clampMaxTokensToContext(neon, contextWithInput(neon, 333_372), 65_536)).toBe(62_532);
	});

	// #645: a large first request has no measured prefix.
	it.each([
		{ model: getModel("anthropic", "claude-sonnet-5-5")!, contextWindow: 200_000, tokens: 180_000, room: 15_904 },
		{ model: getModel("openai", "gpt-6.2-sol")!, contextWindow: 400_000, tokens: 355_000, room: 32_768 },
	])(
		"preserves first-turn output for $model.id with a $contextWindow-token window",
		({ model, contextWindow, tokens, room }) => {
			const context = normalizeContext({
				messages: [{ role: "user", content: "x".repeat(tokens * 3.5), timestamp: 1 }],
			});
			expect(buildBaseOptions({ ...model, contextWindow }, context).maxTokens).toBe(room);
		},
	);

	it("keeps a 15% safety margin on unmeasured trailing tokens for direct providers", () => {
		const neon = directNeonModelWith(65_536, 400_000);
		// 240,000 unmeasured trailing tokens (840,000 chars / 3.5) -> 36,000 suffix margin.
		const trailingChars = 240_000 * 3.5;
		expect(clampMaxTokensToContext(neon, contextWithInput(neon, 80_000, trailingChars), 65_536)).toBe(
			400_000 - 320_000 - 36_000,
		);
		expect(clampMaxTokensToContext(neon, contextWithInput(neon, 100_000, trailingChars), 65_536)).toBe(32_768);
	});
});
