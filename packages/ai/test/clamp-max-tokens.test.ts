import { describe, expect, it, vi } from "vitest";
import { buildBaseOptions, clampMaxTokensToContext } from "../src/api/simple-options.ts";
import { getModel } from "../src/compat.ts";
import type { AssistantMessage, Message, Model } from "../src/types.ts";
import { estimateContextTokens } from "../src/utils/estimate.ts";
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

	it.each<[string, Model<"openai-completions" | "google-interactions">, number, number, number, number]>([
		[
			"small OpenRouter input leaves 4096 margin",
			openRouterModelWith(WINDOW),
			10_000,
			0,
			WINDOW,
			WINDOW - 10_000 - 4096,
		],
		["OpenRouter output limit kept when it fits", openRouterModelWith(64_000), 100_000, 0, 64_000, 64_000],
		[
			"OpenRouter floors at 32768 when proportional margin leaves no room",
			openRouterModelWith(943_718),
			912_000,
			0,
			943_718,
			32_768,
		],
		[
			"OpenRouter uses real room minus 4096 below 32768",
			openRouterModelWith(943_718),
			1_030_000,
			0,
			943_718,
			WINDOW - 1_030_000 - 4096,
		],
		[
			"small OpenRouter window keeps fixed 4096 margin",
			openRouterModelWith(32_768, 32_768),
			20_000,
			0,
			32_768,
			32_768 - 20_000 - 4096,
		],
		[
			"small direct window keeps fixed 4096 margin",
			directNeonModelWith(32_768, 32_768),
			20_000,
			0,
			32_768,
			32_768 - 20_000 - 4096,
		],
		["OpenRouter overflow clamps to 1", openRouterModelWith(943_718), 1_050_000, 0, 943_718, 1],
		["direct provider overflow clamps to 1", directNeonModelWith(65_536, 400_000), 410_000, 0, 65_536, 1],
		// PIF-292: measured direct prefixes reserve only the 4096 fixed margin without a 32768 cliff.
		[
			"measured direct prefix keeps full budget (PIF-292)",
			directNeonModelWith(65_536, 400_000),
			321_035,
			0,
			65_536,
			65_536,
		],
		[
			"measured direct prefix avoids 32768 cliff (PIF-292)",
			directNeonModelWith(65_536, 400_000),
			333_372,
			0,
			65_536,
			62_532,
		],
		// 240,000 unmeasured trailing tokens (840,000 chars / 3.5) -> 36,000 suffix margin.
		[
			"direct unmeasured trailing tokens keep 15% suffix margin",
			directNeonModelWith(65_536, 400_000),
			80_000,
			240_000 * 3.5,
			65_536,
			400_000 - 320_000 - 36_000,
		],
		[
			"direct unmeasured trailing tokens floor at 32768",
			directNeonModelWith(65_536, 400_000),
			100_000,
			240_000 * 3.5,
			65_536,
			32_768,
		],
	])("clamps %s", (_label, model, input, trailingChars, requested, expected) => {
		expect(clampMaxTokensToContext(model, contextWithInput(model, input, trailingChars), requested)).toBe(expected);
	});

	// PSA-330: only the prompt half of an empty length response can appear in the next request.
	it.each([
		{ stopReason: "length", input: 15_000, cacheRead: 8_000, cacheWrite: 2_000, stale: false, latest: true },
		{ stopReason: "length", input: 0, cacheRead: 0, cacheWrite: 0, stale: false, latest: false },
		{ stopReason: "length", input: 30_000, cacheRead: 0, cacheWrite: 0, stale: true, latest: false },
		{ stopReason: "aborted", input: 30_000, cacheRead: 0, cacheWrite: 0, stale: false, latest: false },
		{ stopReason: "error", input: 30_000, cacheRead: 0, cacheWrite: 0, stale: false, latest: false },
	] as const)(
		"budgets a $stopReason receipt with $input input and stale=$stale",
		({ stopReason, input, cacheRead, cacheWrite, stale, latest }) => {
			const model = directNeonModelWith(50_000, 50_000);
			const base = contextWithInput(model, 25_000);
			const output = 20_000;
			const totalTokens = input + cacheRead + cacheWrite + output;
			const attempt: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: [{ type: "thinking", thinking: "x".repeat(output * 3.5) }],
				usage: {
					input,
					cacheRead,
					cacheWrite,
					output,
					totalTokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason,
				timestamp: 3,
				...(stale ? { contextUsage: "stale-prefix" } : {}),
			};
			const context = normalizeContext({ messages: [...base.messages, attempt] });
			expect(clampMaxTokensToContext(model, context, model.maxTokens)).toBe(20_904);
			expect(estimateContextTokens(context, model)).toMatchObject({
				usageTokens: 25_000,
				lastUsageIndex: context.messages.length - (latest ? 1 : 2),
			});
			expect(attempt.usage).toMatchObject({ output, totalTokens });
		},
	);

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
});
