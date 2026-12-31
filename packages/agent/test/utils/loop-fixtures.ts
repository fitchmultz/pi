import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type EventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ToolResultMessage,
	type TranscriptContext,
	type Usage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import type {
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolResult,
	StreamFn,
} from "../../src/types.ts";

export const echoSchema = obj({ value: str() });
export const emptySchema = obj({});

export function createUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function createModel(overrides?: Partial<Model<"openai-responses">>): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
		...overrides,
	};
}

export function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

export function createTextAssistantMessage(text: string): AssistantMessage {
	return createAssistantMessage([{ type: "text", text }]);
}

export function createUserMessage(text: string): UserMessage {
	return {
		role: "user",
		content: text,
		timestamp: Date.now(),
	};
}

export function createToolCall(id: string, name: string, args: AgentToolCall["arguments"]): AgentToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

function isLlmMessage(message: AgentMessage): message is Message {
	return (
		message.role === "system" ||
		message.role === "user" ||
		message.role === "assistant" ||
		message.role === "toolResult"
	);
}

export function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(isLlmMessage);
}

export function createLoopConfig(overrides?: Partial<AgentLoopConfig>): AgentLoopConfig {
	return {
		model: createModel(),
		convertToLlm: identityConverter,
		...overrides,
	};
}

export type DoneReason = Extract<AssistantMessageEvent, { type: "done" }>["reason"];
export type ErrorReason = Extract<AssistantMessageEvent, { type: "error" }>["reason"];

export function createDoneStream(
	message: AssistantMessage,
	reason: DoneReason = "stop",
	afterPush?: () => void,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "done", reason, message });
		afterPush?.();
	});
	return stream;
}

export function createErrorStream(error: AssistantMessage, reason: ErrorReason): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "error", reason, error });
	});
	return stream;
}

export function createTurnStreamFn(
	responses: ReadonlyArray<() => AssistantMessageEventStream>,
	onCall?: (callIndex: number, context: TranscriptContext, options?: SimpleStreamOptions) => void,
): StreamFn {
	let callIndex = 0;
	return (_model, context, options) => {
		const index = callIndex;
		callIndex += 1;
		onCall?.(index, context, options);
		const create = responses.at(index) ?? responses.at(-1);
		if (create === undefined) {
			throw new Error(`No response configured for call ${index}`);
		}
		return create();
	};
}

export function createNoopTool(name = "noop", text = "done"): AgentTool<typeof emptySchema, undefined> {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: emptySchema,
		async execute(): Promise<AgentToolResult<undefined>> {
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
}

export async function collectLoopStream(
	stream: EventStream<AgentEvent, AgentMessage[]>,
): Promise<{ events: AgentEvent[]; messages: AgentMessage[] }> {
	const events: AgentEvent[] = [];
	for await (const event of stream) {
		events.push(event);
	}
	return { events, messages: await stream.result() };
}

export function isToolResultMessage(message: AgentMessage): message is ToolResultMessage {
	return message.role === "toolResult";
}

export function toolResultTexts(messages: readonly AgentMessage[]): Array<[string, string]> {
	return messages.flatMap((message) => {
		if (!isToolResultMessage(message)) {
			return [];
		}
		const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		return [[message.toolCallId, text]];
	});
}

export function toolEventIds(
	events: readonly AgentEvent[],
	type: "tool_execution_start" | "tool_execution_end",
): string[] {
	return events.flatMap((event) => (event.type === type ? [event.toolCallId] : []));
}

export function extractUserTexts(messages: readonly Message[]): string[] {
	return messages.flatMap((message) =>
		message.role === "user" && typeof message.content === "string" ? [message.content] : [],
	);
}
