// Replacements of removed methods and grant enforcement for older consumers.

import { describe, expect, expectTypeOf, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { arr, evolve, int, local, method, nul, obj, remote, str } from "../../src/contracts/index.ts";
import { allow, createHost, defineFacet, type FacetHost } from "../../src/host/index.ts";
import { constant } from "../../src/state/index.ts";
import {
	deferred,
	expectCollected,
	flushed,
	linked,
	metered,
	must,
	rejection,
	Server,
	type TestPrincipal,
	waitLive,
} from "../support.ts";

describe("a removed member's mapping (review round 2, Sol 2)", () => {
	it("gets the state its caller was granted: a given member is optional in its type and absent when not granted", async () => {
		const V1 = remote("test.mapping", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { plain: str(), legacy: str(), privateText: str() },
			ticks: { secret: { gives: ["privateText"] } },
		});
		const V2 = evolve(V1, (e) => e.removeState("legacy"));
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(V2, () => ({ plain: constant("plain"), privateText: () => constant("private") }), {
				admit: () => constant(allow({})),
				accepts: {
					1: {
						state: {
							legacy: (current) => {
								expectTypeOf(current).toEqualTypeOf<
									{ readonly plain: string } & { readonly privateText?: string }
								>();
								return current.privateText?.toUpperCase() ?? `${current.plain} only`;
							},
						},
					},
				},
			}),
		);
		await host.load([{ name: "test", facet }], context);
		const older = host.hold(V1, {}, context);
		await waitLive(older);
		expect(older.legacy.value).toBe("plain only");
		await host.close(context);
	});
});

describe("an older consumer of given members not granted (review round 1, Astra 3)", () => {
	/**
	 * v1: a plain title, and `history`, `notes`, `add` and `clear` given by the tick `edit`; v2 changes `history` and
	 * `add` and removes `notes` and `clear` (round 2: a removal drops them from the current version's ticks, not v1's).
	 */
	const BoardV1 = remote("app.board", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { title: str(), history: arr(str()), notes: arr(str()) },
		methods: { add: method(str(), int()), clear: method() },
		ticks: { edit: { gives: ["history", "notes", "add", "clear"] } },
	});
	const BoardV2 = evolve(BoardV1, (e) =>
		e
			.state("history", arr(obj({ text: str() })))
			.args("add", obj({ text: str() }))
			.removeState("notes")
			.removeMethod("clear"),
	);

	/** A host serving v2 to v1 consumers, granting nothing; what the v1 mapping and replacement were asked. */
	async function board() {
		const asked: string[] = [];
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(
				BoardV2,
				() => ({
					title: constant("board"),
					history: () => constant([{ text: "a" }]),
					add: async () => 1,
				}),
				{
					admit: () => constant(allow({})),
					accepts: {
						1: {
							state: {
								history: (current) => {
									asked.push("history");
									return current.map(({ text }) => text);
								},
								notes: () => {
									asked.push("notes");
									return [];
								},
							},
							methods: {
								add: {
									call: async () => {
										asked.push("add");
										return 0;
									},
								},
								clear: {
									call: async () => {
										asked.push("clear");
										return null;
									},
								},
							},
						},
					},
				},
			),
		);
		await host.load([{ name: "@test/board", facet }], context);
		return { host, asked };
	}

	it("a call of a method not granted, changed or removed since, is refused before the provider's replacement runs", async () => {
		const { host, asked } = await board();
		// Taken before the reference was live: every grantable member is there until then.
		const old = host.hold(BoardV1, {}, context);
		const [add, clear] = [must(old.add), must(old.clear)];
		await waitLive(old);
		expect(old.granted).toEqual(new Set());
		expect(await rejection(add("x", context))).toMatchObject({ code: "forbidden" });
		expect(await rejection(clear(context))).toMatchObject({ code: "forbidden" });
		expect(asked).toEqual([]);
		await host.close(context);
	});

	it("reaches a given method's replacement and a given state member's mapping, removed since, when granted their tick", async () => {
		const asked: string[] = [];
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(BoardV2, () => ({ title: constant("board"), history: () => constant([]), add: async () => 1 }), {
				admit: () => constant(allow({ granted: ["edit"] })),
				accepts: {
					1: {
						state: { history: (current) => current.map(({ text }) => text), notes: () => ["kept"] },
						methods: {
							add: { call: async () => 0 },
							clear: {
								call: async () => {
									asked.push("clear");
									return null;
								},
							},
						},
					},
				},
			}),
		);
		await host.load([{ name: "@test/board", facet }], context);
		const old = await host.get(BoardV1, {}, context);
		expect([...old.granted].sort()).toEqual(["add", "clear", "edit", "history", "notes"]);
		expect(await must(old.clear)(context)).toBeNull();
		expect(must(old.notes).value).toEqual(["kept"]);
		expect(asked).toEqual(["clear"]);
		await host.close(context);
	});

	it("keeps a granted given state member removed since as a last value, read or not, once its type is removed", async () => {
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const serving = defineFacet((h) =>
			h.serve(BoardV2, () => ({ title: constant("board"), history: () => constant([]), add: async () => 1 }), {
				admit: () => constant(allow({ granted: ["edit"] })),
				accepts: {
					1: {
						state: { history: (current) => current.map(({ text }) => text), notes: () => ["kept"] },
						methods: { add: { call: async () => 0 }, clear: { call: async () => null } },
					},
				},
			}),
		);
		await host.load([{ name: "@test/board", facet: serving }], context);
		const old = await host.get(BoardV1, {}, context);
		const notes = must(old.notes);
		await host.reload([{ name: "@test/board", facet: defineFacet(() => {}) }], context);
		await flushed();
		expect(old.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		expect(notes.value).toEqual(["kept"]);
		await host.close(context);
	});

	it("a state member not granted, changed or removed since, is refused, never mapped", async () => {
		const { host, asked } = await board();
		const old = host.hold(BoardV1, {}, context);
		const [history, notes] = [must(old.history), must(old.notes)];
		await waitLive(old);
		expect(() => history.value).toThrow(expect.objectContaining({ code: "forbidden" }));
		expect(() => notes.value).toThrow(expect.objectContaining({ code: "forbidden" }));
		expect(old.title.value).toBe("board");
		expect(asked).toEqual([]);
		await host.close(context);
	});
});

describe("grants for replacements of removed methods", () => {
	it("sees a given member it was not granted as absent, also one named like Object.prototype's", async () => {
		const TagV1 = remote("app.tag", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			methods: { label: method(undefined, str()) },
		});
		const TagV2 = evolve(TagV1, (e) =>
			e
				.removeMethod("label")
				.addMethod("toString", nul(), str())
				.addTick("format", { gives: ["toString"] }),
		);
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(TagV2, () => ({ toString: async () => "tag" }), {
				admit: () => constant(allow({})),
				accepts: {
					1: {
						methods: {
							label: {
								call: async (_args, ctx, current) => current.toString?.call(undefined, ctx) ?? "absent",
							},
						},
					},
				},
			}),
		);
		await host.load([{ name: "@test/tag", facet }], context);
		const old = await host.get(TagV1, {}, context);
		expect(await old.label(context)).toBe("absent");
		await host.close(context);
	});

	/** v1's plain `exec`; v2 replaces it with `run`, which its tick `use` gives. */
	const DeviceV1 = remote("app.device", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: {},
		methods: { exec: method(obj({ command: str() }), str()) },
	});
	const DeviceV2 = evolve(DeviceV1, (e) =>
		e
			.removeMethod("exec")
			.addMethod("run", obj({ command: str(), cwd: str() }), str())
			.addTick("use", { gives: ["run"] }),
	);

	/** Serves `DeviceV2` granting `use` to the owner only; v1's `exec` replaced through `run` when granted. */
	function serveDevice(h: FacetHost<TestPrincipal>): void {
		h.serve(DeviceV2, () => ({ run: async ({ command, cwd }) => `${cwd}$ ${command}` }), {
			admit: (_params, principal) => constant(principal.kind === "owner" ? allow({ granted: ["use"] }) : allow({})),
			accepts: {
				1: {
					methods: {
						exec: {
							call: async ({ command }, ctx, current) =>
								current.run === undefined ? "not granted" : current.run({ command, cwd: "~" }, ctx),
						},
					},
				},
			},
		});
	}

	it("gets the given members of its caller's grant: a member not granted is absent", async () => {
		const host = createHost<TestPrincipal>({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		await host.load([{ name: "@test/device", facet: defineFacet<TestPrincipal>(serveDevice) }], context);
		const owner = await host.root(
			async (ctx) => (await ctx.get(DeviceV1, {})).exec({ command: "ls" }, ctx),
			context,
			{ principal: { kind: "owner" } },
		);
		expect(owner).toBe("~$ ls");
		const server = await host.get(DeviceV1, {}, context);
		expect(await server.exec({ command: "ls" }, context)).toBe("not granted");
		await host.close(context);
	});

	it("runs on the provider's host for a holder over a link, as for one on its host", async () => {
		for (const [child, answer] of [
			[{ kind: "owner" }, "~$ ls"],
			[{ kind: "guest", session: "S1" }, "not granted"],
		] as const) {
			const { server, client } = await linked(serveDevice, { child });
			const device = await client.get(DeviceV1, {}, context);
			expect(await device.exec({ command: "ls" }, context)).toBe(answer);
			await client.close(context);
			await server.close(context);
		}
	});

	/** v1's `exec` given by the tick `use`; v2 replaces it with `run`, which `use` gives instead. */
	const GivenDeviceV1 = remote("app.given-device", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: {},
		methods: { exec: method(obj({ command: str() }), str()) },
		ticks: { use: { gives: ["exec"] } },
	});
	const GivenDeviceV2 = evolve(GivenDeviceV1, (e) =>
		e
			.removeMethod("exec")
			.addMethod("run", obj({ command: str(), cwd: str() }), str())
			.changeTick("use", { gives: ["run"] }),
	);

	/** Serves `GivenDeviceV2` granting `use` to the owner only; v1's `exec` served through `run`, which `use` gives too. */
	function serveGivenDevice(h: FacetHost<TestPrincipal>, asked: string[]): void {
		h.serve(GivenDeviceV2, () => ({ run: async ({ command, cwd }) => `${cwd}$ ${command}` }), {
			admit: (_params, principal) => constant(principal.kind === "owner" ? allow({ granted: ["use"] }) : allow({})),
			accepts: {
				1: {
					methods: {
						exec: {
							call: async ({ command }, ctx, current) => {
								asked.push(command);
								// A caller granted `exec` was granted `use`, which gives `run`.
								return must(current.run)({ command, cwd: "~" }, ctx);
							},
						},
					},
				},
			},
		});
	}

	it("runs a removed given method's replacement for a caller granted it; one not granted is refused before it runs", async () => {
		const asked: string[] = [];
		const host = createHost<TestPrincipal>({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		await host.load(
			[{ name: "@test/given-device", facet: defineFacet<TestPrincipal>((h) => serveGivenDevice(h, asked)) }],
			context,
		);
		const owner = await host.root(
			async (ctx) => {
				const device = await ctx.get(GivenDeviceV1, {});
				expect([...device.granted].sort()).toEqual(["exec", "use"]);
				return must(device.exec)({ command: "ls" }, ctx);
			},
			context,
			{ principal: { kind: "owner" } },
		);
		expect(owner).toBe("~$ ls");
		// Taken before the reference was live: every given member is there until then.
		const server = host.hold(GivenDeviceV1, {}, context);
		const exec = must(server.exec);
		await waitLive(server);
		expect(server.exec).toBeUndefined();
		expect(await rejection(exec({ command: "rm" }, context))).toMatchObject({ code: "forbidden" });
		expect(asked).toEqual(["ls"]);
		await host.close(context);
	});

	it("does the same for a holder over a link: the provider grants it and runs the replacement", async () => {
		const asked: string[] = [];
		const owner = await linked((h) => serveGivenDevice(h, asked), { child: { kind: "owner" } });
		const granted = await owner.client.get(GivenDeviceV1, {}, context);
		expect([...granted.granted].sort()).toEqual(["exec", "use"]);
		expect(await must(granted.exec)({ command: "ls" }, context)).toBe("~$ ls");
		await owner.client.close(context);
		await owner.server.close(context);
		const guest = await linked((h) => serveGivenDevice(h, asked), { child: { kind: "guest", session: "S1" } });
		const held = guest.client.hold(GivenDeviceV1, {}, context);
		const exec = must(held.exec);
		await waitLive(held);
		expect(held.exec).toBeUndefined();
		expect(await rejection(exec({ command: "rm" }, context))).toMatchObject({ code: "forbidden" });
		expect(asked).toEqual(["ls"]);
		await guest.client.close(context);
		await guest.server.close(context);
	});
});

describe("a replacement of a removed method gets the object's current members (ERNDL-1358)", () => {
	/** v1: a machine's name, `exec` and `whoami`; v2 renames `exec` to `run` (with a directory) and serves `whoami` as state. */
	const MachineV1 = local("app.machine", {
		version: 1,
		params: { id: str() },
		members: {
			name: str(),
			exec: method(obj({ command: str() }), str()),
			whoami: method(undefined, str()),
		},
	});
	const MachineV2 = evolve(MachineV1, (e) =>
		e
			.removeMethod("exec")
			.removeMethod("whoami")
			.addMethod("run", obj({ command: str(), cwd: str() }), str()),
	);

	/** Serves `MachineV2` as `generation`; `gate`, when given, holds each `exec` replacement before it runs `run`. */
	function machines(generation: string, gate?: Promise<void>) {
		return defineFacet((h) =>
			h.serve(
				MachineV2,
				({ id }) => ({
					name: constant(id),
					run: async ({ command, cwd }: { command: string; cwd: string }) =>
						`${generation} ${id} ${cwd}$ ${command}`,
				}),
				{
					accepts: {
						1: {
							methods: {
								exec: {
									call: async ({ command }, ctx, current) => {
										await gate;
										return current.run({ command, cwd: "~" }, ctx);
									},
								},
								whoami: { call: async (_args, _ctx, current) => current.name.value },
							},
						},
					},
				},
			),
		);
	}

	it("serves each object's old call through that object's own current methods and state", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/machines", facet: machines("v2") }], context);
		const a = await host.get(MachineV1, { id: "a" }, context);
		const b = await host.get(MachineV1, { id: "b" }, context);
		expect(await a.exec({ command: "ls" }, context)).toBe("v2 a ~$ ls");
		expect(await b.exec({ command: "pwd" }, context)).toBe("v2 b ~$ pwd");
		expect(await a.whoami(context)).toBe("a");
		expect(await b.whoami(context)).toBe("b");
		await host.close(context);
	});

	it("runs the current method as the provider's own code: one argument check, of the old call", async () => {
		const probe = await metered();
		const { telemetry, context: counted } = probe;
		const host = createHost({ telemetry, onError: () => {} });
		await host.load([{ name: "@test/machines", facet: machines("v2") }], context);
		const a = await host.get(MachineV1, { id: "a" }, context);
		const before = probe.counts()["chord.data.validations"] ?? 0;
		expect(await a.exec({ command: "ls" }, counted)).toBe("v2 a ~$ ls");
		expect((probe.counts()["chord.data.validations"] ?? 0) - before).toBe(1);
		await host.close(context);
	});

	it("finishes a replacement that started before a reload on the old attempt's members", async () => {
		const gate = deferred();
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/machines", facet: machines("first", gate.promise) }], context);
		const a = await host.get(MachineV1, { id: "a" }, context);
		const running = a.exec({ command: "ls" }, context);
		await host.reload([{ name: "@test/machines", facet: machines("second") }], context);
		gate.resolve();
		expect(await running).toBe("first a ~$ ls");
		expect(await a.exec({ command: "ls" }, context)).toBe("second a ~$ ls");
		await host.close(context);
	});

	it("keeps the members for its replacements with its attempt: gone with the object (GC)", async () => {
		const made: WeakRef<object>[] = [];
		const host = createHost({ onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(
				MachineV2,
				({ id }) => {
					const members = { name: constant(id), run: async () => id };
					made.push(new WeakRef(members));
					return members;
				},
				{
					accepts: {
						1: {
							methods: {
								exec: { call: (_args, ctx, current) => current.run({ command: "", cwd: "" }, ctx) },
								whoami: { call: async (_args, _ctx, current) => current.name.value },
							},
						},
					},
				},
			),
		);
		await host.load([{ name: "@test/machines", facet }], context);
		const a = await host.get(MachineV1, { id: "a" }, context);
		expect(await a.exec({ command: "ls" }, context)).toBe("a");
		a.release();
		await flushed();
		expect(made).toHaveLength(1);
		await expectCollected(...made);
		await host.close(context);
	});

	it("keeps no members for a provider without a replacement: its factory's object goes while its object lives (GC)", async () => {
		const made: WeakRef<object>[] = [];
		const V2 = evolve(MachineV1, (e) => e.args("exec", obj({ command: str(), cwd: str() })));
		const host = createHost({ onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(
				V2,
				({ id }) => {
					const members = {
						name: constant(id),
						exec: async ({ command, cwd }: { command: string; cwd: string }) => `${id} ${cwd}$ ${command}`,
						whoami: async () => id,
					};
					made.push(new WeakRef(members));
					return members;
				},
				{ accepts: { 1: { methods: { exec: { args: (old) => ({ ...old, cwd: "~" }) } } } } },
			),
		);
		await host.load([{ name: "@test/machines", facet }], context);
		const a = await host.get(MachineV1, { id: "a" }, context);
		expect(await a.exec({ command: "ls" }, context)).toBe("a ~$ ls");
		expect(made).toHaveLength(1);
		// Also through `whoami`, a method without arguments: its wrapper keeps nothing of the object either.
		await expectCollected(...made);
		expect(await a.whoami(context)).toBe("a");
		await host.close(context);
	});
});
