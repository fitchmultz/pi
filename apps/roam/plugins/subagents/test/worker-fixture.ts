// Shared worker fixture for the subagents plugin tests (`worker.test.ts`, `worker-reports.test.ts`).

import { fileURLToPath } from "node:url";
import type { AssistantMessage, FauxResponseFactory } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type JsonValue,
	type NativeWatchable,
	type PiRoamPrincipal,
	type Reference,
	until,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, INPUT_ENTRY, type InputAuthor, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import type { AgentKind, ConversationInfo } from "@earendil-works/pi-roam/v1/sessions";
import {
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import {
	type ConversationId,
	type EntryRecord,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, type SessionObjects, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { defined } from "../../../test/defined.ts";
import { asAgents } from "../../../test/sessions-server.ts";
import { eventually } from "../../../test/until.ts";
import { type SubagentAction, subagentTool } from "../names.ts";
import type { SubagentSources } from "../tasks.ts";
import { subagentTools } from "../tool.ts";

/** The subagents plugin's folder: its worker facet is the session's. */
export const SUBAGENTS: string = fileURLToPath(new URL("../", import.meta.url));

/** A rule of the routed model: a request whose last message's text matches answers so. */
export type Rule = readonly [
	RegExp,
	(options: Parameters<FauxResponseFactory>[1]) => AssistantMessage | Promise<AssistantMessage>,
];

/** An input entry paired with its author and extracted text. */
export type AuthoredInput = {
	readonly author: InputAuthor;
	readonly said: string;
};

/** A codemode tool result captured from `TestHarness.results()`. */
export type CodemodeResult = ReturnType<TestHarness["results"]>[number];

/** Shared server + harness helper bundle for subagents worker tests. */
export type SubagentsWorker = {
	readonly t: TestServer;
	readonly h: TestHarness;
	readonly routed: (rules: readonly Rule[], count?: number) => void;
	readonly entries: (conversation: ConversationId) => Promise<readonly EntryRecord[]>;
	readonly inputsBy: (conversation: ConversationId, kind: InputAuthor["kind"]) => Promise<readonly AuthoredInput[]>;
	readonly reportsOf: (conversation: ConversationKey) => Promise<readonly AuthoredInput[]>;
	readonly carriersDone: () => Promise<void>;
	readonly onA: <T>(
		fn: (a: Reference<(typeof AgentKind)["contract"]>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
	) => Promise<T>;
	readonly conversationsOnA: (archived: boolean) => Promise<readonly ConversationInfo[]>;
	readonly sources: () => Promise<SubagentSources>;
	readonly registry: () => Promise<ReadonlyMap<string, ConversationKey>>;
	readonly registeredKey: (name: string) => Promise<ConversationKey>;
	readonly lastCodemode: () => CodemodeResult;
	readonly waitForInbox: (conversation: ConversationId, fragment: string) => Promise<unknown>;
	readonly close: () => Promise<void>;
};

const STOPPED = { kind: "stopped" as const };

/** Inert watchable for tests that do not exercise `SessionObjects` hand-over. */
export const UNSET_GIVEN: NativeWatchable<SessionObjects | undefined> = {
	value: undefined,
	watch: async () => ({
		value: undefined,
		start: () => undefined,
		stop: async () => STOPPED,
		closed: Promise.resolve(STOPPED),
	}),
};

/** A model message calling `tool` with `args`. */
export function call(tool: string, args: { readonly [name: string]: JsonValue }): AssistantMessage {
	return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
}

/** A script calling subagent tool `action` with `args`, answering what it answers. */
export function script(action: SubagentAction, args: { readonly [name: string]: JsonValue }): string {
	return `return await tools.${subagentTool(action)}(${JSON.stringify(args)});`;
}

/** A model message running a script that calls subagent tool `action` with `args`. */
export function subagent(action: SubagentAction, args: { readonly [name: string]: JsonValue }): AssistantMessage {
	return call("codemode", { code: script(action, args) });
}

/** The subagent tool of `action` as the worker makes it from `made` (the session's objects, sources and carrier). */
export function toolOf(
	action: SubagentAction,
	...made: Parameters<typeof subagentTools>
): ReturnType<typeof subagentTools>[number] {
	return defined(
		subagentTools(...made).find(({ name }) => name === subagentTool(action)),
		`subagent tool ${action}`,
	);
}

/** A model message saying `text`. */
export function say(text: string): () => AssistantMessage {
	return () => fauxAssistantMessage([fauxText(text)]);
}

/** A one-shot promise gate resolved explicitly by a test. */
export type Gate = {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
};

/** Creates a one-shot promise gate. */
export function gate(): Gate {
	let resolve = (): void => undefined;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** A model request that answers only once it is stopped (its request's abort), resolving `asked` when it is made. */
export function hanging(
	asked?: Pick<Gate, "resolve">,
): (options: Parameters<FauxResponseFactory>[1]) => Promise<AssistantMessage> {
	return (options) => {
		asked?.resolve();
		return new Promise<AssistantMessage>((_resolve, reject) => {
			options?.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
		});
	};
}

/** Starts an isolated `TestServer` + `TestHarness` configured with the subagents worker facet. */
export async function startSubagentsWorker(): Promise<SubagentsWorker> {
	const t = await testServer({ plugins: [TEST_MODEL_PROVIDER] }, context);
	const h = await testHarness(t, { plugins: [SUBAGENTS], settings: "agent thing" }, context);

	const routed = (rules: readonly Rule[], count = 20): void => {
		const step: FauxResponseFactory = (request, options) => {
			const last = defined(
				request.messages.findLast((message) => message.role !== "system"),
				"non-system request message",
			);
			const content =
				typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
			const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
			const rule = rules.find(([pattern]) => pattern.test(text));
			if (rule === undefined) {
				return fauxAssistantMessage([fauxText("ok")]);
			}
			return rule[1](options);
		};
		h.respond(Array.from({ length: count }, () => step));
	};

	const entries = async (conversation: ConversationId): Promise<readonly EntryRecord[]> => {
		const harness = await h.harness(context);
		const found = defined(await harness.durable.conversation(conversation, context), `conversation ${conversation}`);
		const all: EntryRecord[] = [];
		let cursor: Parameters<typeof found.entries>[2];
		do {
			const page = await found.entries({ order: "ascending" }, 200, cursor, context);
			all.push(...page.items);
			cursor = page.next;
		} while (cursor !== undefined);
		return all;
	};

	const inputsBy = async (
		conversation: ConversationId,
		kind: InputAuthor["kind"],
	): Promise<readonly AuthoredInput[]> => {
		return (await entries(conversation)).flatMap((entry) => {
			const author = inputAuthor(entry);
			if (entry.kind !== INPUT_ENTRY || author?.kind !== kind) {
				return [];
			}
			const content = entry.model?.[0]?.content;
			const second = Array.isArray(content) ? content[1] : undefined;
			const said = second?.type === "text" ? second.text : "";
			return [{ author, said }];
		});
	};

	const reportsOf = async (conversation: ConversationKey): Promise<readonly AuthoredInput[]> => {
		return (await inputsBy(ROOT_CONVERSATION_ID, "subagent")).filter(
			({ author }) => author.kind === "subagent" && author.conversation === conversation,
		);
	};

	const carriersDone = async (): Promise<void> => {
		const harness = await h.harness(context);
		await eventually(
			() =>
				harness.durable.commit(
					async (tx) =>
						(await tx.scanTasks({ kind: "pi.subagents.reporter" }, 100)).items
							.filter(({ state }) => state.status !== "terminal")
							.map(({ state }) => state),
					context,
				),
			(live) => live.length === 0,
		);
	};

	const onA = <T>(
		fn: (a: Reference<(typeof AgentKind)["contract"]>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
	): Promise<T> => asAgents(t.host, h.session, fn, context);

	const conversationsOnA = (archived: boolean): Promise<readonly ConversationInfo[]> =>
		onA(
			async (a, ctx): Promise<readonly ConversationInfo[]> =>
				archived
					? (await until(a.archivedSubagents, () => true, ctx)).rows
					: (await until(a.conversations, () => true, ctx)).rows,
		);

	const sources = async (): Promise<SubagentSources> => {
		const settings = await h.host.registry(SessionSettings, context);
		const harness = await h.host.registry(SessionHarness, context);
		return { settings, harness, given: UNSET_GIVEN };
	};

	const registry = async (): Promise<ReadonlyMap<string, ConversationKey>> => {
		const rows = await onA(async (a, ctx) => (await until(a.settings, () => true, ctx)).rows);
		return new Map(
			rows.flatMap(({ name, conversation }) => (name === undefined ? [] : [[name, conversation] as const])),
		);
	};

	const registeredKey = async (name: string): Promise<ConversationKey> => {
		const found = await eventually(registry, (rows) => rows.has(name));
		return defined(found.get(name), `subagent ${name}`);
	};

	const lastCodemode = (): CodemodeResult =>
		defined(
			h.results().findLast(({ tool }) => tool === "codemode"),
			"codemode result",
		);

	const waitForInbox = async (conversation: ConversationId, fragment: string): Promise<unknown> => {
		const open = await h.harness(context);
		return eventually(
			() => open.durable.snapshot(InboxDoc, conversation, context),
			(inbox) => JSON.stringify(inbox).includes(fragment),
		);
	};

	const close = async (): Promise<void> => {
		try {
			await h.close(context);
		} finally {
			await t.close(context);
		}
	};

	return {
		t,
		h,
		routed,
		entries,
		inputsBy,
		reportsOf,
		carriersDone,
		onA,
		conversationsOnA,
		sources,
		registry,
		registeredKey,
		lastCodemode,
		waitForInbox,
		close,
	};
}
