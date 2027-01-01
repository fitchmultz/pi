// Own-worker references admit live places; server-local objects own the actual watches, one per source.

import {
	allow,
	awaitWithContext,
	type Context,
	constant,
	deny,
	type FacetHost,
	KindName,
	type NativeWatchable,
	oneOf,
	type PiRoamPrincipal,
	type Self,
} from "@earendil-works/pi-roam/v1";
import { Machine, MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, type ExecutionEnv, givesTo, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { InstructionReader, READING, UNAVAILABLE } from "./instruction-reader.ts";
import {
	InstructionMembers,
	type InstructionRead,
	type InstructionSnapshot,
	LocationInstructions,
	ServerInstructions,
} from "./instruction-sources.ts";
import { ListedFolder } from "./listed-location.ts";
import { promptPlugin } from "./plugin.ts";

const ServerSource = promptPlugin.local("server-instruction-source", {
	version: 1,
	// Keyed Chord locals live only while held; empty params would start a watch at boot and keep it until shutdown.
	params: { scope: oneOf("global") },
	members: InstructionMembers,
});

const MachineSource = promptPlugin.local("machine-instruction-source", {
	version: 1,
	params: { machine: MachineId, kind: KindName, folder: ListedFolder },
	members: InstructionMembers,
});

const EMPTY: InstructionSnapshot = { kind: "ready", revision: "", files: [] };
const NOT_OWN = deny("prompt: a session's own worker only");
const UNPLACED = deny("prompt: instructions require Work at the session's current location");
const ENDED = deny("prompt: this session's work ended");

/** Share raw file reads only after the worker is separately admitted, including current location and Work. */
export function serveInstructionSources(host: FacetHost<PiRoamPrincipal>, server: ExecutionEnv): void {
	host.serve(ServerSource, (_params, self) => serveSource(self, undefined, async () => server));
	host.serve(MachineSource, ({ machine, kind, folder }, self) => {
		const keeper = self.registry(MachineConnections);
		return serveSource(
			self,
			folder === "" ? undefined : folder,
			async (ctx) => (await keeper.value.reach(machine, kind, ctx))?.env,
			keeper,
		);
	});
	host.serve(
		ServerInstructions,
		(_params, _principal, _admitted, self) => {
			const source = self.get(ServerSource, { scope: "global" });
			return { snapshot: source.snapshot, current: (args, ctx) => source.current(args, ctx) };
		},
		{
			admit: ({ session }, principal, self) => {
				if (principal.kind !== "worker" || principal.session !== session) {
					return constant(NOT_OWN);
				}
				const access = self.get(SessionAccess, { session, callerKey: callerKey(principal) }).answer;
				return self.derive([access], ([allowed]) => (allowed === null ? ENDED : allow({})));
			},
		},
	);
	host.serve(
		LocationInstructions,
		({ machine, folder }, _principal, { kind }, self) => {
			const working = self.get(MachineSource, { machine, kind, folder });
			const global = kind === ThisDevice.name ? undefined : self.get(MachineSource, { machine, kind, folder: "" });
			return {
				working: working.snapshot,
				workingNow: (args, ctx) => working.current(args, ctx),
				global: global?.snapshot ?? constant(EMPTY),
				globalNow: (args, ctx) => global?.current(args, ctx) ?? Promise.resolve(EMPTY),
			};
		},
		{
			admit: ({ session, agent: thing, machine, folder }, principal, self) => {
				if (principal.kind !== "worker" || principal.session !== session) {
					return constant(NOT_OWN);
				}
				const access = self.get(SessionAccess, { session, callerKey: callerKey(principal) }).answer;
				const agent = self.get(AgentKind.contract, { workspace: session, thing });
				const gives = givesTo(self, session, { kind: "agent", session });
				return self.derive(
					[access, gives, agent.location, agent.main, agent.settings, agent.archivedSubagents],
					([allowed, given, base, main, settings, archived]) => {
						const answer = Object.hasOwn(given, machine) ? given[machine] : undefined;
						if (allowed?.agentThing !== thing) {
							return ENDED;
						}
						if (answer?.implements !== Machine.name || !answer.ticks.includes("work")) {
							return UNPLACED;
						}
						const matches = (at: Location | null | undefined) => at?.machine === machine && at.folder === folder;
						const own = settings.rows.find(({ conversation }) => conversation === main)?.location;
						return matches(own === undefined ? base : own) ||
							settings.rows.some(
								({ conversation, location }) =>
									matches(location) && !archived.rows.some((row) => row.conversation === conversation),
							)
							? allow({ kind: answer.kind })
							: UNPLACED;
					},
				);
			},
		},
	);
}

/** Keeps the reader tied to the current server keeper connection and the local object's lifetime. */
function serveSource(
	self: Self<PiRoamPrincipal>,
	folder: string | undefined,
	env: (context: Context) => Promise<ExecutionEnv | undefined>,
	keeper?: NativeWatchable<unknown>,
) {
	const snapshot = self.writable<InstructionSnapshot>(READING);
	const opened = self.open(
		async (ctx) => new Source(env, folder, (value) => snapshot.set(value), ctx),
		(source) => source.close(),
	);
	if (keeper !== undefined) {
		self.on(keeper, async () => opened.value.rebind());
	}
	self.onLive(async () => opened.value.rebind());
	return {
		snapshot: self.derive([snapshot], ([value]) => value),
		current: async ({ known }: { readonly known?: string }, ctx: Context): Promise<InstructionRead> => {
			const next = await awaitWithContext(opened.value.current(), ctx);
			return next.kind === "ready" && next.revision === known ? { kind: "unchanged" } : next;
		},
	};
}

class Source {
	readonly #env: (context: Context) => Promise<ExecutionEnv | undefined>;
	readonly #folder: string | undefined;
	readonly #publish: (snapshot: InstructionSnapshot) => void;
	readonly #ctx: Context;
	#binding: { readonly env: ExecutionEnv; readonly reader: InstructionReader } | undefined;
	#checking: Promise<void> | undefined;
	#again = false;
	#closed = false;

	constructor(
		env: (context: Context) => Promise<ExecutionEnv | undefined>,
		folder: string | undefined,
		publish: (snapshot: InstructionSnapshot) => void,
		ctx: Context,
	) {
		this.#env = env;
		this.#folder = folder;
		this.#publish = publish;
		this.#ctx = ctx;
	}

	async current(): Promise<InstructionSnapshot> {
		if (this.#binding === undefined) {
			await this.rebind();
		}
		while (!this.#closed) {
			if (this.#checking !== undefined) {
				await this.#checking;
			}
			const binding = this.#binding;
			if (binding === undefined) {
				break;
			}
			const snapshot = await binding.reader.current();
			if (binding === this.#binding && this.#checking === undefined) {
				return snapshot;
			}
		}
		return UNAVAILABLE;
	}

	rebind(): Promise<void> {
		if (this.#closed) {
			return Promise.resolve();
		}
		this.#again = true;
		this.#checking ??= this.#reach().finally(() => {
			this.#checking = undefined;
		});
		return this.#checking;
	}

	async #reach(): Promise<void> {
		while (this.#again && !this.#closed) {
			this.#again = false;
			const env = await this.#env(this.#ctx).catch(() => undefined);
			if (!this.#active()) {
				return;
			}
			if (this.#binding?.env === env && env !== undefined) {
				continue;
			}
			const previous = this.#binding;
			this.#binding = undefined;
			this.#publish(UNAVAILABLE);
			await previous?.reader.close();
			if (env === undefined || !this.#settled()) {
				continue;
			}
			const reader = new InstructionReader(
				env,
				this.#folder,
				(value) => {
					if (this.#binding?.reader === reader) {
						this.#publish(value);
					}
				},
				this.#ctx,
			);
			this.#binding = { env, reader };
			this.#publish(READING);
		}
	}

	async close(): Promise<void> {
		this.#closed = true;
		await this.#checking;
		await this.#binding?.reader.close();
	}

	#active(): boolean {
		return !this.#closed && this.#ctx.abortSignal?.aborted !== true;
	}

	#settled(): boolean {
		return this.#active() && !this.#again;
	}
}
