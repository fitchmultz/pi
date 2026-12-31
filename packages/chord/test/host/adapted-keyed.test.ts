// Adapted keyed watches and pins across provider changes, refusal, and removal.

import { describe, expect, it } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { evolve, int, keyed, local, method, obj } from "../../src/contracts/index.ts";
import { defineDocument } from "../../src/documents/index.ts";
import { AdaptedMembers } from "../../src/host/adapted.ts";
import { createHost, defineFacet, type Host, type Self } from "../../src/host/index.ts";
import { constant } from "../../src/state/index.ts";
import { changesOf, delivered, expectCollected, flushed, instancesOf, must, valuesOf } from "../support.ts";

describe("reload: keyed members of an older version follow the provider (fix round 1)", () => {
	it("updates an open old-version watch when only its mapping changes", async () => {
		const V1 = local("astra.keyed", { version: 1, params: {}, members: { rows: keyed(int()), set: method(int()) } });
		const V2 = evolve(V1, (e) => e.keyed("rows", obj({ n: int() })));
		const Rows = defineDocument("rows", {
			version: 1,
			schema: obj({ n: int() }),
			initial: () => ({ n: 0 }),
			keyed: true,
		});
		const facet = (factor: number) =>
			defineFacet((h) =>
				h.serve(
					V2,
					(_, self) => {
						const rows = self.document(Rows);
						return {
							rows,
							set: async (n, ctx) => {
								await rows.change(
									"a",
									(draft) => {
										draft.n = n;
									},
									ctx,
								);
								return null;
							},
						};
					},
					{ accepts: { 1: { keyed: { rows: (current) => current.n * factor } } } },
				),
			);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@astra/keyed", facet: facet(2) }], context);
		const old = await host.get(V1, {}, context);
		await old.set(3, context);
		const watch = must(await old.rows.watch("a", context));
		expect(watch.value).toBe(6);
		watch.start(async () => {});
		await host.reload([{ name: "@astra/keyed", facet: facet(4) }], context);
		await flushed();
		await old.set(5, context);
		await delivered();
		const actual = watch.value;
		const fresh = await old.rows.get("a", context);
		await watch.stop();
		old.release();
		await host.close(context);
		expect({ actual, fresh }).toEqual({ actual: 20, fresh: 20 });
	});

	it("updates mappings of an existing older watch and factory pin", async () => {
		const V1 = local("sol.keyed", {
			version: 1,
			params: {},
			members: { entries: keyed(obj({ old: int() })), set: method(int()) },
		});
		const V2 = evolve(V1, (e) => e.keyed("entries", obj({ n: int() })));
		const V3 = evolve(V2, (e) => e.keyed("entries", obj({ n: int() })));
		const Doc = defineDocument("entries", {
			version: 1,
			schema: obj({ n: int() }),
			keyed: true,
			initial: () => ({ n: 0 }),
		});
		const View = local("sol.keyed.view", { version: 1, params: {}, members: { old: int() } });
		const view = defineFacet((h) =>
			h.serve(View, (_, self) => {
				const pin = self.get(V1, {}).entries.at("k");
				return { old: self.derive([pin], ([value]) => value.old) };
			}),
		);
		const entriesOf = (_params: Record<string, never>, self: Self) => {
			const entries = self.document(Doc);
			return {
				entries,
				set: async (n: number, ctx: Context) => {
					await entries.change(
						"k",
						(draft) => {
							draft.n = n;
						},
						ctx,
					);
					return null;
				},
			};
		};
		const host = createHost({ onError: () => {} });
		try {
			await host.load(
				[
					{
						name: "@sol/keyed",
						facet: defineFacet((h) =>
							h.serve(V2, entriesOf, { accepts: { 1: { keyed: { entries: (value) => ({ old: value.n }) } } } }),
						),
					},
					{ name: "@sol/view", facet: view },
				],
				context,
			);
			const old = await host.get(V1, {}, context);
			const reader = await host.get(View, {}, context);
			await old.set(1, context);
			const watch = must(await old.entries.watch("k", context));
			const calls = changesOf(watch);
			await host.reload(
				[
					{
						name: "@sol/keyed",
						facet: defineFacet((h) =>
							h.serve(V3, entriesOf, {
								accepts: {
									1: { keyed: { entries: (value) => ({ old: value.n * 10 }) } },
									2: { keyed: { entries: (value) => value } },
								},
							}),
						),
					},
					{ name: "@sol/view", facet: view },
				],
				context,
			);
			(await host.get(V3, {}, context)).release();
			await old.set(2, context);
			await delivered();
			expect(valuesOf(calls).at(-1)).toEqual({ old: 20 });
			expect(reader.old.value).toBe(20);
		} finally {
			await host.close(context);
		}
	});
});

describe("reload: keyed members unchanged at a consumer's version follow a later mapping (fix round 1)", () => {
	const RowsV1 = local("app.rows", {
		version: 1,
		params: {},
		members: { rows: keyed(obj({ n: int() })), set: method(int()) },
	});
	/** v2 adds a member: `rows` is unchanged for v1 consumers. */
	const RowsV2 = evolve(RowsV1, (e) => e.addState("extra", int()));
	/** v3 changes `rows` (same shape): v1 and v2 consumers read it mapped. */
	const RowsV3 = evolve(RowsV2, (e) => e.keyed("rows", obj({ n: int() })));
	const Rows = defineDocument("rows", {
		version: 1,
		schema: obj({ n: int() }),
		initial: () => ({ n: 0 }),
		keyed: true,
	});
	const View = local("app.rows.view", { version: 1, params: {}, members: { n: int() } });
	const ten = (value: { readonly n: number }) => ({ n: value.n * 10 });

	const members = (_params: Record<string, never>, self: Self) => {
		const docs = self.document(Rows);
		return {
			rows: docs,
			set: async (n: number, ctx: Context) => {
				await docs.change(
					"k",
					(draft) => {
						draft.n = n;
					},
					ctx,
				);
				return null;
			},
		};
	};
	const current = defineFacet((h) => h.serve(RowsV1, members));
	const unchanged = defineFacet((h) =>
		h.serve(RowsV2, (params, self) => ({ ...members(params, self), extra: constant(0) }), { accepts: { 1: {} } }),
	);
	const mapped = defineFacet((h) =>
		h.serve(RowsV3, (params, self) => ({ ...members(params, self), extra: constant(0) }), {
			accepts: { 1: { keyed: { rows: ten } }, 2: { keyed: { rows: ten } } },
		}),
	);

	/** A v1 consumer's factory pin of row "k". */
	const view = defineFacet((h) =>
		h.serve(View, (_, self) => {
			const pin = self.get(RowsV1, {}).rows.at("k");
			return { n: self.derive([pin], ([value]) => value.n) };
		}),
	);

	/** Loads `first`, watches and pins row "k" as a v1 consumer, reloads to `second`, sets 2 and reads all three. */
	async function across(first: typeof mapped) {
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@app/rows", facet: first },
				{ name: "@app/view", facet: view },
			],
			context,
		);
		const old = await host.get(RowsV1, {}, context);
		const reader = await host.get(View, {}, context);
		await old.set(1, context);
		const watch = must(await old.rows.watch("k", context));
		watch.start(async () => {});
		await host.reload(
			[
				{ name: "@app/rows", facet: mapped },
				{ name: "@app/view", facet: view },
			],
			context,
		);
		await flushed();
		await old.set(2, context);
		await delivered();
		const result = { watch: watch.value, get: await old.rows.get("k", context), pin: reader.n.value };
		await watch.stop();
		old.release();
		reader.release();
		await host.close(context);
		return result;
	}

	it.each([
		["current version", current],
		["unchanged older version", unchanged],
	] as const)("re-maps a key watched and pinned at the %s", async (_version, first) => {
		const result = await across(first);
		expect(result).toEqual({ watch: { n: 20 }, get: { n: 20 }, pin: 20 });
	});
});

describe("reload: keyed sources of an older version through a removal (fix round 2)", () => {
	const V1 = local("app.keyed.removal", {
		version: 1,
		params: {},
		members: { rows: keyed(int()), set: method(int()) },
	});
	const V2 = evolve(V1, (e) => e.keyed("rows", obj({ n: int() })));
	const Rows = defineDocument("rows", {
		version: 1,
		schema: obj({ n: int() }),
		initial: () => ({ n: 0 }),
		keyed: true,
	});
	const View = local("app.keyed.removal.view", { version: 1, params: {}, members: { n: int() } });
	const keyMappings = instancesOf(AdaptedMembers, "key");

	/** Serves `V2`, mapping its rows to v1 times `factor`; `set` writes row "a". */
	const rows = (factor: number) =>
		defineFacet((h) =>
			h.serve(
				V2,
				(_, self) => {
					const docs = self.document(Rows);
					const set = async (n: number, ctx: Context) => {
						await docs.change(
							"a",
							(draft) => {
								draft.n = n;
							},
							ctx,
						);
						return null;
					};
					return { rows: docs, set };
				},
				{ accepts: { 1: { keyed: { rows: (current) => current.n * factor } } } },
			),
		);

	/** A v1 consumer's factory pin of row "a". */
	const view = defineFacet((h) =>
		h.serve(View, (_, self) => {
			const pin = self.get(V1, {}).rows.at("a");
			return { n: self.derive([pin], ([value]) => value) };
		}),
	);

	it("re-maps an open older keyed watch and a factory pin through the re-served provider (Astra, Sol)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@app/rows", facet: rows(2) },
				{ name: "@app/view", facet: view },
			],
			context,
		);
		const old = await host.get(V1, {}, context);
		const reader = await host.get(View, {}, context);
		await old.set(3, context);
		const watch = must(await old.rows.watch("a", context));
		const calls = changesOf(watch);
		expect([watch.value, reader.n.value]).toEqual([6, 6]);
		await host.reload([{ name: "@app/view", facet: view }], context);
		await flushed();
		// Frozen while the type is gone: the last mapped value.
		expect(watch.value).toBe(6);
		await host.reload(
			[
				{ name: "@app/rows", facet: rows(4) },
				{ name: "@app/view", facet: view },
			],
			context,
		);
		await flushed();
		await old.set(5, context);
		await delivered();
		expect({ watch: watch.value, get: await old.rows.get("a", context), pin: reader.n.value }).toEqual({
			watch: 20,
			get: 20,
			pin: 20,
		});
		expect(valuesOf(calls).at(-1)).toBe(20);
		await watch.stop();
		old.release();
		reader.release();
		await host.close(context);
	});

	it("keeps no removed instance's mappings once the reference moved, its watch open (decision: references only)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/rows", facet: rows(2) }], context);
		const from = keyMappings.length;
		const old = await host.get(V1, {}, context);
		await old.set(3, context);
		const watch = must(await old.rows.watch("a", context));
		watch.start(async () => {});
		// The removed instance's mapping of the key: nothing of it outlives it through the reference.
		const removed = keyMappings.slice(from);
		expect(removed.length).toBeGreaterThan(0);
		await host.reload([], context);
		await host.reload([{ name: "@app/rows", facet: rows(4) }], context);
		// The re-served object's documents start over (no store here).
		await old.set(3, context);
		await delivered();
		expect(watch.value).toBe(12);
		await expectCollected(...removed);
		await watch.stop();
		old.release();
		await host.close(context);
	});
});

describe("reload: references keep their last values through a removal, a refusal and an end while they wait (fix round 3)", () => {
	const V1 = local("app.waiting", {
		version: 1,
		params: { id: int() },
		members: { rows: keyed(int()), set: method(int()) },
	});
	const V2 = evolve(V1, (e) => e.keyed("rows", obj({ n: int() })));
	const Rows = defineDocument("rows", {
		version: 1,
		schema: obj({ n: int() }),
		initial: () => ({ n: 0 }),
		keyed: true,
	});
	const keyMappings = instancesOf(AdaptedMembers, "key");

	/** Serves `V2`, `set` writing row "a"; mapping v1's rows times `factor`, or refusing v1 without one. */
	const rows = (factor?: number) =>
		defineFacet((h) =>
			h.serve(
				V2,
				(_, self) => {
					const docs = self.document(Rows);
					const set = async (n: number, ctx: Context) => {
						await docs.change(
							"a",
							(draft) => {
								draft.n = n;
							},
							ctx,
						);
						return null;
					};
					return { rows: docs, set };
				},
				factor === undefined ? {} : { accepts: { 1: { keyed: { rows: (current) => current.n * factor } } } },
			),
		);

	/** A v1 reference to object `id` with row "a" at 3 and an open, started watch of it. */
	async function watched(host: Host, id: number) {
		const old = await host.get(V1, { id }, context);
		await old.set(3, context);
		const watch = must(await old.rows.watch("a", context));
		const calls = changesOf(watch);
		let closed = false;
		watch.closed
			.then(() => {
				closed = true;
			})
			.catch(() => {});
		return { old, watch, calls, closed: () => closed };
	}

	it("keeps an older keyed watch when the refusal idles its object, which ends (Astra)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/rows", facet: rows(2) }], context);
		const { old, watch, closed } = await watched(host, 1);
		expect(watch.value).toBe(6);
		// v1 refused: its only holder waits, so the object (with params) ends; its pinned keys wait too.
		await host.reload([{ name: "@app/rows", facet: rows() }], context);
		await flushed();
		expect(old.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		await host.reload([{ name: "@app/rows", facet: rows(4) }], context);
		await old.set(5, context);
		await delivered();
		expect({ closed: closed(), watch: watch.value, get: await old.rows.get("a", context) }).toEqual({
			closed: false,
			watch: 20,
			get: 20,
		});
		old.release();
		await host.close(context);
	});

	it("keeps an older keyed watch through a refusal and then a removal of its type (Sol)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/rows", facet: rows(2) }], context);
		const { old, calls, closed } = await watched(host, 1);
		const current = await host.get(V2, { id: 1 }, context);
		await host.reload([{ name: "@app/rows", facet: rows() }], context);
		await delivered();
		expect(old.state.value.kind).toBe("failed");
		current.release();
		await host.reload([], context);
		await host.reload([{ name: "@app/rows", facet: rows(4) }], context);
		await old.set(3, context);
		await delivered();
		expect([closed(), valuesOf(calls).at(-1)]).toEqual([false, 12]);
		old.release();
		await host.close(context);
	});

	it("keeps no removed instance's mappings while its keyed watch stays open (Sol)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/rows", facet: rows(2) }], context);
		const from = keyMappings.length;
		const { old, watch } = await watched(host, 1);
		const removed = keyMappings.slice(from);
		expect(removed.length).toBeGreaterThan(0);
		await host.reload([], context);
		await host.reload([{ name: "@app/rows", facet: rows(4) }], context);
		await old.set(3, context);
		await delivered();
		expect(watch.value).toBe(12);
		// The watch is still open: what it follows now is the re-served object's instance.
		await expectCollected(...removed);
		old.release();
		await host.close(context);
	});
});

describe("reload: stopping a keyed watch drops its pin and last value while its reference waits (fix round 4)", () => {
	it("drops a stopped key's document while its reference still waits (Sol)", async () => {
		const K1 = local("app.waiting.key", {
			version: 1,
			params: {},
			members: { rows: keyed(obj({ n: int() })), extra: int(), set: method(int()) },
		});
		const K2 = evolve(K1, (e) => e.state("extra", int()));
		const Doc = defineDocument("rows", {
			version: 1,
			schema: obj({ n: int() }),
			initial: () => ({ n: 1 }),
			keyed: true,
		});
		const facet = defineFacet((h) =>
			h.serve(
				K2,
				(_, self) => {
					const rows = self.document(Doc);
					const set = async (n: number, ctx: Context) => {
						await rows.change(
							"k",
							(draft) => {
								draft.n = n;
							},
							ctx,
						);
						return null;
					};
					return { rows, extra: constant(0), set };
				},
				{ accepts: { 1: { state: { extra: (value) => value } } } },
			),
		);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/key", facet }], context);
		const ref = await host.get(K1, {}, context);
		await ref.set(3, context);
		// A watch of the key while the type is removed (the reference waits, its key with its last value), then
		// stopped; the watch itself goes out of scope here.
		const watched = async () => {
			const watch = must(await ref.rows.watch("k", context));
			watch.start(async () => {});
			const value = new WeakRef(watch.value);
			await host.reload([], context);
			await watch.stop();
			return value;
		};
		const document = await watched();
		expect(ref.state.value.kind).toBe("failed");
		await expectCollected(document);
		ref.release();
		await host.close(context);
	});
});

describe("keyed mappings per member (final review)", () => {
	it("maps one document exposed as two keyed members through each member's own mapping (Astra)", async () => {
		const K1 = local("app.keyed-alias", {
			version: 1,
			params: {},
			members: { first: keyed(int()), second: keyed(int()), set: method(int()) },
		});
		const K2 = evolve(K1, (e) => e.keyed("first", obj({ n: int() })).keyed("second", obj({ n: int() })));
		const Rows = defineDocument("rows", {
			version: 1,
			schema: obj({ n: int() }),
			initial: () => ({ n: 0 }),
			keyed: true,
		});
		const facet = defineFacet((h) =>
			h.serve(
				K2,
				(_, self) => {
					const rows = self.document(Rows);
					const set = async (n: number, ctx: Context) => {
						await rows.change(
							"a",
							(draft) => {
								draft.n = n;
							},
							ctx,
						);
						return null;
					};
					return { first: rows, second: rows, set };
				},
				{ accepts: { 1: { keyed: { first: (value) => value.n, second: (value) => value.n * 10 } } } },
			),
		);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/keyed-alias", facet }], context);
		const ref = await host.get(K1, {}, context);
		await ref.set(5, context);
		const first = must(await ref.first.watch("a", context));
		const second = must(await ref.second.watch("a", context));
		expect({ first: first.value, second: second.value, read: await ref.second.get("a", context) }).toEqual({
			first: 5,
			second: 50,
			read: 50,
		});
		await first.stop();
		await second.stop();
		ref.release();
		await host.close(context);
	});
});
