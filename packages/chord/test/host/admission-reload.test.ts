// Admission dependencies, staging, reload, and live-query and followed-member readiness.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import {
	bool,
	evolve,
	int,
	local,
	method,
	nul,
	obj,
	oneOf,
	queries,
	remote,
	str,
	whileFollowed,
} from "../../src/contracts/index.ts";
import { type Admit, allow, createHost, defineFacet, deny, type Self } from "../../src/host/index.ts";
import { constant } from "../../src/state/index.ts";
import { query } from "../../src/store/index.ts";
import { Read } from "../../src/store/read.ts";
import { defineTable } from "../../src/store/table.ts";
import {
	deferred,
	delivered,
	memoryStore,
	patchMethod,
	rejection,
	Server,
	statesOf,
	type TestPrincipal,
} from "../support.ts";
import {
	Access,
	AccessV2,
	accessFacet,
	admitBy,
	Doc,
	docFacet,
	Missing,
	reports,
	role,
	served,
	told,
	Work,
} from "./fixtures/admission.ts";
import { Store as FollowedStore, followedWorld, serveFollowed, upstreamFailure } from "./fixtures/followed.ts";

describe("a reload of an admission's source (test 20)", () => {
	it("to an equal decision: the running call completes, nothing is rebuilt, the decision is kept while the source loads", async () => {
		const built: string[] = [];
		const natives: string[] = [];
		const gate = deferred();
		const opened = deferred();
		const code = { built, gate: gate.promise, opened: Promise.resolve(), natives };
		const { h, errors, reload } = await served(code, { mode: "write" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const states = statesOf(await doc.state.watch(context));
		const writing = doc.write ? doc.write("x", context) : undefined;
		// The source's successor stays loading until its native opens: the last decision is kept meanwhile.
		const report = await reload({ access: accessFacet({ opened: opened.promise }) });
		expect(report.objects).toEqual([{ object: "test.access", kind: "restarted" }]);
		await delivered();
		const access = h.hold(Access, {}, context);
		expect(access.state.value.kind).toBe("loading");
		expect(doc.state.value.kind).toBe("live");
		gate.resolve();
		expect(await writing).toBe("write:x");
		opened.resolve();
		await delivered();
		expect(access.state.value.kind).toBe("live");
		// The modes are the store's documents: the same decision, no new attempt, no native reopened.
		expect(built).toEqual(["a:write"]);
		expect(natives).toEqual(["open"]);
		expect(states).toEqual([]);
		expect(errors).toEqual([]);
		access.release();
		await h.close(context);
	});

	it("whose successor parks seals its readers, which rebuild once it is back", async () => {
		const built: string[] = [];
		const { h, reload } = await served({ built }, { mode: "read" });
		const doc = await h.get(Doc, { id: "a" }, context);
		await reload({ access: accessFacet({ needsMissing: true }) });
		await delivered();
		expect(doc.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { message: "waiting for test.access: test.missing is not served here" } },
		});
		await reload({ access: accessFacet() });
		await delivered();
		expect(doc.state.value.kind).toBe("live");
		expect(built).toEqual(["a:read", "a:read"]);
		await h.close(context);
	});

	it("whose contract is bumped without accepts seals its readers until their code follows; with accepts it seals nothing", async () => {
		const built: string[] = [];
		const { h, reload } = await served({ built }, { mode: "read" });
		const doc = await h.get(Doc, { id: "a" }, context);
		// Version 1 still bound through `accepts` (an added member needs no mapping): the reader is untouched.
		await reload({ access: accessFacet({}, AccessV2, { 1: {} }) });
		await delivered();
		expect(doc.state.value.kind).toBe("live");
		expect(built).toEqual(["a:read"]);
		// Without `accepts` the reader's version is refused: failed, not loading, so it fails closed.
		await reload({ access: accessFacet({}, AccessV2) });
		await delivered();
		const refused = doc.state.value;
		expect(refused).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		expect(refused.kind === "failed" && refused.cause.error.message).toContain("test.access v1");
		await reload({ access: accessFacet({}, AccessV2, { 1: {} }) });
		await delivered();
		expect(doc.state.value.kind).toBe("live");
		expect(built).toEqual(["a:read", "a:read"]);
		await h.close(context);
	});

	it("that removes it parks its readers on it; serving it again rebuilds them", async () => {
		const built: string[] = [];
		const { h, set, reload } = await served({ built }, { mode: "read" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const none = defineFacet<TestPrincipal>(() => {});
		await reload({ access: none });
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		await reload({ access: accessFacet() });
		// A new store object: its modes start over, and the reader is denied until it is allowed again.
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		await set("read");
		await delivered();
		expect(doc.state.value.kind).toBe("live");
		expect(built).toEqual(["a:read", "a:read"]);
		await h.close(context);
	});
});

describe("a reload of the admitted type (2.5, test 20)", () => {
	it("records the new admit without effects and rehearses the new factory with an equal admission fingerprint", async () => {
		const built: string[] = [];
		const shares: string[] = [];
		const { h, reload } = await served({ built }, { mode: "read" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const rehearsed: string[] = [];
		const failing = docFacet(
			{
				built: rehearsed,
				admit: admitBy(true),
				declare: () => {
					throw new Error("the new factory throws");
				},
			},
			Doc,
			shares,
		);
		const report = await reload({ doc: failing });
		// Rehearsed with the object's current value: its throw keeps the plugin on its old code.
		expect(rehearsed).toEqual(["a:read"]);
		expect(report.failed).toMatchObject([
			{ plugin: "@test/doc", error: { message: 'plugin "@test/doc", test.doc(a): the new factory throws' } },
		]);
		// The recorded `admit` declared a share: nothing was made for it.
		expect(shares).toEqual([]);
		expect(doc.state.value.kind).toBe("live");
		expect(built).toEqual(["a:read"]);
		await h.close(context);
	});

	it("does not rehearse across another admission fingerprint, or without a value: the factory's error is its activation's", async () => {
		const { h, errors, set, reload } = await served({ built: [] }, { mode: "read" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const rehearsed: string[] = [];
		const job = (self: Self<TestPrincipal>) => {
			self.job(Work, { run: async () => 1 });
		};
		// Another fingerprint: the plugin applies, and the refused job fails the restarted object.
		const DocV2 = evolve(Doc, (e) => e.admission(obj({ mode: oneOf("read", "write"), since: int() })));
		const other = await reload({ doc: docFacet({ built: rehearsed, declare: job }, DocV2) });
		expect(other.failed).toEqual([]);
		expect(rehearsed).toEqual([]);
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
		expect(reports(errors).filter((report) => report.includes("self.job")).length).toBe(1);
		// No value (the object is denied): not rehearsed either, reported when it is allowed.
		await reload({ doc: docFacet({ built: [] }) });
		await set("none");
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		errors.length = 0;
		const ran: string[] = [];
		const denied = await reload({ doc: docFacet({ built: ran, declare: job }) });
		expect(denied.failed).toEqual([]);
		expect([ran, reports(errors)]).toEqual([[], []]);
		await set("read");
		await delivered();
		expect(ran).toEqual(["a:read"]);
		expect(reports(errors).filter((report) => report.includes("self.job")).length).toBe(1);
		await h.close(context);
	});

	it("does not rehearse when a reload keeps its ticks' names but changes what one gives", async () => {
		const { h, reload } = await served({ built: [] }, { mode: "read" });
		const doc = await h.get(Doc, { id: "a" }, context);
		expect(doc.state.value.kind).toBe("live");
		const rehearsed: string[] = [];
		const DocGives = evolve(Doc, (e) =>
			e.addMethod("erase", nul(), nul()).changeTick("writer", { gives: ["write", "erase"] }),
		);
		const report = await reload({ doc: docFacet({ built: rehearsed }, DocGives) });
		expect([report.failed, rehearsed]).toEqual([[], []]);
		doc.release();
		await h.close(context);
	});

	it("a dependency only the newly admitted branch declares parks the object after the commit", async () => {
		const { h, set, reload } = await served({ built: [] }, { mode: "read" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const declare = (self: Self<TestPrincipal>, mode: string) => {
			if (mode === "write") {
				self.get(Missing, {});
			}
		};
		// Rehearsed as a reader: the writer's request is not recorded.
		expect((await reload({ doc: docFacet({ built: [], declare }) })).failed).toEqual([]);
		await delivered();
		expect(doc.state.value.kind).toBe("live");
		await set("write");
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		await h.close(context);
	});

	it("a denial between staging and activation: the new factory never runs", async () => {
		const built: string[] = [];
		const { h, set, reload } = await served({ built: [] }, { mode: "read" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const reloading = reload({ doc: docFacet({ built }) });
		await set("none");
		await reloading;
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		// Staging rehearsed it once; no attempt ran it.
		expect(built).toEqual(["a:read"]);
		await h.close(context);
	});

	it("a decision change while its old attempt drains seals that attempt at once", async () => {
		const built: string[] = [];
		const gate = deferred();
		const { h, errors, set, reload } = await served({ built: [], gate: gate.promise }, { mode: "write" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const writing = rejection(doc.write ? doc.write("x", context) : Promise.resolve());
		await reload({ doc: docFacet({ built }) });
		// The old attempt drains its call; its successor waits for it.
		expect(doc.state.value.kind).toBe("live");
		const present = h.references(Doc);
		expect(present.value.length).toBe(1);
		await set("none");
		// The cut is the denial's flush, not the successor's later admission: denied, no presence, from here on (its
		// last value kept).
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		expect(doc.text.value).toBe("t");
		expect(present.value).toEqual([]);
		expect(told(await writing)).toMatchObject({ code: "forbidden", reason: "revoked" });
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		expect(built).toEqual(["a:write"]);
		// Nothing failed in the flush that cut it (a reference released there would have).
		expect(errors).toEqual([]);
		gate.resolve();
		await h.close(context);
	});

	it("a denial while its old attempt drains is shown by that attempt's own decision, whatever its successor's admission waits for", async () => {
		const gate = deferred();
		const { h, set, reload } = await served({ built: [], gate: gate.promise }, { mode: "write" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const writing = rejection(doc.write ? doc.write("x", context) : Promise.resolve());
		// The new admission also needs a type nobody serves: the successor parks on it and decides nothing.
		const waits: Admit<typeof Doc, TestPrincipal> = (params, principal, self) => {
			self.get(Missing, {});
			return admitBy()(params, principal, self);
		};
		await reload({ doc: docFacet({ built: [], admit: waits }) });
		await delivered();
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		expect(doc.text.value).toBe("t");
		await set("none");
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		expect(doc.text.value).toBe("t");
		expect(told(await writing)).toMatchObject({ code: "forbidden", reason: "revoked" });
		gate.resolve();
		await h.close(context);
	});

	it("another value while its old attempt drains seals that attempt: its call is rejected unavailable, its holders load", async () => {
		const built: string[] = [];
		const gate = deferred();
		const { h, errors, set, reload } = await served({ built: [], gate: gate.promise }, { mode: "write" });
		const doc = await h.get(Doc, { id: "a" }, context);
		const writing = rejection(doc.write ? doc.write("x", context) : Promise.resolve());
		await reload({ doc: docFacet({ built }) });
		await set("read");
		expect([doc.state.value.kind, doc.text.value]).toEqual(["loading", "t"]);
		expect(told(await writing)).toMatchObject({ code: "unavailable" });
		gate.resolve();
		await delivered();
		expect([doc.state.value.kind, role(doc)]).toEqual(["live", "reader"]);
		expect(errors).toEqual([]);
		await h.close(context);
	});

	it("a decision change while the attempt opens a native abandons it: the native closes, the next attempt admits", async () => {
		const built: string[] = [];
		const natives: string[] = [];
		const opened = deferred();
		const { h, set } = await served({ built, opened: opened.promise, natives }, { mode: "read" });
		const doc = h.hold(Doc, { id: "a" }, context);
		await delivered();
		expect(built).toEqual(["a:read"]);
		expect(doc.state.value.kind).toBe("loading");
		await set("none");
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		opened.resolve();
		await delivered();
		// Opened after its attempt was abandoned: closed at once, and nothing went live.
		expect(natives).toEqual(["open", "close"]);
		expect(doc.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
		doc.release();
		await h.close(context);
	});
});

describe("an admission that reads a named query", () => {
	const Item = obj({ id: str() });
	const Items = defineTable("items", { version: 1, columns: { id: str() }, key: ["id"] });
	const Shelf = local("test.shelf", {
		version: 1,
		params: {},
		members: { items: queries(Item, { all: obj({}) }), put: method(str()) },
	});
	const Reader = remote("test.reader", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		admission: obj({ shelf: str() }),
		state: { label: str() },
	});

	/** A facet serving `Reader`, whose admission reads the shelf's items live. */
	const readerFacet = () =>
		defineFacet<TestPrincipal>((facet) =>
			facet.serve(Reader, () => ({ label: constant("x") }), {
				admit: (_params, _principal, self) => {
					const items = self.liveQuery(self.get(Shelf, {}).items.all, {}, { first: 3 });
					return self.derive([items], () => allow({ shelf: "yes" }));
				},
			}),
		);

	it("parked on a read that failed is its attempt's first check: a reload of its type reports it and does not wait for the read", async () => {
		const failing = { on: false };
		const store = await memoryStore();
		const h = createHost<TestPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			store,
			onError: () => {},
		});
		const shelf = defineFacet<TestPrincipal>((facet) =>
			facet.serve(Shelf, (_, self) => {
				const rows = self.table(Items);
				const map = (row: { id: string }) => {
					if (failing.on) {
						throw new Error("the mapping is unavailable");
					}
					return row;
				};
				return {
					items: self.queries(
						rows,
						{ map },
						{ all: (_args: Record<string, never>) => query(Items).orderBy((item) => item.id) },
					),
					put: async (id, ctx) => {
						await self.tx(async (tx) => tx.put(rows, { id }), ctx);
						return null;
					},
				};
			}),
		);
		const plugins = (reader = readerFacet()) => [
			{ name: "@test/shelf", facet: shelf },
			{ name: "@test/reader", facet: reader },
		];
		await h.load(plugins(), context);
		const api = await h.get(Shelf, {}, context);
		await api.put("a", context);
		const held = await h.get(Reader, {}, context);
		// The read's next run fails: the decision cannot be read, so the object is sealed and parks on the read.
		failing.on = true;
		await api.put("b", context);
		await delivered();
		expect(held.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		const reloading = h.reload(plugins(), context);
		const pending = new Promise<"pending">((resolve) => {
			setTimeout(() => resolve("pending"), 200);
		});
		const report = await Promise.race([reloading, pending]);
		expect(report).not.toBe("pending");
		expect(report).toMatchObject({
			objects: [{ object: "test.reader", kind: "parked", cause: { kind: "waiting" } }],
		});
		// The read recovers: the parked attempt goes on.
		failing.on = false;
		await api.put("c", context);
		await delivered();
		expect(held.state.value.kind).toBe("live");
		await h.close(context);
		await store.close(context);
	});
});

describe("a decision over a followed member (ERNDL-1242)", () => {
	it("follows what it reads for its life: a policy's whileFollowed member has its value, and the gated object goes live", async () => {
		const Policy = local("app.policy", { version: 1, params: {}, members: { open: whileFollowed(bool()) } });
		const Gated = remote("app.gated", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			admission: obj({}),
			state: { n: int() },
		});
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const facet = defineFacet((h) => {
			h.serve(Policy, () => ({ open: constant(true) }));
			h.serve(Gated, () => ({ n: constant(1) }), {
				admit: (_params, _principal, self) =>
					self.derive([self.get(Policy, {}).open], ([open]) => (open ? allow({}) : deny("closed"))),
			});
		});
		await host.load([{ name: "@test/gated", facet }], context);
		const gated = host.hold(Gated, {}, context);
		await delivered();
		expect(gated.state.value.kind).toBe("live");
		await host.close(context);
	});

	it.each([
		["its first value", undefined],
		["a first failure, a plain error", "plain"],
		["a first failure, Chord's not_ready", "not_ready"],
		["a first failure, Chord's unavailable", "unavailable"],
	] as const)(
		"opens its own live query on %s of the followed member of a reference its arguments read, waiting for a failure to heal",
		async (_case, failure) => {
			// Astra, review rounds 4 and 5: the admission's reader opened while that member was loading and broke as if its
			// arguments read a followed source or a native; a first failure of that member broke it by the error's class
			// instead of waiting for it (a dependency's failure).
			const Size = local("app.size", { version: 1, params: {}, members: { n: whileFollowed(int()) } });
			const Gated = remote("app.sized-gate", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				admission: obj({}),
				state: { n: int() },
			});
			const world = await followedWorld();
			const facet = defineFacet<TestPrincipal>((h) => {
				serveFollowed(h, world.probe);
				h.serve(Size, (_params, self) => {
					const count = self.count(self.get(FollowedStore, {}).notes.of, { board: "size" });
					if (failure === undefined) {
						return { n: count };
					}
					return {
						n: self.derive([count], ([n]) => {
							if (n === 0) {
								throw upstreamFailure(failure);
							}
							return n;
						}),
					};
				});
				h.serve(Gated, () => ({ n: constant(1) }), {
					admit: (_params, _principal, self) => {
						const args = self.derive([self.get(Size, {}).n], ([n]) => ({ board: `answers${n}` }));
						const rows = self.liveQuery(self.get(FollowedStore, {}).notes.of, args, { first: 1 });
						return self.derive([rows], ([result]) => (result.rows.length === 0 ? allow({}) : deny("a row")));
					},
				});
			});
			expect((await world.server.reload([{ name: "@test/sized", facet }], context)).failed).toEqual([]);
			const store = await world.server.get(FollowedStore, {}, context);
			const size = await world.server.get(Size, {}, context);
			// The size's first count is held in flight once it fetched: the admission waits on it.
			const entered = deferred();
			const held = deferred();
			patchMethod(
				Read.prototype,
				"fetch",
				(fetch) =>
					async function (this: Read, ...args) {
						const result = await fetch.apply(this, args);
						entered.resolve();
						await held.promise;
						return result;
					},
			);
			try {
				const gated = world.server.hold(Gated, {}, context);
				await entered.promise;
				await delivered();
				// While the member loads, the admission shows loading: no failure.
				expect(gated.state.value).toEqual({ kind: "loading" });
				held.resolve();
				await delivered();
				expect(gated.state.value).toMatchObject(
					failure === undefined ? { kind: "live" } : { kind: "failed", cause: { kind: "waiting" } },
				);
				if (failure !== undefined) {
					// The upstream heals: the arguments move, and the admission goes on.
					await store.add({ board: "size", id: 1, author: "1" }, context);
					await delivered();
				}
				expect(gated.state.value).toEqual({ kind: "live" });
				expect(gated.n.value).toBe(1);
				gated.release();
				size.release();
			} finally {
				held.resolve();
				await world.close();
			}
		},
	);
});
