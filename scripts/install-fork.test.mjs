import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
	readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import lockfile from "proper-lockfile";
import { createModelDataManifest } from "../packages/ai/scripts/model-data.ts";
import { removeForkNpmLogs } from "../packages/coding-agent/src/utils/fork-npm-cache.ts";
import { lockForkSelector } from "../packages/coding-agent/src/utils/fork-release-store.ts";
import { smokeTestCodingAgent } from "./coding-agent-smoke.mjs";
import { produceArtifactSet } from "./package-artifacts.mjs";
import {
	activateRelease, installBuildDependencies, installFrozenConsumer, installRelease, isolatedEnvironment, main, prepareTermuxCompiler, pruneReleases, releaseIdentity, resolveBuildTools, smokeTestFork,
} from "./install-fork.mjs";

const name = "@earendil-works/pi-coding-agent";
const aiName = "@earendil-works/pi-ai";
const defaultCatalog = [["fixture-provider", "fixture-model", "chat", "fixture-api"]];
const tools = resolveBuildTools();

test("runs the installer CLI through a symlinked path", (t) => {
	const f = fixture(t);
	const entry = join(f.root, "install-fork.mjs");
	symlinkSync(fileURLToPath(new URL("./install-fork.mjs", import.meta.url)), entry);
	const output = execFileSync(tools.node, [entry, "--help"], { env: f.env, encoding: "utf8" });
	assert.match(output, /Usage: node scripts\/install-fork\.mjs/);
	assert.match(output, /Termux x64.*Go >=1\.27/);
	assert.match(output, /termux-compiler\/<key>\/tsc/);
});

test("importing the installer from stdin does not run the CLI", () => {
	const entry = new URL("./install-fork.mjs", import.meta.url).href;
	const output = execFileSync(tools.node, ["--input-type=module", "-"], {
		input: `import ${JSON.stringify(entry)};`,
		encoding: "utf8",
	});
	assert.equal(output, "");
});

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-fork-selector-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cache = join(root, "cache");
	const env = isolatedEnvironment(home, tools, cache);
	const selector = join(root, "npm-global/lib/node_modules", name);
	const oldPackage = join(root, "old-release");
	mkdirSync(oldPackage);
	writeFileSync(join(oldPackage, "untouched"), "previous runtime");
	writeFileSync(join(oldPackage, "package.json"), JSON.stringify({ name }));
	writeCatalogFixture(join(oldPackage, "node_modules", aiName));
	mkdirSync(dirname(selector), { recursive: true });
	symlinkSync(oldPackage, selector);
	for (const filename of ["settings.json", "auth.json", "sessions/real.jsonl"]) {
		const path = join(home, ".pi/agent", filename);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `preserve ${filename}`);
	}
	return { root, cache, env, selector, oldPackage, releases: join(root, "releases") };
}

function catalogFiles(entries = defaultCatalog) {
	const providers = {};
	const structure = {};
	for (const [provider, id, type, api] of entries) {
		providers[provider] ??= {};
		providers[provider][api] ??= {};
		structure[provider] ??= {};
		structure[provider][`${type}:${id}`] = api;
		providers[provider][api][`${type}:${id}`] = {
			provider, id, type, api, name: id, baseUrl: "", input: ["text"],
			...(type === "image" ? { output: ["image"] } : { contextWindow: 100, maxTokens: 10, reasoning: false }),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
	}
	const files = Object.fromEntries(Object.entries(providers).map(([provider, groups]) => [`${provider}.json`, JSON.stringify(groups)]));
	files[".manifest.json"] = JSON.stringify(createModelDataManifest(structure, files, "2026-10-03T00:00:00Z"));
	return files;
}

function writeCatalogFixture(directory, entries = defaultCatalog) {
	mkdirSync(join(directory, "dist/providers/data"), { recursive: true });
	writeFileSync(join(directory, "package.json"), JSON.stringify({
		name: aiName, version: "1.0.0", type: "module", exports: { "./models": { import: "./dist/models.js" } },
	}));
	writeFileSync(join(directory, "dist/models.js"), 'throw new Error("Catalog comparison must not execute provider code");');
	for (const [file, content] of Object.entries(catalogFiles(entries))) writeFileSync(join(directory, "dist/providers/data", file), content);
}

function receipt(commit = "a", catalog = defaultCatalog) {
	return {
		commit: commit.repeat(40), catalogSha256: createHash("sha256").update(catalogFiles(catalog)[".manifest.json"]).digest("hex"), archiveSha256: "c".repeat(64),
		node: process.versions.node, npm: tools.npmVersion, platform: process.platform, arch: process.arch,
	};
}

function packages(f, { brokenCli = false } = {}) {
	const packages = [[name, "coding-agent"], ["@earendil-works/chord", "chord"], [aiName, "ai"]].map(([name, folder]) => ({
		name,
		directory: join(f.root, "source/packages", folder),
	}));
	for (const pkg of packages) {
		if (pkg.name === aiName) { writeCatalogFixture(pkg.directory); continue; }
		const coding = pkg.name === name;
		const files = {
			"package.json": JSON.stringify({
				name: pkg.name, version: "1.0.0", type: "module", exports: "./dist/index.js",
				...(coding ? {
					dependencies: { "@earendil-works/chord": "1.0.0", [aiName]: "1.0.0" },
					bin: { pi: "dist/bundle/cli.js" }, scripts: { postinstall: "node -e 'process.exit(27)'" },
				} : {}),
			}),
			"dist/index.js": coding ? `
import { identity } from "@earendil-works/chord";
if (identity !== "fixture fork") throw new Error("Resolved public package instead of local fork");
export function createAgentSession() {}
export class SessionManager { static inMemory() {} }
export class ModelRuntime { static create() {} }
` : 'export const identity = "fixture fork";',
			...(coding ? {
				"dist/cli.js": brokenCli ? "process.exit(19);" : 'console.log("1.0.0");',
				"dist/bundle/cli.js": brokenCli ? "process.exit(19);" : 'console.log("1.0.0");',
				"dist/bundle/cli-worker.js": "// Native worker fixture\n",
			} : {}),
		};
		for (const [filename, content] of Object.entries(files)) {
			mkdirSync(dirname(join(pkg.directory, filename)), { recursive: true });
			writeFileSync(join(pkg.directory, filename), content);
		}
	}
	return packages;
}

function installFixture(f, options = {}) {
	const pkgs = packages(f, options);
	return (directory) => {
		const lockDirectory = join(f.root, "install-lock");
		const manifest = { private: true, dependencies: { [name]: "1.0.0" } };
		const lock = { lockfileVersion: 3, requires: true, packages: { "": manifest } };
		for (const pkg of pkgs) {
			const { version, dependencies, bin } = JSON.parse(readFileSync(join(pkg.directory, "package.json"), "utf8"));
			lock.packages[`node_modules/${pkg.name}`] = { version, dependencies, bin };
		}
		mkdirSync(lockDirectory, { recursive: true });
		writeFileSync(join(lockDirectory, "package.json"), JSON.stringify(manifest));
		writeFileSync(join(lockDirectory, "package-lock.json"), JSON.stringify(lock));
		const artifactSet = produceArtifactSet({
			repoRoot: join(f.root, "source"), outDir: join(directory, "artifacts"), build: false, source: null,
			npmOptions: { node: tools.node, npm: tools.npm, env: f.env },
		});
		if (options.brokenTarball) {
			const artifact = artifactSet.getPackage(name);
			writeFileSync(artifact.tarballPath, "not an npm tarball");
			// A matching digest forces npm to read the unusable archive instead of its valid pack cache.
			artifact.integrity = `sha512-${createHash("sha512").update(readFileSync(artifact.tarballPath)).digest("base64")}`;
		}
		installFrozenConsumer(directory, artifactSet, lockDirectory, { ...tools, npm: options.npm ?? tools.npm }, f.env);
		smokeTestCodingAgent(directory, tools.node);
	};
}

function assertPreserved(f) {
	assert.equal(readlinkSync(f.selector), f.oldPackage);
	assert.equal(readFileSync(join(f.oldPackage, "untouched"), "utf8"), "previous runtime");
	for (const filename of ["settings.json", "auth.json", "sessions/real.jsonl"]) {
		assert.equal(readFileSync(join(f.env.HOME, ".pi/agent", filename), "utf8"), `preserve ${filename}`);
	}
}

test("stages real npm artifacts, selects atomically, reuses without rebuilding, and rolls back", async (t) => {
	const f = fixture(t);
	const frozenLock = join(f.root, "frozen-lock.json");
	const npm = join(f.root, "npm-ci-observer.cjs");
	writeFileSync(npm, `require("node:fs").copyFileSync("package-lock.json", ${JSON.stringify(frozenLock)});
require(${JSON.stringify(tools.npm)});
`);
	const first = await installRelease({ ...f, receipt: receipt(), stage: true }, installFixture(f, { npm }));
	assert.deepEqual(readFileSync(join(first.directory, "package-lock.json")), readFileSync(frozenLock));
	assertPreserved(f);
	assert.equal(first.changed, false);
	assert.equal(first.reused, false);
	assert.equal(lstatSync(first.packageDir).isSymbolicLink(), false);
	const before = readFileSync(join(first.directory, "fork-release.json"));
	const inode = lstatSync(first.packageDir).ino;
	const active = await installRelease({ ...f, receipt: receipt() }, () => assert.fail("A verified release must not be rebuilt"));
	assert.equal(active.reused, true);
	assert.equal(readlinkSync(f.selector), first.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), f.oldPackage);
	assert.deepEqual(readFileSync(join(first.directory, "fork-release.json")), before);
	assert.equal(lstatSync(first.packageDir).ino, inode);
	const selectorInode = lstatSync(f.selector).ino;
	assert.equal((await activateRelease(f.releases, releaseIdentity(receipt()), f.selector)).changed, false);
	assert.equal(lstatSync(f.selector).ino, selectorInode);

	const second = await installRelease({ ...f, receipt: receipt("d") }, installFixture(f));
	assert.equal(readlinkSync(f.selector), second.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), first.packageDir);
	await main(["--rollback", releaseIdentity(receipt()), "--releases", f.releases, "--selector", f.selector]);
	assert.equal(readlinkSync(f.selector), first.packageDir);
	assert.deepEqual(readFileSync(join(first.directory, "fork-release.json")), before);
	assert.ok(existsSync(second.packageDir));
});

test("CLI selection permits first install, equal IDs despite API changes, and image/classifier growth", async (t) => {
	const f = fixture(t);
	rmSync(f.selector);
	const catalogs = [
		defaultCatalog,
		[["fixture-provider", "fixture-model", "chat", "different-api"]],
		[["fixture-provider", "fixture-model", "chat", "different-api"],
			["new-provider", "image/model", "image", "image-api"],
			["new-provider", "classifier/model", "classifier", "classifier-api"]],
	];
	for (const [index, catalog] of catalogs.entries()) {
		const candidate = await installRelease({ ...f, receipt: receipt(String(index + 1), catalog), stage: true },
			(directory) => writePackageFixture(directory, catalog));
		const selected = spawnSync(tools.node, [fileURLToPath(new URL("./install-fork.mjs", import.meta.url)),
			"--activate", basename(candidate.directory), "--releases", f.releases, "--selector", f.selector], { env: f.env, encoding: "utf8" });
		assert.equal(selected.status, 0, selected.stderr);
		assert.equal(readlinkSync(f.selector), candidate.packageDir);
		if (index === 0) assert.equal(existsSync(`${f.selector}.previous`), false);
	}
});

test("CLI refuses lost provider/model IDs without changing either link; removal acceptance and older rollback are explicit", async (t) => {
	const f = fixture(t);
	const richCatalog = [
		...defaultCatalog,
		["fixture-provider", "same-id", "chat", "fixture-api"],
		["fixture-provider", "removed-chat", "chat", "fixture-api"],
		["removed-provider", "same-id", "image", "image-api"],
		["removed-provider", "classify/model", "classifier", "classifier-api"],
	];
	const rich = await installRelease({ ...f, receipt: receipt("1", richCatalog) },
		(directory) => writePackageFixture(directory, richCatalog));
	const smallerCatalog = [...defaultCatalog, ["fixture-provider", "same-id", "chat", "fixture-api"]];
	const smallReceipt = receipt("2", smallerCatalog);
	const smaller = await installRelease({ ...f, receipt: smallReceipt, stage: true },
		(directory) => writePackageFixture(directory, smallerCatalog));
	const links = [f.selector, `${f.selector}.previous`].map((path) => ({ path, target: readlinkSync(path), inode: lstatSync(path).ino }));
	const receiptBefore = readFileSync(join(smaller.directory, "fork-release.json"));
	const cli = (operation, identity, extra = []) => spawnSync(tools.node,
		[fileURLToPath(new URL("./install-fork.mjs", import.meta.url)), operation, identity,
			"--releases", f.releases, "--selector", f.selector, ...extra], { env: f.env, encoding: "utf8" });
	const refused = cli("--activate", basename(smaller.directory));
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /fixture-provider\/removed-chat/);
	assert.match(refused.stderr, /removed-provider\/same-id/);
	assert.match(refused.stderr, /removed-provider\/classify\/model/);
	assert.match(refused.stderr, /--accept-model-removals/);
	assert.ok(refused.stderr.includes(`validated release remains staged: ${basename(smaller.directory)}`));
	const recovery = refused.stderr.match(/then run from a fork checkout:\n  (.+)\n/)?.[1];
	assert.ok(recovery, refused.stderr);
	await assert.rejects(installRelease({ ...f, receipt: smallReceipt }, () => assert.fail("must reuse frozen release")), /Refusing activation/);
	for (const { path, target, inode } of links) {
		assert.equal(readlinkSync(path), target);
		assert.equal(lstatSync(path).ino, inode);
	}
	assert.deepEqual(readFileSync(join(smaller.directory, "fork-release.json")), receiptBefore);
	assert.equal(existsSync(`${f.selector}.lock`), false);

	const accepted = spawnSync("bash", ["-c", recovery], {
		cwd: resolve(dirname(fileURLToPath(import.meta.url)), ".."), env: f.env, encoding: "utf8",
	});
	assert.equal(accepted.status, 0, accepted.stderr);
	assert.match(accepted.stderr, /Accepted intentional model removals/);
	assert.match(accepted.stderr, /removed-provider\/same-id/);
	assert.equal(readlinkSync(f.selector), smaller.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), rich.packageDir);

	assert.equal(cli("--activate", basename(rich.directory)).status, 0);
	const rollback = cli("--rollback", basename(smaller.directory));
	assert.equal(rollback.status, 0, rollback.stderr);
	assert.match(rollback.stderr, /Explicit rollback: catalog downgrade check skipped/);
	assert.equal(readlinkSync(f.selector), smaller.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), rich.packageDir);
	assert.deepEqual(readFileSync(join(smaller.directory, "fork-release.json")), receiptBefore);
	assert.equal(cli("--activate", basename(rich.directory)).status, 0);
	await installRelease({ ...f, receipt: smallReceipt, acceptModelRemovals: true }, () => assert.fail("must reuse frozen release"));
	assert.equal(readlinkSync(f.selector), smaller.packageDir);
});

test("removal acceptance never bypasses malformed or receipt-mismatched frozen catalogs", async (t) => {
	const f = fixture(t);
	const candidate = await installRelease({ ...f, receipt: receipt(), stage: true }, writePackageFixture);
	const data = join(candidate.directory, "node_modules", aiName, "dist/providers/data");
	const shard = join(data, "fixture-provider.json");
	const originalShard = readFileSync(shard);
	const manifest = join(data, ".manifest.json");
	const originalManifest = readFileSync(manifest);
	const paths = ["--activate", basename(candidate.directory), "--releases", f.releases, "--selector", f.selector, "--accept-model-removals"];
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

test("intentional-removal acceptance cannot be attached to operations without a normal selection", async (t) => {
	const f = fixture(t);
	for (const operation of [["--stage"], ["--prune", "--keep", "0"], ["--rollback", "older"]]) {
		await assert.rejects(main([...operation, "--accept-model-removals", "--releases", f.releases, "--selector", f.selector]), /cannot combine/);
	}
	assertPreserved(f);
	assert.equal(existsSync(f.releases), false);
});

test("rejects a CI archive for another commit before building or changing the selector", async (t) => {
	const f = fixture(t);
	const archive = join(f.root, "source.tar.gz");
	writeFileSync(archive, "must not be extracted");
	writeFileSync(join(f.root, "source.commit"), `${"0".repeat(40)}\n`);
	await assert.rejects(main(["--ref", "HEAD", "--source-archive", archive,
		"--releases", f.releases, "--selector", f.selector]), /Source archive commit .* does not match selected commit/);
	assertPreserved(f);
	assert.equal(existsSync(f.releases), false);
});

// #285: choosing a cache location must not change the permissions of an existing directory.
test("keeps an existing cache parent unchanged while protecting npm state", async (t) => {
	const f = fixture(t);
	const cache = join(f.root, "shared");
	mkdirSync(cache);
	chmodSync(cache, 0o755);
	const archive = join(f.root, "source.tar.gz");
	writeFileSync(archive, "must not be extracted");
	writeFileSync(join(f.root, "source.commit"), `${"0".repeat(40)}\n`);
	await assert.rejects(main(["--ref", "HEAD", "--source-archive", archive, "--cache-dir", cache,
		"--releases", f.releases, "--selector", f.selector]), /Source archive commit .* does not match selected commit/);
	assert.equal(statSync(cache).mode & 0o777, 0o755);
	assert.equal(statSync(join(cache, "npm-cache")).mode & 0o777, 0o700);
	assert.equal(statSync(join(cache, "npm-logs")).mode & 0o777, 0o700);
	assertPreserved(f);
});

// #285: an existing shared npm directory must not expose the persisted cache.
test("refuses a nonprivate existing npm cache without changing its permissions", async (t) => {
	const f = fixture(t);
	const cache = join(f.root, "shared");
	const npmCache = join(cache, "npm-cache");
	mkdirSync(npmCache, { recursive: true });
	chmodSync(npmCache, 0o755);
	writeFileSync(join(f.root, "source.commit"), `${"0".repeat(40)}\n`);
	await assert.rejects(main(["--cache-dir", cache, "--source-archive", join(f.root, "source.tar.gz"),
		"--releases", f.releases, "--selector", f.selector]), /private.*npm-cache/);
	assert.equal(statSync(npmCache).mode & 0o777, 0o755);
	assertPreserved(f);
	assert.equal(existsSync(f.releases), false);
});

// #285: an npm log cleanup error must not turn a successful installation into a reported failure.
test("warns without failing when successful npm logs cannot be removed", {
	skip: process.getuid?.() === 0,
}, (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-fork-npm-cleanup-test-"));
	const logs = join(root, "logs");
	mkdirSync(logs);
	writeFileSync(join(logs, "npm-debug.log"), "npm log");
	chmodSync(logs, 0o500);
	t.after(() => {
		chmodSync(logs, 0o700);
		rmSync(root, { recursive: true, force: true });
	});
	const warn = t.mock.method(console, "warn", () => {});
	assert.doesNotThrow(() => removeForkNpmLogs(logs));
	assert.match(String(warn.mock.calls[0]?.arguments[0]), /Could not remove npm logs/);
	assert.ok(existsSync(join(logs, "npm-debug.log")));
});

test("rejects changed or extra archive source despite a matching companion commit", async (t) => {
	const f = fixture(t);
	const repo = join(f.root, "repo");
	const version = "1.0.0";
	mkdirSync(join(repo, "packages/coding-agent"), { recursive: true });
	writeFileSync(join(repo, "packages/coding-agent/package.json"), JSON.stringify({ version }));
	writeFileSync(join(repo, "package.json"), "{}");
	const git = (args) => execFileSync("git", args, { cwd: repo, env: f.env, encoding: "utf8" }).trim();
	git(["init", "-q"]);
	git(["add", "package.json", "packages/coding-agent/package.json"]);
	git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "source"]);
	const commit = git(["rev-parse", "HEAD"]);
	const archive = join(f.root, "source.tar.gz");
	git(["archive", "--format=tar.gz", `--prefix=pi-${version}/`, "--output", archive, commit]);
	execFileSync("tar", ["-xzf", archive, "-C", f.root]);
	writeFileSync(join(f.root, "source.commit"), `${commit}\n`);
	const source = join(f.root, `pi-${version}`);
	const file = join(source, "package.json");
	const original = readFileSync(file);
	const inputs = ["--ref", commit, "--source-archive", archive, "--releases", f.releases, "--selector", f.selector];
	for (const change of ["tracked", "extra"]) {
		if (change === "tracked") writeFileSync(file, `${original}\n`);
		else {
			writeFileSync(file, original);
			writeFileSync(join(source, "extra-source.mjs"), "export const unexpected = true;\n");
		}
		execFileSync("tar", ["-czf", archive, "-C", f.root, `pi-${version}`]);
		await assert.rejects(main(inputs, repo), /Source archive differs from selected commit/);
		assertPreserved(f);
		assert.equal(existsSync(f.releases), false);
	}
});

test("a real child build failure cannot select or leave a reusable success receipt", async (t) => {
	const f = fixture(t);
	await assert.rejects(installRelease({ ...f, receipt: receipt() }, (directory) => {
		execFileSync(tools.node, ["-e", "process.exit(23)"], { cwd: directory, env: f.env });
	}), /Command failed/);
	assertPreserved(f);
	assert.deepEqual(readdirSync(f.releases), [".owner-selector"]);
});

test("a real npm install failure leaves the selector unchanged and keeps npm's private debug log", async (t) => {
	const f = fixture(t);
	await assert.rejects(installRelease({ ...f, receipt: receipt() }, installFixture(f, { brokenTarball: true })), /Command failed/);
	assertPreserved(f);
	assert.deepEqual(readdirSync(f.releases), [".owner-selector"]);
	// #285: the installer deletes its isolated home, so npm's failure log must live in a private attempt directory.
	rmSync(f.env.HOME, { recursive: true, force: true });
	const cache = join(f.root, "cache");
	const logs = existsSync(join(cache, "npm-logs")) ? readdirSync(join(cache, "npm-logs")).map((attempt) => join(cache, "npm-logs", attempt)) : [];
	assert.deepEqual([cache, ...logs].map((path) => existsSync(path) && statSync(path).mode & 0o777), [0o700, 0o700]);
	const contents = readdirSync(logs[0]).map((file) => readFileSync(join(logs[0], file), "utf8"));
	assert.ok(contents.some((log) => log.includes("verbose title npm ci") && /^\d+ error /m.test(log)), "failed npm ci log is retained");
});

test("parallel fork smoke checks drain other children before deleting a failed candidate", {
	skip: process.platform === "android",
}, async (t) => {
	const f = fixture(t);
	const source = join(f.root, "source");
	const candidate = join(f.releases, releaseIdentity(receipt()));
	const marker = join(f.root, "finished");
	await assert.rejects(installRelease({ ...f, receipt: receipt() }, async (directory) => {
		for (const pkg of packages(f)) {
			const installed = join(directory, "node_modules", pkg.name);
			mkdirSync(dirname(installed), { recursive: true });
			symlinkSync(pkg.directory, installed);
		}
		mkdirSync(join(source, "scripts"));
		writeFileSync(join(source, "scripts/smoke-test-background-command-bundle.mjs"), "process.exit(23);");
		mkdirSync(join(source, "node_modules/vitest"), { recursive: true });
		writeFileSync(join(source, "node_modules/vitest/vitest.mjs"), `
import { existsSync, writeFileSync } from "node:fs";
setTimeout(() => {
	if (existsSync(process.env.PI_TEST_CLI)) writeFileSync(${JSON.stringify(marker)}, "finished");
}, 250);
`);
		await smokeTestFork(directory, source, tools, f.env);
	}), /Command failed \(23\)/);
	assert.equal(readFileSync(marker, "utf8"), "finished");
	assert.equal(existsSync(candidate), false);
	assertPreserved(f);
});

test("an installed CLI smoke failure leaves selector/config/journals intact", async (t) => {
	const f = fixture(t);
	await assert.rejects(installRelease({ ...f, receipt: receipt() }, installFixture(f, { brokenCli: true })), /Command failed/);
	assertPreserved(f);
	assert.deepEqual(readdirSync(f.releases), [".owner-selector"]);
});

test("never reuses or rebuilds a killed installation's candidate, or overwrites an unrelated selector file", async (t) => {
	const f = fixture(t);
	const complete = join(f.root, "complete-package");
	writePackageFixture(complete);
	// Kill a real installation during validation, after its package files are complete.
	const killed = spawnSync(tools.node, ["--input-type=module", "-e", `
import { cpSync } from "node:fs";
import { installRelease } from ${JSON.stringify(new URL("./install-fork.mjs", import.meta.url).href)};
await installRelease(${JSON.stringify({ releases: f.releases, selector: f.selector, receipt: receipt() })}, (directory) => {
	cpSync(${JSON.stringify(complete)}, directory, { recursive: true });
	process.kill(process.pid, "SIGKILL");
});
`], { env: f.env, encoding: "utf8" });
	assert.equal(killed.signal, "SIGKILL", killed.stderr);
	const candidate = join(f.releases, releaseIdentity(receipt()));
	assert.equal(existsSync(join(candidate, "fork-release.json")), false);
	const contents = readdirSync(candidate, { recursive: true }).sort();
	// Locks are never stolen; remove the killed installer's lock as the recovery docs describe.
	rmSync(`${f.selector}.lock`, { recursive: true, force: true });
	await assert.rejects(installRelease({ ...f, receipt: receipt() }, () => assert.fail("must not rebuild in place")), /ENOENT/);
	assert.deepEqual(readdirSync(candidate, { recursive: true }).sort(), contents);
	assertPreserved(f);
	const valid = await installRelease({ ...f, receipt: receipt("d"), stage: true }, installFixture(f));
	const realSelector = join(f.root, "real-package");
	mkdirSync(realSelector);
	writeFileSync(join(realSelector, "keep"), "keep");
	await assert.rejects(activateRelease(f.releases, basename(valid.directory), realSelector), /non-symlink/);
	assert.equal(readFileSync(join(realSelector, "keep"), "utf8"), "keep");
	await assert.rejects(activateRelease(f.releases, "../outside", f.selector), /identity/);
});

test("native selection replaces the link inode and leaves no temporary selectors", async (t) => {
	const f = fixture(t);
	const a = await installRelease({ ...f, receipt: receipt(), stage: true }, installFixture(f));
	const b = await installRelease({ ...f, receipt: receipt("d"), stage: true }, installFixture(f));
	await activateRelease(f.releases, releaseIdentity(receipt()), f.selector);
	for (const candidate of [b, a, b, a]) {
		const previous = readlinkSync(f.selector);
		const previousInode = lstatSync(f.selector).ino;
		await activateRelease(f.releases, releaseIdentity(candidate.receipt), f.selector);
		assert.notEqual(lstatSync(f.selector).ino, previousInode);
		assert.equal(readlinkSync(f.selector), candidate.packageDir);
		assert.equal(readlinkSync(`${f.selector}.previous`), previous);
		assert.equal(JSON.parse(readFileSync(join(f.selector, "package.json"), "utf8")).name, name);
	}
	assert.deepEqual(readdirSync(dirname(f.selector)).sort(), ["pi-coding-agent", "pi-coding-agent.previous"]);
});

function writePackageFixture(directory, catalog = defaultCatalog) {
	const pkg = join(directory, "node_modules", name);
	mkdirSync(join(pkg, "dist/bundle"), { recursive: true });
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name }));
	writeFileSync(join(pkg, "dist/bundle/cli-worker.js"), "");
	writeCatalogFixture(join(directory, "node_modules", aiName), catalog);
}

function validatedRelease(f, commit, validatedAt) {
	const directory = join(f.releases, releaseIdentity(receipt(commit)));
	writePackageFixture(directory);
	writeFileSync(join(directory, "fork-release.json"), JSON.stringify({ ...receipt(commit), validated: true }));
	utimesSync(join(directory, "fork-release.json"), validatedAt, validatedAt);
	return { identity: basename(directory), directory };
}

async function stagedRelease(f, commit, validatedAt) {
	const release = await installRelease({ ...f, receipt: receipt(commit), stage: true }, writePackageFixture);
	utimesSync(join(release.directory, "fork-release.json"), validatedAt, validatedAt);
	return { identity: basename(release.directory), directory: release.directory };
}

test("adopting a legacy two-selector store never prunes another selector's release", async (t) => {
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

test("a nonexistent selector adopting a nonempty store prunes nothing pre-existing", async (t) => {
	const f = fixture(t);
	const legacy = validatedRelease(f, "1", 1_000);
	const liveSelector = join(f.root, "live-selector");
	symlinkSync(join(legacy.directory, "node_modules", name), liveSelector);
	const typo = join(f.root, "nonexistent-selector");
	assert.equal(existsSync(typo), false);
	assert.equal(existsSync(join(f.releases, ".owner-selector")), false);
	assert.deepEqual(await pruneReleases({ ...f, selector: typo, keep: 0 }, () => ""), { kept: 1, removed: [] });
	assert.ok(existsSync(liveSelector));
	assert.ok(existsSync(legacy.directory));
	assert.equal(existsSync(typo), false);
});

test("a release store adopts one canonical selector and refuses another without deleting anything", async (t) => {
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
	await assert.rejects(pruneReleases({ ...f, selector: secondSelector, keep: 0 }, () => ""), refused);
	for (const stage of [false, true]) {
		await assert.rejects(installRelease({ ...f, selector: secondSelector, receipt: receipt("3"), stage },
			() => assert.fail("must not build")), refused);
	}
	for (const operation of ["--activate", "--rollback"]) {
		await assert.rejects(main([operation, a.identity, "--releases", f.releases, "--selector", secondSelector]), refused);
	}
	assert.deepEqual(readdirSync(f.releases).sort(), before);
	assert.equal(readFileSync(join(f.releases, ".owner-selector"), "utf8"),
		`${join(realpathSync(dirname(f.selector)), basename(f.selector))}\n`);
	assert.equal(readlinkSync(secondSelector), join(a.directory, "node_modules", name));
	assert.equal(readlinkSync(f.selector), join(b.directory, "node_modules", name));
	assert.ok(existsSync(a.directory));
	assert.ok(existsSync(b.directory));
});

test("an incomplete first claim refuses every mutation without repairing ownership", async (t) => {
	const f = fixture(t);
	const candidate = validatedRelease(f, "1", 1_000);
	const ownerFile = join(f.releases, ".owner-selector");
	const before = readdirSync(f.releases).sort();
	for (const contents of ["", f.selector.slice(0, -1)]) {
		writeFileSync(ownerFile, contents);
		await assert.rejects(installRelease({ ...f, receipt: receipt("2"), stage: true },
			() => assert.fail("must not build")), /owned by selector/);
		for (const args of [
			["--activate", candidate.identity], ["--rollback", candidate.identity], ["--prune", "--keep", "0"],
		]) {
			await assert.rejects(main([...args, "--selector", f.selector, "--releases", f.releases]), /owned by selector/);
		}
		assert.equal(readFileSync(ownerFile, "utf8"), contents);
		assert.deepEqual(readdirSync(f.releases).sort(), [...before, ".owner-selector"].sort());
		assertPreserved(f);
		assert.equal(existsSync(`${f.selector}.lock`), false);
	}
});

test("simultaneous first adopters with different selector locks cannot share a release store", async (t) => {
	const f = fixture(t);
	const candidate = validatedRelease(f, "1", 1_000);
	const secondSelector = join(f.root, "second-selector");
	symlinkSync(f.oldPackage, secondSelector);
	const results = await Promise.all([f.selector, secondSelector].map((selector) => new Promise((resolve, reject) => {
		const child = spawn(tools.node, [fileURLToPath(new URL("./install-fork.mjs", import.meta.url)),
			"--activate", candidate.identity, "--releases", f.releases, "--selector", selector], { env: f.env });
		let stderr = "";
		child.stdout.resume();
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stderr }));
	})));
	assert.deepEqual(results.map((result) => result.status).sort(), [0, 1]);
	assert.match(results.find((result) => result.status === 1).stderr, /owned by selector .*Use a separate release store/);
	assert.ok(existsSync(candidate.directory));
});

test("prunes old validated releases except selected, previous and visibly running ones", async (t) => {
	const f = fixture(t);
	const releases = [];
	for (const [index, commit] of ["1", "2", "3", "4", "5", "6"].entries()) {
		releases.push(await stagedRelease(f, commit, 1_000 + index));
	}
	const [previous, selected, running, old, newer, newest] = releases;
	await activateRelease(f.releases, previous.identity, f.selector);
	await activateRelease(f.releases, selected.identity, f.selector);
	const legacy = join(f.releases, "legacy-release");
	const installing = join(f.releases, releaseIdentity(receipt("7")));
	for (const directory of [legacy, installing]) mkdirSync(directory, { recursive: true });

	const result = await pruneReleases({ releases: f.releases, selector: f.selector, keep: 2 },
		() => `p1\nn${running.directory}/node_modules/native.node\n`);

	assert.deepEqual(result, { kept: 5, removed: [old.identity] });
	assert.equal(existsSync(old.directory), false);
	for (const directory of [previous, selected, running, newer, newest].map((release) => release.directory).concat(legacy, installing)) {
		assert.ok(existsSync(directory), directory);
	}
	assert.equal(readlinkSync(f.selector), join(selected.directory, "node_modules", name));
});

test("prune is a separate operation and requires an explicit keep count", async (t) => {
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

test("a competing activation rechecks its candidate after prune releases the lock", async (t) => {
	const f = fixture(t);
	const a = await stagedRelease(f, "1", 1_000);
	const b = await stagedRelease(f, "2", 1_001);
	await activateRelease(f.releases, a.identity, f.selector);
	let activation;
	await pruneReleases({ releases: f.releases, selector: f.selector, keep: 0 }, () => {
		// Try to select B after prune has read its protected links.
		activation = assert.rejects(activateRelease(f.releases, b.identity, f.selector), { code: "ENOENT" });
		return "";
	});
	await activation;
	assert.ok(existsSync(f.selector), "Pruning must never leave the selected runtime dangling");
	assert.equal(readlinkSync(f.selector), join(a.directory, "node_modules", name));
	assert.equal(existsSync(b.directory), false);
	assert.equal(existsSync(`${f.selector}.lock`), false);
});

test("installation, activation, rollback and pruning honor the updater's selector lock", async (t) => {
	const f = fixture(t);
	const candidate = validatedRelease(f, "1", 1_000);
	// Exercise retry exhaustion against a real held lock without waiting through five full backoffs.
	const acquire = lockfile.lock;
	t.mock.method(lockfile, "lock", (file, options) => acquire(file, {
		...options, retries: { ...options.retries, minTimeout: 1, maxTimeout: 1 },
	}));
	const release = await lockForkSelector(f.selector);
	try {
		await assert.rejects(installRelease({ ...f, receipt: receipt() }, () => assert.fail("must not build")), { code: "ELOCKED" });
		for (const args of [
			["--activate", candidate.identity], ["--rollback", candidate.identity], ["--prune", "--keep", "0"],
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
	rmSync(`${f.selector}.lock`, { recursive: true });
});

test("isolates ambient Pi/npm config and resolves native Node/npm before HOME changes", (t) => {
	const f = fixture(t);
	assert.equal(f.env.PI_CACHE_RETENTION, undefined);
	assert.equal(f.env.PI_RESTART_SOCKET, undefined);
	assert.equal(f.env.NODE_OPTIONS, undefined);
	assert.equal(f.env.NPM_CONFIG_USERCONFIG, undefined);
	assert.equal(f.env.TMPDIR, join(f.env.HOME, "tmp"));
	assert.ok(existsSync(f.env.TMPDIR));
	if (process.platform !== "android") {
		assert.equal(f.env.LD_PRELOAD, undefined);
		assert.equal(f.env.PREFIX, undefined);
		assert.equal(f.env.npm_config_script_shell, undefined);
	}
	assert.equal(execFileSync(tools.node, [tools.npm, "--version"], { env: f.env, encoding: "utf8" }).trim(), tools.npmVersion);
	assert.equal(execFileSync("node", ["-p", "process.execPath"], { env: f.env, encoding: "utf8" }).trim(), tools.node);
	assert.notEqual(releaseIdentity(receipt()), releaseIdentity(receipt("a", [["fixture-provider", "different-model", "chat", "fixture-api"]])));
});

test("isolated npm cannot read registry credentials or settings from the native prefix", (t) => {
	const f = fixture(t);
	const prefix = join(f.root, "native-prefix");
	mkdirSync(join(prefix, "etc"), { recursive: true });
	writeFileSync(join(prefix, "etc/npmrc"), "registry=https://credential-fixture.invalid/\n//credential-fixture.invalid/:_authToken=synthetic-secret\n");
	const inherited = { ...f.env, npm_config_prefix: prefix };
	const registry = () => execFileSync(tools.node, [tools.npm, "config", "get", "registry"], {
		cwd: f.root, env: inherited, encoding: "utf8",
	}).trim();
	assert.equal(readFileSync(f.env.npm_config_globalconfig, "utf8"), "");
	assert.equal(f.env.NPM_CONFIG_GLOBALCONFIG, undefined);
	assert.equal(registry(), "https://registry.npmjs.org/");
	// Confirm that this fixture actually reaches prefix/etc/npmrc without isolation.
	delete inherited.npm_config_globalconfig;
	assert.equal(registry(), "https://credential-fixture.invalid/");
});

// #284: mise's Node/npm prefix need not contain Termux's native Bash.
test("isolated Termux npm scripts use PREFIX Bash independently of Node", (t) => {
	const f = fixture(t);
	const platform = process.platform;
	const inherited = { PREFIX: process.env.PREFIX, LD_PRELOAD: process.env.LD_PRELOAD };
	try {
		const prefix = join(f.root, "termux prefix");
		mkdirSync(join(prefix, "bin"), { recursive: true });
		const bash = join(prefix, "bin/bash");
		symlinkSync(execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).trim(), bash);
		process.env.PREFIX = prefix;
		Object.defineProperty(process, "platform", { value: "android", configurable: true });
		const env = isolatedEnvironment(f.env.HOME, tools, join(f.root, "cache"));
		assert.equal(env.PREFIX, prefix);
		assert.equal(env.LD_PRELOAD, inherited.LD_PRELOAD);
		assert.equal(env.npm_config_script_shell, bash);
		assert.equal(env.PI_RESTART_SOCKET, undefined);
		assert.equal(env.NODE_OPTIONS, undefined);
		assert.equal(env.ANTHROPIC_API_KEY, undefined);
		const bin = join(f.root, "node_modules/.bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "fixture-executable"), '#!/usr/bin/env node\nconsole.log("package executable");\n', { mode: 0o755 });
		writeFileSync(join(f.root, "package.json"), JSON.stringify({
			private: true,
			scripts: { probe: "npm --version && fixture-executable" },
		}));
		const output = execFileSync(tools.node, [tools.npm, "run", "--silent", "probe"], {
			cwd: f.root, env, encoding: "utf8",
		});
		assert.deepEqual(output.trim().split(/\r?\n/), [tools.npmVersion, "package executable"]);
	} finally {
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
		for (const [name, value] of Object.entries(inherited)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("Termux isolation rejects missing PREFIX or Bash before running npm", (t) => {
	const f = fixture(t);
	const platform = process.platform;
	const prefix = process.env.PREFIX;
	try {
		Object.defineProperty(process, "platform", { value: "android", configurable: true });
		const cache = join(f.root, "cache");
		delete process.env.PREFIX;
		assert.throws(() => isolatedEnvironment(f.env.HOME, tools, cache), /Termux requires an absolute PREFIX/);
		process.env.PREFIX = join(f.root, "missing-prefix");
		assert.throws(() => isolatedEnvironment(f.env.HOME, tools, cache), /Termux requires executable Bash at .*pkg install bash/);
	} finally {
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
		if (prefix === undefined) delete process.env.PREFIX;
		else process.env.PREFIX = prefix;
	}
});

function makeTermuxCompilerLock(f, { id, version, gitHead, blocked, os = "linux", arch = process.arch }) {
	const name = `@typescript/typescript-${os}-${arch}`;
	const sourceRoot = join(f.root, `compiler-pkg-${id}`);
	const directory = join(sourceRoot, "packages/compiler");
	mkdirSync(join(directory, "lib"), { recursive: true });
	writeFileSync(join(directory, "package.json"), JSON.stringify({
		name, version, gitHead, os: [os], cpu: [arch],
		scripts: { postinstall: "node -e 'process.exit(27)'" },
	}));
	writeFileSync(join(directory, "lib/tsc"), blocked
		? '#!/usr/bin/env node\nconsole.error("SIGSYS: bad system call\\ninternal/fswatch.fanotifyAvailable()"); process.exit(2);\n'
		: `#!/usr/bin/env node\nconsole.log(${JSON.stringify(`Version ${version}`)});\n`, { mode: 0o755 });
	const artifactSet = produceArtifactSet({
		repoRoot: sourceRoot, outDir: join(f.root, `compiler-artifacts-${id}`), build: false, source: null,
		npmOptions: { node: tools.node, npm: tools.npm, env: f.env },
	});
	const tarball = artifactSet.getPackage(name).tarballPath;
	return JSON.stringify({
		lockfileVersion: 3,
		packages: {
			[`node_modules/${name}`]: {
				version, resolved: `file:${tarball}`, optional: true, os: [os], cpu: [arch],
				integrity: `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`,
			},
		},
	});
}

test("Termux arm64 installs the locked Android compiler without the Linux workaround", (t) => {
	const f = fixture(t);
	const source = join(f.root, "source");
	mkdirSync(source);
	const lock = JSON.parse(makeTermuxCompilerLock(f, { id: "android", version: "1.2.3", os: "android", arch: "arm64" }));
	const name = "@typescript/typescript-android-arm64";
	const manifest = { private: true, optionalDependencies: { [name]: "1.2.3" } };
	lock.packages[""] = manifest;
	writeFileSync(join(source, "package.json"), JSON.stringify(manifest));
	writeFileSync(join(source, "package-lock.json"), JSON.stringify(lock));
	for (const [property, value] of Object.entries({ platform: "android", arch: "arm64" })) {
		const original = Object.getOwnPropertyDescriptor(process, property);
		t.after(() => Object.defineProperty(process, property, original));
		Object.defineProperty(process, property, { value, configurable: true });
	}
	const env = { ...f.env, npm_config_offline: "true", npm_config_os: "android", npm_config_cpu: "arm64", npm_config_omit: "optional" };
	installBuildDependencies(source, tools, env, f.cache);
	const binary = join(source, "node_modules", name, "lib/tsc");
	assert.equal(execFileSync(binary, ["--version"], { env, encoding: "utf8" }).trim(), "Version 1.2.3");
	assert.equal(existsSync(join(source, "node_modules/.termux-compiler")), false);
	assert.equal(existsSync(join(f.cache, "termux-compiler")), false);
});

function prepareTermuxWorkdir(workdir, lock) {
	mkdirSync(join(workdir, "node_modules/.bin"), { recursive: true });
	writeFileSync(join(workdir, "package-lock.json"), lock);
	symlinkSync(join(workdir, "unusable-android-wrapper"), join(workdir, "node_modules/.bin/tsc"));
}

test("Termux compiler refuses a nonprivate cache directory without changing its permissions", (t) => {
	const f = fixture(t);
	const compilerCache = join(f.cache, "termux-compiler");
	mkdirSync(compilerCache, { recursive: true });
	chmodSync(compilerCache, 0o755);
	const lock = makeTermuxCompilerLock(f, { id: "nonprivate", version: "1.2.3", gitHead: "a".repeat(40), blocked: true });
	const workdir = join(f.root, "workdir");
	prepareTermuxWorkdir(workdir, lock);
	assert.throws(
		() => prepareTermuxCompiler(workdir, tools, { ...f.env, npm_config_offline: "true", GOPROXY: "off", GOSUMDB: "off" }, f.cache),
		/private.*termux-compiler/,
	);
	assert.equal(statSync(compilerCache).mode & 0o777, 0o755);
});

for (const blocked of [false, true]) {
	test(`Termux compiler preserves frozen inputs without scripts, caches rebuilds and allows cleanup (${blocked ? "fanotify rebuild" : "published artifact"})`, {
		skip: blocked && process.platform === "darwin" && spawnSync("go", ["version"]).status !== 0,
	}, (t) => {
		const f = fixture(t);
		let gitHead = "a".repeat(40);
		let secondGitHead;
		if (blocked) {
			const module = join(f.root, "go-source");
			const modulePath = "github.com/microsoft/TypeScript/tsc";
			mkdirSync(join(module, "cmd/tsc"), { recursive: true });
			writeFileSync(join(module, "go.mod"), `module ${modulePath}\n\ngo 1.21\n`);
			const mainGo = join(module, "cmd/tsc/main.go");
			const writeMain = (version) => writeFileSync(mainGo, `package main
import "fmt"
func main() { fmt.Println(${JSON.stringify(`Version ${version}`)}) }
`);
			const git = (args) => execFileSync("git", args, { cwd: module, env: f.env, encoding: "utf8" }).trim();
			git(["init", "--quiet"]);
			// A file proxy lets real Go own cache permissions and checksum verification offline.
			const proxy = join(f.root, "proxy");
			const versions = join(proxy, "github.com/microsoft/!type!script/tsc/@v");
			mkdirSync(versions, { recursive: true });
			const publishCommit = (version, timestamp) => {
				writeMain(version);
				git(["add", "go.mod", "cmd"]);
				git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", `compiler fixture ${version}`]);
				const head = git(["rev-parse", "HEAD"]);
				const pseudo = `v0.0.0-${timestamp}-${head.slice(0, 12)}`;
				const info = JSON.stringify({ Version: pseudo, Time: "2026-01-01T00:00:00Z", Origin: { Hash: head } });
				for (const query of [head, pseudo]) writeFileSync(join(versions, `${query}.info`), info);
				writeFileSync(join(versions, `${pseudo}.mod`), readFileSync(join(module, "go.mod")));
				git(["archive", "--format=zip", `--prefix=${modulePath}@${pseudo}/`, "--output", join(versions, `${pseudo}.zip`), "HEAD"]);
				return head;
			};
			gitHead = publishCommit("1.2.3", "20260101000000");
			secondGitHead = publishCommit("1.2.4", "20260101000001");
			f.env.GOPROXY = pathToFileURL(proxy).href;
			f.env.GOSUMDB = "off";
		}
		const lock = makeTermuxCompilerLock(f, { id: "1", version: "1.2.3", gitHead, blocked });
		const firstWorkdir = join(f.root, "first-workdir");
		prepareTermuxWorkdir(firstWorkdir, lock);
		const compilerCache = join(f.cache, "termux-compiler");
		if (blocked) {
			const stale = join(compilerCache, "stale-previous-key");
			mkdirSync(compilerCache, { recursive: true, mode: 0o700 });
			mkdirSync(stale, { mode: 0o700 });
			writeFileSync(join(stale, "tsc"), "stale compiler");
		}
		prepareTermuxCompiler(firstWorkdir, tools, { ...f.env, npm_config_offline: "true" }, f.cache);
		assert.equal(readFileSync(join(firstWorkdir, "package-lock.json"), "utf8"), lock);
		assert.equal(execFileSync(join(firstWorkdir, "node_modules/.bin/tsc"), ["--version"], { env: f.env, encoding: "utf8" }).trim(), "Version 1.2.3");
		if (!blocked) {
			assert.equal(existsSync(compilerCache), false);
		} else {
			assert.equal(statSync(compilerCache).mode & 0o777, 0o700);
			const cachedEntries = readdirSync(compilerCache);
			assert.equal(cachedEntries.length, 1);
			assert.notEqual(cachedEntries[0], "stale-previous-key");
			assert.equal(lstatSync(join(compilerCache, cachedEntries[0], "tsc")).isFile(), true);

			// Second run in a fresh workdir with Go unavailable must reuse the cached compiler.
			const noGoBin = join(f.root, "no-go-bin");
			mkdirSync(noGoBin);
			symlinkSync(tools.node, join(noGoBin, "node"));
			const noGoEnv = { ...f.env, PATH: noGoBin, npm_config_offline: "true" };
			delete noGoEnv.GOPROXY;
			delete noGoEnv.GOSUMDB;
			assert.equal(spawnSync("go", ["version"], { env: noGoEnv }).error?.code, "ENOENT");
			const secondWorkdir = join(f.root, "second-workdir");
			prepareTermuxWorkdir(secondWorkdir, lock);
			prepareTermuxCompiler(secondWorkdir, tools, noGoEnv, f.cache);
			assert.equal(execFileSync(join(secondWorkdir, "node_modules/.bin/tsc"), ["--version"], { env: noGoEnv, encoding: "utf8" }).trim(), "Version 1.2.3");
			assert.deepEqual(readdirSync(compilerCache), cachedEntries);

			// A different pinned commit must miss the cache when Go is unavailable, then rebuild and evict the old key.
			const secondLock = makeTermuxCompilerLock(f, { id: "2", version: "1.2.4", gitHead: secondGitHead, blocked: true });
			const thirdWorkdir = join(f.root, "third-workdir");
			prepareTermuxWorkdir(thirdWorkdir, secondLock);
			assert.throws(() => prepareTermuxCompiler(thirdWorkdir, tools, noGoEnv, f.cache), /Command failed: go /);
			prepareTermuxCompiler(thirdWorkdir, tools, { ...f.env, npm_config_offline: "true" }, f.cache);
			assert.equal(execFileSync(join(thirdWorkdir, "node_modules/.bin/tsc"), ["--version"], { env: f.env, encoding: "utf8" }).trim(), "Version 1.2.4");
			const updatedEntries = readdirSync(compilerCache);
			assert.equal(updatedEntries.length, 1);
			assert.notEqual(updatedEntries[0], cachedEntries[0]);

			// A different Go version must invalidate the cache key rather than reusing the old binary.
			const otherGoBin = join(f.root, "other-go-bin");
			mkdirSync(otherGoBin);
			symlinkSync(tools.node, join(otherGoBin, "node"));
			writeFileSync(join(otherGoBin, "go"), '#!/usr/bin/env node\nif (process.argv[2] === "env" && process.argv[3] === "GOVERSION") { console.log("go1.99.0"); process.exit(0); }\nconsole.error("simulated go rebuild miss"); process.exit(42);\n', { mode: 0o755 });
			const fourthWorkdir = join(f.root, "fourth-workdir");
			prepareTermuxWorkdir(fourthWorkdir, secondLock);
			assert.throws(
				() => prepareTermuxCompiler(fourthWorkdir, tools, { ...f.env, PATH: otherGoBin, npm_config_offline: "true" }, f.cache),
				/Command failed: go mod download/,
			);

			// An unwritable private cache root must warn without failing a verified rebuild.
			if (process.getuid?.() !== 0) {
				const readOnlyCache = join(f.root, "readonly-cache");
				const readOnlyCompilerCache = join(readOnlyCache, "termux-compiler");
				mkdirSync(readOnlyCompilerCache, { recursive: true, mode: 0o700 });
				chmodSync(readOnlyCompilerCache, 0o500);
				const warn = t.mock.method(console, "warn", () => {});
				try {
					const fifthWorkdir = join(f.root, "fifth-workdir");
					prepareTermuxWorkdir(fifthWorkdir, secondLock);
					prepareTermuxCompiler(fifthWorkdir, tools, { ...f.env, npm_config_offline: "true" }, readOnlyCache);
					assert.equal(execFileSync(join(fifthWorkdir, "node_modules/.bin/tsc"), ["--version"], { env: f.env, encoding: "utf8" }).trim(), "Version 1.2.4");
					assert.match(String(warn.mock.calls[0]?.arguments[0]), /Could not save cached Termux compiler/);
				} finally {
					warn.mock.restore();
					chmodSync(readOnlyCompilerCache, 0o700);
				}
			}
		}
		const compiler = join(firstWorkdir, "node_modules/.termux-compiler");
		rmSync(compiler, { recursive: true, force: true });
		assert.equal(existsSync(compiler), false);
	});
}
