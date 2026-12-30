// Tests of the applier (slice 6a §13): recorded writes applied as recorded, checked against the store's own records:
// table names and columns by the name rules, indexes, rows against their recorded columns (NULL cells, defaults kept
// as stored, booleans, json(...) cells as JSON text) and documents with their ids kept.

import { describe, expect, it } from "vitest";
import { openNodeSqliteDatabase } from "../../src/sqlite/node.ts";
import { IdAllocator } from "../../src/store/allocator.ts";
import { applyWrite } from "../../src/store/applier.ts";
import { type ExprNode, NODE_DEPTH, type WhereNode } from "../../src/store/expression.ts";
import { Step } from "../../src/store/step.ts";
import type { StoreWrite } from "../../src/store/writes.ts";
import { rejection } from "../support.ts";

const TABLE = "app.store:edits";

const table: StoreWrite = {
	kind: "table",
	table: TABLE,
	version: 2,
	state: "ready",
	columns: {
		id: { type: "str" },
		done: { type: "bool", default: false },
		note: { type: "str", optional: true },
		meta: { type: "json", optional: true, version: 1, fingerprint: "f" },
	},
	key: ["id"],
	fingerprint: "t",
};

const put = {
	kind: "put",
	table: TABLE,
	row: { id: "a", done: true, note: "original", meta: { old: true } },
	version: 2,
	columns: { meta: 1 },
} as const satisfies StoreWrite;

const update = { kind: "update", table: TABLE, key: { id: "a" }, count: 1, columns: {} } as const;
const deleteWhere = { kind: "deleteWhere", table: TABLE, count: 0 } as const;

/** Applies `writes` in one transaction of a fresh database; resolves with the rows of the table. */
async function applied(...writes: StoreWrite[]): Promise<unknown[]> {
	const db = await openNodeSqliteDatabase(":memory:");
	try {
		return await db.transaction(async (executor) => {
			const step = new Step(executor, 1, new IdAllocator(2), new Map());
			for (const write of writes) await applyWrite(step, write, "test");
			return executor.all(`SELECT * FROM "${TABLE}"`);
		});
	} finally {
		await db.close();
	}
}

describe("applied writes", () => {
	it("a table and its rows as recorded: NULL for absent opt cells, booleans as 0 and 1, json(...) as text", async () => {
		const rows = await applied(table, {
			kind: "put",
			table: TABLE,
			row: { id: "a", done: true, meta: { x: [1] } },
			version: 1,
			columns: { meta: 1 },
		});
		expect(rows).toEqual([{ id: "a", done: 1, note: null, meta: '{"x":[1]}', meta$v: 1, $v: 1 }]);
	});

	it("reads only own row fields and JSON cell versions", async () => {
		const columns = {
			id: { type: "str" },
			constructor: { type: "str", optional: true },
			toString: { type: "json", optional: true, version: 1, fingerprint: "j" },
		} as const;
		const define = { ...table, columns };
		const missing = { ...put, row: { id: "a" }, columns: {} };
		expect(await applied(define, missing)).toEqual([
			{ id: "a", constructor: null, toString: null, toString$v: null, $v: 2 },
		]);
		await expect(applied(define, { ...missing, row: { id: "a", toString: null } })).rejects.toMatchObject({
			code: "invalid",
			reason: "args",
			message: expect.stringContaining('column "toString": no readable version'),
		});
	});

	it("a recorded where cannot name an inherited property but can name a real column of that name", async () => {
		const removal = { ...deleteWhere, where: { eq: ["constructor", "a"] } } as const;
		await expect(applied(table, removal)).rejects.toMatchObject({
			code: "invalid",
			reason: "args",
			message: expect.stringContaining("malformed condition"),
		});
		expect(
			await applied(
				{ ...table, columns: { ...table.columns, constructor: { type: "str", optional: true } } } as const,
				removal,
			),
		).toEqual([]);
	});

	it("replays a case-only rename and keeps the value", async () => {
		const edit = { kind: "rename", from: "note", to: "NOTE" } as const;
		expect(await applied(table, put, { kind: "alter", table: TABLE, version: 3, edit })).toEqual([
			{ id: "a", done: 1, NOTE: "original", meta: '{"old":true}', meta$v: 1, $v: 2 },
		]);
	});

	it.each([
		{ type: "json", optional: true, version: 1, fingerprint: "v2" },
		{ type: "json", optional: true, version: 2, fingerprint: "changed" },
		{ type: "json", version: 3, fingerprint: "v3" },
	] as const)("refuses a JSON edit changing the identity or nullability of existing cells (%j)", async (column) => {
		const define = {
			...table,
			columns: { ...table.columns, meta: { type: "json", optional: true, version: 2, fingerprint: "v2" } },
		} as const;
		const edit = { kind: "json", name: "meta", column } as const;
		await expect(applied(define, put, { kind: "alter", table: TABLE, version: 3, edit })).rejects.toMatchObject({
			code: "invalid",
			reason: "args",
		});
	});

	it("requires an own, readable JSON version for values, and clears both cells without one", async () => {
		const value = { ...update, set: { meta: { json: null } } };
		for (const columns of [{}, { meta: 2 }, Object.create({ meta: 1 }) as Readonly<Record<string, number>>]) {
			await expect(applied(table, put, { ...value, columns })).rejects.toMatchObject({
				code: "invalid",
				reason: "args",
				message: expect.stringContaining('no readable version for "meta"'),
			});
		}
		expect(await applied(table, put, { ...value, columns: { meta: 1 } })).toEqual([
			expect.objectContaining({ meta: "null", meta$v: 1 }),
		]);
		expect(await applied(table, put, { ...update, set: { meta: null } })).toEqual([
			expect.objectContaining({ meta: null, meta$v: null }),
		]);
	});

	it("bounds replay condition depth and counts a when's condition at its expression depth", async () => {
		let where: WhereNode = { eq: ["id", "a"] };
		for (let i = 0; i < NODE_DEPTH - 1; i++) where = { not: where };
		const expr: ExprNode = { when: [where, "yes", "no"] };
		expect(await applied(table, put, { ...update, set: { note: expr } })).toEqual([
			expect.objectContaining({ note: "no" }),
		]);
		await expect(applied(table, put, { ...update, set: { note: { concat: [expr, "!"] } } })).rejects.toMatchObject({
			code: "invalid",
			reason: "args",
			message: expect.stringContaining("nested deeper"),
		});
		await expect(applied(table, { ...deleteWhere, where: { not: { not: where } } })).rejects.toMatchObject({
			code: "invalid",
			reason: "args",
			message: expect.stringContaining("nested deeper"),
		});
	});

	it.each(["a\0b", "\ud800", "\udfff"])(
		"refuses a recorded prefix SQLite would not store as supplied (%j)",
		async (text) => {
			await expect(applied(table, { ...deleteWhere, where: { prefix: ["note", text] } })).rejects.toMatchObject({
				code: "invalid",
				reason: "args",
			});
		},
	);

	it.each<[string, StoreWrite[], string]>([
		[
			"a put for a table not recorded",
			[{ kind: "put", table: TABLE, row: {}, version: 1, columns: {} }],
			"is not recorded",
		],
		[
			"a key over an opt column",
			[{ ...table, key: ["note"] } as StoreWrite],
			'"note" is not a non-opt str or int column',
		],
		[
			"a json column without a fingerprint",
			[{ ...table, columns: { id: { type: "str" }, meta: { type: "json", version: 1 } } } as StoreWrite],
			"a json(...) column has a version and a fingerprint",
		],
		[
			"two host columns",
			[
				{
					...table,
					columns: { id: { type: "str" }, a: { type: "str", host: "session" }, b: { type: "str", host: "user" } },
				} as StoreWrite,
			],
			"more than one host column",
		],
		[
			"a host column that is opt",
			[
				{
					...table,
					columns: { id: { type: "str" }, a: { type: "str", host: "session", optional: true } },
				} as StoreWrite,
			],
			"a host column is a non-opt str column without a default",
		],
		[
			"a host column of an int type",
			[{ ...table, columns: { id: { type: "str" }, a: { type: "int", host: "session" } } } as StoreWrite],
			"a host column is a non-opt str column without a default",
		],
		[
			"a host kind that is no name",
			[{ ...table, columns: { id: { type: "str" }, a: { type: "str", host: "Session" } } } as StoreWrite],
			"expected lowercase",
		],
		[
			"a default of another type",
			[{ ...table, columns: { id: { type: "str" }, n: { type: "int", default: "x" } } } as StoreWrite],
			"is not a int value",
		],
		[
			"an index over an unknown column",
			[table, { kind: "index", table: TABLE, name: "by_x", columns: ["x"] }],
			'"x" is not a non-opt str, int or bool column',
		],
		[
			"an index twice",
			[
				table,
				{ kind: "index", table: TABLE, name: "by_id", columns: ["id"] },
				{ kind: "index", table: TABLE, name: "by_id", columns: ["id"] },
			],
			"not a new index name",
		],
		[
			"a version for a cell the row lacks",
			[table, { kind: "put", table: TABLE, row: { id: "a", done: false }, version: 1, columns: { meta: 1 } }],
			"no json(...) cell of the row",
		],
		[
			"a json cell that is no JSON",
			[
				table,
				{
					kind: "put",
					table: TABLE,
					row: { id: "a", done: false, meta: 1n as never },
					version: 1,
					columns: { meta: 1 },
				},
			],
			"not JSON",
		],
	])("refuses %s", async (_, writes, message) => {
		expect(await rejection(applied(...writes))).toMatchObject({
			code: "invalid",
			message: expect.stringContaining(message),
		});
	});
});
