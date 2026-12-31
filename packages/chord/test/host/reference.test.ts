// Reference acquisition, release, keyed members, dependency cycles, and retained memory.

import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "../../src/context/index.ts";
import { evolve, int, keyed, local, method, obj, remote, str } from "../../src/contracts/index.ts";
import { broken, ChordError } from "../../src/data/index.ts";
import { defineDocument, type KeyedHandle } from "../../src/documents/index.ts";
import { createHost, defineFacet, type RefState } from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { Binding, resolveWatchable } from "../../src/host/reference.ts";
import { RemoteObject } from "../../src/remote/remote-object.ts";
import { constant } from "../../src/state/index.ts";
import type { Store } from "../../src/store/index.ts";
import type { ChordStore } from "../../src/store/store.ts";
import type { Watchable } from "../../src/watch.ts";
import {
	changesOf,
	delivered,
	expectCollected,
	flushed,
	framesOf,
	instancesOf,
	loaded,
	memoryStore,
	must,
	Notes,
	rejection,
	Server,
	settledHeap,
} from "../support.ts";
import { waitFor } from "../wait-for.ts";
import { Counter, serveCounter, Viewer } from "./fixtures/reference.ts";

describe("references", () => {
	it("are hydrated when got; their state members are watchables", async () => {
		const { host } = await loaded((h) => h.serve(Counter, (_, self) => serveCounter(self)));
		const counter = await host.get(Counter, {}, context);
		expect(counter.doc.value).toEqual({ n: 0 });
		const frames = framesOf(await counter.doc.watch(context));
		await counter.bump(context);
		await delivered();
		expect(frames).toEqual([[{ n: 1 }, [["s", ["n"], 1]]]]);
		expect(counter.doc.value).toEqual({ n: 1 });
	});

	it("keep their last state after release, which is idempotent; a watch, a call and a member's source reject released", async () => {
		const { host } = await loaded((h) => h.serve(Counter, (_, self) => serveCounter(self)));
		const counter = await host.get(Counter, {}, context);
		await counter.bump(context);
		counter.release();
		counter.release();
		const released = { code: "released", message: "app.counter: released" };
		// Never read before the release: its last value all the same (every member of the binding).
		expect(counter.doc.value).toEqual({ n: 1 });
		expect(counter.state.value).toMatchObject({ kind: "ended", error: released });
		expect(await rejection(counter.doc.watch(context))).toEqual(released);
		expect(await rejection(counter.bump(context))).toEqual(released);
		expect(() => resolveWatchable(counter.doc)).toThrow("app.counter: released");
	});

	it("keep each member at release as their object has it: a computed derive is not computed again, a dirty one once", async () => {
		const Twice = local("app.twice", { version: 1, params: {}, members: { a: int(), b: int(), set: method(int()) } });
		const computes: string[] = [];
		const { host } = await loaded((h) =>
			h.serve(Twice, (_, self) => {
				const n = self.writable(2);
				const counted = (name: string, factor: number) =>
					self.derive([n], ([v]) => {
						computes.push(name);
						return v * factor;
					});
				return {
					a: counted("a", 2),
					b: counted("b", 3),
					set: async (value) => {
						n.set(value);
						return null;
					},
				};
			}),
		);
		const first = await host.get(Twice, {}, context);
		const second = await host.get(Twice, {}, context);
		expect(first.a.value).toBe(4);
		computes.length = 0;
		first.release();
		// Computed (at activation, or read): taken as they are.
		expect([first.a.value, first.b.value, computes]).toEqual([4, 6, []]);
		// Changed and read by nobody: dirty, each computes once when the release takes it.
		await second.set(3, context);
		second.release();
		expect([second.a.value, second.b.value, computes]).toEqual([6, 9, ["a", "b"]]);
	});

	it("that never had a value throw their end after release", async () => {
		const { host } = await loaded((h) => h.serve(Viewer, ({ id }) => ({ n: constant(id) })));
		// Its object activates after this turn: the reference was never live.
		const viewer = host.hold(Viewer, { id: 1 }, context);
		viewer.release();
		expect(() => viewer.n.value).toThrow("app.viewer: released");
	});

	it("end their watches when released, while other references keep the object", async () => {
		const { host } = await loaded((h) => h.serve(Counter, (_, self) => serveCounter(self)));
		const first = await host.get(Counter, {}, context);
		const second = await host.get(Counter, {}, context);
		const one = await first.doc.watch(context);
		const two = await second.doc.watch(context);
		first.release();
		expect(await one.closed).toEqual({ kind: "ended" });
		const frames = framesOf(two);
		await second.bump(context);
		await delivered();
		expect(frames.map(([value]) => value)).toEqual([{ n: 1 }]);
	});

	it("declared with self.get keep their object alive and are released when the declaring object ends", async () => {
		const Inner = local("app.inner", { version: 1, params: { id: int() }, members: { n: int() } });
		const inner = vi.fn(() => ({ n: constant(1) }));
		const { host } = await loaded((h) => {
			h.serve(Inner, inner);
			h.serve(Viewer, ({ id }, self) => ({ n: self.get(Inner, { id }).n }));
		});
		const viewer = await host.get(Viewer, { id: 1 }, context);
		const direct = await host.get(Inner, { id: 1 }, context);
		direct.release();
		expect(viewer.n.value).toBe(1);
		expect(inner).toHaveBeenCalledTimes(1);
		viewer.release();
		// The viewer's teardown releases its reference in the background.
		await flushed();
		await host.get(Inner, { id: 1 }, context);
		expect(inner).toHaveBeenCalledTimes(2);
	});
});

describe("cycles (Q5)", () => {
	const A = local("a", { version: 1, params: { n: int() }, members: { v: str() } });
	const B = local("b", { version: 1, params: { n: int() }, members: { v: str() } });
	const C = local("c", { version: 1, params: { n: int() }, members: { v: str() } });

	it("fail a two-object cycle with invalid/cycle and keep nothing", async () => {
		const factories = { a: vi.fn(), b: vi.fn() };
		const { host } = await loaded((h) => {
			h.serve(A, ({ n }, self) => {
				factories.a();
				return { v: self.get(B, { n }).v };
			});
			h.serve(B, ({ n }, self) => {
				factories.b();
				return { v: self.get(A, { n }).v };
			});
		});
		expect(await rejection(host.get(A, { n: 1 }, context))).toEqual({
			code: "invalid",
			reason: "cycle",
			message: "dependency cycle: a(1) → b(1) → a(1)",
		});
		await expect(host.get(A, { n: 1 }, context)).rejects.toThrow("dependency cycle");
		expect([factories.a.mock.calls.length, factories.b.mock.calls.length]).toEqual([2, 2]);
	});

	it("fail a three-object cycle", async () => {
		const { host } = await loaded((h) => {
			h.serve(A, ({ n }, self) => ({ v: self.get(B, { n }).v }));
			h.serve(B, ({ n }, self) => ({ v: self.get(C, { n }).v }));
			h.serve(C, ({ n }, self) => ({ v: self.get(A, { n }).v }));
		});
		expect(await rejection(host.get(A, { n: 1 }, context))).toMatchObject({
			message: "dependency cycle: a(1) → b(1) → c(1) → a(1)",
		});
	});

	it("fail an object that gets itself", async () => {
		const { host } = await loaded((h) => h.serve(A, ({ n }, self) => ({ v: self.get(A, { n }).v })));
		expect(await rejection(host.get(A, { n: 1 }, context))).toMatchObject({
			message: "dependency cycle: a(1) → a(1)",
		});
	});
});

describe("release", () => {
	it("rejects the calls made through the reference with released and aborts their handlers' contexts", async () => {
		const Slow = local("app.slow", { version: 1, params: {}, members: { wait: method() } });
		const aborted: unknown[] = [];
		const { host } = await loaded((h) =>
			h.serve(Slow, () => ({
				wait: (ctx) =>
					new Promise((resolve) =>
						ctx.abortSignal?.addEventListener("abort", () => {
							aborted.push(ctx.abortSignal?.reason);
							resolve(null);
						}),
					),
			})),
		);
		const first = await host.get(Slow, {}, context);
		const second = await host.get(Slow, {}, context);
		const pending = first.wait(context);
		const other = second.wait(context);
		first.release();
		expect(await rejection(pending)).toEqual({ code: "released", message: "app.slow: released" });
		expect(aborted).toHaveLength(1);
		second.release();
		await other.catch(() => {});
		expect(aborted).toHaveLength(2);
	});

	it("after the object ended, reads keep its last values and watches and calls carry the end's reason; the holder's own release has none", async () => {
		const Ended = local("app.ended", { version: 1, params: {}, members: { n: int(), m: method() } });
		const { host } = await loaded((h) => h.serve(Ended, () => ({ n: constant(1), m: async () => null })));
		const ended = await host.get(Ended, {}, context);
		const released = await host.get(Ended, {}, context);
		released.release();
		await host.close(context);
		const reasonOf = (error: unknown) => {
			const { code, reason } = error as ChordError;
			return `${code}/${reason}`;
		};
		const endOf = (state: RefState) => (state.kind === "ended" ? reasonOf(state.error) : state.kind);
		expect([
			ended.n.value,
			endOf(ended.state.value),
			reasonOf(await ended.n.watch(context).catch((error: unknown) => error)),
			reasonOf(await ended.m(context).catch((error: unknown) => error)),
		]).toEqual([1, "released/ended", "released/ended", "released/ended"]);
		expect([released.n.value, endOf(released.state.value)]).toEqual([1, "released/undefined"]);
	});
});

describe("a binding released while it binds (fix round 5)", () => {
	it("ends cleanly when its object's hold releases it at once, keeping nothing (Sol)", async () => {
		const Type = local("app.reentrant", { version: 1, params: {}, members: { x: int() } });
		const facet = defineFacet((h) => h.serve(Type, () => ({ x: constant(1) })));
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/reentrant", facet }], context);
		let ref = await host.get(Type, {}, context);
		const released = new WeakRef(ref);
		// The type is removed: the reference waits, with its last values.
		await host.reload([], context);
		const bind = Binding.prototype.bind;
		const failures: unknown[] = [];
		const binding = vi.spyOn(Binding.prototype, "bind").mockImplementation(function (this: Binding, target) {
			try {
				bind.call(this, target);
			} catch (error) {
				failures.push(error);
				throw error;
			}
		});
		// `ChordObject.hold` lets a presence derive release a holder synchronously: the binding ends inside its bind.
		const hold = ChordObject.prototype.hold;
		const holding = vi.spyOn(ChordObject.prototype, "hold").mockImplementation(function (this: ChordObject, holder) {
			hold.call(this, holder);
			ref.release();
		});
		try {
			await host.reload([{ name: "@app/reentrant", facet }], context);
			expect(holding).toHaveBeenCalledOnce();
		} finally {
			holding.mockRestore();
			binding.mockRestore();
		}
		expect(failures).toEqual([]);
		expect(ref.state.value.kind).toBe("ended");
		ref = undefined as never;
		await expectCollected(released);
		await host.close(context);
	});
});

describe("GC", () => {
	// AbortSignal.any keeps cleanup entries per call while its sources live before Node 24.16.0 (nodejs/node#62367): a
	// call's signal is linked to its reference and its attempt only until it settles.
	it.each([
		["without a caller's signal", () => context],
		["with a long-lived caller's signal", () => withAbortSignal(new AbortController().signal, context)],
	])("10,000 calls on one reference retain flat memory, %s", async (_case, caller) => {
		const { host } = await loaded((h) => h.serve(Counter, (_, self) => serveCounter(self)));
		const counter = await host.get(Counter, {}, context);
		const calls = caller();
		const run = async () => {
			for (let i = 0; i < 10_000; i++) await counter.bump(calls);
		};
		await run();
		const before = await settledHeap();
		await run();
		// The leak retained about 350 B per call; a document commit itself retains nothing.
		expect((await settledHeap()) - before).toBeLessThan(500_000);
	});

	it("a released reference keeps neither its contract nor its object, only its last values", async () => {
		const objects: WeakRef<object>[] = [];
		const { host } = await loaded((h) =>
			h.serve(Viewer, ({ id }, self) => {
				objects.push(new WeakRef(self));
				return { n: constant(id) };
			}),
		);
		const { reference, contract } = await (async () => {
			// The caller's own declaration, equal to the served one.
			const Same = local("app.viewer", { version: 1, params: { id: int() }, members: { n: int() } });
			const reference = await host.get(Same, { id: 1 }, context);
			await reference.n.watch(context);
			reference.release();
			return { reference, contract: new WeakRef(Same) };
		})();
		await expectCollected(contract, ...objects);
		expect(reference.n.value).toBe(1);
	});

	it("a released reference whose state was read keeps no host", async () => {
		const { reference, host } = await (async () => {
			const { host } = await loaded((h) => h.serve(Viewer, ({ id }) => ({ n: constant(id) })));
			const reference = await host.get(Viewer, { id: 1 }, context);
			expect(reference.state.value).toEqual({ kind: "live" });
			await (await reference.state.watch(context)).stop();
			reference.release();
			return { reference, host: new WeakRef(host) };
		})();
		await expectCollected(host);
		expect(reference.state.value).toMatchObject({ kind: "ended", error: { code: "released" } });
		// Never read, kept as a plain value: no source, instance or batch (which keeps the host).
		expect(reference.n.value).toBe(1);
	});

	it("a released reference whose state was read after a failure keeps neither the failure's error nor the host", async () => {
		const { reference, refs } = await (async () => {
			const { host } = await loaded((h) =>
				h.serve(Viewer, (_, self) => {
					self.open(
						async () => {
							throw broken(new Error("no configuration"));
						},
						() => {},
					);
					return { n: constant(1) };
				}),
			);
			const reference = host.hold(Viewer, { id: 1 }, context);
			await flushed();
			const state = reference.state.value;
			if (state.kind !== "failed") throw new Error("expected a failure");
			const refs = [new WeakRef(state.cause.error), new WeakRef(host)];
			reference.release();
			return { reference, refs };
		})();
		await expectCollected(...refs);
		expect(reference.state.value).toMatchObject({ kind: "ended", error: { code: "released" } });
	});

	it("a hold released while it waits unbound keeps nothing: the reference and its contract leave the index and its clock", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([], context);
		const refs = (() => {
			const Same = local("app.viewer", { version: 1, params: { id: int() }, members: { n: int() } });
			const reference = host.hold(Same, { id: 1 }, context);
			reference.release();
			return [new WeakRef(reference), new WeakRef(Same)];
		})();
		await expectCollected(...refs);
		await host.close(context);
	});

	it("a released hold keeps neither its object, nor its state's watches, nor a remote object without a link", async () => {
		const objects: WeakRef<object>[] = [];
		const { host } = await loaded((h) =>
			h.serve(Viewer, ({ id }, self) => {
				objects.push(new WeakRef(self));
				self.open(
					() => new Promise(() => {}),
					() => {},
				);
				return { n: constant(id) };
			}),
		);
		const client = createHost({ onError: () => {} });
		await client.load([], context);
		const { refs, held } = await (async () => {
			const remoteObjects = instancesOf(RemoteObject, "hold");
			const local = host.hold(Viewer, { id: 1 }, context);
			const remote = client.hold(Notes, { session: "S1" }, context);
			const watches = [await local.state.watch(context), await remote.state.watch(context)];
			// A member watch waiting for the first value, and a parked call: both rejected by the release.
			const waits = [local.n.watch(context).catch(() => {}), remote.wait(context).catch(() => {})];
			local.release();
			remote.release();
			await Promise.all(waits);
			const refs = [...watches.map((watch) => new WeakRef(watch)), ...remoteObjects];
			return { refs, held: [local, remote] };
		})();
		await expectCollected(...objects, ...refs);
		expect(held).toHaveLength(2);
	});
});

describe("what a refused reference keeps (hot swap)", () => {
	const Placed = remote("gc.placed", { version: 1, params: {}, hostAddress: () => Server(), state: { n: int() } });

	/**
	 * The provider's plugin at generation `generation`: its copy of the type places by its own code, which throws at
	 * generation 0 (an Error with a cause, of the plugin's code); a weak reference to that code.
	 */
	function provider(generation: number) {
		const code = { generation };
		const Type = remote("gc.placed", {
			version: 1,
			params: {},
			hostAddress: () => {
				if (code.generation === 0) throw new Error("no address", { cause: new Error("below") });
				return Server();
			},
			state: { n: int() },
		});
		const facet = defineFacet((h) => h.serve(Type, () => ({ n: constant(1) })));
		return { plugins: [{ name: "@gc/placed", facet }], code: new WeakRef(code) };
	}

	it("on its own host: refused broken by the provider's placement, it keeps none of that code once replaced", async () => {
		const server = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const code = await (async () => {
			const { plugins, code } = provider(0);
			await server.load(plugins, context);
			return code;
		})();
		try {
			const ref = server.hold(Placed, {}, context);
			await waitFor(() => expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } }));
			await server.reload(provider(1).plugins, context);
			await expectCollected(code);
			expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
			ref.release();
		} finally {
			await server.close(context);
		}
	});
});

describe("keyed state members (slice 6a §12)", () => {
	const NoteSchema = obj({ title: str() });
	const Memo = defineDocument("memo", {
		schema: NoteSchema,
		version: 1,
		initial: () => ({ title: "" }),
		keyed: true,
	});
	const NoteStore = local("app.note-store", {
		version: 1,
		params: {},
		members: { notes: keyed(NoteSchema), write: method(obj({ id: str(), title: str() })), remove: method(str()) },
	});
	const Relay = local("app.relay", { version: 1, params: {}, members: { notes: keyed(NoteSchema) } });
	/** A view of note `id`; views of one note with another `copy` are other objects. */
	const NoteView = local("app.note-view", {
		version: 1,
		params: { id: str(), copy: int() },
		members: { note: NoteSchema },
	});

	/** Serves the store, a relay re-exposing its keyed member, and views pinning one key each; `memos()` is the store's. */
	async function notes(options: { readonly viewOf?: "store" | "relay" } = {}) {
		let memos: KeyedHandle<{ title: string }> | undefined;
		const pinned: Watchable<{ title: string }>[] = [];
		const refs: object[] = [];
		const { host, errors } = await loaded((h) => {
			h.serve(NoteStore, (_, self) => {
				memos = self.document(Memo);
				return {
					notes: memos,
					write: async ({ id, title }, ctx) => {
						await memos!.change(
							id,
							(draft) => {
								draft.title = title;
							},
							ctx,
						);
						return null;
					},
					remove: async (id, ctx) => {
						await memos!.retire(id, ctx);
						return null;
					},
				};
			});
			h.serve(Relay, (_, self) => ({ notes: self.get(NoteStore, {}).notes }));
			h.serve(NoteView, ({ id }, self) => {
				const source = options.viewOf === "relay" ? self.get(Relay, {}) : self.get(NoteStore, {});
				refs.push(source);
				const note = source.notes.at(id);
				pinned.push(note);
				return { note };
			});
		});
		const store = await host.get(NoteStore, {}, context);
		return { host, errors, store, memos: () => memos!, pinned, refs };
	}

	it("a consumer's at(key) is the provider's per-key source, loaded before it goes live; retirement carries the flag", async () => {
		const { host, store } = await notes();
		await store.write({ id: "a", title: "x" }, context);
		const view = await host.get(NoteView, { id: "a", copy: 1 }, context);
		expect(view.note.value).toEqual({ title: "x" });
		const changes = changesOf(await view.note.watch(context));
		await store.write({ id: "a", title: "y" }, context);
		await delivered();
		await store.remove("a", context);
		await delivered();
		expect(changes).toEqual([
			{ kind: "value", value: { title: "y" }, ops: [["s", ["title"], "y"]], retired: false },
			{ kind: "value", value: { title: "" }, ops: [["r", { title: "" }]], retired: true },
		]);
		view.release();
		await host.close(context);
	});

	it("two consumers of one key each hold their own pin (references own their keys); each released once, with its reference", async () => {
		const { host, store, memos, pinned } = await notes();
		await store.write({ id: "a", title: "x" }, context);
		const first = await host.get(NoteView, { id: "a", copy: 1 }, context);
		const second = await host.get(NoteView, { id: "a", copy: 2 }, context);
		const slot = (memos() as unknown as { slot: { source(key: string): { pins: number } | undefined } }).slot;
		const [one, two] = pinned.map((at) => (at as unknown as { source: object }).source);
		// Each reference's own source of the key, on the store's instance (decision "References are the only indirection").
		expect(one).not.toBe(two);
		const shared = slot.source("a")!;
		expect(shared.pins).toBe(2);
		first.release();
		await flushed();
		expect([slot.source("a"), shared.pins]).toEqual([shared, 1]);
		second.release();
		await flushed();
		expect(slot.source("a")).toBeUndefined();
		await host.close(context);
	});

	it("a re-exposed keyed member resolves to the ultimate provider's source (no second tracker)", async () => {
		const { host, store, memos } = await notes({ viewOf: "relay" });
		await store.write({ id: "a", title: "x" }, context);
		const view = await host.get(NoteView, { id: "a", copy: 1 }, context);
		expect(view.note.value).toEqual({ title: "x" });
		const slot = (memos() as unknown as { slot: { source(key: string): { pins: number } | undefined } }).slot;
		// One pin on the ultimate slot, through the relay's key and the store's.
		expect(slot.source("a")!.pins).toBe(1);
		await store.write({ id: "a", title: "y" }, context);
		expect(view.note.value).toEqual({ title: "y" });
		await host.close(context);
	});

	it("ref.member.get and watch work anywhere; at(key) only in a factory", async () => {
		const { host, store } = await notes();
		expect(await store.notes.get("a", context)).toBeUndefined();
		expect(await store.notes.watch("a", context)).toBeUndefined();
		await store.write({ id: "a", title: "x" }, context);
		expect(await store.notes.get("a", context)).toEqual({ title: "x" });
		const watch = (await store.notes.watch("a", context))!;
		expect(watch.value).toEqual({ title: "x" });
		expect(() => store.notes.at("a")).toThrow("valid only in the factory");
		store.release();
		expect(await watch.closed).toEqual({ kind: "ended" });
		await host.close(context);
	});

	it("a watch(key) settling after its reference was released is ended at once with its pin; it rejects released", async () => {
		const { host, store, memos } = await notes();
		await store.write({ id: "a", title: "x" }, context);
		const slot = (memos() as unknown as { slot: { source(key: string): object | undefined } }).slot;
		const watching = store.notes.watch("a", context);
		// The slot's watch is underway: the release lands before the reference follows it.
		await Promise.resolve();
		await Promise.resolve();
		store.release();
		expect(await rejection(watching)).toMatchObject({ code: "released" });
		await flushed();
		expect(slot.source("a")).toBeUndefined();
		await host.close(context);
	});

	it("a retained released factory reference keeps no provider: its at(key) keeps the last value, not the source", async () => {
		const chordObjects = instancesOf(ChordObject, "attempt");
		const { host, store, refs, pinned } = await notes();
		await store.write({ id: "a", title: "x" }, context);
		const view = await host.get(NoteView, { id: "a", copy: 1 }, context);
		view.release();
		store.release();
		await host.close(context);
		// The factory's reference and its at(key) are still held here (and by the host's factory).
		expect(refs).toHaveLength(1);
		await expectCollected(...chordObjects);
		const at = must(pinned[0]);
		// A read of what it kept makes no error (Astra, round 1: the released error was made for every read).
		let made = 0;
		Object.defineProperty(ChordError.prototype, "name", {
			configurable: true,
			set() {
				made++;
			},
		});
		try {
			expect(at.value).toEqual({ title: "x" });
			expect(at.value).toEqual({ title: "x" });
		} finally {
			Reflect.deleteProperty(ChordError.prototype, "name");
		}
		expect(made).toBe(0);
		expect(await rejection(at.watch(context))).toMatchObject({ code: "released" });
	});

	/** Serves `NoteStore` over `definition` (persisted) on `store`, and views pinning one key each. */
	async function persistedNotes(store: Store, definition: ReturnType<typeof persistedMemo>) {
		return loaded(
			(h) => {
				h.serve(NoteStore, (_, self) => {
					const memos = self.document(definition);
					return {
						notes: memos,
						write: async ({ id, title }, ctx) => {
							await memos.change(
								id,
								(draft) => {
									draft.title = title;
								},
								ctx,
							);
							return null;
						},
						remove: async () => null,
					};
				});
				h.serve(NoteView, ({ id }, self) => ({ note: self.get(NoteStore, {}).notes.at(id) }));
			},
			{ store },
		);
	}

	/** A persisted keyed `memo` at `version`, whose `migrate` (from older versions) throws. */
	function persistedMemo(version: number) {
		return defineDocument("memo", {
			schema: NoteSchema,
			version,
			initial: () => ({ title: "" }),
			migrate: () => {
				throw new Error("cannot migrate");
			},
			keyed: true,
			persist: true,
			checkpointWhen: () => false,
		});
	}

	/** A store holding memo `a` = "x" at version 1, written by a host of its own. */
	async function seeded(): Promise<ChordStore> {
		const store = await memoryStore();
		const { host } = await persistedNotes(store, persistedMemo(1));
		await (await host.get(NoteStore, {}, context)).write({ id: "a", title: "x" }, context);
		await host.close(context);
		return store;
	}

	it("a persisted key a consumer pins is loaded from the store before the consumer goes live", async () => {
		const store = await seeded();
		const { host } = await persistedNotes(store, persistedMemo(1));
		const view = await host.get(NoteView, { id: "a", copy: 1 }, context);
		expect(view.note.value).toEqual({ title: "x" });
		await host.close(context);
		await store.close(context);
	});

	it("a pin load that fails its provider parks the consumer failed { waiting } on it (a dependency failure)", async () => {
		const store = await seeded();
		const { host, errors } = await persistedNotes(store, persistedMemo(2));
		const provider = await host.get(NoteStore, {}, context);
		const view = host.hold(NoteView, { id: "a", copy: 1 }, context);
		await waitFor(() => expect(view.state.value.kind).toBe("failed"));
		expect(view.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { message: expect.stringContaining("cannot migrate") } },
		});
		expect(provider.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
		expect(errors.map(({ kind }) => kind)).toContain("object_failed");
		view.release();
		await host.close(context);
		await store.close(context);
	});

	it("a failed provider's ref.member.get rejects with the failure's cause", async () => {
		const store = await seeded();
		const { host } = await persistedNotes(store, persistedMemo(2));
		const provider = await host.get(NoteStore, {}, context);
		expect(await rejection(provider.notes.get("a", context))).toMatchObject({
			message: expect.stringContaining("cannot migrate"),
		});
		expect(await rejection(provider.notes.get("b", context))).toMatchObject({
			message: expect.stringContaining("cannot migrate"),
		});
		await host.close(context);
		await store.close(context);
	});

	it("a provider returning something else for a keyed member fails broken", async () => {
		const { host } = await loaded((h) => {
			// Plugin code returning a wrong value for the keyed member.
			h.serve(
				NoteStore,
				() => ({ notes: constant({}), write: async () => null, remove: async () => null }) as never,
			);
		});
		expect(await rejection(host.get(NoteStore, {}, context))).toMatchObject({
			message: expect.stringContaining("notes: a keyed member is a keyed document handle"),
		});
		await host.close(context);
	});
});

// Astra, ERNDL-1797 review round 1: the direct keyed opens are outside the wait (design §11): an older reader's pinned
// key is a mapping derive that can fail with no last value while live.
describe("a pinned key failed with no last value (ERNDL-1797)", () => {
	it("rejects `at(key).watch` with the failure, while the same key re-exposed as a member waits for its value", async () => {
		const V1 = local("test.key", { version: 1, params: {}, members: { rows: keyed(int()), set: method(int()) } });
		const V2 = evolve(V1, (e) => e.keyed("rows", obj({ n: int() })));
		const Rows = defineDocument("rows", {
			version: 1,
			schema: obj({ n: int() }),
			initial: () => ({ n: 0 }),
			keyed: true,
		});
		const View = local("test.view", { version: 1, params: {}, members: { n: int() } });
		let pin!: Watchable<number>;
		const { host } = await loaded((h) => {
			h.serve(
				V2,
				(_params, self) => {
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
				{
					accepts: {
						1: {
							keyed: {
								rows: (current) => {
									if (!current.n) throw new Error("unmapped");
									return current.n;
								},
							},
						},
					},
				},
			);
			h.serve(View, (_params, self) => {
				pin = self.get(V1, {}).rows.at("a");
				return { n: pin };
			});
		});
		const reader = await host.get(View, {}, context);
		expect(() => pin.value).toThrow("unmapped");
		await expect(pin.watch(context)).rejects.toThrow("unmapped");
		const reexposed = reader.n.watch(context);
		await delivered();
		await (await host.get(V2, {}, context)).set(9, context);
		expect((await reexposed).value).toBe(9);
		expect(pin.value).toBe(9);
		await host.close(context);
	});
});
