// An observable runtime and host fixtures that serve its values.

import { expectTypeOf } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import { int, local, obj, str } from "../../../src/contracts/index.ts";
import type { Principal } from "../../../src/data/index.ts";
import type { Op } from "../../../src/delta/index.ts";
import {
	defineFacet,
	type Facet,
	type FollowAttach,
	type FollowObserver,
	type Host,
	type HostError,
	type Reference,
} from "../../../src/host/index.ts";
import { defineRegistry } from "../../../src/registries/index.ts";
import type { Batch } from "../../../src/state/batch.ts";
import type { Watchable, WatchEnd } from "../../../src/watch.ts";
import { deferred, loaded, must } from "../../support.ts";
import { hostImplementation } from "./host.ts";

/** The value published by the test runtime. */
export type Count = { readonly n: number };

/** A runtime with synchronous observers, as Durable's views have them. */
export class Runtime {
	value: Count;
	readonly observers = new Set<FollowObserver<Count>>();
	attachments = 0;
	detached = 0;
	/** Resolves the next attachment when set (an attachment that takes time). */
	gate: Promise<void> | undefined;
	absent = false;
	/** What its attachments reject with, when set (a runtime that cannot be observed). */
	rejects: Error | undefined;

	constructor(n = 0) {
		this.value = { n };
	}

	readonly attach: FollowAttach<Count> = async (observer) => {
		this.observers.add(observer);
		this.attachments++;
		await this.gate;
		if (this.rejects !== undefined) {
			this.observers.delete(observer);
			throw this.rejects;
		}
		if (this.absent) {
			return;
		}
		return {
			value: this.value,
			detach: () => {
				this.observers.delete(observer);
				this.detached++;
			},
		};
	};

	/** One change: every observer advanced with its ops. */
	set(n: number, retired = false): void {
		const ops: Op[] = [["s", ["n"], n]];
		this.value = { n };
		for (const observer of this.observers) {
			observer.advance({ kind: "value", value: this.value, ops, retired }, context);
		}
	}

	end(end: WatchEnd): void {
		for (const observer of Array.from(this.observers)) {
			observer.end(end);
		}
		this.observers.clear();
	}
}

/** A local object exposing a followed value and a derived sum. */
export const View = local("app.view", { version: 1, params: {}, members: { a: obj({ n: int() }), sum: int() } });

/** Serves `View`, following `a` and `b`, its `sum` a derive over both (its computes counted). */
export async function served(
	a = new Runtime(),
	b = new Runtime(),
): Promise<{
	host: Host;
	errors: HostError[];
	view: Reference<typeof View>;
	a: Runtime;
	b: Runtime;
	batch: Batch;
	computes: () => number;
}> {
	let computes = 0;
	const { host, errors } = await loaded((h) =>
		h.serve(View, (_, self) => {
			const left = self.follow(a.attach);
			const right = self.follow(b.attach);
			const sum = self.derive([left, right], ([x, y]) => {
				computes++;
				return x.n + y.n;
			});
			return { a: left, sum };
		}),
	);
	const view = await host.get(View, {}, context);
	const batch = hostImplementation(host).batch;
	return { host, errors, view, a, b, batch, computes: () => computes };
}

/** The runtime followed now, as a registry gives it (p3's harness): `undefined` while there is none. */
export const Runtimes = defineRegistry<Pick<Runtime, "attach"> | undefined, Pick<Runtime, "attach"> | undefined>(
	"app.runtimes",
	{ version: 1 },
);

/** The host-lifetime object contributing the runtime given now (a harness plugin's object). */
export const Giver = local("app.giver", { version: 1, params: {}, members: {} });

/** An object following the runtime given now: ended with its last reference (non-empty params). */
export const Follower = local("app.follower", { version: 1, params: { id: str() }, members: { a: obj({ n: int() }) } });

/**
 * A host serving `Runtimes` (its first contribution's value), `Giver` with `first` given, and `Follower` over the
 * registry; `give` replaces the runtime given, as a reload of the runtime's plugin does (`undefined`: withdrawn).
 */
export async function overRuntimes(first: Runtime | undefined): Promise<{
	host: Host;
	errors: HostError[];
	give: (runtime: Runtime | undefined) => void;
	hold: () => Reference<typeof Follower>;
}> {
	// The first runtime given is let go of once given: a factory keeps what it reads.
	const control: { first: Runtime | undefined; give?: (runtime: Runtime | undefined) => void } = { first };
	const { host, errors } = await loaded(
		(h) => {
			h.serve(Runtimes, { compose: (table) => table[0]?.value });
			h.serve(Giver, (_, self) => {
				const given = self.writable(control.first);
				self.contribute(Runtimes, given);
				control.give = (runtime) => given.set(runtime);
				return {};
			});
			h.serve(Follower, (_, self) => {
				const runtimes = self.registry(Runtimes);
				self.retryOn(runtimes);
				const a = self.follow(runtimes, (runtime, observer, ctx) => runtime.attach(observer, ctx));
				expectTypeOf(a).toEqualTypeOf<Watchable<Count>>();
				return { a };
			});
		},
		{ readyTimeout: 500 },
	);
	control.first = undefined;
	const give = (runtime: Runtime | undefined) => must(control.give)(runtime);
	return { host, errors, give, hold: () => host.hold(Follower, { id: "1" }, context) };
}

/** A runtime whose next attachment waits for `open()`. */
export function gated(n = 0): { readonly runtime: Runtime; open: () => void } {
	const runtime = new Runtime(n);
	const gate = deferred();
	runtime.gate = gate.promise;
	return { runtime, open: () => gate.resolve() };
}

/** The ops of a replacement with `n`. */
export const replaced = (n: number): { kind: "value"; value: Count; ops: Op[]; retired: false } => ({
	kind: "value",
	value: { n },
	ops: [["r", { n }]],
	retired: false,
});

/** The registry's second contributor (a registry recomposing for another contribution). */
export const Giver2 = local("app.giver2", { version: 1, params: {}, members: {} });

/** The follower's plugin: `Follower` over `Runtimes`, retried on it. */
export function follower(): Facet<Principal> {
	return defineFacet((h) =>
		h.serve(Follower, (_, self) => {
			const runtimes = self.registry(Runtimes);
			self.retryOn(runtimes);
			return { a: self.follow(runtimes, (runtime, observer, ctx) => runtime.attach(observer, ctx)) };
		}),
	);
}
