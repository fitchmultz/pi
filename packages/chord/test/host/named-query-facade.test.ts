// Named query facade declarations, reads, moves, and lifetime.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { arr, bool, local, method, obj, queries, str } from "../../src/contracts/index.ts";
import { createHost, defineFacet, type Host, type HostError, type Reference } from "../../src/host/index.ts";
import {
	changesOf,
	deferred,
	delivered,
	expectCollected,
	failures,
	flushed,
	following,
	memoryStore,
	metered,
	must,
} from "../support.ts";
import {
	Directory,
	type FacadeProbe,
	facadeHost,
	facades,
	Names,
	namesOf,
	OfIds,
	OverTwice,
	People,
	Person,
	PersonStore,
	personStore,
	readers,
	rename,
	Twice,
} from "./fixtures/named-query-facade.ts";
import type { Plugin } from "./fixtures/named-query-join.ts";

describe("a facade: reads", () => {
	it("reads the owner's query live, counted, as a list and as pages, with the owner's argument check", async () => {
		const { host, close } = await facadeHost();
		for (const via of ["people", "directory"] as const) {
			const names = await following(await host.get(Names, { via, ids: "a,c" }, context), "list");
			expect(names.rows.value).toEqual({
				rows: [
					{ id: "a", name: "Anna" },
					{ id: "c", name: "Cleo" },
				],
				more: false,
			});
			expect(names.count.value).toBe(2);
			expect(names.list.value).toEqual({ rows: [{ id: "a", name: "Anna" }], moreAfter: true });
			await names.more(context);
			expect(namesOf(names.list.value.rows)).toEqual(["Anna", "Cleo"]);
		}
		await rename(host, "c", "Cleo B.");
		const chained = await following(await host.get(Names, { via: "directory", ids: "a,c" }, context), "list");
		expect(namesOf(chained.rows.value.rows)).toEqual(["Anna", "Cleo B."]);
		expect(namesOf(chained.list.value.rows)).toEqual(["Anna", "Cleo B."]);
		const people = await host.get(People, {}, context);
		const page = await people.persons.ofIds.page({ ids: ["a", "b", "c"] }, 2, context);
		expect(namesOf(page.items)).toEqual(["Anna", "Ben"]);
		const next = await people.persons.ofIds.page({ ids: ["a", "b", "c"] }, 2, context, { after: must(page.next) });
		expect([namesOf(next.items), next.next]).toEqual([["Cleo B."], undefined]);
		const directory = await host.get(Directory, {}, context);
		const chained_ = await directory.names.ofIds.page({ ids: ["b", "c"] }, 5, context);
		expect(namesOf(chained_.items)).toEqual(["Ben", "Cleo B."]);
		// The owner's schema checks the facade's readers.
		const invalidPage: unknown = Reflect.apply(people.persons.ofIds.page.bind(people.persons.ofIds), undefined, [
			{ ids: [1] },
			2,
			context,
		]);
		await expect(invalidPage).rejects.toMatchObject({
			code: "invalid",
			reason: "args",
		});
		await close();
	});

	it("shares one read with the owner's direct readers of the same arguments", async () => {
		const { host, store, close } = await facadeHost();
		const direct = await following(await host.get(Names, { via: "store", ids: "a,b" }, context), "list");
		const facade = await following(await host.get(Names, { via: "people", ids: "a,b" }, context), "list");
		const chained = await following(await host.get(Names, { via: "directory", ids: "a,b" }, context), "list");
		// One live query and one count shared by all three; each list is its own window (a read of its own).
		expect(store.reads.on("app.person-store:person-rows")?.size).toBe(2 + 3);
		const meter = await metered();
		await (await host.get(PersonStore, {}, context)).put({ id: "a", name: "Ada" }, meter.context);
		await delivered();
		for (const names of [direct, facade, chained]) {
			expect(namesOf(names.rows.value.rows)).toEqual(["Ada", "Ben"]);
		}
		expect(direct.rows.value).toBe(facade.rows.value);
		// One run of the live query and one of the count; the lists follow the written key (no run).
		expect(meter.counts()["chord.query.runs"]).toBe(2);
		await close();
	});
});

describe("a facade: moves", () => {
	/** A reader through `via` of a and c, its list loaded through c, and the calls its rows' and list's watches get. */
	async function watched(host: Host, via: "store" | "people" | "directory" | "twice" | "two-refs") {
		const names = await following(await host.get(Names, { via, ids: "a,c" }, context), "list");
		await names.more(context);
		const rows = changesOf(await names.rows.watch(context));
		const list = changesOf(await names.list.watch(context));
		return {
			names,
			calls: () => [...rows, ...list].map((call) => (call.kind === "failed" ? String(call.error) : call.kind)),
		};
	}

	it("a store's restart under a live facade: its readers and the chain's read the successor's query", async () => {
		const { host, errors, probe, plugins, close } = await facadeHost();
		const facade = await watched(host, "people");
		const chained = await watched(host, "directory");
		await host.reload([personStore(probe), plugins.facades, plugins.readers], context);
		await flushed();
		await delivered();
		// The facades stayed (one `People` attempt); their readers were told and moved: the old query is collected.
		expect(probe.sources).toHaveLength(1);
		await expectCollected(must(probe.stores[0]));
		await rename(host, "c", "Cleo B.");
		for (const { names, calls } of [facade, chained]) {
			expect(calls()).toEqual(["value", "value"]);
			expect(namesOf(names.rows.value.rows)).toEqual(["Anna", "Cleo B."]);
			// The list kept its end across the restart (the path through the facade is the same query).
			expect(names.list.value).toEqual({
				rows: [
					{ id: "a", name: "Anna" },
					{ id: "c", name: "Cleo B." },
				],
				moreAfter: false,
			});
		}
		expect(failures(errors)).toEqual([]);
		await close();
	});

	it("a facade's restart over a live store: its readers keep their rows until its successor, then read it once", async () => {
		/** The query runs of the facade's restart under a reader through the facade, and its calls; `direct` adds a direct reader. */
		async function restart(direct: boolean): Promise<{ runs: number; calls: string[] }> {
			const meter = await metered();
			const { host, errors, probe, plugins, close } = await facadeHost(meter.telemetry);
			if (direct) {
				await watched(host, "store");
			}
			const facade = await watched(host, "people");
			const before = meter.counts()["chord.query.runs"] ?? 0;
			await host.reload([plugins.store, facades(probe), plugins.readers], context);
			await flushed();
			await delivered();
			const runs = (meter.counts()["chord.query.runs"] ?? 0) - before;
			expect(namesOf(facade.names.rows.value.rows)).toEqual(["Anna", "Cleo"]);
			// The list opened its window again through its kept end.
			expect(namesOf(facade.names.list.value.rows)).toEqual(["Anna", "Cleo"]);
			await rename(host, "a", "Ada");
			expect(namesOf(facade.names.rows.value.rows)).toEqual(["Ada", "Cleo"]);
			expect(failures(errors)).toEqual([]);
			await close();
			return { runs, calls: facade.calls() };
		}
		// Retired at the facade's seal, the reader's live query and count close their reads (it held them alone) and run
		// again on the successor, as a direct reader's do on its provider's restart; the list reads from its kept end.
		// Equal rows send no frame, and nothing fails.
		expect(await restart(false)).toEqual({ runs: 3, calls: ["value", "value"] });
		// A direct reader keeps the shared reads open: only the list runs.
		expect(await restart(true)).toEqual({ runs: 1, calls: ["value", "value"] });
	});

	it("a facade re-exposing one store through two members or two references tells its readers once per owner restart", async () => {
		/** The query runs of a reader through `via` while the store restarts once. */
		async function runsOfRestart(via: "people" | "twice" | "two-refs"): Promise<number> {
			const meter = await metered();
			const { host, probe, plugins, close } = await facadeHost(meter.telemetry);
			await watched(host, via);
			const before = meter.counts()["chord.query.runs"] ?? 0;
			await host.reload([personStore(probe), plugins.facades, plugins.readers], context);
			await flushed();
			await delivered();
			const runs = (meter.counts()["chord.query.runs"] ?? 0) - before;
			await close();
			return runs;
		}
		// Told twice, the list would open its window a second time: two members of one reference, or two references.
		const once = await runsOfRestart("people");
		expect(await runsOfRestart("twice")).toBe(once);
		expect(await runsOfRestart("two-refs")).toBe(once);
	});

	it.each(["twice", "over-twice"] as const)(
		"%s: a source restart leaves a list of another member in place",
		async (via) => {
			const store = await memoryStore();
			const errors: HostError[] = [];
			const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
			const host = createHost({ store, onError: (error) => errors.push(error) });
			const source = personStore(probe);
			const reader = readers(probe);
			const inner = (): Plugin => ({
				name: "@test/inner",
				facet: defineFacet((h) => h.serve(People, (_, self) => ({ persons: self.get(PersonStore, {}).persons }))),
			});
			// `persons` through `People`, `again` straight from the store: the reader reads `again`.
			const mixed: Plugin = {
				name: "@test/mixed",
				facet: defineFacet((h) => {
					h.serve(Twice, (_, self) => ({
						persons: self.get(People, {}).persons,
						again: self.get(PersonStore, {}).persons,
					}));
					h.serve(OverTwice, (_, self) => {
						const twice = self.get(Twice, {});
						return { persons: twice.persons, again: twice.again };
					});
				}),
			};
			await host.load([source, inner(), mixed, reader], context);
			const owner = await host.get(PersonStore, {}, context);
			for (const id of ["a", "b", "c"]) {
				await owner.put({ id, name: id }, context);
			}
			const screen = await following(await host.get(Names, { via, ids: "a,aa,b,c" }, context), "list");
			// An export holds the commit queue: a row inserted and then a `more` wait there, in that order.
			const parts = store.export(context);
			await parts.next();
			const inserted = owner.put({ id: "aa", name: "aa" }, context);
			await flushed();
			let done = false;
			const more = screen.more(context).then(() => {
				done = true;
				return done;
			});
			await flushed();
			// Only `People` restarts: neither `again`, its store nor its arguments change.
			const report = await host.reload([source, inner(), mixed, reader], context);
			expect(report.failed).toHaveLength(0);
			await flushed();
			await delivered();
			const whileHeld = [done, namesOf(screen.list.value.rows)];
			await parts.return?.(undefined);
			await inserted;
			await more;
			// The page asked after the insertion is read after it, at its place (D77): one row.
			expect([whileHeld, namesOf(screen.list.value.rows)]).toEqual([
				[false, ["a"]],
				["a", "aa"],
			]);
			expect(failures(errors)).toEqual([]);
			await host.close(context);
			await store.close(context);
		},
	);

	it("a store's restart while a facade's old attempt drains a call: its readers move, the old attempt still serving", async () => {
		const { host, errors, probe, plugins, close } = await facadeHost();
		const Slow = local("app.slow-people", {
			version: 1,
			params: {},
			members: { persons: queries(Person, { ofIds: OfIds }), wait: method() },
		});
		const SlowNames = local("app.slow-names", {
			version: 1,
			params: {},
			members: { rows: obj({ rows: arr(Person), more: bool() }) },
		});
		const gate = deferred();
		const slow = (wait: () => Promise<null>): Plugin => ({
			name: "@test/slow",
			facet: defineFacet((h) => h.serve(Slow, (_, self) => ({ persons: self.get(PersonStore, {}).persons, wait }))),
		});
		const slowReader: Plugin = {
			name: "@test/slow-reader",
			facet: defineFacet((h) =>
				h.serve(SlowNames, (_, self) => ({
					rows: self.liveQuery(self.get(Slow, {}).persons.ofIds, { ids: ["a"] }, { first: 10 }),
				})),
			),
		};
		const stay = [plugins.facades, plugins.readers, slowReader];
		await host.reload(
			[
				plugins.store,
				slow(async () => {
					await gate.promise;
					return null;
				}),
				...stay,
			],
			context,
		);
		await flushed();
		const names = await host.get(SlowNames, {}, context);
		const calls = changesOf(await names.rows.watch(context));
		const waiting = (await host.get(Slow, {}, context)).wait(context);
		// One reload restarts the store and the facade; the facade's old attempt drains its call meanwhile.
		const reload = host.reload([personStore(probe), slow(async () => null), ...stay], context);
		for (let turn = 0; turn < 20; turn++) {
			await flushed();
		}
		await rename(host, "a", "Ada");
		const during = namesOf(names.rows.value.rows);
		gate.resolve();
		await waiting;
		await reload;
		await flushed();
		await delivered();
		expect(during).toEqual(["Ada"]);
		expect(calls.map((call) => (call.kind === "failed" ? String(call.error) : call.kind))).toEqual(["value"]);
		expect(failures(errors)).toEqual([]);
		await close();
	});

	it("the store and the facades restart in one reload: no failed call, the readers on the successors", async () => {
		const { host, errors, probe, plugins, close } = await facadeHost();
		const facade = await watched(host, "people");
		const chained = await watched(host, "directory");
		await host.reload([personStore(probe), facades(probe), plugins.readers], context);
		await flushed();
		await delivered();
		await expectCollected(must(probe.stores[0]));
		await rename(host, "a", "Ada");
		for (const { names, calls } of [facade, chained]) {
			expect(calls()).toEqual(["value", "value"]);
			expect(namesOf(names.rows.value.rows)).toEqual(["Ada", "Cleo"]);
			expect(namesOf(names.list.value.rows)).toEqual(["Ada", "Cleo"]);
		}
		expect(failures(errors)).toEqual([]);
		await close();
	});
});

describe("a facade: a sealed attempt", () => {
	it("a store's restart while a facade's old attempt tears down tells nobody: the successor's binding tells", async () => {
		const store = await memoryStore();
		const errors: HostError[] = [];
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const host = createHost({ store, onError: (error) => errors.push(error) });
		const [entered, release] = [deferred(), deferred()];
		const gated = facades(probe, { entered: () => entered.resolve(), release: release.promise });
		const others = readers(probe);
		await host.load([personStore(probe), gated, others], context);
		await (await host.get(PersonStore, {}, context)).put({ id: "a", name: "Anna" }, context);
		const names = await following(await host.get(Names, { via: "people", ids: "a" }, context), "list");
		const calls = changesOf(await names.rows.watch(context));
		// The store and the facade restart in one reload; the facade's old attempt is sealed and waits in its teardown,
		// its reference to the store still bound, while the store's successor goes live.
		const facadeReload = host.reload([personStore(probe), facades(probe), others], context);
		await entered.promise;
		await flushed();
		release.resolve();
		await facadeReload;
		await flushed();
		await delivered();
		await (await host.get(PersonStore, {}, context)).put({ id: "a", name: "Ada" }, context);
		await delivered();
		expect(calls.map((call) => (call.kind === "failed" ? String(call.error) : call.kind))).toEqual(["value"]);
		expect(namesOf(names.rows.value.rows)).toEqual(["Ada"]);
		expect(failures(errors)).toEqual([]);
		await host.close(context);
		await store.close(context);
	});
});

describe("a facade: memory", () => {
	it("a restarted facade's attempt is collected with its reference to the store; a released reader with its own", async () => {
		const { host, probe, plugins, close } = await facadeHost();
		const held = await following(await host.get(Names, { via: "people", ids: "a" }, context), "list");
		await host.reload([plugins.store, facades(probe), plugins.readers], context);
		await flushed();
		expect(held.state.value.kind).toBe("live");
		// The old attempt followed its reference to the store's instances: nothing of it outlives it.
		await expectCollected(must(probe.sources[0]));
		held.release();
		await flushed();
		await expectCollected(must(probe.readers[0]));
		// With no reader left, the facade keeps nothing of the store's old declaration across the store's restart.
		await host.reload([personStore(probe), plugins.facades, plugins.readers], context);
		await flushed();
		await expectCollected(must(probe.stores[0]));
		await close();
	});

	it("a facade's code keeping its ended reference to the store keeps nothing of its old attempt", async () => {
		const store = await memoryStore();
		const host = createHost({ store, onError: () => {} });
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const attempts: WeakRef<object>[] = [];
		const kept: Reference<typeof PersonStore>[] = [];
		const facade = (): Plugin => ({
			name: "@test/kept",
			facet: defineFacet((h) =>
				h.serve(People, (_, self) => {
					const source = self.get(PersonStore, {});
					attempts.push(new WeakRef(self));
					kept.push(source);
					return { persons: source.persons };
				}),
			),
		});
		const owner = personStore(probe);
		await host.load([owner, facade()], context);
		const people = await host.get(People, {}, context);
		await host.reload([owner, facade()], context);
		await flushed();
		// The old attempt's reference ended (its follow of the store released with the attempt), and is still kept.
		expect(must(kept[0]).state.value.kind).toBe("ended");
		expect(people.state.value.kind).toBe("live");
		await expectCollected(must(attempts[0]));
		await host.close(context);
		await store.close(context);
	});
});

describe("a facade: an attempt abandoned before its member check (review round 2)", () => {
	it("a hold released at once installs no follow: nothing keeps its attempt", async () => {
		const store = await memoryStore();
		const host = createHost({ store, onError: () => {} });
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const Viewed = local("app.viewed", {
			version: 1,
			params: { view: str() },
			members: { persons: queries(Person, { ofIds: OfIds }) },
		});
		const kept: Reference<typeof PersonStore>[] = [];
		const attempts: WeakRef<object>[] = [];
		const viewed: Plugin = {
			name: "@test/viewed",
			facet: defineFacet((h) =>
				h.serve(Viewed, (_, self) => {
					const source = self.get(PersonStore, {});
					kept.push(source);
					attempts.push(new WeakRef(self));
					return { persons: source.persons };
				}),
			),
		};
		await host.load([personStore(probe), viewed], context);
		host.hold(Viewed, { view: "v" }, context).release();
		await flushed();
		await delivered();
		expect(attempts).toHaveLength(1);
		expect(must(kept[0]).state.value.kind).toBe("ended");
		await expectCollected(must(attempts[0]));
		await host.close(context);
		await store.close(context);
	});
});
