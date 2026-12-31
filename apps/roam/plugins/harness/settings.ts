// The session's settings in Durable (target §9): makes each conversation's agent match the `SessionSettings` row.
// The row is the desired state, each conversation's agent in Durable the applied one; `configure` applies from the next
// request, also in a run under way. A new top-level conversation takes the session's model as it is then; a task-owned
// one keeps the copy of its owner's agent Durable made, a fork its parent's. The session's model and location are the
// main conversation's (the settings' `main`).
//
// Each follow reconciles against what Durable holds, not against an earlier row, in one commit; Durable records nothing
// for a value it holds already. A model is written only once the composed models have it: Durable doesn't wait for a
// model it doesn't know, it ends the run `no_model`. Until then the conversation keeps its model and the next follow on
// new models looks again; only a new conversation's (not the root's) model waits in memory. The commit ends by checking
// that its settings and models are still the latest, so a superseded follow writes nothing. Readiness waits until a
// follow committed with the current pair (`applied`), so a submit runs on them; submits and resumes configure nothing.
//
// A conversation works at its own location, else its owner's, else the session's, as the settings are at each call
// for its environment (Durable's `env`: each tool call, each request's sections): a move, by a person or by the agent,
// applies from the next request or tool call, also in a run under way; a call already running keeps the environment
// it got.

import type { Registry, RegistrySnapshot } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/pi-roam/v1";
import {
	type AgentChange,
	AgentDoc,
	type AgentState,
	type Api,
	type CompactionPolicy,
	type ConversationId,
	type ConversationRecord,
	type Cursor,
	configure,
	DEFAULT_COMPACTION_POLICY,
	defineDoc,
	type Extension,
	type Harness,
	type Model,
	type Models,
	ROOT_CONVERSATION_ID,
	resolveCompactionPolicy,
	supportsPersistentMode,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import {
	type ConversationKey,
	conversationId,
	conversationKey,
	type Location,
	type ModelChoice,
	type ReasoningPersistence,
	sameModelChoice,
	type ToolsAllowlist,
	validateMaxTurns,
} from "./contract.ts";
import type { KnownSettings, RunAgentSettings, RunSettings, SessionSettings } from "./contract.worker.ts";
import { isReplyExtension, replyExtension } from "./reply.ts";
import { allowedTools, deferredForModel } from "./tool-allowlist.ts";
import { Completion } from "./waits.ts";

/**
 * What the settings need of the harness: the current settings, the models (what they offer), the tools installed now
 * (a subagent's allowlist is made of them) with code mode's extension, Durable once open.
 */
export type SettingsSources = {
	readonly settings: () => KnownSettings | undefined | null;
	readonly run?: () => RunSettings;
	readonly models: () => Models;
	readonly installed: () => RegistrySnapshot;
	readonly codemode: () => Extension;
	readonly toolSearch?: Extension;
	/** Durable's registry, where the one-shot subagents' reply extensions are installed (`reply.ts`). */
	readonly registry: Registry;
	readonly durable: () => Harness;
};

/**
 * Resolves the effective `CompactionPolicy` for an agent from Roam's composed `RunSettings` and the conversation's
 * stored `model` and `compaction` overrides, using Durable's single `resolveCompactionPolicy` implementation.
 */
export function resolvedCompactionPolicy(
	run: RunSettings | undefined,
	agent: Pick<AgentState, "model" | "compaction">,
	snapshot?: Parameters<typeof resolveCompactionPolicy>[2],
): CompactionPolicy {
	return resolveCompactionPolicy(
		{ compaction: { ...DEFAULT_COMPACTION_POLICY, ...run?.compaction } },
		agent,
		snapshot,
	);
}

/** Where each conversation works now, by conversation key (the harness's `locations`); JSON, as a watchable's value. */
export type Locations = Readonly<Record<ConversationKey, Location>>;

/** One conversation's own choices, as the settings give them. */
type Own = NonNullable<ReturnType<KnownSettings["conversations"]["get"]>>;

/**
 * Per-conversation provenance for explicit `persistence` / `renewPersistentDeadline` chosen at creation (e.g. a
 * top-level conversation created from a session `model` that carried explicit persistence settings). Survives worker
 * restarts and later mutations of the session's `model`, and is copied on fork (`asOf`).
 */
type ExplicitPersistenceState = {
	persistence?: ReasoningPersistence;
	renewPersistentDeadline?: boolean;
};

const ExplicitPersistenceDoc = defineDoc<ExplicitPersistenceState>({
	kind: "pi.roam.harness.explicit-persistence",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/** The settings, the models and the installed tools one follow reconciles from. */
type Pair = {
	readonly settings: KnownSettings | null;
	readonly run: RunSettings | undefined;
	readonly models: Models;
	readonly installed: RegistrySnapshot;
};

/**
 * What the last finished follow reconciled from: its settings and models, and its registry state held weakly, compared
 * by identity (a state collected is no longer the registry's); a state kept would keep every extension it had, also
 * those replaced since (a plugin's old code, after an apply of it).
 */
type Done = {
	readonly settings: KnownSettings | null;
	readonly run: RunSettings | undefined;
	readonly models: Models;
	readonly installed: WeakRef<RegistrySnapshot>;
};

/**
 * Thrown at the end of a follow's commit whose settings or models are no longer the latest, so Durable discards the
 * writes it staged (a commit that returns publishes them); the follow catches it as superseded.
 */
const SUPERSEDED = new Error("superseded: the settings or the models changed during the follow");

/** A registry state's base selections: with code mode, and without. */
type Selections = { readonly on: readonly Extension[]; readonly off: readonly Extension[] };

/** No conversation entries (no settings, or none given). */
const NO_ENTRIES: KnownSettings["conversations"] = new Map();

/** The session's settings as its conversations use them. */
export class ConversationSettings {
	readonly #sources: SettingsSources;
	/**
	 * The models new top-level conversations were made with while the models didn't have them, by conversation (in
	 * memory only: nothing in Durable or the row says what such a conversation waits for).
	 */
	readonly #waiting = new Map<ConversationId, ModelChoice>();
	/** The settings and models of the last follow that committed with them still the latest (`undefined`: none yet). */
	#done: Done | undefined;
	/** Completes when the follow under way or next ends (a new one per follow). */
	#round = new Completion();
	/** The reply extensions installed, by conversation. */
	readonly #replies = new Map<ConversationKey, Extension>();
	/** Whether the follower installs or uninstalls reply extensions now (registry changes of its own: `installing`). */
	#installing = false;
	/** The conversations' entries the reply extensions were last installed from. */
	#repliesFrom: KnownSettings["conversations"] | undefined;
	/**
	 * The base selections made from each registry state, with code mode and without, while that state lives: one kept
	 * past the registry's next state would keep its extensions, also those replaced since (a plugin's old code, after an
	 * apply of it).
	 */
	readonly #selected = new WeakMap<RegistrySnapshot, Selections>();

	/** The settings of `sources`. */
	constructor(sources: SettingsSources) {
		this.#sources = sources;
	}

	/**
	 * Durable's `conversationCreated`: a new top-level conversation (no owner, not a fork) gets the session's model as
	 * the settings give it now (none while they are not known; waiting, if the models don't have it yet); a subagent
	 * keeps the copy of its owner's agent Durable made, a fork its parent's.
	 */
	created = async (tx: Tx, record: ConversationRecord): Promise<void> => {
		if (record.owner !== undefined || record.parent !== undefined) return;
		const settings = this.#sources.settings();
		const runAgent = this.#sources.run?.().agent;
		const defaultMaxTurns = defaultMaxTurnsOf(settings, runAgent);
		const model = settings?.model;
		if (settings === undefined || settings === null || model === undefined || model === null) {
			if (defaultMaxTurns !== undefined) await configure(tx, record.id, { maxTurns: defaultMaxTurns });
			return;
		}
		// A creation that rolls back leaves a choice for no conversation, dropped by the follow that finds its model. The
		// main conversation waits for nothing of its own: while it has no model, each follow gives it the session's model
		// as it is then.
		const offered = this.#modelOf(model, this.#sources.models());
		if (offered !== undefined) {
			await configure(tx, record.id, {
				...changeOf(model, runAgent, offered),
				...(defaultMaxTurns === undefined ? {} : { maxTurns: defaultMaxTurns }),
			});
			if (model.persistence !== undefined || model.renewPersistentDeadline !== undefined) {
				await writeExplicitPersistence(tx, record.id, {
					...(model.persistence === undefined ? {} : { persistence: model.persistence }),
					...(model.renewPersistentDeadline === undefined
						? {}
						: { renewPersistentDeadline: model.renewPersistentDeadline }),
				});
			}
		} else {
			if (record.id !== conversationId(settings.main)) this.#waiting.set(record.id, model);
			if (defaultMaxTurns !== undefined) await configure(tx, record.id, { maxTurns: defaultMaxTurns });
		}
	};

	/**
	 * Makes Durable's agents match the current settings and models, in one commit (the harness calls it on each change
	 * of either, one call at a time): each entry's own model if the models have it and its compaction (an object set, an
	 * explicit `null` cleared, an absent one left: a fork's or a subagent's may be inherited; a model none or absent
	 * leaves the agent's); the session's model into the main conversation (the settings') when it has neither its own
	 * nor any; each waiting model a new conversation was made with, once offered, into one that still has none. The
	 * commit ends by checking that the settings and models are still the ones the call started from; else Durable
	 * discards what it staged and the call ends unfinished (the change makes the next call). The entries are skipped
	 * when they and the models are those of the last finished call, which made Durable match them.
	 */
	async follow(context: Context): Promise<void> {
		const settings = this.#sources.settings();
		if (settings === undefined) return;
		// The reply extensions the settings ask for are installed first, so the commit can select them.
		this.#installReplies(settings);
		const from: Pair = {
			settings,
			run: this.#sources.run?.(),
			models: this.#sources.models(),
			installed: this.#sources.installed(),
		};
		const conversations = settings?.conversations ?? NO_ENTRIES;
		const done = this.#done;
		const runAgentChanged = !sameRunAgent(done?.run?.agent, from.run?.agent);
		const sessionMaxTurnsChanged = done?.settings?.maxTurns !== from.settings?.maxTurns;
		const entries =
			done !== undefined &&
			conversations === (done.settings?.conversations ?? NO_ENTRIES) &&
			from.models === done.models &&
			!runAgentChanged &&
			!sessionMaxTurnsChanged &&
			(from.installed === done.installed.deref() || !this.allowlists())
				? NO_ENTRIES
				: conversations;
		const waiting = [...this.#waiting];
		try {
			await this.#sources.durable().commit((tx) => this.#reconcile(tx, from, entries, waiting, done), context);
		} catch (error) {
			// Superseded: nothing written, and the change made the next follow.
			if (error === SUPERSEDED) return;
			throw error;
		}
		// A waiting model is done with once written (or its conversation gone, or its agent given one), or once the
		// conversation has an own model.
		for (const [id, choice] of waiting)
			if (ownChoice(conversations, id) !== undefined || this.#offered(choice, from.models)) this.#waiting.delete(id);
		this.#done = {
			settings: from.settings,
			run: from.run,
			models: from.models,
			installed: new WeakRef(from.installed),
		};
		const round = this.#round;
		this.#round = new Completion();
		round.complete();
	}

	/**
	 * A follow's commit in `tx`: stages what each conversation wants of `from` (its `entries`, the root, the `waiting`
	 * models new conversations were made with, the main conversation) against what its agent holds; once all is staged,
	 * throws `SUPERSEDED` if `from` is no longer the latest.
	 */
	async #reconcile(
		tx: Tx,
		from: Pair,
		entries: KnownSettings["conversations"],
		waiting: readonly (readonly [ConversationId, ModelChoice])[],
		done: Done | undefined,
	): Promise<void> {
		const conversations = from.settings?.conversations ?? NO_ENTRIES;
		const runAgent = from.run?.agent;
		const prevRunAgent = done?.run?.agent;
		const defaultMaxTurns = defaultMaxTurnsOf(from.settings, runAgent);
		const hadDefaultMaxTurns = defaultMaxTurnsOf(done?.settings, prevRunAgent) !== undefined;
		const defaultMaxTurnsActive =
			done === undefined || defaultMaxTurns !== undefined || from.settings?.maxTurns === null || hadDefaultMaxTurns;
		const runPersistenceActive =
			done === undefined || runAgent?.persistence !== undefined || prevRunAgent?.persistence !== undefined;
		const runRenewActive =
			done === undefined ||
			runAgent?.renewPersistentDeadline !== undefined ||
			prevRunAgent?.renewPersistentDeadline !== undefined;
		const changes: (readonly [ConversationId, AgentChange])[] = [];
		const staged = new Map<ConversationId, AgentChange>();
		const explicitWrites: (readonly [ConversationId, ExplicitPersistenceState])[] = [];
		const handled = new Set<ConversationId>();
		const deferredInherited: (readonly [ConversationKey, ConversationId, Own, boolean])[] = [];
		const stage = (id: ConversationId, change: AgentChange): void => {
			changes.push([id, change]);
			const prev = staged.get(id);
			staged.set(id, prev === undefined ? change : { ...prev, ...change });
		};
		for (const [key, own] of entries) {
			const id = conversationId(key);
			const record = await tx.conversation(id);
			if (record === undefined) continue;
			handled.add(id);
			// A subagent's row naming no model (`null`: main had none to copy) is resolved after owners in Phase 2 so it
			// inherits its owner's freshly reconciled model, persistence, and renewal settings in the same pass.
			if (own.model === null) {
				deferredInherited.push([key, id, own, copiedAgent(record)]);
				continue;
			}
			const clearing = own.persistence === null || own.renewPersistentDeadline === null;
			const doc =
				defaultMaxTurnsActive || own.maxTurns === undefined || runPersistenceActive || runRenewActive || clearing
					? await tx.doc(AgentDoc, id)
					: undefined;
			// A conversation Durable copied from an owner or parent keeps the copied agent state.
			const copied = copiedAgent(record);
			const explicit =
				!copied && own.model === undefined && (runPersistenceActive || runRenewActive || clearing)
					? await tx.doc(ExplicitPersistenceDoc, id)
					: undefined;
			const change = this.#wanted(
				key,
				own,
				from,
				undefined,
				defaultMaxTurns,
				copied,
				runPersistenceActive,
				runRenewActive,
				doc,
				explicit,
			);
			if (change !== undefined) stage(id, change);
			if (own.model !== undefined && this.#modelOf(own.model, from.models) !== undefined) {
				// The model choice survives a later clear of the conversation's independent overrides.
				explicitWrites.push([id, own.model]);
			}
		}
		const model = from.settings?.model ?? undefined;
		// The session's model goes into the main conversation: only with settings (`model` is theirs).
		const mainKey = from.settings === null ? undefined : from.settings.main;
		const main = mainKey === undefined ? undefined : conversationId(mainKey);
		const mainOwn = mainKey === undefined ? undefined : conversations.get(mainKey);
		const mainWalked = mainKey !== undefined && entries.has(mainKey);
		if (main !== undefined && (await tx.conversation(main)) !== undefined) {
			handled.add(main);
			const offeredMain = model === undefined ? undefined : this.#modelOf(model, from.models);
			const doc = await tx.doc(AgentDoc, main);
			const explicit =
				runPersistenceActive || runRenewActive ? await tx.doc(ExplicitPersistenceDoc, main) : undefined;
			const needsModel =
				model !== undefined &&
				ownChoice(conversations, main) === undefined &&
				offeredMain !== undefined &&
				doc.model === undefined;
			const hasExplicitPersistence =
				mainOwn?.persistence !== undefined ||
				mainOwn?.model?.persistence !== undefined ||
				model?.persistence !== undefined ||
				explicit?.persistence !== undefined;
			const hasExplicitRenew =
				mainOwn?.renewPersistentDeadline !== undefined ||
				mainOwn?.model?.renewPersistentDeadline !== undefined ||
				model?.renewPersistentDeadline !== undefined ||
				explicit?.renewPersistentDeadline !== undefined;
			const checkRunPersistence = !mainWalked && !needsModel && !hasExplicitPersistence && runPersistenceActive;
			const checkRunRenew = !mainWalked && !needsModel && !hasExplicitRenew && runRenewActive;
			const currentModel =
				doc.model === undefined ? undefined : from.models.getModel(doc.model.provider, doc.model.modelId);
			const wantedPersistence = checkRunPersistence
				? resolvePersistence(undefined, runAgent?.persistence, currentModel)
				: undefined;
			const needsRunPersistence = checkRunPersistence && doc.persistence !== wantedPersistence;
			const wantedRenew = checkRunRenew ? runAgent?.renewPersistentDeadline : undefined;
			const needsRunRenew = checkRunRenew && doc.renewPersistentDeadline !== wantedRenew;
			const needsMaxTurns =
				!mainWalked &&
				mainOwn?.maxTurns === undefined &&
				defaultMaxTurnsActive &&
				(defaultMaxTurns !== undefined ? doc.maxTurns !== defaultMaxTurns : doc.maxTurns !== undefined);
			if (needsModel || needsRunPersistence || needsRunRenew || needsMaxTurns) {
				stage(main, {
					...(needsModel ? changeOf(model, runAgent, offeredMain) : {}),
					...(needsRunPersistence ? { persistence: wantedPersistence ?? null } : {}),
					...(needsRunRenew ? { renewPersistentDeadline: wantedRenew ?? null } : {}),
					...(needsMaxTurns ? { maxTurns: defaultMaxTurns ?? null } : {}),
				});
				if (needsModel && (model.persistence !== undefined || model.renewPersistentDeadline !== undefined)) {
					explicitWrites.push([
						main,
						{
							...(model.persistence === undefined ? {} : { persistence: model.persistence }),
							...(model.renewPersistentDeadline === undefined
								? {}
								: { renewPersistentDeadline: model.renewPersistentDeadline }),
						},
					]);
				}
			}
		}
		if (defaultMaxTurnsActive || runPersistenceActive || runRenewActive) {
			for (let cursor: Cursor | undefined; ; ) {
				const page = await tx.scanConversations({}, 100, cursor);
				for (const record of page.items) {
					if (handled.has(record.id)) continue;
					const own = conversations.get(conversationKey(record.id));
					if (own?.model === null && record.owner !== undefined) {
						deferredInherited.push([conversationKey(record.id), record.id, own, copiedAgent(record)]);
						continue;
					}
					const copied = copiedAgent(record);
					const checkMaxTurns = !copied && own?.maxTurns === undefined && defaultMaxTurnsActive;
					const explicit =
						!copied && (runPersistenceActive || runRenewActive)
							? await tx.doc(ExplicitPersistenceDoc, record.id)
							: undefined;
					const hasExplicitPersistence =
						own?.persistence !== undefined ||
						own?.model?.persistence !== undefined ||
						explicit?.persistence !== undefined;
					const hasExplicitRenew =
						own?.renewPersistentDeadline !== undefined ||
						own?.model?.renewPersistentDeadline !== undefined ||
						explicit?.renewPersistentDeadline !== undefined;
					const checkRunPersistence = !copied && !hasExplicitPersistence && runPersistenceActive;
					const checkRunRenew = !copied && !hasExplicitRenew && runRenewActive;
					if (!checkMaxTurns && !checkRunPersistence && !checkRunRenew) continue;
					const doc = await tx.doc(AgentDoc, record.id);
					const needsMaxTurns =
						checkMaxTurns &&
						(defaultMaxTurns !== undefined ? doc.maxTurns !== defaultMaxTurns : doc.maxTurns !== undefined);
					const currentModel =
						doc.model === undefined ? undefined : from.models.getModel(doc.model.provider, doc.model.modelId);
					const wantedPersistence = checkRunPersistence
						? resolvePersistence(undefined, runAgent?.persistence, currentModel)
						: undefined;
					const needsRunPersistence = checkRunPersistence && doc.persistence !== wantedPersistence;
					const wantedRenew = checkRunRenew ? runAgent?.renewPersistentDeadline : undefined;
					const needsRunRenew = checkRunRenew && doc.renewPersistentDeadline !== wantedRenew;
					if (!needsMaxTurns && !needsRunPersistence && !needsRunRenew) continue;
					stage(record.id, {
						...(needsRunPersistence ? { persistence: wantedPersistence ?? null } : {}),
						...(needsRunRenew ? { renewPersistentDeadline: wantedRenew ?? null } : {}),
						...(needsMaxTurns ? { maxTurns: defaultMaxTurns ?? null } : {}),
					});
				}
				if (page.next === undefined) break;
				cursor = page.next;
			}
		}
		for (const [id, choice] of waiting) {
			const offered = this.#modelOf(choice, from.models);
			if (ownChoice(conversations, id) === undefined && offered !== undefined && (await withoutModel(tx, id))) {
				changes.push([id, changeOf(choice, runAgent, offered)]);
				staged.set(id, changes.at(-1)![1]);
				if (choice.persistence !== undefined || choice.renewPersistentDeadline !== undefined) {
					explicitWrites.push([
						id,
						{
							...(choice.persistence === undefined ? {} : { persistence: choice.persistence }),
							...(choice.renewPersistentDeadline === undefined
								? {}
								: { renewPersistentDeadline: choice.renewPersistentDeadline }),
						},
					]);
				}
			}
		}
		// Phase 2: resolve `model: null` subagents in owner-before-child order against staged owner values.
		if (deferredInherited.length > 0) {
			const ownerModel = (t: Tx, conversation: ConversationId) => ownerModelFrom(t, conversation, staged);
			const deferredById = new Map(deferredInherited.map((item) => [item[1], item]));
			const resolved = new Set<ConversationId>();
			const resolveDeferred = async (
				item: readonly [ConversationKey, ConversationId, Own, boolean],
			): Promise<void> => {
				const [key, id, own, copied] = item;
				if (resolved.has(id)) return;
				resolved.add(id);
				const owner = (await tx.conversation(id))?.owner?.conversationId;
				if (owner !== undefined) {
					const ownerItem = deferredById.get(owner);
					if (ownerItem !== undefined) await resolveDeferred(ownerItem);
				}
				const inherited = own.model === null ? await ownerModel(tx, id) : undefined;
				const doc =
					defaultMaxTurnsActive || own.maxTurns === undefined || runPersistenceActive || runRenewActive
						? await tx.doc(AgentDoc, id)
						: undefined;
				const change = this.#wanted(
					key,
					own,
					from,
					inherited,
					defaultMaxTurns,
					copied,
					runPersistenceActive,
					runRenewActive,
					doc,
					undefined,
				);
				if (change !== undefined) stage(id, change);
			};
			for (const item of deferredInherited) await resolveDeferred(item);
		}
		for (const [id, state] of explicitWrites) await writeExplicitPersistence(tx, id, state);
		for (const [id, change] of changes) await configure(tx, id, change, from.models);
		// The last step, once every write is staged: nothing that changed while it read, queued or staged lets an older
		// pair through (a commit that returns publishes what it staged; one that throws, nothing).
		if (
			this.#sources.settings() !== from.settings ||
			this.#sources.models() !== from.models ||
			this.#sources.run?.() !== from.run
		)
			throw SUPERSEDED;
	}

	/**
	 * Resolves the effective `CompactionPolicy` for `conversation` from Durable's resolved agent (including any active
	 * pinned policy snapshot).
	 */
	async compactionPolicy(conversation: ConversationId, context: Context): Promise<CompactionPolicy | undefined> {
		const handle = await this.#sources.durable().conversation(conversation, context);
		return handle === undefined ? undefined : (await handle.agent(context)).policy;
	}

	/**
	 * Resolves once a follow committed with the current settings and models still the latest (known settings:
	 * `undefined` waits, `null` doesn't), so Durable matches them (a model a new conversation waits for since is one
	 * they don't have); rejects when `context` is cancelled (the caller leaves the wait). For the harness's readiness
	 * (each resume and submit): no lookup unless waiting for a specific pick. The previous settings can still be
	 * current here after the server accepted a pick, and a follow can commit without an unavailable model.
	 */
	async applied(context: Context, conversation?: ConversationKey, expectedModel?: ModelChoice): Promise<void> {
		for (;;) {
			if (this.#upToDate()) {
				if (expectedModel === undefined) return;
				const { settings, models } = this.#done!;
				if (
					settings !== null &&
					sameModelChoice(settings.conversations.get(conversation ?? settings.main)?.model, expectedModel) &&
					this.#offered(expectedModel, models)
				)
					return;
			}
			await this.#round.wait(context);
		}
	}

	/** The choice owed to an agent without an own or saved model, pending availability. */
	modelForUnsetAgent(conversation: ConversationKey): ModelChoice | undefined {
		const settings = this.#sources.settings();
		if (conversation === settings?.main) return settings.model ?? undefined;
		return this.#waiting.get(conversationId(conversation));
	}

	/**
	 * Where `conversation` wants to work: its own location, else its owner conversation's, else the session's (a
	 * top-level conversation's: the main one's, and a tree's other branches'); `undefined`: nowhere.
	 */
	location = async (conversation: ConversationId, context: Context): Promise<Location | undefined> => {
		const settings = this.#sources.settings();
		const own = settings?.conversations.get(conversationKey(conversation));
		if (own?.location !== undefined) return own.location ?? undefined;
		// The owner read from the conversation's record each time (nothing kept per conversation); Durable's root never
		// has one (whether or not it is main).
		const owner =
			conversation === ROOT_CONVERSATION_ID
				? undefined
				: (await this.#sources.durable().commit((tx) => tx.conversation(conversation), context))?.owner
						?.conversationId;
		if (owner !== undefined) return this.location(owner, context);
		return settings?.location ?? undefined;
	};

	/**
	 * What conversation `key`'s own choices `own` want of its agent with `from`'s models and installed tools: its
	 * model if they have it (with its thinking level; cleared, its owner's agent's model, `inherited`), its compaction
	 * if given (`null`: cleared, back to the run settings), a subagent's tools allowlist as Durable's filter
	 * (`allowlistOf`, `allowedTools`: none given, every tool but the main conversation's own), and its extension
	 * selection when it has an allowlist or a reply: its reply extension added, code mode's left out for an empty
	 * allowlist; `undefined`: nothing.
	 */
	#wanted(
		key: ConversationKey,
		own: Own,
		from: Pair,
		inherited: AgentChange | undefined,
		defaultMaxTurns: number | undefined,
		copied: boolean,
		runPersistenceActive: boolean,
		runRenewActive: boolean,
		doc: Readonly<AgentState> | undefined,
		explicit: Readonly<ExplicitPersistenceState> | undefined,
	): AgentChange | undefined {
		const model = own.model ?? undefined;
		const resolvedModel = model === undefined ? undefined : this.#modelOf(model, from.models);
		const offered = model !== undefined && resolvedModel !== undefined;
		const codemode = this.#sources.codemode();
		const allowlist = allowlistOf(own);
		const allowed =
			allowlist === undefined
				? undefined
				: allowedTools(allowlist, from.installed, codemode, this.#sources.toolSearch);
		const reply = this.#replies.get(key);
		const runAgent = from.run?.agent;
		const maxTurns =
			own.maxTurns === undefined
				? copied || doc?.maxTurns === defaultMaxTurns
					? undefined
					: (defaultMaxTurns ?? null)
				: own.maxTurns === null
					? (defaultMaxTurns ?? null)
					: validMaxTurnsOrNull(own.maxTurns);
		const currentModel =
			resolvedModel ??
			(doc?.model === undefined ? undefined : from.models.getModel(doc.model.provider, doc.model.modelId));
		const isMain = from.settings !== null && key === from.settings?.main;
		const base = offered ? changeOf(model, runAgent, resolvedModel) : inherited;
		const storedPersistence = explicit?.persistence ?? (isMain ? from.settings?.model?.persistence : undefined);
		const storedRenew =
			explicit?.renewPersistentDeadline ?? (isMain ? from.settings?.model?.renewPersistentDeadline : undefined);
		const wantedPersistence = resolvePersistence(storedPersistence, runAgent?.persistence, currentModel);
		const wantedRenew = storedRenew ?? runAgent?.renewPersistentDeadline;
		// A cleared override reveals the selected or inherited model change. With no model change, restore its saved defaults.
		const persistence =
			own.persistence ??
			(base === undefined &&
			(own.persistence === null ||
				(own.model?.persistence === undefined &&
					storedPersistence === undefined &&
					!copied &&
					runPersistenceActive &&
					doc?.persistence !== wantedPersistence))
				? (wantedPersistence ?? null)
				: undefined);
		const renewPersistentDeadline =
			own.renewPersistentDeadline ??
			(base === undefined &&
			(own.renewPersistentDeadline === null ||
				(own.model?.renewPersistentDeadline === undefined &&
					storedRenew === undefined &&
					!copied &&
					runRenewActive &&
					doc?.renewPersistentDeadline !== wantedRenew))
				? (wantedRenew ?? null)
				: undefined);
		if (
			base === undefined &&
			own.compaction === undefined &&
			persistence === undefined &&
			renewPersistentDeadline === undefined &&
			maxTurns === undefined &&
			allowed === undefined &&
			reply === undefined
		)
			return undefined;
		const remove = allowed?.codemode === false ? [codemode] : undefined;
		const add = reply === undefined ? undefined : [reply];
		return {
			...base,
			...(persistence === undefined ? {} : { persistence }),
			...(renewPersistentDeadline === undefined ? {} : { renewPersistentDeadline }),
			...(own.compaction === undefined ? {} : { compaction: own.compaction }),
			...(maxTurns === undefined ? {} : { maxTurns }),
			...(allowed === undefined ? {} : { tools: allowed.tools }),
			...(allowed === undefined && reply === undefined
				? {}
				: { extensions: add === undefined && remove === undefined ? null : { add, remove } }),
		};
	}

	/**
	 * Installs a reply extension for each one-shot subagent (its settings carry a reply schema, `reply.ts`) once, and
	 * uninstalls it once the subagent is archived or gone (a one-shot's schema never changes after its spawn).
	 */
	#installReplies(settings: KnownSettings | null): void {
		const wanted = settings?.conversations ?? NO_ENTRIES;
		// The same entries were installed from already: nothing to walk.
		if (wanted === this.#repliesFrom) return;
		this.#repliesFrom = wanted;
		this.#installing = true;
		try {
			for (const [key, extension] of this.#replies) {
				if (replies(wanted.get(key))) continue;
				this.#sources.registry.uninstall(extension);
				this.#replies.delete(key);
			}
			for (const [key, own] of wanted) {
				if (own.reply === undefined || !replies(own) || this.#replies.has(key)) continue;
				const extension = replyExtension(key, own.reply);
				this.#sources.registry.install(extension);
				this.#replies.set(key, extension);
			}
		} finally {
			this.#installing = false;
		}
	}

	/**
	 * Whether the registry changes now because the follower installs reply extensions (the follow under way takes them).
	 */
	installing(): boolean {
		return this.#installing;
	}

	/**
	 * The extensions every conversation selects by default (Durable's base selection): every installed one but the
	 * conversations' own reply extensions, which only their conversation adds, and code mode's while it is off
	 * (`codemode`): then no conversation has it, a subagent whose allowlist names it neither (its edit of the selection
	 * only removes). Tool search can still load explicitly deferred direct tools without code mode. The same array
	 * while `installed` and `codemode` are.
	 */
	selection(installed: RegistrySnapshot, codemode: boolean): readonly Extension[] {
		let selections = this.#selected.get(installed);
		if (selections === undefined) {
			const all = installed.installed().filter(({ name }) => !isReplyExtension(name));
			const name = this.#sources.codemode().name;
			const search = this.#sources.toolSearch?.name;
			const deferred = installed.tools().some(({ tool }) => deferredForModel(tool));
			selections = {
				on: all,
				off: all.filter(({ name: extension }) => extension !== name && (deferred || extension !== search)),
			};
			this.#selected.set(installed, selections);
		}
		return codemode ? selections.on : selections.off;
	}

	/**
	 * Whether a conversation has a tools filter (`allowlistOf`: a subagent's, its own or none): then a change of the
	 * installed tools makes a follow (its filter is made of them), else it changes nothing here.
	 */
	allowlists(): boolean {
		for (const own of this.#sources.settings()?.conversations.values() ?? [])
			if (allowlistOf(own) !== undefined) return true;
		return false;
	}

	/** Whether the last finished follow committed with the current settings, run policy, and models. */
	#upToDate(): boolean {
		const done = this.#done;
		return (
			done !== undefined &&
			this.#sources.settings() === done.settings &&
			this.#sources.models() === done.models &&
			this.#sources.run?.() === done.run
		);
	}

	/** Whether `models` have `choice`'s model (its provider registered under the model provider's id). */
	#offered(choice: ModelChoice, models: Models): boolean {
		return this.#modelOf(choice, models) !== undefined;
	}

	/** `choice`'s resolved model in `models`, or `undefined` if not offered. */
	#modelOf(choice: ModelChoice, models: Models): Model<Api> | undefined {
		return models.getModel(choice.provider, choice.model);
	}
}

/**
 * Conversation `own`'s tools allowlist as its filter is made of it: its own; a subagent's left out (spawned without
 * one, `name` set) as none, `null` (every tool but the main conversation's own); `undefined` for any other conversation
 * (the main one, a branch): no filter.
 */
function allowlistOf(own: Own): ToolsAllowlist | null | undefined {
	if (own.tools !== undefined) return own.tools;
	return own.name === undefined ? undefined : null;
}

/**
 * Durable's agent change for `choice`: its model by name (the model provider's id is its provider's), thinking level,
 * and reasoning persistence settings (defaulting to `runAgent` only when compatible with `resolvedModel`).
 */
function changeOf(choice: ModelChoice, runAgent?: RunAgentSettings, resolvedModel?: Model<Api>): AgentChange {
	const persistence = resolvePersistence(choice.persistence, runAgent?.persistence, resolvedModel);
	const renewPersistentDeadline = choice.renewPersistentDeadline ?? runAgent?.renewPersistentDeadline;
	return {
		model: { provider: choice.provider, modelId: choice.model },
		thinkingLevel: choice.thinking,
		persistence: persistence ?? null,
		renewPersistentDeadline: renewPersistentDeadline ?? null,
	};
}

/** Effective persistence for a model choice: explicit choice wins; run-level `"persistent"` applies only to capable models. */
function resolvePersistence(
	choice: ReasoningPersistence | undefined,
	runDefault: ReasoningPersistence | undefined,
	resolvedModel: Model<Api> | undefined,
): ReasoningPersistence | undefined {
	if (choice !== undefined) return choice;
	if (runDefault === undefined) return undefined;
	if (runDefault === "persistent" && (resolvedModel === undefined || !supportsPersistentMode(resolvedModel))) {
		return "standard";
	}
	return runDefault;
}

/** Effective default `maxTurns` from session settings and run agent settings (`undefined` when unset or invalid). */
function defaultMaxTurnsOf(
	settings: KnownSettings | undefined | null,
	runAgent: RunAgentSettings | undefined,
): number | undefined {
	if (settings?.maxTurns !== undefined && settings.maxTurns !== null) {
		return validMaxTurnsOrUndefined(settings.maxTurns);
	}
	return runAgent?.maxTurns === undefined ? undefined : validMaxTurnsOrUndefined(runAgent.maxTurns);
}

/** Validates a positive integer `maxTurns`, returning it or `undefined`. */
function validMaxTurnsOrUndefined(value: number): number | undefined {
	return validateMaxTurns(value) === undefined ? value : undefined;
}

/** Validates a positive integer `maxTurns`, returning it or `null` when invalid. */
function validMaxTurnsOrNull(value: number): number | null {
	return validateMaxTurns(value) === undefined ? value : null;
}

/** Whether Durable copied `record`'s agent from an owner or parent at creation. */
function copiedAgent(record: ConversationRecord): boolean {
	return record.owner !== undefined || record.parent !== undefined;
}

/** Whether two run agent settings objects carry the same fields. */
function sameRunAgent(a: RunAgentSettings | undefined, b: RunAgentSettings | undefined): boolean {
	if (a === b) return true;
	return (
		a?.maxTurns === b?.maxTurns &&
		a?.persistence === b?.persistence &&
		a?.renewPersistentDeadline === b?.renewPersistentDeadline
	);
}

/**
 * Whether a conversation with choices `own` answers through a reply tool: a one-shot subagent with a schema, not
 * archived.
 */
function replies(own: Own | undefined): boolean {
	return own?.reply !== undefined && own.archived !== true;
}

/** Persists or clears a conversation's explicit creation/selection persistence provenance. */
async function writeExplicitPersistence(
	tx: Tx,
	conversation: ConversationId,
	state: ExplicitPersistenceState,
): Promise<void> {
	const doc = await tx.doc(ExplicitPersistenceDoc, conversation);
	if (state.persistence === undefined) delete doc.persistence;
	else doc.persistence = state.persistence;
	if (state.renewPersistentDeadline === undefined) delete doc.renewPersistentDeadline;
	else doc.renewPersistentDeadline = state.renewPersistentDeadline;
}

/**
 * The model, thinking level, and persistence of the agent of `conversation`'s owner conversation (a subagent's: the one
 * that spawned it), read in `tx` overlaid with any staged change for that owner in the current pass; `undefined` for a
 * top-level conversation, or an owner with no model.
 */
async function ownerModelFrom(
	tx: Tx,
	conversation: ConversationId,
	staged: ReadonlyMap<ConversationId, AgentChange>,
): Promise<AgentChange | undefined> {
	const owner = (await tx.conversation(conversation))?.owner?.conversationId;
	if (owner === undefined) return undefined;
	const doc = await tx.doc(AgentDoc, owner);
	const pending = staged.get(owner);
	const model = pending?.model === undefined ? doc.model : (pending.model ?? undefined);
	if (model === undefined) return undefined;
	const thinkingLevel = pending?.thinkingLevel === undefined ? (doc.thinkingLevel ?? null) : pending.thinkingLevel;
	const persistence = pending?.persistence === undefined ? (doc.persistence ?? null) : pending.persistence;
	const renewPersistentDeadline =
		pending?.renewPersistentDeadline === undefined
			? (doc.renewPersistentDeadline ?? null)
			: pending.renewPersistentDeadline;
	// Copied out of the document's draft and any staged owner reconciliation in this pass.
	return {
		model: { provider: model.provider, modelId: model.modelId },
		thinkingLevel,
		persistence,
		renewPersistentDeadline,
	};
}

/** Whether `conversation` exists and its agent has no model (read in `tx`: its record, then its agent's document). */
async function withoutModel(tx: Tx, conversation: ConversationId): Promise<boolean> {
	if ((await tx.conversation(conversation)) === undefined) return false;
	return (await tx.doc(AgentDoc, conversation)).model === undefined;
}

/** `conversation`'s own model choice in `conversations`; `undefined`: none (no entry, or no model in it). */
function ownChoice(
	conversations: KnownSettings["conversations"],
	conversation: ConversationId,
): ModelChoice | undefined {
	return conversations.get(conversationKey(conversation))?.model ?? undefined;
}

/**
 * Where each conversation works now (the harness's `locations`): the main conversation and each conversation with a
 * location of its own as `settings` want it; a conversation working nowhere is left out, and none without settings (not
 * known yet, or no session here, or an end before any were known).
 */
export function locationsOf(settings: SessionSettings | undefined | null): Locations {
	const located: Record<ConversationKey, Location> = {};
	if (settings === undefined || settings === null || !settings.known) return located;
	const mainOwn = settings.conversations.get(settings.main)?.location;
	const main = mainOwn === undefined ? settings.location : mainOwn;
	if (main !== null) located[settings.main] = main;
	for (const [key, { location }] of settings.conversations)
		if (location !== undefined && location !== null) located[key] = location;
	return located;
}
