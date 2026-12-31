// Attempt activation, declarations, calls, teardown, and telemetry.

import { createHook } from "node:async_hooks";
import { InMemoryTelemetryContext } from "@earendil-works/pi-telemetry";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context, withCancel, withTelemetry } from "../../src/context/index.ts";
import {
	arr,
	int,
	local,
	method,
	type NamedQuery,
	type OrderedRows,
	obj,
	remote,
	str,
	type TickName,
} from "../../src/contracts/index.ts";
import { broken, ChordError, isChordError } from "../../src/data/index.ts";
import { defineDocument, type SingletonHandle } from "../../src/documents/index.ts";
import {
	allow,
	createHost,
	defineFacet,
	type HostError,
	type ListHandle,
	type Reference,
	type Self,
	type StoreSelf,
	type WholeList,
} from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { defineRegistry } from "../../src/registries/index.ts";
import { constant } from "../../src/state/index.ts";
import {
	failLive,
	failures,
	fakeTimers,
	flushed,
	instancesOf,
	loaded,
	metered,
	rejection,
	Server,
	tickLabel,
	waitLive,
} from "../support.ts";
import { List, Page } from "./fixtures/object.ts";

describe("failure kinds", () => {
	it("a derive throwing a value with no string form: its activation fails broken, nothing is left unhandled", async () => {
		const Odd = local("gc.odd", { version: 1, params: {}, members: { n: int() } });
		const { host, errors } = await loaded((h) =>
			h.serve(Odd, (_, self) => ({
				n: self.derive([], () => {
					throw Object.create(null);
				}),
			})),
		);
		expect(failures(errors)).toEqual(["gc.odd: broken"]);
		await host.close(context);
	});

	const Broken = local("app.broken", { version: 1, params: { id: int() }, members: { label: str() } });
	const Bad = defineDocument("bad", { schema: obj({ n: int() }), version: 1, initial: () => ({ n: "x" }) as never });

	it.each<[string, (self: Self) => unknown, string]>([
		[
			"a throwing factory",
			() => {
				throw new Error("factory threw");
			},
			"app.broken(1): factory threw",
		],
		["a missing member", () => ({}), "app.broken(1): label: a state member is a JSON watchable"],
		["an unknown member", () => ({ label: constant(""), extra: 1 }), "app.broken(1): extra: not a member"],
		[
			"a native watchable as state (Q14)",
			() => ({ label: { value: "x", watch: async () => ({}) } }),
			"app.broken(1): label: a state member is a JSON watchable",
		],
		[
			"a throwing first derive",
			(self) => ({
				label: self.derive([], () => {
					throw new Error("derive threw");
				}),
			}),
			"app.broken(1): derive threw",
		],
		[
			"an initial() that fails its schema",
			(self) => ({ label: self.derive([self.document(Bad)], () => "") }),
			"app.broken(1): bad: initial() does not match the schema",
		],
		[
			"an open that throws broken(error)",
			(self) => {
				self.open(
					async () => {
						throw broken(new Error("no remote configured"));
					},
					() => {},
				);
				return { label: constant("") };
			},
			"app.broken(1): no remote configured",
		],
	])(
		"%s fails broken: reported, the get rejects at once with a ChordError, nothing is left",
		async (_, factory, message) => {
			const served = vi.fn((_: { id: number }, self: Self) => factory(self) as never);
			const { host, errors } = await loaded((h) => h.serve(Broken, served));
			const error = await host.get(Broken, { id: 1 }, context).catch((error: unknown) => error);
			expect(isChordError(error) && error.message).toBe(message);
			await expect(host.get(Broken, { id: 1 }, context)).rejects.toThrow(message);
			expect(served).toHaveBeenCalledTimes(2);
			expect(failures(errors)).toEqual(["app.broken(1): broken", "app.broken(1): broken"]);
			// One report per failure: a derive throwing while its attempt activates reports no derive_failed.
			expect(errors.map(({ kind }) => kind)).toEqual(["activation_failed", "activation_failed"]);
		},
	);

	it("an open that throws fails transient: reported, the get waits through retries", async () => {
		const { host, errors } = await loaded((h) =>
			h.serve(Broken, (_, self) => {
				self.open(
					async () => {
						throw new Error("offline");
					},
					() => {},
				);
				return { label: constant("") };
			}),
		);
		expect(await rejection(host.get(Broken, { id: 1 }, context, { readyTimeout: 10 }))).toEqual({
			code: "unavailable",
			message: "app.broken(1): offline",
		});
		expect(errors).toMatchObject([
			{
				kind: "activation_failed",
				object: "app.broken(1)",
				failure: { kind: "transient", error: { code: "unavailable" } },
			},
		]);
		await host.close(context);
	});

	describe("an attempt not live within readyTimeout", () => {
		fakeTimers();

		it("is abandoned and fails transient: the opener's context aborted, what opened closed", async () => {
			let opener: Context | undefined;
			const closes: string[] = [];
			const { host, errors } = await loaded(
				(h) =>
					h.serve(Broken, (_, self) => {
						self.open(
							async () => "a",
							(value, reason) => void closes.push(`${value} ${reason.kind}`),
						);
						self.open(
							async (ctx) => {
								opener = ctx;
								return new Promise<string>(() => {});
							},
							() => {},
						);
						return { label: constant("") };
					}),
				{ readyTimeout: 100 },
			);
			const got = rejection(host.get(Broken, { id: 1 }, context, { readyTimeout: 150 }));
			await vi.advanceTimersByTimeAsync(100);
			expect([opener?.abortSignal?.aborted, closes]).toEqual([true, ["a end"]]);
			const notLive = { code: "unavailable", message: "app.broken(1): did not become live within 100 ms" };
			expect(errors).toMatchObject([{ kind: "activation_failed", failure: { kind: "transient", error: notLive } }]);
			await vi.advanceTimersByTimeAsync(50);
			expect(await got).toEqual(notLive);
		});
	});

	describe("an attempt waiting for its previous instance's teardown", () => {
		fakeTimers();

		it("is bounded by readyTimeout too: abandoned transient without running its factory, retried after it", async () => {
			const closing = Promise.withResolvers<void>();
			let factories = 0;
			const { host, errors } = await loaded(
				(h) =>
					h.serve(Page, (_, self) => {
						factories++;
						self.open(
							async () => "native",
							() => closing.promise,
						);
						return { label: constant("p"), slow: async () => null };
					}),
				{ readyTimeout: 100, closeTimeout: 10_000 },
			);
			(await host.get(Page, { id: 1 }, context)).release();
			const next = host.hold(Page, { id: 1 }, context);
			await vi.advanceTimersByTimeAsync(100);
			expect(factories).toBe(1);
			expect(errors).toMatchObject([
				{
					kind: "activation_failed",
					failure: { kind: "transient", error: { message: "app.page(1): did not become live within 100 ms" } },
				},
			]);
			closing.resolve();
			await vi.advanceTimersByTimeAsync(1_000);
			expect([factories, next.state.value]).toEqual([2, { kind: "live" }]);
		});
	});

	it("a keyed document's initial() failing its schema fails that transaction, not the object", async () => {
		const Keys = defineDocument("keys", {
			schema: obj({ n: int() }),
			version: 1,
			initial: () => ({ n: "x" }) as never,
			keyed: true,
		});
		const { host, errors } = await loaded((h) =>
			h.serve(Page, (_, self) => {
				const keys = self.document(Keys);
				return {
					label: constant("live"),
					slow: async (ctx) => {
						await keys.change("a", () => {}, ctx);
						return null;
					},
				};
			}),
		);
		const page = await host.get(Page, { id: 1 }, context);
		await expect(page.slow(context)).rejects.toThrow("keys: initial() does not match the schema");
		expect([page.label.value, errors]).toEqual(["live", []]);
	});

	it("releases the references it acquired", async () => {
		const pages = vi.fn((_: { id: number }) => ({ label: constant("p"), slow: async () => null }));
		const { host } = await loaded((h) => {
			h.serve(Broken, (_, self) => {
				const page = self.get(Page, { id: 7 });
				const label = self.derive([page.label], (): string => {
					throw new Error("late");
				});
				return { label };
			});
			h.serve(Page, pages);
		});
		await expect(host.get(Broken, { id: 1 }, context)).rejects.toThrow("late");
		expect(pages).toHaveBeenCalledTimes(1);
		await host.get(Page, { id: 7 }, context);
		expect(pages).toHaveBeenCalledTimes(2);
	});
});

describe("declarations", () => {
	it("are valid only while the factory runs", async () => {
		let later: Self | undefined;
		const { host } = await loaded((h) =>
			h.serve(Page, (_, self) => {
				later = self;
				return { label: constant(""), slow: async () => null };
			}),
		);
		await host.get(Page, { id: 1 }, context);
		expect(() => later!.document(List)).toThrow("app.page(1): self.document is valid only in the factory");
		expect(() => later!.derive([], () => 1)).toThrow("self.derive is valid only in the factory");
		expect(() => later!.get(Page, { id: 2 })).toThrow("self.get is valid only in the factory");
		expect(() =>
			later!.open(
				async () => null,
				() => {},
			),
		).toThrow("self.open is valid only in the factory");
		const Names = defineRegistry<string, number>("app.names", { version: 1 });
		expect(() => later!.registry(Names)).toThrow("self.registry is valid only in the factory");
		expect(() => later!.writable(1)).toThrow("self.writable is valid only in the factory");
		expect(() => later!.retryOn()).toThrow("self.retryOn is valid only in the factory");
	});

	it("contribute only in host-lifetime objects (R21): `Self` has no `contribute`, a declaration error at runtime", async () => {
		expectTypeOf<Self>().not.toHaveProperty("contribute");
		expectTypeOf<StoreSelf>().toHaveProperty("contribute");
		const Names = defineRegistry<string, number>("app.names", { version: 1 });
		const Store = local("app.store", { version: 1, params: {}, members: {} });
		const { host } = await loaded((h) => {
			h.serve(Names, { compose: (table) => table.length });
			h.serve(Page, (_, self) => {
				(self as unknown as StoreSelf).contribute(Names, "page");
				return { label: constant(""), slow: async () => null };
			});
			h.serve(Store, (_, self) => {
				self.contribute(Names, "a");
				self.contribute(Names, "b");
				return {};
			});
		});
		await expect(host.get(Page, { id: 1 }, context)).rejects.toThrow(
			"app.page(1): self.contribute is valid only in a local type with empty params",
		);
		await expect(host.get(Store, {}, context)).rejects.toThrow(
			"app.store: registry app.names is contributed to twice",
		);
		await host.close(context);
	});

	it("type a whole list's handle without more, a paged one's with it (ERNDL-1411)", () => {
		type Row = { readonly id: string };
		const whole = (self: Self, rows: OrderedRows<Row>, named: NamedQuery<Row, { group: string }>) =>
			[self.list("rows", rows), self.list("named", [[named, { group: "a" }]])] as const;
		const paged = (self: Self, rows: OrderedRows<Row>) => self.list("rows", rows, { first: 3 });
		expectTypeOf<ReturnType<typeof whole>>().toEqualTypeOf<readonly [WholeList<Row>, WholeList<Row>]>();
		expectTypeOf<ReturnType<typeof paged>>().toEqualTypeOf<ListHandle<Row>>();
		expectTypeOf<WholeList<Row>>().not.toHaveProperty("more");
	});

	// Round 1 (Astra): TypeScript reflects the last overload; the whole forms listed last made `Parameters` and
	// `ReturnType` of `Self["list"]` give the whole form and broke helpers typed by them.
	it("keep the paged forms last: helpers typed by Self['list'] see the options and more", () => {
		expectTypeOf<Parameters<Self["list"]>[2]>().toEqualTypeOf<{ readonly first: number }>();
		expectTypeOf<ReturnType<Self["list"]>>().toEqualTypeOf<ListHandle<unknown>>();
	});

	it("refuse a document definition declared twice", async () => {
		const Twice = local("app.twice", { version: 1, params: { n: int() }, members: {} });
		const { host } = await loaded((h) =>
			h.serve(Twice, (_, self) => {
				[self.document(List), self.document(List)];
				return {};
			}),
		);
		await expect(host.get(Twice, { n: 2 }, context)).rejects.toThrow(
			'app.twice(2): document "list" is declared twice',
		);
	});
});

describe("parked attempts (dependency model §3)", () => {
	fakeTimers();
	const View = local("app.view", { version: 1, params: {}, members: { n: int() } });
	const Missing = local("app.missing", { version: 1, params: {}, members: { n: int() } });
	/** A view with params: no host lifetime, so `load` does not wait for it. */
	const Viewer = local("app.viewer", { version: 1, params: { id: int() }, members: { n: int() } });

	it("run no timer while parked but the reports': no dependency deadline, no backoff, the factory run once", async () => {
		const factories = vi.fn();
		const { host, errors } = await loaded((h) =>
			h.serve(View, (_, self) => {
				factories();
				return { n: self.get(Missing, {}).n };
			}),
		);
		const view = host.hold(View, {}, context);
		await flushed();
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(view.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { message: "waiting for app.missing: app.missing is not served here" } },
			retryAt: undefined,
		});
		// The unbound reference's report fired after 5 s, `parked_long`'s after readyTimeout, each once; nothing else runs.
		expect(vi.getTimerCount()).toBe(0);
		const unserved = expect.objectContaining({ message: "app.missing is not served here" });
		expect([factories.mock.calls.length, errors]).toEqual([
			1,
			[
				{ kind: "unbound_long", waitingFor: "app.missing", error: unserved, since: 0 },
				{ kind: "parked_long", object: "app.view", waitingFor: "app.missing", state: "failed", since: 0 },
			],
		]);
		view.release();
	});

	it("pause the readyTimeout deadline while parked: the own steps get the budget left", async () => {
		const Slow = local("app.slow", { version: 1, params: { id: int() }, members: { n: int() } });
		const { host, errors } = await loaded(
			(h) => {
				h.serve(Slow, (_, self) => {
					self.open(
						() => new Promise((resolve) => setTimeout(resolve, 5_000)),
						() => {},
					);
					return { n: constant(1) };
				});
				h.serve(Viewer, (_, self) => {
					const slow = self.get(Slow, { id: 1 });
					self.open(
						() => new Promise(() => {}),
						() => {},
					);
					return { n: slow.n };
				});
			},
			{ readyTimeout: 10_000 },
		);
		const view = host.hold(Viewer, { id: 1 }, context);
		// Parked 5 s on its dependency; then its own open hangs: it fails 10 s after the boundary, not 10 s after start.
		await vi.advanceTimersByTimeAsync(5_000 + 9_999);
		expect(failures(errors)).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(failures(errors)).toEqual(["app.viewer(1): transient"]);
		view.release();
	});

	it("go on past the dependency check: a dependency leaving live during the own steps changes nothing (R18)", async () => {
		const objects = instancesOf(ChordObject, "attempt");
		const Dependency = local("app.dependency", { version: 1, params: {}, members: { n: int() } });
		const gate = Promise.withResolvers<void>();
		let dependencySelf: Self | undefined;
		const { host, errors } = await loaded((h) => {
			h.serve(Dependency, (_, self) => {
				dependencySelf = self;
				return { n: constant(1) };
			});
			h.serve(Viewer, (_, self) => {
				const dependency = self.get(Dependency, {});
				self.open(
					() => gate.promise,
					() => {},
				);
				return { n: dependency.n };
			});
		});
		const view = host.hold(Viewer, { id: 1 }, context);
		await flushed();
		// The view opens its own native; its dependency fails live meanwhile.
		failLive(objects, dependencySelf!, new ChordError({ code: "unavailable", message: "offline" }));
		await flushed();
		gate.resolve();
		await flushed();
		expect(view.state.value).toEqual({ kind: "live" });
		expect(failures(errors)).toEqual([]);
		view.release();
	});
});

describe("ending", () => {
	it("rejects their callers at once; the handler runs on with its context aborted and cannot commit", async () => {
		const started = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<{ aborted?: boolean; error?: unknown }>();
		const { host } = await loaded((h) =>
			h.serve(Page, (_, self) => {
				const list = self.document(List);
				return {
					label: constant(""),
					slow: async (ctx) => {
						started.resolve();
						await proceed.promise;
						const tx = self.tx(async (tx) => (await tx.draft(list)).items.push("x"), context);
						finished.resolve({ aborted: ctx.abortSignal?.aborted, error: await rejection(tx) });
						return null;
					},
				};
			}),
		);
		const page = await host.get(Page, { id: 1 }, context);
		const call = page.slow(context);
		await started.promise;
		page.release();
		const released = { code: "released", reason: "ended", message: "app.page(1): ended" };
		expect(await rejection(call)).toEqual(released);
		proceed.resolve();
		expect(await finished.promise).toEqual({ aborted: true, error: released });
	});

	it("rejects a call whose caller's context is already aborted, before the handler runs", async () => {
		const slow = vi.fn(async () => null);
		const { host } = await loaded((h) => h.serve(Page, () => ({ label: constant(""), slow })));
		const page = await host.get(Page, { id: 1 }, context);
		const { context: cancelled, cancel } = withCancel(context);
		cancel(new Error("gone"));
		await expect(page.slow(cancelled)).rejects.toThrow("gone");
		expect(slow).not.toHaveBeenCalled();
	});

	it("waits for the running handlers' own promises (the drain) before the natives close", async () => {
		const events: string[] = [];
		const started = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const { host } = await loaded((h) =>
			h.serve(Page, (_, self) => {
				self.open(
					async () => "native",
					(value, reason) => void events.push(`close ${value} ${reason.kind}`),
				);
				return {
					label: constant(""),
					slow: async () => {
						started.resolve();
						await proceed.promise;
						events.push("handler settled");
						return null;
					},
				};
			}),
		);
		const page = await host.get(Page, { id: 1 }, context);
		const call = page.slow(context);
		await started.promise;
		page.release();
		await expect(call).rejects.toThrow("app.page(1): ended");
		await flushed();
		expect(events).toEqual([]);
		proceed.resolve();
		await flushed();
		expect(events).toEqual(["handler settled", "close native end"]);
	});

	it("drains a handler that releases its object's last reference before it returns its promise", async () => {
		const events: string[] = [];
		const proceed = Promise.withResolvers<void>();
		let page: Reference<typeof Page> | undefined;
		const { host } = await loaded((h) =>
			h.serve(Page, (_, self) => {
				self.open(
					async () => null,
					() => void events.push("closed"),
				);
				return {
					label: constant(""),
					// Not async: the release runs before the handler has a promise to return.
					slow: () => {
						page!.release();
						return proceed.promise.then(() => {
							events.push("handler settled");
							return null;
						});
					},
				};
			}),
		);
		page = await host.get(Page, { id: 1 }, context);
		const call = page.slow(context);
		await expect(call).rejects.toThrow("app.page(1): ended");
		await flushed();
		expect(events).toEqual([]);
		proceed.resolve();
		await flushed();
		expect(events).toEqual(["handler settled", "closed"]);
	});

	it("refuses transactions at once; documents stay readable until the closes are done", async () => {
		let list: SingletonHandle<{ items: string[] }> | undefined;
		const seen = Promise.withResolvers<unknown[]>();
		const { host } = await loaded((h) =>
			h.serve(Page, (_, self) => {
				const handle = self.document(List);
				list = handle;
				self.open(
					async () => null,
					async () => seen.resolve([handle.value, await rejection(handle.change(() => {}, context))]),
				);
				return { label: constant(""), slow: async () => null };
			}),
		);
		(await host.get(Page, { id: 1 }, context)).release();
		expect(await seen.promise).toEqual([
			{ items: [] },
			{ code: "released", reason: "ended", message: "app.page(1): ended" },
		]);
		await flushed();
		expect(() => list!.value).toThrow("app.page(1): ended");
	});

	describe("the drain", () => {
		fakeTimers();

		it("is bounded by closeTimeout: a handler still running then sees its natives close, which is reported", async () => {
			const closed = vi.fn();
			const { host, errors } = await loaded(
				(h) =>
					h.serve(Page, (_, self) => {
						self.open(async () => null, closed);
						return { label: constant(""), slow: () => new Promise<null>(() => {}) };
					}),
				{ closeTimeout: 1000 },
			);
			const page = await host.get(Page, { id: 1 }, context);
			void page.slow(context).catch(() => {});
			page.release();
			await vi.advanceTimersByTimeAsync(999);
			expect(closed).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(closed).toHaveBeenCalledTimes(1);
			expect(errors).toEqual([{ kind: "drain_timeout", object: "app.page(1)" }]);
		});

		it("a handler stuck past it no longer counts as a call nor holds its ctx.get references", async () => {
			const Item = local("app.item", { version: 1, params: { id: int() }, members: { label: str() } });
			const got = Promise.withResolvers<void>();
			const { host } = await loaded(
				(h) => {
					h.serve(Item, () => ({ label: constant("item") }));
					h.serve(Page, () => ({
						label: constant(""),
						slow: async (ctx) => {
							await ctx.get(Item, { id: 7 });
							got.resolve();
							return new Promise<null>(() => {});
						},
					}));
				},
				{ closeTimeout: 1000 },
			);
			const items = host.references(Item);
			const page = await host.get(Page, { id: 1 }, context);
			void page.slow(context).catch(() => {});
			await got.promise;
			expect(host.activity.value.calls).toBe(1);
			expect(items.value).toHaveLength(1);
			page.release();
			await vi.advanceTimersByTimeAsync(1000);
			expect(host.activity.value.calls).toBe(0);
			expect(items.value).toEqual([]);
		});
	});
});

describe("calls", () => {
	it("check arguments with L1 and pass arguments and results by reference", async () => {
		const seen: unknown[] = [];
		const result = { items: [] };
		const Echo = local("app.echo", {
			version: 1,
			params: {},
			members: { echo: method(obj({ text: str() }), obj({ items: arr(str()) })), none: method() },
		});
		const { host } = await loaded((h) =>
			h.serve(Echo, () => ({
				echo: async (args) => {
					seen.push(args);
					return result;
				},
				// A method without arguments gets only the context.
				none: async (...args) => {
					seen.push(args.length);
					return null;
				},
			})),
		);
		const echo = await host.get(Echo, {}, context);
		const args = { text: "t" };
		expect(await echo.echo(args, context)).toBe(result);
		expect(await echo.none(context)).toBeNull();
		expect(seen).toEqual([args, 1]);
		expect(seen[0]).toBe(args);
		// @ts-expect-error: an unknown field
		expect(await rejection(echo.echo({ text: "t", extra: 1 }, context))).toMatchObject({
			code: "invalid",
			reason: "args",
		});
	});

	it("take a plain value or a synchronous throw from a handler that is no async function", async () => {
		const Plain = local("app.plain", {
			version: 1,
			params: {},
			members: { value: method(undefined, int()), fail: method() },
		});
		const { host } = await loaded((h) =>
			// Plugin code is bundled without type checks.
			h.serve(Plain, () => ({
				value: (() => 7) as never,
				fail: (() => {
					throw new Error("sync throw");
				}) as never,
			})),
		);
		const plain = await host.get(Plain, {}, context);
		expect(await plain.value(context)).toBe(7);
		await expect(plain.fail(context)).rejects.toThrow("sync throw");
	});

	it("cost one validation per call and one compilation per method", async () => {
		const telemetry = await metered();
		// A fresh declaration: compiled checks are cached per contract.
		const Fresh = local("app.store", { version: 1, params: {}, members: { add: method(obj({ text: str() })) } });
		const { host } = await loaded((h) => h.serve(Fresh, () => ({ add: async () => null })));
		const store = await host.get(Fresh, {}, context);
		await store.add({ text: "a" }, telemetry.context);
		await store.add({ text: "b" }, telemetry.context);
		expect(telemetry.counts()).toEqual({ "chord.data.compilations": 1, "chord.data.validations": 2 });
	});
});

describe("the call path's cost", () => {
	it("makes at most 19 promises per local call (a guard: the drain and the cleanups share one reaction)", async () => {
		const Touch = local("app.touch", { version: 1, params: {}, members: { touch: method() } });
		const { host } = await loaded((h) => h.serve(Touch, () => ({ touch: async () => null })));
		const ref = await host.get(Touch, {}, context);
		await ref.touch(context);
		let promises = 0;
		// Every `then` makes a promise: one more reaction per call shows here (HEAD before the cleanups made 20).
		const hook = createHook({
			init: (_id, type) => {
				if (type === "PROMISE") promises++;
			},
		});
		hook.enable();
		try {
			for (let call = 0; call < 100; call++) await ref.touch(context);
		} finally {
			hook.disable();
		}
		expect(promises / 100).toBeLessThanOrEqual(19);
		await host.close(context);
	});
});

describe("activation spans (slice 9)", () => {
	const Dep = local("app.dep", { version: 1, params: { id: int() }, members: { n: int() } });

	describe("a transient failure and its retry", () => {
		fakeTimers();

		it("is a root of the host's adapter, linked to its first trigger; a retry's links to the attempt before", async () => {
			const telemetry = new InMemoryTelemetryContext();
			let fail = true;
			const { host } = await loaded(
				(h) =>
					h.serve(Page, ({ id }, self) => {
						self.open(
							async () => {
								if (fail) throw new Error("flaky");
							},
							() => {},
						);
						return { label: constant(`p${id}`), slow: async () => null };
					}),
				{ telemetry },
			);
			await telemetry.startSpan({ name: "getter" }, async (span) => {
				const getting = host.get(Page, { id: 1 }, withTelemetry(span, context));
				await vi.advanceTimersByTimeAsync(0);
				fail = false;
				await vi.advanceTimersByTimeAsync(1_000);
				await getting;
			});
			const spans = telemetry.getSpans();
			const getter = spans.find(({ name }) => name === "getter")!;
			const [first, second] = spans.filter(({ name }) => name === "chord.activate");
			expect(first!.parentId).toBeNull();
			expect(first!.links.map(({ context: carrier }) => carrier)).toEqual([getter.context]);
			expect(first!.attributes).toMatchObject({
				type: "app.page",
				object: "app.page(1)",
				attempt: 1,
				outcome: "failed",
			});
			expect(first!.status).toMatchObject({ status: "error", error: { name: "activation_failed" } });
			expect(first!.events).toEqual([{ name: "chord.retry", attributes: { backoff: 1_000 } }]);
			expect(second!.links.map(({ context: carrier }) => carrier)).toEqual([first!.context]);
			expect(second!.attributes).toMatchObject({ attempt: 2, outcome: "live" });
			// The getter waited for the shared activation: it links to it.
			expect(getter.links.map(({ context: carrier }) => carrier)).toEqual([first!.context]);
		});
	});

	it("ends `parked` with the cause, records the park's duration, and resumes in a new span linked to it", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const opened = Promise.withResolvers<void>();
		const { host } = await loaded(
			(h) => {
				h.serve(Dep, (_, self) => {
					self.open(
						() => opened.promise,
						() => {},
					);
					return { n: constant(1) };
				});
				h.serve(Page, ({ id }, self) => ({
					label: self.derive([self.get(Dep, { id }).n], ([n]) => `${n}`),
					slow: async () => null,
				}));
			},
			{ telemetry },
		);
		const getting = host.get(Page, { id: 1 }, context);
		await flushed();
		opened.resolve();
		await getting;
		const pages = telemetry
			.getSpans()
			.filter(({ name, attributes }) => name === "chord.activate" && attributes.type === "app.page");
		expect(pages.map(({ attributes }) => [attributes.attempt, attributes.outcome])).toEqual([
			[1, "parked"],
			[1, "live"],
		]);
		expect(pages[0]!.events).toEqual([{ name: "chord.park", attributes: { cause: "loading" } }]);
		expect(pages[1]!.links.map(({ context: carrier }) => carrier)).toEqual([pages[0]!.context]);
		expect(telemetry.getMetrics().filter(({ name }) => name === "chord.park.duration")).toHaveLength(1);
	});

	it("records how a parked attempt ended in a short span linked to the parked one (review L4)", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const { host } = await loaded(
			(h) => {
				h.serve(Dep, (_, self) => {
					self.open(
						() => new Promise(() => {}),
						() => {},
					);
					return { n: constant(1) };
				});
				h.serve(Page, ({ id }, self) => ({
					label: self.derive([self.get(Dep, { id }).n], ([n]) => `${n}`),
					slow: async () => null,
				}));
			},
			{ telemetry },
		);
		const page = host.hold(Page, { id: 1 }, context);
		await flushed();
		page.release();
		await flushed();
		const pages = telemetry
			.getSpans()
			.filter(({ name, attributes }) => name === "chord.activate" && attributes.type === "app.page");
		expect(pages.map(({ attributes, settled }) => [attributes.outcome, settled])).toEqual([
			["parked", true],
			["ended", true],
		]);
		expect(pages[1]!.links.map(({ context: carrier }) => carrier)).toEqual([pages[0]!.context]);
		await host.close(context);
	});

	it("starts nothing without an adapter that records", async () => {
		const objects = instancesOf(ChordObject, "attempt");
		const { host } = await loaded((h) =>
			h.serve(Page, ({ id }) => ({ label: constant(`p${id}`), slow: async () => null })),
		);
		const ref = await host.get(Page, { id: 1 }, context);
		expect(ref.label.value).toBe("p1");
		const object = objects.at(-1)!.deref()!;
		expect(object.activationSpan).toBeUndefined();
	});
});

describe("given members (slice 15 §1.3, D149)", () => {
	const Two = remote("app.two", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { n: int(), secret: int() },
		events: { pinged: int() },
		methods: { bump: method(), read: method() },
		ticks: {
			seeSecret: { gives: ["secret"] },
			hear: { gives: ["pinged"] },
			bumper: { gives: ["bump"] },
			export: { label: tickLabel("export") },
		},
	});
	const owner = { kind: "owner" } as const;

	/** A host acting as `owner` whose factory for `Two` returns `implementation`; its admission grants `granted`. */
	async function two(implementation: () => unknown, granted: TickName<typeof Two>[]) {
		const errors: HostError[] = [];
		const host = createHost<typeof owner>({
			address: Server(),
			principal: owner,
			onError: (error) => errors.push(error),
		});
		const facet = defineFacet<typeof owner>((h) =>
			h.serve(Two, () => implementation() as never, { admit: () => constant(allow({ granted })) }),
		);
		await host.load([{ name: "@test/app", facet }], context);
		return { host, errors };
	}

	/** An implementation of every member, counting the builders it runs. */
	function counting(built: string[]) {
		return () => ({
			n: constant(1),
			secret: () => {
				built.push("secret");
				return constant(2);
			},
			pinged: () => {
				built.push("pinged");
				return constant(0) as never;
			},
			bump: async () => null,
			read: async () => null,
		});
	}

	it("a builder nobody was granted is never called; the reference has the plain members only", async () => {
		const built: string[] = [];
		const { host } = await two(counting(built), ["export"]);
		const ref = await host.get(Two, {}, context);
		expect(built).toEqual([]);
		expect([ref.n.value, ref.secret, ref.pinged, ref.bump, typeof ref.read]).toEqual([
			1,
			undefined,
			undefined,
			undefined,
			"function",
		]);
		expect([...ref.granted]).toEqual(["export"]);
	});

	it("a granted member is built and there; the factory gets the ticks and the members they give as a set", async () => {
		let seen: ReadonlySet<string> | undefined;
		const built: string[] = [];
		const errors: HostError[] = [];
		const host = createHost<typeof owner>({ address: Server(), principal: owner, onError: (e) => errors.push(e) });
		const facet = defineFacet<typeof owner>((h) =>
			h.serve(
				Two,
				(_params, _principal, { granted }, self) => {
					seen = granted;
					const pinged = self.events<number>();
					return { ...counting(built)(), pinged: () => pinged };
				},
				{ admit: () => constant(allow({ granted: ["seeSecret", "hear", "bumper"] })) },
			),
		);
		await host.load([{ name: "@test/app", facet }], context);
		const ref = await host.get(Two, {}, context);
		expect([...seen!]).toEqual(["bumper", "hear", "seeSecret", "bump", "pinged", "secret"]);
		expect(built).toEqual(["secret"]);
		expect(ref.secret?.value).toBe(2);
		expect(await ref.bump?.(context)).toBe(null);
		expect(errors).toEqual([]);
	});

	it("a call to a grantable method no longer granted fails forbidden, not invalid/member", async () => {
		const Grants = local("app.grants", {
			version: 1,
			params: {},
			members: { names: arr(str()), set: method(arr(str())) },
		});
		const host = createHost<typeof owner>({ address: Server(), principal: owner, onError: () => {} });
		const facet = defineFacet<typeof owner>((h) => {
			h.serve(Grants, (_params, self) => {
				const names = self.writable<string[]>(["bumper"]);
				return {
					names: self.derive([names], ([value]) => value),
					set: async (next) => {
						names.set(next);
						return null;
					},
				};
			});
			h.serve(Two, counting([]), {
				admit: (_params, _principal, self) =>
					self.derive([self.get(Grants, {}).names], ([names]) =>
						allow({ granted: names as TickName<typeof Two>[] }),
					),
			});
		});
		await host.load([{ name: "@test/app", facet }], context);
		const ref = await host.get(Two, {}, context);
		const bump = ref.bump!;
		const grants = await host.get(Grants, {}, context);
		await grants.set([], context);
		await waitLive(ref);
		expect(ref.bump).toBe(undefined);
		// A function taken while it was granted is refused by the rebuilt object.
		expect(await rejection(bump(context))).toEqual({ code: "forbidden", message: 'app.two has not granted "bump"' });
		await host.close(context);
	});

	it.each([
		[
			"a missing plain member",
			() => ({ n: constant(1), secret: () => constant(2), pinged: () => constant(0), bump: async () => null }),
			"read: a method is a function",
		],
		["an extra member", () => ({ ...counting([])(), other: constant(1) }), "other: not a member"],
		[
			"a grantable state member that is no builder",
			() => ({ ...counting([])(), secret: constant(2) }),
			"secret: a grantable member is a function (a builder of its state or events)",
		],
	])("%s fails the activation broken", async (_, implementation, message) => {
		const { host, errors } = await two(implementation, ["seeSecret"]);
		expect(await rejection(host.get(Two, {}, context))).toEqual({
			code: "unavailable",
			message: `app.two: ${message}`,
		});
		expect(failures(errors)).toEqual(["app.two: broken"]);
	});

	it("granted names that are no tick break the attempt naming them: unknown, a plain member, a given member", async () => {
		for (const name of ["missing", "read", "bump"]) {
			const { host, errors } = await two(counting([]), [name as "export"]);
			const failed = await rejection(host.get(Two, {}, context));
			expect(failed).toMatchObject({ code: "unavailable" });
			expect(String((failed as { message: string }).message)).toContain(
				`app.two: its admission granted "${name}": no tick of its contract`,
			);
			expect(failures(errors)).toEqual(["app.two: broken"]);
		}
	});
});
