// The last apply's record in the data directory (`src/apply-records.ts`): none before the first; each record reaches
// its followers at once and its file after the writes before it; a reopened Pi reads the last record and numbers the
// next one after it; a file that is no record is reported and read as none; a newer record is never replaced by an
// older one's write.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type ApplyRecord, BACKGROUND_CONTEXT as context, type PluginSourceKey } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { ApplyRecords } from "../src/apply-records.ts";
import { applyChangesOf } from "../src/plugin-rows.ts";
import { snapshotOf } from "./judged-rows.ts";
import { recording } from "./observer.ts";

let dataDir: string;
let reported: unknown[];

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "pi-roam-apply-records-"));
	await mkdir(join(dataDir, "server"));
	reported = [];
});

afterEach(() => rm(dataDir, { recursive: true, force: true }));

/** The records of the test's Pi. */
const open = () => ApplyRecords.open(dataDir, (error) => void reported.push(error));

/** A clean record numbered `seq`. */
function recordOf(seq: number): ApplyRecord {
	return {
		seq,
		appliedAt: ids.epochMs(seq),
		steps: [],
		stopped: null,
		restartNeeded: [],
		comparison: { kind: "compared" },
	};
}

/** The record the file holds. */
async function onDisk(): Promise<unknown> {
	return JSON.parse(await readFile(join(dataDir, "server", "last-apply.json"), "utf8"));
}

describe("the apply records", () => {
	it("hold none before the first apply, and number the first 1", async () => {
		const records = await open();
		assert.equal(records.followed.value, null);
		assert.equal(records.next(), 1);
		assert.deepEqual(reported, []);
	});

	it("give a record to its followers at once and write it; a reopened Pi reads it and numbers on", async () => {
		const records = await open();
		const observer = recording<ApplyRecord | null>();
		await records.followed.attach(observer, context);
		const record: ApplyRecord = {
			...recordOf(records.next()),
			changes: [
				{
					kind: "plugin",
					plugin: ids.pluginPath("polls"),
					name: ids.plugin("acme.polls"),
					title: "Polls",
					why: ["files", "on"],
				},
				{ kind: "named", name: ids.plugin("acme.gone"), why: ["off"] },
				{
					kind: "repository",
					repository: "npm-retired",
					source: "npm:@acme/retired" as PluginSourceKey,
					why: "sourceRemoved",
				},
			],
		};
		records.record(record);
		assert.deepEqual(observer.values, [record]);
		await records.written();
		assert.deepEqual(await onDisk(), record);
		const again = await open();
		assert.deepEqual(again.followed.value, record);
		assert.equal(again.next(), 2);
	});

	it("records a source with only unbuilt folders as a repository change", () => {
		const repository = "npm-retired";
		const source = "npm:@acme/retired" as PluginSourceKey;
		const { rows } = snapshotOf([{ name: `${repository}/plugin`, root: "/sources", claims: "acme.retired" }]);
		const marks = { dirty: [], install: [], restart: [] };
		const changes = applyChangesOf(
			rows,
			marks,
			{ plugins: {}, repositories: [{ repository, source, why: "sourceRemoved" }] },
			new Set([ids.pluginPath("unrelated")]),
		);
		assert.deepEqual(changes, [{ kind: "repository", repository, source, why: "sourceRemoved" }]);
	});

	it("reads an older record without a changes field and continues its numbering", async () => {
		const legacy = recordOf(4);
		await writeFile(join(dataDir, "server", "last-apply.json"), JSON.stringify(legacy));
		const reopened = await open();
		assert.deepEqual(reopened.followed.value, legacy);
		assert.equal(reopened.next(), 5);
		assert.deepEqual(reported, []);
	});

	it("keep the newest record when two are taken before the first write ends", async () => {
		const records = await open();
		records.record(recordOf(records.next()));
		const newer = recordOf(records.next());
		records.record(newer);
		await records.written();
		assert.deepEqual(await onDisk(), newer);
	});

	it("read a file that is no record as none, reported", async () => {
		await writeFile(join(dataDir, "server", "last-apply.json"), JSON.stringify({ seq: "one" }));
		const records = await open();
		assert.equal(records.followed.value, null);
		assert.equal(reported.length, 1);
		await writeFile(join(dataDir, "server", "last-apply.json"), "{");
		assert.equal((await open()).followed.value, null);
		assert.equal(reported.length, 2);
	});
});
