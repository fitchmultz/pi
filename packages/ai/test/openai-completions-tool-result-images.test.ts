import { describe, expect, it } from "vitest";
import { convertMessages } from "../src/api/openai-completions.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type {
	AssistantMessage,
	Model,
	OpenAICompletionsCompat,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "../src/types.ts";
import { openAICompletionsModel } from "./openai-completions-fixtures.ts";

const emptyUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const compat: Omit<
	Required<OpenAICompletionsCompat>,
	"promptCacheKeyMode" | "thinkingTokenBudgetField" | "vllmPriority"
> & {
	thinkingTokenBudgetField?: OpenAICompletionsCompat["thinkingTokenBudgetField"];
} = {
	supportsStore: true,
	supportsDeveloperRole: true,
	supportsReasoningEffort: true,
	supportsUsageInStreaming: true,
	supportsFinishReason: true,
	maxTokensField: "max_completion_tokens",
	requiresToolResultName: false,
	requiresAssistantAfterToolResult: false,
	requiresNonNullAssistantContent: false,
	requiresToolsWithToolHistory: false,
	requiresThinkingAsText: false,
	requiresReasoningContentOnAssistantMessages: false,
	thinkingFormat: "openai",
	openRouterRouting: {},
	vercelGatewayRouting: {},
	chatTemplateKwargs: {},
	chatTemplateArgs: {},
	zaiToolStream: false,
	supportsThinkingTokenBudget: false,
	thinkingTokenBudgetField: undefined,
	supportsStrictMode: true,
	supportsOpenAIGrammarTools: false,
	supportsMidConvoSystemMessages: false,
	supportsMidConvoToolAdditions: false,
	supportsMidConvoToolChanges: false,
	supportsPromptProgress: false,
	cacheControlFormat: "anthropic",
	sendSessionAffinityHeaders: false,
	sessionAffinityFormat: "openai",
	supportsLongCacheRetention: true,
	supportsTemperature: true,
};

function buildToolResult(toolCallId: string, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
		],
		isError: false,
		timestamp,
	};
}

function buildEmptyToolResult(toolCallId: string, timestamp: number, text = ""): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp,
	};
}

function convertReadResult(
	model: Model<"openai-completions">,
	userContent: UserMessage["content"],
	toolContent: ToolResultMessage["content"],
) {
	return convertMessages(
		model,
		normalizeContext({
			messages: [
				{ role: "user", content: userContent, timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "read-1", name: "read", arguments: {} }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: emptyUsage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "read-1",
					toolName: "read",
					content: toolContent,
					isError: false,
					timestamp: 3,
				},
			],
		}),
		compat,
	);
}

describe("openai-completions convertMessages", () => {
	it("PIF-409: sends only PDFs as file parts, including after tool results", () => {
		const pdf = {
			type: "document",
			filename: "/local/scan.pdf",
			mimeType: "application/pdf",
			data: "JVBERg==",
		} as const;
		const messages = convertReadResult(
			{ ...openAICompletionsModel, input: ["text", "image", "document"] },
			[pdf, { ...pdf, mimeType: "application/msword", filename: "letter.doc" }],
			[pdf],
		);
		const file = { type: "file", file: { filename: "scan.pdf", file_data: "data:application/pdf;base64,JVBERg==" } };
		expect(messages).toMatchObject([
			{ role: "user", content: [file, { type: "text", text: expect.stringContaining("document omitted") }] },
			{ role: "assistant" },
			{ role: "tool", tool_call_id: "read-1", content: "(see attached document)" },
			{ role: "user", content: [{ type: "text" }, file] },
		]);
	});

	it("PIF-405: sends WAV and MP3 as user parts, including after tools, without relabeling other formats", () => {
		const messages = convertReadResult(
			{ ...openAICompletionsModel, id: "gpt-audio-1.5", input: ["text", "audio"] },
			[
				{ type: "audio", mimeType: "audio/mp4", data: "YQ==" },
				{ type: "audio", mimeType: "audio/mpeg", data: "Yg==" },
			],
			[{ type: "audio", mimeType: "audio/x-wav", data: "Yw==" }],
		);
		expect(messages).toMatchObject([
			{
				role: "user",
				content: [
					{ type: "text", text: expect.stringContaining("audio omitted") },
					{ type: "input_audio", input_audio: { format: "mp3", data: "Yg==" } },
				],
			},
			{ role: "assistant" },
			{ role: "tool", tool_call_id: "read-1", content: "(see attached audio)" },
			{
				role: "user",
				content: [{ type: "text" }, { type: "input_audio", input_audio: { format: "wav", data: "Yw==" } }],
			},
		]);
	});

	// Regression test for https://github.com/earendil-works/pi/issues/9797
	it("omits empty text parts from user messages with images", () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini");
		const model: Model<"openai-completions"> = {
			...baseModel,
			api: "openai-completions",
			input: ["text", "image"],
		};
		const context = normalizeContext({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "" },
						{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
					],
					timestamp: Date.now(),
				},
			],
		});

		expect(convertMessages(model, context, compat)).toEqual([
			{
				role: "user",
				content: [{ type: "image_url", image_url: { url: "data:image/png;base64,ZmFrZQ==" } }],
			},
		]);
	});

	it("batches tool-result images after consecutive tool results", () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini");
		const model: Model<"openai-completions"> = {
			...baseModel,
			api: "openai-completions",
			input: ["text", "image"],
		};

		const now = Date.now();
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "img-1.png" } },
				{ type: "toolCall", id: "tool-2", name: "read", arguments: { path: "img-2.png" } },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage,
			stopReason: "toolUse",
			timestamp: now,
		};

		const context = normalizeContext({
			messages: [
				{ role: "user", content: "Read the images", timestamp: now - 2 },
				assistantMessage,
				buildToolResult("tool-1", now + 1),
				buildToolResult("tool-2", now + 2),
			],
		});

		const messages = convertMessages(model, context, compat);
		const roles = messages.map((message) => message.role);
		expect(roles).toEqual(["user", "assistant", "tool", "tool", "user"]);

		const imageMessage = messages[messages.length - 1];
		expect(imageMessage.role).toBe("user");
		expect(Array.isArray(imageMessage.content)).toBe(true);

		const imageParts = (imageMessage.content as Array<{ type?: string }>).filter(
			(part) => part?.type === "image_url",
		);
		expect(imageParts.length).toBe(2);
	});

	// Whitespace-only cases: https://github.com/earendil-works/pi/issues/8720
	it.each(["", "\r\n", " \n\t"])(
		"uses '(no tool output)' placeholder for tool result text %j without images",
		(text) => {
			const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini");
			const model: Model<"openai-completions"> = {
				...baseModel,
				api: "openai-completions",
				input: ["text", "image"],
			};

			const now = Date.now();
			const assistantMessage: AssistantMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: "tool-1", name: "bash", arguments: { command: "true" } }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: emptyUsage,
				stopReason: "toolUse",
				timestamp: now,
			};

			const context = normalizeContext({
				messages: [
					{ role: "user", content: "Run the command", timestamp: now - 1 },
					assistantMessage,
					buildEmptyToolResult("tool-1", now + 1, text),
				],
			});

			const messages = convertMessages(model, context, compat);
			const toolMessage = messages.find((m) => m.role === "tool") as { role: "tool"; content: string } | undefined;
			expect(toolMessage).toBeTruthy();
			expect(toolMessage?.content).toBe("(no tool output)");
			expect(toolMessage?.content).not.toContain("see attached image");
		},
	);
});
