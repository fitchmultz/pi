// Page requests across windows, mapping and statement failures, and failed-run recovery.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { ChordHost } from "../../src/host/host.ts";
import { Read } from "../../src/store/read.ts";
import { ReadRefresh } from "../../src/store/reads.ts";
import type { StagedWrite } from "../../src/store/step.ts";
import { deferred, expectCollected, flushed, holdNextCommit, must, patchMethod } from "../support.ts";
import { hosted, ids, screenPlugin, storePlugin } from "./fixtures/list.ts";

describe("a failed run", () => {
	// Round 2 (Fable): a window's end was kept only in its last good run; after a failed one the next run was a first
	// page (or went through the end the window was opened from), and the rows `more` had loaded were gone.
	it.each([
		{ setup: "initial", restart: false },
		{ setup: "restarted", restart: true },
	])("heals the $setup list through the end of its loaded pages", async ({ restart }) => {
		const { rows, screen, store, host, plugins, close } = await hosted(2, 6);
		if (restart) {
			await host.reload([plugins.store, screenPlugin(2)], context);
		}
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[6, 5], true]);
		await screen.more(context);
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[6, 5, 4, 3], true]);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const follow = read.refresh.bind(read);
		read.refresh = async () => {
			read.refresh = follow;
			return { kind: "failed", error: new Error("run failure") };
		};
		await rows.touch({ id: 4, at: 10 }, context);
		expect(() => screen.list.value).toThrow("run failure");
		await rows.touch({ id: 5, at: 11 }, context);
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[5, 4, 6, 3], true]);
		await close();
	});

	// Round 2 (Opus M1): a list that showed everything after two `more` calls healed to a first page with `moreAfter`.
	it("heals a list that showed everything to every row: no loaded row leaves, moreAfter stays false", async () => {
		const { rows, screen, store, close } = await hosted(2, 6);
		await screen.more(context);
		await screen.more(context);
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[6, 5, 4, 3, 2, 1], false]);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const follow = read.refresh.bind(read);
		read.refresh = async () => {
			read.refresh = follow;
			return { kind: "failed", error: new Error("once") };
		};
		await rows.touch({ id: 1, at: 100 }, context);
		expect(() => screen.list.value).toThrow("once");
		await rows.write([{ put: { id: 50, group: "a", touched: 50 } }], context);
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[1, 50, 6, 5, 4, 3, 2], false]);
		await close();
	});

	// Round 2 (Astra 4): a statement that fails once (a table missing for one run) healed to the first page.
	it("heals after a failed statement through the end the list had", async () => {
		const { rows, screen, store, close } = await hosted(2, 8);
		await screen.more(context);
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 5]);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const paired = read.plan.paired.bind(read.plan);
		read.plan.paired = () => {
			read.plan.paired = paired;
			return { sql: "SELECT 1 FROM missing_once", params: [] };
		};
		await rows.touch({ id: 8, at: 9 }, context);
		expect(() => screen.list.value).toThrow(/missing_once/);
		await rows.touch({ id: 8, at: 10 }, context);
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 5]);
		await close();
	});

	// Round 3 (Astra 4): in one commit group, a step that took a `more`, a step whose run failed, and a step after it:
	// the third started from the last adopted end and lost the page the first had taken.
	it("in a commit group keeps the page an earlier step took across a later step's failure", async () => {
		const { screen, store, host, close } = await hosted(2, 8);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const table = read.plan.table;
		const transactions = new Set<unknown>();
		const frames: unknown[] = [];
		const paired = read.plan.paired.bind(read.plan);
		const commit = (id: number, at: number, failing: boolean): Promise<number> => {
			const refresh = new ReadRefresh(
				store.reads,
				[table],
				() => [{ table, kind: "update", key: { id }, assigned: ["touched"] }],
				context,
			);
			const write: StagedWrite = {
				order: "write",
				apply: async (step) => {
					transactions.add(step.executor);
					await step.executor.run(`UPDATE "${table}" SET touched = ? WHERE id = ?`, at, id);
					if (failing) {
						read.plan.paired = () => {
							read.plan.paired = paired;
							return { sql: "SELECT * FROM missing_once", params: [] };
						};
					}
					return [];
				},
			};
			const adopt = (): void => {
				// The store's commit adopts inside its host's batch, as a transaction's staged refresh is adopted.
				if (!(host instanceof ChordHost)) {
					throw new Error("Expected a ChordHost");
				}
				host.batch.within(() => refresh.adopt(), context);
				try {
					frames.push(ids(screen.list.value));
				} catch {
					frames.push("failed");
				}
			};
			return store.commit([write, refresh.write], { admit: () => true, adopt }, context);
		};
		// A request no queued load takes (its load failed: D86), so the group's first step takes it (D77).
		const fetch = read.fetch.bind(read);
		read.fetch = async () => {
			read.fetch = fetch;
			return { kind: "failed", error: new Error("a failed load") };
		};
		await expect(screen.more(context)).rejects.toThrow("a failed load");
		// Held in its step: the three commits behind it form one group.
		const blocker = holdNextCommit(store);
		const blocked = store.commit([], { admit: () => true, adopt: () => {} }, context);
		await blocker.entered;
		const steps = [commit(8, 9, false), commit(8, 10, true), commit(1, 6, false)];
		await flushed();
		blocker.release();
		await Promise.all([blocked, ...steps]);
		await flushed();
		expect(transactions.size).toBe(1);
		expect(frames).toEqual([[8, 7, 6, 5], "failed", [8, 7, 6, 1, 5]]);
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 1, 5]);
		await close();
	});
});

describe("more", () => {
	// Round 5 (Astra 2): a page the mapping failed on saved its end but not its request; a provider reload then opened
	// through that end and asked the same page again.
	it("whose rows the mapping failed on is asked once by a provider reload, not twice", async () => {
		const { screen, host, plugins, close } = await hosted(2, 10, undefined, { unmapped: 8 });
		expect(ids(screen.list.value)).toEqual([10, 9]);
		await expect(screen.more(context)).rejects.toThrow("a row the mapping cannot read");
		await host.reload([storePlugin(), plugins.screen], context);
		await flushed();
		expect(ids(screen.list.value)).toEqual([10, 9, 8, 7]);
		await close();
	});

	// Round 5 (Astra 3): a last page the mapping fails on has no end; a second `more` resolved as if nothing followed.
	it("on a last page the mapping fails on rejects again", async () => {
		const { screen, close } = await hosted(2, 4, undefined, { unmapped: 2 });
		await expect(screen.more(context)).rejects.toThrow("a row the mapping cannot read");
		expect(() => screen.list.value).toThrow("a row the mapping cannot read");
		await expect(screen.more(context)).rejects.toThrow("a row the mapping cannot read");
		await close();
	});

	// Round 5 (Astra 3): a `more` asked while a new target's first run waited resolved (or lost its request) when that
	// run failed; it is the new window's request now, and the run that heals the list takes it.
	it("asked of a new target whose first run fails rejects, and the healing run loads its page", async () => {
		const { screen, rows, close } = await hosted(2, 6);
		await rows.write(
			[5, 4, 3, 2, 1].map((n) => ({ put: { id: 10 + n, group: "b", touched: n } })),
			context,
		);
		const entered = deferred();
		const release = deferred();
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read) {
					Read.prototype.fetch = fetch;
					entered.resolve();
					await release.promise;
					return { kind: "failed", error: new Error("the new target's first run") };
				},
		);
		try {
			await screen.show("b", context);
			await entered.promise;
			const outcome = screen.more(context).then(
				() => "shown",
				(error: unknown) => (error instanceof Error ? error.message : undefined),
			);
			await flushed();
			release.resolve();
			expect(await outcome).toBe("the new target's first run");
			await rows.touch({ id: 15, at: 6 }, context);
			expect(ids(screen.list.value)).toEqual([15, 14, 13, 12]);
		} finally {
			release.resolve();
			await close();
		}
	});

	// Round 5: a `more` asked of a new target while its first run read: that run took no request (it read before),
	// so the window loads the page once it ran.
	it("asked of a new target while its first run reads loads its page once that run is adopted", async () => {
		const { screen, rows, close } = await hosted(2, 6);
		await rows.write(
			[5, 4, 3, 2, 1].map((n) => ({ put: { id: 10 + n, group: "b", touched: n } })),
			context,
		);
		const entered = deferred();
		const release = deferred();
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read, ...args) {
					Read.prototype.fetch = fetch;
					const run = await fetch.apply(this, args);
					entered.resolve();
					await release.promise;
					return run;
				},
		);
		try {
			await screen.show("b", context);
			await entered.promise;
			const more = screen.more(context);
			await flushed();
			release.resolve();
			await more;
			expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[15, 14, 13, 12], true]);
		} finally {
			release.resolve();
			await close();
		}
	});

	// Round 5 (Astra 3): the new target's first run read its rows; the mapping failed on one, and the `more` resolved.
	it("asked of a new target whose first rows the mapping fails on rejects", async () => {
		const { screen, rows, close } = await hosted(2, 6, undefined, { unmapped: 12 });
		await rows.write(
			[2, 1].map((n) => ({ put: { id: 10 + n, group: "b", touched: n } })),
			context,
		);
		const entered = deferred();
		const release = deferred();
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read, ...args) {
					Read.prototype.fetch = fetch;
					const run = await fetch.apply(this, args);
					entered.resolve();
					await release.promise;
					return run;
				},
		);
		try {
			await screen.show("b", context);
			await entered.promise;
			const outcome = screen.more(context).then(
				() => "shown",
				(error: unknown) => (error instanceof Error ? error.message : undefined),
			);
			await flushed();
			release.resolve();
			expect(await outcome).toBe("a row the mapping cannot read");
		} finally {
			release.resolve();
			await close();
		}
	});

	// Round 5 (Astra 3): a warm page whose load failed once; a second `more` loads both pages.
	it("after a rejected warm page loads both pages", async () => {
		const { screen, store, close } = await hosted(2, 8);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const fetch = read.fetch.bind(read);
		let calls = 0;
		read.fetch = async (...args) => {
			if (++calls === 1) {
				return { kind: "failed", error: new Error("one bad run") };
			}
			return fetch(...args);
		};
		await expect(screen.more(context)).rejects.toThrow("one bad run");
		await screen.more(context);
		expect([ids(screen.list.value), calls]).toEqual([[8, 7, 6, 5, 4, 3], 2]);
		await close();
	});

	// Round 5 (Astra 4): a `more` asked again while the list healed from a failed commit's run rejected with that old
	// failure (the list was failed when it was asked) and never asked for its page. Round 9 (D86): the load queued for the
	// rejected call takes nothing; the next commit's run heals the list and takes its request.
	it("asked again while a commit heals the list from a failed run waits for its page", async () => {
		const { rows, screen, store, close } = await hosted(2, 8);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const paired = read.plan.paired.bind(read.plan);
		read.plan.paired = () => {
			read.plan.paired = paired;
			return { sql: "SELECT * FROM missing_once", params: [] };
		};
		const failing = holdNextCommit(store);
		const touched = rows.touch({ id: 8, at: 10 }, context);
		await failing.entered;
		const first = screen.more(context).then(
			() => "shown",
			(error: unknown) => (error instanceof Error ? error.message : undefined),
		);
		await flushed();
		failing.release();
		await touched;
		expect(await first).toContain("missing_once");
		expect(() => screen.list.value).toThrow("missing_once");
		const healing = holdNextCommit(store);
		const healed = rows.touch({ id: 1, at: 1 }, context);
		await healing.entered;
		const again = screen.more(context).then(
			() => "shown",
			(error: unknown) => (error instanceof Error ? error.message : undefined),
		);
		await flushed();
		healing.release();
		await healed;
		expect(await again).toBe("shown");
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 5, 4, 3]);
		await close();
	});

	// Round 4 (Astra 3): the request was served before the rows were decoded; a mapping that throws on a loaded row
	// failed the list and `more` resolved.
	it("rejects when a row it loaded cannot be mapped; the list heals through its end", async () => {
		const { rows, screen, close } = await hosted(2, 6, undefined, { unmapped: 4 });
		expect(ids(screen.list.value)).toEqual([6, 5]);
		const outcome = await screen.more(context).then(
			() => "shown",
			(error: unknown) => (error instanceof Error ? error.message : undefined),
		);
		expect(outcome).toBe("a row the mapping cannot read");
		expect(() => screen.list.value).toThrow("a row the mapping cannot read");
		await rows.drop(4, context);
		expect(ids(screen.list.value)).toEqual([6, 5, 3]);
		await close();
	});

	// Round 3 (Astra 2): a load that read the rows behind the end before a delete of one of them showed it.
	it("shows no row deleted while its load read: the load runs between commits", async () => {
		const { rows, screen, store, close } = await hosted(2, 4);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const fetch = read.fetch.bind(read);
		const read_ = deferred();
		const deliver = deferred();
		read.fetch = async (...args) => {
			const run = await fetch(...args);
			if (args[2].kind === "step") {
				return run;
			}
			read.fetch = fetch;
			read_.resolve();
			await deliver.promise;
			return run;
		};
		try {
			const more = screen.more(context);
			await read_.promise;
			const dropped = rows.drop(2, context);
			await flushed();
			deliver.resolve();
			await Promise.all([more, dropped]);
			await flushed();
			// Either order (more then delete, delete then more) leaves these rows, the whole order.
			expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[4, 3, 1], false]);
		} finally {
			deliver.resolve();
			await close();
		}
	});

	// Round 3 (Astra 7): a load's run that was dropped (its window replaced while it read) stayed reachable, with the
	// rows it extended.
	it("keeps nothing of a load's run that was dropped", async () => {
		const { screen, store, close } = await hosted(50, 2000);
		for (let page = 0; page < 19; page++) {
			await screen.more(context);
		}
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const fetch = read.fetch.bind(read);
		const loaded = deferred();
		const go = deferred();
		let dropped: WeakRef<object> | undefined;
		read.fetch = async (...args) => {
			read.fetch = fetch;
			const run = await fetch(...args);
			dropped = new WeakRef(run);
			loaded.resolve();
			await go.promise;
			return run;
		};
		try {
			const more = screen.more(context).catch(() => {});
			await loaded.promise;
			// Other arguments: the window the load extends is replaced, its run is dropped.
			await screen.show("b", context);
			go.resolve();
			await more;
			await flushed();
			expect(screen.list.value.rows).toHaveLength(0);
			await expectCollected(must(dropped));
		} finally {
			go.resolve();
			await close();
		}
	});

	// Round 3 (Astra 6): a commit's run that failed released the waiting `more` as if its rows were shown.
	it("rejects with a failed run's error; its request stays, and the run that heals the list takes it", async () => {
		const { rows, screen, store, close } = await hosted(2, 6);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const follow = read.refresh.bind(read);
		read.refresh = async () => {
			read.refresh = follow;
			return { kind: "failed", error: new Error("a failed run") };
		};
		const held = holdNextCommit(store);
		const touched = rows.touch({ id: 6, at: 8 }, context);
		await held.entered;
		const more = screen.more(context).then(
			() => "shown",
			(error: unknown) => (error instanceof Error ? error.message : undefined),
		);
		await flushed();
		held.release();
		await touched;
		expect(await more).toBe("a failed run");
		await flushed();
		// D86: the load queued for the rejected call takes nothing; the list stays failed until a new trigger.
		expect(() => screen.list.value).toThrow("a failed run");
		await rows.touch({ id: 1, at: 1 }, context);
		await flushed();
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[6, 5, 4, 3], true]);
		await close();
	});

	// Round 2 (Astra 7): a warm `more` read every loaded row again, then the page: quadratic over a scroll.
	it("reads only the next page and its witness beside no commit", async () => {
		const { screen, store, close } = await hosted(50, 2000);
		for (let page = 0; page < 19; page++) {
			await screen.more(context);
		}
		expect(screen.list.value.rows).toHaveLength(1000);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const select = read.plan.select.bind(read.plan);
		const limits: number[] = [];
		read.plan.select = (range) => {
			limits.push(range.limit);
			return select(range);
		};
		await screen.more(context);
		expect(screen.list.value.rows).toHaveLength(1050);
		expect(limits).toEqual([51]);
		await close();
	});

	// Round 2 (Astra 3): a switch's load still running when the next switch replaced it failed late; its error reached
	// the store's guard and stopped the store.
	it("of a window another switch replaced, failing late, is no failure of the store", async () => {
		const { rows, screen, store, close } = await hosted(2, 4);
		await rows.write([{ put: { id: 99, group: "c", touched: 10 } }], context);
		const entered = deferred();
		const release = deferred();
		let gate = true;
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read, ...args) {
					const run = await fetch.apply(this, args);
					if (this.what.kind !== "window" || !gate) {
						return run;
					}
					gate = false;
					entered.resolve();
					await release.promise;
					throw new Error("a late failure of the old statement");
				},
		);
		try {
			await screen.show("b", context);
			await entered.promise;
			await screen.show("c", context);
			// The replaced window's load fails late (aborted: no failure of the store); the new one's first load shows c.
			release.resolve();
			await flushed();
			expect(() => store.assertUsable()).not.toThrow();
			expect(ids(screen.list.value)).toEqual([99]);
			await rows.touch({ id: 1, at: 12 }, context);
			expect(ids(screen.list.value)).toEqual([99]);
		} finally {
			release.resolve();
			await close();
		}
	});
});

describe("a rolled-back commit", () => {
	// Round 2 (Astra 8): a refused step's run (every row it read) and the keys the index filed by it stayed until the
	// next write to the window.
	it("keeps nothing of the run its step made", async () => {
		const { rows, screen, store, close } = await hosted(2, 2);
		const [read] = [...must(store.reads.on("app.rows:rows"))];
		const commit = store.commit.bind(store);
		const refused: StagedWrite = {
			order: "write",
			apply: async () => {
				throw new Error("CHECK constraint failed: refused after the reads' refresh");
			},
		};
		store.commit = (writes, fence, ctx) => commit([...writes, refused], fence, ctx);
		const many = Array.from({ length: 1000 }, (_, at) => ({ put: { id: at + 3, group: "a", touched: at + 3 } }));
		await expect(rows.write(many, context)).rejects.toThrow(/refused after the reads' refresh/);
		store.commit = commit;
		expect(ids(screen.list.value)).toEqual([2, 1]);
		expect(read.kept()?.map((keys) => [...keys.keys()].length)).toEqual([2]);
		await close();
	});
});

describe("requests across windows", () => {
	/** Rows 15 to 11 of group "b", touched at their id. */
	const bRows = (rows: Awaited<ReturnType<typeof hosted>>["rows"]) =>
		rows.write(
			[15, 14, 13, 12, 11].map((id) => ({ put: { id, group: "b", touched: id } })),
			context,
		);

	/** Holds the next run of any read once it read its rows, until `release`. */
	const holdNextRun = () => {
		const entered = deferred();
		const go = deferred();
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read, ...args) {
					Read.prototype.fetch = fetch;
					const run = await fetch.apply(this, args);
					entered.resolve();
					await go.promise;
					return run;
				},
		);
		return {
			entered: entered.promise,
			release: () => {
				go.resolve();
			},
		};
	};

	// Round 6 (Astra 1): requests were counted for the whole list and restored by the kept end: one asked of a pending
	// B extended A when the arguments went back to A.
	it("asked of a pending window is dropped when the list reads another read: A, then B, then A", async () => {
		const { screen, rows, close } = await hosted(2, 6);
		await bRows(rows);
		const held = holdNextRun();
		try {
			await screen.show("b", context);
			await held.entered;
			const more = screen.more(context);
			await flushed();
			await screen.show("a", context);
			await more;
			held.release();
			await flushed();
			expect(ids(screen.list.value)).toEqual([6, 5]);
		} finally {
			held.release();
			await close();
		}
	});

	// Round 6 (Astra 1): a provider restart with the same query before B's first frame dropped B's request (the kept end
	// was A's).
	it("asked of a pending window stays its read's across a provider restart before that window ran", async () => {
		const { screen, host, plugins, rows, close } = await hosted(2, 6);
		await bRows(rows);
		const held = holdNextRun();
		try {
			await screen.show("b", context);
			await held.entered;
			const more = screen.more(context);
			await flushed();
			await host.reload([storePlugin(), plugins.screen], context);
			await more;
			held.release();
			await flushed();
			expect(ids(screen.list.value)).toEqual([15, 14, 13, 12]);
		} finally {
			held.release();
			await close();
		}
	});

	// Round 6 (Astra 1): B's first rows could not be mapped (the call rejected); a provider reload that fixes the mapping
	// healed B to its first page only.
	it("rejected on a pending window's rows stays its read's through the provider reload that heals it", async () => {
		const { screen, host, plugins, rows, close } = await hosted(2, 6, undefined, { unmapped: 15 });
		await bRows(rows);
		const held = holdNextRun();
		try {
			await screen.show("b", context);
			await held.entered;
			const outcome = screen.more(context).then(
				() => "shown",
				(error: unknown) => (error instanceof Error ? error.message : undefined),
			);
			await flushed();
			held.release();
			expect(await outcome).toBe("a row the mapping cannot read");
			await host.reload([storePlugin(), plugins.screen], context);
			await flushed();
			expect(ids(screen.list.value)).toEqual([15, 14, 13, 12]);
		} finally {
			held.release();
			await close();
		}
	});

	// Round 6 (Astra 3, Fable S1): refused arguments rejected the waiting call and dropped its request; the same read
	// back again showed no more rows. The request stays for a window of the same read.
	it("rejected by refused arguments stays for the same read when the arguments come back", async () => {
		const { screen, store, close } = await hosted(2, 6);
		const parts = store.export(context);
		try {
			await parts.next();
			const outcome = screen.more(context).then(
				() => "shown",
				(error: unknown) => (error instanceof Error ? error.message : undefined),
			);
			await flushed();
			await screen.show("refused", context);
			expect(await outcome).toMatch(/args/);
			expect(() => screen.list.value).toThrow(/args/);
			await expect(screen.more(context)).rejects.toThrow(/args/);
			await screen.show("a", context);
			await parts.return?.(undefined);
			await flushed();
			expect(ids(screen.list.value)).toEqual([6, 5, 4, 3]);
		} finally {
			await parts.return?.(undefined);
			await close();
		}
	});

	// Round 7 (Astra M3): `more` calls ran one after another, each choosing its window when its turn came: two calls
	// asked of A while an export held the queue were A's and B's once the arguments switched to B, and B loaded a page
	// nobody asked of it.
	it("asked twice of A while a load waits are A's: a switch to B drops both", async () => {
		const { screen, rows, store, close } = await hosted(2, 6);
		await bRows(rows);
		const parts = store.export(context);
		try {
			await parts.next();
			const asked = [screen.more(context), screen.more(context)];
			await flushed();
			await screen.show("b", context);
			await flushed();
			await parts.return?.(undefined);
			await Promise.all(asked);
			await flushed();
			expect(ids(screen.list.value)).toEqual([15, 14]);
		} finally {
			await parts.return?.(undefined);
			await close();
		}
	});

	it("asked twice of A while a load waits stay A's through refused arguments: both pages load when A comes back", async () => {
		const { screen, store, close } = await hosted(2, 6);
		const parts = store.export(context);
		try {
			await parts.next();
			const outcomes = [screen.more(context), screen.more(context)].map((call) =>
				call.then(
					() => "shown",
					(error: unknown) => (error instanceof Error ? error.message : undefined),
				),
			);
			await flushed();
			await screen.show("refused", context);
			expect(await Promise.all(outcomes)).toEqual([expect.stringMatching(/args/), expect.stringMatching(/args/)]);
			await screen.show("a", context);
			await parts.return?.(undefined);
			await flushed();
			expect(ids(screen.list.value)).toEqual([6, 5, 4, 3, 2, 1]);
		} finally {
			await parts.return?.(undefined);
			await close();
		}
	});

	// Round 6 (Astra 2): a `more` asked while the provider restarted was counted as the retired window's; the successor's
	// other order dropped it.
	it("asked while the provider restarts is the successor's, whatever it reads", async () => {
		const { screen, host, plugins, close } = await hosted(2, 6);
		const opening = deferred();
		const open = deferred();
		try {
			const successor = storePlugin("asc", {
				declare: (self) =>
					self.open(
						async () => {
							opening.resolve();
							await open.promise;
							return null;
						},
						() => {},
					),
			});
			const reloaded = host.reload([successor, plugins.screen], context);
			await opening.promise;
			const more = screen.more(context);
			await flushed();
			open.resolve();
			await reloaded;
			await more;
			await flushed();
			expect(ids(screen.list.value)).toEqual([1, 2, 3, 4]);
		} finally {
			open.resolve();
			await close();
		}
	});

	// Round 6 (Astra 4): a `more` asked while a new window's first run read the whole target waited for a load behind
	// an export, though its list already showed everything.
	it("asked while a window's first run reads every row resolves when it shows them, export or not", async () => {
		const { screen, rows, store, close } = await hosted(2, 6);
		await rows.write([{ put: { id: 11, group: "b", touched: 11 } }], context);
		const parts = store.export(context);
		const held = holdNextRun();
		try {
			await parts.next();
			await screen.show("b", context);
			await held.entered;
			let done = false;
			const more = screen.more(context).then(() => {
				done = true;
				return null;
			});
			await flushed();
			held.release();
			await flushed();
			const shown = [ids(screen.list.value), screen.list.value.moreAfter, done];
			await parts.return?.(undefined);
			await more;
			expect(shown).toEqual([[11], false, true]);
		} finally {
			held.release();
			await parts.return?.(undefined);
			await close();
		}
	});
});
