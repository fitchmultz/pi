import { expect, it } from "vitest";
import { streamSimple as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, StreamFunction } from "../src/types.ts";
import { withoutContextUsageAnchor } from "../src/utils/estimate.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const limits = { contextWindow: 20_000, maxTokens: 8192 };
const anthropic = { ...getBuiltinModel("anthropic", "claude-haiku-4-5"), ...limits };
const bedrock = { ...getBuiltinModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0"), ...limits };
const obsolete = { name: "old_tool", description: "Former argument. ".repeat(4000), parameters: { type: "object" } };
const original = {
	role: "system",
	content: "Initial prompt.",
	toolsAdded: [obsolete],
	timestamp: 0,
} satisfies Message;
const user = { role: "user", content: "Question.", timestamp: 1 } satisfies Message;
const update = {
	role: "system",
	content: "Updated instructions.",
	toolsAdded: [{ name: "new_tool", description: "Current tool", parameters: { type: "object" } }],
	toolsRemoved: [{ name: obsolete.name }],
	timestamp: 3,
} satisfies Message;
const next = { role: "user", content: "Next", timestamp: 4 } satisfies Message;

function measuredReply(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Done." }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 15_000,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15_002,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

async function capture<TApi extends Api>(
	stream: StreamFunction<TApi, SimpleStreamOptions>,
	model: Model<TApi>,
	messages: Message[],
	options?: SimpleStreamOptions,
): Promise<unknown> {
	let payload: unknown;
	const response = await stream(model, normalizeContext({ messages }), {
		apiKey: "offline-test-key",
		cacheRetention: "none",
		...options,
		onPayload: (value) => {
			payload = value;
			throw new Error("Payload captured before dispatch");
		},
	}).result();
	expect(payload, response.errorMessage).toBeDefined();
	return payload;
}

it("budgets only current Anthropic tools even when system text is sent inline", async () => {
	const model = { ...getBuiltinModel("opencode", "claude-sonnet-5-5"), ...limits };
	const reply = withoutContextUsageAnchor(measuredReply(model));
	const body = await capture(streamAnthropic, model, [original, user, reply, update, next]);
	expect(body).toMatchObject({
		max_tokens: 8192,
		tools: [{ name: "new_tool" }],
	});
	expect(body).toHaveProperty(
		"messages",
		expect.arrayContaining([{ role: "system", content: [{ type: "text", text: "Updated instructions." }] }]),
	);
});

it("keeps the output budget for Anthropic tools that are still sent with native changes", async () => {
	const model = { ...getBuiltinModel("anthropic", "claude-sonnet-5-6"), ...limits };
	const body = await capture(streamAnthropic, model, [original, update, user]);
	expect(body).toMatchObject({
		max_tokens: 1,
		tools: [{ name: "old_tool", description: obsolete.description }, { name: "__pi_deferred_placeholder__" }],
	});
	expect(body).toHaveProperty(
		"messages",
		expect.arrayContaining([
			{ role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "old_tool" } }] },
			expect.objectContaining({
				role: "system",
				content: [expect.objectContaining({ type: "tool_addition" })],
			}),
		]),
	);
});

it("uses the folded Anthropic transcript for both legacy thinking budget clamps", async () => {
	// No measurement survives when the reply is omitted from the replay.
	const body = await capture(streamAnthropic, anthropic, [original, user, update, next], {
		maxTokens: 2048,
		reasoning: "low",
	});
	expect(body).toMatchObject({
		max_tokens: 4096,
		tools: [{ name: "new_tool" }],
		thinking: { type: "enabled", budget_tokens: 2048 },
	});
});

it("uses the folded Converse transcript for both legacy thinking budget clamps", async () => {
	const body = await capture(streamBedrock, bedrock, [original, user, update, next], {
		maxTokens: 2048,
		reasoning: "low",
	});
	expect(body).toMatchObject({
		inferenceConfig: { maxTokens: 4096 },
		system: [{ text: "Initial prompt.\n\nUpdated instructions." }],
		toolConfig: { tools: [{ toolSpec: { name: "new_tool" } }] },
		additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 2048 } },
	});
});

it("preserves measured prefixes on Anthropic Messages and Converse", async () => {
	const anthropicBody = await capture(streamAnthropic, anthropic, [original, user, measuredReply(anthropic), next]);
	const bedrockBody = await capture(streamBedrock, bedrock, [original, user, measuredReply(bedrock), next]);
	// The reported 15,002 tokens plus the two-token suffix and existing 4,096 reserve leave 900.
	expect(anthropicBody).toHaveProperty("max_tokens", 900);
	expect(bedrockBody).toHaveProperty("inferenceConfig.maxTokens", 900);
});

it("keeps measured native Anthropic tool history but reprices an updated Converse tool catalog", async () => {
	const native = { ...getBuiltinModel("anthropic", "claude-sonnet-5-6"), ...limits };
	const anthropicBody = await capture(streamAnthropic, native, [original, user, measuredReply(native), update, next]);
	expect(anthropicBody).toMatchObject({
		max_tokens: 864,
		tools: [{ name: "old_tool" }, { name: "__pi_deferred_placeholder__" }],
	});

	const bedrockBody = await capture(streamBedrock, bedrock, [original, user, measuredReply(bedrock), update, next]);
	expect(bedrockBody).toMatchObject({
		inferenceConfig: { maxTokens: 8192 },
		toolConfig: { tools: [{ toolSpec: { name: "new_tool" } }] },
	});
});
