// Object and dependency lifetimes during reload fates, teardown, and handover.

import { describe, expect, it, vi } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { bool, evolve, int, local, method, obj, remote, str } from "../../src/contracts/index.ts";
import { defineDocument, type SingletonHandle } from "../../src/documents/index.ts";
import {
	allow,
	createHost,
	defineFacet,
	deny,
	type Facet,
	type FacetHost,
	type FollowObserver,
	type HostError,
} from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { constant } from "../../src/state/index.ts";
import {
	changesOf,
	deferred,
	delivered,
	failures,
	fakeTimers,
	flushed,
	holdNextCommit,
	instancesOf,
	loaded,
	memoryStore,
	must,
	rejection,
	Server,
	statesOf,
	type TestPrincipal,
	valuesOf,
} from "../support.ts";
import { waitFor } from "../wait-for.ts";
import { COUNTER, Pure, reloadApp, servePure } from "./fixtures/object.ts";

describe('reload: fates (decision "Reload restarts every affected object")', () => {
	it("restarts a live object: its documents kept, new code for new calls", async () => {
		const { host } = await loaded((h) => servePure(h, "v1", 1));
		const pure = await host.get(Pure, {}, context);
		await pure.bump(context);
		const report = await reloadApp(host, (h) => servePure(h, "v2", 10));
		expect(report.objects).toEqual([{ object: "app.pure", kind: "restarted" }]);
		await flushed();
		expect(pure.state.value).toEqual({ kind: "live" });
		expect(pure.label.value).toBe("v2");
		expect(await pure.bump(context)).toBe(11);
		await host.close(context);
	});

	it("shows the old attempt live while it drains, closes its natives with reason reload, then opens the new ones", async () => {
		const closes: string[] = [];
		const serve = (h: FacetHost, label: string, by: number, gates: Promise<void>[] = []) =>
			h.serve(Pure, (_, self) => {
				const doc = self.document(defineDocument("pure", COUNTER));
				self.open(
					async () => label,
					(value, reason) => {
						closes.push(`${value} ${reason.kind}`);
					},
				);
				return {
					n: self.derive([doc], ([d]) => d.n),
					label: constant(label),
					bump: async (ctx: Context) => {
						await gates.shift();
						await doc.change((draft) => {
							draft.n += by;
						}, ctx);
						closes.push(`bump done on ${label}`);
						return doc.value.n;
					},
				};
			});
		const gate = deferred();
		const { host } = await loaded((h) => serve(h, "v1", 1, [gate.promise]));
		const pure = await host.get(Pure, {}, context);
		const running = pure.bump(context);
		await flushed();
		const report = await reloadApp(host, (h) => serve(h, "v2", 10));
		expect(report.objects).toEqual([{ object: "app.pure", kind: "restarted" }]);
		// The old attempt binds this reference's version: it sees it live while it drains (rule 5).
		expect(pure.state.value).toEqual({ kind: "live" });
		// A new call waits at the gate until the new attempt is live.
		const waiting = pure.bump(context);
		await flushed();
		expect(closes).toEqual([]);
		gate.resolve();
		expect(await running).toBe(1);
		expect(await waiting).toBe(11);
		expect(closes).toEqual(["bump done on v1", "v1 reload", "bump done on v2"]);
		expect(pure.label.value).toBe("v2");
		await host.close(context);
	});

	it("ends the objects of a removed type: its holders wait not_served, and bind again when it is served again", async () => {
		const { host, errors } = await loaded((h) => servePure(h, "v1", 1));
		const pure = host.hold(Pure, {}, context);
		await flushed();
		await pure.bump(context);
		const label = await pure.label.watch(context);
		const frames = changesOf(label);
		const report = await host.reload([], context);
		expect(report).toEqual({
			plugins: { added: [], changed: [], removed: ["@test/app"] },
			failed: [],
			objects: [{ object: "app.pure", kind: "ended" }],
		});
		expect(pure.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { code: "unavailable", message: "app.pure is not served here" } },
		});
		// The member keeps its last value while waiting.
		expect(pure.label.value).toBe("v1");
		await host.reload([{ name: "@test/app", facet: defineFacet((h) => servePure(h, "v2", 1)) }], context);
		await flushed();
		expect(pure.state.value).toEqual({ kind: "live" });
		// A new object: in-memory documents went with the old one.
		expect(pure.n.value).toBe(0);
		await delivered();
		// The removal's failure once, then the new object's value, whole.
		expect(valuesOf(frames)).toEqual([{ failed: "app.pure is not served here" }, "v2"]);
		expect(failures(errors)).toEqual([]);
		await host.close(context);
	});

	it("a live local dependent of a removed type keeps its last value; served again, its derive heals (one frame)", async () => {
		const Panel = local("app.panel", { version: 1, params: {}, members: { text: str() } });
		const panel = defineFacet((h) =>
			h.serve(Panel, (_, self) => {
				const pure = self.get(Pure, {});
				return { text: self.derive([pure.label], ([label]) => `panel ${label}`) };
			}),
		);
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@test/app", facet: defineFacet((h) => servePure(h, "v1", 1)) },
				{ name: "@test/panel", facet: panel },
			],
			context,
		);
		const view = await host.get(Panel, {}, context);
		const text = changesOf(await view.text.watch(context));
		await host.reload([{ name: "@test/panel", facet: panel }], context);
		expect(view.state.value).toEqual({ kind: "live" });
		expect(view.text.value).toBe("panel v1");
		await host.reload(
			[
				{ name: "@test/app", facet: defineFacet((h) => servePure(h, "v2", 1)) },
				{ name: "@test/panel", facet: panel },
			],
			context,
		);
		await flushed();
		expect(view.text.value).toBe("panel v2");
		await delivered();
		expect(valuesOf(text)).toEqual(["panel v2"]);
		await host.close(context);
	});

	it("retries a failed object on the new code", async () => {
		const { host } = await loaded((h) =>
			h.serve(Pure, () => {
				throw new Error("bug");
			}),
		);
		const pure = host.hold(Pure, {}, context);
		await flushed();
		expect(pure.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
		const report = await reloadApp(host, (h) => servePure(h, "fixed", 1));
		expect(report.objects).toEqual([{ object: "app.pure", kind: "retried" }]);
		await flushed();
		expect(pure.state.value).toEqual({ kind: "live" });
		expect(pure.label.value).toBe("fixed");
		await host.close(context);
	});

	it("reports a restart parked whose new factory needs a missing dependency; it goes live once that is served", async () => {
		const Dep = local("app.dep", { version: 1, params: {}, members: { name: str() } });
		const { host } = await loaded((h) => servePure(h, "v1", 1));
		const pure = await host.get(Pure, {}, context);
		const needsDep = (h: FacetHost) =>
			h.serve(Pure, (_, self) => {
				const dep = self.get(Dep, {});
				return {
					n: constant(0),
					label: self.derive([dep.name], ([name]) => `with ${name}`),
					bump: async () => 0,
				};
			});
		const report = await reloadApp(host, needsDep);
		expect(report.objects).toMatchObject([
			{
				object: "app.pure",
				kind: "parked",
				cause: { kind: "waiting" },
			},
		]);
		const restart = report.objects.at(0);
		expect(restart?.kind === "parked" && restart.cause.error.message).toContain("app.dep");
		expect(pure.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		expect(await rejection(pure.bump(context))).toMatchObject({ code: "unavailable" });
		await host.reload(
			[
				{ name: "@test/app", facet: defineFacet(needsDep) },
				{ name: "@test/dep", facet: defineFacet((h) => h.serve(Dep, () => ({ name: constant("dep") }))) },
			],
			context,
		);
		await flushed();
		expect(pure.state.value).toEqual({ kind: "live" });
		expect(pure.label.value).toBe("with dep");
		await host.close(context);
	});
});

/**
 * A dependency that is down until `up()`: `Flaky`, served by `facet`, whose native's open throws while it is down (a
 * reference's `retry()` tries again), and `needsFlaky`, which serves `Pure` labelled "v2" holding `Flaky { id: 1 }`.
 */
function flakyDependency() {
	const Flaky = local("app.flaky", { version: 1, params: { id: int() }, members: { name: str() } });
	let failing = true;
	const facet = defineFacet((h) =>
		h.serve(Flaky, (_, self) => {
			self.open(
				async () => {
					if (failing) {
						throw new Error("flaky is down");
					}
					return null;
				},
				() => {},
			);
			return { name: constant("flaky") };
		}),
	);
	const needsFlaky = (h: FacetHost) =>
		h.serve(Pure, (_, self) => {
			self.get(Flaky, { id: 1 });
			return { n: constant(0), label: constant("v2"), bump: async () => 2 };
		});
	const up = () => {
		failing = false;
	};
	return { Flaky, facet, needsFlaky, up };
}

/** The source of `Guarded`'s admission: whether its door is open. */
const Door = local("app.door", { version: 1, params: {}, members: { open: bool() } });

/** An admitted type whose admission reads `Door`; `code` names the code that built it. */
const Guarded = remote("app.guarded", {
	version: 1,
	params: { id: str() },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { code: str() },
});

/** A plugin serving `Door`, open. */
const doorPlugin = defineFacet<TestPrincipal>((h) => h.serve(Door, () => ({ open: constant(true) })));

/**
 * A plugin serving `Guarded` and `Pure` as code `code`: each `Guarded` factory run is logged in `built`; `Guarded`
 * lingers `linger` ms after its last reference.
 */
function guardedPlugin(code: string, built: string[], linger?: number) {
	return defineFacet<TestPrincipal>((h) => {
		h.serve(
			Guarded,
			({ id }) => {
				built.push(`${id} ${code}`);
				return { code: constant(code) };
			},
			{
				admit: (_params, _principal, self) =>
					self.derive([self.get(Door, {}).open], ([open]) => (open ? allow({}) : deny("closed"))),
				linger,
			},
		);
		servePure(h, code, 1);
	});
}

/**
 * A server with `@test/door` and `@test/guarded` (code `v1`), its errors, and `reload(door, guarded)`; without `door` the
 * reload removes `@test/door`.
 */
async function guardedServer(built: string[], linger?: number) {
	const errors: HostError[] = [];
	const host = createHost<TestPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		onError: (error) => errors.push(error),
	});
	const plugins = (door: Facet<TestPrincipal> | undefined, guarded: Facet<TestPrincipal>) => [
		...(door === undefined ? [] : [{ name: "@test/door", facet: door }]),
		{ name: "@test/guarded", facet: guarded },
	];
	await host.load(plugins(doorPlugin, guardedPlugin("v1", built, linger)), context);
	const reload = (door: Facet<TestPrincipal> | undefined, guarded: Facet<TestPrincipal>) =>
		host.reload(plugins(door, guarded), context);
	return { host, errors, reload };
}

describe("reload: a fate is decided when it starts", () => {
	it("an object that left the live state after staging takes the fate it has then: the restarts before it get their successors", async () => {
		const built: string[] = [];
		const { host, errors, reload } = await guardedServer(built, 60_000);
		const v2 = guardedPlugin("v2", built, 60_000);
		const pure = await host.get(Pure, {}, context);
		const guarded = await host.get(Guarded, { id: "a" }, context);
		guarded.release();
		await flushed();
		// Staging plans a restart for the lingering `Guarded`; the end of `Door`, its admission's source, ends it before
		// that restart starts.
		const report = await reload(undefined, v2);
		expect(report.objects).toEqual([
			{ object: "app.door", kind: "ended" },
			{ object: "app.pure", kind: "restarted" },
			{ object: "app.guarded(a)", kind: "ended" },
		]);
		await flushed();
		expect(pure.state.value).toEqual({ kind: "live" });
		expect(pure.label.value).toBe("v2");
		// The next object of the identity starts on the new code.
		await reload(doorPlugin, v2);
		expect((await host.get(Guarded, { id: "a" }, context)).code.value).toBe("v2");
		// The new factory's rehearsal in staging, then its run.
		expect(built).toEqual(["a v1", "a v2", "a v2"]);
		expect(failures(errors)).toEqual([]);
		await host.close(context);
	});

	it("an end fate that rebuilds a dependent: the reload completes, the dependent retries on the new code, an unrelated restart goes live", async () => {
		const built: string[] = [];
		const { host, errors, reload } = await guardedServer(built);
		const v2 = guardedPlugin("v2", built);
		const pure = await host.get(Pure, {}, context);
		const guarded = await host.get(Guarded, { id: "a" }, context);
		const objects = instancesOf(ChordObject, "reload");
		// The end of `Door` rebuilds `Guarded` (its admission's source went) before its fate starts: a retry, which parks
		// on the missing source.
		const report = await reload(undefined, v2);
		// No old attempt drains: a restart here drained the rebuild's fresh attempt as if it were the live one.
		const object = objects.map((each) => each.deref()).find((each) => each?.label === "app.guarded(a)");
		expect(object?.openOldAttempt).toBeUndefined();
		expect(report.objects).toMatchObject([
			{ object: "app.door", kind: "ended" },
			{ object: "app.pure", kind: "restarted" },
			{
				object: "app.guarded(a)",
				kind: "parked",
				cause: {
					kind: "waiting",
					error: { message: "waiting for app.door: app.door is not served here" },
				},
			},
		]);
		await flushed();
		expect(pure.state.value).toEqual({ kind: "live" });
		expect(pure.label.value).toBe("v2");
		expect(guarded.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		await reload(doorPlugin, v2);
		await flushed();
		expect(guarded.state.value).toEqual({ kind: "live" });
		expect(guarded.code.value).toBe("v2");
		// The new factory's rehearsal in staging, then its run.
		expect(built).toEqual(["a v1", "a v2", "a v2"]);
		expect(failures(errors)).toEqual([]);
		await host.close(context);
	});
});

describe("reload: app code inside a fate's start", () => {
	/** A type with params: it ends with its last reference. */
	const Session = local("app.session", { version: 1, params: { id: str() }, members: { code: str() } });

	it("a routine's abort listener that releases the last hold ends the object: its restart starts nothing", async () => {
		const opened: string[] = [];
		const routineRuns = deferred();
		let release = () => {};
		const plugin = (code: string) =>
			defineFacet((h) =>
				h.serve(Session, (_, self) => {
					self.open(
						async () => {
							opened.push(code);
						},
						() => {},
					);
					if (code === "v1") {
						// The routine stops at the restart: its abort listener releases the object's last hold.
						self.onLive(async (routine) => {
							await new Promise<void>((resolve) => {
								must(routine.abortSignal).addEventListener(
									"abort",
									() => {
										release();
										resolve();
									},
									{ once: true },
								);
								routineRuns.resolve();
							});
						});
					}
					return { code: constant(code) };
				}),
			);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: plugin("v1") }], context);
		const session = await host.get(Session, { id: "only" }, context);
		release = () => session.release();
		await routineRuns.promise;
		const report = await host.reload([{ name: "@test/app", facet: plugin("v2") }], context);
		await flushed();
		expect(report.objects).toEqual([{ object: "app.session(only)", kind: "ended" }]);
		expect(opened).toEqual(["v1"]);
		await host.close(context);
	});

	it("an opener's abort listener that releases the last hold ends the object: its retry starts nothing", async () => {
		const opened: string[] = [];
		const opening = deferred();
		let release = () => {};
		const plugin = (code: string) =>
			defineFacet((h) =>
				h.serve(Session, (_, self) => {
					self.open(
						async (opener) => {
							opened.push(code);
							// The retry seals the activating attempt: the open's abort listener releases the last hold.
							if (code === "v1") {
								await new Promise<void>((resolve) => {
									must(opener.abortSignal).addEventListener(
										"abort",
										() => {
											release();
											resolve();
										},
										{ once: true },
									);
									opening.resolve();
								});
							}
						},
						() => {},
					);
					return { code: constant(code) };
				}),
			);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: plugin("v1") }], context);
		const hold = host.hold(Session, { id: "only" }, context);
		release = () => hold.release();
		await opening.promise;
		const report = await host.reload([{ name: "@test/app", facet: plugin("v2") }], context);
		await flushed();
		expect(report.objects).toEqual([{ object: "app.session(only)", kind: "ended" }]);
		expect(opened).toEqual(["v1"]);
		await host.close(context);
	});
});

describe("reload: who owns an attempt's teardown when app code moves the object", () => {
	it("an object ended by a routine's abort listener drains its running method before closing its native", async () => {
		const Gated = local("app.gated", { version: 1, params: { id: str() }, members: { run: method() } });
		const trace: string[] = [];
		const entered = deferred();
		const finish = deferred();
		const routineRuns = deferred();
		let release = () => {};
		const plugin = (code: string) =>
			defineFacet((h) =>
				h.serve(Gated, (_, self) => {
					self.open(
						async () => {
							trace.push("open");
						},
						() => {
							trace.push("close");
						},
					);
					if (code === "v1") {
						// The routine stops at the restart: its abort listener releases the last hold.
						self.onLive(async (routine) => {
							await new Promise<void>((resolve) => {
								must(routine.abortSignal).addEventListener(
									"abort",
									() => {
										release();
										resolve();
									},
									{ once: true },
								);
								routineRuns.resolve();
							});
						});
					}
					return {
						run: async () => {
							entered.resolve();
							await finish.promise;
							trace.push("handler finished");
							return null;
						},
					};
				}),
			);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: plugin("v1") }], context);
		const gated = await host.get(Gated, { id: "x" }, context);
		release = () => gated.release();
		await routineRuns.promise;
		const answered = gated.run(context).catch(() => {});
		await entered.promise;
		const report = await host.reload([{ name: "@test/app", facet: plugin("v2") }], context);
		expect(report.objects).toEqual([{ object: "app.gated(x)", kind: "ended" }]);
		await flushed();
		finish.resolve();
		await answered;
		await flushed();
		// Its end owns the old attempt: the native closes once the handler unwound.
		expect(trace).toEqual(["open", "handler finished", "close"]);
		await host.close(context);
	});

	it("an opener's abort listener that readmits the object hands the old attempt's teardown to the rebuild: its late native closes once", async () => {
		const Gate = local("app.gate", { version: 1, params: {}, members: { v: str() } });
		const Session = remote("app.session", {
			version: 1,
			params: { id: str() },
			hostAddress: () => Server(),
			admission: obj({}),
			state: { v: str() },
		});
		const entered = deferred();
		const native = Promise.withResolvers<string>();
		const closed: string[] = [];
		let gateObserver: FollowObserver<unknown> | undefined;
		const gate = defineFacet<TestPrincipal>((h) =>
			h.serve(Gate, (_, self) => ({
				v: self.follow(async (observer) => {
					gateObserver = observer;
					return { value: "allow", detach() {} };
				}),
			})),
		);
		const plugin = (code: string) =>
			defineFacet<TestPrincipal>((h) =>
				h.serve(
					Session,
					(_params, _principal, _admitted, self) => {
						if (code === "v1") {
							self.open(
								async (opener) => {
									// The retry seals this attempt: the abort fails the admission's source, which readmits it.
									must(opener.abortSignal).addEventListener(
										"abort",
										() => must(gateObserver).end({ kind: "failed", error: new Error("source stopped") }),
										{ once: true },
									);
									entered.resolve();
									return await native.promise;
								},
								(value) => {
									closed.push(value);
								},
							);
						}
						return { v: constant(code) };
					},
					{ admit: (_params, _principal, self) => self.derive([self.get(Gate, {}).v], () => allow({})) },
				),
			);
		const host = createHost<TestPrincipal>({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		await host.load(
			[
				{ name: "@test/gate", facet: gate },
				{ name: "@test/app", facet: plugin("v1") },
			],
			context,
		);
		const session = host.hold(Session, { id: "x" }, context);
		await entered.promise;
		const report = await host.reload(
			[
				{ name: "@test/gate", facet: gate },
				{ name: "@test/app", facet: plugin("v2") },
			],
			context,
		);
		// The rebuild's attempt, on the new code, is the retry: it parks on the failed source.
		expect(report.objects[0].kind).toBe("parked");
		await flushed();
		native.resolve("old native");
		await flushed();
		expect(closed).toEqual(["old native"]);
		session.release();
		await host.close(context);
	});

	it("a successor replaced before it bound passes the old attempt's holds on: the dependency stays until the last successor binds", async () => {
		const Resource = local("app.resource", { version: 1, params: { id: str() }, members: { v: str() } });
		const Consumer = local("app.consumer", { version: 1, params: {}, members: { run: method(), v: str() } });
		const trace: string[] = [];
		const entered = deferred();
		const finish = deferred();
		const resource = defineFacet((h) =>
			h.serve(Resource, (_, self) => {
				self.open(
					async () => {
						trace.push("open");
					},
					() => {
						trace.push("close");
					},
				);
				return { v: constant("r") };
			}),
		);
		// Every version holds the one resource, which nothing else holds.
		const consumer = (code: string) =>
			defineFacet((h) =>
				h.serve(Consumer, (_, self) => {
					self.get(Resource, { id: "only" });
					return {
						v: constant(code),
						run: async () => {
							entered.resolve();
							await finish.promise;
							return null;
						},
					};
				}),
			);
		const plugins = (code: string) => [
			{ name: "@test/resource", facet: resource },
			{ name: "@test/app", facet: consumer(code) },
		];
		const host = createHost({ onError: () => {} });
		await host.load(plugins("v1"), context);
		const ref = await host.get(Consumer, {}, context);
		const call = ref.run(context);
		await entered.promise;
		// v2's restart waits for the v1 call to drain; v3 then replaces v2's successor before it ran.
		expect((await host.reload(plugins("v2"), context)).objects).toEqual([
			{ object: "app.consumer", kind: "restarted" },
		]);
		expect((await host.reload(plugins("v3"), context)).objects).toEqual([
			{ object: "app.consumer", kind: "retried" },
		]);
		finish.resolve();
		await call;
		await flushed();
		expect(ref.v.value).toBe("v3");
		expect(trace).toEqual(["open"]);
		await host.close(context);
	});
});

describe("reload: a replaced parked attempt's close never waits for its successor", () => {
	fakeTimers();

	it("a parked successor replaced twice while its predecessor drains goes live: its close does not wait on its own handover", async () => {
		const Held = remote("app.held", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			admission: obj({}),
			state: { v: str() },
			methods: { run: method() },
		});
		const running = deferred();
		const drained = deferred();
		// v2's admission denies: its attempt parks; the others admit.
		const plugins = (code: string) => [
			{
				name: "@test/app",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(
						Held,
						() => ({
							v: constant(code),
							run: async () => {
								running.resolve();
								await drained.promise;
								return null;
							},
						}),
						{ admit: () => constant(code === "v2" ? deny("paused") : allow({})) },
					),
				),
			},
		];
		const host = createHost<TestPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			onError: () => {},
			readyTimeout: 50,
			reloadDrainTimeout: 2_000,
		});
		await host.load(plugins("v1"), context);
		const held = await host.get(Held, {}, context);
		const call = held.run(context).catch(() => {});
		await running.promise;
		// v2 restarts (its successor parks denied), v3 replaces that parked attempt, v4 replaces v3 before v1's call ends.
		for (const code of ["v2", "v3", "v4"]) {
			await host.reload(plugins(code), context);
			await flushed();
		}
		drained.resolve();
		await call;
		await flushed();
		// Past the ready timeout: v4 waited for no ending that needed v4 itself.
		await vi.advanceTimersByTimeAsync(51);
		await flushed();
		expect(held.state.value).toEqual({ kind: "live" });
		expect(held.v.value).toBe("v4");
		await host.close(context);
	});
});

describe("reload: the holds kept for a successor go once its factory bound its requests", () => {
	/** A dependency that logs its opens and closes. */
	const Dep = local("app.dep", { version: 1, params: { id: str() }, members: { n: int() } });
	/** A source that loads until `gate` resolves: an admission reading it parks meanwhile. */
	const Slow = local("app.slow", { version: 1, params: { id: str() }, members: { n: int() } });

	/** A plugin serving `Dep` (its opens and closes in `trace`) and `Slow` (open once `gate` resolves). */
	function depsFacet(trace: string[], gate: Promise<void>) {
		return defineFacet<TestPrincipal>((h) => {
			h.serve(Dep, (_, self) => {
				self.open(
					async () => {
						trace.push("open dep");
					},
					() => {
						trace.push("close dep");
					},
				);
				return { n: constant(1) };
			});
			h.serve(Slow, (_, self) => {
				self.open(
					async () => {
						await gate;
					},
					() => {},
				);
				return { n: constant(1) };
			});
		});
	}

	/** A host serving `deps` and `admitted`, as the server. */
	async function serverWith(deps: Facet<TestPrincipal>, admitted: Facet<TestPrincipal>) {
		const host = createHost<TestPrincipal>({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		await host.load(
			[
				{ name: "@test/deps", facet: deps },
				{ name: "@test/app", facet: admitted },
			],
			context,
		);
		return host;
	}

	it("a restart whose new admission parks on a loading source keeps the old dependency until the factory bound it", async () => {
		const Gated = remote("app.gated", {
			version: 1,
			params: { id: str() },
			hostAddress: () => Server(),
			admission: obj({}),
			state: { code: str() },
		});
		// Every version's factory holds `Dep(only)`; v2's admission reads `Slow`, still loading.
		const gated = (code: string) =>
			defineFacet<TestPrincipal>((h) =>
				h.serve(
					Gated,
					(_params, _principal, _admitted, self) => {
						self.get(Dep, { id: "only" });
						return { code: constant(code) };
					},
					{
						admit: (_params, _principal, self) =>
							code === "v1"
								? constant(allow({}))
								: self.derive([self.get(Slow, { id: "s" }).n], () => allow({})),
					},
				),
			);
		const trace: string[] = [];
		const gate = deferred();
		const deps = depsFacet(trace, gate.promise);
		const host = await serverWith(deps, gated("v1"));
		const ref = await host.get(Gated, { id: "a" }, context);
		await host.reload(
			[
				{ name: "@test/deps", facet: deps },
				{ name: "@test/app", facet: gated("v2") },
			],
			context,
		);
		await flushed();
		gate.resolve();
		await waitFor(() => expect(ref.code.value).toBe("v2"));
		expect(trace).toEqual(["open dep"]);
		await host.close(context);
	});

	it("two reloads in a row of an object parked at its admission: it goes live once the source does", async () => {
		const Parked = remote("app.parked", {
			version: 1,
			params: { id: str() },
			hostAddress: () => Server(),
			admission: obj({}),
			state: { code: str() },
		});
		const parked = (code: string) =>
			defineFacet<TestPrincipal>((h) =>
				h.serve(Parked, () => ({ code: constant(code) }), {
					admit: (_params, _principal, self) => self.derive([self.get(Slow, { id: "s" }).n], () => allow({})),
				}),
			);
		const gate = deferred();
		const deps = depsFacet([], gate.promise);
		const host = await serverWith(deps, parked("v1"));
		const ref = host.hold(Parked, { id: "a" }, context);
		await flushed();
		// Each reload replaces the attempt parked at its admission: neither replaced attempt's close may wait for the next.
		for (const code of ["v2", "v3"]) {
			const report = await host.reload(
				[
					{ name: "@test/deps", facet: deps },
					{ name: "@test/app", facet: parked(code) },
				],
				context,
			);
			// Its retry parks on the loading source again.
			expect(report.objects).toMatchObject([{ object: "app.parked(a)", kind: "parked" }]);
		}
		gate.resolve();
		await waitFor(() => expect(ref.code.value).toBe("v3"));
		ref.release();
		await host.close(context);
	});
});

describe("reload: a successor that fails at its ready timeout lets the holds kept for it go", () => {
	fakeTimers();

	it("the old attempt's only dependency closes once it drained, though the successor timed out before its binds", async () => {
		const Dep = local("app.dep", { version: 1, params: { id: str() }, members: { v: str() } });
		const App = local("app.held", { version: 1, params: {}, members: { run: method(), v: str() } });
		const trace: string[] = [];
		const entered = deferred();
		const drain = deferred();
		const dep = defineFacet((h) =>
			h.serve(Dep, (_, self) => {
				self.open(
					async () => {
						trace.push("open");
					},
					() => {
						trace.push("close");
					},
				);
				return { v: constant("r") };
			}),
		);
		// Only v1 holds the dependency; its call keeps the restart's drain open past the ready timeout.
		const app = (code: string) =>
			defineFacet((h) =>
				h.serve(App, (_, self) => {
					if (code === "v1") {
						self.get(Dep, { id: "only" });
					}
					return {
						v: constant(code),
						run: async () => {
							entered.resolve();
							await drain.promise;
							return null;
						},
					};
				}),
			);
		const plugins = (code: string) => [
			{ name: "@test/dep", facet: dep },
			{ name: "@test/app", facet: app(code) },
		];
		const host = createHost({ readyTimeout: 50, reloadDrainTimeout: 2_000, onError: () => {} });
		await host.load(plugins("v1"), context);
		const ref = await host.get(App, {}, context);
		const call = ref.run(context).catch(() => {});
		await entered.promise;
		await host.reload(plugins("v2"), context);
		await flushed();
		await vi.advanceTimersByTimeAsync(51);
		await flushed();
		expect(ref.state.value.kind).toBe("failed");
		drain.resolve();
		await call;
		await flushed();
		// Without a retry: the successor took nothing, so the old attempt's hold went with its end.
		expect(trace).toEqual(["open", "close"]);
		ref.retry();
		await flushed();
		expect(ref.v.value).toBe("v2");
		expect(trace).toEqual(["open", "close"]);
		await host.close(context);
	});
});

describe("reload: a restart's readiness while the old attempt drains", () => {
	it("shows a failed request while it lasts: a request that recovers shows the object live again, new calls wait", async () => {
		const { Flaky, facet: flaky, needsFlaky, up } = flakyDependency();
		const gate = deferred();
		const gates = [gate.promise];
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@test/app", facet: defineFacet((h) => servePure(h, "v1", 1, gates)) },
				{ name: "@test/flaky", facet: flaky },
			],
			context,
		);
		const pure = await host.get(Pure, {}, context);
		const down = host.hold(Flaky, { id: 1 }, context);
		await waitFor(() => expect(down.state.value.kind).toBe("failed"));
		const running = pure.bump(context);
		await flushed();
		await host.reload(
			[
				{ name: "@test/app", facet: defineFacet(needsFlaky) },
				{ name: "@test/flaky", facet: flaky },
			],
			context,
		);
		// The successor's request failed: holders see it while it lasts (old work still runs on the old attempt).
		expect(pure.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		up();
		down.retry();
		await waitFor(() => expect(down.state.value.kind).toBe("live"));
		// Recovered during the drain: the old attempt is shown again, and a new call waits for the new code.
		expect(pure.state.value).toEqual({ kind: "live" });
		const next = pure.bump(context);
		gate.resolve();
		expect(await running).toBe(1);
		expect(await next).toBe(2);
		expect(pure.label.value).toBe("v2");
		down.release();
		await host.close(context);
	});

	it("follows a request that recovers after the old attempt's seal until its end: never a stale failure", async () => {
		const { Flaky, facet: flaky, needsFlaky, up } = flakyDependency();
		const closing = deferred();
		// The old code's native closes once `closing` resolves: until then its sealed attempt has not ended.
		const v1 = defineFacet((h) =>
			h.serve(Pure, (_, self) => {
				self.open(
					async () => null,
					() => closing.promise,
				);
				return { n: constant(0), label: constant("v1"), bump: async () => 1 };
			}),
		);
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@test/app", facet: v1 },
				{ name: "@test/flaky", facet: flaky },
			],
			context,
		);
		const pure = await host.get(Pure, {}, context);
		const down = host.hold(Flaky, { id: 1 }, context);
		await vi.waitFor(() => expect(down.state.value.kind).toBe("failed"));
		await host.reload(
			[
				{ name: "@test/app", facet: defineFacet(needsFlaky) },
				{ name: "@test/flaky", facet: flaky },
			],
			context,
		);
		await flushed();
		// A failed request counts as ready: the old attempt drained and was sealed; the successor shows the failure.
		expect(pure.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		up();
		down.retry();
		await vi.waitFor(() => expect(down.state.value.kind).toBe("live"));
		await flushed();
		// Recovered while the old attempt's native closes: holders see the successor loading again.
		expect(pure.state.value).toEqual({ kind: "loading" });
		closing.resolve();
		await vi.waitFor(() => expect(pure.state.value).toEqual({ kind: "live" }));
		expect(pure.label.value).toBe("v2");
		down.release();
		await host.close(context);
	});

	it("binds once every fate of the reload started: a dependent restarted before its raised provider is never refused", async () => {
		const Source = local("app.source", { version: 1, params: {}, members: { x: method(undefined, str()) } });
		const SourceV2 = evolve(Source, (e) => e.addState("extra", str()));
		const Reader = local("app.reader", { version: 1, params: {}, members: { read: method(undefined, str()) } });
		const plugin = (raised: boolean) =>
			defineFacet((h) => {
				// Host-lifetime objects, made at load in this order: the reader's old code needs no source, so it goes live
				// first and its fate comes first.
				h.serve(Reader, (_, self) => {
					if (!raised) {
						return { read: async () => "old reader" };
					}
					const source = self.get(SourceV2, {});
					return { read: async (ctx: Context) => `new reader -> ${await source.x(ctx)}` };
				});
				if (raised) {
					h.serve(SourceV2, () => ({ extra: constant("x"), x: async () => "new source" }));
				} else {
					h.serve(Source, () => ({ x: async () => "old source" }));
				}
			});
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: plugin(false) }], context);
		const reader = await host.get(Reader, {}, context);
		const states = statesOf(await reader.state.watch(context));
		const report = await host.reload([{ name: "@test/app", facet: plugin(true) }], context);
		expect(report.objects.map(({ object }) => object)).toEqual(["app.reader", "app.source"]);
		expect(await reader.read(context)).toBe("new reader -> new source");
		await delivered();
		// Its readiness bound the source's new code, never the old code, which does not serve the raised version.
		expect(states.filter((state) => state.startsWith("failed"))).toEqual([]);
		await host.close(context);
	});
});

describe("reload: a parked attempt's handover (fix round 1)", () => {
	it("binds replacement requests before releasing the parked predecessor's", async () => {
		const A = local("sol.parked", { version: 1, params: {}, members: {} });
		const B = local("sol.native", { version: 1, params: { id: int() }, members: {} });
		const Missing = local("sol.missing", { version: 1, params: {}, members: {} });
		let opens = 0;
		let closes = 0;
		const b = defineFacet((h) =>
			h.serve(B, (_, self) => {
				self.open(
					async () => ++opens,
					() => {
						closes++;
					},
				);
				return {};
			}),
		);
		const a = () =>
			defineFacet((h) =>
				h.serve(A, (_, self) => {
					self.get(B, { id: 1 });
					self.get(Missing, {});
					return {};
				}),
			);
		const host = createHost({ onError: () => {} });
		try {
			await host.load(
				[
					{ name: "@sol/b", facet: b },
					{ name: "@sol/a", facet: a() },
				],
				context,
			);
			expect({ opens, closes }).toEqual({ opens: 1, closes: 0 });
			await host.reload(
				[
					{ name: "@sol/b", facet: b },
					{ name: "@sol/a", facet: a() },
				],
				context,
			);
			await delivered();
			expect({ opens, closes }).toEqual({ opens: 1, closes: 0 });
		} finally {
			await host.close(context);
		}
	});
});

describe("reload: a reference detaching from a parked restart's old attempt (Opus G1)", () => {
	it("follows the old instance while its call drains, then keeps its last value with the failure once", async () => {
		const Missing = local("app.missing", { version: 1, params: {}, members: {} });
		const gate = deferred();
		const { host } = await loaded((h) => servePure(h, "v1", 1, [gate.promise]), { closeTimeout: 60_000 });
		const pure = await host.get(Pure, {}, context);
		const calls = changesOf(await pure.n.watch(context));
		const bumping = pure.bump(context);
		await flushed();
		const parked = defineFacet((h) =>
			h.serve(Pure, (_, self) => {
				self.get(Missing, {});
				return { n: constant(9), label: constant("v2"), bump: async () => 0 };
			}),
		);
		const report = await host.reload([{ name: "@test/app", facet: parked }], context);
		expect(report.objects[0]).toMatchObject({ kind: "parked" });
		expect(pure.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		// The old attempt's call still commits: the reference follows it until it ended.
		gate.resolve();
		expect(await bumping).toBe(1);
		await delivered();
		expect([pure.n.value, calls.map((call) => call.kind), valuesOf(calls)[0]]).toEqual([1, ["value", "failed"], 1]);
		await host.close(context);
	});
});

describe("a native restart: references take their last values after the admitted commits (final review)", () => {
	it("keeps the value of a commit admitted before the restart's seal while the new instance opens (Sol, G1)", async () => {
		const Type = local("app.restart-admitted", { version: 1, params: {}, members: { x: obj({ n: int() }) } });
		const Doc = defineDocument("doc", {
			version: 1,
			schema: obj({ n: int() }),
			initial: () => ({ n: 0 }),
			persist: true,
			checkpointWhen: () => false,
		});
		const facet = (open: () => Promise<number>) =>
			defineFacet((h) =>
				h.serve(Type, (_, self) => {
					counter = self.document(Doc);
					self.open(open, () => {});
					return { x: counter };
				}),
			);
		const store = await memoryStore();
		const host = createHost({ store, onError: () => {} });
		const opening = Promise.withResolvers<number>();
		let counter: SingletonHandle<{ n: number }> | undefined;
		await host.load([{ name: "@app/restart", facet: facet(async () => 0) }], context);
		const ref = await host.get(Type, {}, context);
		// A commit admitted to the store (no running call's promise), then a restart whose new native stays opening.
		const held = holdNextCommit(store);
		const outgoing = must(counter);
		const change = outgoing.change((draft) => {
			draft.n = 1;
		}, context);
		await held.entered;
		await host.reload([{ name: "@app/restart", facet: facet(() => opening.promise) }], context);
		await delivered();
		held.release();
		await change;
		await delivered();
		expect([ref.state.value.kind, ref.x.value]).toEqual(["loading", { n: 1 }]);
		opening.resolve(1);
		await host.close(context);
		await store.close(context);
	});
});
