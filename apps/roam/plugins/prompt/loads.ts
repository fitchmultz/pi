// The session's AGENTS.md views: follow its authorized sources, keep their section keys, and render only its location.

import {
	awaitWithContext,
	BACKGROUND_CONTEXT,
	type Context,
	isChordError,
	type NativeWatchable,
	type Reference,
	type RefState,
	type ThingId,
	ThingsList,
	type Watchable,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { conversationKey, type Location } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import type { ConversationId, ExecutionEnv, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import type { Holding, InterfaceHeld, OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { AgentsFilesSwitches } from "./contract.ts";
import {
	type InstructionFile,
	type InstructionRead,
	type InstructionSnapshot,
	LocationInstructions,
	ServerInstructions,
} from "./instruction-sources.ts";
import { locationKey } from "./listed-location.ts";
import { type ContextFile, projectContextFiles } from "./project-context.ts";

const ALL_ON: AgentsFilesSwitches = { serverGlobal: true, machineGlobal: true, workingFolder: true };
const EMPTY: InstructionFile[] = [];
const DENIED = Symbol("instruction access denied");

type LocationView = {
	readonly location: Location;
	readonly ref: Reference<typeof LocationInstructions>;
	readonly working: View;
	readonly global: View;
	readonly close: () => void;
	name: string | undefined;
};

type GlobalView = {
	readonly ref: Reference<typeof ServerInstructions>;
	readonly view: View;
	readonly close: () => void;
};

/** A worker's references track only section keys. There is no worker-side file cache or filesystem watch. */
export class AgentsLoads {
	readonly #server: ExecutionEnv;
	readonly #locations = new Map<string, LocationView>();
	readonly #fallback = new Map<string | undefined, readonly string[]>();
	readonly #names = new Map<string, string>();
	readonly #attached = Promise.withResolvers<void>();
	readonly #own = withCancel(BACKGROUND_CONTEXT);
	readonly #changed = new Set<() => void>();
	#global: GlobalView | undefined;
	#runtime: Pick<WorkerRuntime, "host" | "session"> | undefined;
	#harnesses: NativeWatchable<OpenHarness | undefined> | undefined;
	#held: NativeWatchable<Holding | undefined | null> | undefined;
	#agent: ThingId | undefined;
	#agentReady: Promise<void> | undefined;
	#keys: readonly string[] = [];

	constructor(server: ExecutionEnv) {
		this.#server = server;
	}

	/** Attaches to the worker and its live harness. */
	attach(
		harnesses: NativeWatchable<OpenHarness | undefined>,
		runtime?: Pick<WorkerRuntime, "host" | "session">,
	): void {
		this.#harnesses = harnesses;
		this.#runtime = runtime;
		this.#findAgent();
		this.#attached.resolve();
	}

	/** Reads the names of live machines the agents hold when rendering their section keys. */
	attachHolding(held: NativeWatchable<Holding | undefined | null>): void {
		this.#held = held;
	}

	/** Follows the current locations, never the ones from a delayed change callback. */
	sync(): void {
		const open = this.#harnesses?.value;
		const wanted = new Map(
			Object.values(open?.locations.value ?? {}).map((location) => [locationKey(location), location]),
		);
		for (const [key, view] of this.#locations) {
			if (wanted.has(key)) continue;
			this.#locations.delete(key);
			view.close();
		}
		for (const key of this.#fallback.keys()) if (key !== undefined && !wanted.has(key)) this.#fallback.delete(key);
		for (const key of this.#names.keys()) if (!wanted.has(key)) this.#names.delete(key);
		if (open === undefined) {
			this.#global?.close();
			this.#global = undefined;
			this.#fallback.clear();
		} else {
			this.#global ??= this.#holdGlobal();
			for (const [key, location] of wanted) if (!this.#locations.has(key)) this.#holdLocation(key, location);
		}
		this.#learn();
	}

	/** Resolves once the current locations' keys are available for the first prompt. */
	async ready(context: Context): Promise<void> {
		await awaitWithContext(this.#attached.promise, context);
		this.#findAgent();
		if (this.#agentReady !== undefined) await awaitWithContext(this.#agentReady, context);
		this.sync();
		const open = this.#harnesses?.value;
		const locations = [
			...new Map(
				Object.values(open?.locations.value ?? {}).map((location) => [locationKey(location), location]),
			).values(),
		];
		await Promise.all(
			locations.length === 0
				? [this.#filesAt(undefined, undefined, ALL_ON, context)]
				: locations.map(async (location) =>
						this.#filesAt(location, await open?.env(location, context), ALL_ON, context),
					),
		);
	}

	/** The potential section keys across this session, in prompt order. */
	get keys(): readonly string[] {
		return this.#keys;
	}

	/** A section set keeps the names it was compiled with for any request already using it. */
	names(): ReadonlyMap<string, string> {
		return new Map(this.#names);
	}

	/** Calls `changed` when the set of section keys changes. */
	onKeys(changed: () => void): () => void {
		this.#changed.add(changed);
		return () => this.#changed.delete(changed);
	}

	/** The enabled files for this request, including direct reads when its source cannot watch. */
	async files(
		conversation: ConversationId | undefined,
		env: ExecutionEnv | undefined,
		switches: AgentsFilesSwitches,
		context: Context,
		names?: ReadonlyMap<string, string>,
	): Promise<readonly ContextFile[]> {
		const location =
			conversation === undefined
				? undefined
				: await this.#harnesses?.value?.location(conversationKey(conversation), context);
		return this.#filesAt(location, env, switches, context, names);
	}

	/** Releases the shared sources; the server stops a watch when its last holder leaves. */
	close(): void {
		this.#own.cancel();
		this.#global?.close();
		for (const view of this.#locations.values()) view.close();
		this.#locations.clear();
		this.#global = undefined;
		this.#runtime = undefined;
		this.#harnesses = undefined;
		this.#held = undefined;
		this.#agent = undefined;
		this.#changed.clear();
		this.#fallback.clear();
		this.#names.clear();
		this.#keys = [];
	}

	async #filesAt(
		location: Location | undefined,
		env: ExecutionEnv | undefined,
		switches: AgentsFilesSwitches,
		context: Context,
		names?: ReadonlyMap<string, string>,
	) {
		this.#global ??= this.#holdGlobal();
		const server = this.#global;
		const key = location === undefined ? undefined : locationKey(location);
		const at = env === undefined || key === undefined ? undefined : this.#locations.get(key);
		const here = location === undefined ? undefined : this.#machine(location.machine);
		const remote =
			env !== undefined && (here === undefined ? env.id !== this.#server.id : here.kind !== ThisDevice.name);
		const machineGlobal = switches.machineGlobal && remote;
		const working = switches.workingFolder && env !== undefined;
		const prefix = remote ? (here?.ref.name.value ?? env.id) : undefined;
		if (at !== undefined) at.name = prefix;
		if (key !== undefined && prefix !== undefined) this.#names.set(key, prefix);
		const [serverFiles, machineFiles, workingFiles] = await Promise.all([
			switches.serverGlobal ? server?.view.current(context) : EMPTY,
			machineGlobal ? at?.global.current(context) : EMPTY,
			working ? at?.working.current(context) : EMPTY,
		]);
		context.abortSignal?.throwIfAborted();
		const denied = machineFiles === DENIED || workingFiles === DENIED || gone(at?.ref.state.value);
		const serverDenied = serverFiles === DENIED || gone(server?.ref.state.value);
		// Read only unavailable components through the caller's environment, using the same precedence as followed files.
		const provided = {
			serverGlobal: serverDenied ? EMPTY : serverFiles,
			machineGlobal: denied ? EMPTY : machineFiles,
			workingFolder: denied ? EMPTY : workingFiles,
			remote,
			registeredName: key === undefined ? undefined : names?.get(key),
		};
		const files = await projectContextFiles(
			switches,
			this.#server,
			denied ? undefined : env,
			context,
			prefix,
			provided,
		);
		if (!this.#own.context.abortSignal?.aborted) {
			const keys = files.map(({ key }) => key);
			if (
				provided.serverGlobal !== undefined &&
				provided.machineGlobal !== undefined &&
				provided.workingFolder !== undefined
			) {
				if (switches.serverGlobal && switches.machineGlobal && switches.workingFolder) this.#fallback.delete(key);
			} else if (switches.serverGlobal && switches.machineGlobal && switches.workingFolder) {
				this.#fallback.set(key, keys);
			} else if (keys.length > 0) {
				this.#fallback.set(key, [...new Set([...(this.#fallback.get(key) ?? []), ...keys])]);
			}
			this.#learn();
		}
		return files;
	}

	#findAgent(): void {
		const runtime = this.#runtime;
		if (runtime === undefined || this.#agent !== undefined || this.#agentReady !== undefined) return;
		const ref = runtime.host.hold(
			ThingsList,
			{ workspace: runtime.session, kind: AgentKind.name, from: "here" },
			this.#own.context,
		);
		this.#agentReady = ref.list
			.watch(this.#own.context)
			.then(async (list) => {
				if (!this.#own.context.abortSignal?.aborted) this.#agent = list.value.rows[0]?.thing;
				await list.stop();
				this.sync();
			})
			.catch(() => {
				/* An unavailable list leaves direct reads in use until the next readiness. */
			})
			.finally(() => {
				ref.release();
				this.#agentReady = undefined;
			});
	}

	#holdGlobal(): GlobalView | undefined {
		const runtime = this.#runtime;
		if (runtime === undefined || this.#own.context.abortSignal?.aborted) return undefined;
		const own = withCancel(this.#own.context);
		const ref = runtime.host.hold(ServerInstructions, { session: runtime.session }, own.context);
		return {
			ref,
			view: new View(
				ref.state,
				ref.snapshot,
				(args, ctx) => ref.current(args, ctx),
				() => this.#learn(),
				own.context,
			),
			close: () => {
				own.cancel();
				ref.release();
			},
		};
	}

	#holdLocation(key: string, location: Location): LocationView | undefined {
		const runtime = this.#runtime;
		const agent = this.#agent;
		if (runtime === undefined || agent === undefined || this.#own.context.abortSignal?.aborted) return undefined;
		const own = withCancel(this.#own.context);
		const ref = runtime.host.hold(
			LocationInstructions,
			{ session: runtime.session, agent, ...location },
			own.context,
		);
		const changed = () => this.#learn();
		const view = {
			location,
			ref,
			working: new View(ref.state, ref.working, (args, ctx) => ref.workingNow(args, ctx), changed, own.context),
			global: new View(ref.state, ref.global, (args, ctx) => ref.globalNow(args, ctx), changed, own.context),
			close: () => {
				own.cancel();
				ref.release();
			},
			name: undefined,
		};
		this.#locations.set(key, view);
		return view;
	}

	#machine(machine: MachineId): InterfaceHeld<typeof Machine> | undefined {
		for (const things of this.#held?.value?.things.values() ?? [])
			for (const held of things)
				if (held.thing === machine && held.implements === Machine.name) {
					// An implementing kind has the interface's machine name, hidden by the generic HeldThing type.
					return held as unknown as InterfaceHeld<typeof Machine>;
				}
		return undefined;
	}

	#learn(): void {
		const global = this.#global?.ref.state.value.kind === "live" ? this.#global.view.keys : [];
		const lists: (readonly string[])[] = [global];
		for (const [key, view] of this.#locations) {
			if (view.ref.state.value.kind !== "live") continue;
			const machine = this.#machine(view.location.machine);
			const prefix =
				machine === undefined ? view.name : machine.kind === ThisDevice.name ? undefined : machine.ref.name.value;
			if (prefix !== undefined) this.#names.set(key, prefix);
			// Keep keys for each switch even if another switch's file aliases it under a different path.
			lists.push([
				...global,
				...view.global.keys.map((path) => sectionKey(path, prefix)),
				...view.working.keys.map((path) => sectionKey(path, prefix)),
			]);
		}
		const keys = mergeKeys([...lists, ...this.#fallback.values()]);
		if (keys.length === this.#keys.length && keys.every((key, i) => key === this.#keys[i])) return;
		this.#keys = keys;
		for (const changed of [...this.#changed]) changed();
	}
}

/** An ended or denied grant is not an unavailable watch. Don't read through it. */
function gone(state: RefState | undefined): boolean {
	return state?.kind === "ended" || (state?.kind === "failed" && state.cause.kind === "denied");
}

/** A followed snapshot. During a refresh the old keys stay registered; requests join the active read. */
class View {
	readonly #reference: NativeWatchable<RefState>;
	readonly #state: Watchable<InstructionSnapshot>;
	readonly #read: (args: { readonly known?: string }, context: Context) => Promise<InstructionRead>;
	#last: readonly string[] = [];

	constructor(
		reference: NativeWatchable<RefState>,
		state: Watchable<InstructionSnapshot>,
		read: (args: { readonly known?: string }, context: Context) => Promise<InstructionRead>,
		changed: () => void,
		context: Context,
	) {
		this.#reference = reference;
		this.#state = state;
		this.#read = read;
		void reference
			.watch(context)
			.then((watch) => {
				if (!context.abortSignal?.aborted) watch.start(async () => changed());
			})
			.catch(() => {});
		const take = (value: InstructionSnapshot) => {
			if (value.kind !== "ready") return;
			this.#last = fileKeys(value.files);
			changed();
		};
		void state
			.watch(context)
			.then((watch) => {
				if (context.abortSignal?.aborted) return;
				watch.start(async (call) => {
					if (call.kind === "value") take(call.value);
				});
				take(watch.value);
			})
			.catch(() => {});
	}

	get keys(): readonly string[] {
		return this.#last;
	}

	async current(context: Context): Promise<readonly InstructionFile[] | typeof DENIED | undefined> {
		try {
			let value: InstructionSnapshot | undefined;
			try {
				if (this.#reference.value.kind === "live") value = this.#state.value;
			} catch {
				/* The reference is still opening. */
			}
			if (value?.kind === "unwatched") return undefined;
			const answer = await this.#read(value?.kind === "ready" ? { known: value.revision } : {}, context);
			if (this.#reference.value.kind !== "live") return undefined;
			if (answer.kind === "unchanged") {
				// The answer names exactly the revision read before the call, even if a newer watch frame arrived meanwhile.
				return value?.kind === "ready" ? value.files : undefined;
			}
			if (answer.kind !== "ready") return undefined;
			this.#last = fileKeys(answer.files);
			return answer.files;
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			// The method can be refused before the watch sees the new reference state.
			if (isChordError(error, "forbidden")) return DENIED;
			return undefined;
		}
	}
}

function fileKeys(files: readonly InstructionFile[]): readonly string[] {
	return files.filter(({ text }) => text !== "").map(({ path }) => path);
}

function sectionKey(path: string, prefix: string | undefined): string {
	return prefix === undefined ? path : `${prefix}:${path}`;
}

/** Insert each new key beside the nearest already-known key from the same ordered source. */
function mergeKeys(lists: readonly (readonly string[])[]): readonly string[] {
	const keys: string[] = [];
	for (const list of lists) {
		let at = 0;
		for (const key of list) {
			const found = keys.indexOf(key);
			if (found === -1) keys.splice(at++, 0, key);
			else at = found + 1;
		}
	}
	return keys;
}
