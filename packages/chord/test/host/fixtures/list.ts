// Shared list fixtures: a named-query store, a paged or whole list, and commit queue probes.

import { BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import { arr, hostKind, int, listOf, local, method, obj, queries, remote, str } from "../../../src/contracts/index.ts";
import {
	createHost,
	defineFacet,
	type FacetHost,
	type Host,
	type Reference,
	type StoreSelf,
} from "../../../src/host/index.ts";
import { eq } from "../../../src/store/expression.ts";
import { query } from "../../../src/store/query.ts";
import type { ChordStore } from "../../../src/store/store.ts";
import { defineTable } from "../../../src/store/table.ts";
import { deferred, following, memoryStore } from "../../support.ts";

/** The table backing the named queries. */
export const Rows = defineTable("rows", {
	version: 1,
	columns: { id: int(), group: str(), touched: int(), title: str({ default: "" }) },
	key: ["id"],
	indexes: { by_group: ["group", "touched"] },
});

const Item = obj({ id: int(), touched: int() });

/** The input row schema for store writes. */
export const Row = obj({ id: int(), group: str(), touched: int() });

/** The store serving ordered queries and writing their rows. */
export const Store = local("app.rows", {
	version: 1,
	params: {},
	members: {
		rows: queries(Item, {
			ofGroup: obj({ group: str() }),
			ofOther: obj({ group: str() }),
			"of.Group": obj({ group: str() }),
		}),
		other: queries(Item, { ofGroup: obj({ group: str() }) }),
		// A member whose name and its query's join to what `rows`' "of.Group" joins to: another query all the same.
		"rows.of": queries(Item, { Group: obj({ group: str() }) }),
		write: method(arr(obj({ put: Row }))),
		touch: method(obj({ id: int(), at: int() })),
		drop: method(int()),
		// One transaction: a row deleted and another put.
		replace: method(obj({ drop: int(), put: Row })),
		clear: method(str()),
	},
});

/** A list over a selectable group of rows. */
export const Screen = local("app.screen", {
	version: 1,
	params: { view: str() },
	members: {
		list: listOf(Item),
		more: method(),
		show: method(str()),
	},
});

/** The host kind serving the board. */
export const Server = hostKind("server");

/** The screen as a client holds it over a link: the list of group "a" and `more`. */
export const Board = remote("app.board", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: { list: listOf(Item) },
	methods: { more: method() },
});

/** What the tests count: how often the screen's factory ran. */
export type Probe = { factories: number };

/**
 * What a test adds to the store's factory, and takes of it: more declarations (a native), its named queries; `swapped`
 * declares its two `queries` members in the other order, `aliased` returns `rows`' queries as `other` too, `unmapped`
 * is a row id its mapping throws on.
 */
export type StoreProbe = {
	declare?: (self: StoreSelf) => void;
	queries?: WeakRef<object>[];
	swapped?: boolean;
	aliased?: boolean;
	unmapped?: number;
};

/** Serves the named-query store with a configurable order and test probe. */
export function serveStore(h: FacetHost, direction: "asc" | "desc" = "desc", probe: StoreProbe = {}): void {
	h.serve(Store, (_, self) => {
		const table = self.table(Rows);
		probe.declare?.(self);
		const options = {
			map: (row: { readonly id: number; readonly touched: number }) => {
				if (row.id === probe.unmapped) {
					throw new Error("a row the mapping cannot read");
				}
				return { id: row.id, touched: row.touched };
			},
			reads: ["id", "touched"],
		} as const;
		const declareRows = () =>
			self.queries(table, options, {
				// by_group (group, touched): the newest touched first.
				ofGroup: ({ group }: { group: string }) =>
					query(Rows)
						.where((r) => eq(r.group, group))
						.orderBy((r) => r.touched, direction),
				// Another query of the same table, order and arguments: the rows of group "b", whatever is asked.
				ofOther: (_args: { group: string }) =>
					query(Rows)
						.where((r) => eq(r.group, "b"))
						.orderBy((r) => r.touched, direction),
				"of.Group": ({ group }: { group: string }) =>
					query(Rows)
						.where((r) => eq(r.group, group))
						.orderBy((r) => r.touched, direction),
			});
		// A second member with a query of the same name, table and order: the rows of group "b".
		const declareOther = () =>
			self.queries(table, options, {
				ofGroup: (_args: { group: string }) =>
					query(Rows)
						.where((r) => eq(r.group, "b"))
						.orderBy((r) => r.touched, direction),
			});
		let rows: ReturnType<typeof declareRows>;
		let other: ReturnType<typeof declareOther>;
		if (probe.swapped === true) {
			other = declareOther();
			rows = declareRows();
		} else {
			rows = declareRows();
			other = declareOther();
		}
		const rowsOf = self.queries(table, options, {
			Group: (_args: { group: string }) =>
				query(Rows)
					.where((r) => eq(r.group, "b"))
					.orderBy((r) => r.touched, direction),
		});
		probe.queries?.push(new WeakRef(rows.ofGroup));
		return {
			rows,
			other: probe.aliased === true ? rows : other,
			"rows.of": rowsOf,
			write: async (puts, ctx) => {
				await self.tx(async (tx) => {
					for (const { put } of puts) {
						tx.put(table, put);
					}
				}, ctx);
				return null;
			},
			touch: async ({ id, at }, ctx) => {
				await self.tx(async (tx) => tx.update(table, { id }, { touched: at }), ctx);
				return null;
			},
			drop: async (id, ctx) => {
				await self.tx(async (tx) => tx.delete(table, { id }), ctx);
				return null;
			},
			replace: async ({ drop, put }, ctx) => {
				await self.tx(async (tx) => {
					tx.delete(table, { id: drop });
					tx.put(table, put);
				}, ctx);
				return null;
			},
			clear: async (group, ctx) => {
				await self.tx(async (tx) => tx.deleteWhere(table, (r) => eq(r.group, group)), ctx);
				return null;
			},
		};
	});
}

/** The named query a screen lists. */
type Listed = "ofGroup" | "ofOther" | "other.ofGroup" | "rows/of.Group" | "rows.of/Group";

/** A screen's pages: `first` rows each, or the whole list (`self.list` without options). */
type Pages = number | "whole";

function serveScreen(h: FacetHost, first: Pages, probe: Probe, listed: Listed): void {
	h.serve(Screen, (_params, self) => {
		probe.factories++;
		const shown = self.writable("a");
		// "refused": arguments the provider's schema refuses (a number for a string).
		const args = self.derive([shown], ([group]) => {
			const value = { group };
			if (group === "refused") {
				Object.defineProperty(value, "group", { value: 5 });
			}
			return value;
		});
		const store = self.get(Store, {});
		const named = (() => {
			switch (listed) {
				case "other.ofGroup":
					return store.other.ofGroup;
				case "rows/of.Group":
					return store.rows["of.Group"];
				case "rows.of/Group":
					return store["rows.of"].Group;
				case "ofGroup":
				case "ofOther":
					return store.rows[listed];
			}
		})();
		// A whole list has no `more`: the screen's answers `null`.
		const list =
			first === "whole"
				? { ...self.list("rows", [[named, args]]), more: async () => null }
				: self.list("rows", [[named, args]], { first });
		return {
			list: list.value,
			more: (ctx) => list.more(ctx),
			show: async (group) => {
				shown.set(group);
				return null;
			},
		};
	});
}

/** The facet entry staged by a reload. */
export type Plugin = { readonly name: string; readonly facet: ReturnType<typeof defineFacet> };

/** Builds the store plugin for initial load or reload. */
export const storePlugin = (direction?: "asc" | "desc", probe?: StoreProbe): Plugin => ({
	name: "@test/store",
	facet: defineFacet((h) => serveStore(h, direction, probe)),
});

/** Builds the screen plugin for initial load or reload. */
export const screenPlugin = (first: Pages, probe: Probe = { factories: 0 }, listed: Listed = "ofGroup"): Plugin => ({
	name: "@test/screen",
	facet: defineFacet((h) => serveScreen(h, first, probe, listed)),
});

/**
 * A host with the store and a screen of pages of `first` rows (or whole) listing `listed`; `seed` rows of group "a"
 * touched at their id.
 */
export async function hosted(
	first: Pages,
	seed: number,
	probe?: Probe,
	storeProbe?: StoreProbe,
	listed?: Listed,
): Promise<{
	store: ChordStore;
	host: Host;
	rows: Reference<typeof Store>;
	screen: Reference<typeof Screen>;
	plugins: { store: Plugin; screen: Plugin };
	close: () => Promise<void>;
}> {
	const store: ChordStore = await memoryStore();
	const host: Host = createHost({ store, onError: () => {} });
	const plugins = { store: storePlugin(undefined, storeProbe), screen: screenPlugin(first, probe, listed) };
	await host.load([plugins.store, plugins.screen], context);
	const rows = await host.get(Store, {}, context);
	const all = Array.from({ length: seed }, (_, index) => ({ put: { id: index + 1, group: "a", touched: index + 1 } }));
	if (all.length > 0) {
		await rows.write(all, context);
	}
	const screen = await following(await host.get(Screen, { view: "v" }, context), "list");
	const close = async (): Promise<void> => {
		await host.close(context);
		await store.close(context);
	};
	return { store, host, rows, screen, plugins, close };
}

/** Extracts row ids from the list in display order. */
export const ids = (list: { readonly rows: readonly { readonly id: number }[] }): number[] =>
	list.rows.map((row) => row.id);

/** Resolves once the store queued its next commit (the commit's place in the queue is taken). */
export function nextCommitQueued(store: ChordStore): Promise<void> {
	const commit = store.commit.bind(store);
	const queued = deferred();
	store.commit = (...args) => {
		store.commit = commit;
		const committed = commit(...args);
		queued.resolve();
		return committed;
	};
	return queued.promise;
}
