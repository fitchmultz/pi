// A transaction's table writes (slice 6a §6, §7): staging, and the `tx.get` overlay over committed rows (a `host(...)`
// cell read as its address).

import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { hostKind, int, opt, str } from "../../src/contracts/index.ts";
import type { SqliteValue } from "../../src/sqlite/index.ts";
import { TableCache } from "../../src/store/cache.ts";
import { CommitFeed } from "../../src/store/cache-commit.ts";
import { add, eq, prefix, when } from "../../src/store/expression.ts";
import { host } from "../../src/store/host-column.ts";
import { Interner } from "../../src/store/interner.ts";
import type { StagedWrite } from "../../src/store/step.ts";
import type { ChordStore } from "../../src/store/store.ts";
import { defineTable } from "../../src/store/table.ts";
import { TableChanges } from "../../src/store/table-changes.ts";
import { memoryStore, rejection, tableIn } from "../support.ts";

const Edits = defineTable("edits", {
	version: 1,
	columns: { id: str(), path: str(), hits: int({ default: 0 }), note: opt(str()) },
	key: ["id"],
});
const FENCE = { admit: () => true, adopt: () => {} };

let store: ChordStore;
afterEach(async () => {
	await store?.close(context);
});

/** Changes to a table holding `e1` (committed); the staged list they append to. */
async function seeded(): Promise<{ readonly changes: TableChanges; readonly staged: StagedWrite[] }> {
	store = await memoryStore();
	const edits = await tableIn(store, Edits);
	const seed: StagedWrite[] = [];
	new TableChanges(edits, seed).put({ id: "e1", path: "a/1", hits: 1 });
	await store.commit(seed, FENCE, context);
	const staged: StagedWrite[] = [];
	return { changes: new TableChanges(edits, staged), staged };
}

describe("staging", () => {
	it("shares already-encoded composite keys with read and cache refreshes, in key order", async () => {
		const Rows = defineTable("rows", {
			version: 1,
			columns: { n: int(), label: str(), id: str() },
			key: ["id", "n"],
		});
		store = await memoryStore();
		const handle = await tableIn(store, Rows);
		const changes = new TableChanges(handle, []);
		changes.put({ n: 7, label: "one", id: "put" });
		changes.update({ n: 8, id: "update" }, { label: "two" });
		changes.delete({ n: 9, id: "delete" });
		const cache = new TableCache(Rows, handle.sql.table, {}, new Interner(), new CommitFeed(), "test");
		const keys = new Map<string, readonly SqliteValue[]>();
		const parse = vi.spyOn(JSON, "parse");
		try {
			const keyed = changes.changes();
			changes.addChangedKeys(cache, keys);
			expect(parse.mock.calls.filter(([text]) => keys.has(text))).toEqual([]);
			expect(keyed).toMatchObject([
				{ kind: "put", key: { id: "put", n: 7 } },
				{ kind: "update", key: { id: "update", n: 8 } },
				{ kind: "delete", key: { id: "delete", n: 9 } },
			]);
			expect([...keys]).toEqual([
				['["put",7]', ["put", 7]],
				['["update",8]', ["update", 8]],
				['["delete",9]', ["delete", 9]],
			]);
		} finally {
			parse.mockRestore();
		}
	});

	it("checks at the call, appends in order, and touches no backend before the commit", async () => {
		const { changes, staged } = await seeded();
		changes.put({ id: "e2", path: "a/2" });
		expect(() => changes.put({ id: "e3" })).toThrow('column "path" is missing');
		expect(() => changes.update({ id: "e1" }, { id: "x" })).toThrow("cannot change");
		changes.update({ id: "e1" }, { note: "n" });
		changes.delete({ id: "e9" });
		expect(staged).toHaveLength(3);
		expect(
			await store.read((executor) => executor.get(`SELECT count(*) AS n FROM "app.store:edits"`), context),
		).toEqual({ n: 1 });
	});
});

describe("the tx.get overlay", () => {
	it("replays the transaction's own put, update and delete over the committed row", async () => {
		const { changes } = await seeded();
		changes.update({ id: "e1" }, (e: { hits: never }) => ({ hits: add(e.hits, 2) }));
		expect(await changes.get({ id: "e1" }, context)).toEqual({ id: "e1", path: "a/1", hits: 3 });
		changes.update({ id: "e1" }, { note: "n" });
		expect(await changes.get({ id: "e1" }, context)).toEqual({ id: "e1", path: "a/1", hits: 3, note: "n" });
		changes.delete({ id: "e1" });
		expect(await changes.get({ id: "e1" }, context)).toBeUndefined();
		changes.put({ id: "e1", path: "b" });
		changes.update({ id: "e1" }, (e: { hits: never }) => ({ hits: add(e.hits, 1) }));
		expect(await changes.get({ id: "e1" }, context)).toEqual({ id: "e1", path: "b", hits: 1 });
	});

	it("an update of an absent key changes nothing", async () => {
		const { changes } = await seeded();
		changes.update({ id: "e9" }, { note: "n" });
		expect(await changes.get({ id: "e9" }, context)).toBeUndefined();
	});

	it("is refused on a table after an updateWhere or deleteWhere (W10); other tables are unaffected", async () => {
		const { changes } = await seeded();
		expect(await changes.get({ id: "e1" }, context)).toBeDefined();
		changes.updateWhere((e: { path: never }) => prefix(e.path, "a/"), { note: "bulk" });
		expect(await rejection(changes.get({ id: "e1" }, context))).toMatchObject({
			code: "invalid",
			reason: "read_after_bulk",
		});
		const other = new TableChanges(changes.handle, []);
		other.deleteWhere((e: { id: never }) => eq(e.id, "x"));
		expect(await rejection(other.get({ id: "e1" }, context))).toMatchObject({ reason: "read_after_bulk" });
		expect(await new TableChanges(changes.handle, []).get({ id: "e1" }, context)).toBeDefined();
	});
});

describe("the tx.get overlay of a host(...) column", () => {
	it("reads the committed row and its own writes with the address, compares the stored key in a when", async () => {
		const Session = hostKind("session", { id: str() });
		const Pins = defineTable("pins", {
			version: 1,
			columns: { id: str(), session: host(Session), n: int({ default: 0 }) },
			key: ["id"],
		});
		store = await memoryStore();
		const pins = await tableIn(store, Pins);
		const seed: StagedWrite[] = [];
		new TableChanges(pins, seed).put({ id: "p1", session: Session({ id: "S1" }) });
		await store.commit(seed, FENCE, context);
		const changes = new TableChanges(pins, []);
		const S1 = Session({ id: "S1" });
		changes.update({ id: "p1" }, (p: { session: never; n: never }) => ({
			n: when(eq(p.session, S1 as never), 5, 0),
		}));
		expect(await changes.get({ id: "p1" }, context)).toEqual({ id: "p1", session: S1, n: 5 });
		changes.put({ id: "p2", session: Session({ id: "S2" }) });
		expect(await changes.get({ id: "p2" }, context)).toEqual({ id: "p2", session: Session({ id: "S2" }), n: 0 });
	});
});
