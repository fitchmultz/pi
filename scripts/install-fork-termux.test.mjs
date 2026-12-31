import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { installBuildDependencies, isRecord, prepareTermuxCompiler } from "./install-fork-build.mjs";
import { isolatedEnvironment } from "./install-fork.mjs";
import { installerWorkspace, tools } from "./install-fork-shared.test-fixtures.mjs";
import { produceArtifactSet } from "./package-artifacts.mjs";

/** @import { Workspace } from "./install-fork-shared.test-fixtures.mjs" */

// #284: mise's Node/npm prefix need not contain Termux's native Bash.
await test("isolated Termux npm scripts use PREFIX Bash independently of Node", (t) => {
	const f = installerWorkspace(t);
	const prefix = join(f.root, "termux prefix");
	mkdirSync(join(prefix, "bin"), { recursive: true });
	const bash = join(prefix, "bin/bash");
	symlinkSync(execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).trim(), bash);
	const preload = join(prefix, "lib/libtermux-exec.so");
	t.mock.property(process, "env", { ...process.env, PREFIX: prefix, LD_PRELOAD: preload });
	t.mock.property(process, "platform", "android");
	const { LD_PRELOAD: inheritedPreload, ...env } = isolatedEnvironment(f.home, tools, f.cache);
	assert.equal(env.PREFIX, prefix);
	assert.equal(inheritedPreload, preload);
	assert.equal(env.npm_config_script_shell, bash);
	const bin = join(f.root, "node_modules/.bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "fixture-executable"), '#!/usr/bin/env node\nconsole.log("package executable");\n', {
		mode: 0o755,
	});
	writeFileSync(
		join(f.root, "package.json"),
		JSON.stringify({
			private: true,
			scripts: { probe: "npm --version && fixture-executable" },
		}),
	);
	const output = execFileSync(tools.node, [tools.npm, "run", "--silent", "probe"], {
		cwd: f.root,
		// The real Termux exec shim resolves the package executable's /usr/bin/env shebang.
		env: { ...env, LD_PRELOAD: f.env["LD_PRELOAD"] },
		encoding: "utf8",
	});
	assert.deepEqual(output.trim().split(/\r?\n/), [tools.npmVersion, "package executable"]);
});

await test("Termux isolation rejects missing PREFIX or Bash before running npm", (t) => {
	const f = installerWorkspace(t);
	t.mock.property(process, "platform", "android");
	const env = { ...process.env };
	t.mock.property(process, "env", env);
	for (const { prefix, error } of [
		{ prefix: undefined, error: /Termux requires an absolute PREFIX/ },
		{ prefix: join(f.root, "missing-prefix"), error: /Termux requires executable Bash at .*pkg install bash/ },
	]) {
		env["PREFIX"] = prefix;
		assert.throws(() => isolatedEnvironment(f.home, tools, f.cache), error);
	}
});

/**
 * @param {Workspace} f
 * @param {{ id: string; version: string; gitHead?: string; blocked?: boolean; os?: string; arch?: NodeJS.Architecture }} options
 */
function makeTermuxCompilerLock(f, { id, version, gitHead, blocked = false, os = "linux", arch = process.arch }) {
	const pkgName = `@typescript/typescript-${os}-${arch}`;
	const sourceRoot = join(f.root, `compiler-pkg-${id}`);
	const directory = join(sourceRoot, "packages/compiler");
	mkdirSync(join(directory, "lib"), { recursive: true });
	writeFileSync(
		join(directory, "package.json"),
		JSON.stringify({
			name: pkgName,
			version,
			gitHead,
			os: [os],
			cpu: [arch],
			scripts: { postinstall: "node -e 'process.exit(27)'" },
		}),
	);
	writeFileSync(
		join(directory, "lib/tsc"),
		blocked
			? '#!/usr/bin/env node\nconsole.error("SIGSYS: bad system call\\ninternal/fswatch.fanotifyAvailable()"); process.exit(2);\n'
			: `#!/usr/bin/env node\nconsole.log(${JSON.stringify(`Version ${version}`)});\n`,
		{ mode: 0o755 },
	);
	const artifactSet = produceArtifactSet({
		repoRoot: sourceRoot,
		outDir: join(f.root, `compiler-artifacts-${id}`),
		build: false,
		source: null,
		npmOptions: { node: tools.node, npm: tools.npm, env: f.env },
	});
	/** @type {unknown} */
	const artifact = artifactSet.getPackage(pkgName);
	assert.ok(isRecord(artifact) && typeof artifact["tarballPath"] === "string");
	const tarballPath = artifact["tarballPath"];
	return {
		lockfileVersion: 3,
		packages: {
			[`node_modules/${pkgName}`]: {
				version,
				resolved: `file:${tarballPath}`,
				optional: true,
				os: [os],
				cpu: [arch],
				integrity: `sha512-${createHash("sha512").update(readFileSync(tarballPath)).digest("base64")}`,
			},
		},
	};
}

await test("Termux arm64 installs the locked Android compiler without the Linux workaround", (t) => {
	const f = installerWorkspace(t);
	const source = join(f.root, "source");
	mkdirSync(source);
	const lock = makeTermuxCompilerLock(f, { id: "android", version: "1.2.3", os: "android", arch: "arm64" });
	const pkgName = "@typescript/typescript-android-arm64";
	const manifest = { private: true, optionalDependencies: { [pkgName]: "1.2.3" } };
	writeFileSync(join(source, "package.json"), JSON.stringify(manifest));
	writeFileSync(
		join(source, "package-lock.json"),
		JSON.stringify({ ...lock, packages: { ...lock.packages, "": manifest } }),
	);
	t.mock.property(process, "platform", "android");
	t.mock.property(process, "arch", "arm64");
	const env = {
		...f.env,
		npm_config_offline: "true",
		npm_config_os: "android",
		npm_config_cpu: "arm64",
		npm_config_omit: "optional",
	};
	installBuildDependencies(source, tools, env, f.cache);
	const binary = join(source, "node_modules", pkgName, "lib/tsc");
	assert.equal(execFileSync(binary, ["--version"], { env, encoding: "utf8" }).trim(), "Version 1.2.3");
	assert.equal(existsSync(join(source, "node_modules/.termux-compiler")), false);
	assert.equal(existsSync(join(f.cache, "termux-compiler")), false);
});

/**
 * @param {string} workdir
 * @param {string} lock
 */
function prepareTermuxWorkdir(workdir, lock) {
	mkdirSync(join(workdir, "node_modules/.bin"), { recursive: true });
	writeFileSync(join(workdir, "package-lock.json"), lock);
	symlinkSync(join(workdir, "unusable-android-wrapper"), join(workdir, "node_modules/.bin/tsc"));
}

await test("Termux compiler refuses a nonprivate cache directory without changing its permissions", (t) => {
	const f = installerWorkspace(t);
	const compilerCache = join(f.cache, "termux-compiler");
	mkdirSync(compilerCache, { recursive: true });
	chmodSync(compilerCache, 0o755);
	const lock = JSON.stringify(
		makeTermuxCompilerLock(f, {
			id: "nonprivate",
			version: "1.2.3",
			gitHead: "a".repeat(40),
			blocked: true,
		}),
	);
	const workdir = join(f.root, "workdir");
	prepareTermuxWorkdir(workdir, lock);
	assert.throws(
		() =>
			prepareTermuxCompiler(
				workdir,
				tools,
				{ ...f.env, npm_config_offline: "true", GOPROXY: "off", GOSUMDB: "off" },
				f.cache,
			),
		/private.*termux-compiler/,
	);
	assert.equal(statSync(compilerCache).mode & 0o777, 0o755);
});

for (const blocked of [false, true]) {
	await test(
		`Termux compiler preserves frozen inputs without scripts (${blocked ? "fanotify rebuild and cache" : "published artifact"})`,
		{
			skip: blocked && process.platform === "darwin" && spawnSync("go", ["version"]).status !== 0,
		},
		(t) => {
			const f = installerWorkspace(t);
			let gitHead = "a".repeat(40);
			/** @type {string | undefined} */
			let secondGitHead;
			if (blocked) {
				const module = join(f.root, "go-source");
				const modulePath = "github.com/microsoft/TypeScript/tsc";
				mkdirSync(join(module, "cmd/tsc"), { recursive: true });
				writeFileSync(join(module, "go.mod"), `module ${modulePath}\n\ngo 1.21\n`);
				const mainGo = join(module, "cmd/tsc/main.go");
				/** @param {string} version */
				const writeMain = (version) =>
					writeFileSync(
						mainGo,
						`package main
import "fmt"
func main() { fmt.Println(${JSON.stringify(`Version ${version}`)}) }
`,
					);
				/** @param {readonly string[]} args */
				const git = (args) => execFileSync("git", args, { cwd: module, env: f.env, encoding: "utf8" }).trim();
				git(["init", "--quiet"]);
				// A file proxy lets real Go own cache permissions and checksum verification offline.
				const proxy = join(f.root, "proxy");
				const versions = join(proxy, "github.com/microsoft/!type!script/tsc/@v");
				mkdirSync(versions, { recursive: true });
				/**
				 * @param {string} version
				 * @param {string} timestamp
				 */
				const publishCommit = (version, timestamp) => {
					writeMain(version);
					git(["add", "go.mod", "cmd"]);
					git([
						"-c",
						"user.name=Fixture",
						"-c",
						"user.email=fixture@example.invalid",
						"commit",
						"--quiet",
						"-m",
						`compiler fixture ${version}`,
					]);
					const head = git(["rev-parse", "HEAD"]);
					const pseudo = `v0.0.0-${timestamp}-${head.slice(0, 12)}`;
					const info = JSON.stringify({ Version: pseudo, Time: "2026-01-01T00:00:00Z", Origin: { Hash: head } });
					for (const query of [head, pseudo]) {
						writeFileSync(join(versions, `${query}.info`), info);
					}
					writeFileSync(join(versions, `${pseudo}.mod`), readFileSync(join(module, "go.mod")));
					git([
						"archive",
						"--format=zip",
						`--prefix=${modulePath}@${pseudo}/`,
						"--output",
						join(versions, `${pseudo}.zip`),
						"HEAD",
					]);
					return head;
				};
				gitHead = publishCommit("1.2.3", "20260101000000");
				secondGitHead = publishCommit("1.2.4", "20260101000001");
				f.env["GOPROXY"] = pathToFileURL(proxy).href;
				f.env["GOSUMDB"] = "off";
			}
			const lock = JSON.stringify(makeTermuxCompilerLock(f, { id: "1", version: "1.2.3", gitHead, blocked }));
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
			assert.equal(
				execFileSync(join(firstWorkdir, "node_modules/.bin/tsc"), ["--version"], {
					env: f.env,
					encoding: "utf8",
				}).trim(),
				"Version 1.2.3",
			);
			if (!blocked) {
				assert.equal(existsSync(compilerCache), false);
			} else {
				assert.equal(statSync(compilerCache).mode & 0o777, 0o700);
				const cachedEntries = readdirSync(compilerCache);
				assert.equal(cachedEntries.length, 1);
				const cachedKey = cachedEntries[0];
				assert.ok(cachedKey !== undefined);
				assert.notEqual(cachedKey, "stale-previous-key");
				assert.equal(lstatSync(join(compilerCache, cachedKey, "tsc")).isFile(), true);

				// Second run in a fresh workdir with Go unavailable must reuse the cached compiler.
				const noGoBin = join(f.root, "no-go-bin");
				mkdirSync(noGoBin);
				symlinkSync(tools.node, join(noGoBin, "node"));
				/** @type {NodeJS.ProcessEnv} */
				const noGoEnv = { ...f.env, PATH: noGoBin, npm_config_offline: "true" };
				delete noGoEnv["GOPROXY"];
				delete noGoEnv["GOSUMDB"];
				const goError = spawnSync("go", ["version"], { env: noGoEnv }).error;
				assert.ok(goError !== undefined && "code" in goError);
				assert.equal(goError.code, "ENOENT");
				const secondWorkdir = join(f.root, "second-workdir");
				prepareTermuxWorkdir(secondWorkdir, lock);
				prepareTermuxCompiler(secondWorkdir, tools, noGoEnv, f.cache);
				assert.equal(
					execFileSync(join(secondWorkdir, "node_modules/.bin/tsc"), ["--version"], {
						env: noGoEnv,
						encoding: "utf8",
					}).trim(),
					"Version 1.2.3",
				);
				assert.deepEqual(readdirSync(compilerCache), cachedEntries);

				// Corrupt entries must not permanently break installation for the same pinned commit.
				const cached = join(compilerCache, cachedKey, "tsc");
				writeFileSync(cached, '#!/usr/bin/env node\nconsole.log("Version 0.0.0");\n');
				prepareTermuxCompiler(firstWorkdir, tools, { ...f.env, npm_config_offline: "true" }, f.cache);
				assert.equal(execFileSync(cached, ["--version"], { env: f.env, encoding: "utf8" }).trim(), "Version 1.2.3");

				// A different pinned commit must miss the cache when Go is unavailable, then rebuild and evict the old key.
				assert.ok(secondGitHead !== undefined);
				const secondLock = JSON.stringify(
					makeTermuxCompilerLock(f, {
						id: "2",
						version: "1.2.4",
						gitHead: secondGitHead,
						blocked: true,
					}),
				);
				const thirdWorkdir = join(f.root, "third-workdir");
				prepareTermuxWorkdir(thirdWorkdir, secondLock);
				assert.throws(() => prepareTermuxCompiler(thirdWorkdir, tools, noGoEnv, f.cache), /Command failed: go /);
				prepareTermuxCompiler(thirdWorkdir, tools, { ...f.env, npm_config_offline: "true" }, f.cache);
				assert.equal(
					execFileSync(join(thirdWorkdir, "node_modules/.bin/tsc"), ["--version"], {
						env: f.env,
						encoding: "utf8",
					}).trim(),
					"Version 1.2.4",
				);
				const updatedEntries = readdirSync(compilerCache);
				assert.equal(updatedEntries.length, 1);
				assert.notEqual(updatedEntries[0], cachedKey);

				// A different Go version must invalidate the cache key rather than reusing the old binary.
				const otherGoBin = join(f.root, "other-go-bin");
				mkdirSync(otherGoBin);
				symlinkSync(tools.node, join(otherGoBin, "node"));
				writeFileSync(
					join(otherGoBin, "go"),
					'#!/usr/bin/env node\nif (process.argv[2] === "env" && process.argv[3] === "GOVERSION") { console.log("go1.99.0"); process.exit(0); }\nconsole.error("simulated go rebuild miss"); process.exit(42);\n',
					{ mode: 0o755 },
				);
				const fourthWorkdir = join(f.root, "fourth-workdir");
				prepareTermuxWorkdir(fourthWorkdir, secondLock);
				assert.throws(
					() =>
						prepareTermuxCompiler(
							fourthWorkdir,
							tools,
							{ ...f.env, PATH: otherGoBin, npm_config_offline: "true" },
							f.cache,
						),
					/Command failed: go mod download/,
				);

				// An unwritable private cache root must warn without failing a verified rebuild.
				if (process.getuid?.() !== 0) {
					const readOnlyCache = join(f.root, "readonly-cache");
					const readOnlyCompilerCache = join(readOnlyCache, "termux-compiler");
					mkdirSync(readOnlyCompilerCache, { recursive: true, mode: 0o700 });
					chmodSync(readOnlyCompilerCache, 0o500);
					const warn = t.mock.method(console, "warn", () => undefined);
					try {
						const fifthWorkdir = join(f.root, "fifth-workdir");
						prepareTermuxWorkdir(fifthWorkdir, secondLock);
						prepareTermuxCompiler(fifthWorkdir, tools, { ...f.env, npm_config_offline: "true" }, readOnlyCache);
						assert.equal(
							execFileSync(join(fifthWorkdir, "node_modules/.bin/tsc"), ["--version"], {
								env: f.env,
								encoding: "utf8",
							}).trim(),
							"Version 1.2.4",
						);
						assert.match(String(warn.mock.calls[0]?.arguments[0]), /Could not save cached Termux compiler/);
					} finally {
						warn.mock.restore();
						chmodSync(readOnlyCompilerCache, 0o700);
					}
				}
			}
		},
	);
}
