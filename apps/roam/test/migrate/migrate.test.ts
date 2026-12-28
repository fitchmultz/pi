// `pi-roam migrate` over a data directory (`src/migrate/migrate.ts`, ERNDL-1192): the directory itself never edited
// (a converted, checked copy takes its place, the old one kept beside it, the cache moved over, the backup's upload
// heads left out); an existing working directory and linked stores are refused; a dry run changes nothing, even
// after a swap cut off; and the reset build's start refuses a pre-reset directory (`pre-reset-check.ts`).

import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readFile, readlink, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, it } from "node:test";
import { Refusal } from "../../src/migrate/convert-store.ts";
import { migrateDataDir } from "../../src/migrate/migrate.ts";
import { refusePreResetData } from "../../src/migrate/pre-reset-check.ts";
import { caseFolder, catalogOf, preResetStore, recordTable } from "./fixture.ts";

const NOW = new Date("2026-12-21T15:30:12Z");
const BACKUP = ".pre-reset-20261221-153012";

let root: string;
let data: string;
beforeEach(async () => {
	root = await caseFolder();
	data = join(root, "data");
	await mkdir(join(data, "server"), { recursive: true });
	const server = await preResetStore(join(data, "server", "store.sqlite"));
	recordTable(server, "pi.tools.coding-store", "pi.tools.coding");
	server.close();
	await mkdir(join(data, "workers", "s1"), { recursive: true });
	(await preResetStore(join(data, "workers", "s1", "store.sqlite"))).close();
	await mkdir(join(data, "cache", "node"), { recursive: true });
	await writeFile(join(data, "cache", "node", "x"), "cached");
	await mkdir(join(data, "backup", "target"), { recursive: true });
	await writeFile(join(data, "backup", "target", "server-d.json"), "{}");
	await writeFile(join(data, "backup", "paused.json"), "{}");
	await mkdir(join(data, "plugin-sources"));
	await symlink(join(data, "plugin-copies", "c"), join(data, "plugin-sources", "s"));
});

/** The Chord store schema and the coding table's version of the store at `path`. */
function storeOf(path: string): { schema: unknown; coding: unknown } {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const schema = db.prepare("SELECT version FROM chord_store_schema").get()?.version;
		return { schema, coding: catalogOf(db, "pi.tools.coding-store:pi.tools.coding")?.version };
	} finally {
		db.close();
	}
}

/** As if the run stopped right after renaming the directory, before installing the copy or moving the cache. */
async function interruptedSwap(): Promise<void> {
	await migrateDataDir(data, { dryRun: false, now: NOW });
	await rename(join(data, "cache"), join(`${data}${BACKUP}`, "cache"));
	await rename(data, `${data}.migrating`);
	await writeFile(join(`${data}.migrating`, ".migrated"), "");
}

describe("a run", () => {
	it("puts a converted, checked copy in the directory's place and keeps the old one beside it", async () => {
		const report = await migrateDataDir(data, { dryRun: false, now: NOW });
		assert.equal(report.backup, `${data}${BACKUP}`);
		assert.deepEqual(storeOf(join(data, "server", "store.sqlite")), { schema: 4, coding: 1 });
		assert.deepEqual(storeOf(join(data, "workers", "s1", "store.sqlite")).schema, 4);
		assert.deepEqual(storeOf(join(report.backup!, "server", "store.sqlite")), { schema: 3, coding: 2 });
		assert.deepEqual((await readdir(root)).sort(), ["data", `data${BACKUP}`]);
	});

	it("moves the cache over, leaves the backup's upload heads out and copies links as links", async () => {
		await migrateDataDir(data, { dryRun: false, now: NOW });
		assert.equal(await readFile(join(data, "cache", "node", "x"), "utf8"), "cached");
		assert.deepEqual(await readdir(join(data, "backup")), ["paused.json"]);
		assert.equal(await readlink(join(data, "plugin-sources", "s")), join(data, "plugin-copies", "c"));
	});

	it("backs up uppercase .SQLITE WAL databases without copying their sidecars", async () => {
		const extra = join(data, "extra.SQLITE");
		const writer = new DatabaseSync(extra);
		try {
			writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (value TEXT NOT NULL);");
			writer.prepare("INSERT INTO items (value) VALUES (?)").run("from-wal");
			assert.ok(await lstat(`${extra}-wal`));
			assert.ok(await lstat(`${extra}-shm`));
			await migrateDataDir(data, { dryRun: false, now: NOW });
		} finally {
			writer.close();
		}
		const entries = await readdir(data);
		assert.ok(entries.includes("extra.SQLITE"));
		assert.ok(!entries.includes("extra.SQLITE-wal"));
		assert.ok(!entries.includes("extra.SQLITE-shm"));
		const migrated = new DatabaseSync(extra, { readOnly: true });
		try {
			assert.deepEqual(
				migrated
					.prepare("SELECT value FROM items")
					.all()
					.map((row) => row.value),
				["from-wal"],
			);
		} finally {
			migrated.close();
		}
	});

	it("finishes a swap a crash cut off: the copy marked complete, the directory gone", async () => {
		await interruptedSwap();
		const report = await migrateDataDir(data, { dryRun: false });
		assert.deepEqual(report, { stores: [], backup: undefined });
		assert.deepEqual(storeOf(join(data, "server", "store.sqlite")).schema, 4);
		assert.equal(await readFile(join(data, "cache", "node", "x"), "utf8"), "cached");
		await assert.rejects(lstat(join(data, ".migrated")));
	});

	it("refuses a symbolic link at the migrating copy before finishing a swap", async () => {
		await rename(data, `${data}${BACKUP}`);
		const target = join(root, "attacker-target");
		await mkdir(target);
		await writeFile(join(target, ".migrated"), "");
		await symlink(target, `${data}.migrating`);
		await assert.rejects(
			migrateDataDir(data, { dryRun: false, now: NOW }),
			(error) => error instanceof Refusal && error.message.includes("symbolic link"),
		);
		await assert.rejects(lstat(data));
		assert.equal(await readlink(`${data}.migrating`), target);
		assert.equal(await readFile(join(target, ".migrated"), "utf8"), "");
		assert.deepEqual((await readdir(root)).sort(), ["attacker-target", "data.migrating", `data${BACKUP}`]);
	});
});

describe("changing nothing", () => {
	for (const dryRun of [true, false]) {
		const run = dryRun ? "a dry run" : "a migration";
		it(`${run} leaves an unmarked working directory alone`, async () => {
			const copy = `${data}.migrating`;
			await mkdir(copy);
			await writeFile(join(copy, "keep"), "unrelated");
			await assert.rejects(
				migrateDataDir(data, { dryRun }),
				(error) => error instanceof Refusal && error.message.includes(`${copy} already exists`),
			);
			assert.equal(await readFile(join(copy, "keep"), "utf8"), "unrelated");
			assert.deepEqual(await readdir(copy), ["keep"]);
		});

		for (const path of ["", "server", "server/store.sqlite", "workers", "workers/s1", "workers/s1/store.sqlite"]) {
			it(`${run} refuses a link at ${path || "the data directory"} without converting its store`, async () => {
				const link = join(data, path);
				const target = join(root, "linked");
				await rename(link, target);
				await symlink(target, link);
				const store = join(data, path.startsWith("workers") ? "workers/s1/store.sqlite" : "server/store.sqlite");
				const before = await readFile(store);
				await assert.rejects(migrateDataDir(data, { dryRun }), Refusal);
				assert.deepEqual((await readdir(root)).sort(), ["data", "linked"]);
				assert.equal(await readlink(link), target);
				assert.deepEqual(await readFile(store), before);
				assert.equal(storeOf(store).schema, 3);
			});
		}

		for (const { path, storeInTarget } of [
			{ path: "Server", storeInTarget: "store.sqlite" },
			{ path: "server/Store.sqlite", storeInTarget: "" },
			{ path: "Workers", storeInTarget: join("s1", "store.sqlite") },
			{ path: "workers/s1/Store.sqlite", storeInTarget: "" },
		]) {
			it(`${run} refuses a differently cased link at ${path} without converting its store`, async () => {
				const source = join(data, path.toLowerCase());
				const link = join(data, path);
				const target = join(root, "linked");
				await rename(source, target);
				await symlink(target, link);
				const store = storeInTarget === "" ? target : join(target, storeInTarget);
				const before = await readFile(store);
				const aliasesSource = await lstat(source).then(
					() => true,
					(error: NodeJS.ErrnoException) => {
						if (error.code === "ENOENT") return false;
						throw error;
					},
				);
				const expected =
					path.toLowerCase().startsWith("workers") || aliasesSource ? "symbolic link" : "no server/store.sqlite";
				await assert.rejects(
					migrateDataDir(data, { dryRun }),
					(error) => error instanceof Refusal && error.message.includes(expected),
				);
				assert.deepEqual((await readdir(root)).sort(), ["data", "linked"]);
				assert.equal(await readlink(link), target);
				assert.deepEqual(await readFile(store), before);
				assert.equal(storeOf(store).schema, 3);
			});
		}
	}

	it("a dry run leaves a swap a crash cut off for the next migration", async () => {
		await interruptedSwap();
		await assert.rejects(
			migrateDataDir(data, { dryRun: true }),
			(error) => error instanceof Refusal && error.message.includes("without --dry-run"),
		);
		assert.deepEqual((await readdir(root)).sort(), ["data.migrating", `data${BACKUP}`]);
		assert.equal(await readFile(join(`${data}.migrating`, ".migrated"), "utf8"), "");
		assert.equal(storeOf(join(`${data}.migrating`, "server", "store.sqlite")).schema, 4);
		assert.equal(storeOf(join(`${data}${BACKUP}`, "server", "store.sqlite")).schema, 3);
		assert.equal(await readFile(join(`${data}${BACKUP}`, "cache", "node", "x"), "utf8"), "cached");
	});

	it("a dry run converts and checks the copy, then removes it: the directory stays as it was", async () => {
		const report = await migrateDataDir(data, { dryRun: true });
		assert.equal(report.backup, undefined);
		assert.ok(report.stores.some(({ lines }) => lines.some((line) => line.includes("pi.tools.coding"))));
		assert.deepEqual(storeOf(join(data, "server", "store.sqlite")), { schema: 3, coding: 2 });
		assert.deepEqual(await readdir(root), ["data"]);
	});

	it("a refusal leaves the directory as it was and no copy", async () => {
		const db = new DatabaseSync(join(data, "server", "store.sqlite"));
		db.prepare("UPDATE chord_tables SET definition = json_set(definition, '$.fingerprint', 'unknown')").run();
		db.close();
		await assert.rejects(migrateDataDir(data, { dryRun: false }), /which the pre-reset build does not have/);
		assert.deepEqual(await readdir(root), ["data"]);
		assert.deepEqual(storeOf(join(data, "server", "store.sqlite")).schema, 3);
	});

	it("refuses a directory with a restore staged in it", async () => {
		await mkdir(join(data, "staged"));
		await assert.rejects(migrateDataDir(data, { dryRun: false }), /holds data staged by a restore/);
	});

	it("refuses a directory that holds no Pi's data", async () => {
		await assert.rejects(migrateDataDir(join(root, "none"), { dryRun: false }), /holds no Pi's data/);
	});
});

describe("the reset build's start", () => {
	it("refuses a pre-reset directory before opening anything, and starts on a converted one", async () => {
		assert.throws(() => refusePreResetData(data), /convert it first with pi-roam migrate/);
		await migrateDataDir(data, { dryRun: false, now: NOW });
		refusePreResetData(data);
		refusePreResetData(join(root, "none"));
	});
});
