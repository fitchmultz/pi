// Shared object fixtures: stores, dependencies, and a restartable counter.

import { type Context, BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import { arr, int, local, method, obj, str } from "../../../src/contracts/index.ts";
import type { Principal } from "../../../src/data/index.ts";
import { defineDocument } from "../../../src/documents/index.ts";
import {
	defineFacet,
	type FacetHost,
	type FacetSelf,
	type Host,
	type ReloadReport,
	type Self,
} from "../../../src/host/index.ts";
import { constant, type Watchable } from "../../../src/state/index.ts";

/** An in-memory document containing a list of strings. */
export const List = defineDocument("list", {
	schema: obj({ items: arr(str()) }),
	version: 1,
	initial: () => ({ items: [] }),
});

/** An in-memory counter document specification. */
export const COUNTER = { schema: obj({ n: int() }), version: 1, initial: () => ({ n: 0 }) } as const;

/** A host-lifetime store with a list document. */
export const Store = local("app.store", {
	version: 1,
	params: {},
	members: { count: int(), add: method(obj({ text: str() })), clear: method() },
});

/** A page keyed by id whose factory can read the store. */
export const Page = local("app.page", { version: 1, params: { id: int() }, members: { label: str(), slow: method() } });

/** The store: a list document, its count, and methods to add and clear. */
export function serveStore(self: Self): {
	count: Watchable<number>;
	add: (args: { text: string }, context: Context) => Promise<null>;
	clear: (context: Context) => Promise<null>;
} {
	const list = self.document(List);
	return {
		count: self.derive([list], ([l]) => l.items.length),
		add: async ({ text }, ctx): Promise<null> => {
			await list.change((draft) => draft.items.push(text), ctx);
			return null;
		},
		clear: async (ctx): Promise<null> => {
			await list.retire(ctx);
			return null;
		},
	};
}

/** A service whose lifetime follows its references. */
export const Svc = local("app.svc", { version: 1, params: { id: int() }, members: { n: int() } });

/** A dependency with the lifetime of the host. */
export const Core = local("app.core", { version: 1, params: {}, members: { n: int() } });

/**
 * A factory with one native whose open throws "offline" on the attempts `fails` picks (counted from 1), and the times
 * (fake, from 0) of its attempts. `gate`, when given, holds every open that does not fail until it resolves.
 */
export function flaky(
	fails: (attempt: number) => boolean,
	gate?: Promise<void>,
): {
	times: number[];
	factory: (params: unknown, self: Self) => { n: Watchable<number> };
} {
	const times: number[] = [];
	const factory = (_: unknown, self: Self) => {
		times.push(Date.now());
		const attempt = times.length;
		self.open(
			async () => {
				if (fails(attempt)) {
					throw new Error("offline");
				}
				await gate;
				return null;
			},
			() => {},
		);
		return { n: constant(attempt) };
	};
	return { times, factory };
}

/** Reloads `host`'s plugin `@test/app` (as `loaded` names it) with a facet whose setup is `setup`. */
export function reloadApp(host: Host, setup: (host: FacetHost, self: FacetSelf) => void): Promise<ReloadReport> {
	return host.reload([{ name: "@test/app", facet: defineFacet(setup) }], context);
}

/** A local object with empty params: a counter document, `bump` (which waits for `gate` when given) and `label`. */
export const Pure = local("app.pure", {
	version: 1,
	params: {},
	members: { n: int(), label: str(), bump: method(undefined, int()) },
});

/** Serves `Pure` labelled `label`; `bump` adds `by`, first awaiting `gates.shift()` when one is queued. */
export function servePure<P extends Principal>(
	h: FacetHost<P>,
	label: string,
	by: number,
	gates: Promise<void>[] = [],
): void {
	h.serve(Pure, (_, self) => {
		const doc = self.document(defineDocument("pure", COUNTER));
		return {
			n: self.derive([doc], ([d]) => d.n),
			label: constant(label),
			bump: async (ctx: Context) => {
				await gates.shift();
				await doc.change((draft) => {
					draft.n += by;
				}, ctx);
				return doc.value.n;
			},
		};
	});
}
