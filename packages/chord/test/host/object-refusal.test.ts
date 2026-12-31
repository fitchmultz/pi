// Version and member refusals, access grants, and rebinding across reloads.

import { describe, expect, it, vi } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { bool, evolve, int, local, method, obj, queries, remote, str } from "../../src/contracts/index.ts";
import { broken } from "../../src/data/index.ts";
import {
	type AdmitSelf,
	allow,
	type Ctx,
	createHost,
	defineFacet,
	deny,
	type FacetHost,
	type FollowObserver,
	type HostError,
	type Reference,
	type RefState,
	type StoreSelf,
} from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import { constant } from "../../src/state/index.ts";
import { query } from "../../src/store/query.ts";
import { defineTable } from "../../src/store/table.ts";
import {
	deferred,
	delivered,
	expectCollected,
	flushed,
	instancesOf,
	linked,
	memoryStore,
	must,
	RawPeer,
	rejection,
	SERVER_ADDRESS,
	Server,
	statesOf,
	type TestPrincipal,
	testCodec,
	tickLabel,
	transported,
} from "../support.ts";
import { waitFor } from "../wait-for.ts";

describe("versions and grants together (review round 2, granttest F3 and F5)", () => {
	/** What the admission says, for every principal: denied, or allowed with `granted`. */
	const Gate = local("test.gate", {
		version: 1,
		params: {},
		members: { mode: str(), set: method(str()) },
	});
	const Tick = obj({ y: int() });
	/** v1: a plain `s`, an event `e0` its tick `ticker` gives; v2 adds `t` and changes `e0`, refused to v1's consumers. */
	const V1 = remote("test.versioned", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { s: str() },
		events: { e0: Tick },
		ticks: { ticker: { gives: ["e0"] } },
	});
	const V2 = evolve(V1, (e) => e.addState("t", str()).event("e0", obj({ y: str() })));

	/** The gate's plugin, loaded once: the versioned provider's reloads keep its mode. */
	const gate = defineFacet<TestPrincipal>((h) =>
		h.serve(Gate, (_, self) => {
			const mode = self.writable("e0");
			return {
				mode: self.derive([mode], ([value]) => value),
				set: async (next) => {
					mode.set(next);
					return null;
				},
			};
		}),
	);
	const admit = (_params: object, _principal: TestPrincipal, self: AdmitSelf) =>
		self.derive([self.get(Gate, {}).mode], ([mode]) =>
			mode === "deny" ? deny("no access") : allow({ granted: mode === "e0" ? (["ticker"] as const) : [] }),
		);
	/** How v2 serves v1's `e0`: refused, mapped; `slow`: its objects open a native that takes a few milliseconds. */
	type Serving = { readonly e0: "refuse" | "map"; readonly slow: boolean };
	/** `version`'s provider admitting by the gate (v2 accepting v1 with `e0` as `serving` says). */
	const facet = (version: 1 | 2, serving: Serving) =>
		defineFacet<TestPrincipal>((h) => {
			if (version === 1) {
				h.serve(V1, (_p, _principal, _admitted, self) => ({ s: constant("s"), e0: () => self.events() }), {
					admit,
				});
				return;
			}
			h.serve(
				V2,
				(_p, _principal, _admitted, self) => {
					if (serving.slow) {
						self.open(
							() =>
								new Promise((resolve) => {
									setTimeout(resolve, 5);
								}),
							() => {},
						);
					}
					return { s: constant("s"), t: constant("t"), e0: () => self.events() };
				},
				{
					// The same decisions: v2's grantable names are v1's.
					admit,
					accepts: { 1: { events: { e0: serving.e0 === "refuse" ? "refuse" : ({ y }) => ({ y: y.length }) } } },
				},
			);
		});
	/** The server's plugins: the gate and `version`'s provider (v2 refusing v1's `e0` unless `serving` says else). */
	const plugins = (version: 1 | 2, serving: Serving = { e0: "refuse", slow: false }) => [
		{ name: "@test/gate", facet: gate },
		{ name: "@test/app", facet: facet(version, serving) },
	];

	/** A reference's state, shortly: its kind, and the cause's kind and code when failed. */
	const shown = (ref: { readonly state: { readonly value: RefState } }) => {
		const state = ref.state.value;
		return state.kind === "failed" ? `failed ${state.cause.kind} ${state.cause.error.code}` : state.kind;
	};

	for (const where of ["on its host", "over a link"] as const) {
		it(`a denied holder of a version the provider no longer binds waits contract_mismatch (F3, ${where})`, async () => {
			const { server, client } = await linked(() => {});
			await server.reload(plugins(2), context);
			await (await server.get(Gate, {}, context)).set("deny", context);
			const holder = where === "on its host" ? server : client;
			const ref = holder.hold(V2, {}, context);
			await waitFor(() => expect(shown(ref)).toBe("failed denied forbidden"));
			await server.reload(plugins(1), context);
			await flushed();
			expect(shown(ref)).toBe("failed waiting contract_mismatch");
			await client.close(context);
			await server.close(context);
		});

		for (const slow of [false, true]) {
			const opening = slow ? ", slow to open" : "";
			it(`a denied holder waits contract_mismatch once a reload refuses its version a member (G1${opening}, ${where})`, async () => {
				const { server, client } = await linked(() => {});
				await server.reload(plugins(2, { e0: "map", slow }), context);
				const holder = where === "on its host" ? server : client;
				const ref = holder.hold(V1, {}, context);
				await waitFor(() => expect(shown(ref)).toBe("live"));
				await (await server.get(Gate, {}, context)).set("deny", context);
				await waitFor(() => expect(shown(ref)).toBe("failed denied forbidden"));
				// The provider refuses v1 a member now: the denial is no answer for its holder, as for a fresh hold.
				await server.reload(plugins(2, { e0: "refuse", slow }), context);
				await waitFor(() => expect(shown(ref)).toBe("failed waiting contract_mismatch"));
				const fresh = holder.hold(V1, {}, context);
				await waitFor(() => expect(shown(fresh)).toBe("failed waiting contract_mismatch"));
				await client.close(context);
				await server.close(context);
			});
		}

		it(`a fresh holder refused a member waits contract_mismatch on a denied object (final check, Astra 3, ${where})`, async () => {
			const { server, client } = await linked(() => {});
			await server.reload(plugins(2), context);
			await (await server.get(Gate, {}, context)).set("deny", context);
			const holder = where === "on its host" ? server : client;
			const current = holder.hold(V2, {}, context);
			await waitFor(() => expect(shown(current)).toBe("failed denied forbidden"));
			// Refusals are static per provider and version: the denial is no answer for v1.
			const older = holder.hold(V1, {}, context);
			await waitFor(() => expect(shown(older)).toBe("failed waiting contract_mismatch"));
			await client.close(context);
			await server.close(context);
		});

		it(`a holder refused a grantable member waits for a publication, granted it or not (F5, static: (B), ${where})`, async () => {
			const { server, client } = await linked(() => {});
			await server.reload(plugins(2), context);
			const holder = where === "on its host" ? server : client;
			const ref = holder.hold(V1, {}, context);
			await waitFor(() => expect(shown(ref)).toBe("failed waiting contract_mismatch"));
			// Refusals are static per provider and version: the grant going changes nothing for it.
			await (await server.get(Gate, {}, context)).set("none", context);
			await delivered();
			expect(shown(ref)).toBe("failed waiting contract_mismatch");
			// A publication whose provider takes v1 as it is binds it.
			await server.reload(plugins(1), context);
			await waitFor(() => expect(shown(ref)).toBe("live"));
			// Bound, granted nothing: the gate says none.
			expect([[...ref.granted], ref.e0]).toEqual([[], undefined]);
			await client.close(context);
			await server.close(context);
		});
	}
});

describe("a version refused while its object lives (review round 3, Astra 1, 3 and 4)", () => {
	const holding = instancesOf(ChordObject, "hold");

	it("a call that waited at the reload's gate does not run when the new code refuses its version", async () => {
		const V1 = local("test.gated", {
			version: 1,
			params: {},
			members: { title: str(), work: method(), act: method(undefined, str()) },
		});
		const V2 = evolve(V1, (e) => e.removeState("title"));
		const gate = deferred();
		const ran = vi.fn<() => Promise<string>>(async () => "new");
		const v1 = defineFacet((h) =>
			h.serve(V1, () => ({
				title: constant("x"),
				work: async () => {
					await gate.promise;
					return null;
				},
				act: async () => "old",
			})),
		);
		const v2 = defineFacet((h) =>
			h.serve(V2, () => ({ work: async () => null, act: ran }), { accepts: { 1: { state: { title: "refuse" } } } }),
		);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "test", facet: v1 }], context);
		const ref = await host.get(V1, {}, context);
		// A call of v1 holds the restart's old attempt open; one made meanwhile waits at the gate.
		const working = ref.work(context);
		await flushed();
		const reloading = host.reload([{ name: "test", facet: v2 }], context);
		await waitFor(() => expect(must(must(holding.at(-1)).deref()).openOldAttempt).toBeDefined());
		expect(ref.state.value.kind).toBe("live");
		const acting = rejection(ref.act(context));
		await flushed();
		gate.resolve();
		await working;
		await reloading;
		await waitFor(() => expect(ref.state.value.kind).toBe("failed"));
		expect([await acting, ran.mock.calls.length]).toEqual([
			expect.objectContaining({ code: "contract_mismatch" }),
			0,
		]);
		await host.close(context);
	});

	it("a denied object whose holders a reload unbound for their version ends once the last is gone", async () => {
		const V1 = remote("test.denied-versions", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			ticks: { x: { label: tickLabel("x") } },
		});
		const V2 = evolve(V1, (e) => e.addState("v", str()));
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const denying = { admit: () => constant(deny("no")) };
		const two = defineFacet((h) => h.serve(V2, () => ({ v: constant("two") }), denying));
		const one = defineFacet((h) => h.serve(V1, () => ({}), denying));
		await host.load([{ name: "test", facet: two }], context);
		const ref = host.hold(V2, {}, context);
		await waitFor(() => expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } }));
		const object = must(must(holding.at(-1)).deref());
		await host.reload([{ name: "test", facet: one }], context);
		await waitFor(() => expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } }));
		ref.release();
		await flushed();
		expect(object.state.kind).toBe("ended");
		await host.close(context);
	});
});

const IdentityV1 = remote("test.ticks", {
	version: 1,
	params: {},
	hostAddress: Server,
	state: { s1: str() },
	events: { e0: obj({ y: int() }) },
	ticks: { reader: { gives: ["s1"] } },
});

const IdentityV2 = evolve(IdentityV1, (e) => e.event("e0", obj({ y: str() })));

const IDENTITY_REFUSED = 'failed: test.ticks v1: member "e0" is refused by its provider';

/** The server's plugin: `V2` accepting v1 with `e0` refused; `text` makes each load another instance. */
const identityPlugins = (text: string) => [
	{
		name: "test",
		facet: defineFacet<TestPrincipal>((h) =>
			h.serve(IdentityV2, (_p, _principal, _admitted, self) => ({ s1: () => constant(text), e0: self.events() }), {
				admit: () => constant(allow({ granted: ["reader"] })),
				accepts: { 1: { events: { e0: "refuse" } } },
			}),
		),
	},
];

describe("a holder refused at its version: one state, refused once per reload (review round 2, Fable)", () => {
	it.each(["on its host", "over a link"] as const)(
		"repeats the same refusal only when re-placed over the wire (%s)",
		async (where) => {
			const { server, client } = await linked(() => {});
			await server.reload(identityPlugins("a"), context);
			const older = (where === "on its host" ? server : client).hold(IdentityV1, {}, context);
			await waitFor(() => expect(older.state.value.kind).toBe("failed"));
			// A native watch compares states by identity (`ref-state.ts`), as React's external store does.
			const refused = older.state.value;
			const states = statesOf(await older.state.watch(context));
			await flushed();
			expect(older.state.value).toBe(refused);
			const before = states.length;
			await server.reload(identityPlugins("b"), context);
			await flushed();
			await flushed();
			// It waits unbound and is placed again by the reload: on its host refused at once, the same state (no frame);
			// over a link its hold is placed again as main had it (`loading`, then the same refusal).
			expect(states.slice(before)).toEqual(where === "on its host" ? [] : ["loading", IDENTITY_REFUSED]);
			expect(older.state.value).toMatchObject({ cause: { error: { message: IDENTITY_REFUSED.slice(8) } } });
			await client.close(context);
			await server.close(context);
		},
	);
});

describe("a holder refused a member (review round 2, Sol)", () => {
	it("does not run a call parked at a reload gate when the successor refuses the caller’s binding", async () => {
		const V1 = remote("test.gated-refusal", {
			version: 1,
			params: {},
			hostAddress: Server,
			events: { e: str() },
			methods: { drain: method(), run: method() },
		});
		const V2 = evolve(V1, (edit) => edit.event("e", obj({ text: str() })));
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const unblock = deferred();
		let called = 0;
		const old = defineFacet((h) =>
			h.serve(V1, (_, _principal, self) => ({
				e: self.events(),
				drain: async () => {
					await unblock.promise;
					return null;
				},
				run: async () => null,
			})),
		);
		const next = defineFacet((h) =>
			h.serve(
				V2,
				(_, _principal, self) => ({
					e: self.events(),
					drain: async () => null,
					run: async () => {
						called++;
						return null;
					},
				}),
				{ accepts: { 1: { events: { e: "refuse" } } } },
			),
		);
		try {
			await host.load([{ name: "test", facet: old }], context);
			const held = await host.get(V1, {}, context);
			const running = held.drain(context);
			await host.reload([{ name: "test", facet: next }], context);
			expect(held.state.value.kind).toBe("live");
			const parked = held.run(context).then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			unblock.resolve();
			await running;
			await expect(parked).resolves.toMatchObject({ error: { code: "contract_mismatch" } });
			expect(called).toBe(0);
		} finally {
			unblock.resolve();
			await host.close(context);
		}
	});

	it("tells the local watcher and peer what a refused binding shows while its successor opens", async () => {
		const V1 = remote("test.loading-refusal", { version: 1, params: {}, hostAddress: Server, events: { e: str() } });
		const V2 = evolve(V1, (edit) => edit.event("e", obj({ text: str() })));
		const { client, server } = await linked((h) =>
			h.serve(V2, (_, _principal, self) => ({ e: self.events() }), {
				accepts: { 1: { events: { e: "refuse" } } },
			}),
		);
		const open = deferred();
		const started = deferred();
		try {
			const sameHost = server.hold(V1, {}, context);
			const peer = client.hold(V1, {}, context);
			await waitFor(() => expect([sameHost.state.value.kind, peer.state.value.kind]).toEqual(["failed", "failed"]));
			const watch = await sameHost.state.watch(context);
			const seen: string[] = [];
			watch.start(async (call) => {
				if (call.kind === "value") {
					seen.push(call.value.kind);
				}
			});
			await server.reload(
				[
					{
						name: "@test/notes",
						facet: defineFacet((h) => {
							h.serve(
								V2,
								(_, _principal, self) => {
									self.open(
										async () => {
											started.resolve();
											await open.promise;
										},
										() => {},
									);
									return { e: self.events() };
								},
								{ accepts: { 1: { events: { e: "refuse" } } } },
							);
						}),
					},
				],
				context,
			);
			await started.promise;
			await flushed();
			expect([peer.state.value.kind, seen.at(-1) ?? "failed"]).toEqual([
				sameHost.state.value.kind,
				sameHost.state.value.kind,
			]);
		} finally {
			open.resolve();
			await client.close(context);
			await server.close(context);
		}
	});

	it("a holder refused by an instance gains no last value when that instance fails", async () => {
		const V1 = remote("test.refused-failure", {
			version: 1,
			params: {},
			hostAddress: Server,
			state: { text: str() },
			events: { e: str() },
		});
		const V2 = evolve(V1, (edit) => edit.event("e", obj({ text: str() })));
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		let followed: FollowObserver<string> | undefined;
		try {
			await host.load(
				[
					{
						name: "test",
						facet: defineFacet((h) =>
							h.serve(
								V2,
								(_, _principal, self) => ({
									text: self.follow(async (observer: FollowObserver<string>) => {
										followed = observer;
										return { value: "current", detach: () => {} };
									}),
									e: self.events(),
								}),
								{ accepts: { 1: { events: { e: "refuse" } } } },
							),
						),
					},
				],
				context,
			);
			const current = await host.get(V2, {}, context);
			expect(current.text.value).toBe("current");
			const old = host.hold(V1, {}, context);
			await waitFor(() => expect(old.state.value.kind).toBe("failed"));
			expect(() => old.text.value).toThrow(/member "e" is refused/);
			must(followed).end({ kind: "failed", error: new Error("runtime ended") });
			await flushed();
			// Refused, it waits unbound: the object's failure is not its own, and it took no value from that instance.
			expect(old.state.value).toMatchObject({ kind: "failed" });
			expect(() => old.text.value).toThrow(/member "e" is refused/);
		} finally {
			await host.close(context);
		}
	});

	it("ends a denied object when its last holder leaves for version mismatch", async () => {
		const Check = local("test.admission-check", { version: 1, params: { id: str() }, members: { ready: str() } });
		const V1 = remote("test.denied-removal", {
			version: 1,
			params: {},
			hostAddress: Server,
			ticks: { write: { label: tickLabel("write") } },
		});
		const V2 = evolve(V1, (edit) => edit.addState("extra", str()));
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		let closed = 0;
		const dependency = defineFacet((h) => {
			h.serve(Check, (_, self) => {
				self.open(
					async () => null,
					() => {
						closed++;
					},
				);
				return { ready: constant("ready") };
			});
		});
		const withV2 = defineFacet((h) =>
			h.serve(V2, () => ({ extra: constant("extra") }), {
				admit: (_, _principal, self) =>
					self.derive([self.get(Check, { id: "one" }).ready], () => deny("no access")),
			}),
		);
		const withV1 = defineFacet((h) =>
			h.serve(V1, () => ({}), {
				admit: (_, _principal, self) =>
					self.derive([self.get(Check, { id: "one" }).ready], () => deny("no access")),
			}),
		);
		try {
			await host.load(
				[
					{ name: "dependency", facet: dependency },
					{ name: "provider", facet: withV2 },
				],
				context,
			);
			const held = host.hold(V2, {}, context);
			await waitFor(() => expect(held.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } }));
			await host.reload(
				[
					{ name: "dependency", facet: dependency },
					{ name: "provider", facet: withV1 },
				],
				context,
			);
			await expect
				.poll(() => held.state.value)
				.toMatchObject({ kind: "failed", cause: { kind: "waiting", error: { code: "contract_mismatch" } } });
			await waitFor(() => expect(closed).toBe(1));
		} finally {
			await host.close(context);
		}
	});
});

describe("a refused older consumer waits unbound as before slice 15 (review round 2, Opus)", () => {
	it("is reported unbound_long, is no holder and keeps nothing lingering, on its host and over a link", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: 0 });
		try {
			const V1 = remote("test.refused-old", {
				version: 1,
				params: {},
				hostAddress: Server,
				state: { s: str(), old: str() },
			});
			const V2 = evolve(V1, (e) => e.removeState("old"));
			const { server, client, errors } = await linked((h) =>
				h.serve(V2, () => ({ s: constant("s") }), { accepts: { 1: { state: { old: "refuse" } } } }),
			);
			const sameHostRef = server.hold(V1, {}, context);
			const remoteRef = client.hold(V1, {}, context);
			await vi.advanceTimersByTimeAsync(6_500);
			expect([sameHostRef.state.value.kind, remoteRef.state.value.kind]).toEqual(["failed", "failed"]);
			expect(errors.server.map((error) => error.kind)).toEqual(["unbound_long", "unbound_long"]);
			// No holder: nobody is listed, so the object keeps nothing lingering for them.
			const presence = await Promise.all(
				[V1, V2].map(async (Type) => (await server.references(Type).watch(context)).value),
			);
			expect(presence).toEqual([[], []]);
			await client.close(context);
			await server.close(context);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("refusals are static per provider and version (final review, Astra and Sol)", () => {
	const held = instancesOf(ChordObject, "hold");
	const FinalGate = local("test.finalgate", {
		version: 1,
		params: { id: str() },
		members: { mode: str(), set: method(str()) },
	});
	const V1 = remote("test.final4", {
			version: 1,
			params: { id: str() },
			hostAddress: () => Server(),
			events: { e: str() },
			ticks: { listener: { gives: ["e"] } },
		}),
		V2 = evolve(V1, (e) => e.event("e", obj({ v: str() }))),
		V3 = evolve(V2, (e) => e.addState("n", int()));
	const setup = (h: FacetHost<TestPrincipal>) => {
		h.serve(FinalGate, (_, self) => {
			const mode = self.writable("e");
			return {
				mode: self.derive([mode], ([v]) => v),
				set: async (v: string) => {
					mode.set(v);
					return null;
				},
			};
		});
		h.serve(V2, (_p, _who, _data, self) => ({ e: () => self.events() }), {
			accepts: { 1: { events: { e: "refuse" } } },
			linger: 60_000,
			admit: (params, _who, self) =>
				self.derive([self.get(FinalGate, { id: params.id }).mode], ([v]) =>
					allow({ granted: v === "none" ? [] : (["listener"] as const) }),
				),
		});
	};
	it("a refused hold arriving during linger waits for a publication, whatever the gate says (static refusals)", async () => {
		const { server, client } = await linked(setup);
		try {
			const params = { id: "A" },
				gate = await server.get(FinalGate, params, context),
				curr = await server.get(V2, params, context);
			curr.release();
			expect(server.activity.value.lingering).toBe(1);
			const old = server.hold(V1, params, context);
			await waitFor(() => expect(old.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } }));
			// Refused, it holds nothing: the object lingers on, its timer running.
			expect(server.activity.value.lingering).toBe(1);
			await gate.set("none", context);
			await delivered();
			await delivered();
			// Refusals are static ((B)): the grant going changes nothing for it.
			expect(old.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		} finally {
			await client.close(context);
			await server.close(context);
		}
	});
	it("a decision on A does not make an unrelated unsupported wire version of B flap", async () => {
		const { server, client } = await linked(setup);
		try {
			const wrong = client.hold(V3, { id: "B" }, context);
			await waitFor(() => expect(wrong.state.value.kind).toBe("failed"));
			const frames = statesOf(await wrong.state.watch(context));
			await delivered();
			const at = frames.length;
			const p = { id: "A" },
				gate = await server.get(FinalGate, p, context),
				a = server.hold(V1, p, context);
			await waitFor(() => expect(a.state.value.kind).toBe("failed"));
			await gate.set("none", context);
			await delivered();
			await delivered();
			expect(frames.slice(at)).toEqual([]);
		} finally {
			await client.close(context);
			await server.close(context);
		}
	});

	it("a link closing on the presence departure cannot leave a released hold in the refused set", async () => {
		const CloserV1 = remote("test.closer", { version: 1, params: {}, hostAddress: Server, state: { x: str() } }),
			CloserV2 = evolve(CloserV1, (e) => e.removeState("x")),
			Watcher = remote("test.watcher4", { version: 1, params: {}, hostAddress: Server, state: { count: int() } });
		const server = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const watcher = {
			name: "watch",
			facet: defineFacet((h) =>
				h.serve(Watcher, (_, _p, self) => ({
					count: self.derive([h.references(CloserV1)], ([refs]) => refs.length),
				})),
			),
		};
		const one = { name: "test", facet: defineFacet((h) => h.serve(CloserV1, () => ({ x: constant("old") }))) };
		const two = {
			name: "test",
			facet: defineFacet((h) => h.serve(CloserV2, () => ({}), { accepts: { 1: { state: { x: "refuse" } } } })),
		};
		let armed = false;
		try {
			await server.load([watcher, one], context);
			const [a, b] = memoryLinkPair();
			const codec = testCodec();
			server.accept(
				{
					send(bytes) {
						const m = codec.decode(bytes);
						if (armed && m.kind === "state" && m.holds.some((h) => h.hold === 0)) {
							a.close();
						} else {
							a.send(bytes);
						}
					},
					close: () => a.close(),
					onClose: (fn) => a.onClose(fn),
					onMessage: (fn) => a.onMessage(fn),
				},
				{ principal: { kind: "owner" }, codec },
				context,
			);
			const peer = new RawPeer(b);
			for (const [id, type] of [Watcher, CloserV1].entries()) {
				peer.send({
					kind: "hold",
					hold: id,
					type: type.name,
					version: type.version,
					fingerprint: type.fingerprint,
					address: SERVER_ADDRESS,
					params: "{}",
				});
				await peer.next("bound");
				await transported();
			}
			const servedObject = must(must(held.at(-1)).deref());
			expect(servedObject.served.contract.name).toBe(CloserV1.name);
			armed = true;
			await server.reload([watcher, two], context);
			await transported();
			expect(peer.closed).toBe(true);
			expect(servedObject.state.kind).toBe("ended");
		} finally {
			await server.close(context);
		}
	});

	it("an unbound waiter does not keep a removed provider object", async () => {
		const CollectedV1 = local("test.gcrefused", { version: 1, params: { id: str() }, members: { x: str() } });
		const CollectedV2 = evolve(CollectedV1, (e) => e.removeState("x"));
		const host = createHost({ onError: () => {} });
		let waiting: Reference<typeof CollectedV1> | undefined;
		try {
			await host.load(
				[
					{
						name: "test",
						facet: defineFacet((h) =>
							h.serve(CollectedV2, () => ({}), { accepts: { 1: { state: { x: "refuse" } } } }),
						),
					},
				],
				context,
			);
			const ref = host.hold(CollectedV1, { id: "a" }, context);
			waiting = ref;
			await waitFor(() => expect(ref.state.value.kind).toBe("failed"));
			// The object its hold was refused by, made for it.
			const object = must(held.at(-1));
			await host.reload([], context);
			await delivered();
			await flushed();
			// Collected while its refused waiter still waits: the waiter keeps nothing of it.
			let retained = false;
			try {
				await expectCollected(object);
			} catch {
				retained = true;
			}
			ref.release();
			await flushed();
			await expectCollected(object);
			expect(retained).toBe(false);
		} finally {
			waiting?.release();
			await host.close(context);
		}
	});
	it("a quiet placement into a new loading object announces loading to the wire", async () => {
		const one = remote("test.quiet4", { version: 1, params: {}, hostAddress: Server, state: { x: str() } }),
			two = evolve(one, (e) => e.removeState("x"));
		const { server, client } = await linked((h) =>
			h.serve(two, () => ({}), { accepts: { 1: { state: { x: "refuse" } } } }),
		);
		const started = deferred();
		const opening = deferred();
		try {
			const sameHostRef = server.hold(one, {}, context),
				peer = client.hold(one, {}, context);
			await waitFor(() =>
				expect([sameHostRef.state.value.kind, peer.state.value.kind]).toEqual(["failed", "failed"]),
			);
			await server.reload([], context);
			const p = server.reload(
				[
					{
						name: "test",
						facet: defineFacet((h) =>
							h.serve(one, (_, _p, self) => {
								self.open(
									async () => {
										started.resolve();
										await opening.promise;
										return 0;
									},
									() => {},
								);
								return { x: constant("now") };
							}),
						),
					},
				],
				context,
			);
			await started.promise;
			await waitFor(() =>
				expect([sameHostRef.state.value.kind, peer.state.value.kind]).toEqual(["loading", "loading"]),
			);
			opening.resolve();
			await p;
			await waitFor(() => expect([sameHostRef.state.value.kind, peer.state.value.kind]).toEqual(["live", "live"]));
		} finally {
			opening.resolve();
			await client.close(context);
			await server.close(context);
		}
	});
	// Refused waiters are placed only at their own object's next decision or at publication.

	it("an object's new grant does not reset another request's unbound_long deadline", async () => {
		const Change = local("test.reconsider.change", {
			version: 1,
			params: {},
			members: { value: bool(), change: method() },
		});
		const HeldV1 = remote("test.reconsider", {
			version: 1,
			params: { id: str() },
			hostAddress: () => Server(),
			events: { e: str() },
			ticks: { select: { label: tickLabel("select") } },
		});
		const HeldV2 = evolve(HeldV1, (e) => e.event("e", obj({ x: str() })));
		const HeldV3 = evolve(HeldV2, (e) => e.addState("title", str()));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: 0 });
		const errors: HostError[] = [];
		const host = createHost({
			address: Server(),
			principal: { kind: "server" },
			onError: (error) => errors.push(error),
		});
		try {
			await host.load(
				[
					{
						name: "test",
						facet: defineFacet((h) => {
							h.serve(Change, (_, self) => {
								const value = self.writable(false);
								return {
									value: self.derive([value], ([v]) => v),
									change: async () => {
										value.set(true);
										return null;
									},
								};
							});
							h.serve(HeldV2, (_, _principal, _admitted, self) => ({ e: self.events() }), {
								admit: ({ id }, _principal, self) =>
									self.derive([self.get(Change, {}).value], ([v]) =>
										allow({ granted: id === "a" && v ? (["select"] as const) : [] }),
									),
								accepts: { 1: { events: { e: "refuse" } } },
							});
						}),
					},
				],
				context,
			);
			const a = host.hold(HeldV1, { id: "a" }, context);
			const b = host.hold(HeldV3, { id: "b" }, context);
			await flushed();
			expect([a.state.value.kind, b.state.value.kind]).toEqual(["failed", "failed"]);
			await vi.advanceTimersByTimeAsync(4000);
			await (await host.get(Change, {}, context)).change(context);
			await vi.advanceTimersByTimeAsync(1000);
			const unbound = errors
				.filter((entry) => entry.kind === "unbound_long")
				.map(({ waitingFor, since, error }) => ({ waitingFor, since, message: error.message }));
			expect(unbound).toContainEqual({
				waitingFor: HeldV3.name,
				since: 0,
				message: `${HeldV3.name} v${HeldV3.version} does not match the served v${HeldV2.version}`,
			});
		} finally {
			await host.close(context);
			vi.useRealTimers();
		}
	});
});

describe("a restart's old attempt and the versions it refuses (final check, Astra 1 and 2, Sol)", () => {
	/** v2 removed v1's `gone`: its provider maps it for v1 or refuses it (and so v1). */
	const V1 = local("test.restart-refusal", {
		version: 1,
		params: {},
		members: { x: str(), gone: str(), work: method(undefined, str()) },
	});
	const V2 = evolve(V1, (e) => e.removeState("gone"));
	/** A v2 provider showing `text` as `x`, v1's `gone` as `gone` says; `work` waits for `gate`, then runs `then`. */
	const provider = (
		text: string,
		gone: "refuse" | "map",
		gate: Promise<void>,
		then: (ctx: Ctx) => Promise<string> = async () => "ok",
	) =>
		defineFacet((h) =>
			h.serve(
				V2,
				() => ({
					x: constant(text),
					work: async (ctx) => {
						await gate;
						return then(ctx);
					},
				}),
				{ accepts: { 1: { state: { gone: gone === "refuse" ? "refuse" : () => "mapped" } } } },
			),
		);

	it("a getter old work makes in the drain uses the old attempt that serves its version (Astra 1)", async () => {
		const gate = deferred();
		const readsV1 = async (ctx: Ctx) => (await ctx.get(V1, {})).x.value;
		const host = createHost({ onError: () => {} });
		try {
			await host.load([{ name: "test", facet: provider("old", "map", gate.promise, readsV1) }], context);
			const working = (await host.get(V2, {}, context)).work(context);
			await flushed();
			// The successor refuses v1; the old attempt, still draining, maps it.
			await host.reload([{ name: "test", facet: provider("new", "refuse", gate.promise) }], context);
			gate.resolve();
			expect(await working).toBe("old");
		} finally {
			gate.resolve();
			await host.close(context);
		}
	});

	it("a version the old attempt refuses reads nothing of it while the successor that serves it waits (Astra 2, Sol)", async () => {
		const gate = deferred();
		const host = createHost({ onError: () => {} });
		try {
			await host.load([{ name: "test", facet: provider("old", "refuse", gate.promise) }], context);
			const working = (await host.get(V2, {}, context)).work(context);
			await flushed();
			const ref = host.hold(V1, {}, context);
			expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
			// The successor maps v1; the drain keeps the old attempt open, which refuses v1 every member.
			await host.reload([{ name: "test", facet: provider("new", "map", gate.promise) }], context);
			expect(ref.state.value.kind).toBe("loading");
			expect(() => ref.x.value).toThrow(expect.objectContaining({ code: "not_ready" }));
			gate.resolve();
			await working;
			await waitFor(() => expect(ref.x.value).toBe("new"));
		} finally {
			gate.resolve();
			await host.close(context);
		}
	});

	it("a version the old attempt refuses pages no named query of it while the successor that serves it waits (Astra, Sol)", async () => {
		const Rows = defineTable("test-rows", { version: 1, columns: { id: str() }, key: ["id"] });
		const All = obj({});
		const Q1 = local("test.restart-refusal-query", {
			version: 1,
			params: {},
			members: { refused: str(), rows: queries(str(), { all: All }), put: method(), drain: method() },
		});
		const Q2 = evolve(Q1, (e) => e.removeState("refused"));
		const gate = deferred();
		const running = deferred();
		const allRows = query(Rows);
		const all: (args: object) => typeof allRows = () => allRows;
		/** The members both versions share: `rows` maps each row to `text`; `drain` waits for `gate`. */
		const members = (self: StoreSelf, text: string) => {
			const table = self.table(Rows);
			return {
				rows: self.queries(table, { map: () => text }, { all }),
				put: async (ctx: Context) => {
					await self.tx(async (tx) => tx.put(table, { id: "row" }), ctx);
					return null;
				},
				drain: async () => {
					running.resolve();
					await gate.promise;
					return null;
				},
			};
		};
		const v2 = defineFacet((h) =>
			h.serve(Q2, (_, self) => members(self, "old"), { accepts: { 1: { state: { refused: "refuse" } } } }),
		);
		const v1 = defineFacet((h) =>
			h.serve(Q1, (_, self) => ({ ...members(self, "new"), refused: constant("present") })),
		);
		const store = await memoryStore();
		const host = createHost({ store, onError: () => {} });
		try {
			await host.load([{ name: "test", facet: v2 }], context);
			const current = await host.get(Q2, {}, context);
			await current.put(context);
			const ref = host.hold(Q1, {}, context);
			const working = current.drain(context);
			await running.promise;
			// The successor serves v1; the draining old attempt, which refuses it, pages nothing for it.
			await host.reload([{ name: "test", facet: v1 }], context);
			expect(ref.state.value.kind).toBe("loading");
			expect(() => ref.rows.all.page({}, 1, context)).toThrow(expect.objectContaining({ code: "not_ready" }));
			gate.resolve();
			await working;
			await waitFor(() => expect(ref.state.value.kind).toBe("live"));
			expect((await ref.rows.all.page({}, 1, context)).items).toEqual(["new"]);
		} finally {
			gate.resolve();
			await host.close(context);
			await store.close(context);
		}
	});
});

describe("a failed successor and the versions it refuses (final check, Astra)", () => {
	const V1 = remote("test.failed-refusal", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { s: str(), x: str() },
	});
	const V2 = evolve(V1, (e) => e.removeState("x"));
	/** v2 refusing v1 (its `x`), whose objects fail opening their native. */
	const failing = defineFacet<TestPrincipal>((h) =>
		h.serve(
			V2,
			(_p, _principal, self) => {
				self.open(
					async () => {
						throw broken(new Error("open failed"));
					},
					() => {},
				);
				return { s: constant("new") };
			},
			{ accepts: { 1: { state: { x: "refuse" } } } },
		),
	);

	for (const where of ["on its host", "over a link"] as const) {
		it(`an existing holder of a version a failing successor refuses waits as a fresh one does (${where})`, async () => {
			const { server, client } = await linked((h) => h.serve(V1, () => ({ s: constant("old"), x: constant("x") })));
			const holder = where === "on its host" ? server : client;
			const existing = await holder.get(V1, {}, context);
			await server.reload([{ name: "@test/app", facet: failing }], context);
			await waitFor(() => expect(existing.state.value.kind).toBe("failed"));
			const fresh = holder.hold(V1, {}, context);
			await waitFor(() => expect(fresh.state.value.kind).toBe("failed"));
			// The failure is no answer for v1: both wait for a provider that serves it, and nobody is listed.
			for (const ref of [existing, fresh]) {
				expect(ref.state.value).toMatchObject({ cause: { kind: "waiting", error: { code: "contract_mismatch" } } });
			}
			expect((await server.references(V1).watch(context)).value).toEqual([]);
			await client.close(context);
			await server.close(context);
		});
	}
});
