import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { installRelease, main } from "./install-fork.mjs";
import {
	aiName,
	assertPreserved,
	defaultCatalog,
	fixture,
	installer,
	receipt,
	tools,
	writePackageFixture,
} from "./install-fork-shared.test-fixtures.mjs";

/** @import { CatalogEntries, Fixture } from "./install-fork-shared.test-fixtures.mjs" */

/**
 * @param {Fixture} f
 * @param {string} operation
 * @param {string} candidateDirectory
 */
function select(f, operation, candidateDirectory) {
	return spawnSync(
		tools.node,
		[installer, operation, basename(candidateDirectory), "--releases", f.releases, "--selector", f.selector],
		{ env: f.env, encoding: "utf8" },
	);
}

await test("CLI selection permits first install, equal IDs despite API changes, and image/classifier growth", async (t) => {
	const f = fixture(t);
	rmSync(f.selector);
	/** @type {readonly CatalogEntries[]} */
	const catalogs = [
		defaultCatalog,
		[["fixture-provider", "fixture-model", "chat", "different-api"]],
		[
			["fixture-provider", "fixture-model", "chat", "different-api"],
			["new-provider", "image/model", "image", "image-api"],
			["new-provider", "classifier/model", "classifier", "classifier-api"],
		],
	];
	for (const [index, catalog] of catalogs.entries()) {
		// A catalog can change independently of the source commit.
		const candidate = await installRelease({ ...f, receipt: receipt("1", catalog), stage: true }, (directory) =>
			writePackageFixture(directory, catalog),
		);
		const selected = select(f, "--activate", candidate.directory);
		assert.equal(selected.status, 0, selected.stderr);
		assert.equal(readlinkSync(f.selector), candidate.packageDir);
		if (index === 0) {
			assert.equal(existsSync(`${f.selector}.previous`), false);
		}
	}
});

await test("CLI refuses lost provider/model IDs without changing either link; removal acceptance and older rollback are explicit", async (t) => {
	const f = fixture(t);
	/** @type {CatalogEntries} */
	const richCatalog = [
		...defaultCatalog,
		["fixture-provider", "same-id", "chat", "fixture-api"],
		["fixture-provider", "removed-chat", "chat", "fixture-api"],
		["removed-provider", "same-id", "image", "image-api"],
		["removed-provider", "classify/model", "classifier", "classifier-api"],
	];
	const rich = await installRelease({ ...f, receipt: receipt("1", richCatalog) }, (directory) =>
		writePackageFixture(directory, richCatalog),
	);
	/** @type {CatalogEntries} */
	const smallerCatalog = [...defaultCatalog, ["fixture-provider", "same-id", "chat", "fixture-api"]];
	const smallReceipt = receipt("2", smallerCatalog);
	const smaller = await installRelease({ ...f, receipt: smallReceipt, stage: true }, (directory) =>
		writePackageFixture(directory, smallerCatalog),
	);
	const links = [f.selector, `${f.selector}.previous`].map((path) => ({
		path,
		target: readlinkSync(path),
		inode: lstatSync(path).ino,
	}));
	const receiptBefore = readFileSync(join(smaller.directory, "fork-release.json"));
	const refused = select(f, "--activate", smaller.directory);
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /fixture-provider\/removed-chat/);
	assert.match(refused.stderr, /removed-provider\/same-id/);
	assert.match(refused.stderr, /removed-provider\/classify\/model/);
	assert.match(refused.stderr, /--accept-model-removals/);
	assert.ok(refused.stderr.includes(`validated release remains staged: ${basename(smaller.directory)}`));
	const recovery = refused.stderr.match(/then run from a fork checkout:\n  (.+)\n/)?.[1];
	assert.ok(recovery !== undefined && recovery.length > 0, refused.stderr);
	await assert.rejects(
		installRelease({ ...f, receipt: smallReceipt }, () => assert.fail("must reuse frozen release")),
		/Refusing activation/,
	);
	for (const { path, target, inode } of links) {
		assert.equal(readlinkSync(path), target);
		assert.equal(lstatSync(path).ino, inode);
	}
	assert.deepEqual(readFileSync(join(smaller.directory, "fork-release.json")), receiptBefore);
	assert.equal(existsSync(`${f.selector}.lock`), false);

	const accepted = spawnSync("bash", ["-c", recovery], {
		cwd: resolve(dirname(installer), ".."),
		env: f.env,
		encoding: "utf8",
	});
	assert.equal(accepted.status, 0, accepted.stderr);
	assert.match(accepted.stderr, /Accepted intentional model removals/);
	assert.match(accepted.stderr, /removed-provider\/same-id/);
	assert.equal(readlinkSync(f.selector), smaller.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), rich.packageDir);

	assert.equal(select(f, "--activate", rich.directory).status, 0);
	const rollback = select(f, "--rollback", smaller.directory);
	assert.equal(rollback.status, 0, rollback.stderr);
	assert.match(rollback.stderr, /Explicit rollback: catalog downgrade check skipped/);
	assert.equal(readlinkSync(f.selector), smaller.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), rich.packageDir);
	assert.deepEqual(readFileSync(join(smaller.directory, "fork-release.json")), receiptBefore);
	assert.equal(select(f, "--activate", rich.directory).status, 0);
	await installRelease({ ...f, receipt: smallReceipt, acceptModelRemovals: true }, () =>
		assert.fail("must reuse frozen release"),
	);
	assert.equal(readlinkSync(f.selector), smaller.packageDir);
});

await test("removal acceptance never bypasses malformed or receipt-mismatched frozen catalogs", async (t) => {
	const f = fixture(t);
	const candidate = await installRelease({ ...f, receipt: receipt(), stage: true }, writePackageFixture);
	const data = join(candidate.directory, "node_modules", aiName, "dist/providers/data");
	const shard = join(data, "fixture-provider.json");
	const originalShard = readFileSync(shard);
	const manifest = join(data, ".manifest.json");
	const originalManifest = readFileSync(manifest);
	const paths = [
		"--activate",
		basename(candidate.directory),
		"--releases",
		f.releases,
		"--selector",
		f.selector,
		"--accept-model-removals",
	];
	writeFileSync(shard, "{}");
	await assert.rejects(main(paths), /Invalid generated model data/);
	assertPreserved(f);
	writeFileSync(shard, originalShard);
	writeFileSync(manifest, "{}");
	await assert.rejects(main(paths), /Installed catalog does not match its release receipt/);
	assertPreserved(f);
	writeFileSync(manifest, originalManifest);
	rmSync(join(f.oldPackage, "node_modules", aiName, "dist/providers/data"), { recursive: true });
	await assert.rejects(main(paths), /ENOENT/);
	assertPreserved(f);
	assert.equal(existsSync(`${f.selector}.previous`), false);
	// Explicit recovery does not require reading an older release's catalog.
	await main(["--rollback", basename(candidate.directory), "--releases", f.releases, "--selector", f.selector]);
	assert.equal(readlinkSync(f.selector), candidate.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), f.oldPackage);
});

await test("intentional-removal acceptance cannot be attached to operations without a normal selection", async (t) => {
	const f = fixture(t);
	for (const operation of [["--stage"], ["--prune", "--keep", "0"], ["--rollback", "older"]]) {
		await assert.rejects(
			main([...operation, "--accept-model-removals", "--releases", f.releases, "--selector", f.selector]),
			/cannot combine/,
		);
	}
	assertPreserved(f);
	assert.equal(existsSync(f.releases), false);
});
