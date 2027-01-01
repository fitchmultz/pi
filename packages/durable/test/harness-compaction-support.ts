import type { JsonValue } from "@earendil-works/chord/json";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	type Message,
	type SimpleStreamOptions,
	type TranscriptContext,
	type UserMessage,
} from "@earendil-works/pi-ai";
import {
	type CompactionPolicy,
	type CompactionResult,
	type Conversation,
	type Harness,
	LiveDoc,
	type LiveState,
	MemoryStorage,
	type PersistedMessage,
	type SettledTask,
	type TaskId,
	type TaskRecord,
} from "@earendil-works/pi-durable";
import { expect, onTestFinished } from "vitest";
import { allEntries, type ChatSetup, chatSetup, openChat } from "./chat-support.ts";
import { addSection } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { aborted, type Deferred, required } from "./task-support.ts";

/** Text of about `tokens` estimated tokens, starting with `label`. */
export function text(label: string, tokens: number): string {
	return `${label} ${"x".repeat(Math.max(0, tokens * 4 - label.length - 1))}`;
}

type Request = {
	readonly messages: readonly Message[];
	readonly options: SimpleStreamOptions | undefined;
	readonly model: string;
};
type Step = AssistantMessage | ((request: Request) => AssistantMessage | Promise<AssistantMessage>);

/** Scripted faux model that answers agent requests and summarization requests from separate queues. */
export type Script = {
	readonly agent: Step[];
	readonly summaries: Step[];
	readonly agentRequests: Request[];
	readonly summaryRequests: Request[];
};

function isSummaryRequest(messages: readonly Message[]): boolean {
	const first = messages.at(0);
	return (
		first?.role === "system" &&
		typeof first.content === "string" &&
		first.content.startsWith("You are a context summarization assistant")
	);
}

export function script(setup: ChatSetup): Script {
	const faux: Script = { agent: [], summaries: [], agentRequests: [], summaryRequests: [] };
	setup.faux.setResponses(
		Array.from(
			{ length: 500 },
			() =>
				async (
					transcript: TranscriptContext,
					options?: SimpleStreamOptions,
					_state?: unknown,
					model?: { id: string },
				) => {
					const request = { messages: [...transcript.messages], options, model: required(model).id };
					const summary = options?.providerSummary !== undefined || isSummaryRequest(request.messages);
					(summary ? faux.summaryRequests : faux.agentRequests).push(request);
					const step = (summary ? faux.summaries : faux.agent).shift();
					if (step === undefined) {
						throw new Error(`No scripted ${summary ? "summary" : "agent"} response`);
					}
					return typeof step === "function" ? step(request) : step;
				},
		),
	);
	return faux;
}

/** A step that waits for `gate`, or rejects when the request is cancelled. */
export function gated(gate: Deferred, message: AssistantMessage, reached?: Deferred): Step {
	return async ({ options }) => {
		reached?.resolve();
		await Promise.race([gate.promise, aborted(required(required(options).signal))]);
		return message;
	};
}

export const answer = (content: string): AssistantMessage => fauxAssistantMessage(content);
export const failure = (errorMessage: string): AssistantMessage =>
	fauxAssistantMessage("", { stopReason: "error", errorMessage });

export const OVERFLOW = "prompt is too long: 250000 tokens > 200000 maximum";

/** Small thresholds: no automatic compaction unless a test enables it. */
export const MANUAL: CompactionPolicy = {
	providerSummary: "off",
	pruneSearchTools: true,
	enabled: false,
	reserveTokens: 1000,
	keepRecentTokens: 150,
	backgroundTokens: 0,
};

export type Chat = {
	readonly harness: Harness;
	readonly root: Conversation;
	readonly setup: ChatSetup;
	readonly faux: Script;
};

export async function open(
	options: {
		readonly policy?: CompactionPolicy;
		readonly contextWindow?: number;
		readonly storage?: MemoryStorage;
	} = {},
	setup = chatSetup({ models: [{ id: "faux-1", contextWindow: options.contextWindow ?? 100_000, maxTokens: 900 }] }),
	faux = script(setup),
): Promise<Chat> {
	addSection(setup.registry, "preamble", () => "You are helpful.", { tag: false });
	const { harness, root } = await openChat(options.storage ?? new MemoryStorage(), setup);
	onTestFinished(() => harness.close(context));
	// These tests exercise compaction accounting and thresholds, not the faux provider's cache simulation.
	setup.settings.stream = { cacheRetention: "none" };
	setup.settings.compaction = options.policy ?? MANUAL;
	setup.settings.retry = { enabled: true, maxRetries: 2, baseDelayMs: 1 };
	harness.resume();
	return { harness, root, setup, faux };
}

/** Run one turn: `user` answered by `reply`. */
export async function turn(chat: Chat, user: string, reply: string): Promise<void> {
	chat.faux.agent.push(answer(reply));
	const submission = await chat.root.submit({ type: "input", content: user }, context);
	expect((await submission.wait(context)).status).toBe("done");
}

/** Three turns of about 100-token messages. */
export async function history(chat: Chat): Promise<void> {
	await turn(chat, text("u1", 100), text("a1", 100));
	await turn(chat, text("u2", 100), text("a2", 100));
	await turn(chat, text("u3", 100), text("a3", 100));
}

export const summary = (content = "SUMMARY"): AssistantMessage => answer(content);

export async function result(
	chat: Chat,
	id: TaskId<CompactionResult>,
): Promise<SettledTask<CompactionResult>["state"]["outcome"]> {
	const record = await chat.harness.waitForTask(id, context);
	return record.state.outcome;
}

export async function kinds(conversation: Conversation): Promise<string[]> {
	return (await allEntries(conversation)).map((entry) => entry.kind);
}

export async function live(chat: Chat): Promise<LiveState> {
	return (await chat.harness.snapshot(LiveDoc, chat.root.id, context)) ?? {};
}

export function userText(message: PersistedMessage | undefined): string {
	if (message === undefined || message.role === "system") {
		return "";
	}
	if (typeof message.content === "string") {
		return message.content;
	}
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** Text of the first user message; a leading baseline system message comes before it. */
export function firstUserText(messages: readonly PersistedMessage[]): string {
	return userText(messages.find((message) => message.role === "user"));
}

export const user = (content: string): UserMessage => ({ role: "user", content, timestamp: 0 });

/** Background threshold at 500 and blocking threshold at 1500 tokens of a 2000-token window. */
export const BACKGROUND: CompactionPolicy = {
	...MANUAL,
	enabled: true,
	reserveTokens: 500,
	keepRecentTokens: 150,
	backgroundTokens: 1000,
};
/** Blocking threshold at 700 tokens of a 1000-token window, no background compaction. */
export const BLOCKING: CompactionPolicy = {
	...MANUAL,
	enabled: true,
	reserveTokens: 300,
	keepRecentTokens: 150,
	backgroundTokens: 0,
};

export async function compactionTasks(chat: Chat): Promise<TaskRecord<JsonValue, JsonValue, JsonValue>[]> {
	const inspection = await chat.harness.inspect(context);
	return inspection.tasks.map((task) => task.record).filter((record) => record.kind === "pi.compaction");
}
