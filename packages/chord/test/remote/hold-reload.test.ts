// Holds across reloads, live failures, mapping failures and calls in flight across a loading unbind.

import { describe, expect, it } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { evolve, hostKind, int, local, method, num, obj, remote, str } from "../../src/contracts/index.ts";
import { ChordError } from "../../src/data/index.ts";
import { defineDocument } from "../../src/documents/index.ts";
import {
	allow,
	type Ctx,
	createHost,
	defineFacet,
	type FacetHost,
	type Host,
	type Self,
} from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { defineJob } from "../../src/jobs/index.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import { errorFromWire, type Message } from "../../src/link/internal.ts";
import { defineRegistry } from "../../src/registries/index.ts";
import { constant, type Writable } from "../../src/state/index.ts";
import {
	changesOf,
	deferred,
	delivered,
	expectCollected,
	failLive,
	flushed,
	forEachCodec,
	instancesOf,
	linked,
	must,
	PlacedNotes,
	partValue,
	RawPeer,
	rejection,
	relayed,
	SERVER_ADDRESS,
	Server,
	Session,
	serveNotes,
	statesOf,
	type TestPrincipal,
	testCodec,
	transported,
	valuesOf,
	wireNames,
} from "../support.ts";
import { N, rawServer, sendHold } from "./remote-fixtures.ts";

const Shown = remote("app.shown", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: { label: str(), n: int() },
	methods: { bump: method(undefined, int()) },
});

const ShownV2 = evolve(Shown, (e) => e.state("label", obj({ text: str() })));

function serveShown(h: FacetHost<TestPrincipal>, label: string, native = false): void {
	h.serve(Shown, (_, _principal, self) => {
		const doc = self.document(N);
		if (native) {
			self.open(
				async () => label,
				() => {},
			);
		}
		return {
			label: constant(label),
			n: self.derive([doc], ([d]) => d.n),
			bump: async (ctx) => {
				await doc.change((draft) => {
					draft.n += 1;
				}, ctx);
				return doc.value.n;
			},
		};
	});
}

function serveShownV2(h: FacetHost<TestPrincipal>, text: string, accept: boolean): void {
	h.serve(
		ShownV2,
		(_, _principal, self) => {
			const doc = self.document(N);
			return {
				label: constant({ text }),
				n: self.derive([doc], ([d]) => d.n),
				bump: async (ctx) => {
					await doc.change((draft) => {
						draft.n += 1;
					}, ctx);
					return doc.value.n;
				},
			};
		},
		accept ? { accepts: { 1: { state: { label: (current) => current.text } } } } : {},
	);
}

function reloadServer(server: Host<TestPrincipal>, setup: (host: FacetHost<TestPrincipal>) => void) {
	return server.reload([{ name: "@test/app", facet: defineFacet<TestPrincipal>(setup) }], context);
}

describe("holds across a reload (slice 7b §6)", () => {
	it("a restarted object's holds see loading, then a fresh bound", async () => {
		const { server, client } = await linked((h) => serveShown(h, "v1", true));
		const shown = await client.get(Shown, {}, context);
		const states = statesOf(await shown.state.watch(context));
		const label = changesOf(await shown.label.watch(context));
		await reloadServer(server, (h) => serveShown(h, "v2", true));
		await transported();
		expect(states).toEqual(["loading", "live"]);
		expect(valuesOf(label)).toEqual(["v2"]);
		await server.close(context);
	});

	it("a version the new code no longer accepts unbinds its holds (version); a later reload accepting it binds them", async () => {
		const { server, client } = await linked((h) => serveShown(h, "v1"));
		const shown = await client.get(Shown, {}, context);
		await reloadServer(server, (h) => serveShownV2(h, "v2", false));
		await transported();
		expect(shown.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { code: "contract_mismatch" } },
		});
		expect(await rejection(shown.bump(context))).toMatchObject({ code: "contract_mismatch" });
		await reloadServer(server, (h) => serveShownV2(h, "v3", true));
		await transported();
		expect(shown.state.value).toEqual({ kind: "live" });
		expect(shown.label.value).toBe("v3");
		await server.close(context);
	});

	it("a removed type unbinds its holds (not_served); served again, they bind and a derive over them heals", async () => {
		const Panel = local("app.panel", { version: 1, params: {}, members: { text: str() } });
		const { server, client } = await linked((h) => serveShown(h, "v1"));
		await client.reload(
			[
				{
					name: "@test/panel",
					facet: defineFacet<TestPrincipal>((h) =>
						h.serve(Panel, (_, self) => {
							const shown = self.get(Shown, {});
							return { text: self.derive([shown.label], ([label]) => `panel ${label}`) };
						}),
					),
				},
			],
			context,
		);
		const panel = await client.get(Panel, {}, context);
		const shown = client.hold(Shown, {}, context);
		await server.reload([], context);
		await transported();
		expect(shown.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { code: "unavailable" } },
		});
		expect(panel.state.value).toEqual({ kind: "live" });
		expect(panel.text.value).toBe("panel v1");
		await reloadServer(server, (h) => serveShown(h, "v2"));
		await transported();
		expect(shown.state.value).toEqual({ kind: "live" });
		expect(panel.text.value).toBe("panel v2");
		await server.close(context);
	});

	it("a hold unbound while the window is full drops its pending ops; acks of messages sent stay counted", async () => {
		const { server, peer } = await rawServer((h) => serveShown(h, "v1"), { ack: false });
		sendHold(peer, 0, Shown);
		await peer.next("bound");
		const bump = async (ctx: Ctx<TestPrincipal>) => (await ctx.get(Shown, {})).bump(ctx);
		for (let commit = 0; commit < 3; commit++) {
			await server.root(bump, context, { principal: { kind: "owner" } });
		}
		await peer.next("state");
		await server.reload([], context);
		await transported();
		expect((await peer.next("failed")).cause).toMatchObject({ kind: "waiting" });
		peer.ack();
		peer.ack();
		await transported();
		expect(peer.kinds()).toEqual([]);
		await server.close(context);
	});

	it("a restart sends each bound hold loading, then one fresh bound with the new instance's values", async () => {
		const { server, peer } = await rawServer((h) => serveShown(h, "v1"));
		const SHOWN = wireNames(Shown);
		sendHold(peer, 0, Shown);
		sendHold(peer, 1, Shown);
		await peer.next("bound");
		await transported();
		peer.received.length = 0;
		await reloadServer(server, (h) => serveShown(h, "v2"));
		await transported();
		expect(new Set(peer.kinds())).toEqual(new Set(["loading", "bound"]));
		const entries = peer.received.flatMap((message) => (message.kind === "bound" ? message.holds : []));
		expect(entries.map(({ hold }) => hold).sort((a, b) => a - b)).toEqual([0, 1]);
		for (const entry of entries) {
			expect(SHOWN.named(entry.members)).toEqual({ label: "v2", n: 0 });
		}
		await server.close(context);
	});

	it("reloads during a full window: calls are answered by the old names until the fresh bound goes (audit A9)", async () => {
		const Two = remote("app.two-grants", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { label: str() },
			methods: { bump: method(undefined, int()), ping: method(undefined, int()) },
			ticks: { bumper: { gives: ["bump"] } },
		});
		const serveTwo = (grant: "a" | "b", label: string) =>
			defineFacet<TestPrincipal>((h) =>
				h.serve(
					Two,
					(_, _principal, _admitted, self) => {
						const doc = self.document(N);
						const ping = async () => 7;
						const bump = async (ctx: Context) => {
							await doc.change((draft) => {
								draft.n += 1;
							}, ctx);
							return doc.value.n;
						};
						return { label: constant(label), bump, ping };
					},
					{ admit: () => constant(grant === "a" ? allow({ granted: ["bumper"] }) : allow({})) },
				),
			);
		const { server, peer } = await rawServer(serveTwo("a", "v1"), { ack: false });
		const A = wireNames(Two, ["bumper"]);
		const bumpMethod = must(A.methods.bump, "A.bump");
		const pingMethod = must(A.methods.ping, "A.ping");
		sendHold(peer, 0, Two);
		await peer.next("bound");
		const changed = defineFacet<TestPrincipal>((h) =>
			h.serve(
				Two,
				(_, _principal, _admitted, self) => ({
					label: self.derive([self.document(N)], ([d]) => `n ${d.n}`),
					bump: async () => 0,
					ping: async () => 7,
				}),
				{ admit: () => constant(allow({ granted: ["bumper"] })) },
			),
		);
		await server.reload([{ name: "@test/app", facet: changed }], context);
		await peer.next("bound");
		await server.reload([{ name: "@test/app", facet: serveTwo("a", "v2") }], context);
		await transported();
		peer.send({ kind: "call", call: 0, hold: 0, method: bumpMethod });
		expect(partValue(must((await peer.next("result")).value, "result.value"))).toBe(1);
		await server.reload([{ name: "@test/app", facet: serveTwo("b", "v3") }], context);
		await transported();
		peer.send({ kind: "call", call: 1, hold: 0, method: bumpMethod });
		expect(await peer.next("error")).toMatchObject({ error: { error: { code: "forbidden" } } });
		peer.send({ kind: "call", call: 2, hold: 0, method: pingMethod });
		expect(partValue(must((await peer.next("result")).value, "result.value"))).toBe(7);
		expect(peer.kinds().filter((kind) => kind === "bound")).toEqual([]);
		peer.ack();
		const freshHold = must((await peer.next("bound")).holds[0], "fresh.holds[0]");
		expect(freshHold).toMatchObject({ hold: 0, granted: [] });
		expect(wireNames(Two).named(freshHold.members)).toEqual({ label: "v3" });
		await server.close(context);
	});

	it("collects the old instance while the hold's fresh bound waits for a slot (Astra, audit A9 GC)", async () => {
		const Type = remote("astra.audit-gc", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { n: int() },
		});
		const declared: WeakRef<Self<TestPrincipal>>[] = [];
		const facet = (n: number) =>
			defineFacet<TestPrincipal>((h) =>
				h.serve(Type, (_, _principal, self) => {
					declared.push(new WeakRef(self));
					return { n: constant(n) };
				}),
			);
		const { server, peer } = await rawServer(facet(1), { ack: false });
		sendHold(peer, 0, Type);
		await peer.next("bound");
		await server.reload([{ name: "@test/app", facet: facet(2) }], context);
		await peer.next("bound");
		const retired = must(declared.at(-1), "declared");
		await server.reload([{ name: "@test/app", facet: facet(3) }], context);
		await transported();
		await flushed();
		expect(peer.kinds().filter((kind) => kind === "bound")).toEqual([]);
		await expectCollected(retired);
		peer.ack();
		await peer.next("bound");
		await server.close(context);
	});

	it("a hold waiting for a window slot whose slot frees between the old attempt's seal and its end binds safely", async () => {
		const Window = remote("app.window", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { n: int() },
			methods: { bump: method(undefined, int()), slow: method(undefined, str()), start: method() },
		});
		const Wait = defineJob("app.window-wait", { version: 1, args: obj({}), result: str() });
		const gate = deferred();
		let atSeal = (): void => {};
		const serveWindow = (code: string) =>
			defineFacet<TestPrincipal>((h) =>
				h.serve(Window, (_, _principal, self) => {
					self.open(
						async () => code,
						() => {},
					);
					const doc = self.document(N);
					const job = self.job(Wait, {
						run: (_args, ctx) =>
							new Promise<string>((resolve) => {
								ctx.abortSignal?.addEventListener("abort", () => {
									atSeal();
									resolve("cut");
								});
							}),
					});
					return {
						n: self.derive([doc], ([d]) => d.n),
						bump: async (ctx: Context) => {
							await doc.change((draft) => {
								draft.n += 1;
							}, ctx);
							return doc.value.n;
						},
						start: async (ctx: Context) => {
							await job.start({}, ctx);
							return null;
						},
						slow: async () => {
							await gate.promise;
							return `${code} slow`;
						},
					};
				}),
			);
		const errors: string[] = [];
		const { server, peer } = await rawServer(serveWindow("v1"), {
			ack: false,
			onError: (error) => {
				errors.push(error.kind);
			},
		});
		const names = wireNames(Window);
		const startMethod = must(names.methods.start, "Window.start");
		const bumpMethod = must(names.methods.bump, "Window.bump");
		const slowMethod = must(names.methods.slow, "Window.slow");
		sendHold(peer, 0, Window);
		await peer.next("bound");
		peer.ack();
		peer.send({ kind: "call", call: 0, hold: 0, method: startMethod });
		await peer.next("result");
		peer.send({ kind: "call", call: 1, hold: 0, method: bumpMethod });
		await peer.next("state");
		peer.send({ kind: "call", call: 2, hold: 0, method: bumpMethod });
		await peer.next("result");
		await peer.next("result");
		await transported();
		peer.send({ kind: "call", call: 3, hold: 0, method: slowMethod });
		await transported();
		atSeal = () => {
			peer.ack();
			peer.ack();
		};
		await server.reload([{ name: "@test/app", facet: serveWindow("v2") }], context);
		sendHold(peer, 1, Window);
		await transported();
		gate.resolve();
		expect(partValue(must((await peer.next("result")).value, "result.value"))).toBe("v1 slow");
		await transported();
		await transported();
		expect(errors).not.toContain("protocol_error");
		expect(peer.closed).toBe(false);
		for (let rounds = 0; rounds < 10 && !peer.received.some((m) => m.kind === "bound"); rounds++) {
			await transported();
		}
		peer.ack();
		peer.ack();
		await transported();
		const bound = peer.received.filter((message) => message.kind === "bound").flatMap(({ holds }) => holds);
		expect(new Set(bound.map(({ hold }) => hold))).toEqual(new Set([0, 1]));
		await server.close(context);
	});

	it("through a relay: a worker's reload reaches the tab as it reaches a direct consumer", async () => {
		const { tab, workers, server } = await relayed();
		const notes = await tab.get(PlacedNotes, { session: "S1" }, context);
		const worker = must(workers.get("session|S1"), "worker");
		const states = statesOf(await notes.state.watch(context));
		await worker.reload([], context);
		await transported();
		expect(notes.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		await worker.reload(
			[
				{
					name: "@test/worker",
					facet: defineFacet<TestPrincipal>((h) => {
						serveNotes(h, PlacedNotes);
					}),
				},
			],
			context,
		);
		await transported();
		expect(notes.state.value).toEqual({ kind: "live" });
		expect(states.at(-1)).toBe("live");
		await server.close(context);
	});

	it('a reference made during a version-dropping reload\'s drain joins the old live binding: no fresh admission (decision "References share one wire hold", accepted difference 2)', async () => {
		const gate = deferred();
		const { server, client } = await linked((h) =>
			h.serve(Shown, () => ({
				label: constant("v1"),
				n: constant(0),
				bump: async () => {
					await gate.promise;
					return 1;
				},
			})),
		);
		const a = await client.get(Shown, {}, context);
		const running = a.bump(context);
		await transported();
		await reloadServer(server, (h) => serveShownV2(h, "v2", false));
		await transported();
		expect(a.state.value).toEqual({ kind: "live" });
		const b = client.hold(Shown, {}, context);
		expect([b.state.value, b.label.value, server.activity.value.references]).toEqual([{ kind: "live" }, "v1", 1]);
		const other = createHost<TestPrincipal>({ onError: () => {} });
		await other.load([], context);
		const [near, far] = memoryLinkPair();
		server.accept(near, { principal: { kind: "owner" }, codec: testCodec() }, context);
		other.connect(far, { principal: { kind: "server" }, codec: testCodec() }, context);
		const fresh = other.hold(Shown, {}, context);
		await transported();
		expect(fresh.state.value).toMatchObject({ kind: "failed", cause: { error: { code: "contract_mismatch" } } });
		gate.resolve();
		expect(await running).toBe(1);
		await transported();
		expect([a.state.value, b.state.value]).toMatchObject([
			{ kind: "failed", cause: { error: { code: "contract_mismatch" } } },
			{ kind: "failed", cause: { error: { code: "contract_mismatch" } } },
		]);
		await other.close(context);
		await server.close(context);
	});

	it('two references sharing one hold (decision "References share one wire hold") follow a restart, a dropped version and a removal together', async () => {
		const { server, client } = await linked((h) => serveShown(h, "v1", true));
		const a = await client.get(Shown, {}, context);
		const b = await client.get(Shown, {}, context);
		await transported();
		expect(server.activity.value.references).toBe(1);
		const states = [statesOf(await a.state.watch(context)), statesOf(await b.state.watch(context))];
		await reloadServer(server, (h) => serveShown(h, "v2", true));
		await transported();
		expect([a.label.value, b.label.value]).toEqual(["v2", "v2"]);
		await reloadServer(server, (h) => serveShownV2(h, "v3", false));
		await transported();
		await server.reload([], context);
		await transported();
		await reloadServer(server, (h) => serveShown(h, "v4"));
		await transported();
		expect([a.label.value, b.label.value]).toEqual(["v4", "v4"]);
		const followed = ["loading", "live", "loading", "failed", "loading", "live"];
		expect(states.map((each) => each.map((state) => state.replace(/:.*/, "")))).toEqual([followed, followed]);
		expect(server.activity.value.references).toBe(1);
		await server.close(context);
	});
});

describe("holds across more than one reload (fix round 1)", () => {
	it("keeps a real subscriber when a changed constant later becomes dynamic", async () => {
		type P = { kind: "server" } | { kind: "tab" };
		const SolServer = hostKind("sol-server");
		const Type = remote("sol.wire", {
			version: 1,
			params: {},
			hostAddress: () => SolServer(),
			state: { x: int() },
			methods: { set: method(int()) },
		});
		const Doc = defineDocument("wire", { schema: obj({ n: int() }), version: 1, initial: () => ({ n: 0 }) });
		const facet = (choice: { kind: "constant"; n: number } | { kind: "dynamic" }) =>
			defineFacet<P>((h) =>
				h.serve(Type, (_, _principal, self) => {
					const doc = self.document(Doc);
					return {
						x: choice.kind === "constant" ? constant(choice.n) : self.derive([doc], ([value]) => value.n),
						set: async (n: number, ctx: Context) => {
							await doc.change((draft) => {
								draft.n = n;
							}, ctx);
							return null;
						},
					};
				}),
			);
		const server = createHost<P>({ address: SolServer(), principal: { kind: "server" }, onError: () => {} });
		const tab = createHost<P>({ onError: () => {} });
		try {
			await server.load([{ name: "@sol/wire", facet: facet({ kind: "constant", n: 1 }) }], context);
			await tab.load([], context);
			const [up, down] = memoryLinkPair();
			server.accept(up, { principal: { kind: "tab" } }, context);
			tab.connect(down, { principal: { kind: "server" } }, context);
			const held = await tab.get(Type, {}, context);
			await server.reload([{ name: "@sol/wire", facet: facet({ kind: "constant", n: 2 }) }], context);
			await delivered();
			expect(held.x.value).toBe(2);
			await server.reload([{ name: "@sol/wire", facet: facet({ kind: "dynamic" }) }], context);
			await delivered();
			expect(held.x.value).toBe(0);
			await held.set(7, context);
			await delivered();
			expect(held.x.value).toBe(7);
		} finally {
			await tab.close(context);
			await server.close(context);
		}
	});
});

describe("a hold after its object's live failure (final review)", () => {
	const attempted = instancesOf(ChordObject, "attempt");

	it("follows a member re-exposing another object's source until the admitted commits published (audit A10)", async () => {
		const Point = obj({ n: int() });
		const A = local("app.foreign", { version: 1, params: {}, members: { x: Point } });
		const B = remote("app.reexposing", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { x: Point },
		});
		let foreign: Writable<{ n: number }> | undefined;
		let self: Self<TestPrincipal> | undefined;
		const { server, client } = await linked((h) => {
			h.serve(A, (_, s) => {
				foreign = s.writable({ n: 0 });
				return { x: s.derive([foreign], ([value]) => value) };
			});
			h.serve(B, (_, _principal, s) => {
				self = s;
				return { x: s.get(A, {}).x };
			});
		});
		const ref = await client.get(B, {}, context);
		const calls = changesOf(await ref.x.watch(context));
		failLive(attempted, must(self, "self"), new ChordError({ code: "unavailable", message: "boom" }));
		must(foreign, "foreign").set({ n: 1 });
		await delivered();
		expect([ref.x.value, valuesOf(calls)]).toEqual([{ n: 1 }, [{ n: 1 }, { failed: "boom" }]]);
		await client.close(context);
		await server.close(context);
	});
});

forEachCodec(() => {
	describe("a hold placed while a reload publishes (review of 0e1c59248)", () => {
		it("keeps its own fingerprint: refused against the outgoing object's contract, then bound by the new one", async () => {
			const Old = remote("app.republished", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: { n: int() },
			});
			const Next = remote("app.republished", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: { n: num() },
			});
			expect(Next.fingerprint).not.toBe(Old.fingerprint);
			const notify = defineRegistry<string, string>("app.reload-complete", { version: 1 });
			const [second, far] = memoryLinkPair();
			const late = new RawPeer(far);
			const principal = { kind: "owner" } as const;
			let accepted = 0;
			const server = createHost<TestPrincipal>({
				address: Server(),
				principal: { kind: "server" },
				onError(error) {
					if (error.kind !== "registry_undeclared") {
						return;
					}
					accepted++;
					server.accept(second, { principal, codec: testCodec() }, context);
				},
			});
			const placeHold = (peer: RawPeer, Type: typeof Old | typeof Next) => {
				peer.send({
					kind: "hold",
					hold: 0,
					type: Type.name,
					version: 1,
					fingerprint: Type.fingerprint,
					params: "{}",
					address: SERVER_ADDRESS,
				});
			};
			try {
				await server.load(
					[
						{
							name: "@test/app",
							facet: defineFacet<TestPrincipal>((h) => h.serve(Old, () => ({ n: constant(1) }))),
						},
					],
					context,
				);
				const [near, wire] = memoryLinkPair();
				const early = new RawPeer(wire);
				server.accept(near, { principal, codec: testCodec() }, context);
				placeHold(early, Old);
				await early.next("bound");
				placeHold(late, Next);
				await transported();
				const facet = defineFacet<TestPrincipal>((h, self) => {
					h.serve(Next, () => ({ n: constant(2) }));
					self.contribute(notify, "new");
				});
				const report = await server.reload([{ name: "@test/app", facet }], context);
				await transported();
				expect([report.failed, accepted]).toEqual([[], 1]);
				const shown = late.received.flatMap((message) => {
					if (message.kind === "failed") {
						return [message.cause.error.kind === "chord" ? message.kind : "?"];
					}
					if (message.kind === "bound") {
						const boundHold = must(message.holds[0], "bound.holds[0]");
						const member = must(boundHold.members[0], "bound.members[0]");
						return [`bound ${String(partValue(member.value))}`];
					}
					return [];
				});
				expect(shown).toEqual(["failed", "bound 2"]);
			} finally {
				await server.close(context);
			}
		});
	});
});

describe("a hold across a reload whose mapping fails (final review)", () => {
	it("gets the member's failure in its fresh bound and heals with the new source (Sol, audit A9)", async () => {
		const W1 = remote("app.swap-failed", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { x: int() },
		});
		const W2 = evolve(W1, (e) => e.state("x", obj({ n: int() })));
		let throws = true;
		let point: Writable<{ n: number }> | undefined;
		const serve = (h: FacetHost<TestPrincipal>, map: (value: { n: number }) => number) =>
			h.serve(
				W2,
				(_, _principal, s) => {
					point = s.writable({ n: 1 });
					return { x: s.derive([point], ([value]) => value) };
				},
				{ accepts: { 1: { state: { x: map } } } },
			);
		const { server, client } = await linked((h) => serve(h, (value) => value.n));
		const ref = await client.get(W1, {}, context);
		const calls = changesOf(await ref.x.watch(context));
		const failing = (value: { n: number }) => {
			if (throws) {
				throw new Error("member boom");
			}
			return value.n;
		};
		await reloadServer(server, (h) => serve(h, failing));
		await delivered();
		expect([ref.state.value.kind, valuesOf(calls)]).toEqual(["live", [{ failed: "member boom" }]]);
		expect(() => ref.x.value).toThrow("member boom");
		throws = false;
		must(point, "point").set({ n: 3 });
		await delivered();
		expect([ref.x.value, valuesOf(calls)]).toEqual([3, [{ failed: "member boom" }, 3]]);
		await client.close(context);
		await server.close(context);
	});
});

describe('calls over a link while a restart waits (decision "Reload restarts every affected object")', () => {
	const Provider = local("app.gate-provider", { version: 1, params: {}, members: { name: str() } });
	const Slow = local("app.gate-slow", { version: 1, params: {}, members: { name: str() } });
	const Gated = remote("app.gated", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { label: str() },
		methods: { bump: method(undefined, int()) },
	});

	function serveGated(
		h: FacetHost<TestPrincipal>,
		code: number,
		options: { readonly gate?: Promise<undefined>; readonly slow?: boolean },
	): void {
		h.serve(Gated, (_, _principal, self) => {
			const provider = self.get(Provider, {});
			if (options.slow === true) {
				self.get(Slow, {});
			}
			return {
				label: self.derive([provider.name], ([name]) => `v${code} ${name}`),
				bump: async () => {
					await options.gate;
					return code;
				},
			};
		});
	}

	it("a call arriving while the old attempt drains and the successor's request opens waits for the new code (never not_ready)", async () => {
		const gate = deferred();
		const opened = deferred();
		const { server, client } = await linked((h) => {
			h.serve(Provider, () => ({ name: constant("p1") }));
			serveGated(h, 1, { gate: gate.promise });
		});
		const gated = await client.get(Gated, {}, context);
		const old = gated.bump(context);
		await transported();
		const report = await reloadServer(server, (h) => {
			h.serve(Slow, (_, self) => {
				self.open(
					async () => {
						await opened.promise;
						return null;
					},
					() => {},
				);
				return { name: constant("slow") };
			});
			h.serve(Provider, () => ({ name: constant("p2") }));
			serveGated(h, 2, { slow: true });
		});
		expect(report.objects).toEqual([
			{ object: "app.gate-provider", kind: "restarted" },
			{ object: "app.gated", kind: "restarted" },
		]);
		const outcome = gated.bump(context).then(
			(value) => ({ value }),
			(error: unknown) => ({ code: error instanceof ChordError ? error.code : undefined }),
		);
		await transported();
		expect(gated.state.value).toEqual({ kind: "live" });
		opened.resolve();
		gate.resolve();
		expect(await old).toBe(1);
		expect(await outcome).toEqual({ value: 2 });
		await transported();
		expect(gated.label.value).toBe("v2 p2");
		await client.close(context);
		await server.close(context);
	});
});

describe('calls in flight across a `loading` unbind (decision "Calls in flight survive a `loading` unbind")', () => {
	const Kept = remote("app.kept", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { label: str() },
		methods: { bump: method(undefined, int()), ping: method(undefined, int()) },
		ticks: { bumper: { gives: ["bump"] } },
	});
	const KEPT = wireNames(Kept, ["bumper"]);
	const KEPT_ADMIT = { admit: () => constant(allow({ granted: ["bumper"] })) } as const;
	const KeptV2 = evolve(Kept, (e) => e.state("label", obj({ text: str() })));
	const Broken = local("app.kept-broken", { version: 1, params: { id: int() }, members: { n: int() } });

	type KeptCode = {
		readonly n: number;
		readonly grant?: "a" | "b";
		readonly native?: boolean;
		readonly opened?: Promise<undefined>;
		readonly gate?: Promise<undefined>;
		readonly broken?: boolean;
		readonly ran?: string[];
	};

	function keptFacet(code: KeptCode) {
		return defineFacet<TestPrincipal>((h) => {
			h.serve(Broken, () => {
				throw new Error("broken factory");
			});
			h.serve(
				Kept,
				(_, _principal, _admitted, self) => {
					if (code.native === true) {
						self.open(
							async () => {
								await code.opened;
								return null;
							},
							() => {},
						);
					}
					if (code.broken === true) {
						self.get(Broken, { id: 1 });
					}
					const ping = async () => {
						code.ran?.push("ping");
						return code.n;
					};
					const bump = async () => {
						await code.gate;
						code.ran?.push("bump");
						return code.n;
					};
					return { label: constant(`v${code.n}`), bump, ping };
				},
				{ admit: () => constant(code.grant === "b" ? allow({}) : allow({ granted: ["bumper"] })) },
			);
		});
	}

	async function keptServer(
		code: KeptCode,
		options: { readonly closeTimeout?: number; readonly readyTimeout?: number; readonly ack?: boolean } = {},
	) {
		const { server, peer } = await rawServer(keptFacet(code), {
			closeTimeout: options.closeTimeout,
			readyTimeout: options.readyTimeout,
			ack: options.ack,
			revokedBy: (principal) => (principal.kind === "owner" ? ["owner"] : []),
		});
		sendHold(peer, 0, Kept);
		await peer.next("bound");
		const reloadFacet = (next: ReturnType<typeof keptFacet>) =>
			server.reload([{ name: "@test/app", facet: next }], context);
		const reload = (next: KeptCode) => reloadFacet(keptFacet(next));
		return { server, peer, reload, reloadFacet };
	}

	function call(peer: RawPeer, id: number, methodName: "bump" | "ping"): void {
		peer.send({ kind: "call", call: id, hold: 0, method: must(KEPT.methods[methodName], `Kept.${methodName}`) });
	}

	function answersTo(peer: RawPeer, id: number): Message[] {
		const answers = peer.received.filter(
			(message) => (message.kind === "result" || message.kind === "error") && message.call === id,
		);
		peer.received.splice(0, peer.received.length, ...peer.received.filter((message) => !answers.includes(message)));
		return answers;
	}

	it("a restart: the running call drains on the old code, one arriving during the drain runs on the new code", async () => {
		const gate = deferred();
		const opened = deferred();
		const ran: string[] = [];
		const { server, peer, reload } = await keptServer({ n: 1, native: true, gate: gate.promise, ran });
		call(peer, 0, "bump");
		await transported();
		const report = await reload({ n: 2, native: true, opened: opened.promise, ran });
		expect(report.objects).toEqual([{ object: "app.kept", kind: "restarted" }]);
		call(peer, 1, "bump");
		await transported();
		gate.resolve();
		expect(partValue(must((await peer.next("result")).value, "result.value"))).toBe(1);
		await peer.next("loading");
		await transported();
		expect(answersTo(peer, 1)).toEqual([]);
		opened.resolve();
		await peer.next("bound");
		const result = await peer.next("result");
		expect([result.call, partValue(must(result.value, "result.value"))]).toEqual([1, 2]);
		expect(ran).toEqual(["bump", "bump"]);
		expect(peer.kinds().filter((kind) => kind === "error")).toEqual([]);
		await server.close(context);
	});

	it("a call stuck on the old code past closeTimeout is answered released at the seal, once", async () => {
		const opened = deferred();
		const { server, peer, reload } = await keptServer(
			{ n: 1, native: true, gate: new Promise(() => {}) },
			{ closeTimeout: 30 },
		);
		call(peer, 0, "bump");
		await transported();
		await reload({ n: 2, native: true, opened: opened.promise });
		await peer.next("loading");
		expect(await peer.next("error")).toMatchObject({ call: 0, error: { error: { code: "released" } } });
		opened.resolve();
		await peer.next("bound");
		await transported();
		expect(answersTo(peer, 0)).toEqual([]);
		await server.close(context);
	});

	it("a kept call takes the gate's rejection: the parked cause, or unavailable after readyTimeout", async () => {
		const parked = await keptServer({ n: 1, native: true });
		const opened = deferred();
		await parked.reload({ n: 2, native: true, opened: opened.promise, broken: true });
		call(parked.peer, 0, "ping");
		opened.resolve();
		expect((await parked.peer.next("failed")).cause).toMatchObject({ kind: "waiting" });
		const rejected = await parked.peer.next("error");
		expect(rejected.call).toBe(0);
		expect(errorFromWire(rejected.error).message).toContain("broken factory");
		await parked.server.close(context);

		const timed = await keptServer({ n: 1, native: true }, { readyTimeout: 60 });
		await timed.reload({ n: 2, native: true, opened: new Promise(() => {}) });
		call(timed.peer, 0, "ping");
		await timed.peer.next("loading");
		const timeout = await timed.peer.next("error");
		expect(timeout).toMatchObject({ call: 0, error: { kind: "chord", error: { code: "unavailable" } } });
		expect(errorFromWire(timeout.error).message).toContain("60 ms");
		await timed.server.close(context);
	});

	it("a kept call aborted or released by its consumer gets no answer and never runs", async () => {
		const ran: string[] = [];
		const opened = deferred();
		const { server, peer, reload } = await keptServer({ n: 1, native: true, ran });
		await reload({ n: 2, native: true, opened: opened.promise, ran });
		call(peer, 0, "ping");
		call(peer, 1, "ping");
		await peer.next("loading");
		peer.send({ kind: "abort", call: 0 });
		await transported();
		opened.resolve();
		await peer.next("bound");
		expect((await peer.next("result")).call).toBe(1);
		await transported();
		expect(answersTo(peer, 0)).toEqual([]);
		expect(ran).toEqual(["ping"]);
		const second = deferred();
		await reload({ n: 3, native: true, opened: second.promise, ran });
		call(peer, 2, "ping");
		await peer.next("loading");
		peer.send({ kind: "release", hold: 0 });
		await transported();
		second.resolve();
		await transported();
		expect(answersTo(peer, 2)).toEqual([]);
		expect(ran).toEqual(["ping"]);
		await server.close(context);
	});

	it("across a grant change a kept call runs by name: one the new grant lacks fails forbidden", async () => {
		const opened = deferred();
		const { server, peer, reload } = await keptServer({ n: 1, native: true });
		await reload({ n: 2, grant: "b", native: true, opened: opened.promise });
		call(peer, 0, "bump");
		call(peer, 1, "ping");
		await peer.next("loading");
		opened.resolve();
		expect(must((await peer.next("bound")).holds[0], "bound.holds[0]").granted).toEqual([]);
		expect(await peer.next("error")).toMatchObject({ call: 0, error: { error: { code: "forbidden" } } });
		const result = await peer.next("result");
		expect([result.call, partValue(must(result.value, "result.value"))]).toEqual([1, 2]);
		await server.close(context);
	});

	it("a kept call of a version the new code drops is rejected contract_mismatch with the hold's failed", async () => {
		const opened = deferred();
		const ran: string[] = [];
		const { server, peer, reloadFacet } = await keptServer({ n: 1, native: true });
		const v2 = defineFacet<TestPrincipal>((h) =>
			h.serve(
				KeptV2,
				(_, _principal, _admitted, self) => {
					self.open(
						async () => {
							await opened.promise;
							return null;
						},
						() => {},
					);
					const ping = async () => {
						ran.push("ping");
						return 2;
					};
					return { label: constant({ text: "v2" }), bump: ping, ping };
				},
				KEPT_ADMIT,
			),
		);
		await reloadFacet(v2);
		call(peer, 0, "ping");
		await peer.next("loading");
		opened.resolve();
		expect((await peer.next("failed")).cause).toMatchObject({
			kind: "waiting",
			error: { error: { code: "contract_mismatch" } },
		});
		expect(await peer.next("error")).toMatchObject({ call: 0, error: { error: { code: "contract_mismatch" } } });
		expect(ran).toEqual([]);
		await server.close(context);
	});

	it("a call by the old names crossing the loading on the wire waits at the gate, never not_ready", async () => {
		const opened = deferred();
		const { server, peer, reload } = await keptServer({ n: 1, native: true });
		await reload({ n: 2, native: true, opened: opened.promise });
		await peer.next("loading");
		call(peer, 0, "bump");
		await transported();
		expect(answersTo(peer, 0)).toEqual([]);
		opened.resolve();
		await peer.next("bound");
		const result = await peer.next("result");
		expect([result.call, partValue(must(result.value, "result.value"))]).toEqual([0, 2]);
		await server.close(context);
	});

	it("a revocation racing the rebind ends the kept call with the link: no result", async () => {
		const ran: string[] = [];
		const { server, peer, reload } = await keptServer({ n: 1, native: true, ran });
		await reload({ n: 2, native: true, opened: new Promise(() => {}), ran });
		call(peer, 0, "ping");
		await peer.next("loading");
		server.revoke("owner", context);
		await transported();
		expect(peer.closed).toBe(true);
		expect(answersTo(peer, 0).filter(({ kind }) => kind === "result")).toEqual([]);
		expect(ran).toEqual([]);
		await server.close(context);
	});

	it("a failed unbind still rejects: a live failure answers its calls with the failure, and calls crossing it too", async () => {
		const gate = deferred();
		let self: Self<TestPrincipal> | undefined;
		const { server, peer } = await rawServer((h) =>
			h.serve(
				Kept,
				(_, _principal, _admitted, declared) => {
					self = declared;
					const ping = async () => {
						await gate.promise;
						return 1;
					};
					return { label: constant("v1"), bump: ping, ping };
				},
				KEPT_ADMIT,
			),
		);
		const objects = instancesOf(ChordObject, "attempt");
		sendHold(peer, 0, Kept);
		await peer.next("bound");
		call(peer, 0, "ping");
		await transported();
		failLive(objects, must(self, "self"), new ChordError({ code: "unavailable", message: "it broke" }));
		expect(await peer.next("error")).toMatchObject({ call: 0, error: { error: { message: "it broke" } } });
		await peer.next("failed");
		call(peer, 1, "ping");
		expect(await peer.next("error")).toMatchObject({ call: 1, error: { error: { message: "it broke" } } });
		gate.resolve();
		await server.close(context);
	});

	it("a call by the old binding's index crossing a fresh bound of another grant is decoded by the old names (audit F4)", async () => {
		const ran: string[] = [];
		const { server, peer, reload } = await keptServer({ n: 1, ran }, { ack: false });
		peer.ack();
		await reload({ n: 2, grant: "b", ran });
		expect(must((await peer.next("bound")).holds[0], "bound.holds[0]").granted).toEqual([]);
		call(peer, 0, "bump");
		call(peer, 1, "ping");
		await transported();
		expect(answersTo(peer, 0)).toMatchObject([{ kind: "error", error: { error: { code: "forbidden" } } }]);
		expect(
			answersTo(peer, 1).map((answer) =>
				answer.kind === "result" ? partValue(must(answer.value, "value")) : false,
			),
		).toEqual([2]);
		expect(ran).toEqual(["ping"]);
		peer.ack();
		peer.send({ kind: "call", call: 2, hold: 0, method: must(wireNames(Kept).methods.ping, "Kept.ping") });
		expect(partValue(must((await peer.next("result")).value, "result.value"))).toBe(2);
		expect(ran).toEqual(["ping", "ping"]);
		expect(peer.closed).toBe(false);
		await server.close(context);
	});

	it("fences each unacknowledged bound: A, B, C before any ack, a call between is decoded by what its consumer had applied (slice 14 §2.4)", async () => {
		const ran: string[] = [];
		const { server, peer, reload } = await keptServer({ n: 1, ran }, { ack: false });
		peer.ack();
		await reload({ n: 2, grant: "b", ran });
		expect(must((await peer.next("bound")).holds[0], "bound.holds[0]").granted).toEqual([]);
		await reload({ n: 3, grant: "a", ran });
		expect(must((await peer.next("bound")).holds[0], "bound.holds[0]").granted).toEqual([0, 1]);
		peer.send({ kind: "call", call: 0, hold: 0, method: 0 });
		expect(partValue(must((await peer.next("result")).value, "result.value"))).toBe(3);
		expect(ran).toEqual(["bump"]);
		peer.ack();
		peer.send({ kind: "call", call: 1, hold: 0, method: 0 });
		expect(partValue(must((await peer.next("result")).value, "result.value"))).toBe(3);
		expect(ran).toEqual(["bump", "ping"]);
		peer.ack();
		peer.send({ kind: "call", call: 2, hold: 0, method: 0 });
		expect(partValue(must((await peer.next("result")).value, "result.value"))).toBe(3);
		expect(ran).toEqual(["bump", "ping", "bump"]);
		expect(peer.closed).toBe(false);
		await server.close(context);
	});

	it('keeps rebindings under the window (decision "Answers go past the window"): another grant\'s third bound waits for an ack', async () => {
		const { server, peer, reload } = await keptServer({ n: 1 }, { ack: false });
		await reload({ n: 2, grant: "b" });
		expect(must((await peer.next("bound")).holds[0], "bound.holds[0]").granted).toEqual([]);
		await reload({ n: 3, grant: "a" });
		await transported();
		expect(peer.kinds().filter((kind) => kind === "bound")).toEqual([]);
		peer.ack();
		expect(must((await peer.next("bound")).holds[0], "bound.holds[0]").granted).toEqual([0, 1]);
		await server.close(context);
	});

	it("drops a fence with the ack of its bound: a consumer that never calls keeps none (GC)", async () => {
		let self: Self<TestPrincipal> | undefined;
		const { server, peer } = await rawServer((h) =>
			h.serve(
				Kept,
				(_, _principal, _admitted, declared) => {
					self = declared;
					return { label: constant("v1"), bump: async () => 1, ping: async () => 1 };
				},
				KEPT_ADMIT,
			),
		);
		const objects = instancesOf(ChordObject, "attempt");
		sendHold(peer, 0, Kept);
		await peer.next("bound");
		const failures: WeakRef<ChordError>[] = [];
		for (let round = 0; round < 4; round++) {
			const error = new ChordError({ code: "unavailable", message: `failure ${round}` });
			failures.push(new WeakRef(error));
			failLive(objects, must(self, "self"), error);
			await peer.next("failed");
			peer.send({ kind: "retry", hold: 0, hops: 16 });
			await peer.next("bound");
			await transported();
		}
		await expectCollected(...failures.slice(0, -1));
		expect(failures).toHaveLength(4);
		await server.close(context);
	});

	it.each([
		[
			"a removal's",
			"unavailable",
			async (server: Awaited<ReturnType<typeof keptServer>>) => {
				await server.server.reload([], context);
			},
		],
		[
			"a version refusal's",
			"contract_mismatch",
			async (server: Awaited<ReturnType<typeof keptServer>>) => {
				const answer = async () => 2;
				const v2 = defineFacet<TestPrincipal>((h) =>
					h.serve(KeptV2, () => ({ label: constant({ text: "v2" }), bump: answer, ping: answer }), KEPT_ADMIT),
				);
				await server.reloadFacet(v2);
			},
		],
	] as const)("a call crossing %s failed gets %s, never not_ready (audit F3)", async (_what, code, trigger) => {
		const state = await keptServer({ n: 1 });
		await trigger(state);
		const failed = await state.peer.next("failed");
		expect(failed.cause).toMatchObject({ kind: "waiting", error: { error: { code } } });
		call(state.peer, 0, "ping");
		const answer = await state.peer.next("error");
		expect(answer.error).toEqual(failed.cause.error);
		await state.server.close(context);
	});

	describe("through a relay", () => {
		const PlacedKept = remote("app.placed-kept", {
			version: 1,
			params: { session: str() },
			hostAddress: ({ session }) => Session({ id: session }),
			state: { label: str() },
			methods: { ping: method(undefined, int()) },
		});

		function servePlacedKept(
			h: FacetHost<TestPrincipal>,
			n: number,
			ran: number[],
			opened?: Promise<undefined>,
		): void {
			h.serve(PlacedKept, (_, _principal, self) => {
				self.open(
					async () => {
						await opened;
						return null;
					},
					() => {},
				);
				return {
					label: constant(`v${n}`),
					ping: async () => {
						ran.push(n);
						return n;
					},
				};
			});
		}

		async function relayedReloading() {
			const ran: number[] = [];
			const relay = await relayed({ worker: (h) => servePlacedKept(h, 1, ran) });
			const kept = await relay.tab.get(PlacedKept, { session: "S1" }, context);
			const states = statesOf(await kept.state.watch(context));
			const opened = deferred();
			const worker = must(relay.workers.get("session|S1"), "worker");
			await worker.reload(
				[
					{
						name: "@test/worker",
						facet: defineFacet<TestPrincipal>((h) => servePlacedKept(h, 2, ran, opened.promise)),
					},
				],
				context,
			);
			return { ...relay, kept, states, opened, ran };
		}

		it("a worker's restart: the tab's kept call crosses the forwarded loading and is answered by the new code", async () => {
			const { kept, states, opened, ran, server } = await relayedReloading();
			const answer = kept.ping(context);
			await transported();
			expect(states).toEqual(["loading"]);
			opened.resolve();
			expect(await answer).toBe(2);
			await transported();
			expect(states).toEqual(["loading", "live"]);
			expect(ran).toEqual([2]);
			await server.close(context);
		});

		it("a downstream drop while the call is kept aborts it on the worker: it never runs", async () => {
			const { kept, opened, ran, server, tabLink } = await relayedReloading();
			const answer = rejection(kept.ping(context));
			await transported();
			tabLink.close();
			expect(await answer).toMatchObject({ code: "unavailable" });
			await transported();
			opened.resolve();
			await transported();
			expect(ran).toEqual([]);
			await server.close(context);
		});
	});
});
