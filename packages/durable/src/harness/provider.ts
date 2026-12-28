import type { Context } from "@earendil-works/chord/context";
import type { Api, Message, Model, PersistentOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { OPENAI_PERSISTENT_BUDGET_MS, persistentHistory } from "@earendil-works/pi-ai/utils/model-operations";
import { uuidv7 } from "@earendil-works/pi-ai/utils/uuid";
import { defineDoc } from "../documents.ts";
import type { PersistedMessage } from "../media/content.ts";
import type { TaskRuntime } from "../types.ts";
import { applyClock } from "./prompt.ts";
import type { Agent, PersistentReasoningState, ReasoningPersistence } from "./types.ts";

/**
 * Only the stable model identity and clock survive a restart, never resolved credentials. An unset configured
 * persistence continues history that is already hosted; an explicit `standard` refuses it.
 */
export function persistentPin(
	agent: Agent,
	model: Model<Api>,
	messages: readonly PersistedMessage[],
	now: number,
	configuredPersistence: ReasoningPersistence | undefined,
): PersistentReasoningState | "hosted-required" | undefined {
	const provider = model.underlyingProvider ?? model.provider;
	const hosted = agent.hostedPersistentModels.some(
		(m) => m.provider === provider && m.model === model.id && m.api === model.api,
	);
	const history = hosted ? "hosted" : persistentHistory({ ...model, provider }, messages);
	if (agent.persistence !== "persistent") {
		if (history !== "hosted") return undefined;
		if (configuredPersistence === "standard") return "hosted-required";
	}
	const previous = agent.persistentReasoning;
	const pinned = previous?.provider === model.provider && previous.model === model.id ? previous : undefined;
	const clock =
		model.api === "openai-codex-responses" || history === "fixed"
			? "client"
			: history === "hosted"
				? "hosted"
				: (pinned?.clock ?? "hosted");
	const startedAt = pinned?.renewal?.requestedAt ?? pinned?.startedAt ?? now;
	return {
		...pinned,
		provider: model.provider,
		model: model.id,
		thinkingLevel: agent.thinkingLevel,
		clock,
		startedAt,
		deadlineAt: pinned?.renewal
			? startedAt + OPENAI_PERSISTENT_BUDGET_MS
			: (pinned?.deadlineAt ?? startedAt + OPENAI_PERSISTENT_BUDGET_MS),
	};
}

/** The effective auth route is known only inside the adapter. Never persist this closure. */
export function preparePersistent(model: Model<Api>, pin: PersistentReasoningState, agent: Agent): PersistentOptions {
	let projected: Message[] | undefined;
	let original: Message[] | undefined;
	return {
		persistent: true,
		renewPersistentDeadline: !!pin.renewal,
		preparePersistent(signIn: boolean, transcript: TranscriptContext) {
			const provider = model.underlyingProvider ?? model.provider;
			if (transcript.messages === projected && original) transcript.messages = original;
			original = transcript.messages;
			const hosted = agent.hostedPersistentModels.some(
				(m) => m.provider === provider && m.model === model.id && m.api === model.api,
			);
			const client =
				signIn ||
				model.api === "openai-codex-responses" ||
				(!hosted && persistentHistory({ ...model, provider }, transcript.messages) === "fixed");
			pin.clock = client ? "client" : "hosted";
			applyClock(transcript, pin, agent.hostedPersistentModels);
			projected = transcript.messages;
			return !client && !!pin.renewal;
		},
	};
}

/** Stable provider-facing identity of one conversation. */
export type ProviderState = {
	sessionId: string;
	cacheSessionId?: string;
	connectionKey?: string;
};

/** Built-in provider state; every fork starts with a fresh identity instead of copying its parent. */
export const ProviderDoc = defineDoc<ProviderState>({
	kind: "pi.provider",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ sessionId: uuidv7() }),
	checkpointWhen: () => true,
});

/** Provider session IDs used by each task runtime's Harness. */
export const providerSessionsByRuntime = new WeakMap<object, Set<string>>();

// Task runtimes within one Harness share its set. A shared cache identity (or an
// explicitly shared connection) belongs to all using harnesses until the last closes.
const owners = new Map<string, number>();

export function releaseProviderSession(id: string): boolean {
	const remaining = (owners.get(id) ?? 1) - 1;
	if (remaining > 0) {
		owners.set(id, remaining);
		return false;
	}
	owners.delete(id);
	return true;
}

/**
 * Return and record the persisted provider identity without writing in the normal path. A legacy conversation without
 * `pi.provider` gets one migration commit whose `tx.doc()` runs `initial()` before the provider request starts.
 */
export async function providerIdentity<I, S, R, H extends object>(
	runtime: TaskRuntime<I, S, R, H>,
	context: Context,
	purpose: "conversation" | "compaction" = "conversation",
): Promise<{ sessionId: string; connectionKey: string; conversationId: string }> {
	const existing = await runtime.snapshot(ProviderDoc, runtime.conversationId, context);
	let sessionId = existing?.sessionId;
	if (sessionId === undefined) {
		await runtime.commit(async (tx) => {
			sessionId = (await tx.doc(ProviderDoc, runtime.conversationId)).sessionId;
			return undefined;
		}, context);
		if (sessionId === undefined) throw new Error(`Conversation ${runtime.conversationId} has no provider session ID`);
	}
	const conversationKey = existing?.connectionKey ?? sessionId;
	const connectionKey = purpose === "compaction" ? `compaction:${conversationKey}` : conversationKey;
	const sessions = providerSessionsByRuntime.get(runtime)!;
	for (const id of [connectionKey, existing?.cacheSessionId ?? sessionId]) {
		if (sessions.has(id)) continue;
		sessions.add(id);
		owners.set(id, (owners.get(id) ?? 0) + 1);
	}
	return {
		sessionId: existing?.cacheSessionId ?? sessionId,
		connectionKey,
		conversationId: String(runtime.conversationId),
	};
}
