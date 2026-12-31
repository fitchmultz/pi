// Core remote-object behavior: holds, retired/granted sets, snapshots, GC, reconnects, spans, ticks and followed replicas.

import { InMemoryTelemetryContext } from "@earendil-works/pi-telemetry";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withCancel, withTelemetry } from "../../src/context/index.ts";
import {
	arr,
	evolve,
	type IntegerSchema,
	int,
	local,
	method,
	obj,
	remote,
	str,
	whileFollowed,
} from "../../src/contracts/index.ts";
import { currentVersion } from "../../src/contracts/internal.ts";
import { ChordError, PluginError } from "../../src/data/index.ts";
import { defineDocument } from "../../src/documents/index.ts";
import {
	allow,
	createHost,
	defineFacet,
	type FacetHost,
	type Host,
	type HostError,
	type Reference,
} from "../../src/host/index.ts";
import { resolveWatchable } from "../../src/host/reference.ts";
import { type Link, memoryLinkPair } from "../../src/link/index.ts";
import { DeflatedPart, jsonPart, type Message, wireError } from "../../src/link/internal.ts";
import { nodeCompression } from "../../src/node/compression.ts";
import { RemoteObject } from "../../src/remote/remote-object.ts";
import { constant } from "../../src/state/index.ts";
import {
	bindHold,
	bindNext,
	changesOf,
	delivered,
	EDITOR,
	expectCollected,
	failures,
	fakeTimers,
	forEachCodec,
	framesOf,
	grantOf,
	instancesOf,
	linked,
	metered,
	must,
	NOTES_GRANTED,
	Notes,
	partValue,
	RawPeer,
	rawParent,
	rawProvider,
	rejection,
	relayed,
	Server,
	Session,
	serveNotes,
	statesOf,
	type TestPrincipal,
	testCodec,
	tickLabel,
	transported,
	waitLive,
	wireNames,
} from "../support.ts";
import { sendState } from "./remote-fixtures.ts";

const Counter = defineDocument("counter", { schema: obj({ n: int() }), version: 1, initial: () => ({ n: 0 }) });

function watchGrantedMap(matches: (set: ReadonlySet<unknown>) => boolean) {
	const tables: WeakRef<object>[] = [];
	const slots: WeakRef<object>[] = [];
	const original = Map.prototype.set;
	Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
		if (typeof key === "number" && value instanceof WeakRef) {
			const held = value.deref();
			if (held instanceof Set && matches(held)) {
				tables.push(new WeakRef(this));
				slots.push(new WeakRef(value));
			}
		}
		return original.call(this, key, value);
	};
	return {
		tables,
		slots,
		stop: () => {
			Map.prototype.set = original;
		},
	};
}

const Shifting = remote("app.shifting", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: { x: int(), y: int(), z: int() },
	methods: { m: method() },
	ticks: { a: { gives: ["x", "m"] }, b: { gives: ["z"] } },
});

async function shifting() {
	const View = local("app.view", { version: 1, params: {}, members: { sum: int(), label: str() } });
	const errors: HostError[] = [];
	const client = createHost<TestPrincipal>({ onError: (error) => errors.push(error) });
	const peer = await rawParent(client);
	let held: Reference<typeof Shifting> | undefined;
	const facet = defineFacet<TestPrincipal>((h) =>
		h.serve(View, (_, self) => {
			const ref = self.get(Shifting, {});
			held = ref;
			const x = must(ref.x, "Shifting.x");
			const { y } = ref;
			return {
				sum: self.derive([x, y], ([xv, yv]) => xv + yv),
				label: self.derive([y], ([yv]) => `${[...ref.granted].join(",")}:${yv}`),
			};
		}),
	);
	const loading = client.load([{ name: "@test/view", facet }], context);
	const A = wireNames(Shifting, ["a"]);
	const { hold } = await peer.next("hold");
	const members = [
		{ member: must(A.state.x, "A.x"), value: "1" },
		{ member: must(A.state.y, "A.y"), value: "2" },
	];
	peer.send({ kind: "bound", holds: [{ hold, granted: A.granted, members, failed: [] }] });
	await loading;
	const view = await client.get(View, {}, context);
	return { client, peer, view, ref: must(held, "held"), errors };
}

forEachCodec(() => {
	const countMember = must(EDITOR.state.count, "Notes.count");
	const notesMember = must(EDITOR.state.notes, "Notes.notes");

	describe("a hold over the parent link", () => {
		it("reject a broken failure at once", async () => {
			const Broken = remote("app.broken", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: { n: int() },
			});
			const { client } = await linked((h) =>
				h.serve(Broken, () => {
					throw new Error("factory threw");
				}),
			);
			expect(await rejection(client.get(Broken, {}, context, { readyTimeout: 5_000 }))).toEqual({
				code: "unavailable",
				message: "app.broken: factory threw",
			});
		});

		it("gone: the reference ends keeping its last values (read or not), its pending calls reject with the error", async () => {
			const { client, peer } = await rawProvider();
			const got = client.get(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer, [{ text: "a" }]);
			const notes = await got;
			const watch = await notes.notes.watch(context);
			const call = notes.wait(context);
			await peer.next("call");
			peer.send({
				kind: "gone",
				hold,
				error: { kind: "chord", error: { code: "released", reason: "ended", message: "app.notes(S1): ended" } },
			});
			expect(await rejection(call)).toEqual({ code: "released", reason: "ended", message: "app.notes(S1): ended" });
			expect(await watch.closed).toEqual({ kind: "ended" });
			expect([notes.notes.value, notes.count.value]).toEqual([[{ text: "a" }], 1]);
			expect(notes.state.value).toMatchObject({ kind: "ended", error: { message: "app.notes(S1): ended" } });
		});

		it("two references from one host with one key share one hold; another key is another hold", async () => {
			const { client, peer } = await rawProvider();
			const first = client.get(Notes, { session: "S1" }, context);
			const second = client.get(Notes, { session: "S1" }, context);
			const other = client.get(Notes, { session: "S2" }, context);
			expect(await bindNext(peer)).toBe(0);
			expect(await bindNext(peer)).toBe(1);
			await Promise.all([first, second, other]);
			expect(peer.kinds().filter((kind) => kind === "hold")).toEqual([]);
		});

		it("a member failure fails only that replica: reads throw it, its watch gets a failure call and stays open; the others update", async () => {
			const { client, peer } = await rawProvider();
			const got = client.get(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer);
			const notes = await got;
			const count = changesOf(await notes.count.watch(context));
			const list = framesOf(await notes.notes.watch(context));
			sendState(peer, hold, {
				members: [{ member: notesMember, ops: jsonPart([["p", [], 0, 0, [{ text: "a" }]]]) }],
				failed: [{ member: countMember, error: wireError(new PluginError("derive", "count threw")) }],
			});
			await delivered();
			expect(count).toEqual([{ kind: "failed", error: expect.objectContaining({ code: "derive" }) }]);
			expect(list).toEqual([[[{ text: "a" }], [["p", [], 0, 0, [{ text: "a" }]]]]]);
			expect(() => notes.count.value).toThrow("count threw");
			sendState(peer, hold, { members: [{ member: countMember, ops: jsonPart([["r", 1]]) }] });
			await delivered();
			expect(notes.count.value).toBe(1);
			expect(count.at(-1)).toEqual({ kind: "value", value: 1, ops: [["r", 1]], retired: false });
		});
	});

	describe("retired members", () => {
		it("reach the replicas' watches with the flag: with the member's ops, or alone", async () => {
			const { client, peer } = await rawProvider();
			const got = client.get(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer, [{ text: "a" }]);
			const notes = await got;
			const list = changesOf(await notes.notes.watch(context));
			const count = changesOf(await notes.count.watch(context));
			sendState(peer, hold, {
				members: [{ member: notesMember, ops: jsonPart([["r", []]]) }],
				retired: [notesMember, countMember],
			});
			await delivered();
			expect(list).toEqual([{ kind: "value", value: [], ops: [["r", []]], retired: true }]);
			expect(count).toEqual([{ kind: "value", value: 1, ops: [], retired: true }]);
		});

		it("of a failed member wait for its next value: never read from the failed replica; the link stays open", async () => {
			const { client, peer, errors } = await rawProvider();
			const got = client.get(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer, [{ text: "a" }]);
			const notes = await got;
			const count = changesOf(await notes.count.watch(context));
			sendState(peer, hold, {
				failed: [{ member: countMember, error: wireError(new PluginError("derive", "count threw")) }],
			});
			sendState(peer, hold, { retired: [countMember] });
			await delivered();
			sendState(peer, hold, { members: [{ member: countMember, ops: jsonPart([["r", 5]]) }] });
			await transported();
			expect([peer.closed, notes.state.value, errors]).toEqual([false, { kind: "live" }, []]);
			expect(count).toEqual([
				{ kind: "failed", error: expect.objectContaining({ message: "count threw" }) },
				{ kind: "value", value: 5, ops: [["r", 5]], retired: true },
			]);
		});

		it.each([
			["names a member outside the grant", [7]],
			["names a member twice", [countMember, countMember]],
		])("that %s closes the link", async (_, retired) => {
			const { client, peer, errors } = await rawProvider();
			const got = client.get(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer);
			await got;
			sendState(peer, hold, { retired });
			await transported();
			expect(peer.closed).toBe(true);
			expect(errors.map(({ kind }) => kind)).toEqual(["protocol_error"]);
		});
	});

	describe("a wide state frame (review of aeceda143)", () => {
		it("costs about as much per member at 16,384 members as at 256: no scan per member", async () => {
			const costs: number[] = [];
			for (const count of [256, 16_384]) {
				const names = Array.from({ length: count }, (_, index) => `v${index.toString().padStart(5, "0")}`);
				const Wide = remote(`app.wide${count}`, {
					version: 1,
					params: {},
					hostAddress: () => Server(),
					state: Object.fromEntries(names.map((name) => [name, int()])) as Record<string, IntegerSchema>,
				});
				const { client, peer } = await rawProvider();
				try {
					const ref = client.hold(Wide, {}, context) as unknown as Record<string, { readonly value: unknown }>;
					const { hold } = await peer.next("hold");
					const values = names.map((_, member) => ({ member, value: jsonPart(1) }));
					peer.send({ kind: "bound", holds: [{ hold, granted: [], members: values, failed: [] }] });
					await transported();
					const frames = [2, 3].map((n) => ({
						kind: "state" as const,
						holds: [
							{
								hold,
								members: names.map((_, member) => ({ member, ops: jsonPart([["r", n]]) })),
								retired: [],
								fresh: [],
								failed: [],
							},
						],
					}));
					const samples: number[] = [];
					for (let run = 0; run < 14; run++) {
						const started = performance.now();
						peer.send(must(frames[run % 2], "frame"));
						await transported();
						if (run >= 5) {
							samples.push(((performance.now() - started) * 1000) / count);
						}
						expect(must(ref[must(names[0], "first")], "first member").value).toBe((run % 2) + 2);
					}
					costs.push(must(samples.sort((a, b) => a - b)[4], "median sample"));
				} finally {
					await client.close(context);
				}
			}
			expect(must(costs[1], "wide cost") / must(costs[0], "narrow cost")).toBeLessThan(3.25);
		});
	});

	describe("granted sets", () => {
		it("are shared by the remote objects of a version granted the same, and found again while one has it", async () => {
			const { client, peer } = await rawProvider();
			const a = client.hold(Notes, { session: "S1" }, context);
			await bindNext(peer);
			const b = client.hold(Notes, { session: "S2" }, context);
			await bindNext(peer);
			await transported();
			expect(grantOf(a)).toEqual(NOTES_GRANTED);
			expect(b.granted).toBe(a.granted);
			const c = client.hold(Notes, { session: "S3" }, context);
			const { hold } = await peer.next("hold");
			const plain = wireNames(Notes);
			const members = [
				{ member: must(plain.state.notes, "plain.notes"), value: jsonPart([]) },
				{ member: must(plain.state.count, "plain.count"), value: jsonPart(0) },
			];
			peer.send({ kind: "bound", holds: [{ hold, granted: plain.granted, members, failed: [] }] });
			await transported();
			expect(grantOf(c)).toEqual([]);
			expect(c.granted).not.toBe(a.granted);
			a.release();
			const d = client.hold(Notes, { session: "S4" }, context);
			await bindNext(peer);
			await transported();
			expect(d.granted).toBe(b.granted);
		});

		it("are kept by no version: a set goes once no binding has it", async () => {
			const Granted = remote("app.granted-set", {
				version: 1,
				params: { id: str() },
				hostAddress: () => Server(),
				state: { n: int() },
				methods: { go: method() },
				ticks: { goer: { gives: ["go"] } },
			});
			const { client, peer } = await rawProvider();
			const set = await (async () => {
				const ref = client.hold(Granted, { id: "a" }, context);
				const { hold } = await peer.next("hold");
				const names = wireNames(Granted, ["goer"]);
				const members = [{ member: must(names.state.n, "Granted.n"), value: jsonPart(1) }];
				peer.send({ kind: "bound", holds: [{ hold, granted: names.granted, members, failed: [] }] });
				await transported();
				expect(grantOf(ref)).toEqual(["go", "goer"]);
				const refSet = new WeakRef(ref.granted);
				ref.release();
				await transported();
				return refSet;
			})();
			await expectCollected(set);
		});

		it("keep no table of a version gone meanwhile when an app keeps a set (review of d806bd7a4)", async () => {
			const watched = watchGrantedMap((held) => held.has("home"));
			let kept: { readonly version: WeakRef<object>; readonly granted: ReadonlySet<string> };
			try {
				kept = await (async () => {
					const Homed = remote("app.released-version", {
						version: 1,
						params: {},
						hostAddress: () => Server(),
						state: { n: int() },
						ticks: { home: { label: tickLabel("home") } },
					});
					const version = new WeakRef(currentVersion(Homed));
					const { client, peer } = await rawProvider();
					const ref = client.hold(Homed, {}, context);
					const { hold } = await peer.next("hold");
					peer.send({
						kind: "bound",
						holds: [{ hold, granted: [0], members: [{ member: 0, value: "1" }], failed: [] }],
					});
					await waitLive(ref);
					const granted = ref.granted;
					ref.release();
					await transported();
					await client.close(context);
					return { version, granted };
				})();
			} finally {
				watched.stop();
			}
			expect(watched.tables).toHaveLength(1);
			await expectCollected(kept.version);
			await expectCollected(...watched.tables);
			expect([...kept.granted]).toEqual(["home"]);
		});

		it("keep no slot or registration of a version gone meanwhile, while an app keeps every set (review of 46aeaa1e0)", async () => {
			const watched = watchGrantedMap((held) => [...held].some((name) => `${String(name)}`.startsWith("kept")));
			let kept: { readonly version: WeakRef<object>; readonly sets: ReadonlySet<string>[] };
			try {
				kept = await (async () => {
					const Kept = remote("app.kept-sets", {
						version: 1,
						params: {},
						hostAddress: () => Server(),
						state: { n: int() },
						ticks: {
							kept0: { label: tickLabel("kept0") },
							kept1: { label: tickLabel("kept1") },
							kept2: { label: tickLabel("kept2") },
							kept3: { label: tickLabel("kept3") },
							kept4: { label: tickLabel("kept4") },
						},
					});
					const { client, peer } = await rawProvider();
					const ref = client.hold(Kept, {}, context);
					const { hold } = await peer.next("hold");
					const sets: ReadonlySet<string>[] = [];
					for (let mask = 1; mask < 32; mask++) {
						const granted = [0, 1, 2, 3, 4].filter((index) => (mask & (1 << index)) !== 0);
						peer.send({
							kind: "bound",
							holds: [{ hold, granted, members: [{ member: 0, value: "1" }], failed: [] }],
						});
						await transported();
						await waitLive(ref);
						sets.push(ref.granted);
					}
					ref.release();
					await transported();
					await client.close(context);
					return { version: new WeakRef(currentVersion(Kept)), sets };
				})();
			} finally {
				watched.stop();
			}
			expect(watched.slots).toHaveLength(31);
			await expectCollected(kept.version);
			await expectCollected(...watched.tables);
			await expectCollected(...watched.slots);
			expect(must(kept.sets.at(-1), "last set").size).toBe(5);
		});

		it("leave no slot of a collected set while the version lives (review of 9b548ea93)", async () => {
			const Flagged = remote("app.granted-slots", {
				version: 1,
				params: { id: str() },
				hostAddress: () => Server(),
				state: { n: int() },
				ticks: {
					f0: { label: tickLabel("f0") },
					f1: { label: tickLabel("f1") },
					f2: { label: tickLabel("f2") },
					f3: { label: tickLabel("f3") },
					f4: { label: tickLabel("f4") },
				},
			});
			const { client, peer } = await rawProvider();
			const watched = watchGrantedMap((held) => `${String([...held][0])}`.startsWith("f"));
			const sets: WeakRef<ReadonlySet<string>>[] = [];
			try {
				await (async () => {
					const ref = client.hold(Flagged, { id: "a" }, context);
					const { hold } = await peer.next("hold");
					for (let mask = 1; mask <= 31; mask++) {
						const granted = [0, 1, 2, 3, 4].filter((index) => (mask & (1 << index)) !== 0);
						peer.send({
							kind: "bound",
							holds: [{ hold, granted, members: [{ member: 0, value: "1" }], failed: [] }],
						});
						await transported();
						expect([...ref.granted]).toEqual(granted.map((index) => `f${index}`));
						sets.push(new WeakRef(ref.granted));
					}
					ref.release();
					await transported();
				})();
			} finally {
				watched.stop();
			}
			expect(watched.slots).toHaveLength(31);
			await expectCollected(...sets);
			await expectCollected(...watched.slots);
			expect(Flagged.version).toBe(1);
		});
	});

	describe("a snapshot", () => {
		it.each([
			["misses a member", [{ member: notesMember, value: "[]" }], EDITOR.granted],
			[
				"names a member twice",
				[
					{ member: notesMember, value: "[]" },
					{ member: notesMember, value: "[]" },
					{ member: countMember, value: "0" },
				],
				EDITOR.granted,
			],
			["names a member outside the binding", [{ member: 7, value: "0" }], EDITOR.granted],
			["grants a name outside the version", [], [5]],
		])("that %s closes the link; the reference stays loading", async (_, members, granted) => {
			const { client, peer, errors } = await rawProvider();
			const notes = client.hold(Notes, { session: "S1" }, context);
			const { hold } = await peer.next("hold");
			peer.send({ kind: "bound", holds: [{ hold, granted, members, failed: [] }] });
			await transported();
			expect(peer.closed).toBe(true);
			expect(errors.map(({ kind }) => kind)).toEqual(["protocol_error"]);
			expect(notes.state.value).toEqual({ kind: "loading" });
			expect(grantOf(notes)).toEqual([]);
		});
	});

	describe("transient failures over a link", () => {
		fakeTimers();

		it("are waited through; the deadline rejects with the last cause and releases the hold", async () => {
			const Flaky = remote("app.flaky", {
				version: 1,
				params: { id: int() },
				hostAddress: () => Server(),
				state: { n: int() },
			});
			const opens: string[] = [];
			const { client } = await linked((h) =>
				h.serve(Flaky, ({ id }, _principal, self) => {
					self.open(
						async (ctx) => {
							opens.push(`open ${opens.length + 1}`);
							if (opens.length === 1) {
								throw new Error("offline");
							}
							await new Promise((resolve) => ctx.abortSignal?.addEventListener("abort", resolve));
							opens.push("aborted");
						},
						() => {},
					);
					return { n: constant(id) };
				}),
			);
			const got = rejection(client.get(Flaky, { id: 1 }, context, { readyTimeout: 1_500 }));
			await transported();
			await vi.advanceTimersByTimeAsync(1_000);
			await transported();
			expect(opens).toEqual(["open 1", "open 2"]);
			await vi.advanceTimersByTimeAsync(500);
			expect(await got).toEqual({ code: "unavailable", message: "app.flaky(1): offline" });
			await transported();
			expect(opens).toEqual(["open 1", "open 2", "aborted"]);
		});
	});

	const remoteObjects = instancesOf(RemoteObject, "hold");

	describe("GC of a released remote reference", () => {
		it("a released reference retained by the test keeps no hold, replica or object", async () => {
			const { server, client, errors } = await linked((h) => {
				serveNotes(h);
			});
			const { notes, refs } = await (async () => {
				const made = remoteObjects.length;
				const notes = await client.get(Notes, { session: "S1" }, context);
				const refs: WeakRef<object>[] = [
					new WeakRef(must(resolveWatchable(notes.notes), "notes watchable")),
					...remoteObjects.slice(made),
				];
				expect(refs).toHaveLength(2);
				notes.release();
				await transported();
				return { notes, refs };
			})();
			expect(errors).toEqual({ server: [], client: [] });
			await expectCollected(...refs);
			expect([notes, server, client]).toBeDefined();
		});

		it("a failure call's error kept by the app keeps neither the replica nor the remote object", async () => {
			const Halves = remote("app.halves", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: { half: int() },
				methods: { set: method(int()) },
			});
			const { server, client, errors } = await linked((h) =>
				h.serve(Halves, (_, _principal, self) => {
					const doc = self.document(Counter);
					return {
						half: self.derive([doc], ([{ n }]) => {
							if (n === 2) {
								throw new Error("half threw");
							}
							return n / 2;
						}),
						set: async (value, ctx) => {
							await doc.change((draft) => {
								draft.n = value;
							}, ctx);
							return null;
						},
					};
				}),
			);
			const kept: unknown[] = [];
			const refs = await (async () => {
				const made = remoteObjects.length;
				const halves = await client.get(Halves, {}, context);
				const refs: WeakRef<object>[] = [
					new WeakRef(must(resolveWatchable(halves.half), "half watchable")),
					...remoteObjects.slice(made),
				];
				(await halves.half.watch(context)).start(async (call) => {
					if (call.kind === "failed") {
						kept.push(call.error);
					}
				});
				await halves.set(2, context);
				await transported();
				halves.release();
				await transported();
				return refs;
			})();
			expect(kept).toHaveLength(1);
			expect(errors.client).toEqual([]);
			await expectCollected(...refs);
			expect([server, client]).toBeDefined();
		});
	});

	describe("the last state of a reference that went away (ERNDL-1536)", () => {
		it("a live derive over a remote dependency keeps its input at that dependency's last release", async () => {
			const { server, client } = await linked((h) => {
				serveNotes(h);
			});
			const Reader = local("test.reader", { version: 1, params: {}, members: { plus: int() } });
			let dependency: Reference<typeof Notes> | undefined;
			const facet = defineFacet<TestPrincipal>((h) =>
				h.serve(Reader, (_, self) => {
					dependency = self.get(Notes, { session: "S1" });
					return { plus: self.derive([dependency.count], ([n]) => n + 1) };
				}),
			);
			await client.reload([{ name: "@test/reader", facet }], context);
			const reader = await client.get(Reader, {}, context);
			expect(reader.plus.value).toBe(1);
			const held = must(dependency, "dependency");
			held.release();
			expect([held.count.value, reader.state.value.kind, reader.plus.value]).toEqual([0, "live", 1]);
			await client.close(context);
			await server.close(context);
		});

		it("released, a member failed at the end keeps its own error, the others their values", async () => {
			const { client, peer } = await rawProvider();
			const got = client.get(Notes, { session: "S1" }, context);
			const hold = await bindNext(peer, [{ text: "a" }]);
			const notes = await got;
			sendState(peer, hold, {
				failed: [{ member: countMember, error: wireError(new PluginError("derive", "count threw")) }],
			});
			await delivered();
			notes.release();
			expect(notes.notes.value).toEqual([{ text: "a" }]);
			expect(() => notes.count.value).toThrow("count threw");
		});

		it("denied, then released: the last state stays, a retained one keeps no remote object or source (GC)", async () => {
			const { client, peer } = await rawProvider();
			const { notes, refs } = await (async () => {
				const made = remoteObjects.length;
				const got = client.get(Notes, { session: "S1" }, context);
				const hold = await bindNext(peer, [{ text: "a" }]);
				const notes = await got;
				const source = new WeakRef(must(resolveWatchable(notes.notes), "notes watchable"));
				const error = { kind: "chord", error: { code: "forbidden", message: "no access" } } as const;
				peer.send({ kind: "failed", hold, cause: { kind: "denied", error } });
				await delivered();
				expect([notes.count.value, grantOf(notes)]).toEqual([1, NOTES_GRANTED]);
				notes.release();
				return { notes, refs: [source, ...remoteObjects.slice(made)] };
			})();
			await expectCollected(...refs);
			expect([notes.notes.value, notes.count.value, grantOf(notes)]).toEqual([[{ text: "a" }], 1, NOTES_GRANTED]);
			await client.close(context);
		});
	});

	describe("self.get of a type over the link (dependency model §3)", () => {
		it("a failed hold parks the dependent failed { waiting }: no new attempt or hold; bound wakes it", async () => {
			const View = local("app.view", { version: 1, params: {}, members: { count: int() } });
			const errors: HostError[] = [];
			const client = createHost({ onError: (error) => errors.push(error) });
			const [a, b] = memoryLinkPair();
			client.connect(a, { principal: { kind: "server" }, codec: testCodec() }, context);
			const peer = new RawPeer(b);
			let factories = 0;
			const facet = defineFacet((h) =>
				h.serve(View, (_, self) => {
					factories++;
					return { count: self.get(Notes, { session: "S1" }).count };
				}),
			);
			const loading = client.load([{ name: "@test/view", facet }], context);
			const { hold } = await peer.next("hold");
			peer.send({
				kind: "failed",
				hold,
				cause: { kind: "transient", error: { kind: "chord", error: { code: "unavailable", message: "warming" } } },
			});
			await loading;
			await transported();
			expect(errors).toEqual([]);
			const view = client.hold(View, {}, context);
			expect(view.state.value).toMatchObject({
				kind: "failed",
				cause: { kind: "waiting", error: { message: "waiting for app.notes(S1): warming" } },
			});
			bindHold(peer, hold, [{ text: "a" }]);
			await transported();
			expect(view.state.value).toEqual({ kind: "live" });
			expect(view.count.value).toBe(1);
			expect([factories, peer.kinds().filter((kind) => kind === "hold" || kind === "release")]).toEqual([1, []]);
		});
	});

	describe("self.get through a relay whose upstream dropped (R18)", () => {
		it("a loading notice while loading changes nothing: the dependent goes on waiting and goes live when bound", async () => {
			const View = local("app.view", { version: 1, params: {}, members: { count: int() } });
			const errors: HostError[] = [];
			const client = createHost({ onError: (error) => errors.push(error) });
			const [a, b] = memoryLinkPair();
			client.connect(a, { principal: { kind: "server" }, codec: testCodec() }, context);
			const peer = new RawPeer(b);
			const facet = defineFacet((h) =>
				h.serve(View, (_, self) => ({ count: self.get(Notes, { session: "S1" }).count })),
			);
			const loading = client.load([{ name: "@test/view", facet }], context);
			const { hold } = await peer.next("hold");
			peer.send({ kind: "loading", hold });
			await transported();
			bindHold(peer, hold, [{ text: "a" }]);
			await loading;
			expect(errors).toEqual([]);
			const view = await client.get(View, {}, context);
			expect(view.count.value).toBe(1);
		});
	});

	describe("a dependent of an object failed transiently over the link", () => {
		fakeTimers();

		it("parks at once on the real cause when its load holds it (no wait for a timeout)", async () => {
			const Flaky = remote("app.flaky", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: { n: int() },
			});
			const View = local("app.view", { version: 1, params: {}, members: { n: int() } });
			const { server, client: first } = await linked((h) =>
				h.serve(Flaky, (_, _principal, self) => {
					self.open(
						async () => {
							throw new Error("offline");
						},
						() => {},
					);
					return { n: constant(1) };
				}),
			);
			const failing = first.get(Flaky, {}, context).catch(() => {});
			await transported();
			const errors: HostError[] = [];
			const second = createHost({ onError: (error) => errors.push(error) });
			const [a, b] = memoryLinkPair();
			server.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
			second.connect(b, { principal: { kind: "server" }, codec: testCodec() }, context);
			const facet = defineFacet((h) => h.serve(View, (_, self) => ({ n: self.get(Flaky, {}).n })));
			await second.load([{ name: "@test/view", facet }], context);
			await transported();
			expect(errors).toEqual([]);
			expect(second.hold(View, {}, context).state.value).toMatchObject({
				kind: "failed",
				cause: { kind: "waiting", error: { message: "waiting for app.flaky: app.flaky: offline" } },
			});
			await first.close(context);
			await failing;
		});
	});

	describe("re-holds after a drop", () => {
		it("hold every reference not released again on the next link, with that link's fresh ids, in order", async () => {
			const { client, peer } = await rawProvider();
			const refs = ["S1", "S2", "S3"].map((session) => client.hold(Notes, { session }, context));
			for (let i = 0; i < 3; i++) {
				await bindNext(peer);
			}
			must(refs[1], "refs[1]").release();
			peer.close();
			await transported();
			const next = await rawParent(client);
			const holds = [await next.next("hold"), await next.next("hold")];
			expect(holds.map(({ hold, params }) => [hold, partValue(params)])).toEqual([
				[0, { session: "S1" }],
				[1, { session: "S3" }],
			]);
		});

		it("apply bound in one batch: each member gets one frame (a diff from its last value) and a fresh decoder", async () => {
			const { client, peer } = await rawProvider();
			const notes = client.hold(Notes, { session: "S1" }, context);
			await bindNext(peer, [{ text: "a" }]);
			await transported();
			const frames = framesOf(await notes.notes.watch(context));
			const counts = framesOf(await notes.count.watch(context));
			peer.close();
			await transported();
			const next = await rawParent(client);
			const hold = await bindNext(next, [{ text: "a" }, { text: "b" }]);
			await delivered();
			const list = [{ text: "a" }, { text: "b" }];
			expect(frames).toEqual([[list, [["p", [], 1, 0, [{ text: "b" }]]]]]);
			expect(counts).toEqual([[2, [["r", 2]]]]);
			sendState(next, hold, { members: [{ member: countMember, ops: '[["r",3]]' }] });
			await delivered();
			expect(counts.at(-1)).toEqual([3, [["r", 3]]]);
		});

		it("a derive over two members of a re-held reference sees the snapshot whole: one batch", async () => {
			const { client, peer, view } = await shifting();
			const sums = framesOf(await view.sum.watch(context));
			peer.close();
			await transported();
			const next = await rawParent(client);
			const { hold } = await next.next("hold");
			const A = wireNames(Shifting, ["a"]);
			const members = [
				{ member: must(A.state.x, "A.x"), value: "10" },
				{ member: must(A.state.y, "A.y"), value: "20" },
			];
			next.send({ kind: "bound", holds: [{ hold, granted: A.granted, members, failed: [] }] });
			await transported();
			expect(sums.map(([sum]) => sum)).toEqual([30]);
		});

		it("another grant: vanished members fail (watches stay open), derives over them fail, new members get values, parked calls are checked (race 14)", async () => {
			const { client, peer, view, ref } = await shifting();
			expect(view.sum.value).toBe(3);
			const a = { x: must(ref.x, "ref.x"), y: ref.y, m: must(ref.m, "ref.m") };
			const x = changesOf(await a.x.watch(context));
			const y = framesOf(await a.y.watch(context));
			const sum = changesOf(await view.sum.watch(context));
			const labels = framesOf(await view.label.watch(context));
			peer.close();
			await transported();
			const parked = rejection(a.m(context));
			const next = await rawParent(client);
			const { hold } = await next.next("hold");
			const B = wireNames(Shifting, ["b"]);
			const members = [
				{ member: must(B.state.y, "B.y"), value: "20" },
				{ member: must(B.state.z, "B.z"), value: "30" },
			];
			next.send({ kind: "bound", holds: [{ hold, granted: B.granted, members, failed: [] }] });
			await transported();
			expect([...ref.granted]).toEqual(["b", "z"]);
			expect([ref.x, ref.m]).toEqual([undefined, undefined]);
			const vanished = { kind: "failed", error: expect.objectContaining({ code: "forbidden" }) };
			expect(x).toEqual([vanished]);
			expect(sum).toEqual([vanished]);
			expect(y).toEqual([[20, [["r", 20]]]]);
			expect(labels.map(([label]) => label)).toEqual(["b,z:20"]);
			expect(ref.z?.value).toBe(30);
			expect(() => a.x.value).toThrow('app.shifting has not granted "x"');
			expect(await parked).toEqual({ code: "forbidden", message: 'app.shifting has not granted "m"' });
			next.close();
			await transported();
			const third = await rawParent(client);
			const again = (await third.next("hold")).hold;
			const A = wireNames(Shifting, ["a"]);
			const back = [
				{ member: must(A.state.x, "A.x"), value: "5" },
				{ member: must(A.state.y, "A.y"), value: "6" },
			];
			third.send({ kind: "bound", holds: [{ hold: again, granted: A.granted, members: back, failed: [] }] });
			await transported();
			expect(x.at(-1)).toEqual({ kind: "value", value: 5, ops: [["r", 5]], retired: false });
			expect(view.sum.value).toBe(11);
			expect(sum.at(-1)).toEqual({ kind: "value", value: 11, ops: [["r", 11]], retired: false });
		});

		it("calls sent before a drop fail unavailable, never resent; an old link's leftovers never reach the next (race 1)", async () => {
			const { client, peer } = await rawProvider();
			const notes = client.hold(Notes, { session: "S1" }, context);
			await bindNext(peer);
			const { context: cancellable, cancel } = withCancel(context);
			const sent = notes.wait(cancellable);
			await peer.next("call");
			peer.close();
			expect(await rejection(sent)).toEqual({ code: "unavailable", message: "the link closed" });
			const next = await rawParent(client);
			const hold = await bindNext(next);
			await transported();
			cancel(new Error("late"));
			notes.release();
			await transported();
			expect(next.received).toEqual([{ kind: "ack" }, { kind: "release", hold }]);
		});

		it("a drop before bound, or during the next link's handshake, leaves it loading; the next connect holds again (race 5)", async () => {
			const { client, peer } = await rawProvider();
			const notes = client.hold(Notes, { session: "S1" }, context);
			await peer.next("hold");
			peer.close();
			await transported();
			const [a, b] = memoryLinkPair();
			client.connect(a, { principal: { kind: "server" }, codec: testCodec() }, context);
			b.close();
			await transported();
			expect(notes.state.value).toEqual({ kind: "loading" });
			await bindNext(await rawParent(client));
			await transported();
			expect(notes.state.value).toEqual({ kind: "live" });
		});

		it("a re-hold refused after a provider upgrade stays failed; the next connect holds it again", async () => {
			const NotesV2 = remote("app.notes", {
				version: 2,
				params: { session: str() },
				hostAddress: () => Server(),
				state: { count: int() },
			});
			const { server, client, links } = await linked((h) => {
				serveNotes(h);
			});
			const upgraded = createHost<TestPrincipal>({
				address: Server(),
				principal: { kind: "server" },
				onError: () => {},
			});
			const facet = defineFacet<TestPrincipal>((h) => h.serve(NotesV2, () => ({ count: constant(0) })));
			await upgraded.load([{ name: "@test/app", facet }], context);
			const notes = await client.get(Notes, { session: "S1" }, context);
			const relink = async (to: Host<TestPrincipal>, from: Link): Promise<Link> => {
				from.close();
				await transported();
				const [a, b] = memoryLinkPair();
				to.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
				client.connect(b, { principal: { kind: "server" }, codec: testCodec() }, context);
				await transported();
				return a;
			};
			const toUpgraded = await relink(upgraded, links[0]);
			expect(notes.state.value).toMatchObject({
				kind: "failed",
				cause: { kind: "waiting", error: { code: "contract_mismatch" } },
				retryAt: undefined,
			});
			notes.retry();
			await transported();
			expect(notes.state.value.kind).toBe("failed");
			await relink(server, toUpgraded);
			expect(notes.state.value).toEqual({ kind: "live" });
		});

		it("ref.retry() of a broken failure sends retry on the same hold: no release, no new hold (audit)", async () => {
			const { client, peer } = await rawProvider();
			const notes = client.hold(Notes, { session: "S1" }, context);
			const { hold } = await peer.next("hold");
			const error = { code: "forbidden", message: "not authorized" } as const;
			peer.send({ kind: "failed", hold, cause: { kind: "broken", error: { kind: "chord", error } } });
			await transported();
			expect(notes.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
			notes.retry();
			expect(await peer.next("retry")).toEqual({ kind: "retry", hold, hops: 16 });
			bindHold(peer, hold);
			await transported();
			expect(notes.state.value).toEqual({ kind: "live" });
			expect(peer.received.filter(({ kind }) => kind === "hold" || kind === "release")).toEqual([]);
		});

		it("ref.retry() of an object whose factory threw, held twice: failed, loading, live; a call made then succeeds (audit)", async () => {
			const Flaky = remote("app.flaky", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: {},
				methods: { ping: method() },
			});
			let factories = 0;
			const { client } = await linked((h) =>
				h.serve(Flaky, () => {
					if (++factories === 1) {
						throw new Error("bad factory");
					}
					return { ping: async () => null };
				}),
			);
			const one = client.hold(Flaky, {}, context);
			const two = client.hold(Flaky, {}, context);
			await transported();
			const states: string[] = [];
			const watch = await one.state.watch(context);
			states.push(watch.value.kind);
			watch.start(async (call) => {
				if (call.kind === "value") {
					states.push(call.value.kind);
				}
			});
			one.retry();
			let called: Promise<string> | undefined;
			const unwatch = await one.state.watch(context);
			unwatch.start(async (call) => {
				if (call.kind === "value" && call.value.kind === "loading" && called === undefined) {
					called = one.ping(context).then(
						() => "ok",
						(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			});
			await transported();
			await transported();
			expect(states).toEqual(["failed", "loading", "live"]);
			expect(await called).toBe("ok");
			expect(two.state.value).toEqual({ kind: "live" });
			expect(factories).toBe(2);
		});

		it("a drop while failed: loading, held again on the next link (race 19)", async () => {
			const { client, peer } = await rawProvider();
			const notes = client.hold(Notes, { session: "S1" }, context);
			const { hold } = await peer.next("hold");
			const error = { code: "unavailable", message: "no configuration" } as const;
			peer.send({ kind: "failed", hold, cause: { kind: "broken", error: { kind: "chord", error } } });
			await transported();
			expect(notes.state.value.kind).toBe("failed");
			peer.close();
			await transported();
			expect(notes.state.value).toEqual({ kind: "loading" });
			await bindNext(await rawParent(client));
			await transported();
			expect(notes.state.value).toEqual({ kind: "live" });
		});

		it("a member watch before the first binding waits for it through a failure, and rejects when released (race 16)", async () => {
			const { client, peer } = await rawProvider();
			const bound = client.hold(Notes, { session: "S1" }, context);
			const failing = client.hold(Notes, { session: "S2" }, context);
			const released = client.hold(Notes, { session: "S3" }, context);
			const boundWatch = bound.count.watch(context);
			const failingWatch = failing.count.watch(context);
			const releasedWatch = released.count.watch(context);
			await bindNext(peer, [{ text: "a" }]);
			const { hold } = await peer.next("hold");
			const error = { code: "unavailable", message: "offline" } as const;
			peer.send({
				kind: "failed",
				hold,
				cause: { kind: "transient", error: { kind: "chord", error } },
				retryIn: 1_000,
			});
			released.release();
			expect((await boundWatch).value).toBe(1);
			expect(await rejection(releasedWatch)).toEqual({ code: "released", message: "app.notes: released" });
			let settled = false;
			const settledPromise = failingWatch.then(
				() => {
					settled = true;
					return undefined;
				},
				() => {
					settled = true;
					return undefined;
				},
			);
			await transported();
			expect([failing.state.value.kind, settled]).toEqual(["failed", false]);
			failing.release();
			expect(await rejection(failingWatch)).toMatchObject({ code: "released" });
			await settledPromise;
		});
	});

	describe("a get across a drop", () => {
		fakeTimers();

		it("keeps waiting within its one deadline, from the moment it was called", async () => {
			const { client, peer } = await rawProvider();
			const got = client.get(Notes, { session: "S1" }, context, { readyTimeout: 1_000 });
			const late = rejection(client.get(Notes, { session: "S2" }, context, { readyTimeout: 1_000 }));
			await peer.next("hold");
			await peer.next("hold");
			await vi.advanceTimersByTimeAsync(400);
			peer.close();
			await transported();
			const next = await rawParent(client);
			await bindNext(next, [{ text: "a" }]);
			expect((await got).count.value).toBe(1);
			await vi.advanceTimersByTimeAsync(600);
			expect(await late).toEqual({
				code: "unavailable",
				message: "app.notes(S2): did not become live within 1000 ms",
			});
		});
	});

	describe("an activating dependent whose remote dependency's link drops (audit; supersedes race 18)", () => {
		fakeTimers();

		const View = local("app.view", { version: 1, params: {}, members: { count: int() } });
		const facet = defineFacet<TestPrincipal>((h) =>
			h.serve(View, (_, self) => ({ count: self.get(Notes, { session: "S1" }).count })),
		);

		it("stays loading through the drop, no failure reported, and goes live when the next link binds it", async () => {
			const errors: HostError[] = [];
			const client = createHost<TestPrincipal>({ onError: (error) => errors.push(error) });
			const peer = await rawParent(client);
			const loading = client.load([{ name: "@test/view", facet }], context);
			await peer.next("hold");
			peer.close();
			await transported();
			const view = client.hold(View, {}, context);
			expect(view.state.value).toEqual({ kind: "loading" });
			const next = await rawParent(client);
			expect(await bindNext(next, [{ text: "a" }])).toBe(0);
			await loading;
			await transported();
			expect(view.state.value).toEqual({ kind: "live" });
			expect(errors).toEqual([]);
		});

		it("dropped and never bound again, stays parked loading: nothing fails, one parked_long (audit A11)", async () => {
			const errors: HostError[] = [];
			const client = createHost<TestPrincipal>({ readyTimeout: 1_000, onError: (error) => errors.push(error) });
			const peer = await rawParent(client);
			const loading = client.load([{ name: "@test/view", facet }], context);
			await peer.next("hold");
			await loading;
			peer.close();
			await transported();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(errors).toEqual([
				{ kind: "parked_long", object: "app.view", waitingFor: "app.notes(S1)", state: "loading", since: 0 },
			]);
			expect(client.hold(View, {}, context).state.value).toEqual({ kind: "loading" });
		});

		it("without any link stays loading past its readyTimeout and goes live when the first link binds its one hold", async () => {
			const errors: HostError[] = [];
			const client = createHost<TestPrincipal>({ readyTimeout: 1_000, onError: (error) => errors.push(error) });
			await client.load([{ name: "@test/view", facet }], context);
			await vi.advanceTimersByTimeAsync(500);
			expect(failures(errors)).toEqual([]);
			const next = await rawParent(client);
			expect(await bindNext(next, [{ text: "a" }])).toBe(0);
			expect((await client.get(View, {}, context, { readyTimeout: 1 })).count.value).toBe(1);
			expect(next.kinds().filter((kind) => kind === "hold" || kind === "release")).toEqual([]);
		});
	});

	describe("GC across a drop", () => {
		it("a reference that lived through a drop keeps nothing of the closed link", async () => {
			const { client, peer } = await rawProvider();
			const notes = client.hold(Notes, { session: "S1" }, context);
			await bindNext(peer);
			const closed = await (async () => {
				const [a, b] = memoryLinkPair();
				peer.close();
				await transported();
				client.connect(a, { principal: { kind: "server" }, codec: testCodec() }, context);
				const second = new RawPeer(b);
				await second.next("hello");
				await bindNext(second);
				second.close();
				await transported();
				return [new WeakRef(a), new WeakRef(second)];
			})();
			await bindNext(await rawParent(client));
			await expectCollected(...closed);
			expect(notes.state.value).toEqual({ kind: "live" });
		});
	});
});

describe("consumer spans (slice 9)", () => {
	it("holds in a `chord.hold` span until bound, its carrier on the hold; a call in a `chord.call` span, its carrier on the call", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const { client, peer } = await rawProvider({ telemetry });
		await telemetry.startSpan({ name: "view" }, async (span) => {
			const traced = withTelemetry(span, context);
			const getting = client.get(Notes, { session: "S1" }, traced);
			const held = await peer.next("hold");
			bindHold(peer, held.hold);
			const notes = await getting;
			const calling = must(notes.add, "notes.add")({ text: "a" }, traced);
			const call = await peer.next("call");
			peer.send({ kind: "error", call: call.call, error: wireError(new PluginError("quota", "full")) });
			await rejection(calling);
			const spans = telemetry.getSpans();
			const hold = must(
				spans.find(({ name }) => name === "chord.hold"),
				"chord.hold",
			);
			const chordCall = must(
				spans.find(({ name }) => name === "chord.call"),
				"chord.call",
			);
			expect(held.trace).toEqual(hold.context);
			expect(call.trace).toEqual(chordCall.context);
			expect(hold.attributes).toEqual({
				"chord.host": "client",
				type: "app.notes",
				object: "app.notes(S1)",
				"address.kind": "server",
				outcome: "bound",
			});
			expect(chordCall.attributes).toMatchObject({ member: "add", outcome: "error" });
			expect(chordCall.status).toEqual({ status: "error", error: { name: "call_failed", message: "full" } });
		});
	});

	it("keeps a call its caller cancelled ok, outcome `aborted` (a thrown cancel is no error)", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const { client, peer } = await rawProvider({ telemetry });
		const getting = client.get(Notes, { session: "S1" }, context);
		bindHold(peer, (await peer.next("hold")).hold);
		const notes = await getting;
		const { context: cancellable, cancel } = withCancel(context);
		await telemetry.startSpan({ name: "view" }, async (span) => {
			const calling = must(notes.add, "notes.add")({ text: "a" }, withTelemetry(span, cancellable));
			await peer.next("call");
			cancel();
			await rejection(calling);
		});
		const call = must(
			telemetry.getSpans().find(({ name }) => name === "chord.call"),
			"chord.call",
		);
		expect([call.attributes.outcome, call.status]).toEqual(["aborted", { status: "ok" }]);
	});

	it("ends a hold's span failed when its first answer is a failure", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const { client, peer } = await rawProvider({ telemetry });
		await telemetry.startSpan({ name: "view" }, async (span) => {
			client.hold(Notes, { session: "S1" }, withTelemetry(span, context));
			const { hold } = await peer.next("hold");
			const error = { kind: "chord", error: { code: "unavailable", message: "not served" } } as const;
			peer.send({ kind: "failed", hold, cause: { kind: "waiting", error } });
			await delivered();
		});
		const hold = must(
			telemetry.getSpans().find(({ name }) => name === "chord.hold"),
			"chord.hold",
		);
		expect(hold.attributes.outcome).toBe("failed");
		expect(hold.status).toEqual({ status: "error", error: { name: "hold_failed", message: "not served" } });
	});
});

describe("a flag-only regrant (ERNDL-1131)", () => {
	const Grants = local("app.grants", {
		version: 1,
		params: {},
		members: { names: arr(str()), set: method(arr(str())) },
	});
	const GrantsDoc = defineDocument("grants", {
		schema: obj({ names: arr(str()) }),
		version: 1,
		initial: () => ({ names: ["bash", "read"] }),
	});
	const Tools = remote("app.tools", {
		version: 1,
		params: { session: str() },
		hostAddress: ({ session }) => Session({ id: session }),
		state: { label: str() },
		ticks: { bash: { label: tickLabel("bash") }, read: { label: tickLabel("read") } },
	});

	function serveTools(h: FacetHost<TestPrincipal>): void {
		h.serve(Grants, (_, self) => {
			const doc = self.document(GrantsDoc);
			return {
				names: self.derive([doc], ([d]) => d.names),
				set: async (names, ctx) => {
					await doc.change((draft) => {
						draft.names = names;
					}, ctx);
					return null;
				},
			};
		});
		h.serve(Tools, () => ({ label: constant("tools") }), {
			admit: (_params, _principal, self) =>
				self.derive([self.get(Grants, {}).names], ([names]) =>
					allow({ granted: names.filter((name) => name === "bash" || name === "read") }),
				),
		});
	}

	async function toolsHost() {
		const host = createHost<TestPrincipal>({
			address: Session({ id: "S1" }),
			principal: { kind: "worker", session: "S1" },
			onError: () => {},
		});
		await host.load([{ name: "@test/app", facet: defineFacet<TestPrincipal>(serveTools) }], context);
		return host;
	}

	it.each(["on one host", "over a link", "over a relay"] as const)(
		"%s: the watcher of ref.state sees loading then live, granted is the new set",
		async (topology) => {
			let tools: Reference<typeof Tools>;
			let grants: Reference<typeof Grants>;
			let settle: () => Promise<void>;
			let close = async (): Promise<void> => {};
			if (topology === "on one host") {
				const host = await toolsHost();
				tools = await host.get(Tools, { session: "S1" }, context);
				grants = await host.get(Grants, {}, context);
				settle = delivered;
				close = () => host.close(context);
			} else if (topology === "over a link") {
				const host = await toolsHost();
				const client = createHost<TestPrincipal>({ onError: () => {} });
				await client.load([], context);
				const [a, b] = memoryLinkPair();
				host.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
				client.connect(b, { principal: { kind: "server" }, codec: testCodec() }, context);
				tools = await client.get(Tools, { session: "S1" }, context);
				grants = await host.get(Grants, {}, context);
				settle = transported;
				close = async () => {
					await client.close(context);
					await host.close(context);
				};
			} else {
				const relay = await relayed({ worker: serveTools });
				tools = await relay.tab.get(Tools, { session: "S1" }, context);
				const worker = must(relay.workers.get(Session({ id: "S1" }).key), "worker");
				grants = await worker.get(Grants, {}, context);
				settle = async () => {
					for (let hop = 0; hop < 3; hop++) {
						await transported();
					}
				};
			}
			const states = statesOf(await tools.state.watch(context));
			const before = tools.granted;
			expect(grantOf(tools)).toEqual(["bash", "read"]);
			await grants.set(["read"], context);
			await settle();
			expect(states).toEqual(["loading", "live"]);
			expect(grantOf(tools)).toEqual(["read"]);
			expect(tools.granted).not.toBe(before);
			await close();
		},
	);
});

describe("an older consumer's ticks over a link (D153 Q1)", () => {
	const DocsV1 = remote("test.docs", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { list: arr(str()) },
		methods: { add: method(str()), edit: method(str()), remove: method(str()), purge: method() },
		ticks: { read: { gives: ["list", "purge"] }, write: { gives: ["add", "edit", "remove"] }, export: {}, old: {} },
	});
	const DocsV2 = evolve(DocsV1, (e) =>
		e
			.renameTick("export", "download")
			.splitTick("write", { compose: { gives: ["add", "edit"] }, prune: { gives: ["remove"] } })
			.removeTick("old")
			.changeTick("read", { gives: ["list"] })
			.addTick("admin", { gives: ["purge"] }),
	);

	it("are the same-host older consumer's, and withhold a member moved under a tick not granted, and that tick", async () => {
		const { server, client } = await linked((h) =>
			h.serve(
				DocsV2,
				() => ({
					list: () => constant(["a"]),
					add: async () => null,
					edit: async () => null,
					remove: async () => null,
					purge: async () => null,
				}),
				{ admit: () => constant(allow({ granted: ["read", "compose", "prune", "download"] })), accepts: { 1: {} } },
			),
		);
		const local = await server.get(DocsV1, {}, context);
		const held = client.hold(DocsV1, {}, context);
		await waitLive(held);
		const older = ["add", "edit", "export", "list", "remove", "write"];
		expect([[...local.granted].sort(), [...held.granted].sort()]).toEqual([older, older]);
		expect([local.purge, held.purge]).toEqual([undefined, undefined]);
		local.release();
		held.release();
		await client.close(context);
		await server.close(context);
	});
});

describe("a followed member's replica (ERNDL-1242)", () => {
	const Feed = remote("app.feed", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { items: whileFollowed(arr(str())), title: str() },
	});
	const ITEMS = 0;
	const TITLE = 1;

	async function feed(options: Parameters<typeof rawProvider>[0] = {}) {
		const { client, peer, errors } = await rawProvider(options);
		const got = client.get(Feed, {}, context);
		const { hold, follows } = await peer.next("hold");
		expect(follows).toBeUndefined();
		peer.send({
			kind: "bound",
			holds: [{ hold, granted: [], members: [{ member: TITLE, value: jsonPart("t") }], failed: [] }],
		});
		return { client, peer, errors, hold, feed: await got };
	}

	const items = (hold: number, ops: unknown, fresh?: number): Message => ({
		kind: "state",
		holds: [
			{
				hold,
				members: [{ member: ITEMS, ops: jsonPart(ops) }],
				failed: [],
				retired: [],
				fresh: fresh === undefined ? [] : [{ member: ITEMS, n: fresh }],
			},
		],
	});

	const boundWith = (hold: number, value: unknown, follows: number): Message => ({
		kind: "bound",
		holds: [
			{
				hold,
				granted: [],
				members: [
					{ member: ITEMS, value: jsonPart(value) },
					{ member: TITLE, value: jsonPart("t") },
				],
				failed: [],
				follows,
			},
		],
	});

	it("binds without the member, reads not_ready, asks for it when watched and starts at its fresh value", async () => {
		const { peer, hold, feed: f } = await feed();
		expect(f.title.value).toBe("t");
		expect(() => f.items.value).toThrow("a followed member has a value only while something follows it");
		const watching = f.items.watch(context);
		expect(await peer.next("follow")).toEqual({ kind: "follow", hold, members: [ITEMS], n: 1 });
		peer.send(items(hold, [["r", ["a"]]], 1));
		expect((await watching).value).toEqual(["a"]);
		peer.send(items(hold, [["p", [], 1, 0, ["b"]]]));
		await delivered();
		expect(f.items.value).toEqual(["a", "b"]);
	});

	it("drops what arrives after its unfollow went, and what arrives before its next fresh start: no stale value, the link stays", async () => {
		const { peer, hold, errors, feed: f } = await feed();
		const watching = f.items.watch(context);
		await peer.next("follow");
		peer.send(items(hold, [["r", ["a"]]], 1));
		await (await watching).stop();
		expect(await peer.next("follow")).toEqual({ kind: "follow", hold, members: [], n: 2 });
		peer.send(items(hold, [["p", [], 1, 0, ["stale"]]]));
		await delivered();
		const again = f.items.watch(context);
		expect((await peer.next("follow")).n).toBe(3);
		peer.send(items(hold, [["p", [], 1, 0, ["older"]]]));
		peer.send(items(hold, [["r", ["x"]]], 3));
		expect((await again).value).toEqual(["x"]);
		expect(peer.closed).toBe(false);
		expect(failures(errors)).toEqual([]);
	});

	it("keeps none of a value its bound made before it followed the member", async () => {
		const { client, peer } = await rawProvider();
		const got = client.get(Feed, {}, context);
		const { hold } = await peer.next("hold");
		peer.send(boundWith(hold, ["unasked"], 0));
		const f = await got;
		const watching = f.items.watch(context);
		expect(await peer.next("follow")).toEqual({ kind: "follow", hold, members: [ITEMS], n: 1 });
		peer.send(items(hold, [["r", ["asked"]]], 1));
		expect((await watching).value).toEqual(["asked"]);
	});

	describe("the fence: what was made for an earlier follow is never another's start", () => {
		async function refollowed() {
			const fed = await feed();
			const { peer, feed: f } = fed;
			const first = withCancel(context);
			const ended = f.items.watch(first.context).catch(() => undefined);
			expect((await peer.next("follow")).n).toBe(1);
			first.cancel();
			await ended;
			expect(await peer.next("follow")).toMatchObject({ members: [], n: 2 });
			const again = f.items.watch(context);
			expect(await peer.next("follow")).toMatchObject({ members: [ITEMS], n: 3 });
			return { ...fed, again };
		}

		it("drops the first follow's fresh start that arrives after the third follow went", async () => {
			const { peer, hold, again } = await refollowed();
			peer.send(items(hold, [["r", ["first"]]], 1));
			await delivered();
			peer.send(items(hold, [["r", ["third"]]], 3));
			expect((await again).value).toEqual(["third"]);
		});

		it("drops a bound snapshot made after the first follow only", async () => {
			const { peer, hold, again } = await refollowed();
			peer.send(boundWith(hold, ["first"], 1));
			await delivered();
			peer.send(items(hold, [["r", ["third"]]], 3));
			expect((await again).value).toEqual(["third"]);
		});

		it("drops the first follow's fresh failure: the member still has no outcome, and the later watch opens", async () => {
			const { peer, hold, again, feed: f } = await refollowed();
			const error = wireError(new ChordError({ code: "unavailable", message: "old failure" }));
			sendState(peer, hold, { failed: [{ member: ITEMS, error }], fresh: [{ member: ITEMS, n: 1 }] });
			await delivered();
			expect(() => f.items.value).toThrow(expect.objectContaining({ code: "not_ready" }));
			peer.send(items(hold, [["r", ["third"]]], 3));
			expect((await again).value).toEqual(["third"]);
		});

		it("never shows a root replacement of the old stream still in flight when the member is followed again", async () => {
			const { peer, hold, feed: f } = await feed();
			const first = f.items.watch(context);
			await peer.next("follow");
			peer.send(items(hold, [["r", ["a"]]], 1));
			await (await first).stop();
			await peer.next("follow");
			const again = f.items.watch(context);
			await peer.next("follow");
			peer.send(items(hold, [["r", ["stale"]]]));
			await delivered();
			expect(() => f.items.value).toThrow("a followed member has a value only while something follows it");
			peer.send(items(hold, [["r", ["x"]]], 3));
			expect((await again).value).toEqual(["x"]);
		});
	});

	describe("an empty replica (none) is unseen, not an error", () => {
		it("a second reference sharing the hold before any value keeps it held: releasing the first sends no release", async () => {
			const { client, peer, feed: first } = await feed();
			const second = await client.get(Feed, {}, context);
			expect(second.state.value.kind).toBe("live");
			first.release();
			await delivered();
			expect(peer.kinds()).not.toContain("release");
			expect(second.title.value).toBe("t");
		});

		it("a loading while the first watch waits detaches and rebinds it: the next bound's value starts it", async () => {
			const { peer, hold, errors, feed: f } = await feed();
			const waiting = f.items.watch(context);
			expect((await peer.next("follow")).n).toBe(1);
			peer.send({ kind: "loading", hold });
			await delivered();
			expect(peer.closed).toBe(false);
			peer.send(boundWith(hold, ["five"], 1));
			expect((await waiting).value).toEqual(["five"]);
			expect(failures(errors)).toEqual([]);
		});

		it("a loading while the first watch waits, then a bound that has the member failed: the watch waits through the failure and opens at the next value", async () => {
			const { peer, hold, feed: f } = await feed();
			let didOpen = false;
			const waiting = f.items.watch(context).then((watch) => {
				didOpen = true;
				return watch;
			});
			await peer.next("follow");
			peer.send({ kind: "loading", hold });
			await delivered();
			const error = wireError(new ChordError({ code: "unavailable", message: "items failed" }));
			peer.send({
				kind: "bound",
				holds: [
					{
						hold,
						granted: [],
						members: [{ member: TITLE, value: jsonPart("t") }],
						failed: [{ member: ITEMS, error }],
						follows: 1,
					},
				],
			});
			await delivered();
			expect(didOpen).toBe(false);
			expect(() => f.items.value).toThrow("items failed");
			peer.send(items(hold, [["r", ["six"]]]));
			expect((await waiting).value).toEqual(["six"]);
		});
	});

	it("keeps no last value of a failed member once nothing follows it: its next watch waits for the next value", async () => {
		const { peer, hold, feed: f } = await feed();
		const watching = f.items.watch(context);
		await peer.next("follow");
		peer.send(items(hold, [["r", ["a"]]], 1));
		const watch = await watching;
		const error = wireError(new ChordError({ code: "unavailable", message: "items failed" }));
		sendState(peer, hold, { failed: [{ member: ITEMS, error }] });
		await delivered();
		peer.send({ kind: "loading", hold });
		await delivered();
		await watch.stop();
		await peer.next("follow");
		let didOpen = false;
		const again = f.items.watch(context).then((next) => {
			didOpen = true;
			return next;
		});
		const { n } = await peer.next("follow");
		await delivered();
		expect(didOpen).toBe(false);
		expect(() => f.items.value).toThrow("items failed");
		peer.send(boundWith(hold, ["b"], n));
		expect((await again).value).toEqual(["b"]);
	});

	it("a released reference that watched drops its follows: the other reference's hold sends follow []", async () => {
		const { client, peer, feed: watching } = await feed();
		const other = await client.get(Feed, {}, context);
		const watch = watching.items.watch(context).catch(() => undefined);
		await peer.next("follow");
		watching.release();
		expect(await peer.next("follow")).toMatchObject({ members: [], n: 2 });
		await watch;
		expect(other.state.value.kind).toBe("live");
	});

	it("inflates no deflated part of a member it does not follow: neither a late state nor a late bound", async () => {
		const { telemetry, counts } = await metered();
		const { peer, hold, feed: f } = await feed({ telemetry });
		const watching = f.items.watch(context);
		await peer.next("follow");
		peer.send(items(hold, [["r", ["a"]]], 1));
		await (await watching).stop();
		await peer.next("follow");
		const deflated = (value: unknown) =>
			new DeflatedPart(nodeCompression.deflate(new TextEncoder().encode(JSON.stringify(value))));
		sendState(peer, hold, { members: [{ member: ITEMS, ops: deflated([["r", ["late"]]]) }] });
		peer.send({
			kind: "bound",
			holds: [
				{
					hold,
					granted: [],
					members: [
						{ member: ITEMS, value: deflated(["late"]) },
						{ member: TITLE, value: jsonPart("t") },
					],
					failed: [],
					follows: 1,
				},
			],
		});
		await peer.next("ack");
		await peer.next("ack");
		expect(counts()["chord.link.inflates"] ?? 0).toBe(0);
		expect(() => f.items.value).toThrow("a followed member has a value only while something follows it");
	});

	it("costs O(members) to take a wide entry of fresh starts: its inspections grow with the members, not their square", async () => {
		const inspections = async (width: number): Promise<number> => {
			const names = Array.from({ length: width }, (_, at) => `m${String(at).padStart(3, "0")}`);
			const Wide = remote(`app.wide${width}`, {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: Object.fromEntries(names.map((name) => [name, whileFollowed(int())])),
			});
			const { client, peer } = await rawProvider();
			const got = client.get(Wide, {}, context);
			const { hold } = await peer.next("hold");
			peer.send({ kind: "bound", holds: [{ hold, granted: [], members: [], failed: [] }] });
			const wide = await got;
			const watching = Promise.all(names.map((name) => must(wide[name], name).watch(context)));
			const { members, n } = await peer.next("follow");
			let reads = 0;
			const prepare = RemoteObject.prototype.prepare;
			RemoteObject.prototype.prepare = function (entry, link) {
				const fresh = entry.fresh.map(({ member, n: number }) => ({
					n: number,
					get member() {
						reads++;
						return member;
					},
				}));
				return prepare.call(this, { ...entry, fresh }, link);
			};
			try {
				sendState(peer, hold, {
					members: members.map((member) => ({ member, ops: jsonPart([["r", member]]) })),
					fresh: members.map((member) => ({ member, n })),
				});
				await delivered();
			} finally {
				RemoteObject.prototype.prepare = prepare;
			}
			expect((await watching).map((watch) => watch.value)).toEqual(members);
			await client.close(context);
			return reads;
		};
		const narrow = await inspections(48);
		const wide = await inspections(96);
		expect(wide, `${narrow} inspections at 48 members, ${wide} at 96`).toBeLessThanOrEqual(2 * narrow);
	});

	it("names what its references follow in each hold: a re-hold on a new link asks for it again", async () => {
		const { client, peer, hold, feed: f } = await feed();
		const watching = f.items.watch(context);
		await peer.next("follow");
		peer.send(items(hold, [["r", ["a"]]], 1));
		await watching;
		peer.close();
		await transported();
		const again = await rawParent(client);
		const rehold = await again.next("hold");
		expect(rehold.follows).toEqual({ members: [ITEMS], n: 1 });
	});
});
