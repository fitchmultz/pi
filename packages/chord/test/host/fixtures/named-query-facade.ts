// Shared person store, facade chain, readers, and lifetime probes.

import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import {
	arr,
	bool,
	int,
	listOf,
	local,
	method,
	type NamedQuery,
	obj,
	oneOf,
	queries,
	str,
} from "../../../src/contracts/index.ts";
import { createHost, defineFacet, type Host, type HostError, type Self } from "../../../src/host/index.ts";
import { inArray } from "../../../src/store/expression.ts";
import { query } from "../../../src/store/query.ts";
import type { ChordStore } from "../../../src/store/store.ts";
import { defineTable } from "../../../src/store/table.ts";
import { delivered, memoryStore } from "../../support.ts";
import type { Plugin } from "./named-query-join.ts";

/** A projected person row. */
export const Person = obj({ id: str(), name: str() });
/** The person store table. */
export const PersonRows = defineTable("person-rows", { version: 1, columns: { id: str(), name: str() }, key: ["id"] });
/** Arguments shared by the store and every facade. */
export const OfIds = obj({ ids: arr(str()) });
/** The contract owning the person rows and queries. */
export const PersonStore = local("app.person-store", {
	version: 1,
	params: {},
	members: {
		persons: queries(Person, { ofIds: OfIds, all: obj({}) }),
		put: method(obj({ id: str(), name: str() })),
	},
});
/** A facade exposing a subset of the person store queries. */
export const People = local("app.people", {
	version: 1,
	params: {},
	members: { persons: queries(Person, { ofIds: OfIds }) },
});
/** A second facade re-exposing People’s queries. */
export const Directory = local("app.directory", {
	version: 1,
	params: {},
	members: { names: queries(Person, { ofIds: OfIds }) },
});
/** A facade exposing two members through the same reference. */
export const Twice = local("app.twice", {
	version: 1,
	params: {},
	members: { persons: queries(Person, { ofIds: OfIds }), again: queries(Person, { ofIds: OfIds }) },
});
const TwoRefs = local("app.two-refs", {
	version: 1,
	params: {},
	members: { persons: queries(Person, { ofIds: OfIds }), again: queries(Person, { ofIds: OfIds }) },
});
/** A facade re-exposing both of Twice’s members. */
export const OverTwice = local("app.over-twice", {
	version: 1,
	params: {},
	members: { persons: queries(Person, { ofIds: OfIds }), again: queries(Person, { ofIds: OfIds }) },
});
/** A reader of a named query through a configurable path. */
export const Names = local("app.names", {
	version: 1,
	params: { via: oneOf("store", "people", "directory", "twice", "two-refs", "over-twice"), ids: str() },
	members: {
		rows: obj({ rows: arr(Person), more: bool() }),
		count: int(),
		list: listOf(Person),
		more: method(),
	},
});

/**
 * What a test keeps of the objects, weakly: the store's `ofIds` declarations, `People`'s references to the store and
 * the readers' references to what they read.
 */
export type FacadeProbe = { stores: WeakRef<object>[]; sources: WeakRef<object>[]; readers: WeakRef<object>[] };

/** What a test's person store does besides serving: see `personStore`. */
type StoreOptions = {
	/** Gets each attempt's way to fail it live (a followed runtime's failure: the store fails `transient`, retries). */
	readonly failing?: (fail: () => void) => void;
	/** Holds each attempt's activation in a native's open: `entered` once it opens, live once `release` resolved. */
	readonly opening?: { readonly entered: () => void; readonly release: Promise<void> };
	/** Its first native's open reads the second before that one opened: Chord fails the attempt `not_ready`. */
	readonly earlyNative?: boolean;
	/** An id its `ofIds` builder throws for, and the error it throws (its message given). */
	readonly refuses?: { readonly id: string; readonly error: (message: string) => Error };
};

/** The person store's plugin; a new one per call (a reload restarts its object). */
export function personStore(probe: FacadeProbe, { failing, opening, earlyNative, refuses }: StoreOptions = {}): Plugin {
	return {
		name: "@test/person-store",
		facet: defineFacet((h) => {
			h.serve(PersonStore, (_, self) => {
				if (failing !== undefined) {
					self.follow(async (observer) => {
						failing(() => observer.end({ kind: "failed", error: new Error("the runtime failed") }));
						return { value: null, detach: () => {} };
					});
				}
				if (earlyNative === true) {
					self.open(
						async () => later.value,
						() => {},
					);
					const later = self.open(
						async () => 1,
						() => {},
					);
				}
				if (opening !== undefined) {
					self.open(
						async () => {
							opening.entered();
							await opening.release;
							return null;
						},
						async () => {},
					);
				}
				const table = self.table(PersonRows);
				const persons = self.queries(
					table,
					{ map: (row) => ({ id: row.id, name: row.name }) },
					{
						// Runs on the key's index: an `inArray` of keys, ordered by the key.
						ofIds: ({ ids }: { ids: string[] }) => {
							if (refuses !== undefined && ids.includes(refuses.id)) {
								throw refuses.error(`no query for "${refuses.id}"`);
							}
							return query(PersonRows)
								.where((r) => inArray(r.id, ids))
								.orderBy((r) => r.id);
						},
						all: (_args: Record<string, never>) => query(PersonRows).orderBy((r) => r.id),
					},
				);
				probe.stores.push(new WeakRef(persons.ofIds));
				return {
					persons,
					put: async (row, ctx) => {
						await self.tx(async (tx) => tx.put(table, row), ctx);
						return null;
					},
				};
			});
		}),
	};
}

/**
 * The facades' plugin, `People` over the store and `Directory` over `People`; a new one per call. `closing`, when given,
 * holds each `People` attempt's teardown (a native's close) until `closing.release` resolves.
 */
export function facades(
	probe: FacadeProbe,
	closing?: { readonly entered: () => void; readonly release: Promise<void> },
): Plugin {
	return {
		name: "@test/facades",
		facet: defineFacet((h) => {
			h.serve(People, (_, self) => {
				if (closing !== undefined) {
					self.open(
						async () => null,
						async () => {
							closing.entered();
							await closing.release;
						},
					);
				}
				const store = self.get(PersonStore, {});
				probe.sources.push(new WeakRef(store));
				return { persons: store.persons };
			});
			h.serve(Directory, (_, self) => ({ names: self.get(People, {}).persons }));
			h.serve(Twice, (_, self) => {
				const store = self.get(PersonStore, {});
				return { persons: store.persons, again: store.persons };
			});
			// Two references to one store: one source.
			h.serve(TwoRefs, (_, self) => ({
				persons: self.get(PersonStore, {}).persons,
				again: self.get(PersonStore, {}).persons,
			}));
		}),
	};
}

/** The `ofIds` query a reader reads through `via`, and the reference it reads it through. */
function readThrough(
	self: Self,
	via: "store" | "people" | "directory" | "twice" | "two-refs" | "over-twice",
): { readonly named: NamedQuery<{ id: string; name: string }, { ids: string[] }>; readonly reference: object } {
	switch (via) {
		case "store": {
			const reference = self.get(PersonStore, {});
			return { named: reference.persons.ofIds, reference };
		}
		case "people": {
			const reference = self.get(People, {});
			return { named: reference.persons.ofIds, reference };
		}
		case "directory": {
			const reference = self.get(Directory, {});
			return { named: reference.names.ofIds, reference };
		}
		case "twice": {
			const reference = self.get(Twice, {});
			return { named: reference.again.ofIds, reference };
		}
		case "two-refs": {
			const reference = self.get(TwoRefs, {});
			return { named: reference.again.ofIds, reference };
		}
		case "over-twice": {
			const reference = self.get(OverTwice, {});
			return { named: reference.again.ofIds, reference };
		}
	}
}

/** The readers' plugin: a live query, a count and a list of `ofIds` through the store, the facade or the chain. */
export const readers = (probe: FacadeProbe): Plugin => ({
	name: "@test/readers",
	facet: defineFacet((h) => {
		h.serve(Names, ({ via, ids }, self) => {
			const { named, reference } = readThrough(self, via);
			probe.readers.push(new WeakRef(reference));
			const args = { ids: ids.split(",") };
			const list = self.list("names", [[named, args]], { first: 1 });
			return {
				rows: self.liveQuery(named, args, { first: 10 }),
				count: self.count(named, args),
				list: list.value,
				more: (ctx) => list.more(ctx),
			};
		});
	}),
});

/** A host with the three plugins and the persons a, b and c; `telemetry` counts its work. */
export async function facadeHost(telemetry?: TelemetryContext): Promise<{
	readonly host: Host;
	readonly store: ChordStore;
	readonly errors: HostError[];
	readonly probe: FacadeProbe;
	/** The plugins as loaded: a reload passing one of them unchanged keeps its objects. */
	readonly plugins: { readonly store: Plugin; readonly facades: Plugin; readonly readers: Plugin };
	readonly close: () => Promise<void>;
}> {
	const store = await memoryStore();
	const errors: HostError[] = [];
	const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
	const host = createHost({ store, telemetry, onError: (error) => errors.push(error) });
	const plugins = { store: personStore(probe), facades: facades(probe), readers: readers(probe) };
	await host.load([plugins.store, plugins.facades, plugins.readers], context);
	const persons = await host.get(PersonStore, {}, context);
	for (const [id, name] of [
		["a", "Anna"],
		["b", "Ben"],
		["c", "Cleo"],
	] as const) {
		await persons.put({ id: id, name: name }, context);
	}
	const close = async (): Promise<void> => {
		await host.close(context);
		await store.close(context);
	};
	return { host, store, errors, probe, plugins, close };
}

/** Renames person `id`. */
export async function rename(host: Host, id: string, name: string): Promise<void> {
	await (await host.get(PersonStore, {}, context)).put({ id, name }, context);
	await delivered();
}

/** The names a reader's rows show. */
export const namesOf = (rows: readonly { readonly name: string }[]): string[] => rows.map((row) => row.name);
