import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import lockfile from "proper-lockfile";
import { lockForkSelector } from "../packages/coding-agent/src/utils/fork-release-store.ts";
import { activateRelease, installRelease, main, pruneReleases, releaseIdentity } from "./install-fork.mjs";
import {
	assertPreserved,
	fixture,
	installer,
	name,
	receipt,
	tools,
	writePackageFixture,
} from "./install-fork-shared.test-fixtures.mjs";

/**
 * @import { LockOptions } from "proper-lockfile"
 * @import { Fixture } from "./install-fork-shared.test-fixtures.mjs"
 * @typedef {{ identity: string; directory: string }} ReleaseDir
 */

/**
 * @param {Fixture} f
 * @param {string} commit
 * @param {number} validatedAt
 * @returns {ReleaseDir}
 */
function validatedRelease(f, commit, validatedAt) {
	const directory = join(f.releases, releaseIdentity(receipt(commit)));
	writePackageFixture(directory);
	writeFileSync(join(directory, "fork-release.json"), JSON.stringify({ ...receipt(commit), validated: true }));
	utimesSync(join(directory, "fork-release.json"), validatedAt, validatedAt);
	return { identity: basename(directory), directory };
}

/**
 * @param {Fixture} f
 * @param {string} commit
 * @param {number} validatedAt
 * @returns {Promise<ReleaseDir>}
 */
async function stagedRelease(f, commit, validatedAt) {
	const release = await installRelease({ ...f, receipt: receipt(commit), stage: true }, writePackageFixture);
	utimesSync(join(release.directory, "fork-release.json"), validatedAt, validatedAt);
	return { identity: basename(release.directory), directory: release.directory };
}

await test("adopting a legacy two-selector store never prunes another selector's release", async (t) => {
	const f = fixture(t);
	const a = validatedRelease(f, "1", 1_000);
	const b = validatedRelease(f, "2", 1_001);
	rmSync(f.selector);
	symlinkSync(join(a.directory, "node_modules", name), f.selector);
	const secondSelector = join(f.root, "second-selector");
	symlinkSync(join(b.directory, "node_modules", name), secondSelector);
	const before = readFileSync(join(b.directory, "fork-release.json"));
	assert.equal(existsSync(join(f.releases, ".owner-selector")), false);
	assert.deepEqual(await pruneReleases({ ...f, keep: 0 }, () => ""), { kept: 2, removed: [] });
	// Reusing an existing release must not convert it into an owned, prunable release.
	await installRelease({ ...f, receipt: receipt("2"), stage: true }, () => assert.fail("must not rebuild"));
	assert.deepEqual(await pruneReleases({ ...f, keep: 0 }, () => ""), { kept: 2, removed: [] });
	assert.deepEqual(readFileSync(join(b.directory, "fork-release.json")), before);
	assert.ok(existsSync(f.selector));
	assert.ok(existsSync(secondSelector));
	assert.ok(existsSync(a.directory));
	assert.ok(existsSync(b.directory));
});

await test("a nonexistent selector adopting a nonempty store prunes nothing pre-existing", async (t) => {
	const f = fixture(t);
	const legacy = validatedRelease(f, "1", 1_000);
	const liveSelector = join(f.root, "live-selector");
	symlinkSync(join(legacy.directory, "node_modules", name), liveSelector);
	const typo = join(f.root, "nonexistent-selector");
	assert.deepEqual(await pruneReleases({ ...f, selector: typo, keep: 0 }, () => ""), { kept: 1, removed: [] });
	assert.ok(existsSync(liveSelector));
	assert.ok(existsSync(legacy.directory));
	assert.equal(existsSync(typo), false);
});

await test("a release store adopts one canonical selector and refuses another without deleting anything", async (t) => {
	const f = fixture(t);
	const a = validatedRelease(f, "1", 1_000);
	const b = validatedRelease(f, "2", 1_001);
	const alias = join(f.root, "npm-alias");
	symlinkSync(join(f.root, "npm-global"), alias);
	const aliasSelector = join(alias, "lib/node_modules", name);
	await activateRelease(f.releases, a.identity, aliasSelector);
	await activateRelease(f.releases, b.identity, f.selector);
	const secondSelector = join(f.root, "second-selector");
	symlinkSync(join(a.directory, "node_modules", name), secondSelector);
	const before = readdirSync(f.releases).sort();
	const refused = /owned by selector .*Use a separate release store/;
	await assert.rejects(
		pruneReleases({ ...f, selector: secondSelector, keep: 0 }, () => ""),
		refused,
	);
	for (const stage of [false, true]) {
		await assert.rejects(
			installRelease({ ...f, selector: secondSelector, receipt: receipt("3"), stage }, () =>
				assert.fail("must not build"),
			),
			refused,
		);
	}
	for (const operation of ["--activate", "--rollback"]) {
		await assert.rejects(
			main([operation, a.identity, "--releases", f.releases, "--selector", secondSelector]),
			refused,
		);
	}
	assert.deepEqual(readdirSync(f.releases).sort(), before);
	assert.equal(
		readFileSync(join(f.releases, ".owner-selector"), "utf8"),
		`${join(realpathSync(dirname(f.selector)), basename(f.selector))}\n`,
	);
	assert.equal(readlinkSync(secondSelector), join(a.directory, "node_modules", name));
	assert.equal(readlinkSync(f.selector), join(b.directory, "node_modules", name));
	assert.ok(existsSync(a.directory));
	assert.ok(existsSync(b.directory));
});

await test("an incomplete first claim refuses every mutation without repairing ownership", async (t) => {
	const f = fixture(t);
	const candidate = validatedRelease(f, "1", 1_000);
	const ownerFile = join(f.releases, ".owner-selector");
	const before = readdirSync(f.releases).sort();
	for (const contents of ["", f.selector.slice(0, -1)]) {
		writeFileSync(ownerFile, contents);
		await assert.rejects(
			installRelease({ ...f, receipt: receipt("2"), stage: true }, () => assert.fail("must not build")),
			/owned by selector/,
		);
		for (const args of [
			["--activate", candidate.identity],
			["--rollback", candidate.identity],
			["--prune", "--keep", "0"],
		]) {
			await assert.rejects(main([...args, "--selector", f.selector, "--releases", f.releases]), /owned by selector/);
		}
		assert.equal(readFileSync(ownerFile, "utf8"), contents);
		assert.deepEqual(readdirSync(f.releases).sort(), [...before, ".owner-selector"].sort());
		assertPreserved(f);
		assert.equal(existsSync(`${f.selector}.lock`), false);
	}
});

await test("simultaneous first adopters with different selector locks cannot share a release store", async (t) => {
	const f = fixture(t);
	const candidate = validatedRelease(f, "1", 1_000);
	const secondSelector = join(f.root, "second-selector");
	symlinkSync(f.oldPackage, secondSelector);
	/**
	 * @param {string} selector
	 * @returns {Promise<{ status: number | null; stderr: string }>}
	 */
	const runActivator = (selector) =>
		new Promise((resolvePromise, reject) => {
			const child = spawn(
				tools.node,
				[installer, "--activate", candidate.identity, "--releases", f.releases, "--selector", selector],
				{ env: f.env },
			);
			let stderr = "";
			child.stdout.resume();
			child.stderr.on("data", (chunk) => {
				stderr += String(chunk);
			});
			child.on("error", reject);
			child.on("close", (status) => resolvePromise({ status, stderr }));
		});
	const results = await Promise.all([f.selector, secondSelector].map(runActivator));
	assert.deepEqual(
		results.map((result) => result.status).sort((left, right) => (left ?? -1) - (right ?? -1)),
		[0, 1],
	);
	const failed = results.find((result) => result.status === 1);
	assert.ok(failed !== undefined);
	assert.match(failed.stderr, /owned by selector .*Use a separate release store/);
	assert.ok(existsSync(candidate.directory));
});

await test("prunes old validated releases except selected, previous and visibly running ones", async (t) => {
	const f = fixture(t);
	/** @type {ReleaseDir[]} */
	const releases = [];
	for (const [index, commit] of ["1", "2", "3", "4", "5", "6"].entries()) {
		releases.push(await stagedRelease(f, commit, 1_000 + index));
	}
	const [previous, selected, running, old, newer, newest] = releases;
	assert.ok(
		previous !== undefined &&
			selected !== undefined &&
			running !== undefined &&
			old !== undefined &&
			newer !== undefined &&
			newest !== undefined,
	);
	await activateRelease(f.releases, previous.identity, f.selector);
	await activateRelease(f.releases, selected.identity, f.selector);
	const legacy = join(f.releases, "legacy-release");
	const installing = join(f.releases, releaseIdentity(receipt("7")));
	for (const directory of [legacy, installing]) {
		mkdirSync(directory, { recursive: true });
	}

	const result = await pruneReleases(
		{ releases: f.releases, selector: f.selector, keep: 2 },
		() => `p1\nn${running.directory}/node_modules/native.node\n`,
	);

	assert.deepEqual(result, { kept: 5, removed: [old.identity] });
	assert.equal(existsSync(old.directory), false);
	for (const directory of [previous, selected, running, newer, newest]
		.map((release) => release.directory)
		.concat(legacy, installing)) {
		assert.ok(existsSync(directory), directory);
	}
	assert.equal(readlinkSync(f.selector), join(selected.directory, "node_modules", name));
});

await test("prune is a separate operation and requires an explicit keep count", async (t) => {
	const f = fixture(t);
	const paths = ["--releases", f.releases, "--selector", f.selector];
	await assert.rejects(main(["--prune", ...paths]), /Use --prune with --keep/);
	await assert.rejects(main(["--keep", "1", ...paths]), /Use --prune with --keep/);
	for (const keep of ["-1", "two", "1.5"]) {
		await assert.rejects(main(["--prune", "--keep", keep, ...paths]), /non-negative integer/);
	}
	await assert.rejects(main(["--prune", "--keep", "1", "--stage", ...paths]), /cannot combine/);
	await assert.rejects(main(["--prune", "--keep", "1", "--rollback", "x", ...paths]), /cannot combine/);
	assertPreserved(f);
});

await test("a competing activation rechecks its candidate after prune releases the lock", async (t) => {
	const f = fixture(t);
	const a = await stagedRelease(f, "1", 1_000);
	const b = await stagedRelease(f, "2", 1_001);
	await activateRelease(f.releases, a.identity, f.selector);
	/** @type {Promise<void>[]} */
	const activations = [];
	await pruneReleases({ releases: f.releases, selector: f.selector, keep: 0 }, () => {
		// Try to select B after prune has read its protected links.
		activations.push(assert.rejects(activateRelease(f.releases, b.identity, f.selector), { code: "ENOENT" }));
		return "";
	});
	assert.equal(activations.length, 1);
	await Promise.all(activations);
	assert.ok(existsSync(f.selector), "Pruning must never leave the selected runtime dangling");
	assert.equal(readlinkSync(f.selector), join(a.directory, "node_modules", name));
	assert.equal(existsSync(b.directory), false);
	assert.equal(existsSync(`${f.selector}.lock`), false);
});

await test("installation, activation, rollback and pruning honor the updater's selector lock", async (t) => {
	const f = fixture(t);
	const candidate = validatedRelease(f, "1", 1_000);
	// Exercise retry exhaustion against a real held lock without waiting through five full backoffs.
	const acquire = lockfile.lock.bind(lockfile);
	t.mock.method(lockfile, "lock", (/** @type {string} */ file, /** @type {LockOptions | undefined} */ options) =>
		acquire(file, { ...options, retries: [1, 1] }),
	);
	const release = await lockForkSelector(f.selector);
	try {
		await assert.rejects(
			installRelease({ ...f, receipt: receipt() }, () => assert.fail("must not build")),
			{ code: "ELOCKED" },
		);
		for (const args of [
			["--activate", candidate.identity],
			["--rollback", candidate.identity],
			["--prune", "--keep", "0"],
		]) {
			await assert.rejects(main([...args, "--selector", f.selector, "--releases", f.releases]), { code: "ELOCKED" });
		}
		assertPreserved(f);
		assert.ok(existsSync(candidate.directory));
	} finally {
		await release();
	}
	// A paused long build or SIGKILL must not permit another operation to steal the lock.
	mkdirSync(`${f.selector}.lock`);
	utimesSync(`${f.selector}.lock`, new Date(0), new Date(0));
	await assert.rejects(activateRelease(f.releases, candidate.identity, f.selector), { code: "ELOCKED" });
});
