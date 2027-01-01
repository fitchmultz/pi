import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { agentLoop, agentLoopContinue } from "../src/agent-loop.ts";
import { setDefaultStreamFn } from "../src/index.ts";
import type { AgentContext, AgentLoopConfig, AgentMessage, PrepareRequestContext, StreamFn } from "../src/types.ts";
import {
	collectLoopStream,
	createDoneStream,
	createLoopConfig,
	createNoopTool,
	createTextAssistantMessage,
	createUserMessage,
	identityConverter,
} from "./utils/loop-fixtures.ts";

describe("default stream function compatibility", () => {
	it("uses the configured default when a legacy caller omits streamFn", async () => {
		let calls = 0;
		setDefaultStreamFn(() => {
			calls += 1;
			return createDoneStream(createTextAssistantMessage("fallback"));
		});

		try {
			const context: AgentContext = { messages: [], tools: [] };
			const config: AgentLoopConfig = createLoopConfig();
			const stream = Reflect.apply(agentLoop, undefined, [
				[createUserMessage("Hello")],
				context,
				config,
				undefined,
			]) as ReturnType<typeof agentLoop>;

			await stream.result();
			expect(calls).toBe(1);
		} finally {
			setDefaultStreamFn(undefined);
		}
	});
});

it.each(["agentLoop", "agentLoopContinue"] as const)(
	"%s preserves the original config and its prototype hooks",
	async (entry) => {
		const model = fauxProvider().getModel();
		const replacement = { ...model, id: "replacement" };
		class Config implements AgentLoopConfig {
			model = model;
			#prepareCalls = 0;

			prepareRequest({ context }: PrepareRequestContext) {
				this.#prepareCalls++;
				return { context, model: replacement, thinkingLevel: "low" as const };
			}

			convertToLlm(messages: AgentMessage[]) {
				if (this.#prepareCalls !== 1) throw new Error("Expected preparation on the original config");
				return identityConverter(messages);
			}
		}
		const prompt = createUserMessage("Hello");
		const config = new Config();
		const requests: unknown[] = [];
		const streamFn: StreamFn = (model, context, options) => {
			requests.push({ model: model.id, messages: context.messages, reasoning: options?.reasoning });
			return createDoneStream(createTextAssistantMessage("Response"));
		};
		const stream =
			entry === "agentLoop"
				? agentLoop([prompt], { messages: [], tools: [] }, config, undefined, streamFn)
				: agentLoopContinue({ messages: [prompt], tools: [] }, config, undefined, streamFn);

		expect((await stream.result()).at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			thinkingLevel: "low",
		});
		expect(requests).toEqual([{ model: "replacement", messages: [prompt], reasoning: "low" }]);
	},
);

describe("agentLoop with AgentMessage", () => {
	it("should emit events with AgentMessage types", async () => {
		const { events, messages } = await collectLoopStream(
			agentLoop([createUserMessage("Hello")], { messages: [], tools: [] }, createLoopConfig(), undefined, () =>
				createDoneStream(createTextAssistantMessage("Hi there!")),
			),
		);

		expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);

		const eventTypes = events.map((event) => event.type);
		expect(eventTypes).toContain("agent_start");
		expect(eventTypes).toContain("turn_start");
		expect(eventTypes).toContain("message_start");
		expect(eventTypes).toContain("message_end");
		expect(eventTypes).toContain("turn_end");
		expect(eventTypes).toContain("agent_end");
	});

	it("should build provider context exclusively from transcript messages", async () => {
		const initialSystem: AgentMessage = {
			role: "system",
			content: "Transcript prompt",
			toolsAdded: [],
			timestamp: 1,
		};
		let providerKeys: string[] = [];
		let firstProviderMessage: Message | undefined;

		await agentLoop(
			[initialSystem, createUserMessage("Hello")],
			{ messages: [], tools: [] },
			createLoopConfig(),
			undefined,
			(_model, providerContext) => {
				// The provider receives a transcript: no top-level prompt or tool fields.
				providerKeys = Object.keys(providerContext);
				firstProviderMessage = providerContext.messages[0];
				return createDoneStream(createTextAssistantMessage("done"));
			},
		).result();

		expect(providerKeys).toEqual(["messages"]);
		expect(firstProviderMessage).toBe(initialSystem);
	});

	it("should handle custom message types via convertToLlm", async () => {
		interface CustomNotification {
			role: "notification";
			text: string;
			timestamp: number;
		}

		const notification: CustomNotification = {
			role: "notification",
			text: "This is a notification",
			timestamp: Date.now(),
		};

		let convertedMessages: Message[] = [];
		const config = createLoopConfig({
			convertToLlm: (messages) => {
				convertedMessages = identityConverter(
					messages.filter((message) => (message as { role: string }).role !== "notification"),
				);
				return convertedMessages;
			},
		});

		await collectLoopStream(
			agentLoop(
				[createUserMessage("Hello")],
				{ messages: [notification as unknown as AgentMessage], tools: [] },
				config,
				undefined,
				() => createDoneStream(createTextAssistantMessage("Response")),
			),
		);

		expect(convertedMessages).toHaveLength(1);
		expect(convertedMessages[0].role).toBe("user");
	});

	it("should apply transformContext before convertToLlm", async () => {
		const context: AgentContext = {
			messages: [
				createUserMessage("old message 1"),
				createTextAssistantMessage("old response 1"),
				createUserMessage("old message 2"),
				createTextAssistantMessage("old response 2"),
			],
			tools: [],
		};

		let transformedMessages: AgentMessage[] = [];
		let convertedMessages: Message[] = [];
		const config = createLoopConfig({
			transformContext: async (messages) => {
				transformedMessages = messages.slice(-2);
				return transformedMessages;
			},
			convertToLlm: (messages) => {
				convertedMessages = identityConverter(messages);
				return convertedMessages;
			},
		});

		await collectLoopStream(
			agentLoop([createUserMessage("new message")], context, config, undefined, () =>
				createDoneStream(createTextAssistantMessage("Response")),
			),
		);

		expect(transformedMessages).toHaveLength(2);
		expect(convertedMessages).toHaveLength(2);
	});
});

describe("agentLoopContinue with AgentMessage", () => {
	it("should throw when context has no messages", () => {
		expect(() =>
			agentLoopContinue({ messages: [], tools: [] }, createLoopConfig(), undefined, () => {
				throw new Error("Unexpected stream call");
			}),
		).toThrow("Cannot continue: no messages in context");
	});

	it("should continue from existing context without emitting user message events", async () => {
		const { events, messages } = await collectLoopStream(
			agentLoopContinue({ messages: [createUserMessage("Hello")], tools: [] }, createLoopConfig(), undefined, () =>
				createDoneStream(createTextAssistantMessage("Response")),
			),
		);

		// Should only return the new assistant message (not the existing user message)
		expect(messages.map((message) => message.role)).toEqual(["assistant"]);

		// Should NOT have user message events (that's the key difference from agentLoop)
		const messageEndRoles = events.flatMap((event) => (event.type === "message_end" ? [event.message.role] : []));
		expect(messageEndRoles).toEqual(["assistant"]);
	});

	it("should allow custom message types as last message (caller responsibility)", async () => {
		interface CustomMessage {
			role: "custom";
			text: string;
			timestamp: number;
		}

		const customMessage: CustomMessage = {
			role: "custom",
			text: "Hook content",
			timestamp: Date.now(),
		};

		const config = createLoopConfig({
			convertToLlm: (messages) =>
				identityConverter(
					messages.map((message) => {
						const record = message as { role: string; text?: string; timestamp: number };
						if (record.role === "custom" && typeof record.text === "string") {
							return { role: "user", content: record.text, timestamp: record.timestamp };
						}
						return message;
					}),
				),
		});

		const { messages } = await collectLoopStream(
			agentLoopContinue({ messages: [customMessage as unknown as AgentMessage], tools: [] }, config, undefined, () =>
				createDoneStream(createTextAssistantMessage("Response to custom message")),
			),
		);

		expect(messages.map((message) => message.role)).toEqual(["assistant"]);
	});
});

describe("agent loop streams of a run that throws", () => {
	const prompt = createUserMessage("hello");
	const unusedStreamFn = () => {
		throw new Error("Unexpected stream call");
	};
	const adapters = {
		agentLoop: (config: AgentLoopConfig, signal?: AbortSignal) =>
			agentLoop([prompt], { messages: [], tools: [] }, config, signal, unusedStreamFn),
		agentLoopContinue: (config: AgentLoopConfig, signal?: AbortSignal) =>
			agentLoopContinue({ messages: [prompt], tools: [] }, config, signal, unusedStreamFn),
	};

	it.each([
		{ adapter: "agentLoop", accepted: [prompt] },
		{ adapter: "agentLoopContinue", accepted: [] },
	] as const)("$adapter ends with an error message, turn_end and agent_end", async ({ adapter, accepted }) => {
		const { events, messages } = await collectLoopStream(
			adapters[adapter](
				createLoopConfig({
					prepareRequest: async () => {
						throw new Error("prepareRequest failed");
					},
				}),
			),
		);

		const failure = messages.at(-1);
		expect(failure).toMatchObject({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "mock",
			stopReason: "error",
			errorMessage: "prepareRequest failed",
		});
		// Messages accepted before the failure stay in the result.
		expect(messages).toEqual([...accepted, failure]);
		expect(events.slice(-4)).toEqual([
			{ type: "message_start", message: failure },
			{ type: "message_end", message: failure },
			{ type: "turn_end", message: failure, toolResults: [] },
			{ type: "agent_end", messages },
		]);
	});

	it("keeps a completed streamed tool turn when the next turn's preparation throws", async () => {
		const toolCall = fauxToolCall("noop", {}, { id: "tool-1" });
		const faux = fauxProvider();
		faux.setResponses([fauxAssistantMessage(toolCall, { stopReason: "toolUse" })]);
		const models = createModels();
		models.setProvider(faux.provider);

		const { events, messages } = await collectLoopStream(
			agentLoop(
				[prompt],
				{ messages: [], tools: [createNoopTool()] },
				{
					model: faux.getModel(),
					convertToLlm: identityConverter,
					prepareNextTurn: () => {
						throw new Error("prepareNextTurn failed");
					},
				},
				undefined,
				(model, context, options) => models.streamSimple(model, context, options),
			),
		);

		// The response streams from a pending partial, so its message_start differs from the message it ends with.
		expect(events).toContainEqual({
			type: "message_start",
			message: expect.objectContaining({ role: "assistant", content: [], stopReason: "pending" }),
		});
		expect(messages).toEqual([
			expect.objectContaining({ role: "system", toolsAdded: [expect.objectContaining({ name: "noop" })] }),
			prompt,
			expect.objectContaining({ role: "assistant", content: [toolCall], stopReason: "toolUse" }),
			expect.objectContaining({
				role: "toolResult",
				toolCallId: "tool-1",
				content: [{ type: "text", text: "done" }],
			}),
			expect.objectContaining({ role: "assistant", stopReason: "error", errorMessage: "prepareNextTurn failed" }),
		]);
	});

	it("reports a run stopped by caller cancellation as aborted", async () => {
		const controller = new AbortController();
		const stream = adapters.agentLoop(
			createLoopConfig({
				prepareRequest: (_request, signal) => signal?.throwIfAborted(),
			}),
			controller.signal,
		);
		controller.abort();

		const messages = await stream.result();
		expect(messages.at(-1)).toMatchObject({ stopReason: "aborted", errorMessage: "This operation was aborted" });
	});
});
