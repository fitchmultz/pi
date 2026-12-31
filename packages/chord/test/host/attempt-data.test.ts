// Table declarations and eager migrations during activation.

import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { int, local, opt, str } from "../../src/contracts/index.ts";
import type { FacetHost, Self, StoreSelf } from "../../src/host/index.ts";
import { constant } from "../../src/state/index.ts";
import type { StagedWrite } from "../../src/store/step.ts";
import type { ChordStore } from "../../src/store/store.ts";
import { defineTable } from "../../src/store/table.ts";
import { TableChanges } from "../../src/store/table-changes.ts";
import { evolveTable } from "../../src/store/table-evolve.ts";
import { TableHandle } from "../../src/store/table-handle.ts";
import { prepareTables } from "../../src/store/table-migration.ts";
import { fakeTimers, flushed, loaded, memoryStore, must, tableOwner } from "../support.ts";
import { Page } from "./fixtures/object.ts";

describe("tables", () => {
	const Edits = defineTable("edits", {
		version: 1,
		columns: { id: str(), at: int() },
		key: ["id"],
		indexes: { by_at: ["at"] },
	});
	const Store = local("app.store", { version: 1, params: {}, members: { n: int() } });

	function serveEdits(host: FacetHost): void {
		host.serve(Store, (_, self) => {
			self.table(Edits);
			return { n: constant(1) };
		});
	}

	it("a fresh table is created at activation at its version, with its indexes, in one commit", async () => {
		const store = await memoryStore({ outbox: true });
		const { host } = await loaded(serveEdits, { store });
		await host.get(Store, {}, context);
		expect(store.table("app.store:edits")).toMatchObject({
			version: 1,
			state: "ready",
			indexes: { by_at: ["at"] },
		});
		expect(
			(await must(store.outbox).read(0, 10, context)).map(({ writes }) => writes.map(({ kind }) => kind)),
		).toEqual([["table", "index"]]);
		await host.close(context);
		const again = await loaded(serveEdits, { store });
		await again.host.get(Store, {}, context);
		expect(store.lastSeq).toBe(1);
		await again.host.close(context);
		await store.close(context);
	});

	it.each<[string, (self: StoreSelf) => void, string]>([
		[
			"declared twice",
			(self) => {
				self.table(Edits);
				self.table(Edits);
			},
			'table "edits" is declared twice',
		],
		[
			"another version recorded",
			(self) => self.table(defineTable("edits", { version: 2, columns: { id: str() }, key: ["id"] })),
			"older than the history's base 2",
		],
		[
			"another definition at the same version",
			(self) => self.table(defineTable("edits", { version: 1, columns: { id: str(), at: int() }, key: ["id"] })),
			"recorded with another definition",
		],
	])("fails the activation broken: %s", async (_case, declare, message) => {
		const store = await memoryStore();
		const first = await loaded(serveEdits, { store });
		await first.host.get(Store, {}, context);
		await first.host.close(context);
		const { host } = await loaded(
			(h) =>
				h.serve(Store, (_, self) => {
					declare(self);
					return { n: constant(1) };
				}),
			{ store },
		);
		await expect(host.get(Store, {}, context)).rejects.toThrow(message);
		await host.close(context);
		await store.close(context);
	});

	it("needs a local type with empty params (P3) and a host with a store", async () => {
		expectTypeOf<Self>().not.toHaveProperty("table");
		const { host } = await loaded((h) => {
			h.serve(Page, (_, self) => {
				// Unchecked plugin code can call it, even though the public types reject it.
				const table: unknown = Reflect.get(self, "table");
				if (typeof table !== "function") {
					throw new Error("missing table declaration at runtime");
				}
				Reflect.apply(table, self, [Edits]);
				return { label: constant(""), slow: async () => null };
			});
			serveEdits(h);
		});
		await expect(host.get(Page, { id: 1 }, context)).rejects.toThrow("persist needs a stable identity");
		await expect(host.get(Store, {}, context)).rejects.toThrow("persist needs a store");
		await host.close(context);
	});
});

describe("eager migrations at activation (slice 6a §9)", () => {
	fakeTimers();
	// The clock is faked, but the zero-delay timers a migration yields with between chunks run every real turn.
	let pumpHandle: ReturnType<typeof setImmediate>;
	beforeEach(() => {
		const pump = (): void => {
			vi.advanceTimersByTime(0);
			pumpHandle = setImmediate(pump);
		};
		pumpHandle = setImmediate(pump);
	});
	afterEach(() => {
		clearImmediate(pumpHandle);
	});
	const TABLE = "app.store:edits";
	const OPEN = { admit: () => true, adopt: () => {} };
	const EditsV1 = defineTable("edits", { version: 1, columns: { id: str(), at: int() }, key: ["id"] });
	const Store = local("app.store", { version: 1, params: {}, members: { n: int() } });
	const Slow = local("app.slow", { version: 1, params: {}, members: { n: int() } });

	/** A store whose edits table is at version 1 with `count` rows. */
	async function seeded(count: number): Promise<ChordStore> {
		const store = await memoryStore();
		await prepareTables([{ definition: EditsV1, table: TABLE }], store, OPEN, "app.store", context);
		const staged: StagedWrite[] = [];
		const changes = new TableChanges(new TableHandle(EditsV1, TABLE, store, tableOwner()), staged);
		for (let i = 0; i < count; i++) {
			changes.put({ id: `e${String(i).padStart(3, "0")}`, at: i });
		}
		await store.commit(staged, OPEN, context);
		return store;
	}

	/** Waits (real turns of the event loop, the clock faked) until `done`. */
	async function until(done: () => boolean): Promise<void> {
		for (let turn = 0; turn < 1_000 && !done(); turn++) {
			await flushed();
		}
		expect(done()).toBe(true);
	}

	/** Version 2 adding `note`, whose `rows` runs `each` per row first. */
	function evolved(each: (id: string) => void) {
		return evolveTable(EditsV1, (t) =>
			t.add("note", opt(str())).rows((row) => {
				each(row.id);
				return { note: `#${row.at}` };
			}),
		);
	}

	/** A native whose open never succeeds: it rejects when its context is aborted (the deadline). */
	function hanging(ctx: Context): Promise<string> {
		return new Promise((_, reject) => {
			must(ctx.abortSignal).addEventListener("abort", () => reject(new Error("aborted")));
		});
	}

	it("pause the readyTimeout deadline and resume it with the budget left", async () => {
		const store = await seeded(250);
		// Each row takes 10 ms of the fake clock: 2.5 s of migration against a 1 s deadline.
		const Edits = evolved(() => vi.advanceTimersByTime(10));
		const loading = loaded(
			(h) =>
				h.serve(Store, (_, self) => {
					self.table(Edits);
					// The factory takes 600 ms of the budget; the native after the migration never opens.
					vi.advanceTimersByTime(600);
					self.open(hanging, () => {});
					return { n: constant(1) };
				}),
			{ store, readyTimeout: 1_000 },
		);
		await until(() => store.table(TABLE)?.version === 2 && store.table(TABLE)?.state === "ready");
		expect(Date.now()).toBe(3_100);
		await vi.advanceTimersByTimeAsync(399);
		await vi.advanceTimersByTimeAsync(1);
		const { host, errors } = await loading;
		expect(Date.now()).toBe(3_500);
		expect(errors).toMatchObject([
			{
				kind: "activation_failed",
				failure: { kind: "transient", error: { message: "app.store: did not become live within 1000 ms" } },
			},
		]);
		await host.close(context);
		await store.close(context);
	});

	it("a timer firing during a long migration: another activation's deadline keeps its bound", async () => {
		const store = await seeded(250);
		const Edits = evolved(() => vi.advanceTimersByTime(10));
		// Both types have empty params: the host activates both at load, the start barrier waiting for both.
		const { host, errors } = await loaded(
			(h) => {
				h.serve(Slow, (_, self) => {
					self.open(hanging, () => {});
					return { n: constant(1) };
				});
				h.serve(Store, (_, self) => {
					self.table(Edits);
					return { n: constant(1) };
				});
			},
			{ store, readyTimeout: 1_000 },
		);
		expect(Date.now()).toBe(2_500);
		expect(errors).toMatchObject([{ kind: "activation_failed", object: "app.slow", failure: { kind: "transient" } }]);
		expect((await host.get(Store, {}, context)).n.value).toBe(1);
		await host.close(context);
		await store.close(context);
	});

	it("a throwing rows fails the object broken, the table migrating; a retry resumes after the committed chunks", async () => {
		const store = await seeded(250);
		let crash = true;
		const patched: string[] = [];
		const Edits = evolved((id) => {
			if (crash && id === "e150") {
				throw new Error("crash");
			}
			patched.push(id);
		});
		const { host, errors } = await loaded(
			(h) =>
				h.serve(Store, (_, self) => {
					self.table(Edits);
					return { n: constant(1) };
				}),
			{ store },
		);
		const held = host.hold(Store, {}, context);
		await until(() => held.state.value.kind === "failed");
		expect(held.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
		expect(held.state.value).toHaveProperty("cause.error.message", expect.stringContaining("crash"));
		expect(errors).toMatchObject([{ kind: "activation_failed", failure: { kind: "broken" } }]);
		expect(store.table(TABLE)).toMatchObject({ version: 2, state: "migrating" });
		crash = false;
		patched.length = 0;
		held.retry();
		await until(() => held.state.value.kind === "live");
		expect(patched).toHaveLength(150);
		expect(patched[0]).toBe("e100");
		expect(store.table(TABLE)).toMatchObject({ version: 2, state: "ready" });
		held.release();
		await host.close(context);
		await store.close(context);
	});
});
