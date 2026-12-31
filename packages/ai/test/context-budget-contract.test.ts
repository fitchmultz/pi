import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { getApiProviders, streamSimple } from "../src/compat.ts";
import { getContextToolSupport } from "../src/models.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { KnownApi, Message, Model, SystemMessage } from "../src/types.ts";
import type { TranscriptToolSupport } from "../src/utils/transcript.ts";

type Fixture = [model: Model<KnownApi>, support: TranscriptToolSupport | undefined, outputField: string];

const fixtures = {
	"anthropic-messages": [getBuiltinModel("anthropic", "claude-haiku-4-5"), "none", "max_tokens"],
	"azure-openai-responses": [getBuiltinModel("azure", "gpt-6.2-sol"), "none", "max_output_tokens"],
	"bedrock-converse-stream": [
		getBuiltinModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0"),
		"none",
		"inferenceConfig.maxTokens",
	],
	"google-generative-ai": [getBuiltinModel("google", "gemini-3.1-pro-preview"), "none", "config.maxOutputTokens"],
	"google-interactions": [
		getBuiltinModel("google", "gemini-4-neon"),
		"changes",
		"generation_config.max_output_tokens",
	],
	"google-vertex": [getBuiltinModel("google-vertex", "gemini-3.1-pro-preview"), "none", "config.maxOutputTokens"],
	"mistral-conversations": [getBuiltinModel("mistral", "mistral-medium-latest"), "none", "maxTokens"],
	"openai-codex-responses": [getBuiltinModel("openai-codex", "gpt-6.2-sol"), "changes", "max_output_tokens"],
	"openai-completions": [getBuiltinModel("deepseek", "deepseek-v4-pro"), "none", "max_tokens"],
	"openai-responses": [getBuiltinModel("openai", "gpt-6.2-sol"), "changes", "max_output_tokens"],
	"pi-messages": [getBuiltinModel("radius", "balanced"), undefined, "options.maxTokens"],
} satisfies Record<KnownApi, Fixture>;

const limits = { contextWindow: 20_000, maxTokens: 8_192 };
const initial = { role: "system", content: "Instructions.", timestamp: 0 } satisfies Message;
const user = { role: "user", content: "Look it up.", timestamp: 3 } satisfies Message;
const tool = { name: "lookup", description: "Current tool.", parameters: { type: "object" } };
// A declaration that would exhaust the whole context if it were replayed.
const historical = { ...tool, description: "Obsolete argument. ".repeat(4_000) };
const previous = { role: "system", content: "", toolsAdded: [historical], timestamp: 1 } satisfies SystemMessage;
const current = { role: "system", content: "", toolsAdded: [tool], timestamp: 2 } satisfies SystemMessage;
const control = [initial, current, user];
const replaced = [initial, previous, current, user];

beforeEach(() => {
	const unexpectedNetwork = () => {
		throw new Error("Unexpected network dispatch in context budget test");
	};
	vi.stubGlobal("fetch", unexpectedNetwork);
	// Converse uses the AWS SDK request handler rather than fetch.
	const send = vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(unexpectedNetwork);
	onTestFinished(() => {
		send.mockRestore();
		vi.unstubAllGlobals();
	});
});

async function capture(model: Model<KnownApi>, messages: Message[]): Promise<unknown> {
	const apiKey =
		model.api === "openai-codex-responses"
			? `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } }))}.test`
			: "offline-test-key";
	let payload: unknown;
	const result = await streamSimple(
		{ ...model, ...limits, baseUrl: "https://context-budget.invalid/v1" },
		{ messages },
		{
			apiKey,
			cacheRetention: "none",
			...(model.api === "pi-messages" ? { maxTokens: limits.maxTokens } : {}),
			onPayload: (value) => {
				payload = value;
				throw new Error("Payload captured before dispatch");
			},
		},
	).result();
	expect(payload, result.errorMessage).toBeDefined();
	return payload;
}

it("covers every registered chat API", () => {
	expect(
		getApiProviders()
			.map(({ api }) => api)
			.sort(),
	).toEqual(Object.keys(fixtures).sort());
});

it("pi-messages leaves replay and sizing to the gateway", async () => {
	const [model, support, outputField] = fixtures["pi-messages"];
	expect(model.api).toBe("pi-messages");
	expect(getContextToolSupport(model)).toBe(support);
	const payload = await capture(model, replaced);
	expect(payload).toHaveProperty("context.messages", replaced);
	expect(payload).toHaveProperty(outputField, limits.maxTokens);
});

it.each(Object.entries(fixtures).filter(([api]) => api !== "pi-messages"))(
	"%s budgets only the declarations it sends",
	async (api, [model, support, outputField]) => {
		expect(model.api).toBe(api);
		expect(getContextToolSupport(model)).toBe(support);
		const baseline = await capture(model, control);
		expect(baseline).toHaveProperty(outputField, limits.maxTokens);
		// A replaced declaration is absent from the replay and cannot shrink the output room.
		expect(await capture(model, replaced)).toEqual(baseline);
	},
);
