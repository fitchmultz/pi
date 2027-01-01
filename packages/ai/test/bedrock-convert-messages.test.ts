import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

const bedrockMock = vi.hoisted(() => ({
	constructorCalls: [] as Array<Record<string, unknown>>,
	streamEvents: undefined as unknown[] | undefined,
}));

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {}

	class BedrockRuntimeClient {
		destroy = vi.fn<() => void>();

		constructor(config: Record<string, unknown>) {
			bedrockMock.constructorCalls.push(config);
		}

		send(): Promise<unknown> {
			if (bedrockMock.streamEvents) {
				const events = bedrockMock.streamEvents;
				return Promise.resolve({
					$metadata: { httpStatusCode: 200 },
					stream: (async function* () {
						yield* events;
					})(),
				});
			}
			return Promise.reject(new Error("mock send"));
		}
	}

	class ConverseStreamCommand {
		readonly input: unknown;

		constructor(input: unknown) {
			this.input = input;
		}
	}

	return {
		BedrockRuntimeClient,
		BedrockRuntimeServiceException,
		ConverseStreamCommand,
		StopReason: {
			END_TURN: "end_turn",
			STOP_SEQUENCE: "stop_sequence",
			MAX_TOKENS: "max_tokens",
			MODEL_CONTEXT_WINDOW_EXCEEDED: "model_context_window_exceeded",
			TOOL_USE: "tool_use",
		},
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { ONE_HOUR: "ONE_HOUR" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: { JPEG: "jpeg", PNG: "png", GIF: "gif", WEBP: "webp" },
		ToolResultStatus: { ERROR: "error", SUCCESS: "success" },
	};
});

import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getModel } from "../src/compat.ts";
import type { AssistantMessage, CacheRetention, Context, ImageContent, Message, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const baseModel: Model<"bedrock-converse-stream"> = {
	id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
	name: "Claude Sonnet 4.5 (US)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 64000,
	compat: { supportsStrictMode: true },
};

const novaModel: Model<"bedrock-converse-stream"> = {
	...baseModel,
	id: "amazon.nova-lite-v1:0",
	name: "Nova Lite",
	reasoning: false,
	compat: undefined,
};

async function capturePayload(
	context: Context,
	model = baseModel,
	cacheRetention: CacheRetention = "none",
): Promise<unknown> {
	let capturedPayload: unknown;
	const s = streamBedrock(model, normalizeContext(context), {
		cacheRetention,
		signal: AbortSignal.abort(),
		onPayload: (payload) => {
			capturedPayload = payload;
			return payload;
		},
	});
	for await (const event of s) {
		if (event.type === "error") break;
	}
	return capturedPayload;
}

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: baseModel.api,
		provider: baseModel.provider,
		model: baseModel.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("Bedrock message roles", () => {
	it("folds consecutive user messages in order, including the blank-message placeholder", async () => {
		const report = "Literal example: [agent:example] text [/agent]";
		const literal = "[agent:review] yes [/agent]";
		const image: ImageContent = { type: "image", data: "AAAA", mimeType: "image/png" };
		const messages: Message[] = [
			{ role: "user", content: report, timestamp: 1, origin: { kind: "agent", name: "山田 太郎" } },
			{
				role: "user",
				content: [image],
				timestamp: 2,
				origin: { kind: "job", name: "check]\n[%\u202e" },
			},
			{ role: "user", content: " ", timestamp: 3 },
			{
				role: "user",
				content: [{ type: "text", text: literal }],
				timestamp: 5,
				origin: { kind: "human" },
			},
			{
				role: "user",
				content: [{ type: "text", text: "yes" }],
				timestamp: 6,
				origin: { kind: "agent", name: "review" },
			},
			{ role: "user", content: "Keep going", timestamp: 4, origin: { kind: "human", name: "Mitch" } },
		];
		const normalized = normalizeContext({ messages });
		const payload = await capturePayload(normalized);
		expect(payload).toHaveProperty("messages", [
			{
				role: "user",
				content: [
					{ text: `[agent:山田 太郎] ${report} [/agent]` },
					{ text: "[job:check%5D%0A%5B%25%E2%80%AE]" },
					{ image: { format: "png", source: { bytes: Uint8Array.from([0, 0, 0]) } } },
					{ text: "[/job]" },
					{ text: "<empty>" },
					{ text: `[human] ${literal} [/human]` },
					{ text: literal },
					{ text: "Keep going" },
				],
			},
		]);
		const projected = normalized.messages[1];
		expect(projected.role === "user" && projected.content[1]).toBe(image);
		expect(normalized.messages.every((message) => !Object.hasOwn(message, "origin"))).toBe(true);
		expect(messages[0]).toEqual({
			role: "user",
			content: report,
			timestamp: 1,
			origin: { kind: "agent", name: "山田 太郎" },
		});
	});

	it("folds consecutive assistant messages after skipping an empty assistant message", async () => {
		const payload = await capturePayload({
			messages: [
				{ role: "user", content: "Start", timestamp: Date.now() },
				assistant([{ type: "text", text: "First" }]),
				assistant([]),
				assistant([{ type: "text", text: "Second" }]),
				{ role: "user", content: "Continue", timestamp: Date.now() },
			],
		});
		expect(payload).toHaveProperty("messages", [
			{ role: "user", content: [{ text: "Start" }] },
			{ role: "assistant", content: [{ text: "First" }, { text: "Second" }] },
			{ role: "user", content: [{ text: "Continue" }] },
		]);
	});

	it("preserves alternating user and assistant messages", async () => {
		const payload = await capturePayload({
			messages: [
				{ role: "user", content: "Start", timestamp: Date.now() },
				assistant([{ type: "text", text: "Reply" }]),
				{ role: "user", content: "Continue", timestamp: Date.now() },
			],
		});
		expect(payload).toHaveProperty("messages", [
			{ role: "user", content: [{ text: "Start" }] },
			{ role: "assistant", content: [{ text: "Reply" }] },
			{ role: "user", content: [{ text: "Continue" }] },
		]);
	});

	it.each(["us.meta.llama3-3-70b-instruct-v1:0", "us.mistral.pixtral-large-2502-v1:0"])(
		"keeps a batch of tool results together and isolated from the next user input on %s",
		async (id) => {
			const payload = await capturePayload(
				{
					messages: [
						{ role: "user", content: "Start", timestamp: 1 },
						assistant([
							{ type: "toolCall", name: "lookup", id: "call-1", arguments: {} },
							{ type: "toolCall", name: "lookup", id: "call-2", arguments: {} },
						]),
						{
							role: "toolResult",
							toolName: "lookup",
							toolCallId: "call-1",
							content: [{ type: "text", text: "found" }],
							isError: false,
							timestamp: 3,
						},
						{ role: "system", content: "New context", timestamp: 4 },
						{
							role: "toolResult",
							toolName: "lookup",
							toolCallId: "call-2",
							content: [{ type: "text", text: "found again" }],
							isError: false,
							timestamp: 5,
						},
						{ role: "user", content: "Continue", timestamp: 6 },
					],
				},
				{ ...novaModel, id },
			);
			expect(payload).toHaveProperty("messages", [
				{ role: "user", content: [{ text: "Start" }] },
				{
					role: "assistant",
					content: [
						{ toolUse: { toolUseId: "call-1", name: "lookup", input: {} } },
						{ toolUse: { toolUseId: "call-2", name: "lookup", input: {} } },
					],
				},
				{
					role: "user",
					content: [
						{ toolResult: { toolUseId: "call-1", status: "success", content: [{ text: "found" }] } },
						{ toolResult: { toolUseId: "call-2", status: "success", content: [{ text: "found again" }] } },
					],
				},
				{ role: "assistant", content: [{ text: "." }] },
				{ role: "user", content: [{ text: "Continue" }] },
			]);
		},
	);
});

describe("Bedrock constrained sampling", () => {
	it("gates native strict tool use by model capability", async () => {
		const context: Context = {
			messages: [{ role: "user", content: "Use the tool", timestamp: Date.now() }],
			tools: [
				{
					name: "lookup",
					description: "Look up a value",
					parameters: Type.Object({ value: Type.String() }),
					constrainedSampling: { type: "json_schema", strict: "require" },
				},
			],
		};
		const payload = await capturePayload(context);
		const toolConfig = (payload as { toolConfig: { tools: Array<{ toolSpec: { strict?: boolean } }> } }).toolConfig;
		expect(toolConfig.tools[0].toolSpec.strict).toBe(true);

		context.tools![0].constrainedSampling = { type: "json_schema", strict: "prefer" };
		const novaPayload = await capturePayload(context, novaModel);
		const novaToolConfig = (
			novaPayload as {
				toolConfig: { tools: Array<{ toolSpec: { strict?: boolean } }> };
			}
		).toolConfig;
		expect(novaToolConfig.tools[0].toolSpec.strict).toBeUndefined();
	});
});

describe("Bedrock tool arguments", () => {
	it("preserves empty property names in streamed tool arguments", async () => {
		bedrockMock.streamEvents = [
			{ messageStart: { role: "assistant" } },
			{
				contentBlockStart: {
					contentBlockIndex: 0,
					start: { toolUse: { toolUseId: "tool-1", name: "edit" } },
				},
			},
			{
				contentBlockDelta: {
					contentBlockIndex: 0,
					delta: {
						toolUse: {
							input: '{"path":"/workspace/foobar/file.js","edits":[{"oldText":"first","newText":"updated first"},{"oldText":"second","newText":"updated second","":""}]}',
						},
					},
				},
			},
			{ contentBlockStop: { contentBlockIndex: 0 } },
			{ messageStop: { stopReason: "tool_use" } },
		];

		try {
			const message = await streamBedrock(
				baseModel,
				normalizeContext({ messages: [{ role: "user", content: "Use the tool", timestamp: Date.now() }] }),
				{ cacheRetention: "none" },
			).result();

			expect(message.content[0]).toEqual({
				type: "toolCall",
				id: "tool-1",
				name: "edit",
				arguments: {
					path: "/workspace/foobar/file.js",
					edits: [
						{ oldText: "first", newText: "updated first" },
						{ oldText: "second", newText: "updated second", "": "" },
					],
				},
			});
		} finally {
			bedrockMock.streamEvents = undefined;
		}
	});
});

describe("Bedrock message conversion", () => {
	it("skips unknown user content blocks instead of throwing", async () => {
		const messages: Message[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "hello" },
					{ type: "unknown", data: "foo" },
				] as any,
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toHaveLength(1);
		expect(p.messages[0].content[0]).toEqual({ text: "hello" });
	});

	it("skips unknown assistant content blocks instead of throwing", async () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "text", text: "hello" },
					{ type: "unknown", data: "foo" },
				] as any,
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toHaveLength(1);
		expect(p.messages[0].content[0]).toEqual({ text: "hello" });
	});

	it("replaces user messages with only unknown content blocks with a placeholder", async () => {
		const messages: Message[] = [
			{
				role: "user",
				content: [{ type: "unknown", data: "foo" }] as any,
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toEqual([{ text: "<empty>" }]);
	});

	it("replaces blank user string content with a placeholder", async () => {
		const payload = await capturePayload({
			messages: [{ role: "user", content: "   ", timestamp: Date.now() }],
		});
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toEqual([{ text: "<empty>" }]);
	});

	it("filters blank user text blocks when other content remains", async () => {
		const payload = await capturePayload({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "" },
						{ type: "text", text: "hello" },
					],
					timestamp: Date.now(),
				},
			],
		});
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toEqual([{ text: "hello" }]);
	});

	it("replaces user content emptied by surrogate sanitization with a placeholder", async () => {
		const payload = await capturePayload({
			messages: [{ role: "user", content: String.fromCharCode(0xd83d), timestamp: Date.now() }],
		});
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toEqual([{ text: "<empty>" }]);
	});

	it("skips assistant text blocks emptied by surrogate sanitization", async () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [{ type: "text", text: String.fromCharCode(0xd83d) }],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(0);
	});

	it("replaces blank tool result content with a placeholder", async () => {
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tool-1",
				toolName: "tool",
				content: [{ type: "text", text: "" }],
				isError: false,
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as {
			messages: Array<{ role: string; content: Array<{ toolResult: { content: unknown[] } }> }>;
		};
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content[0].toolResult.content).toEqual([{ text: "<empty>" }]);
	});

	// Regression for #10794: Claude rejects error tool results that contain images.
	it("folds tool results and a user update, keeping error images after the results and the cache point last", async () => {
		const messages: Message[] = [
			{ role: "user", content: "Run the tools", timestamp: Date.now() },
			{
				...assistant([
					{ type: "toolCall", id: "call-1", name: "codemode", arguments: {} },
					{ type: "toolCall", id: "call-2", name: "read", arguments: {} },
				]),
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "codemode",
				content: [
					{ type: "text", text: "Script failed" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
					{ type: "text", text: "Script error" },
				],
				isError: true,
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "read",
				content: [{ type: "image", data: "BBBB", mimeType: "image/png" }],
				isError: false,
				timestamp: Date.now(),
			},
			{
				role: "user",
				content: [
					{ type: "text", text: "The working directory changed" },
					{ type: "image", data: "CCCC", mimeType: "image/png" },
				],
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages }, baseModel, "short");
		expect(payload).toHaveProperty("messages.length", 3);
		expect(payload).toHaveProperty("messages.2", {
			role: "user",
			content: [
				{
					toolResult: {
						toolUseId: "call-1",
						content: [
							{ text: "Script failed" },
							{ text: "(image attached after the tool results)" },
							{ text: "Script error" },
						],
						status: "error",
					},
				},
				{
					toolResult: {
						toolUseId: "call-2",
						content: [{ image: { format: "png", source: { bytes: Uint8Array.from([4, 16, 65]) } } }],
						status: "success",
					},
				},
				{ text: "Images from the error result of tool call call-1 (codemode):" },
				{ image: { format: "png", source: { bytes: Uint8Array.from([0, 0, 0]) } } },
				{ text: "The working directory changed" },
				{ image: { format: "png", source: { bytes: Uint8Array.from([8, 32, 130]) } } },
				{ cachePoint: { type: "default" } },
			],
		});
	});

	it("keeps images in error tool results for non-Claude models", async () => {
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "codemode",
				content: [
					{ type: "text", text: "Script failed" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
				isError: true,
				timestamp: Date.now(),
			},
		];
		const payload = (await capturePayload({ messages }, novaModel)) as {
			messages: Array<{ role: string; content: Array<Record<string, any>> }>;
		};
		expect(payload.messages[0].content).toEqual([
			{
				toolResult: {
					toolUseId: "call-1",
					content: [{ text: "Script failed" }, { image: expect.objectContaining({ format: "png" }) }],
					status: "error",
				},
			},
		]);
	});

	it("skips assistant messages with only unknown content blocks", async () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [{ type: "unknown", data: "foo" }] as any,
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(0);
	});

	it("removes empty property names only from replayed Bedrock input", async () => {
		const toolArguments: { path: string; edits: Array<Record<string, string>> } = {
			path: "/workspace/foobar/file.js",
			edits: [
				{ oldText: "first", newText: "updated first" },
				{ oldText: "second", newText: "updated second", "": "" },
			],
		};
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tool-1",
						name: "edit",
						arguments: toolArguments,
					},
				],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "tool-1",
				toolName: "edit",
				content: [{ type: "text", text: "done" }],
				isError: false,
				timestamp: Date.now(),
			},
			{ role: "user", content: "Continue", timestamp: Date.now() },
		];

		const payload = await capturePayload({ messages });
		const p = payload as {
			messages: Array<{ content: Array<{ toolUse?: { input: unknown } }> }>;
		};
		expect(p.messages[0].content[0].toolUse?.input).toEqual({
			path: "/workspace/foobar/file.js",
			edits: [
				{ oldText: "first", newText: "updated first" },
				{ oldText: "second", newText: "updated second" },
			],
		});
		expect(toolArguments.edits[1]).toEqual({ oldText: "second", newText: "updated second", "": "" });
	});

	it("replays signature-only Claude thinking blocks from thinkingDisplay: omitted", async () => {
		const messages: Message[] = [
			{ role: "user", content: "Solve this", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "", thinkingSignature: "sig_omitted_bedrock" },
					{ type: "text", text: "Answer" },
				],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
			{ role: "user", content: "Follow up", timestamp: 3 },
		];

		const payload = await capturePayload({ messages });
		const p = payload as {
			messages: Array<{
				role: string;
				content: Array<{
					reasoningContent?: { reasoningText?: { text?: string; signature?: string } };
					text?: string;
				}>;
			}>;
		};
		expect(p.messages[1]?.content).toEqual([
			{ reasoningContent: { reasoningText: { text: "", signature: "sig_omitted_bedrock" } } },
			{ text: "Answer" },
		]);
	});
});

describe("Bedrock reasoning replay", () => {
	function toolTurn(model: Model<"bedrock-converse-stream">): Message[] {
		return [
			{ role: "user", content: "Read the file", timestamp: Date.now() },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "I should read it." },
					{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "a.txt" } },
				],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "tool-1",
				toolName: "read",
				content: [{ type: "text", text: "hello" }],
				isError: false,
				timestamp: Date.now(),
			},
		];
	}

	function assistantContent(payload: unknown): unknown[] {
		return (payload as { messages: Array<{ content: unknown[] }> }).messages[1].content;
	}

	it("sends earlier reasoning back by default", async () => {
		const model: Model<"bedrock-converse-stream"> = { ...novaModel, reasoning: true };

		const payload = await capturePayload({ messages: toolTurn(model) }, model);

		expect(assistantContent(payload)).toEqual([
			{ reasoningContent: { reasoningText: { text: "I should read it." } } },
			{ toolUse: { toolUseId: "tool-1", name: "read", input: { path: "a.txt" } } },
		]);
	});

	it("drops earlier reasoning for Kimi K3 models", async () => {
		for (const id of ["global.moonshotai.kimi-k3", "us.moonshotai.kimi-k3.1"] as const) {
			const model = getModel("amazon-bedrock", id);
			expect(model.compat?.supportsReasoningReplay, id).toBe(false);

			const payload = await capturePayload({ messages: toolTurn(model) }, model);

			expect(assistantContent(payload), id).toEqual([
				{ toolUse: { toolUseId: "tool-1", name: "read", input: { path: "a.txt" } } },
			]);
		}
	});

	it("hashes over-64-char parallel tool call IDs deterministically while leaving <=64-char IDs unchanged", async () => {
		const sharedPrefix = `call_${"a".repeat(55)}|fc_shared_`;
		const longIdA = `${sharedPrefix}item_one_suffix`;
		const longIdB = `${sharedPrefix}item_two_suffix`;
		const shortId = "call_short|fc_1";
		const messages: Message[] = [
			{ role: "user", content: "Run tools", timestamp: 1 },
			{
				...assistant([
					{ type: "toolCall", id: shortId, name: "read", arguments: { path: "s" } },
					{ type: "toolCall", id: longIdA, name: "read", arguments: { path: "a" } },
					{ type: "toolCall", id: longIdB, name: "read", arguments: { path: "b" } },
				]),
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: shortId,
				toolName: "read",
				content: [{ type: "text", text: "s" }],
				isError: false,
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: longIdA,
				toolName: "read",
				content: [{ type: "text", text: "a" }],
				isError: false,
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: longIdB,
				toolName: "read",
				content: [{ type: "text", text: "b" }],
				isError: false,
				timestamp: 4,
			},
		];

		const payload = (await capturePayload({ messages })) as {
			messages: Array<{
				role: string;
				content: Array<{ toolUse?: { toolUseId: string }; toolResult?: { toolUseId: string } }>;
			}>;
		};
		const callIds = payload.messages[1].content.map((b) => b.toolUse!.toolUseId);
		const resultIds = payload.messages[2].content.map((b) => b.toolResult!.toolUseId);

		expect(callIds).toEqual(resultIds);
		expect(callIds[0]).toBe("call_short_fc_1");
		expect(callIds[1].length).toBeLessThanOrEqual(64);
		expect(callIds[2].length).toBeLessThanOrEqual(64);
		expect(callIds[1]).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
		expect(callIds[2]).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
		expect(callIds[1]).not.toBe(callIds[2]);
	});
});
