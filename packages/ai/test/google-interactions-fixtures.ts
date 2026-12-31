import { randomUUID } from "node:crypto";
import type { Interactions } from "@google/genai";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { onTestFinished } from "vitest";
import { type GoogleInteractionsOptions, stream } from "../src/api/google-interactions.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type {
	AssistantMessage,
	Context,
	FetchFunction,
	Model,
	SystemMessage,
	Tool,
	ToolResultMessage,
	UserMessage,
} from "../src/types.ts";
import type { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { parseJsonWithRepair } from "../src/utils/json-parse.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

export const model = {
	provider: "google",
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "google-interactions",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	input: ["text", "image", "audio"],
	reasoning: true,
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
	contextWindow: 1048576,
	maxTokens: 65536,
	cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
} satisfies Model<"google-interactions">;
export const neonStopSequences = ["\nuser\n", "\nユーザー\n", "\n \n \n \n ", "\n\n \n\n \n\n ", "\r\r"];
export const tool: Tool = {
	name: "lookup",
	description: "Look up a status",
	parameters: {
		type: "object",
		properties: { region: { type: "string", const: "west" }, verbose: { type: "boolean" } },
		required: ["region"],
	},
};
export const strict = { ...tool, constrainedSampling: { type: "json_schema", strict: "prefer" } } satisfies Tool;
export const searchTool = {
	name: "tool_search",
	description: "Find a tool",
	parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
} satisfies Tool;
export const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
export const prompt = (content: UserMessage["content"]): UserMessage => ({ role: "user", content, timestamp: 1 });
export const initial = prompt("initial prompt");
export const next = prompt("follow-up");
export const steer = { role: "system", content: "", sections: { format: "Reply in one word" }, timestamp: 2 } as const;
export const toolUpdate = (update: Pick<SystemMessage, "toolsAdded" | "toolsRemoved">): SystemMessage => ({
	role: "system",
	content: "",
	timestamp: 2,
	...update,
});
export const toolResult = (id = "call-1"): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: tool.name,
	isError: true,
	timestamp: 2,
	content: [
		{ type: "text", text: "Lookup failed" },
		{ type: "image", data: imageData, mimeType: "image/png" },
	],
});

type Lifecycle = Interactions.InteractionCompletedEvent["interaction"] & {
	errors?: Interactions.Interaction["errors"];
};

const createBody = Type.Object({
	input: Type.Optional(
		Type.Array(
			Type.Object({
				type: Type.String(),
				id: Type.Optional(Type.String()),
				name: Type.Optional(Type.String()),
				content: Type.Optional(
					Type.Array(Type.Object({ type: Type.String(), text: Type.Optional(Type.String()) })),
				),
				result: Type.Optional(Type.Union([Type.String(), Type.Array(Type.Unknown())])),
			}),
		),
	),
	tools: Type.Optional(
		Type.Array(
			Type.Object({
				type: Type.String(),
				name: Type.Optional(Type.String()),
				description: Type.Optional(Type.String()),
				execution: Type.Optional(Type.String()),
				parameters: Type.Optional(Type.Unknown()),
			}),
		),
	),
	generation_config: Type.Optional(
		Type.Object({
			stream_function_call_arguments: Type.Optional(Type.Boolean()),
			stop_sequences: Type.Optional(Type.Array(Type.String())),
			max_output_tokens: Type.Optional(Type.Number()),
			tool_choice: Type.Optional(Type.String()),
		}),
	),
	previous_interaction_id: Type.Optional(Type.String()),
	continuation_token: Type.Optional(Type.String()),
	cache_control: Type.Optional(Type.Unknown()),
	model: Type.Optional(Type.String()),
	system_instruction: Type.Optional(Type.String()),
	store: Type.Optional(Type.Boolean()),
});
export type CreateBody = Static<typeof createBody>;

export function parseCreateBody(body: unknown): CreateBody {
	if (!Check(createBody, body)) {
		throw new Error("Expected an Interactions request body");
	}
	return body;
}

export function roundTripAssistant(message: AssistantMessage): AssistantMessage {
	return parseJsonWithRepair<AssistantMessage>(JSON.stringify(message));
}

export function providerEventType(event: unknown): string {
	if (
		typeof event !== "object" ||
		event === null ||
		!("event_type" in event) ||
		typeof event.event_type !== "string"
	) {
		throw new Error("Expected an Interactions event type");
	}
	return event.event_type;
}

export const completed = (
	id: string,
	status = "completed",
	more?: Partial<Lifecycle>,
): Interactions.InteractionCompletedEvent => ({
	event_type: "interaction.completed",
	interaction: { id, status, ...more },
});
export const begin = (index: number, step: Interactions.Step): Interactions.StepStart => ({
	event_type: "step.start",
	index,
	step,
});
export const delta = (index: number, update: Interactions.StepDelta["delta"]): Interactions.StepDelta => ({
	event_type: "step.delta",
	index,
	delta: update,
});
export const end = (index: number): Interactions.StepStop => ({ event_type: "step.stop", index });

export const billedUsage: Interactions.Usage = {
	total_input_tokens: 269,
	total_output_tokens: 44,
	total_thought_tokens: 73,
	total_tool_use_tokens: 409,
	total_tokens: 795,
};
export const billedInputCost = ((269 + 409) * model.cost.input) / 1e6;
export const billedOutputCost = ((44 + 73) * model.cost.output) / 1e6;

// Stateless responses may omit the ID required by Google's SDK type.
type WireEvent =
	| Interactions.InteractionSSEEvent
	| { event_type: "interaction.completed"; interaction: Omit<Lifecycle, "id"> };

export function sse(...events: WireEvent[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

export function answer(id: string, text = "answer"): Response {
	return sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text }), end(0), completed(id));
}

export function toolAnswer(id: string, name = tool.name, args: Record<string, string> = { region: "west" }): Response {
	return sse(
		begin(0, { type: "function_call", name, id: "call-1", arguments: args }),
		end(0),
		completed(id, "requires_action"),
	);
}

export function rejection(status: number, message: string): Response {
	return Response.json({ error: { code: status, message } }, { status });
}

export function createSessionId(): string {
	const sessionId = randomUUID();
	onTestFinished(() => cleanupSessionResources(sessionId));
	return sessionId;
}

interface ScriptedInteractions {
	bodies: CreateBody[];
	requests: Request[];
	fetch: FetchFunction;
	sessionId: string;
	send: (
		messages: Context["messages"],
		options?: GoogleInteractionsOptions,
		tools?: Tool[],
		selected?: Model<"google-interactions">,
	) => AssistantMessageEventStream;
}

export function stub(...responses: Response[]): ScriptedInteractions {
	const bodies: CreateBody[] = [];
	const requests: Request[] = [];
	const sessionId = createSessionId();
	const fetch: FetchFunction = async (input, init) => {
		const request = new Request(input, init);
		requests.push(request);
		if (request.method === "POST" && !request.url.endsWith("/cancel")) {
			bodies.push(parseCreateBody(await request.json()));
		}
		const response = responses.shift();
		if (!response) {
			throw new Error(`Unexpected ${request.method} ${request.url}`);
		}
		return response;
	};
	return {
		bodies,
		requests,
		fetch,
		sessionId,
		send: (messages, options, tools, selected) =>
			sendInteraction(fetch, messages, { sessionId, ...options }, tools, selected),
	};
}

export function sendInteraction(
	fetch: FetchFunction,
	messages: Context["messages"],
	options: GoogleInteractionsOptions,
	tools = [tool],
	selected: Model<"google-interactions"> = model,
): AssistantMessageEventStream {
	return stream(selected, normalizeContext({ systemPrompt: "initial system instruction", tools, messages }), {
		apiKey: "offline-key",
		fetch,
		maxRetries: 0,
		...options,
	});
}
