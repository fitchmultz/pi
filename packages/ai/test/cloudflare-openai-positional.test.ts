import { assert, describe, expect, it } from "vitest";
import {
	CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL,
	CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES,
	CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
	normalizeCloudflareModel,
} from "../src/api/cloudflare.ts";
import { getBuiltinModels } from "../src/providers/all.ts";
import type { Model } from "../src/types.ts";

function positional({ compat }: Model<"openai-responses">) {
	return {
		systemMessages: compat?.supportsMidConvoSystemMessages === true,
		additionalTools: compat?.supportsAdditionalTools === true,
		toolSearch: compat?.supportsToolSearch === true,
		explicitPromptCacheMode: compat?.supportsExplicitPromptCacheMode === true,
		effort: compat?.supportsMidConvoEffort === true,
		temperature: compat?.supportsTemperature ?? true,
	};
}

const routed = getBuiltinModels("cloudflare-ai-gateway").filter(
	(model): model is Model<"openai-responses"> =>
		model.api === "openai-responses" && model.baseUrl === CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
);
const directOpenAi = getBuiltinModels("openai");

describe("Cloudflare OpenAI positional defaults", () => {
	// The published catalog lists only OpenCode and Copilot as Responses proxies, so Cloudflare's
	// /openai passthrough re-sent the whole prompt after every system update or tool load.
	it("matches direct OpenAI for every Cloudflare /openai Responses model", () => {
		const direct = new Map(directOpenAi.map((model) => [model.id, positional(model)]));
		const actual = routed.map((model) => ({
			id: model.id,
			...positional(normalizeCloudflareModel({ ...model, compat: undefined })),
		}));
		expect(actual).toEqual(routed.map((model) => ({ id: model.id, ...(direct.get(model.id) ?? positional(model)) })));
		expect(actual.some((model) => model.additionalTools)).toBe(true);
		expect(actual.some((model) => model.effort)).toBe(true);
		const imageModels = routed.filter((model) => model.input.includes("image"));
		expect(imageModels.length).toBeGreaterThan(0);
		for (const model of imageModels) {
			expect(model.inputLimits).toMatchObject({
				maxRequestBytes: CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES,
				images: { maxPerRequest: 1500 },
			});
		}
		const gpt62Sol = routed.find((model) => model.id === "gpt-6.2-sol");
		expect(gpt62Sol?.promptCache).toEqual({ short: 1800, long: 43200 });
		for (const codexModel of getBuiltinModels("openai-codex")) {
			expect(codexModel.inputLimits).toMatchObject({
				maxRequestBytes: 512 * 1024 * 1024,
				images: { maxPerRequest: 1500 },
			});
		}
	});

	it("keeps explicit values and leaves custom endpoints alone", () => {
		const astra = routed.find((model) => model.id === "gpt-6-astra");
		assert.isDefined(astra);
		const expected = {
			supportsMidConvoSystemMessages: true,
			supportsAdditionalTools: true,
			supportsToolSearch: true,
			supportsExplicitPromptCacheMode: true,
			supportsMidConvoEffort: true,
			supportsTemperature: "effort-none",
		};
		const optOut = normalizeCloudflareModel({ ...astra, compat: { supportsMidConvoSystemMessages: false } });
		expect(optOut.compat).toEqual({ ...expected, supportsMidConvoSystemMessages: false });
		const concrete = normalizeCloudflareModel({
			...astra,
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acc123/workos/openai",
			compat: undefined,
		});
		expect(concrete.compat).toEqual(expected);
		const custom = { ...astra, baseUrl: "https://proxy.invalid/openai", compat: { supportsStrictMode: true } };
		expect(normalizeCloudflareModel(custom)).toBe(custom);
	});

	it.each([
		[512 * 1024 * 1024, CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES],
		[16 * 1024 * 1024, 16 * 1024 * 1024],
	])("normalizes the request byte limit from %s to %s without changing the image count", (before, after) => {
		const astra = routed.find((model) => model.id === "gpt-6-astra");
		assert.isDefined(astra);
		const gateway = normalizeCloudflareModel({
			...astra,
			inputLimits: { maxRequestBytes: before, images: { maxPerRequest: 1500 } },
		});
		expect(gateway.inputLimits).toEqual({
			maxRequestBytes: after,
			images: { maxPerRequest: 1500 },
		});
	});

	it.each([
		["gpt-5", false],
		["gpt-5-mini", false],
		["o3", false],
		["gpt-5.2", "effort-none"],
		["gpt-4o", undefined],
	] as const)("matches direct OpenAI temperature support for %s without positional features", (id, expected) => {
		const direct = directOpenAi.find((model) => model.id === id);
		assert.isDefined(direct, `Missing OpenAI Responses model: ${id}`);
		const gateway = normalizeCloudflareModel<Model<"openai-responses">>({
			...direct,
			provider: "cloudflare-ai-gateway",
			baseUrl: CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
			compat: undefined,
		});
		expect(direct.compat?.supportsTemperature).toBe(expected);
		expect(gateway.compat?.supportsTemperature).toBe(expected);
		expect(gateway.compat?.supportsMidConvoSystemMessages).toBeUndefined();
	});

	it("preserves a temperature override despite the reasoning-model default", () => {
		const model = directOpenAi.find(({ id }) => id === "gpt-5");
		assert.isDefined(model);
		const gateway = normalizeCloudflareModel({
			...model,
			provider: "cloudflare-ai-gateway",
			baseUrl: CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
			compat: { supportsTemperature: true },
		});
		expect(gateway.compat.supportsTemperature).toBe(true);
	});

	it("leaves the temperature default alone for non-reasoning GPT-5 chat models", () => {
		const base = routed.find((model) => model.id === "gpt-6-astra");
		assert.isDefined(base);
		const gateway = normalizeCloudflareModel({
			...base,
			id: "gpt-5-chat",
			reasoning: false,
			compat: undefined,
		});
		expect(gateway.compat).toBeUndefined();
	});
});

describe("Cloudflare Anthropic passthrough positional defaults", () => {
	function claudePositional(compat: Model<"anthropic-messages">["compat"]) {
		return {
			systemMessages: compat?.supportsMidConvoSystemMessages === true,
			toolChanges: compat?.supportsMidConvoToolChanges === true,
			effort: compat?.supportsMidConvoEffort === true,
		};
	}

	const routedAnthropic = getBuiltinModels("cloudflare-ai-gateway").filter(
		(model): model is Model<"anthropic-messages"> =>
			model.api === "anthropic-messages" && model.baseUrl === CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL,
	);

	it.each(["claude-opus-5-6", "claude-sonnet-5-6"])("restores Claude defaults on a %s gateway overlay", (id) => {
		const base = routedAnthropic.find((model) => model.id === "claude-sonnet-5-5");
		assert.isDefined(base);
		const gateway = normalizeCloudflareModel({
			...base,
			id,
			compat: { sendSessionAffinityHeaders: true },
			thinkingLevelMap: undefined,
			promptCache: undefined,
		});
		expect(gateway).toMatchObject({
			compat: {
				sendSessionAffinityHeaders: true,
				supportsStrictTools: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsMidConvoEffort: true,
				forceAdaptiveThinking: true,
				supportsTemperature: false,
			},
			thinkingLevelMap: { off: null },
			promptCache: { short: 300, long: 3600 },
		});
	});

	it("matches direct Anthropic for every Cloudflare /anthropic passthrough model", () => {
		const direct = new Map(getBuiltinModels("anthropic").map((model) => [model.id, claudePositional(model.compat)]));
		const actual = routedAnthropic.map((model) => ({
			id: model.id,
			...claudePositional(normalizeCloudflareModel(model).compat),
		}));
		expect(actual).toEqual(
			routedAnthropic.map((model) => ({ id: model.id, ...(direct.get(model.id) ?? claudePositional(undefined)) })),
		);
		for (const model of routedAnthropic.filter((entry) => entry.input.includes("image"))) {
			expect(model.inputLimits?.maxRequestBytes).toBe(CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES);
			expect(model.inputLimits?.images?.maxPerRequest).toBe(model.contextWindow === 200000 ? 100 : 600);
		}
		for (const model of routedAnthropic) {
			expect(model.compat?.supportsStrictTools).toBe(true);
		}
		const fable52 = routedAnthropic.find((entry) => entry.id === "claude-fable-5-2");
		const opus5 = routedAnthropic.find((entry) => entry.id === "claude-opus-5");
		assert.isDefined(opus5);
		expect(fable52?.compat?.allowedFallbackModels).toEqual([
			{
				provider: "cloudflare-ai-gateway",
				model: "claude-opus-5",
				cost: opus5.cost,
			},
		]);
		expect(actual.find((entry) => entry.id === "claude-sonnet-5-5")).toEqual({
			id: "claude-sonnet-5-5",
			systemMessages: true,
			toolChanges: true,
			effort: true,
		});
		expect(actual.find((entry) => entry.id === "claude-haiku-5-5")).toEqual({
			id: "claude-haiku-5-5",
			systemMessages: true,
			toolChanges: true,
			effort: true,
		});
	});
});
