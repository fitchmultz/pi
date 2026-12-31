import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { removeForkNpmLogs } from "../packages/coding-agent/src/utils/fork-npm-cache.ts";
import { isRecord, readJson } from "./install-fork-build.mjs";
import { activateRelease, installRelease, isolatedEnvironment, main, releaseIdentity } from "./install-fork.mjs";
import { smokeTestFork } from "./install-fork-smoke.mjs";
import {
	assertPreserved,
	fixture,
	installFixture,
	installer,
	installerWorkspace,
	name,
	packages,
	receipt,
	tools,
	writePackageFixture,
} from "./install-fork-shared.test-fixtures.mjs";

await test("runs the installer CLI through a symlinked path", (t) => {
	const f = installerWorkspace(t);
	const entry = join(f.root, "install-fork.mjs");
	symlinkSync(installer, entry);
	const output = execFileSync(tools.node, [entry, "--help"], { env: f.env, encoding: "utf8" });
	assert.match(output, /Usage: node scripts\/install-fork\.mjs/);
});

await test("importing the installer from stdin does not run the CLI", () => {
	const entry = new URL("./install-fork.mjs", import.meta.url).href;
	const output = execFileSync(tools.node, ["--input-type=module", "-"], {
		input: `import ${JSON.stringify(entry)};`,
		encoding: "utf8",
	});
	assert.equal(output, "");
});

await test("stages real npm artifacts, selects atomically, reuses without rebuilding, and rolls back", async (t) => {
	const f = fixture(t);
	const frozenLock = join(f.root, "frozen-lock.json");
	const npm = join(f.root, "npm-ci-observer.cjs");
	writeFileSync(
		npm,
		`require("node:fs").copyFileSync("package-lock.json", ${JSON.stringify(frozenLock)});
require(${JSON.stringify(tools.npm)});
`,
	);
	const first = await installRelease({ ...f, receipt: receipt(), stage: true }, installFixture(f, { npm }));
	assert.deepEqual(readFileSync(join(first.directory, "package-lock.json")), readFileSync(frozenLock));
	assertPreserved(f);
	assert.equal(first.changed, false);
	assert.equal(first.reused, false);
	assert.equal(lstatSync(first.packageDir).isSymbolicLink(), false);
	const before = readFileSync(join(first.directory, "fork-release.json"));
	const inode = lstatSync(first.packageDir).ino;
	const active = await installRelease({ ...f, receipt: receipt() }, () =>
		assert.fail("A verified release must not be rebuilt"),
	);
	assert.equal(active.reused, true);
	assert.equal(readlinkSync(f.selector), first.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), f.oldPackage);
	assert.deepEqual(readFileSync(join(first.directory, "fork-release.json")), before);
	assert.equal(lstatSync(first.packageDir).ino, inode);
	const selectorInode = lstatSync(f.selector).ino;
	const repeated = await activateRelease(f.releases, releaseIdentity(receipt()), f.selector);
	assert.equal(repeated.changed, false);
	assert.equal(lstatSync(f.selector).ino, selectorInode);

	const second = await installRelease({ ...f, receipt: receipt("d") }, writePackageFixture);
	assert.equal(readlinkSync(f.selector), second.packageDir);
	assert.equal(readlinkSync(`${f.selector}.previous`), first.packageDir);
	await main(["--rollback", releaseIdentity(receipt()), "--releases", f.releases, "--selector", f.selector]);
	assert.equal(readlinkSync(f.selector), first.packageDir);
	assert.deepEqual(readFileSync(join(first.directory, "fork-release.json")), before);
	assert.ok(existsSync(second.packageDir));
});

await test("rejects a CI archive for another commit before building or changing the selector", async (t) => {
	const f = fixture(t);
	const archive = join(f.root, "source.tar.gz");
	writeFileSync(archive, "must not be extracted");
	writeFileSync(join(f.root, "source.commit"), `${"0".repeat(40)}\n`);
	await assert.rejects(
		main(["--ref", "HEAD", "--source-archive", archive, "--releases", f.releases, "--selector", f.selector]),
		/Source archive commit .* does not match selected commit/,
	);
	assertPreserved(f);
	assert.equal(existsSync(f.releases), false);
});

// #285: choosing a cache location must not change the permissions of an existing directory.
await test("keeps an existing cache parent unchanged while protecting npm state", async (t) => {
	const f = fixture(t);
	const cache = join(f.root, "shared");
	mkdirSync(cache);
	chmodSync(cache, 0o755);
	const archive = join(f.root, "source.tar.gz");
	writeFileSync(archive, "must not be extracted");
	writeFileSync(join(f.root, "source.commit"), `${"0".repeat(40)}\n`);
	await assert.rejects(
		main([
			"--ref",
			"HEAD",
			"--source-archive",
			archive,
			"--cache-dir",
			cache,
			"--releases",
			f.releases,
			"--selector",
			f.selector,
		]),
		/Source archive commit .* does not match selected commit/,
	);
	assert.equal(statSync(cache).mode & 0o777, 0o755);
	assert.equal(statSync(join(cache, "npm-cache")).mode & 0o777, 0o700);
	assert.equal(statSync(join(cache, "npm-logs")).mode & 0o777, 0o700);
	assertPreserved(f);
});

// #285: an existing shared npm directory must not expose the persisted cache.
await test("refuses a nonprivate existing npm cache without changing its permissions", async (t) => {
	const f = fixture(t);
	const cache = join(f.root, "shared");
	const npmCache = join(cache, "npm-cache");
	mkdirSync(npmCache, { recursive: true });
	chmodSync(npmCache, 0o755);
	writeFileSync(join(f.root, "source.commit"), `${"0".repeat(40)}\n`);
	await assert.rejects(
		main([
			"--cache-dir",
			cache,
			"--source-archive",
			join(f.root, "source.tar.gz"),
			"--releases",
			f.releases,
			"--selector",
			f.selector,
		]),
		/private.*npm-cache/,
	);
	assert.equal(statSync(npmCache).mode & 0o777, 0o755);
	assertPreserved(f);
	assert.equal(existsSync(f.releases), false);
});

// #285: an npm log cleanup error must not turn a successful installation into a reported failure.
await test(
	"warns without failing when successful npm logs cannot be removed",
	{
		skip: process.getuid?.() === 0,
	},
	(t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-fork-npm-cleanup-test-"));
		const logs = join(root, "logs");
		mkdirSync(logs);
		writeFileSync(join(logs, "npm-debug.log"), "npm log");
		chmodSync(logs, 0o500);
		t.after(() => {
			chmodSync(logs, 0o700);
			rmSync(root, { recursive: true, force: true });
		});
		const warn = t.mock.method(console, "warn", () => undefined);
		removeForkNpmLogs(logs);
		assert.match(String(warn.mock.calls[0]?.arguments[0]), /Could not remove npm logs/);
		assert.ok(existsSync(join(logs, "npm-debug.log")));
	},
);

await test("rejects changed or extra archive source despite a matching companion commit", async (t) => {
	const f = fixture(t);
	const repo = join(f.root, "repo");
	const version = "1.0.0";
	mkdirSync(join(repo, "packages/coding-agent"), { recursive: true });
	writeFileSync(join(repo, "packages/coding-agent/package.json"), JSON.stringify({ version }));
	writeFileSync(join(repo, "package.json"), "{}");
	/** @param {readonly string[]} args */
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
		if (change === "tracked") {
			writeFileSync(file, `${original.toString("utf8")}\n`);
		} else {
			writeFileSync(file, original);
			writeFileSync(join(source, "extra-source.mjs"), "export const unexpected = true;\n");
		}
		execFileSync("tar", ["-czf", archive, "-C", f.root, `pi-${version}`]);
		await assert.rejects(main(inputs, repo), /Source archive differs from selected commit/);
		assertPreserved(f);
		assert.equal(existsSync(f.releases), false);
	}
});

for (const failure of ["child build", "installed CLI smoke"]) {
	await test(`${failure} failure leaves the selector and user data intact with no reusable release`, async (t) => {
		const f = fixture(t);
		await assert.rejects(
			installRelease(
				{ ...f, receipt: receipt() },
				failure === "child build"
					? (directory) => {
							execFileSync(tools.node, ["-e", "process.exit(23)"], { cwd: directory, env: f.env });
						}
					: installFixture(f, { brokenCli: true }),
			),
			/Command failed/,
		);
		assertPreserved(f);
		assert.deepEqual(readdirSync(f.releases), [".owner-selector"]);
	});
}

await test("a real npm install failure leaves the selector unchanged and keeps npm's private debug log", async (t) => {
	const f = fixture(t);
	await assert.rejects(
		installRelease({ ...f, receipt: receipt() }, installFixture(f, { brokenTarball: true })),
		/Command failed/,
	);
	assertPreserved(f);
	assert.deepEqual(readdirSync(f.releases), [".owner-selector"]);
	// #285: the installer deletes its isolated home, so npm's failure log must live in a private attempt directory.
	rmSync(f.home, { recursive: true, force: true });
	const logs = readdirSync(join(f.cache, "npm-logs")).map((attempt) => join(f.cache, "npm-logs", attempt));
	assert.deepEqual(
		[f.cache, ...logs].map((path) => statSync(path).mode & 0o777),
		[0o700, 0o700],
	);
	const firstLogDir = logs[0];
	assert.ok(firstLogDir !== undefined);
	const contents = readdirSync(firstLogDir).map((file) => readFileSync(join(firstLogDir, file), "utf8"));
	assert.ok(
		contents.some((log) => log.includes("verbose title npm ci") && /^\d+ error /m.test(log)),
		"failed npm ci log is retained",
	);
});

await test(
	"parallel fork smoke checks drain other children before deleting a failed candidate",
	{
		skip: process.platform === "android",
	},
	async (t) => {
		const f = fixture(t);
		const source = join(f.root, "source");
		const candidate = join(f.releases, releaseIdentity(receipt()));
		const marker = join(f.root, "finished");
		await assert.rejects(
			installRelease({ ...f, receipt: receipt() }, async (directory) => {
				for (const pkg of packages(f)) {
					const installed = join(directory, "node_modules", pkg.name);
					mkdirSync(dirname(installed), { recursive: true });
					cpSync(pkg.directory, installed, { recursive: true });
				}
				mkdirSync(join(source, "scripts"));
				writeFileSync(join(source, "scripts/smoke-test-background-command-bundle.mjs"), "process.exit(23);");
				mkdirSync(join(source, "node_modules/vitest"), { recursive: true });
				writeFileSync(
					join(source, "node_modules/vitest/vitest.mjs"),
					`
import { existsSync, writeFileSync } from "node:fs";
setTimeout(() => {
	if (existsSync(process.env.PI_TEST_CLI)) writeFileSync(${JSON.stringify(marker)}, "finished");
}, 250);
`,
				);
				await smokeTestFork(directory, source, tools, f.env);
			}),
			/Command failed \(23\)/,
		);
		assert.equal(readFileSync(marker, "utf8"), "finished");
		assert.equal(existsSync(candidate), false);
		assertPreserved(f);
	},
);

/** @type {readonly (readonly [string, string])[]} */
const interruptCases = [
	["SIGINT", "background"],
	["SIGTERM", "background"],
	["SIGTERM", "SDK"],
];
for (const [signal, target] of interruptCases) {
	await test(
		`interrupted ${target} smoke drains children before removing the candidate and lock (${signal})`,
		{
			skip: process.platform === "win32",
		},
		(t) => {
			const f = fixture(t);
			const source = join(f.root, "source");
			const marker = join(f.root, "drained");
			const candidate = join(f.releases, releaseIdentity(receipt()));
			const pkgs = packages(f);
			mkdirSync(join(source, "scripts"));
			mkdirSync(join(source, "node_modules/vitest"), { recursive: true });
			writeFileSync(join(source, "node_modules/vitest/vitest.mjs"), "");
			const background = join(source, "scripts/smoke-test-background-command-bundle.mjs");
			if (target === "SDK") {
				writeFileSync(background, "");
				writeFileSync(
					join(source, "packages/coding-agent/dist/bundle/index.js"),
					`
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, String(process.pid));
process.kill(process.ppid, "${signal}");
setInterval(() => {}, 1000);
await new Promise(() => {});
`,
				);
			} else {
				writeFileSync(
					background,
					`
import { existsSync, writeFileSync } from "node:fs";
const timer = setTimeout(() => process.exit(2), 5000);
process.once("SIGTERM", () => setTimeout(() => {
	if (existsSync(process.argv[2]) && existsSync(${JSON.stringify(`${f.selector}.lock`)})) {
		writeFileSync(${JSON.stringify(marker)}, String(process.pid));
	}
	clearTimeout(timer);
}, 50));
process.kill(process.ppid, "${signal}");
`,
				);
			}
			const result = spawnSync(
				tools.node,
				[
					"--input-type=module",
					"-e",
					`
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { installRelease } from ${JSON.stringify(new URL("./install-fork.mjs", import.meta.url).href)};
import { smokeTestFork } from ${JSON.stringify(new URL("./install-fork-smoke.mjs", import.meta.url).href)};
await installRelease(${JSON.stringify({ releases: f.releases, selector: f.selector, receipt: receipt() })}, async (directory) => {
	for (const pkg of ${JSON.stringify(pkgs)}) {
		const installed = join(directory, "node_modules", pkg.name);
		mkdirSync(dirname(installed), { recursive: true });
		cpSync(pkg.directory, installed, { recursive: true });
	}
	await smokeTestFork(directory, ${JSON.stringify(source)}, { node: process.execPath }, process.env);
});
`,
				],
				{ env: f.env, encoding: "utf8", timeout: 15_000 },
			);
			assert.equal(result.status, 1, result.stderr);
			assert.match(result.stderr, new RegExp(`Installation interrupted by ${signal}`));
			const pid = Number(readFileSync(marker, "utf8"));
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			assert.equal(existsSync(candidate), false);
			assert.equal(existsSync(`${f.selector}.lock`), false);
			const tempDir = f.env["TMPDIR"];
			assert.ok(tempDir !== undefined);
			assert.ok(!readdirSync(tempDir).some((entry) => entry.startsWith("pi-coding-agent-smoke-home-")));
			assertPreserved(f);
		},
	);
}

await test("never reuses or rebuilds a killed installation's candidate, or overwrites an unrelated selector file", async (t) => {
	const f = fixture(t);
	const complete = join(f.root, "complete-package");
	writePackageFixture(complete);
	// Kill a real installation during validation, after its package files are complete.
	const killed = spawnSync(
		tools.node,
		[
			"--input-type=module",
			"-e",
			`
import { cpSync } from "node:fs";
import { installRelease } from ${JSON.stringify(new URL("./install-fork.mjs", import.meta.url).href)};
await installRelease(${JSON.stringify({ releases: f.releases, selector: f.selector, receipt: receipt() })}, (directory) => {
	cpSync(${JSON.stringify(complete)}, directory, { recursive: true });
	process.kill(process.pid, "SIGKILL");
});
`,
		],
		{ env: f.env, encoding: "utf8" },
	);
	assert.equal(killed.signal, "SIGKILL", killed.stderr);
	const candidate = join(f.releases, releaseIdentity(receipt()));
	assert.equal(existsSync(join(candidate, "fork-release.json")), false);
	const contents = readdirSync(candidate, { recursive: true, encoding: "utf8" }).sort();
	// Locks are never stolen; remove the killed installer's lock as the recovery docs describe.
	rmSync(`${f.selector}.lock`, { recursive: true, force: true });
	await assert.rejects(
		installRelease({ ...f, receipt: receipt() }, () => assert.fail("must not rebuild in place")),
		/ENOENT/,
	);
	assert.deepEqual(readdirSync(candidate, { recursive: true, encoding: "utf8" }).sort(), contents);
	assertPreserved(f);
	const valid = await installRelease({ ...f, receipt: receipt("d"), stage: true }, writePackageFixture);
	const realSelector = join(f.root, "real-package");
	mkdirSync(realSelector);
	writeFileSync(join(realSelector, "keep"), "keep");
	await assert.rejects(activateRelease(f.releases, basename(valid.directory), realSelector), /non-symlink/);
	assert.equal(readFileSync(join(realSelector, "keep"), "utf8"), "keep");
	await assert.rejects(activateRelease(f.releases, "../outside", f.selector), /identity/);
});

await test("native selection replaces the link inode and leaves no temporary selectors", async (t) => {
	const f = fixture(t);
	const a = await installRelease({ ...f, receipt: receipt(), stage: true }, writePackageFixture);
	const b = await installRelease({ ...f, receipt: receipt("d"), stage: true }, writePackageFixture);
	await activateRelease(f.releases, releaseIdentity(receipt()), f.selector);
	for (const candidate of [b, a]) {
		const previous = readlinkSync(f.selector);
		const previousInode = lstatSync(f.selector).ino;
		await activateRelease(f.releases, releaseIdentity(candidate.receipt), f.selector);
		assert.notEqual(lstatSync(f.selector).ino, previousInode);
		assert.equal(readlinkSync(f.selector), candidate.packageDir);
		assert.equal(readlinkSync(`${f.selector}.previous`), previous);
		const pkgJson = readJson(join(f.selector, "package.json"));
		assert.ok(isRecord(pkgJson));
		assert.equal(pkgJson["name"], name);
	}
	assert.deepEqual(readdirSync(dirname(f.selector)).sort(), ["pi-coding-agent", "pi-coding-agent.previous"]);
});

await test("isolates ambient Pi/npm config and resolves native Node/npm before HOME changes", (t) => {
	const f = installerWorkspace(t);
	const ambient = {
		PI_CACHE_RETENTION: "0",
		PI_RESTART_SOCKET: "/unused/socket",
		NODE_OPTIONS: "--require /unused/preload.cjs",
		NPM_CONFIG_USERCONFIG: "/unused/npmrc",
		ANTHROPIC_API_KEY: "synthetic-secret",
	};
	t.mock.property(process, "env", { ...process.env, ...ambient });
	/** @type {NodeJS.ProcessEnv} */
	const env = isolatedEnvironment(f.home, tools, f.cache);
	assert.deepEqual(
		Object.keys(ambient).filter((key) => env[key] !== undefined),
		[],
	);
	assert.equal(env["TMPDIR"], join(f.home, "tmp"));
	assert.ok(existsSync(env["TMPDIR"]));
	assert.equal(execFileSync(tools.node, [tools.npm, "--version"], { env, encoding: "utf8" }).trim(), tools.npmVersion);
	assert.equal(execFileSync("node", ["-p", "process.execPath"], { env, encoding: "utf8" }).trim(), tools.node);
});

await test("isolated npm cannot read registry credentials or settings from the native prefix", (t) => {
	const f = installerWorkspace(t);
	const prefix = join(f.root, "native-prefix");
	mkdirSync(join(prefix, "etc"), { recursive: true });
	writeFileSync(
		join(prefix, "etc/npmrc"),
		"registry=https://credential-fixture.invalid/\n//credential-fixture.invalid/:_authToken=synthetic-secret\n",
	);
	/** @type {NodeJS.ProcessEnv} */
	const inherited = { ...f.env, npm_config_prefix: prefix };
	const registry = () =>
		execFileSync(tools.node, [tools.npm, "config", "get", "registry"], {
			cwd: f.root,
			env: inherited,
			encoding: "utf8",
		}).trim();
	const globalConfig = f.env["npm_config_globalconfig"];
	assert.ok(globalConfig !== undefined);
	assert.equal(readFileSync(globalConfig, "utf8"), "");
	assert.equal(f.env["NPM_CONFIG_GLOBALCONFIG"], undefined);
	assert.equal(registry(), "https://registry.npmjs.org/");
	// Confirm that this fixture actually reaches prefix/etc/npmrc without isolation.
	delete inherited["npm_config_globalconfig"];
	assert.equal(registry(), "https://credential-fixture.invalid/");
});
