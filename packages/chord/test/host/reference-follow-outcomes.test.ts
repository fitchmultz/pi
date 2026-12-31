// Pending follows, their first outcomes, and their behavior across failure and reload.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { evolve, int, local, method, obj, remote, str, whileFollowed } from "../../src/contracts/index.ts";
import { broken, ChordError } from "../../src/data/index.ts";
import { allow, defineFacet, deny, type Host, type Reference, type Self } from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { Hold } from "../../src/remote/hold.ts";
import { Replica } from "../../src/remote/replica.ts";
import { constant } from "../../src/state/index.ts";
import { FirstOutcomes, type Source } from "../../src/state/internal.ts";
import type { WatchHandle } from "../../src/watch.ts";
import {
	deferred,
	expectCollected,
	failLive,
	instancesOf,
	loaded,
	must,
	patchMethod,
	rawProvider,
	Server,
	type TestPrincipal,
	transported,
	until,
} from "../support.ts";
import { Board, Store as FollowedStore, followedWorld, serveFollowed } from "./fixtures/followed.ts";
import { holdReferenceReads } from "./fixtures/reference.ts";

const chordObjects = instancesOf(ChordObject, "attempt");

describe("a hold's declared follow set (ERNDL-1476)", () => {
	// Astra, round 3, must 1: the provider's hold waited on the follow set it had, not the one its consumer follows now.
	it.each(["the declared holder released", "a reconnect", "a reload"])(
		"a pending hold waits for what its consumer follows now: %s while the list has no outcome",
		async (mode) => {
			const w = await followedWorld();
			const keep = await (await w.client("reader")).host.get(Board, { board: "a" }, context);
			const c = await w.client("reader");
			const read = holdReferenceReads("first");
			try {
				const declared = c.host.hold(Board, { board: "a" }, context, { follow: ["list"] });
				const plain = c.host.hold(Board, { board: "a" }, context);
				await read.entered;
				await transported();
				expect(declared.state.value.kind).toBe("loading");
				expect(c.received).not.toContain("bound");
				let seen: unknown;
				if (mode === "the declared holder released") {
					declared.release();
					await transported();
					// Its `follow([])` lets the shared hold bind: the plain holder needs nothing of the read still held back.
					seen = plain.state.value.kind === "live" ? plain.title.value : plain.state.value.kind;
				} else if (mode === "a reconnect") {
					c.drop();
					await transported();
					declared.release();
					c.reconnect();
					await until(() => plain.state.value.kind === "live");
					seen = plain.title.value;
				} else {
					const reloaded = w.server.reload(
						[{ name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)) }],
						context,
					);
					read.letGo();
					await reloaded;
					await until(() => declared.state.value.kind === "live");
					seen = declared.list.value.rows;
					declared.release();
				}
				expect(seen).toEqual(mode === "a reload" ? [] : "a");
				plain.release();
			} finally {
				read.letGo();
				await transported();
				keep.release();
				await w.close();
			}
		},
	);

	// Astra, round 3, must 2: during a restart to a new base the wait read the old instance's grants with the new
	// contract.
	it("a reload to a new base mid-wait reads the instance the hold would bind: the holder fails as unfit", async () => {
		const w = await followedWorld();
		const followed = { name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)) };
		const V1 = remote("test.generation", {
			version: 1,
			params: { board: str() },
			hostAddress: () => Server(),
			state: { size: whileFollowed(int()) },
		});
		const V2 = remote("test.generation", {
			version: 2,
			params: { board: str() },
			hostAddress: () => Server(),
			state: { size: whileFollowed(int()) },
		});
		const old = {
			name: "@test/generation",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(V1, ({ board }, _principal, self) => ({
					size: self.count(self.get(FollowedStore, {}).notes.of, { board }),
				})),
			),
		};
		const next = {
			name: "@test/generation",
			facet: defineFacet<TestPrincipal>((h) => h.serve(V2, () => ({ size: constant(9) }))),
		};
		const errors: unknown[] = [];
		// A throw out of the provider's notification is recorded, so the host still tears down.
		patchMethod(
			Hold.prototype,
			"moved",
			(moved) =>
				function (this: Hold) {
					try {
						moved.call(this);
					} catch (error) {
						errors.push(error);
					}
				},
		);
		let read: ReturnType<typeof holdReferenceReads> | undefined;
		try {
			await w.server.reload([followed, old], context);
			const prior = await (await w.client("reader")).host.get(V1, { board: "a" }, context);
			const c = await w.client("reader");
			read = holdReferenceReads("first");
			const pending = c.host.hold(V1, { board: "a" }, context, { follow: ["size"] });
			await read.entered;
			expect(pending.state.value.kind).toBe("loading");
			await w.server.reload([followed, next], context);
			read.letGo();
			await transported();
			expect(errors).toEqual([]);
			pending.release();
			prior.release();
		} finally {
			read?.letGo();
			await transported();
			await w.close();
		}
	});

	// Astra, round 3, should 3: a denial dropped the binding and kept the replica a joiner had waited for.
	it("a denial keeps the replica a joiner waited for as a last value: collected once its last holder goes (GC)", async () => {
		const { client, peer } = await rawProvider();
		const Rows = remote("test.denied-wait", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { rows: whileFollowed(int()) },
		});
		const plain = client.hold(Rows, {}, context);
		const { hold } = await peer.next("hold");
		peer.send({ kind: "bound", holds: [{ hold, granted: [], members: [], failed: [] }] });
		await until(() => plain.state.value.kind === "live");
		let waited: WeakRef<Replica> | undefined;
		patchMethod(
			FirstOutcomes.prototype,
			"has",
			(has) =>
				function (this: FirstOutcomes, source) {
					const answer = has.call(this, source);
					if (!answer && source instanceof Replica) {
						waited = new WeakRef(source);
					}
					return answer;
				},
		);
		try {
			const joiner = client.hold(Rows, {}, context, { follow: ["rows"] });
			expect(joiner.state.value.kind).toBe("loading");
			await peer.next("follow");
			const error = { kind: "chord", error: { code: "forbidden", message: "no access" } } as const;
			peer.send({ kind: "failed", hold, cause: { kind: "denied", error } });
			await until(() => plain.state.value.kind === "failed");
			joiner.release();
			await transported();
			expect(waited).toBeDefined();
			// The denied binding keeps its replicas as last values, as any failed one: they go with its last holder.
			plain.release();
			await expectCollected(must(waited));
		} finally {
			plain.release();
			await client.close(context);
		}
	});

	it("a getter whose member never has an outcome rejects unavailable and lets go of its wire hold", async () => {
		const w = await followedWorld();
		const keep = await (await w.client("reader")).host.get(Board, { board: "a" }, context);
		const c = await w.client("reader");
		const read = holdReferenceReads("first");
		try {
			const got = c.host
				.get(Board, { board: "a" }, context, { follow: ["list"], readyTimeout: 150 })
				.catch((error: unknown) => error);
			await read.entered;
			const failure = await got;
			expect(failure).toMatchObject({ code: "unavailable" });
			expect(failure).toHaveProperty("message", expect.stringMatching(/did not become live/));
			await transported();
			expect(c.sent).toContain("release");
			expect(c.received).not.toContain("bound");
		} finally {
			read.letGo();
			await transported();
			keep.release();
			await w.close();
		}
	});

	const Scoped = local("test.scope", {
		version: 1,
		params: { board: str() },
		members: { n: whileFollowed(int()), count: whileFollowed(int()) },
	});

	// Astra, round 4, should 3: another holder's first outcome made a hydrated holder forget its scope and recompute.
	it("another holder's first outcome recomputes nothing for a holder hydrated on the same instance", async () => {
		const w = await followedWorld();
		const followed = { name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)) };
		let runs = 0;
		let set!: (n: number) => void;
		const scoped = {
			name: "@test/scope",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(Scoped, ({ board }, self) => {
					const a = self.writable(0);
					set = (n) => a.set(n);
					return {
						n: self.derive([a], ([value]) => {
							runs += 1;
							return value;
						}),
						count: self.count(self.get(FollowedStore, {}).notes.of, { board }),
					};
				}),
			),
		};
		let reads: ReturnType<typeof holdReferenceReads> | undefined;
		try {
			await w.server.reload([followed, scoped], context);
			const first = await w.server.get(Scoped, { board: "a" }, context, { follow: ["n"] });
			expect(first.n.value).toBe(0);
			reads = holdReferenceReads("all");
			const later = w.server.hold(Scoped, { board: "a" }, context, { follow: ["count"] });
			await reads.entered;
			expect([later.state.value.kind, first.state.value.kind]).toEqual(["loading", "live"]);
			const before = runs;
			set(1);
			reads.letGo();
			await until(() => later.state.value.kind === "live");
			await transported();
			expect(runs - before).toBe(0);
			expect([first.n.value, later.count.value]).toEqual([1, 0]);
			first.release();
			later.release();
		} finally {
			reads?.letGo();
			await w.close();
		}
	});

	const Counting = local("test.failed-successor", {
		version: 1,
		params: { board: str() },
		members: { count: whileFollowed(int()) },
	});

	// Astra, round 4, should 4: a successor that failed left the detached instance's wait holding its source.
	it("an instance's first-outcome waits end when it detaches, also when its successor fails (GC)", async () => {
		const w = await followedWorld();
		const followed = { name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)) };
		const old = {
			name: "@test/obsolete",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(Counting, ({ board }, self) => ({
					count: self.count(self.get(FollowedStore, {}).notes.of, { board }),
				})),
			),
		};
		const next = {
			name: "@test/obsolete",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(Counting, (_params, self) => {
					self.open(
						async () => {
							throw broken(new Error("cannot open"));
						},
						() => {},
					);
					return { count: constant(2) };
				}),
			),
		};
		let waited: WeakRef<object> | undefined;
		let reads: ReturnType<typeof holdReferenceReads> | undefined;
		try {
			await w.server.reload([followed, old], context);
			const keep = await w.server.get(Counting, { board: "a" }, context);
			reads = holdReferenceReads("all");
			patchMethod(
				FirstOutcomes.prototype,
				"has",
				(has) =>
					function (this: FirstOutcomes, source) {
						const answer = has.call(this, source);
						if (!answer) {
							waited = new WeakRef(source);
						}
						return answer;
					},
			);
			const pending = w.server.hold(Counting, { board: "a" }, context, { follow: ["count"] });
			await reads.entered;
			expect([pending.state.value.kind, waited !== undefined]).toEqual(["loading", true]);
			await w.server.reload([followed, next], context);
			reads.letGo();
			await until(() => pending.state.value.kind === "failed");
			await transported();
			// Both holders still mounted: the old instance's source goes with the instance.
			await expectCollected(must(waited));
			pending.release();
			keep.release();
		} finally {
			reads?.letGo();
			await transported();
			await w.close();
		}
	});

	// Astra, round 4, must 2: a detached reference lost the last value of a declared member nobody had read.
	it.each(["unread", "read"])(
		"a detached reference keeps the last value of a member its hold declared: %s",
		async (mode) => {
			const Last = local("test.last", {
				version: 1,
				params: { a: str() },
				members: { n: whileFollowed(int()), plain: int() },
			});
			const { host } = await loaded((h) => h.serve(Last, () => ({ n: constant(7), plain: constant(4) })));
			try {
				const ref = await host.get(Last, { a: "a" }, context, { follow: ["n"] });
				const before = mode === "read" ? ref.n.value : undefined;
				await host.reload([], context);
				await until(() => ref.state.value.kind === "failed");
				expect([before, ref.plain.value, ref.n.value]).toEqual([mode === "read" ? 7 : undefined, 4, 7]);
				ref.release();
			} finally {
				await host.close(context);
			}
		},
	);

	// Astra, round 5, should 1 (and round 4's restart cases): the one detach point ends an instance's waits on any path.
	it.each(["a denial", "a readmission", "a live failure"])(
		"an instance's first-outcome waits end at its detach, both holders mounted: %s",
		async (mode) => {
			const Life = remote("test.life", {
				version: 1,
				params: { board: str() },
				hostAddress: () => Server(),
				admission: obj({ who: str() }),
				state: { count: whileFollowed(int()) },
			});
			const Policy = local("test.policy", { version: 1, params: {}, members: { who: str(), set: method(str()) } });
			const w = await followedWorld();
			const followed = {
				name: "@test/followed",
				facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)),
			};
			let selfOf: WeakRef<Self> | undefined;
			const life = {
				name: "@test/life",
				facet: defineFacet<TestPrincipal>((h) => {
					h.serve(Policy, (_params, self) => {
						const who = self.writable("x");
						return {
							who: self.derive([who], ([value]) => value),
							set: async (value) => {
								who.set(value);
								return null;
							},
						};
					});
					h.serve(
						Life,
						({ board }, _principal, { who }, self) => {
							selfOf = new WeakRef(self);
							return {
								count: who === "x" ? self.count(self.get(FollowedStore, {}).notes.of, { board }) : constant(9),
							};
						},
						{
							admit: (_params, _principal, self) =>
								self.derive([self.get(Policy, {}).who], ([who]) =>
									who === "no" ? deny("closed") : allow({ who }),
								),
						},
					);
				}),
			};
			let waited: WeakRef<Source> | undefined;
			let reads: ReturnType<typeof holdReferenceReads> | undefined;
			try {
				await w.server.reload([followed, life], context);
				const policy = await w.server.get(Policy, {}, context);
				const keep = await w.server.get(Life, { board: "a" }, context);
				reads = holdReferenceReads("all");
				patchMethod(
					FirstOutcomes.prototype,
					"has",
					(has) =>
						function (this: FirstOutcomes, source) {
							const answer = has.call(this, source);
							if (!answer && waited === undefined) {
								waited = new WeakRef(source);
							}
							return answer;
						},
				);
				const pending = w.server.hold(Life, { board: "a" }, context, { follow: ["count"] });
				await reads.entered;
				expect([pending.state.value.kind, waited !== undefined]).toEqual(["loading", true]);
				if (mode === "a live failure") {
					failLive(
						chordObjects,
						must(must(selfOf).deref()),
						new ChordError({ code: "unavailable", message: "boom" }),
					);
				} else {
					await policy.set(mode === "a denial" ? "no" : "y", context);
				}
				if (mode === "a live failure") {
					// A failed attempt's admission stays watched for a recovery (it keeps its members): the wait itself ends,
					// at the detach, while the read it waited for is still held back (no outcome ended it).
					await until(() => (must(waited).deref()?.dependents.size ?? 0) === 0);
				}
				reads.letGo();
				await until(() => pending.state.value.kind === (mode === "a readmission" ? "live" : "failed"));
				const state = pending.state.value;
				expect(state.kind === "live" ? pending.count.value : undefined).toBe(
					mode === "a readmission" ? 9 : undefined,
				);
				const cause = { "a denial": "denied", "a readmission": undefined, "a live failure": "broken" }[mode];
				expect(state.kind === "failed" ? state.cause.kind : undefined).toBe(cause);
				if (mode !== "a live failure") {
					await expectCollected(must(waited));
				}
				pending.release();
				keep.release();
				policy.release();
			} finally {
				reads?.letGo();
				await transported();
				await w.close();
			}
		},
	);

	// Astra, round 5, should 2: one live failure reached a waiting consumer as two or three identical `failed` frames.
	it("one live failure reaches a pending hold and a bound one once each", async () => {
		const Failing = remote("test.failure-frames", {
			version: 1,
			params: { board: str() },
			hostAddress: () => Server(),
			state: { count: whileFollowed(int()) },
		});
		const w = await followedWorld();
		const followed = { name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)) };
		let selfOf: WeakRef<Self> | undefined;
		const failing = {
			name: "@test/failure",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(Failing, ({ board }, _principal, self) => {
					selfOf = new WeakRef(self);
					return { count: self.count(self.get(FollowedStore, {}).notes.of, { board }) };
				}),
			),
		};
		let reads: ReturnType<typeof holdReferenceReads> | undefined;
		try {
			await w.server.reload([followed, failing], context);
			const [one, two] = [await w.client("reader"), await w.client("reader")];
			const keep = await one.host.get(Failing, { board: "a" }, context);
			reads = holdReferenceReads("all");
			const pending = two.host.hold(Failing, { board: "a" }, context, { follow: ["count"] });
			await reads.entered;
			expect(pending.state.value.kind).toBe("loading");
			failLive(chordObjects, must(must(selfOf).deref()), new ChordError({ code: "unavailable", message: "boom" }));
			reads.letGo();
			await until(() => pending.state.value.kind === "failed");
			await transported();
			expect([one.received, two.received].map((kinds) => kinds.filter((kind) => kind === "failed").length)).toEqual([
				1, 1,
			]);
			pending.release();
			keep.release();
		} finally {
			reads?.letGo();
			await transported();
			await w.close();
		}
	});

	// Opus, round 6, nit 13: main's path, no declared follow: a v1 hold pending on its implied member gets one `failed`.
	it("one live failure reaches a hold pending on an older version's implied member once", async () => {
		const V1 = remote("test.implied-failure", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { n: int() },
		});
		const V2 = evolve(V1, (e) => e.state("n", whileFollowed(int())));
		const w = await followedWorld();
		const followed = { name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)) };
		let selfOf: WeakRef<Self> | undefined;
		const now = {
			name: "@test/implied-failure",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(
					V2,
					(_params, _principal, self) => {
						selfOf = new WeakRef(self);
						return { n: self.count(self.get(FollowedStore, {}).notes.of, { board: "a" }) };
					},
					{ accepts: { 1: { state: { n: (count) => count } } } },
				),
			),
		};
		let reads: ReturnType<typeof holdReferenceReads> | undefined;
		try {
			await w.server.reload([followed, now], context);
			const [one, two] = [await w.client("reader"), await w.client("reader")];
			const keep = await one.host.get(V2, {}, context);
			reads = holdReferenceReads("all");
			const pending = two.host.hold(V1, {}, context);
			await reads.entered;
			expect(pending.state.value.kind).toBe("loading");
			failLive(chordObjects, must(must(selfOf).deref()), new ChordError({ code: "unavailable", message: "boom" }));
			reads.letGo();
			await until(() => pending.state.value.kind === "failed");
			await transported();
			expect(two.received.filter((kind) => kind === "failed")).toHaveLength(1);
			pending.release();
			keep.release();
		} finally {
			reads?.letGo();
			await transported();
			await w.close();
		}
	});
	const Draining = remote("test.drain", {
		version: 1,
		params: { board: str() },
		hostAddress: () => Server(),
		state: { a: whileFollowed(int()), b: whileFollowed(int()) },
		methods: { busy: method() },
	});
	// Its replacement at the same version: index 1 is `b` to the old instance's holds, `c` to the new contract.
	const Replacing = remote("test.drain", {
		version: 1,
		params: { board: str() },
		hostAddress: () => Server(),
		state: { a: whileFollowed(int()), c: whileFollowed(int()) },
		methods: { busy: method() },
	});

	/** A server serving `Draining` whose `busy` runs until `finish`; its replacement; two clients of one reader. */
	async function draining() {
		const w = await followedWorld();
		const followed = { name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)) };
		const finish = Promise.withResolvers<null>();
		const called = deferred();
		const old = {
			name: "@test/drain",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(Draining, ({ board }, _principal, self) => ({
					a: self.count(self.get(FollowedStore, {}).notes.of, { board }),
					b: constant(7),
					busy: () => {
						called.resolve();
						return finish.promise;
					},
				})),
			),
		};
		const next = {
			name: "@test/drain",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(Replacing, () => ({ a: constant(1), c: constant(2), busy: async () => null })),
			),
		};
		await w.server.reload([followed, old], context);
		const [one, two] = [await w.client("reader"), await w.client("reader")];
		// A call keeps the old instance draining (open) after the reload until it finishes.
		const keep = await one.host.get(Draining, { board: "a" }, context);
		const busy = keep.busy(context);
		await called.promise;
		const replace = () => w.server.reload([followed, next], context);
		const close = async () => {
			finish.resolve(null);
			await busy;
			keep.release();
			await transported();
			await w.close();
		};
		return { two, replace, finish, close };
	}

	// Astra, round 4, must 1: a follow on a draining instance's pending hold was read off the replacement's contract.
	it("a follow reaching a pending hold on a draining instance names members by that instance's contract", async () => {
		const d = await draining();
		const reads = holdReferenceReads("all");
		try {
			const first = d.two.host.hold(Draining, { board: "a" }, context, { follow: ["a"] });
			await reads.entered;
			expect(first.state.value.kind).toBe("loading");
			const reloading = d.replace();
			await transported();
			const b = d.two.host.hold(Draining, { board: "a" }, context, { follow: ["b"] });
			first.release();
			await until(() => b.state.value.kind === "live");
			expect(b.b.value).toBe(7);
			b.release();
			reads.letGo();
			d.finish.resolve(null);
			await reloading;
		} finally {
			reads.letGo();
			await d.close();
		}
	});

	// The same reading on main's path (no declared follow): a watch on a hold bound to a draining instance.
	it("a follow reaching a bound hold on a draining instance names its members by that instance's contract", async () => {
		const d = await draining();
		try {
			const plain = await d.two.host.get(Draining, { board: "a" }, context);
			const reloading = d.replace();
			await transported();
			const watch = await plain.b.watch(context);
			expect(watch.value).toBe(7);
			await watch.stop();
			plain.release();
			d.finish.resolve(null);
			await reloading;
		} finally {
			await d.close();
		}
	});

	// Astra, round 5, must 1: a replacement's consumer arriving during the drain was read off the draining old instance.
	it.each(["its hold", "a joiner's follow", "a new base"])(
		"a consumer of the replacement arriving during a drain names its members by the replacement: %s",
		async (mode) => {
			const Old = remote("test.drain2", {
				version: 1,
				params: { board: str() },
				hostAddress: () => Server(),
				state: { a: whileFollowed(int()), b: whileFollowed(int()) },
				methods: { busy: method() },
			});
			const Next = remote("test.drain2", {
				version: mode === "a new base" ? 2 : 1,
				params: { board: str() },
				hostAddress: () => Server(),
				state: { a: whileFollowed(int()), c: whileFollowed(int()) },
				methods: { busy: method() },
			});
			const w = await followedWorld();
			const finish = Promise.withResolvers<null>();
			const called = deferred();
			const old = {
				name: "@test/drain2",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Old, () => ({
						a: constant(3),
						b: constant(7),
						busy: () => {
							called.resolve();
							return finish.promise;
						},
					})),
				),
			};
			const next = {
				name: "@test/drain2",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Next, () => ({ a: constant(1), c: constant(2), busy: async () => null })),
				),
			};
			try {
				await w.server.reload([old], context);
				const [one, two] = [await w.client("reader"), await w.client("reader")];
				const keep = await one.host.get(Old, { board: "a" }, context);
				const busy = keep.busy(context);
				await called.promise;
				// The old instance drains its call: the replacement isn't live yet.
				const reloading = w.server.reload([next], context);
				await transported();
				const plain = mode === "a joiner's follow" ? two.host.hold(Next, { board: "a" }, context) : undefined;
				if (plain !== undefined) {
					await transported();
				}
				const ref = two.host.hold(Next, { board: "a" }, context, { follow: ["c"] });
				await transported();
				expect(ref.state.value.kind).toBe("loading");
				expect(two.sent).toContain(mode === "a joiner's follow" ? "follow" : "hold");
				finish.resolve(null);
				await busy;
				await reloading;
				await until(() => ref.state.value.kind === "live");
				expect(ref.c.value).toBe(2);
				ref.release();
				plain?.release();
				keep.release();
			} finally {
				finish.resolve(null);
				await transported();
				await w.close();
			}
		},
	);

	/** v1 of a counter whose v2 serves v1 through a mapping (`n * 10`), with a method a test keeps running. */
	const Rolled = remote("test.downgrade", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { n: whileFollowed(int()) },
		methods: { busy: method() },
	});
	const RolledV2 = evolve(Rolled, (e) => e.state("n", whileFollowed(int())));

	/**
	 * The second client's reads of `Rolled` while v2's instance drains a call and a rollback to v1 waits for it: v2 (`n`
	 * 7, v1 read as 70) is replaced by v1 (`n` 3). `declared`: the first client holds with `{ follow: ["n"] }`, else it
	 * watches `n`.
	 */
	async function rolledBack(declared: boolean, read: (two: Host<TestPrincipal>) => Promise<Reference<typeof Rolled>>) {
		const w = await followedWorld();
		const finish = Promise.withResolvers<null>();
		const called = deferred();
		const newer = {
			name: "@test/downgrade",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(
					RolledV2,
					() => ({
						n: constant(7),
						busy: () => {
							called.resolve();
							return finish.promise;
						},
					}),
					{ accepts: { 1: { state: { n: (raw) => raw * 10 } } } },
				),
			),
		};
		const older = {
			name: "@test/downgrade",
			facet: defineFacet<TestPrincipal>((h) => h.serve(Rolled, () => ({ n: constant(3), busy: async () => null }))),
		};
		try {
			await w.server.reload([newer], context);
			const [one, two] = [await w.client("reader"), await w.client("reader")];
			const keep = await one.host.get(Rolled, {}, context, declared ? { follow: ["n"] } : {});
			const watched = declared ? undefined : await keep.n.watch(context);
			await until(() => keep.n.value === 70);
			const busy = keep.busy(context);
			await called.promise;
			const reloading = w.server.reload([older], context);
			await transported();
			const ref = await read(two.host);
			await until(() => ref.state.value.kind === "live");
			const during = ref.n.value;
			finish.resolve(null);
			await busy;
			await reloading;
			await until(() => ref.n.value === 3);
			ref.release();
			await watched?.stop();
			keep.release();
			return during;
		} finally {
			finish.resolve(null);
			await transported();
			await w.close();
		}
	}

	// Astra, round 6, must 1: a hold on the draining instance emitted its raw member, skipping its consumer's mapping.
	it.each(["its hold", "a joiner's follow"])(
		"a hold on a draining instance reads it through that instance's mapping for its version: %s",
		async (mode) => {
			const during = await rolledBack(true, async (two) => {
				if (mode === "a joiner's follow") {
					await two.get(Rolled, {}, context);
				}
				return two.hold(Rolled, {}, context, { follow: ["n"] });
			});
			expect(during).toBe(70);
		},
	);

	// The same on main's path, no declared follow: a plain watch reaching a hold bound to the draining instance.
	it("a watch through a hold on a draining instance reads that instance's mapping (no declared follow)", async () => {
		let watch: WatchHandle<number> | undefined;
		const during = await rolledBack(false, async (two) => {
			const plain = await two.get(Rolled, {}, context);
			watch = await plain.n.watch(context);
			return plain;
		});
		await watch?.stop();
		expect(during).toBe(70);
	});

	const Paused = remote("test.demand-drain", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { n: whileFollowed(int()) },
		methods: { busy: method() },
	});

	/** `ref.n`'s value now, or `undefined` while it has none. */
	const valueNow = (ref: { readonly n: { readonly value: number } }): number | undefined => {
		try {
			return ref.n.value;
		} catch {
			return undefined;
		}
	};

	// Outside the common case (round 6's must 2 moved to ERNDL-1490): a holder bound to a draining instance binds as
	// without a follow set, and its declared member, followed through the reference, runs there and comes by its own
	// start.
	it.each(["over a link", "on the object's host"])(
		"a declared member of a holder bound to a draining instance comes by its own start, before the drain ends (%s)",
		async (mode) => {
			const w = await followedWorld();
			const followed = {
				name: "@test/followed",
				facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)),
			};
			const finish = Promise.withResolvers<null>();
			const called = deferred();
			const prior = {
				name: "@test/works",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Paused, (_params, _principal, self) => ({
						n: self.count(self.get(FollowedStore, {}).notes.of, { board: "a" }),
						busy: () => {
							called.resolve();
							return finish.promise;
						},
					})),
				),
			};
			const next = {
				name: "@test/works",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Paused, () => ({ n: constant(3), busy: async () => null })),
				),
			};
			try {
				await w.server.reload([followed, prior], context);
				const [one, two] = [await w.client("reader"), await w.client("reader")];
				const [first, second] = mode === "over a link" ? [one.host, two.host] : [w.server, w.server];
				// The plain holder keeps the count paused (it reads nothing).
				const keep = await first.get(Paused, {}, context);
				const busy = keep.busy(context);
				await called.promise;
				const reloading = w.server.reload([followed, next], context);
				await transported();
				const before = w.runs();
				const ref = await second.get(Paused, {}, context, { follow: ["n"] });
				await until(() => valueNow(ref) === 0);
				expect(w.runs() - before).toBe(1);
				ref.release();
				finish.resolve(null);
				await busy;
				await reloading;
				keep.release();
			} finally {
				finish.resolve(null);
				await transported();
				await w.close();
			}
		},
	);

	// Outside the common case (round 6's must 3 moved to ERNDL-1490): a holder of an older version binds as without a
	// follow set; its declared member, followed through the reference, runs through the mapping and comes by its own
	// start.
	it.each([
		["over a link", "removed"],
		["on the object's host", "removed"],
		["over a link", "kept"],
		["on the object's host", "kept"],
	])(
		"a declared member of an older version comes through its mapping by its own start: %s, %s since",
		async (mode, shape) => {
			const V1 = remote("test.removed", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: { n: whileFollowed(int()) },
			});
			const Removed = evolve(V1, (e) => e.removeState("n").addState("count", whileFollowed(int())));
			const Kept = evolve(V1, (e) => e.state("n", whileFollowed(int())));
			const w = await followedWorld();
			const followed = {
				name: "@test/followed",
				facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)),
			};
			const count = (self: Self) => self.count(self.get(FollowedStore, {}).notes.of, { board: "a" });
			const now = {
				name: "@test/now",
				facet: defineFacet<TestPrincipal>((h) => {
					if (shape === "removed") {
						h.serve(Removed, (_params, _principal, self) => ({ count: count(self) }), {
							accepts: { 1: { state: { n: (state) => state.count } } },
						});
					} else {
						h.serve(Kept, (_params, _principal, self) => ({ n: count(self) }), {
							accepts: { 1: { state: { n: (n) => n } } },
						});
					}
				}),
			};
			let reads: ReturnType<typeof holdReferenceReads> | undefined;
			try {
				await w.server.reload([followed, now], context);
				const [one, two] = [await w.client("reader"), await w.client("reader")];
				const [first, second] = mode === "over a link" ? [one.host, two.host] : [w.server, w.server];
				const keep =
					shape === "removed" ? await first.get(Removed, {}, context) : await first.get(Kept, {}, context);
				reads = holdReferenceReads("all");
				const ref = second.hold(V1, {}, context, { follow: ["n"] });
				// Its mapping's input runs for it, though nothing waits for it: on the object's host the reference is live at
				// once, over a link the provider's `bound` goes at once (the consumer's reference waits for the member's start).
				await reads.entered;
				await transported();
				const bound =
					mode === "over a link" ? two.received.filter((kind) => kind === "bound").length : ref.state.value.kind;
				expect(bound).toBe(mode === "over a link" ? 1 : "live");
				reads.letGo();
				await until(() => ref.state.value.kind === "live" && valueNow(ref) === 0);
				ref.release();
				keep.release();
			} finally {
				reads?.letGo();
				await transported();
				await w.close();
			}
		},
	);

	// Astra, round 8, must 1: the reference checked its hydration against the caller's array, which a next hold changed.
	it.each(["over a link", "on the object's host"])(
		"reusing a mutable follow array for the next hold cannot change what an outstanding hold waits for (%s)",
		async (mode) => {
			const Fixed = remote("test.fixed-follows", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: { n: whileFollowed(int()), badge: whileFollowed(int()) },
			});
			const w = await followedWorld();
			const followed = {
				name: "@test/followed",
				facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, w.probe)),
			};
			const fixed = {
				name: "@test/fixed",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Fixed, (_params, _principal, self) => ({
						n: self.count(self.get(FollowedStore, {}).notes.of, { board: "a" }),
						badge: constant(7),
					})),
				),
			};
			let reads: ReturnType<typeof holdReferenceReads> | undefined;
			try {
				await w.server.reload([followed, fixed], context);
				const reader = await w.client("reader");
				const host = mode === "over a link" ? reader.host : w.server;
				const keep = await host.get(Fixed, {}, context);
				reads = holdReferenceReads("all");
				const names: ("n" | "badge")[] = ["n"];
				const pending = host.hold(Fixed, {}, context, { follow: names });
				await reads.entered;
				expect(pending.state.value.kind).toBe("loading");
				names[0] = "badge";
				const other = host.hold(Fixed, {}, context, { follow: names });
				await transported();
				expect([pending.state.value.kind, valueNow(pending)]).toEqual(["loading", undefined]);
				reads.letGo();
				await until(() => pending.state.value.kind === "live" && valueNow(pending) === 0);
				expect(other.badge.value).toBe(7);
				other.release();
				pending.release();
				keep.release();
			} finally {
				reads?.letGo();
				await transported();
				await w.close();
			}
		},
	);
});
