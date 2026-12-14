import { describe, expect, it } from "vitest";
import { getModel, streamSimple } from "../src/compat.ts";
import type { Context, Model, SimpleStreamOptions } from "../src/types.ts";

interface AnthropicThinkingPayload {
	betas?: string[];
	messages: { output_config?: { effort?: string } }[];
	thinking?: { type: string; budget_tokens?: number; display?: string };
	output_config?: { effort?: string };
}

class PayloadCaptured extends Error {
	constructor() {
		super("payload captured");
		this.name = "PayloadCaptured";
	}
}

function makeContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

function makeCustomModel(compat?: Model<"anthropic-messages">["compat"]): Model<"anthropic-messages"> {
	return {
		// Id intentionally does not match any built-in adaptive substring. This
		// mirrors corporate proxy schemes such as `anthropic--claude-opus-latest`.
		id: "vendor--claude-opus-latest",
		name: "Vendor Proxy Opus Latest",
		api: "anthropic-messages",
		provider: "vendor-proxy",
		baseUrl: "http://127.0.0.1:9",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 32000,
		compat,
	};
}

async function capturePayload(
	model: Model<"anthropic-messages">,
	options?: SimpleStreamOptions,
): Promise<AnthropicThinkingPayload> {
	let capturedPayload: AnthropicThinkingPayload | undefined;

	const payloadCaptureModel: Model<"anthropic-messages"> = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	};

	const s = streamSimple(payloadCaptureModel, makeContext(), {
		...options,
		apiKey: "fake-key",
		onPayload: (payload) => {
			capturedPayload = payload as AnthropicThinkingPayload;
			throw new PayloadCaptured();
		},
	});

	await s.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

describe("Anthropic forceAdaptiveThinking compat override", () => {
	it("sends legacy thinking payload for custom model ids by default", async () => {
		const payload = await capturePayload(makeCustomModel(), { reasoning: "medium" });

		expect(payload.thinking?.type).toBe("enabled");
		expect(payload.output_config).toBeUndefined();
	});

	it("sends adaptive thinking payload when compat.forceAdaptiveThinking is true", async () => {
		const payload = await capturePayload(makeCustomModel({ forceAdaptiveThinking: true }), { reasoning: "medium" });

		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "medium" });
	});

	it("uses adaptive thinking with native xhigh effort for Claude Fable 5", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-fable-5"), { reasoning: "xhigh" });

		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "xhigh" });
	});

	// PIF-362: modelOverrides merges compat, so Opus 5 keeps supportsMidConvoEffort.
	it.each(["claude-opus-4-8", "claude-opus-5"] as const)(
		"uses a thinking budget and no effort markers or binding betas when %s opts out",
		async (id) => {
			const model = getModel("anthropic", id);
			const proxy = { ...model, compat: { ...model.compat, forceAdaptiveThinking: false } };
			const payload = await capturePayload(proxy, { reasoning: "low" });

			expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 2048, display: "summarized" });
			expect(payload.output_config).toBeUndefined();
			expect(payload.messages).toHaveLength(1);
			expect(payload.betas).toEqual(["interleaved-thinking-2025-05-14"]);

			const off = await capturePayload(proxy);
			expect(off.thinking).toEqual({ type: "disabled" });
			expect(off.betas ?? []).toEqual([]);
		},
	);

	it("preserves the requested per-message effort unless adaptive thinking is explicitly disabled", async () => {
		for (const model of [getModel("anthropic", "claude-opus-5"), makeCustomModel({ supportsMidConvoEffort: true })]) {
			const payload = await capturePayload(model, { reasoning: "low" });
			expect(payload.thinking?.type).toBe("adaptive");
			expect(payload.messages.at(-1)?.output_config).toEqual({ effort: "low" });
			expect(payload.betas).toEqual([
				"mid-conversation-output-config-2026-07-01",
				"thinking-binding-controls-2026-08-01",
			]);
		}
	});

	it("preserves thinking.type=disabled when reasoning is off regardless of override", async () => {
		const payload = await capturePayload(makeCustomModel({ forceAdaptiveThinking: true }));

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});
});
