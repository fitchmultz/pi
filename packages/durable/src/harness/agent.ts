import type { Draft } from "@earendil-works/chord/delta";
import { copyJson } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai";
import { defineDoc } from "../documents.ts";
import { CompactionEntry } from "../entries.ts";
import { documentRetention, persistWithin } from "../session/session.ts";
import type { ConversationId, ConversationRecord, EntryId, EntryRecord, Tx } from "../types.ts";
import { wrapComposite } from "./parks.ts";
import type {
	Agent,
	AgentChange,
	AgentState,
	CompactionPolicy,
	CompactionSettings,
	ConversationRetryPolicy,
	Extension,
	HarnessSettings,
	PolicySnapshot,
	ProgressPolicy,
	PromptSection,
	RegistrySnapshot,
	Settings,
	ToolExposure,
	ToolRegistration,
} from "./types.ts";

export const DEFAULT_RETRY_POLICY: ConversationRetryPolicy = {
	enabled: true,
	maxRetries: 3,
	baseDelayMs: 2000,
	maxAgentDelayMs: 60000,
};

export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
	backgroundTokens: 32768,
	providerSummary: "off",
	pruneSearchTools: true,
};

export const DEFAULT_PROGRESS_POLICY: ProgressPolicy = {
	partialIntervalMs: 100,
	outputIntervalMs: 100,
	persistWithinMs: 1_000,
};

/** The reserved section key of the agent's `instructions`. */
export const INSTRUCTIONS_KEY = "instructions";

/** Built-in agent document; rewindable so forks start from the agent at their fork entry. */
export const AgentDoc = defineDoc<AgentState>({
	kind: "pi.agent",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/** Default `settings.contextRetentionMs`: ten minutes. */
const DEFAULT_CONTEXT_RETENTION_MS = 600_000;

/**
 * A context retention as given, when it is a number of milliseconds, `0` or more (`Infinity` keeps contexts); otherwise
 * the default.
 */
function contextRetention(ms: number | undefined): number {
	return typeof ms === "number" && ms >= 0 ? ms : DEFAULT_CONTEXT_RETENTION_MS;
}

/** Default `settings.restartLimit`. */
export const DEFAULT_RESTART_LIMIT = 5;

/** A restart limit as given when it is a number of restarts, `1` or more, rounded down (`Infinity`: no task ends for restarts); else the default. */
function restartLimit(limit: number | undefined): number {
	return typeof limit === "number" && limit >= 1 ? Math.floor(limit) : DEFAULT_RESTART_LIMIT;
}

/**
 * Error text for a `softReminder` `band` that is not an object with a positive safe integer `maxTokens` and a finite
 * `fraction` in `(0, 1]`; `undefined` when absent or valid. Shared with Pi Roam's settings composer.
 */
export function softReminderBandError(band: unknown): string | undefined {
	if (band === undefined) return undefined;
	if (typeof band !== "object" || band === null || Array.isArray(band)) {
		return "band must be an object with maxTokens and fraction";
	}
	const { maxTokens, fraction } = band as { readonly maxTokens?: unknown; readonly fraction?: unknown };
	if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
		return "band.maxTokens must be a positive safe integer";
	}
	if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
		return "band.fraction must be greater than 0 and at most 1";
	}
	return undefined;
}

/** Resolve the host settings: every field over its built-in default, object fields merged. */
export function resolveSettings(settings: HarnessSettings | undefined): Settings {
	const reminder = settings?.compaction?.softReminder;
	if (reminder && !(reminder.threshold > 0 && reminder.threshold < 1))
		throw new RangeError("softReminder.threshold must be between 0 and 1");
	const bandError = softReminderBandError(reminder?.band);
	if (bandError !== undefined) throw new RangeError(`softReminder.${bandError}`);
	const extensions = settings?.extensions;
	const { fetch, ...stream } = settings?.stream ?? {};
	return {
		...(extensions === undefined ? {} : { extensions }),
		...(settings?.images ? { images: settings.images } : {}),
		stream,
		...(fetch ? { fetch } : {}),
		retry: { ...DEFAULT_RETRY_POLICY, ...settings?.retry },
		compaction: { ...DEFAULT_COMPACTION_POLICY, ...settings?.compaction },
		// Field by field, so an explicitly undefined interval keeps its default.
		progress: {
			partialIntervalMs: settings?.progress?.partialIntervalMs ?? DEFAULT_PROGRESS_POLICY.partialIntervalMs,
			outputIntervalMs: settings?.progress?.outputIntervalMs ?? DEFAULT_PROGRESS_POLICY.outputIntervalMs,
			persistWithinMs: persistWithin(settings?.progress?.persistWithinMs),
		},
		toolExecution: settings?.toolExecution ?? "parallel",
		steeringMode: settings?.steeringMode ?? "one-at-a-time",
		followUpMode: settings?.followUpMode ?? "one-at-a-time",
		contextRetentionMs: contextRetention(settings?.contextRetentionMs),
		documentRetentionMs: documentRetention(settings?.documentRetentionMs),
		afterFailedRun: settings?.afterFailedRun ?? "keep",
		restartLimit: restartLimit(settings?.restartLimit),
	};
}

/** Apply one change to `pi.agent`: a given field replaces the stored one, `null` clears it, `undefined` changes nothing. */
export async function configure(
	tx: Tx,
	conversationId: ConversationId,
	change: AgentChange,
	models?: Models,
	now: () => number = Date.now,
): Promise<void> {
	const state = await tx.doc(AgentDoc, conversationId);
	applyChange(state, change, models, now);
}

/**
 * `addTools` of a tool round, applied to `tools` and `modelTools`, so the next request offers the tools: an array gets
 * each name it lacks appended, and `{ remove }` loses the names. An unset `tools` already enables every tool, so nothing
 * is written for it. An unset or object `modelTools` also gets each name appended to its `add`, which loads deferred
 * tools and has no effect for others. By name, without the registry: a tool that is not registered now, such as one of
 * an MCP server that is reconnecting, is offered once it is again.
 */
export async function addTools(tx: Tx, conversationId: ConversationId, added: readonly string[]): Promise<void> {
	const state = await tx.doc(AgentDoc, conversationId);
	const tools = state.tools;
	if (Array.isArray(tools)) {
		for (const name of added) if (!tools.includes(name)) tools.push(name);
	} else if (tools?.remove.some((name) => added.includes(name))) {
		state.tools = { remove: tools.remove.filter((name) => !added.includes(name)) };
	}
	const modelTools = state.modelTools;
	if (Array.isArray(modelTools)) {
		for (const name of added) if (!modelTools.includes(name)) modelTools.push(name);
		return;
	}
	// Assigned whole; a document write of an equal value records no change.
	const remove = (modelTools?.remove ?? []).filter((name) => !added.includes(name));
	const add = [...(modelTools?.add ?? [])];
	for (const name of added) if (!add.includes(name)) add.push(name);
	state.modelTools = { ...(remove.length === 0 ? {} : { remove }), add };
}

/**
 * The compaction policy for `model` in a conversation, field by field: the conversation's `modelOverrides` entry, the
 * harness's, the conversation's own fields, then the harness-wide policy. A model-specific value beats a general one,
 * and the conversation beats the harness at the same level. The exception: the conversation's own `enabled: false` also
 * beats the harness's model override, since turning compaction off for a conversation does not depend on the model.
 */
export function resolveCompactionPolicy(
	settings: Pick<Settings, "compaction">,
	agent: Pick<AgentState, "model" | "compaction">,
	snapshot?: PolicySnapshot,
): CompactionPolicy {
	const softReminder = settings.compaction.softReminder;
	if (snapshot) {
		const { reminderThreshold, reminderBand, ...policy } = snapshot;
		return softReminder && reminderThreshold !== undefined
			? {
					...policy,
					softReminder: {
						hook: softReminder.hook,
						threshold: reminderThreshold,
						...(reminderBand ? { band: reminderBand } : {}),
					},
				}
			: policy;
	}
	const { model, compaction: conversation } = agent;
	const key = model ? `${model.provider}/${model.modelId}` : "";
	const { modelOverrides, ...harness } = settings.compaction;
	const conversationModel = conversation?.modelOverrides?.[key];
	const layers: readonly (Partial<CompactionPolicy> | undefined)[] = [
		conversationModel,
		modelOverrides?.[key],
		conversation,
	];
	const field = <K extends keyof Omit<CompactionPolicy, "softReminder">>(name: K): CompactionPolicy[K] =>
		layers.find((layer) => layer?.[name] !== undefined)?.[name] ?? harness[name];
	return {
		providerSummary: field("providerSummary"),
		pruneSearchTools: field("pruneSearchTools"),
		...(softReminder ? { softReminder } : {}),
		enabled: conversationModel?.enabled ?? (conversation?.enabled === false ? false : field("enabled")),
		reserveTokens: field("reserveTokens"),
		keepRecentTokens: field("keepRecentTokens"),
		backgroundTokens: field("backgroundTokens"),
	};
}

export function snapshotPolicy({ softReminder, ...policy }: CompactionPolicy): PolicySnapshot {
	return softReminder
		? {
				...policy,
				reminderThreshold: softReminder.threshold,
				...(softReminder.band ? { reminderBand: softReminder.band } : {}),
			}
		: policy;
}

function pruneSearchTools(state: Draft<AgentState>, through: EntryId): void {
	if (!state.searchTools) return;
	const remove = new Set(state.searchTools.filter((tool) => tool.loadedAt <= through).map((tool) => tool.name));
	if (!remove.size) return;
	const modelTools = state.modelTools;
	if (Array.isArray(modelTools)) state.modelTools = modelTools.filter((name) => !remove.has(name));
	else if (modelTools?.add) modelTools.add = modelTools.add.filter((name) => !remove.has(name));
	state.searchTools = state.searchTools.filter((tool) => !remove.has(tool.name));
}

/** Called on actual placement, not when a background summary is still queued or stale. */
export async function placedHead(tx: Tx, conversationId: ConversationId, entry: EntryRecord): Promise<void> {
	if (entry.head === undefined) return;
	const state = await tx.doc(AgentDoc, conversationId);
	delete state.softReminderKey;
	if (entry.head === entry.id) {
		delete state.persistentReasoning;
		delete state.hostedPersistentModels;
		delete state.persistence;
	} else if (CompactionEntry.is(entry) && entry.data?.pruneSearchTools) {
		pruneSearchTools(state, entry.head);
	}
}

/** Whether the selected model has already opened a hosted window in this context. */
export function requiresHostedPersistence(state: Readonly<AgentState>, models?: Models): boolean {
	const selected = state.model;
	if (!selected || !state.hostedPersistentModels?.length) return false;
	const resolved = models?.getModel(selected.provider, selected.modelId);
	const provider = resolved?.underlyingProvider ?? selected.provider;
	return state.hostedPersistentModels.some(
		(item) =>
			item.provider === provider && item.model === selected.modelId && (!resolved || item.api === resolved.api),
	);
}

function applyChange(
	state: Draft<AgentState>,
	change: AgentChange,
	models?: Models,
	now: () => number = Date.now,
): void {
	const set = <K extends keyof AgentState>(key: K, value: AgentState[K] | null | undefined) => {
		if (value === undefined) return;
		if (value === null) delete state[key];
		else state[key] = value as Draft<AgentState>[K];
	};
	set(
		"model",
		change.model === undefined || change.model === null
			? change.model
			: { provider: change.model.provider, modelId: change.model.modelId },
	);
	set("thinkingLevel", change.thinkingLevel);
	set("persistence", change.persistence);
	set("renewPersistentDeadline", change.renewPersistentDeadline);
	if (
		change.persistence === "standard" ||
		change.persistence === null ||
		(change.model !== undefined &&
			(state.persistentReasoning?.provider !== change.model?.provider ||
				state.persistentReasoning?.model !== change.model?.modelId))
	)
		delete state.persistentReasoning;
	if (change.hostedPersistentModels !== undefined)
		set(
			"hostedPersistentModels",
			change.hostedPersistentModels?.map(({ provider, api, model }) => ({ provider, api, model })) ?? null,
		);
	const pin = change.setPersistentReasoning;
	if (pin === null) delete state.persistentReasoning;
	else if (pin) {
		const { provider, model, thinkingLevel, clock, startedAt, deadlineAt, responseId, renewal } = pin;
		state.persistentReasoning = {
			provider,
			model,
			thinkingLevel,
			clock,
			startedAt,
			...(deadlineAt === undefined ? {} : { deadlineAt }),
			...(responseId === undefined ? {} : { responseId }),
			...(renewal
				? { renewal: { requestedAt: renewal.requestedAt, reason: "deadline", attempt: renewal.attempt } }
				: {}),
		};
		state.persistence = "persistent";
	}
	if (
		(change.model !== undefined || change.persistence !== undefined) &&
		state.persistence === "standard" &&
		requiresHostedPersistence(state, models)
	)
		throw new Error(
			"OpenAI requires persistent mode in this hosted context. Reset the context before switching to standard mode.",
		);
	if (change.requestPersistentRenewal && state.persistentReasoning) {
		state.persistentReasoning.renewal = {
			requestedAt: now(),
			reason: "deadline",
			attempt: (state.persistentReasoning.renewal?.attempt ?? 0) + 1,
		};
	}
	if (change.pruneSearchTools !== undefined) pruneSearchTools(state, change.pruneSearchTools);
	if (change.recordSearchTool) {
		const tool = change.recordSearchTool;
		state.searchTools = [...(state.searchTools ?? []).filter((item) => item.name !== tool.name), { ...tool }];
	}
	const extensions = change.extensions;
	set(
		"extensions",
		extensions === undefined || extensions === null
			? extensions
			: isList(extensions)
				? names(extensions)
				: {
						...(extensions.add === undefined ? {} : { add: names(extensions.add) }),
						...(extensions.remove === undefined ? {} : { remove: names(extensions.remove) }),
					},
	);
	const tools = change.tools;
	set(
		"tools",
		tools === undefined || tools === null ? tools : isList(tools) ? names(tools) : { remove: names(tools.remove) },
	);
	const modelTools = change.modelTools;
	// An explicit replacement owns its whole list, including tools that used to be search-loaded.
	if (modelTools !== undefined) delete state.searchTools;
	set(
		"modelTools",
		modelTools === undefined || modelTools === null
			? modelTools
			: isList(modelTools)
				? names(modelTools)
				: {
						...(modelTools.remove === undefined ? {} : { remove: names(modelTools.remove) }),
						...(modelTools.add === undefined ? {} : { add: names(modelTools.add) }),
					},
	);
	set("instructions", change.instructions);
	set("cwd", change.cwd);
	const maxTurns = change.maxTurns;
	if (maxTurns !== undefined && maxTurns !== null) checkMaxTurns(maxTurns);
	set("maxTurns", maxTurns);
	const compaction = change.compaction;
	set("compaction", compaction === undefined || compaction === null ? compaction : compactionSettings(compaction));
}

export function checkMaxTurns(maxTurns: number): void {
	if (!Number.isSafeInteger(maxTurns) || maxTurns < 1)
		throw new RangeError(`maxTurns must be an integer 1 or more, got ${String(maxTurns)}`);
}

/** A stored copy of a conversation's compaction settings, without undefined fields. */
function compactionSettings(settings: CompactionSettings): CompactionSettings {
	const { modelOverrides, ...policy } = settings;
	if (modelOverrides === undefined) return compactionFields(policy);
	const overrides = Object.entries(modelOverrides).map(([key, override]) => [key, compactionFields(override)]);
	return { ...compactionFields(policy), modelOverrides: Object.fromEntries(overrides) };
}

const TOKEN_FIELDS = ["reserveTokens", "keepRecentTokens", "backgroundTokens"] as const;

/** The set fields of `policy`; throws a `RangeError` for a token count that is not an integer `0` or more. */
function compactionFields(policy: CompactionSettings): CompactionSettings {
	const fields: CompactionSettings = policy.enabled === undefined ? {} : { enabled: policy.enabled };
	if (policy.providerSummary !== undefined) fields.providerSummary = policy.providerSummary;
	if (policy.pruneSearchTools !== undefined) fields.pruneSearchTools = policy.pruneSearchTools;
	for (const key of TOKEN_FIELDS) {
		const value = policy[key];
		if (value === undefined) continue;
		if (!(Number.isSafeInteger(value) && value >= 0)) {
			throw new RangeError(`compaction.${key} must be an integer 0 or more, got ${String(value)}`);
		}
		fields[key] = value;
	}
	return fields;
}

function isList<T>(value: readonly T[] | object): value is readonly T[] {
	return Array.isArray(value);
}

function names(items: readonly { readonly name: string }[]): string[] {
	return items.map((item) => item.name);
}

/**
 * Built-in part of every Harness commit that creates or forks a conversation, for `pi.agent`: a fork keeps its `asOf`
 * copy; a new task-owned conversation copies the stored agent of its owner task's conversation; a new ownerless one
 * starts empty.
 */
export async function createAgent(tx: Tx, conversation: ConversationRecord): Promise<void> {
	if (conversation.parent !== undefined) return;
	const agent = await tx.doc(AgentDoc, conversation.id);
	if (conversation.owner === undefined) return;
	const owner = await tx.doc(AgentDoc, conversation.owner.conversationId);
	Object.assign(agent, copyJson(owner) as AgentState);
}

/** Handlers of the selected extensions' hooks for a task name, in extension order. */
export function agentHooks(
	extensions: readonly Extension[],
	taskName: string,
): { readonly extension: string; readonly handlers: object }[] {
	const handlers: { readonly extension: string; readonly handlers: object }[] = [];
	for (const extension of extensions) {
		for (const hook of extension.hooks ?? []) {
			if (hook.task === taskName) handlers.push({ extension: extension.name, handlers: hook.handlers });
		}
	}
	return handlers;
}

/** The extension whose code a section of `agent` runs: the last selected one that provides or wraps it. */
export function sectionExtension(agent: Agent, key: string): string | undefined {
	let found: string | undefined;
	for (const extension of agent.extensions) {
		const provides = extension.sections?.some((section) => section.key === key) === true;
		const wraps = extension.wraps?.some((wrap) => wrap.kind === "section" && wrap.section === key) === true;
		if (provides || wraps) found = extension.name;
	}
	return found;
}

/** The extension whose code a tool of `agent` runs: the last selected one that provides or wraps it. */
export function toolExtension(agent: Agent, name: string): string | undefined {
	let found: string | undefined;
	for (const extension of agent.extensions) {
		const provides = extension.tools?.some((tool) => tool.name === name) === true;
		const wraps = extension.wraps?.some((wrap) => wrap.kind === "tool" && wrap.tool === name) === true;
		if (provides || wraps) found = extension.name;
	}
	return found;
}

/**
 * Resolve a tool's effective exposure: explicit `tool.toolExposure` wins, else legacy `deferred`/`callers` mapping.
 */
export function effectiveToolExposure(tool: ToolRegistration): ToolExposure {
	if (tool.toolExposure !== undefined) return tool.toolExposure;
	if (tool.deferred === true) return "deferred";
	if (tool.callers !== undefined) {
		if (tool.callers.length === 0) return "hidden";
		const hasModel = tool.callers.includes("model");
		const hasTools = tool.callers.includes("tools");
		if (!hasModel && hasTools) return "codemode";
		if (hasModel && !hasTools) return "model-only";
	}
	return "direct";
}

/**
 * Resolve an agent from its stored state (absent: every field unset), a registry snapshot, and resolved settings. A
 * wrapper that throws or renames drops its target and is reported; a wrapper without a target does nothing.
 */
export function resolveAgent<Tool extends ToolRegistration>(
	state: Readonly<AgentState> | undefined,
	snapshot: RegistrySnapshot<Tool>,
	settings: Settings,
	/** Gets a wrapper's failure with the name of the wrapper's extension. */
	report: (error: unknown, extension: string) => void,
	policy?: PolicySnapshot,
	models?: Models,
): Agent<Tool> {
	const extensions = selectExtensions(state?.extensions, snapshot, settings);

	const composed = new Map<string, Tool>();
	for (const extension of extensions) for (const tool of extension.tools ?? []) composed.set(tool.name, tool);
	const sections = new Map<string, PromptSection<Tool>>();
	for (const extension of extensions) {
		for (const section of extension.sections ?? []) sections.set(section.key, section);
	}
	for (const extension of extensions) {
		for (const wrap of extension.wraps ?? []) {
			const wrapReport = (error: unknown) => report(error, extension.name);
			if (wrap.kind === "tool")
				applyWrap(
					composed,
					wrap.tool,
					(tool) => wrapComposite(tool, (base) => wrap.wrap(base)),
					(tool) => tool.name,
					wrapReport,
				);
			else
				applyWrap(
					sections,
					wrap.section,
					(section) => wrap.wrap(section),
					(section) => section.key,
					wrapReport,
				);
		}
	}

	const enabled = filterTools([...composed.values()], state?.tools);
	const allowsCaller = (tool: Tool, caller: "model" | "tools") =>
		tool.callers === undefined || tool.callers.includes(caller);
	const modelCallable = enabled.filter((tool) => {
		const exposure = effectiveToolExposure(tool);
		return exposure !== "hidden" && exposure !== "codemode" && allowsCaller(tool, "model");
	});
	const tools = offeredTools(modelCallable, state?.modelTools);
	const offered = new Set(tools);
	const deferred = modelCallable.filter((tool) => effectiveToolExposure(tool) === "deferred" && !offered.has(tool));
	const callable = enabled.filter((tool) => {
		const exposure = effectiveToolExposure(tool);
		return exposure !== "hidden" && exposure !== "model-only" && allowsCaller(tool, "tools");
	});

	const instructions = state?.instructions;
	const agentSections = [...sections.values()];
	if (instructions !== undefined) agentSections.push({ key: INSTRUCTIONS_KEY, render: () => instructions });

	const agent: Agent<Tool> = {
		policy: resolveCompactionPolicy(settings, state ?? {}, policy),
		...(settings.images ? { images: settings.images } : {}),
		persistence:
			state?.persistence ?? (state && requiresHostedPersistence(state, models) ? "persistent" : "standard"),
		...(state?.persistentReasoning ? { persistentReasoning: state.persistentReasoning } : {}),
		hostedPersistentModels: state?.hostedPersistentModels ?? [],
		renewPersistentDeadline: state?.renewPersistentDeadline ?? false,
		...(state?.model === undefined ? {} : { model: state.model }),
		thinkingLevel: state?.thinkingLevel ?? "off",
		extensions,
		tools,
		callable,
		deferred,
		sections: agentSections,
		...(instructions === undefined ? {} : { instructions }),
		...(state?.cwd === undefined ? {} : { cwd: state.cwd }),
		...(state?.maxTurns === undefined ? {} : { maxTurns: state.maxTurns }),
		...(state?.compaction === undefined ? {} : { compaction: state.compaction }),
	};
	return agent;
}

/** The tools offered to the model, as `AgentState.modelTools` describes. */
function offeredTools<Tool extends ToolRegistration>(tools: Tool[], filter: AgentState["modelTools"]): Tool[] {
	if (Array.isArray(filter)) return filterTools(tools, filter);
	const removed = new Set(filter?.remove ?? []);
	const kept = tools.filter((tool) => effectiveToolExposure(tool) !== "deferred" && !removed.has(tool.name));
	// Loaded deferred tools follow in load order, so loading one appends to the declared tools.
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	const loaded = [...new Set(filter?.add ?? [])].flatMap((name) => {
		const tool = byName.get(name);
		return tool !== undefined && effectiveToolExposure(tool) === "deferred" && !removed.has(name) ? [tool] : [];
	});
	return [...kept, ...loaded];
}

/** `tools` through a stored filter: an array selects exactly its names, in its order; `{ remove }` drops names. */
function filterTools<Tool extends ToolRegistration>(tools: Tool[], filter: AgentState["tools"]): Tool[] {
	if (filter === undefined) return tools;
	if (Array.isArray(filter)) {
		const byName = new Map(tools.map((tool) => [tool.name, tool]));
		return [...new Set(filter)].flatMap((name) => {
			const tool = byName.get(name);
			return tool === undefined ? [] : [tool];
		});
	}
	const removed = new Set((filter as { remove: string[] }).remove);
	return tools.filter((tool) => !removed.has(tool.name));
}

/** Selected installed extensions: the stored array, or the default selection edited by `{ add, remove }`. */
export function selectExtensions<Tool extends ToolRegistration>(
	stored: AgentState["extensions"],
	snapshot: RegistrySnapshot<Tool>,
	settings: Settings,
): Extension<Tool>[] {
	let selected: string[];
	if (Array.isArray(stored)) selected = stored;
	else {
		const base = settings.extensions?.map((extension) => extension.name) ?? snapshot.installed().map((e) => e.name);
		const edit = stored as { add?: string[]; remove?: string[] } | undefined;
		const removed = new Set(edit?.remove ?? []);
		selected = [...base, ...(edit?.add ?? [])].filter((name) => !removed.has(name));
	}
	const extensions: Extension<Tool>[] = [];
	for (const name of new Set(selected)) {
		const extension = snapshot.extension(name);
		if (extension !== undefined) extensions.push(extension);
	}
	return extensions;
}

function applyWrap<T>(
	items: Map<string, T>,
	target: string,
	wrap: (item: T) => T,
	nameOf: (item: T) => string,
	report: (error: unknown) => void,
): void {
	const item = items.get(target);
	if (item === undefined) return;
	try {
		const wrapped = wrap(item);
		if (nameOf(wrapped) !== target) throw new Error(`Wrapper renamed ${target} to ${nameOf(wrapped)}`);
		items.set(target, wrapped);
	} catch (error) {
		items.delete(target);
		report(error);
	}
}
