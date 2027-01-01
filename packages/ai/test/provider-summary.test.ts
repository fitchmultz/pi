import { describe, expect, it } from "vitest";
import {
	getProviderSummaryScope,
	getProviderSummaryStandIn,
	resolveProviderSummary,
	resolveProviderSummaryMessages,
	supportsProviderSummary,
} from "../src/provider-summary.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { Api, AssistantMessage, JsonObject, Message, Model, SystemMessage } from "../src/types.ts";
import { getInitialSystemMessage, normalizeContext } from "../src/utils/transcript.ts";

function requireInitialSystemMessage(messages: readonly Message[]): SystemMessage {
	const lead = getInitialSystemMessage(messages);
	if (!lead) {
		throw new Error("Expected leading system message");
	}
	return lead;
}

const writer: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Test Claude",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 4096,
	compat: { supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
};

const openaiWriter: Model<"openai-responses"> = {
	...writer,
	id: "gpt-6.2-sol",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	compat: {
		supportsMidConvoEffort: true,
		supportsMidConvoSystemMessages: true,
		supportsAdditionalTools: true,
	},
};

const keptReply: AssistantMessage = {
	...fauxAssistantMessage("kept reply"),
	api: writer.api,
	provider: writer.provider,
	model: writer.id,
	timestamp: 1,
};

function contextWith(block: JsonObject) {
	const base = normalizeContext({ systemPrompt: "You are a test assistant.", messages: [] });
	const lead: SystemMessage = {
		...requireInitialSystemMessage(base.messages),
		providerSummary: { provider: writer.provider, api: writer.api, model: writer.id, block, timestamp: 7 },
	};
	const restated: Message = {
		role: "system",
		content: "",
		toolsAdded: [{ name: "ring", description: "Ring the bell", parameters: { type: "object", properties: {} } }],
		timestamp: 1,
	};
	const record: Message = { role: "user", content: "record", timestamp: 1 };
	return { ...base, messages: [lead, restated, keptReply, record] };
}

describe("provider summary", () => {
	it.each<{ name: string; model: Model<Api>; supported: boolean; scope: "prefix" | "window" | undefined }>([
		{
			name: "Anthropic Messages with mid-convo effort, system, and tool changes",
			model: writer,
			supported: true,
			scope: "prefix",
		},
		{
			name: "Anthropic Messages without compat flags",
			model: { ...writer, compat: {} },
			supported: false,
			scope: undefined,
		},
		// A route that folds later system messages or tool changes into the leading one cannot send a block.
		{
			name: "Anthropic Messages without mid-convo system messages",
			model: { ...writer, compat: { ...writer.compat, supportsMidConvoSystemMessages: false } },
			supported: false,
			scope: undefined,
		},
		{
			name: "Anthropic Messages without mid-convo tool changes",
			model: { ...writer, compat: { ...writer.compat, supportsMidConvoToolChanges: false } },
			supported: false,
			scope: undefined,
		},
		{
			name: "OpenAI Completions",
			model: { ...writer, api: "openai-completions", compat: {} },
			supported: false,
			scope: undefined,
		},
		{
			name: "OpenAI Responses with mid-convo effort, system, and additional_tools",
			model: openaiWriter,
			supported: true,
			scope: "window",
		},
		{
			name: "OpenAI Codex Responses",
			model: { ...openaiWriter, api: "openai-codex-responses", provider: "openai-codex" },
			supported: true,
			scope: "window",
		},
		{
			name: "Azure OpenAI Responses",
			model: { ...openaiWriter, api: "azure-openai-responses", provider: "azure" },
			supported: true,
			scope: "window",
		},
		{
			name: "OpenAI Responses without compat flags",
			model: { ...openaiWriter, compat: {} },
			supported: false,
			scope: undefined,
		},
		{
			name: "OpenAI Responses without mid-convo effort",
			model: { ...openaiWriter, compat: { ...openaiWriter.compat, supportsMidConvoEffort: false } },
			supported: false,
			scope: undefined,
		},
		{
			name: "OpenAI Responses without mid-convo system messages",
			model: { ...openaiWriter, compat: { ...openaiWriter.compat, supportsMidConvoSystemMessages: false } },
			supported: false,
			scope: undefined,
		},
		{
			name: "OpenAI Responses without additional_tools",
			model: { ...openaiWriter, compat: { ...openaiWriter.compat, supportsAdditionalTools: false } },
			supported: false,
			scope: undefined,
		},
	])("classifies summary support and scope for $name", ({ model, supported, scope }) => {
		expect(supportsProviderSummary(model)).toBe(supported);
		expect(getProviderSummaryScope(model)).toBe(scope);
	});

	it("leaves the transcript as it is for the model that wrote the block", () => {
		const context = contextWith({ type: "compaction", content: "the summary", signature: "sig" });
		expect(resolveProviderSummaryMessages(writer, context.messages)).toBeUndefined();
		expect(resolveProviderSummary(writer, context)).toBe(context);
	});

	it.each([
		["another model", { ...writer, id: "claude-other" }],
		["another provider", { ...writer, provider: "cloudflare-ai-gateway" }],
		["another API", { ...writer, api: "openai-completions", compat: {} }],
	])("gives %s the summary text as a user message before the first kept message", (_name, reader) => {
		const context = contextWith({ type: "compaction", content: "the summary", signature: "sig" });
		const [, restated, kept, record] = context.messages;

		const resolved = resolveProviderSummary(reader, context);
		const messages = resolveProviderSummaryMessages(reader, context.messages);

		const standIn = getProviderSummaryStandIn(context.messages);
		expect(standIn).toEqual({
			role: "user",
			content: "Summary of the earlier conversation:\n\nthe summary",
			origin: { kind: "pi" },
			timestamp: 7,
		});
		const { providerSummary: _block, ...plainLead } = requireInitialSystemMessage(context.messages);
		expect(messages).toEqual([plainLead, restated, standIn, kept, record]);
		expect(normalizeContext({ messages: messages ?? [] })).toEqual(resolved);
		// The stand-in carries the time of the block, so the usage of the kept reply is not read as
		// the size of this transcript.
		expect(resolved.messages).toEqual([
			plainLead,
			restated,
			{ role: "user", content: "[pi] Summary of the earlier conversation:\n\nthe summary [/pi]", timestamp: 7 },
			kept,
			record,
		]);
		expect(resolved.messages[0]).not.toHaveProperty("providerSummary");
		// The stored transcript keeps its block.
		expect(context.messages[0]).toHaveProperty("providerSummary");
	});

	it("says that the summary is unavailable when the block has no readable text", () => {
		const resolved = resolveProviderSummary(
			{ ...writer, id: "claude-other" },
			contextWith({ type: "compaction", signature: "sig" }),
		);
		expect(resolved.messages[2]).toMatchObject({
			role: "user",
			content: "[pi] The earlier conversation was summarized. Its summary is not available to this model. [/pi]",
		});
	});
});
