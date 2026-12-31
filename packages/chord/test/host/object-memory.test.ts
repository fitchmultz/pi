// What objects, references, and reloads release from memory.

import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { bool, int, local, method, obj, remote, str } from "../../src/contracts/index.ts";
import { ChordError, type Principal } from "../../src/data/index.ts";
import { Attempt } from "../../src/host/attempt.ts";
import {
	allow,
	type Ctx,
	createHost,
	defineFacet,
	deny,
	type Facet,
	type Host,
	type Self,
} from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { defineRegistry } from "../../src/registries/index.ts";
import { constant, type Watchable, type Writable } from "../../src/state/index.ts";
import {
	deferred,
	delivered,
	expectCollected,
	failLive,
	fakeTimers,
	flushed,
	instancesOf,
	loaded,
	must,
	rejection,
	Server,
	settledHeap,
	type TestPrincipal,
} from "../support.ts";
import { waitFor } from "../wait-for.ts";
import { List, Page, Pure, reloadApp, Store, servePure, serveStore } from "./fixtures/object.ts";

describe("GC", () => {
	it("collects an ended object with its documents, derives and watches", async () => {
		const refs: WeakRef<object>[] = [];
		const { host } = await loaded((h) => {
			h.serve(Store, (_, self) => serveStore(self));
			h.serve(Page, (_, self) => {
				const list = self.document(List);
				const label = self.derive([list, self.get(Store, {}).count], ([l, c]) => `${l.items.length}/${c}`);
				refs.push(new WeakRef(self), new WeakRef(list), new WeakRef(label));
				return { label, slow: async () => null };
			});
		});
		const store = await host.get(Store, {}, context);
		await (async () => {
			const page = await host.get(Page, { id: 1 }, context);
			const watch = await page.label.watch(context);
			refs.push(new WeakRef(watch), new WeakRef(page));
			page.release();
		})();
		await store.add({ text: "x" }, context);
		await delivered();
		expect(refs).toHaveLength(5);
		await expectCollected(...refs);
	});

	it("keeps nothing in a released reference or a stopped watch", async () => {
		const { host } = await loaded((h) => h.serve(Store, (_, self) => serveStore(self)));
		const store = await host.get(Store, {}, context);
		const held = await host.get(Store, {}, context);
		const refs = await (async () => {
			const watch = await store.count.watch(context);
			await watch.stop();
			const reference = await host.get(Store, {}, context);
			const watched: Watchable<number> = reference.count;
			await watched.watch(context);
			reference.release();
			return [new WeakRef(watch), new WeakRef(reference)];
		})();
		await held.add({ text: "x" }, context);
		expect(held.count.value).toBe(1);
		await expectCollected(...refs);
	});
});

describe("GC of released references", () => {
	it("keeps neither the declaring object nor the host in a released self.get reference", async () => {
		const { reference, refs: released } = await (async () => {
			const refs: WeakRef<object>[] = [];
			let declared: unknown;
			const { host } = await loaded((h) => {
				h.serve(Store, (_, self) => serveStore(self));
				h.serve(Page, (_, self) => {
					declared = self.get(Store, {});
					refs.push(new WeakRef(self));
					return { label: constant(""), slow: async () => null };
				});
			});
			(await host.get(Page, { id: 1 }, context)).release();
			await flushed();
			refs.push(new WeakRef(host));
			return { reference: declared, refs };
		})();
		await expectCollected(...released);
		expect(reference).toBeDefined();
	});
});

describe("GC of failed objects", () => {
	fakeTimers();

	it("collects one after its last reference while its backoff entry exists; the entry expires on its own", async () => {
		const refs: WeakRef<object>[] = [];
		const { host, errors } = await loaded((h) => {
			h.serve(Store, (_, self) => serveStore(self));
			h.serve(Page, (_, self) => {
				const list = self.document(List);
				const label = self.derive([list, self.get(Store, {}).count], ([l, c]) => `${l.items.length}/${c}`);
				const native = self.open(
					async () => ({ buffer: new Uint8Array(16) }),
					() => {},
				);
				self.open(
					async () => {
						throw new Error("offline");
					},
					() => {},
				);
				const slow = async () => null;
				refs.push(new WeakRef(self), new WeakRef(list), new WeakRef(label), new WeakRef(native), new WeakRef(slow));
				return { label, slow };
			});
		});
		const got = rejection(host.get(Page, { id: 1 }, context, { readyTimeout: 100 }));
		await vi.advanceTimersByTimeAsync(100);
		await got;
		expect(vi.getTimerCount()).toBe(1);
		// The reports' errors keep their stack frames' receivers until formatted (V8): an app logs and drops them.
		errors.length = 0;
		await expectCollected(...refs);
		await vi.advanceTimersByTimeAsync(900);
		expect(vi.getTimerCount()).toBe(0);
	});
});

// Found by the review of round 1 (Astra 3): a denied object kept its retired provider's contract (`#grantedBy`).
describe("GC of a retired contract", () => {
	const declarePicture = () =>
		remote("test.picture", { version: 1, params: {}, hostAddress: () => Server(), ticks: { show: {} } });
	const picture = (Type: ReturnType<typeof declarePicture>, allowed: boolean) => [
		{
			name: "@test/picture",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(Type, () => ({}), {
					admit: () => constant(allowed ? allow({ granted: ["show"] }) : deny("paused")),
				}),
			),
		},
	];

	it("is collected while its successor denies the held object: no contract is kept beside its attempt", async () => {
		const h = createHost<TestPrincipal>({ principal: { kind: "server" }, address: Server(), onError: () => {} });
		const retired = (() => {
			const Type = declarePicture();
			return { Type: new WeakRef(Type), loaded: h.load(picture(Type, true), context) };
		})();
		await retired.loaded;
		const ref = await h.get(declarePicture(), {}, context);
		expect(ref.granted.has("show")).toBe(true);
		await h.reload(picture(declarePicture(), false), context);
		await delivered();
		// Denied, the reference keeps its last grant (ERNDL-1536): a set of names, which keeps no contract.
		expect([ref.state.value, [...ref.granted]]).toMatchObject([
			{ kind: "failed", cause: { kind: "denied" } },
			["show"],
		]);
		await expectCollected(retired.Type);
		ref.release();
		await h.close(context);
	});
});

describe("GC of a parked chain", () => {
	it("collects a chain parked on a type not served, released from its top: objects, attempts and index entries", async () => {
		const Top = local("app.top", { version: 1, params: { id: int() }, members: { n: int() } });
		const Mid = local("app.mid", { version: 1, params: { id: int() }, members: { n: int() } });
		const Missing = local("app.missing", { version: 1, params: {}, members: { n: int() } });
		const refs: WeakRef<object>[] = [];
		const { host } = await loaded((h) => {
			h.serve(Mid, (_, self) => {
				refs.push(new WeakRef(self));
				return { n: self.get(Missing, {}).n };
			});
			h.serve(Top, ({ id }, self) => {
				refs.push(new WeakRef(self));
				return { n: self.get(Mid, { id }).n };
			});
		});
		const top = host.hold(Top, { id: 1 }, context);
		await flushed();
		expect(top.state.value).toMatchObject({
			kind: "failed",
			cause: {
				kind: "waiting",
				error: { message: "waiting for app.mid(1): app.missing is not served here" },
			},
		});
		top.release();
		await flushed();
		expect(refs).toHaveLength(2);
		await expectCollected(...refs);
	});
});

describe("reload: GC", () => {
	it("collects a restart's old attempt and its closures once it ended", async () => {
		const attempts = instancesOf(Attempt, "activate");
		const gate = deferred();
		const { host } = await loaded((h) => servePure(h, "v1", 1, [gate.promise]));
		const pure = await host.get(Pure, {}, context);
		const old = pure.bump(context);
		const from = attempts.length - 1;
		await reloadApp(host, (h) => servePure(h, "v2", 1));
		gate.resolve();
		await old;
		await flushed();
		await expectCollected(attempts[from]);
		expect(pure.state.value).toEqual({ kind: "live" });
		await host.close(context);
	});

	it("collects a removed type's objects, its provider, its registry entries and the old facet's code", async () => {
		const Names = defineRegistry<string, string[]>("app.names", { version: 1 });
		const objects = instancesOf(ChordObject, "remove");
		const host = createHost({ onError: () => {} });
		/** Loads the plugin; only the host keeps its facet. */
		const load = (): [WeakRef<object>, Promise<unknown>] => {
			const made = defineFacet((h, self) => {
				servePure(h, "v1", 1);
				h.serve(Names, { compose: (table) => table.map(({ value }) => value) });
				self.contribute(Names, "x");
			});
			return [new WeakRef(made), host.load([{ name: "@test/app", facet: made }], context)];
		};
		const [facet, loading] = load();
		await loading;
		await host.get(Pure, {}, context).then((pure) => pure.release());
		await host.reload([], context);
		await flushed();
		expect(objects).toHaveLength(1);
		await expectCollected(objects[0], facet);
		await host.close(context);
	});
});

describe("what an object keeps (hold memory)", () => {
	it("a live object that declares nothing, with its reference: under 4.5 KiB", async () => {
		const Plain = local("heap.plain", { version: 1, params: { id: str() }, members: { v: str() } });
		const { host } = await loaded((h) => h.serve(Plain, ({ id }) => ({ v: constant(id) })));
		const hold = async (from: number, to: number) => {
			const references = [];
			for (let id = from; id < to; id++) {
				references.push(await host.get(Plain, { id: `p${id}` }, context));
			}
			return references;
		};
		// A warm-up first: what the first objects make for good (compiled code, caches) is no object's.
		const warm = await hold(0, 300);
		const before = await settledHeap();
		const held = await hold(300, 2_300);
		const each = ((await settledHeap()) - before) / held.length;
		// Measured 3.1 KiB; 6.5 KiB when every attempt, object and reference made its maps, sets and lists up front
		// (ten empty maps and sets, and lists with room for 17 items for the one they got).
		expect(each).toBeLessThan(4.5 * 1024);
		for (const reference of [...warm, ...held]) {
			reference.release();
		}
		await host.close(context);
	});
});

describe("how many copies an end makes (hot swap)", () => {
	const Item = local("gc.item", { version: 1, params: { id: int() }, members: { n: int() } });

	/** The copies `keptError` makes while `run` runs: each sets its stack text on a new error (counted, not timed). */
	async function copiesWhile(run: () => Promise<void>): Promise<number> {
		const defined = vi.spyOn(Object, "defineProperty");
		try {
			await run();
			return defined.mock.calls.filter(([, key]) => key === "stack").length;
		} finally {
			defined.mockRestore();
		}
	}

	it("releasing a healthy object copies nothing: its end's error is made inert", async () => {
		const { host } = await loaded((h) => h.serve(Item, () => ({ n: constant(1) })));
		const ref = await host.get(Item, { id: 1 }, context);
		const copies = await copiesWhile(async () => {
			ref.release();
			await flushed();
		});
		expect(copies).toBe(0);
		await host.close(context);
	});

	it("a live failure is copied once for every store of the object and its attempt", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		let self: Self | undefined;
		const { host } = await loaded((h) =>
			h.serve(Item, (_, s) => {
				self = s;
				return { n: constant(1) };
			}),
		);
		const ref = await host.get(Item, { id: 1 }, context);
		const copies = await copiesWhile(async () => {
			failLive(attempted, must(self), new ChordError({ code: "unavailable", message: "boom" }));
			await flushed();
		});
		expect([ref.state.value.kind, copies]).toEqual(["failed", 1]);
		ref.release();
		await host.close(context);
	});
});

describe("what an object keeps of its creator (hot swap)", () => {
	const Child = local("gc.child", { version: 1, params: { id: int() }, members: { n: int() } });
	const Creator = local("gc.creator", {
		version: 1,
		params: { id: int() },
		members: { n: int(), make: method(int()) },
	});
	/** With params: no host lifetime, so `load` does not wait for it. */
	const Gate = local("gc.gate", { version: 1, params: { id: int() }, members: { n: int() } });

	/**
	 * `@gc/app`'s facet of generation `generation`: the creator, whose factory gets the child (a dependency made during
	 * its activation) and whose `make` gets one with `ctx.get`; and a weak reference to what only its code keeps.
	 */
	function app(generation: number): { readonly facet: Facet<Principal>; readonly code: WeakRef<object> } {
		const code = { generation };
		const facet = defineFacet((h) =>
			h.serve(Creator, ({ id }, self) => ({
				n: self.derive([self.get(Child, { id }).n], ([value]) => value + code.generation),
				make: async (other: number, ctx: Ctx) => {
					await ctx.get(Child, { id: other });
					return null;
				},
			})),
		);
		return { facet, code: new WeakRef(code) };
	}

	/** `@gc/child`'s facet, unchanged across the reloads: the child waits for the gate, which opens at `opened`. */
	function child(opened: Promise<void>): Facet<Principal> {
		return defineFacet((h) => {
			// It lingers: an object a call got, released when the call settled, is still there for the test to hold.
			h.serve(Child, (_, self) => ({ n: self.get(Gate, { id: 0 }).n }), { linger: 60_000 });
			h.serve(Gate, (_, self) => {
				self.open(
					() => opened,
					() => {},
				);
				return { n: constant(1) };
			});
		});
	}

	/** A host running `children` and `@gc/app` at its first generation, and a weak reference to that generation's code. */
	async function started(
		children: Facet<Principal>,
	): Promise<{ readonly host: Host; readonly code: WeakRef<object> }> {
		const host = createHost({ onError: () => {} });
		const { facet, code } = app(0);
		await host.load(
			[
				{ name: "@gc/child", facet: children },
				{ name: "@gc/app", facet },
			],
			context,
		);
		return { host, code };
	}

	/** Reloads `@gc/app` to its next generation, `children` unchanged. */
	async function reloaded(host: Host, children: Facet<Principal>): Promise<void> {
		await host.reload(
			[
				{ name: "@gc/child", facet: children },
				{ name: "@gc/app", facet: app(1).facet },
			],
			context,
		);
		await flushed();
	}

	it("a dependency outliving its creator keeps neither the creator nor its code (prompt's, providers' shape)", async () => {
		const children = child(Promise.resolve());
		const { host, code } = await started(children);
		try {
			const creator = await host.get(Creator, { id: 1 }, context);
			expect(creator.n.value).toBe(1);
			// The child stays, held elsewhere; its creator ends, and its plugin is reloaded.
			const kept = await host.get(Child, { id: 1 }, context);
			creator.release();
			await flushed();
			await reloaded(host, children);
			await expectCollected(code);
			expect(kept.n.value).toBe(1);
			kept.release();
		} finally {
			await host.close(context);
		}
	});

	it("an object a method gets keeps neither the call, nor its creator's restarted old attempt and code", async () => {
		const children = child(Promise.resolve());
		const { host, code } = await started(children);
		try {
			const creator = await host.get(Creator, { id: 1 }, context);
			await creator.make(2, context);
			// The object the call made, lingering after it: no new one.
			const kept = await host.get(Child, { id: 2 }, context);
			// The creator restarts on the new code (held, so its object stays).
			await reloaded(host, children);
			await expectCollected(code);
			expect(kept.n.value).toBe(1);
			kept.release();
			creator.release();
		} finally {
			await host.close(context);
		}
	});

	it("a child whose first activation is parked keeps its creator's chain until the park ends, then lets go", async () => {
		const gate = deferred();
		const children = child(gate.promise);
		const { host, code } = await started(children);
		try {
			// The creator's child parks on the gate; the test holds it, so it outlives its creator.
			const creator = host.hold(Creator, { id: 1 }, context);
			const kept = host.hold(Child, { id: 1 }, context);
			await flushed();
			expect(kept.state.value.kind).toBe("loading");
			creator.release();
			await flushed();
			await reloaded(host, children);
			// Still parked: its first activation is its creator's work (the limit, design §6). It goes on and lets go.
			gate.resolve();
			await waitFor(() => expect(kept.state.value.kind).toBe("live"));
			await expectCollected(code);
			kept.release();
		} finally {
			await host.close(context);
		}
	});

	for (const made of ["self.get", "ctx.get"] as const) {
		it(`a child (${made}) whose first admission is denied keeps its creator's chain until it is allowed`, async () => {
			const Door = local("gc.door", { version: 1, params: {}, members: { open: bool() } });
			const Guarded = remote("gc.guarded", {
				version: 1,
				hostAddress: () => Server(),
				admission: obj({}),
				params: { id: int() },
				state: { n: int() },
			});
			const Maker = local("gc.maker", { version: 1, params: { id: int() }, members: { n: int(), make: method() } });
			let door: Writable<boolean> | undefined;
			const guarded = {
				name: "@gc/guarded",
				facet: defineFacet((h) => {
					h.serve(Door, (_, self) => {
						door = self.writable(false);
						return { open: self.derive([door], ([open]) => open) };
					});
					h.serve(Guarded, () => ({ n: constant(1) }), {
						admit: (_, __, self) =>
							self.derive([self.get(Door, {}).open], ([open]) => (open ? allow({}) : deny("closed"))),
					});
				}),
			};
			const maker = (generation: number) => {
				const code = { generation };
				const facet = defineFacet((h) =>
					h.serve(Maker, ({ id }, self) => ({
						n: made === "self.get" ? self.get(Guarded, { id }).n : constant(code.generation),
						make: async (ctx: Ctx) => {
							await ctx.get(Guarded, { id }).catch(() => {});
							return null;
						},
					})),
				);
				return { plugins: [guarded, { name: "@gc/maker", facet }], code: new WeakRef(code) };
			};
			const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
			try {
				const code = await (async () => {
					const { plugins, code: originalCode } = maker(0);
					await host.load(plugins, context);
					return originalCode;
				})();
				const creator = host.hold(Maker, { id: 1 }, context);
				await flushed();
				if (made === "ctx.get") {
					await creator.make(context);
				}
				const kept = host.hold(Guarded, { id: 1 }, context);
				await flushed();
				expect(kept.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } });
				creator.release();
				await flushed();
				await host.reload(maker(1).plugins, context);
				// Denied, never activated: its first activation is still its creator's work (the limit, design §6).
				must(door).set(true);
				await waitFor(() => expect(kept.state.value.kind).toBe("live"));
				await expectCollected(code);
				kept.release();
			} finally {
				await host.close(context);
			}
		});
	}
});
