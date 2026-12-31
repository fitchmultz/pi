// Named query facade pagination through replacement, removal, gaps, and failures.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { listOf, local, method, oneOf, queries, str } from "../../src/contracts/index.ts";
import { ChordError } from "../../src/data/index.ts";
import { createHost, defineFacet, type HostError, type StoreSelf } from "../../src/host/index.ts";
import { inArray } from "../../src/store/expression.ts";
import { query } from "../../src/store/query.ts";
import {
	changesOf,
	deferred,
	delivered,
	expectCollected,
	failures,
	flushed,
	following,
	holdNextCommit,
	memoryStore,
	must,
} from "../support.ts";
import {
	Directory,
	type FacadeProbe,
	facadeHost,
	Names,
	namesOf,
	OfIds,
	People,
	Person,
	PersonRows,
	PersonStore,
	personStore,
	readers,
	rename,
} from "./fixtures/named-query-facade.ts";
import type { Plugin } from "./fixtures/named-query-join.ts";

describe("a facade: a path that stops serving (D115)", () => {
	it("a removed facade's readers keep their rows; a direct reader of the store goes on", async () => {
		const { host, errors, plugins, close } = await facadeHost();
		const facade = await following(await host.get(Names, { via: "people", ids: "a,b" }, context), "list");
		const chained = await following(await host.get(Names, { via: "directory", ids: "a,b" }, context), "list");
		const direct = await following(await host.get(Names, { via: "store", ids: "a,b" }, context), "list");
		const before = [facade.rows.value, facade.list.value, chained.rows.value, chained.list.value];
		await host.reload([plugins.store, plugins.readers], context);
		await flushed();
		await rename(host, "a", "after removal");
		expect(namesOf(direct.rows.value.rows)).toEqual(["after removal", "Ben"]);
		expect([facade.rows.value, facade.list.value, chained.rows.value, chained.list.value]).toEqual(before);
		expect(failures(errors)).toEqual([]);
		await close();
	});

	it("a more asked while a chain's middle facade restarts is its successor's, read through the successor's path", async () => {
		const store = await memoryStore();
		const errors: HostError[] = [];
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const host = createHost({ store, onError: (error) => errors.push(error) });
		// A second store of the same rows in the other order: the middle facade's successor re-exposes it.
		const Descending = local("app.descending", {
			version: 1,
			params: {},
			members: { persons: queries(Person, { ofIds: OfIds }), put: method(Person) },
		});
		const descending: Plugin = {
			name: "@test/descending",
			facet: defineFacet((h) =>
				h.serve(Descending, (_, self) => {
					const table = self.table(PersonRows);
					return {
						persons: self.queries(
							table,
							{ map: (row) => ({ id: row.id, name: row.name }) },
							{
								ofIds: ({ ids }: { ids: string[] }) =>
									query(PersonRows)
										.where((r) => inArray(r.id, ids))
										.orderBy((r) => r.id, "desc"),
							},
						),
						put: async (row, ctx) => {
							await self.tx(async (tx) => tx.put(table, row), ctx);
							return null;
						},
					};
				}),
			),
		};
		const [opening, open] = [deferred(), deferred()];
		// The middle facade: over the store, or (its successor) over the descending store, held while it opens.
		const middle = (successor: boolean): Plugin => ({
			name: "@test/middle",
			facet: defineFacet((h) =>
				h.serve(People, (_, self) => {
					if (!successor) {
						return { persons: self.get(PersonStore, {}).persons };
					}
					self.open(
						async () => {
							opening.resolve();
							await open.promise;
							return null;
						},
						async () => {},
					);
					return { persons: self.get(Descending, {}).persons };
				}),
			),
		});
		const outer: Plugin = {
			name: "@test/outer",
			facet: defineFacet((h) => h.serve(Directory, (_, self) => ({ names: self.get(People, {}).persons }))),
		};
		const source = personStore(probe);
		const reader = readers(probe);
		await host.load([source, descending, middle(false), outer, reader], context);
		const owner = await host.get(PersonStore, {}, context);
		const other = await host.get(Descending, {}, context);
		for (const id of ["a", "b", "c"]) {
			await owner.put({ id, name: id }, context);
			await other.put({ id, name: id }, context);
		}
		const screen = await following(await host.get(Names, { via: "directory", ids: "a,b,c" }, context), "list");
		const reloading = host.reload([source, descending, middle(true), outer, reader], context);
		await opening.promise;
		// No People instance serves: the old one is sealed, its successor opens. The store is live all along.
		const joining = host.get(Names, { via: "directory", ids: "a,c" }, context).then((ref) => following(ref, "list"));
		let done = false;
		const more = screen.more(context).then(() => {
			done = true;
			return done;
		});
		await flushed();
		await delivered();
		const whileOpening = [done, namesOf(screen.list.value.rows)];
		open.resolve();
		await reloading;
		await more;
		expect(whileOpening).toEqual([false, ["a"]]);
		// The successor's first page and the page asked in the gap, in its order; the joining reader reads it too.
		expect(namesOf(screen.list.value.rows)).toEqual(["c", "b"]);
		expect(namesOf((await joining).rows.value.rows)).toEqual(["c", "a"]);
		expect(failures(errors)).toEqual([]);
		await host.close(context);
		await store.close(context);
	});

	it("answers a more with null at once on a list paused in its facade's gap, the waiting one too: then a first page (D3)", async () => {
		const store = await memoryStore();
		const host = createHost({ store, onError() {} });
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const owner = personStore(probe);
		const screens = readers(probe);
		const opening = deferred();
		const gate = deferred();
		// The facade's successor waits in its open: the list's path stops serving (D115), a gap.
		const facade = (held: boolean): Plugin => ({
			name: "@test/people",
			facet: defineFacet((h) =>
				h.serve(People, (_params, self) => {
					if (held) {
						self.open(
							async () => {
								opening.resolve();
								await gate.promise;
								return null;
							},
							() => {},
						);
					}
					return { persons: self.get(PersonStore, {}).persons };
				}),
			),
		});
		let reload: Promise<unknown> | undefined;
		try {
			await host.load([owner, facade(false), screens], context);
			const people = await host.get(PersonStore, {}, context);
			for (const id of ["a", "b", "c"]) {
				await people.put({ id, name: id }, context);
			}
			const names = await host.get(Names, { via: "people", ids: "a,b,c" }, context);
			const watch = await names.list.watch(context);
			await names.more(context);
			expect(namesOf(names.list.value.rows)).toEqual(["a", "b"]);
			reload = host.reload([owner, facade(true), screens], context);
			await opening.promise;
			let waiting: unknown = "waiting";
			const asked = names.more(context).then((answer) => {
				waiting = answer;
				return waiting;
			});
			await delivered();
			expect(waiting).toBe("waiting");
			// Nothing follows it any more: a pause, which ends the gap.
			await watch.stop();
			await delivered();
			expect(waiting).toBeNull();
			let later: unknown = "waiting";
			const again = names.more(context).then((answer) => {
				later = answer;
				return later;
			});
			await delivered();
			expect(later).toBeNull();
			gate.resolve();
			await reload;
			await asked;
			await again;
			const followed = await names.list.watch(context);
			expect(namesOf(followed.value.rows)).toEqual(["a"]);
		} finally {
			gate.resolve();
			await reload;
			await host.close(context);
			await store.close(context);
		}
	});
});

describe("a facade: a gap with a request waiting (review round 3)", () => {
	it("a store restarting while a facade's successor opens leaves a waiting more for the successor", async () => {
		const store = await memoryStore();
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const host = createHost({ store, onError: () => {} });
		let fail = (): void => {};
		const owner = personStore(probe, {
			failing: (each) => {
				fail = each;
			},
		});
		const [opening, open] = [deferred(), deferred()];
		const facade = (successor: boolean): Plugin => ({
			name: "@test/opening",
			facet: defineFacet((h) =>
				h.serve(People, (_, self) => {
					if (successor) {
						self.open(
							async () => {
								opening.resolve();
								await open.promise;
								return null;
							},
							async () => {},
						);
					}
					return { persons: self.get(PersonStore, {}).persons };
				}),
			),
		});
		const reader = readers(probe);
		await host.load([owner, facade(false), reader], context);
		const persons = await host.get(PersonStore, {}, context);
		await persons.put({ id: "a", name: "Anna" }, context);
		await persons.put({ id: "b", name: "Ben" }, context);
		const names = await following(await host.get(Names, { via: "people", ids: "a,b" }, context), "list");
		const calls = changesOf(await names.list.watch(context));
		const rows = changesOf(await names.rows.watch(context));
		const reloading = host.reload([owner, facade(true), reader], context);
		await opening.promise;
		let settled = false;
		const page = names.more(context).then(
			() => {
				settled = true;
				return "shown";
			},
			(error: unknown) => {
				settled = true;
				return String(error);
			},
		);
		fail();
		await flushed();
		persons.retry();
		await host.get(PersonStore, {}, context);
		await flushed();
		await delivered();
		const inGap = [settled, calls.map((call) => call.kind), namesOf(names.list.value.rows)];
		open.resolve();
		await reloading;
		await flushed();
		await delivered();
		expect([inGap, await page, namesOf(names.list.value.rows)]).toEqual([
			[false, [], ["Anna"]],
			"shown",
			["Anna", "Ben"],
		]);
		await rename(host, "a", "Ada");
		expect(rows.map((call) => call.kind)).toEqual(["value"]);
		expect(namesOf(names.rows.value.rows)).toEqual(["Ada", "Ben"]);
		await host.close(context);
		await store.close(context);
	});
});

describe("a facade: a retired list (review round 2)", () => {
	it("forgets its windows: a store run computed before the facade's removal adopts into nothing", async () => {
		const { store, host, plugins, close } = await facadeHost();
		const screen = await following(await host.get(Names, { via: "directory", ids: "a,b" }, context), "list");
		const direct = await following(await host.get(Names, { via: "store", ids: "a,b" }, context), "list");
		const owner = await host.get(PersonStore, {}, context);
		const hold = holdNextCommit(store);
		const pending = owner.put({ id: "a", name: "new" }, context);
		await hold.entered;
		await host.reload([plugins.store, plugins.readers], context);
		await flushed();
		hold.release();
		await pending;
		await delivered();
		expect(namesOf(direct.list.value.rows)).toEqual(["new"]);
		// The removed facade's reader keeps what it showed, its live query and its list alike.
		expect([namesOf(screen.rows.value.rows), namesOf(screen.list.value.rows)]).toEqual([["Anna", "Ben"], ["Anna"]]);
		await close();
	});

	it("keeps nothing of the old store once the facade is removed and the store restarts; its rows stay", async () => {
		const { host, plugins, probe, close } = await facadeHost();
		const screen = await following(await host.get(Names, { via: "directory", ids: "a,b" }, context), "list");
		await host.reload([plugins.store, plugins.readers], context);
		await flushed();
		await host.reload([personStore(probe), plugins.readers], context);
		await flushed();
		await delivered();
		expect(namesOf(screen.list.value.rows)).toEqual(["Anna"]);
		await expectCollected(must(probe.stores[0]));
		await close();
	});
});

describe("a facade: a gap in the path is no failure (D125)", () => {
	const Screen = local("app.screen", {
		version: 1,
		params: { via: oneOf("store", "people") },
		members: { list: listOf(Person), more: method(), show: method(str()) },
	});

	/** A screen's list of `ofIds` through `via`, its ids a writable `show` sets (`"bad"`: arguments the schema refuses). */
	const screens: Plugin = {
		name: "@test/screens",
		facet: defineFacet((h) =>
			h.serve(Screen, ({ via }, self) => {
				const ids = self.writable(["a", "b", "c"]);
				const args = self.derive([ids], ([value]) => ({ ids: value }));
				const named =
					via === "store" ? self.get(PersonStore, {}).persons.ofIds : self.get(People, {}).persons.ofIds;
				const list = self.list("l", [[named, args]], { first: 1 });
				return {
					list: list.value,
					more: (ctx) => list.more(ctx),
					show: async (value) => {
						// Exercise runtime argument validation, as unchecked plugin code can.
						if (value === "bad") {
							Reflect.apply(ids.set.bind(ids), undefined, [[1]]);
						} else {
							ids.set(value.split(","));
						}
						return null;
					},
				};
			}),
		),
	};

	/** The facade, its successor held in a native's open until the test lets it go. */
	function facade(opening?: { readonly entered: () => void; readonly release: Promise<void> }): Plugin {
		return {
			name: "@test/gapped",
			facet: defineFacet((h) =>
				h.serve(People, (_, self) => {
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
					return { persons: self.get(PersonStore, {}).persons };
				}),
			),
		};
	}

	/** A host with the store (a, b and c), `plugins` and a screen through `via`, its list's calls watched. */
	async function screenHost(plugins: readonly Plugin[], via: "store" | "people") {
		const store = await memoryStore();
		const errors: HostError[] = [];
		const host = createHost({ store, onError: (error) => errors.push(error) });
		await host.load([...plugins, screens], context);
		const owner = await host.get(PersonStore, {}, context);
		for (const id of ["a", "b", "c"]) {
			await owner.put({ id, name: id }, context);
		}
		const screen = await following(await host.get(Screen, { via }, context), "list");
		const calls = changesOf(await screen.list.watch(context));
		const kinds = () => calls.map((call) => (call.kind === "failed" ? String(call.error) : call.kind));
		const close = async (): Promise<void> => {
			await host.close(context);
			await store.close(context);
		};
		return { host, errors, screen, kinds, close };
	}

	it("arguments changed while the facade's successor opens: the list waits, its more is the successor's", async () => {
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const source = personStore(probe);
		const { host, errors, screen, kinds, close } = await screenHost([source, facade()], "people");
		const [entered, release] = [deferred(), deferred()];
		const reloading = host.reload(
			[source, facade({ entered: () => entered.resolve(), release: release.promise }), screens],
			context,
		);
		await entered.promise;
		const more = screen.more(context).then(
			() => "shown",
			(error: unknown) => String(error),
		);
		await screen.show("b,c", context);
		await delivered();
		const inGap = kinds();
		release.resolve();
		await reloading;
		await delivered();
		expect([inGap, await more, namesOf(screen.list.value.rows)]).toEqual([[], "shown", ["b", "c"]]);
		expect(failures(errors)).toEqual([]);
		await close();
	});

	it("arguments changed while a direct reader's provider restarts with no old attempt serving: it waits too", async () => {
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const { host, screen, kinds, close } = await screenHost([personStore(probe)], "store");
		const [entered, release] = [deferred(), deferred()];
		const opening = { entered: () => entered.resolve(), release: release.promise };
		const reloading = host.reload([personStore(probe, { opening }), screens], context);
		await entered.promise;
		await screen.show("b,c", context);
		await delivered();
		const inGap = [kinds(), namesOf(screen.list.value.rows)];
		release.resolve();
		await reloading;
		await flushed();
		await delivered();
		expect([inGap, namesOf(screen.list.value.rows)]).toEqual([[[], ["a"]], ["b"]]);
		await close();
	});

	it("an outer facade live before the middle one: its readers wait for the middle's successor", async () => {
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const store = await memoryStore();
		const errors: HostError[] = [];
		const host = createHost({ store, onError: (error) => errors.push(error) });
		const Middle = local("app.middle", {
			version: 1,
			params: {},
			members: { persons: queries(Person, { ofIds: OfIds }), drain: method() },
		});
		const [draining, drained, middleOpening, middleOpen, outerOpening, outerOpen] = Array.from({ length: 6 }, () =>
			deferred(),
		);
		/** A native whose open waits for `open` once `opening` resolved: a successor's activation held. */
		const held = (self: StoreSelf, opening: ReturnType<typeof deferred>, open: ReturnType<typeof deferred>) =>
			self.open(
				async () => {
					opening.resolve();
					await open.promise;
					return null;
				},
				async () => {},
			);
		const middle = (successor: boolean): Plugin => ({
			name: "@test/middle",
			facet: defineFacet((h) =>
				h.serve(Middle, (_, self) => {
					if (successor) {
						held(self, middleOpening, middleOpen);
					}
					return {
						persons: self.get(PersonStore, {}).persons,
						drain: async () => {
							draining.resolve();
							await drained.promise;
							return null;
						},
					};
				}),
			),
		});
		const outer = (successor: boolean): Plugin => ({
			name: "@test/outer",
			facet: defineFacet((h) =>
				h.serve(Directory, (_, self) => {
					if (successor) {
						held(self, outerOpening, outerOpen);
					}
					return { names: self.get(Middle, {}).persons };
				}),
			),
		});
		const source = personStore(probe);
		const reader = readers(probe);
		await host.load([source, middle(false), outer(false), reader], context);
		const owner = await host.get(PersonStore, {}, context);
		for (const id of ["a", "b", "c"]) {
			await owner.put({ id, name: id }, context);
		}
		const middleRef = await host.get(Middle, {}, context);
		const outerRef = await host.get(Directory, {}, context);
		const screen = await following(await host.get(Names, { via: "directory", ids: "a,b,c" }, context), "list");
		const calls = changesOf(await screen.list.watch(context));
		// The old middle drains a call: the outer's successor passes its dependency check on it, then opens.
		const call = middleRef.drain(context);
		await draining.promise;
		const reload = host.reload([source, middle(true), outer(true), reader], context);
		await outerOpening.promise;
		const more = screen.more(context).then(
			() => "shown",
			(error: unknown) => String(error),
		);
		drained.resolve();
		await call;
		await middleOpening.promise;
		// The outer goes live while the middle's successor still opens.
		outerOpen.resolve();
		await flushed();
		await delivered();
		expect([outerRef.state.value.kind, middleRef.state.value.kind]).toEqual(["live", "loading"]);
		const inGap = calls.map((each) => each.kind);
		middleOpen.resolve();
		await reload;
		await flushed();
		await delivered();
		expect([inGap, await more, namesOf(screen.list.value.rows)]).toEqual([[], "shown", ["a", "b"]]);
		expect(failures(errors)).toEqual([]);
		await host.close(context);
		await store.close(context);
	});

	it("a failure after a gap ends it: a more on the failed list without an end rejects at once and asks nothing", async () => {
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const source = personStore(probe);
		const { host, screen, kinds, close } = await screenHost([source, facade()], "people");
		await screen.show("a", context);
		await delivered();
		expect(screen.list.value.moreAfter).toBe(false);
		const [entered, release] = [deferred(), deferred()];
		const reloading = host.reload(
			[source, facade({ entered: () => entered.resolve(), release: release.promise }), screens],
			context,
		);
		await entered.promise;
		// Arguments the schema refuses, set in the gap: the successor's path fails the list.
		await screen.show("bad", context);
		await delivered();
		release.resolve();
		await reloading;
		await delivered();
		expect(kinds().at(-1)).toContain("expected string");
		let outcome = "pending";
		const page = screen.more(context).then(
			() => {
				outcome = "shown";
				return outcome;
			},
			(error: unknown) => {
				outcome = String(error);
				return outcome;
			},
		);
		await flushed();
		await delivered();
		const whileFailed = outcome;
		await screen.show("b,c", context);
		await delivered();
		await page;
		// It asked nothing: the healed list shows its first page only.
		expect([whileFailed, namesOf(screen.list.value.rows)]).toEqual([
			expect.stringContaining("expected string"),
			["b"],
		]);
		await close();
	});

	it("a builder's own not_ready on a live path is no gap: it fails the list", async () => {
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const notReady = (message: string) => new ChordError({ code: "not_ready", message });
		const { host, screen, kinds, close } = await screenHost(
			[personStore(probe, { refuses: { id: "pending", error: notReady } }), facade()],
			"people",
		);
		await screen.show("b,pending", context);
		await delivered();
		expect((await host.get(People, {}, context)).state.value.kind).toBe("live");
		expect(kinds()).toEqual([expect.stringContaining('no query for "pending"')]);
		await close();
	});

	it("a provider on the path that failed is no gap: a re-read through it fails the list", async () => {
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		let fail = (): void => {};
		const failing = (each: () => void): void => {
			fail = each;
		};
		const { screen, kinds, close } = await screenHost([personStore(probe, { failing }), facade()], "people");
		// The store fails live (its retry waits out its backoff); the screen reads again through it meanwhile.
		fail();
		await flushed();
		await screen.show("b,c", context);
		await delivered();
		expect(kinds()).toEqual([expect.stringContaining("the runtime failed")]);
		await close();
	});

	it("a provider on the path failed with Chord's own not_ready is no gap: by its state, a re-read fails", async () => {
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const route = facade();
		const { host, screen, kinds, close } = await screenHost([personStore(probe), route], "people");
		const source = await host.get(PersonStore, {}, context);
		const people = await host.get(People, {}, context);
		// The store's successor fails: its first native reads the second before that one opened.
		await host.reload([personStore(probe, { earlyNative: true }), route, screens], context);
		await flushed();
		await delivered();
		const state = source.state.value;
		if (state.kind !== "failed") {
			throw new Error(`the store is ${state.kind}`);
		}
		expect([state.cause.error.code, people.state.value.kind]).toEqual(["not_ready", "live"]);
		expect(state.cause.error.message).toContain("native #2: not open yet");
		// A page through the facade gets the failure as it is; a re-read of the screen's list fails with it.
		// (`page` throws at once: its provider has no declaration to page.)
		await expect(
			Promise.resolve().then(() => people.persons.ofIds.page({ ids: ["b", "c"] }, 1, context)),
		).rejects.toMatchObject({
			code: "not_ready",
			message: state.cause.error.message,
		});
		await screen.show("b,c", context);
		await delivered();
		expect(kinds()).toEqual([expect.stringContaining(state.cause.error.message)]);
		await close();
	});

	it("arguments the schema refuses, or a builder that throws, on a re-read still fail the list", async () => {
		const probe: FacadeProbe = { stores: [], sources: [], readers: [] };
		const refused = await screenHost([personStore(probe), facade()], "people");
		await refused.screen.show("bad", context);
		await delivered();
		expect(refused.kinds()).toEqual([expect.stringContaining("expected string")]);
		await refused.close();
		const plain = (message: string) => new Error(message);
		const thrown = await screenHost([personStore(probe, { refuses: { id: "d", error: plain } }), facade()], "people");
		await thrown.screen.show("b,d", context);
		await delivered();
		expect(thrown.kinds()).toEqual([expect.stringContaining('no query for "d"')]);
		await thrown.close();
	});
});
