// The session's models in use on its worker (target §7, §14): only the models its settings name, fetched one by one.
// Their definitions are kept for the worker's life (a conversation may still run on an earlier model until its new one
// is configured), bounded by the distinct models chosen while the worker lives. `SessionModels` is held in the part's
// effect context: the part's `ready` is called only when a submit or resume waits, while a changed model's definition
// must be fetched before any wait, so the next request uses it.
//
// One reconciliation, from what is known now, never from what an earlier event said. A model is defined for the rows it
// was fetched against: a changed list, or a refresh of the provider's models (their definitions may change with no row,
// their prompt cache tiers say), fetches it again, its current definition kept meanwhile so a running conversation
// never loses it; a model the rows no longer offer, or a provider no longer listed, is dropped at once, so a request
// for it is refused, never sent. A fetch is fenced by the hold, the provider's state and its rows: a late answer for
// anything since changed counts for nothing. Only the server's refusal (not offered) marks a model refused for its
// rows; any other failure is tried again at the next reconciliation. The harness configures a conversation only once
// the part's providers offer its model: definition before configure.
//
// Every definition comes through one read, `WorkerDefinitions`: the providers plugin's own kinds' tagged `bound`, with
// the revision a request of them is authorized for; another plugin's kind's `plain`. Their catalog headers are kept apart from the model `Models` sees, so no part
// of pi-ai folds them in; the held provider merges them once at dispatch. A new composition of such a provider's
// account (`ModelProviderModels.defined`: its configuration changed a definition no row shows) fetches its models in
// use again, as a new refresh time does.
//
// A chat model no setting names (`chat`), or an image or classifier model (`typed`), is fetched for a call, under the
// same Use rule on the server, of a provider held with Use here; its definition is kept apart from the settings' chat
// models' reconciliation, and fetched again when a bound request of it is refused as stale or the model is asked for
// again. A caller's cancellation or transient failure keeps an existing definition; only the server's refusal
// (not offered) drops it, unless a newer fetch superseded it. A fetched chat model is listed beside the settings'
// models, so `Models.getModel` finds it and its calls take the held provider's bound auth and headers like a selected one.

import {
	type Api,
	BACKGROUND_CONTEXT,
	type Context,
	type KindName,
	type Model,
	PluginError,
	type Provider,
	type Reference,
	reportError,
	type Watchable,
	withAbortSignal,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { type AnyModel, hold, isModelType } from "@earendil-works/pi-roam/v1/worker";
import type { InterfaceHeld, SessionObjects, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { CompatibleStreams } from "./compatible-requests.ts";
import {
	type ModelId,
	type ModelInfo,
	type ModelProvider,
	type ModelsRefreshedAt,
	type ProviderId,
	SessionModels,
} from "./contract.ts";
import type { ModelProviderRequests } from "./contract.worker.ts";
import { type Defined, heldProvider, type RequestWarming } from "./held-provider.ts";
import { ModelProviderModels, NOT_OFFERED, WorkerDefinitions } from "./own.ts";
import { providersPlugin } from "./plugin.ts";

/** A model provider held as the interface. */
type Held = InterfaceHeld<typeof ModelProvider>;

/** No models (a provider none of whose models is held). */
const NONE: readonly Model<Api>[] = Object.freeze([]);

/** No named models (a provider only fetched for calls). */
const NO_MODEL_IDS: ReadonlySet<ModelId> = new Set();

/**
 * `SessionModels` as the part's effect holds it: the reference, its context, and its
 * providers and completeness as last seen (`undefined` and `false` until its first frames).
 */
type Attached = {
	readonly ref: Reference<typeof SessionModels>;
	/** The definitions of the providers plugin's own kinds, with their revisions. */
	readonly definitions: Reference<typeof WorkerDefinitions>;
	readonly context: Context;
	providers: readonly ProviderId[] | undefined;
	complete: boolean;
};

/**
 * One listed provider with a named model: its rows as last seen (the model ids it offers, `undefined` until the first
 * frame of the current follow; the rows themselves; their refresh time; their number, counting each change), how to
 * stop following them,
 * each named model's definition with the rows it was fetched against, the fetches under way and those refused (each
 * with its rows' number).
 */
type ProviderState = {
	offered: ReadonlySet<ModelId> | undefined;
	seen: readonly ModelInfo[] | undefined;
	/** The models' refresh time last seen: a change counts as a change of the rows (`rows`). */
	refreshed: ModelsRefreshedAt | undefined;
	/** Which composition of its account the definitions are, last seen: a change counts as a change of the rows. */
	defined: string | undefined;
	rows: number;
	stop: (() => void) | undefined;
	readonly definitions: Map<ModelId, { readonly defined: Defined; readonly rows: number }>;
	readonly fetching: Map<ModelId, number>;
	readonly refused: Map<ModelId, number>;
	/** The fetches that failed otherwise (a link down), with their rows' number: tried again at the next reconciliation. */
	readonly failed: Map<ModelId, number>;
};

/** One chat model fetched for calls, with the fetch that stored it. */
type ChatEntry = { readonly defined: Defined; readonly model: Model<Api>; readonly generation: number };

/** The session's models in use and their definitions; see the file's head. */
export class ModelsInUse {
	readonly #settings: () => SessionSettings | undefined | null;
	readonly #code: (kind: KindName) => ModelProviderRequests | undefined;
	readonly #warming: RequestWarming;
	/** `SessionModels`, held by the part's effect (`undefined`: none now). */
	#held: Attached | undefined;
	/** The models the settings named during the worker's life, by provider. */
	readonly #named = new Map<ProviderId, Set<ModelId>>();
	/** Each listed provider with a named model (kept across a new effect's hold, its rows followed again). */
	readonly #states = new Map<ProviderId, ProviderState>();
	/** The request code each contribution loads, once (a failed load is tried again; a new contribution loads anew). */
	readonly #loaded = new WeakMap<ModelProviderRequests, Promise<Provider>>();
	/** Each held model provider's pi-ai provider, while its reference is the same. */
	#providers = new Map<ProviderId, { readonly ref: Held["ref"]; readonly provider: Provider }>();
	/** The model providers given with Use in the last `keep()` (`undefined` until the first give). */
	#usable: ReadonlySet<ProviderId> | undefined;
	/** The image and classifier models fetched for calls, by provider. */
	readonly #typed = new Map<ProviderId, Map<ModelId, Defined>>();
	/** The chat models fetched for calls (not named in the settings), by provider. */
	readonly #chat = new Map<ProviderId, Map<ModelId, ChatEntry>>();
	/** The newest chat fetch that got `NOT_OFFERED`, by provider: an older answer doesn't store or keep a definition. */
	readonly #chatRefused = new Map<ProviderId, Map<ModelId, number>>();
	/** Each provider's chat state generation: a fetch started before a provider is dropped stores nothing. */
	readonly #chatEpochs = new Map<ProviderId, number>();
	/** Each chat fetch's number: a newer success or refusal supersedes an older one. */
	#chatGeneration = 0;
	/** Each provider's chat models as defined (the settings' and those fetched for calls), made once per change. */
	readonly #lists = new Map<ProviderId, readonly Model<Api>[]>();
	/** Each held model provider's kind, as its provider was asked for (a thing's kind never changes). */
	/** pi-ai's request code of each API a model on an API its provider doesn't stream uses, made at its first use. */
	readonly #streams = new CompatibleStreams();
	/** The parts' refreshes (`again`) and the waits for the next change (`ready`). */
	readonly #listeners = new Set<() => void>();
	readonly #waiters = new Set<() => void>();

	/**
	 * Models in use as `settings` name them, with each kind's request code from `code`; each request a provider sends
	 * through `streamSimple` told to `warming`, which says whether it may still be dispatched.
	 */
	constructor(
		settings: () => SessionSettings | undefined | null,
		code: (kind: KindName) => ModelProviderRequests | undefined,
		warming: RequestWarming,
	) {
		this.#settings = settings;
		this.#code = code;
		this.#warming = warming;
	}

	/**
	 * Holds `SessionModels` for the session of `objects` as its worker until `context` ends (the part's effect context),
	 * following its providers and completeness. A hold that ends stops following every provider's rows; the definitions
	 * stay until the next hold's reconciliation decides on them.
	 */
	attach(objects: SessionObjects, context: Context): void {
		const workspace = objects.here.info.value.workspace;
		const ref = hold(SessionModels, { workspace, agents: "own" }, context);
		const definitions = hold(WorkerDefinitions, { workspace }, context);
		const held: Attached = { ref, definitions, context, providers: undefined, complete: false };
		this.#held = held;
		for (const state of this.#states.values()) this.#unfollow(state);
		context.abortSignal?.addEventListener(
			"abort",
			() => {
				if (this.#held !== held) return;
				this.#held = undefined;
				for (const state of this.#states.values()) this.#unfollow(state);
			},
			{ once: true },
		);
		this.#watch(ref.providers, context, (providers) => {
			held.providers = providers;
		});
		this.#watch(ref.complete, context, (complete) => {
			held.complete = complete;
		});
	}

	/**
	 * Reconciles what is held with what the settings name and `SessionModels` and the rows say now (see the file's
	 * head), then wakes the waits; called on every change of any of them, and before a wait for readiness.
	 */
	sync(): void {
		for (const choice of choicesOf(this.#settings())) {
			const named = this.#named.get(choice.provider) ?? new Set<ModelId>();
			named.add(choice.model);
			this.#named.set(choice.provider, named);
		}
		const held = this.#held;
		let changed = false;
		if (held?.providers !== undefined) {
			const listed = new Set(held.providers);
			for (const provider of new Set([...this.#chat.keys(), ...this.#chatRefused.keys()])) {
				if (listed.has(provider)) continue;
				this.#dropChat(provider);
				changed = true;
			}
			for (const provider of new Set([...this.#named.keys(), ...this.#chat.keys()])) {
				if (!listed.has(provider)) continue;
				changed = this.#reconcile(held, provider, this.#named.get(provider) ?? NO_MODEL_IDS) || changed;
			}
			for (const provider of [...this.#states.keys()]) {
				if (listed.has(provider) && (this.#named.has(provider) || this.#chat.has(provider))) continue;
				changed = this.#dropState(provider) || changed;
			}
		}
		if (changed) this.#changed();
		else this.#wake();
	}

	/** The provider of held model provider `held` (the same object while its reference is). */
	provider(held: Held): Provider {
		const known = this.#providers.get(held.thing);
		if (known?.ref === held.ref) return known.provider;
		const provider = heldProvider(held, {
			models: (thing) => this.models(thing),
			allModels: (thing) => [
				...this.models(thing),
				...Array.from(this.#typed.get(thing)?.values() ?? [], ({ model }) => model),
			],
			definition: (thing, model) =>
				this.#states.get(thing)?.definitions.get(model as ModelId)?.defined ??
				this.#chat.get(thing)?.get(model as ModelId)?.defined ??
				this.#typed.get(thing)?.get(model as ModelId),
			redefined: (thing, model, revision, signal) => this.#redefined(thing, model as ModelId, revision, signal),
			code: (kind) => this.#load(kind),
			streams: (api) => this.#streams.of(api),
			sent: (stream, request) => this.#warming.sent(stream, request),
			dispatchable: (signal, model, bound) => this.#warming.dispatchable(signal, model, bound),
		});
		this.#providers.set(held.thing, { ref: held.ref, provider });
		return provider;
	}

	/** Forgets the providers of things no longer in `usable` (the part's held things given last). */
	keep(usable: readonly Held[]): void {
		const kept = new Map<ProviderId, { readonly ref: Held["ref"]; readonly provider: Provider }>();
		for (const { thing } of usable) {
			const known = this.#providers.get(thing);
			if (known !== undefined) kept.set(thing, known);
		}
		this.#providers = kept;
		const usableProviders = new Set(usable.map(({ thing }) => thing));
		this.#usable = usableProviders;
		for (const provider of new Set([...this.#chat.keys(), ...this.#chatRefused.keys(), ...this.#chatEpochs.keys()]))
			if (!usableProviders.has(provider)) {
				this.#dropChat(provider);
				this.#dropUnusedState(provider);
			}
	}

	/** Model provider `provider`'s models as defined, under its id (the same array while its definitions are unchanged). */
	models(provider: ProviderId): readonly Model<Api>[] {
		const cached = this.#lists.get(provider);
		if (cached !== undefined) return cached;
		const state = this.#states.get(provider);
		const chat = this.#chat.get(provider);
		if (state === undefined && chat === undefined) return NONE;
		const seen = new Set<ModelId>();
		const list: Model<Api>[] = [];
		for (const { defined } of state?.definitions.values() ?? []) {
			if (!isModelType(defined.model, "chat")) continue;
			const id = defined.model.id as ModelId;
			if (seen.has(id)) continue;
			seen.add(id);
			list.push(defined.model);
		}
		for (const [id, { defined }] of chat ?? []) {
			const model = defined.model;
			if (seen.has(id) || !isModelType(model, "chat")) continue;
			seen.add(id);
			list.push(model);
		}
		this.#lists.set(provider, list);
		return list;
	}

	/**
	 * Chat model `model` of model provider `provider`, fetched now for a call (under the model provider's id, the
	 * request's model for `Models`) under `SessionModels`' Use rule; refused while `SessionModels` isn't held or still
	 * loading, and for a model the provider doesn't offer, or one the agents may not Use (`NOT_OFFERED`).
	 */
	async chat(provider: ProviderId, model: ModelId, context: Context): Promise<Model<Api>> {
		const held = this.#held;
		if (held === undefined || !held.complete) throw stillLoading();
		return (await this.#fetchChat(held, provider, model, context)).model;
	}

	/**
	 * Image or classifier model `model` of model provider `provider`, fetched now for a call (under the model provider's
	 * id, the request's model for `Models`) under `SessionModels`' Use rule; refused while `SessionModels` isn't held, and
	 * for a model the provider doesn't offer, or one the agents may not Use (`NOT_OFFERED`).
	 */
	async typed(provider: ProviderId, model: ModelId, context: Context): Promise<AnyModel> {
		const held = this.#held;
		if (held === undefined) throw stillLoading();
		return (await this.#fetchTyped(held, provider, model, context)).model;
	}

	/** Fetches `provider`'s image or classifier `model` through `held` and keeps it for calls. */
	async #fetchTyped(held: Attached, provider: ProviderId, model: ModelId, context: Context): Promise<Defined> {
		const defined = await this.#definitionOf(held, provider, model, context);
		if (isModelType(defined.model, "chat"))
			throw new PluginError(NOT_OFFERED, `providers: ${model} of ${provider} is a chat model`);
		let typed = this.#typed.get(provider);
		if (typed === undefined) {
			typed = new Map();
			this.#typed.set(provider, typed);
		}
		typed.set(model, defined);
		return defined;
	}

	/** Fetches `provider`'s chat `model` through `held` and keeps it for calls, listed and callable through `Models`. */
	async #fetchChat(
		held: Attached,
		provider: ProviderId,
		model: ModelId,
		context: Context,
	): Promise<{ readonly defined: Defined; readonly model: Model<Api> }> {
		const generation = ++this.#chatGeneration;
		const epoch = this.#chatEpoch(provider);
		let defined: Defined;
		try {
			defined = await this.#definitionOf(held, provider, model, context);
		} catch (error) {
			if (error instanceof PluginError && error.code === NOT_OFFERED) {
				this.#refuseChat(provider, model, generation, epoch);
				this.#dropUnusedState(provider);
			}
			throw error;
		}
		const refused = this.#chatRefused.get(provider)?.get(model);
		if (
			!this.#chatUsable(provider) ||
			(this.#chatEpochs.get(provider) ?? epoch) !== epoch ||
			(refused !== undefined && generation <= refused)
		)
			throw new PluginError(NOT_OFFERED, `providers: ${model} of ${provider} is no longer offered`);
		if (!isModelType(defined.model, "chat")) {
			this.#refuseChat(provider, model, generation, epoch);
			this.#dropUnusedState(provider);
			throw new PluginError(
				NOT_OFFERED,
				`providers: ${model} of ${provider} is ${defined.model.type ?? "chat"}, not a chat model`,
			);
		}
		const offered = this.#states.get(provider)?.offered;
		if (offered !== undefined && !offered.has(model)) {
			this.#refuseChat(provider, model, generation, epoch);
			this.#dropUnusedState(provider);
			throw new PluginError(NOT_OFFERED, `providers: ${model} of ${provider} is no longer offered`);
		}
		const chat = defined.model;
		let entries = this.#chat.get(provider);
		const first = entries === undefined;
		if (entries === undefined) {
			entries = new Map();
			this.#chat.set(provider, entries);
		}
		const current = entries.get(model);
		if (current === undefined || generation > current.generation) {
			entries.set(model, { defined, model: chat, generation });
			this.#lists.delete(provider);
			if (first) this.sync();
			return { defined, model: chat };
		}
		return { defined: current.defined, model: current.model };
	}

	/** `provider`'s chat epoch, started at zero so a `keep()` that removes it advances it during a first lookup. */
	#chatEpoch(provider: ProviderId): number {
		let epoch = this.#chatEpochs.get(provider);
		if (epoch === undefined) {
			epoch = 0;
			this.#chatEpochs.set(provider, epoch);
		}
		return epoch;
	}

	/** `provider`'s chat `model` was refused as not offered by fetch `generation`, if its provider is still current. */
	#refuseChat(provider: ProviderId, model: ModelId, generation: number, epoch: number): void {
		if (!this.#chatUsable(provider) || (this.#chatEpochs.get(provider) ?? 0) !== epoch) return;
		let refused = this.#chatRefused.get(provider);
		if (refused === undefined) {
			refused = new Map();
			this.#chatRefused.set(provider, refused);
		}
		if ((refused.get(model) ?? 0) < generation) refused.set(model, generation);
		const chat = this.#chat.get(provider);
		const current = chat?.get(model);
		if (chat === undefined || current === undefined || current.generation >= generation) return;
		chat.delete(model);
		if (chat.size === 0) this.#chat.delete(provider);
		this.#lists.delete(provider);
	}

	/** Whether `provider` is listed with Use now (`SessionModels`, and the part's last give when it has one). */
	#chatUsable(provider: ProviderId): boolean {
		const held = this.#held;
		if (held === undefined || !held.complete) return false;
		if (this.#usable !== undefined && !this.#usable.has(provider)) return false;
		if (held.providers !== undefined && !held.providers.includes(provider)) return false;
		return this.#usable !== undefined || held.providers !== undefined;
	}

	/** Drops all chat models fetched for calls of `provider` (it was removed from the session, or lost Use). */
	#dropChat(provider: ProviderId): void {
		this.#chat.delete(provider);
		this.#chatRefused.delete(provider);
		this.#chatEpochs.set(provider, (this.#chatEpochs.get(provider) ?? 0) + 1);
		this.#lists.delete(provider);
	}

	/** Unfollows and forgets `provider`'s rows when neither the settings nor the chat cache reference it. */
	#dropUnusedState(provider: ProviderId): void {
		if (!this.#named.has(provider) && !this.#chat.has(provider)) this.#dropState(provider);
	}

	/** Unfollows and forgets `provider`'s rows; answers whether it had named definitions. */
	#dropState(provider: ProviderId): boolean {
		const state = this.#states.get(provider);
		if (state === undefined) return false;
		const had = state.definitions.size > 0;
		this.#unfollow(state);
		this.#states.delete(provider);
		this.#lists.delete(provider);
		return had;
	}

	/** `SessionModels` as held now (`undefined`: not yet, or no longer). */
	sessionModels(): Reference<typeof SessionModels> | undefined {
		return this.#held?.ref;
	}

	/** Calls `refresh` on each change of the definitions (the part's `again`); answers the stop. */
	listen(refresh: () => void): () => void {
		this.#listeners.add(refresh);
		return () => this.#listeners.delete(refresh);
	}

	/**
	 * Resolves once `SessionModels` is complete and each model in use of a listed provider is defined for that
	 * provider's current rows (or refused for them, reported, or no longer offered); cancelled first by `context` (the
	 * harness's bound), it fails naming the model providers still loading among `usable`.
	 */
	async ready(usable: readonly Held[], context: Context): Promise<void> {
		// What the settings name now may not have been reconciled yet (their change reaches this object on its own turn).
		this.sync();
		while (!this.#ready()) {
			try {
				await this.#next(context);
			} catch {
				const loading = usable.map(({ thing }) => thing).filter((thing) => this.#loading(thing));
				throw new PluginError(LOADING, `providers: the models of ${loading.join(", ")} are still loading`, {
					loading,
				});
			}
		}
	}

	/** Reconciles listed provider `provider`'s named `models`; answers whether its definitions changed. */
	#reconcile(held: Attached, provider: ProviderId, models: ReadonlySet<ModelId>): boolean {
		let state = this.#states.get(provider);
		if (state === undefined) {
			state = {
				offered: undefined,
				seen: undefined,
				refreshed: undefined,
				defined: undefined,
				rows: 0,
				stop: undefined,
				definitions: new Map(),
				fetching: new Map(),
				refused: new Map(),
				failed: new Map(),
			};
			this.#states.set(provider, state);
		}
		if (state.stop === undefined) this.#follow(held, provider, state);
		// Nothing is fetched before the rows say what the provider offers.
		const offered = state.offered;
		if (offered === undefined) return false;
		let changed = false;
		for (const model of [...(this.#chat.get(provider)?.keys() ?? [])]) {
			if (offered.has(model)) continue;
			this.#refuseChat(provider, model, ++this.#chatGeneration, this.#chatEpoch(provider));
			changed = true;
		}
		for (const model of models) {
			const pinned =
				!offered.has(model) &&
				Boolean(state.defined) &&
				choicesOf(this.#settings()).some((choice) => choice.provider === provider && choice.model === model);
			if (!offered.has(model) && !pinned) {
				changed = state.definitions.delete(model) || changed;
				continue;
			}
			if (
				state.definitions.get(model)?.rows === state.rows ||
				state.fetching.get(model) === state.rows ||
				state.refused.get(model) === state.rows
			)
				continue;
			this.#fetch(held, provider, state, model, pinned);
		}
		if (changed) this.#lists.delete(provider);
		return changed;
	}

	/**
	 * Fetches `provider`'s `model` for its current rows through `held`'s `SessionModels`; its answer counts only while the
	 * hold, the provider's state and its rows are still those it started for (else the reconciliation decides again).
	 */
	#fetch(held: Attached, provider: ProviderId, state: ProviderState, model: ModelId, pinned: boolean): void {
		const rows = state.rows;
		state.fetching.set(model, rows);
		state.failed.delete(model);
		const current = () =>
			this.#held === held && this.#states.get(provider) === state && state.fetching.get(model) === rows;
		void this.#definitionOf(held, provider, model, held.context, pinned).then(
			(found) => {
				if (!current()) return;
				state.fetching.delete(model);
				// Fetched against these rows, still offered.
				if (state.rows === rows && (pinned || state.offered?.has(model) === true)) {
					state.definitions.set(model, { defined: found, rows });
					this.#lists.delete(provider);
					this.#changed();
				} else this.sync();
			},
			(error: unknown) => {
				if (!current()) return;
				state.fetching.delete(model);
				reportError(`providers: the definition of ${model} (${provider})`, error, held.context);
				// Only the server's refusal says these rows can't give it; any other failure (a link down, a reload) is
				// tried again at the next reconciliation, the model loading meanwhile.
				if (error instanceof PluginError && error.code === NOT_OFFERED) {
					state.refused.set(model, rows);
					if (pinned && state.rows === rows && state.definitions.delete(model)) {
						this.#lists.delete(provider);
						this.#changed();
					}
					this.sync();
				} else {
					state.failed.set(model, rows);
					this.#wake();
				}
			},
		);
	}

	/**
	 * `provider`'s `model` through `held`'s `WorkerDefinitions`, under the model provider's id here: of the providers
	 * plugin's own kinds with its revision and its catalog headers apart, of another kind as that kind defines it.
	 */
	async #definitionOf(
		held: Attached,
		provider: ProviderId,
		model: ModelId,
		context: Context,
		pinned = false,
	): Promise<Defined> {
		// Granted to the session's own worker (`worker`): the only holder this runs as.
		const found = await held.definitions.definition!({ provider, model, ...(pinned ? { pinned } : {}) }, context);
		// pi-ai's definition (`unknown` in the schema: its kind or its account made it from pi-ai's model).
		const definition = found.definition as AnyModel;
		const alias = isModelType(definition, "chat")
			? { ...definition, underlyingProvider: definition.underlyingProvider ?? definition.provider, provider }
			: { ...definition, provider };
		if (found.kind === "plain") return { kind: "plain", model: alias };
		const { headers, ...rest } = alias;
		return { kind: "bound", model: rest, revision: found.revision, headers };
	}

	/**
	 * Settles once `provider`'s `model` is no longer defined at `revision` (another definition, none, the provider gone)
	 * or can't be (its rows refused it, its fetch failed, its rows no longer followed): the caller reads the definition
	 * then and refuses what it can't use; rejects when `signal` ends first.
	 */
	async #redefined(provider: ProviderId, model: ModelId, revision: string, signal: AbortSignal): Promise<void> {
		const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
		const held = this.#held;
		const inState = this.#states.get(provider)?.definitions.has(model) === true;
		const chat = this.#chat.get(provider)?.get(model)?.defined;
		if (chat !== undefined && !inState) {
			if (chat.kind !== "bound" || chat.revision !== revision) return;
			if (held === undefined) throw stillLoading();
			await this.#fetchChat(held, provider, model, context);
			return;
		}
		const typed = this.#typed.get(provider)?.get(model);
		if (typed !== undefined && !inState) {
			// Fetched for a call: fetched again now, for no reconciliation follows it.
			if (typed.kind !== "bound" || typed.revision !== revision) return;
			if (held === undefined) throw stillLoading();
			await this.#fetchTyped(held, provider, model, context);
			return;
		}
		for (;;) {
			const state = this.#states.get(provider);
			const now = state?.definitions.get(model);
			if (
				state === undefined ||
				now === undefined ||
				now.defined.kind !== "bound" ||
				now.defined.revision !== revision
			)
				return;
			if (
				state.stop === undefined ||
				state.refused.get(model) === state.rows ||
				state.failed.get(model) === state.rows
			)
				return;
			await this.#next(context);
		}
	}

	/** Follows listed provider `provider`'s rows under `held` until its state stops following them. */
	#follow(held: Attached, provider: ProviderId, state: ProviderState): void {
		const { context, cancel } = withCancel(held.context);
		state.stop = cancel;
		state.offered = undefined;
		const models = hold(ModelProviderModels, { provider: provider }, context);
		this.#watch(models.models, context, ({ rows: value }: { readonly rows: readonly ModelInfo[] }) => {
			// The same rows as before (a new hold's first frame, say) keep the definitions fetched against them.
			if (state.seen === undefined || !sameRows(state.seen, value)) {
				state.seen = value;
				state.rows++;
			}
			state.offered = new Set(value.map((info) => info.model));
		});
		this.#watch(models.defined, context, (value) => {
			// A new composition of the account (its configuration or its catalog changed a definition, perhaps one no row
			// shows): fetched again. Kept across holds like the refresh time.
			if (state.defined !== undefined && state.defined !== value) state.rows++;
			state.defined = value;
		});
		this.#watch(models.refreshedAt, context, (value) => {
			// A refresh may change the models' definitions (their prompt cache tiers, say) and no row: fetched again, for a
			// kind whose compositions aren't told (`defined` `""`: a composition's mark counts its refreshes already).
			// Kept across holds like the rows, so a refresh while none followed counts at the next one's first frame.
			const told = state.defined !== undefined && state.defined !== "";
			if (!told && state.refreshed !== undefined && !sameRefresh(state.refreshed, value)) state.rows++;
			state.refreshed = value;
		});
	}

	/**
	 * Stops following `state`'s rows: what they offer is unknown until it follows them again (its fetches are the hold's,
	 * fenced by it).
	 */
	#unfollow(state: ProviderState): void {
		state.stop?.();
		state.stop = undefined;
		state.offered = undefined;
		state.fetching.clear();
		// A request waiting for a model's next definition ends: none comes while the rows aren't followed.
		this.#wake();
	}

	/**
	 * Whether `SessionModels` is complete and each model in use of a listed provider is defined for its provider's
	 * current rows, refused for them, or not offered by them.
	 */
	#ready(): boolean {
		const held = this.#held;
		if (held?.providers === undefined || !held.complete) return false;
		const listed = new Set(held.providers);
		return choicesOf(this.#settings()).every(({ provider, model }) => {
			if (!listed.has(provider)) return true;
			const state = this.#states.get(provider);
			if (state?.offered === undefined) return false;
			return (
				(!state.offered.has(model) && state.defined === "") ||
				state.definitions.get(model)?.rows === state.rows ||
				state.refused.get(model) === state.rows
			);
		});
	}

	/** Whether listed provider `provider` is still loading: `SessionModels` doesn't list it yet, or a model in use isn't in. */
	#loading(provider: ProviderId): boolean {
		if (!(this.#held?.providers ?? []).includes(provider)) return true;
		const state = this.#states.get(provider);
		if (state?.offered === undefined) return true;
		return choicesOf(this.#settings()).some(
			(choice) =>
				choice.provider === provider &&
				(state.offered!.has(choice.model) || state.defined !== "") &&
				state.definitions.get(choice.model)?.rows !== state.rows &&
				state.refused.get(choice.model) !== state.rows,
		);
	}

	/** Follows `member` until `context` ends: each value told to `seen`, then everything reconciled. */
	#watch<T>(member: Watchable<T>, context: Context, seen: (value: T) => void): void {
		void member.watch(context).then(
			(watch) => {
				const aborted = () => context.abortSignal?.aborted === true;
				// A watch made as its context ended is stopped already: nothing to follow.
				if (aborted()) return;
				seen(watch.value);
				this.sync();
				// Reconciliation may have dropped this provider (its first rows evicted its last chat model), stopping the watch.
				if (aborted()) return;
				watch.start(async (call) => {
					if (call.kind !== "value") return;
					seen(call.value);
					this.sync();
				});
			},
			// The hold ended before a value (its context ended, or the worker lost its grant): nothing to follow.
			() => undefined,
		);
	}

	/** The definitions changed: the parts are given again (a new `Models`), the waits wake. */
	#changed(): void {
		// The listeners now: a refresh gives the part again, whose `again` adds its own listener during this loop.
		for (const refresh of [...this.#listeners]) refresh();
		this.#wake();
	}

	/** Wakes every wait for the next change. */
	#wake(): void {
		const waiters = [...this.#waiters];
		this.#waiters.clear();
		for (const wake of waiters) wake();
	}

	/** Resolves at the next change; rejects when `context` is cancelled (the waiter leaves nothing behind). */
	#next(context: Context): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const signal = context.abortSignal;
			if (signal?.aborted === true) return reject(signal.reason);
			const wake = () => {
				signal?.removeEventListener("abort", abort);
				resolve();
			};
			const abort = () => {
				this.#waiters.delete(wake);
				reject(signal?.reason);
			};
			signal?.addEventListener("abort", abort, { once: true });
			this.#waiters.add(wake);
		});
	}

	/**
	 * Kind `kind`'s request code: its current contribution's, loaded once per contribution (a reload's new contribution
	 * loads anew); a failed load is tried again at the next request.
	 */
	#load(kind: KindName): Promise<Provider> {
		const entry = this.#code(kind);
		if (entry === undefined)
			return Promise.reject(
				new PluginError(providersPlugin.id("no-code"), `providers: no request code for ${kind}`),
			);
		let loading = this.#loaded.get(entry);
		if (loading === undefined) {
			loading = entry.load();
			this.#loaded.set(entry, loading);
			loading.catch(() => {
				if (this.#loaded.get(entry) === loading) this.#loaded.delete(entry);
			});
		}
		return loading;
	}
}

/** The code of a refusal while the session's models are still loading. */
const LOADING = providersPlugin.id("loading");

/** The refusal of a call while `SessionModels` isn't held. */
function stillLoading(): PluginError {
	return new PluginError(LOADING, "providers: the session's models are still loading");
}

/** Whether `a` and `b` are the same refresh time. */
function sameRefresh(a: ModelsRefreshedAt, b: ModelsRefreshedAt): boolean {
	return a.kind === b.kind && (a.kind !== "refreshed" || (b.kind === "refreshed" && a.at === b.at));
}

/** Whether two frames of rows say the same, model by model and field by field. */
function sameRows(a: readonly ModelInfo[], b: readonly ModelInfo[]): boolean {
	return (
		a.length === b.length &&
		a.every((one, at) => {
			const other = b[at]!;
			return (
				one.model === other.model &&
				one.name === other.name &&
				one.reasoning === other.reasoning &&
				one.thinkingLevels.length === other.thinkingLevels.length &&
				one.thinkingLevels.every((level, i) => level === other.thinkingLevels[i]) &&
				one.contextWindow === other.contextWindow &&
				one.cost.input === other.cost.input &&
				one.cost.output === other.cost.output &&
				one.cost.cacheRead === other.cost.cacheRead &&
				one.cost.cacheWrite === other.cost.cacheWrite
			);
		})
	);
}

/** The model choices `settings` name now: the session's model and each conversation's own (none before they are known). */
function choicesOf(settings: SessionSettings | undefined | null): { provider: ProviderId; model: ModelId }[] {
	if (settings === undefined || settings === null || !settings.known) return [];
	const choices: { provider: ProviderId; model: ModelId }[] = [];
	if (settings.model !== null) choices.push(settings.model);
	for (const own of settings.conversations.values())
		if (own.model !== undefined && own.model !== null) choices.push(own.model);
	return choices;
}
