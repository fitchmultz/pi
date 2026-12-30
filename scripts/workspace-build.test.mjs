import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getPublicWorkspacePackages } from "./release-packages.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));

/**
 * @typedef {{ directory: string; name: string; version: string }} WorkspacePackage
 * @typedef {{ phase: string; name: string; cwd: string; pwd: string; args: string[] }} BuildEvent
 * @typedef {Record<string, unknown> & { name: string; dependencies?: Record<string, string>; scripts?: Record<string, string> }} PackageManifest
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {WorkspacePackage[]}
 */
function readWorkspacePackages(value) {
	assert.ok(Array.isArray(value));
	return value.map((entry) => {
		assert.ok(isRecord(entry));
		assert.ok(
			typeof entry["directory"] === "string" &&
				typeof entry["name"] === "string" &&
				typeof entry["version"] === "string",
		);
		return { directory: entry["directory"], name: entry["name"], version: entry["version"] };
	});
}

/**
 * @param {string} text
 * @returns {PackageManifest}
 */
function parseManifest(text) {
	/** @type {unknown} */
	const parsed = JSON.parse(text);
	assert.ok(isRecord(parsed) && typeof parsed["name"] === "string");
	/** @type {Record<string, string> | undefined} */
	let dependencies;
	if (parsed["dependencies"] !== undefined) {
		assert.ok(isRecord(parsed["dependencies"]));
		dependencies = {};
		for (const [key, version] of Object.entries(parsed["dependencies"])) {
			assert.ok(typeof version === "string");
			dependencies[key] = version;
		}
	}
	return dependencies === undefined
		? { ...parsed, name: parsed["name"] }
		: { ...parsed, name: parsed["name"], dependencies };
}

/**
 * @param {string} text
 * @returns {BuildEvent[]}
 */
function parseBuildEvents(text) {
	return text
		.trim()
		.split("\n")
		.map((line) => {
			/** @type {unknown} */
			const parsed = JSON.parse(line);
			assert.ok(isRecord(parsed));
			assert.ok(
				typeof parsed["phase"] === "string" &&
					typeof parsed["name"] === "string" &&
					typeof parsed["cwd"] === "string" &&
					typeof parsed["pwd"] === "string" &&
					Array.isArray(parsed["args"]) &&
					parsed["args"].every((arg) => typeof arg === "string"),
			);
			return {
				phase: parsed["phase"],
				name: parsed["name"],
				cwd: parsed["cwd"],
				pwd: parsed["pwd"],
				args: parsed["args"],
			};
		});
}

/**
 * @param {string} text
 * @returns {{ active: number; peak: number }}
 */
function parsePeakMetrics(text) {
	/** @type {unknown} */
	const parsed = JSON.parse(text);
	assert.ok(isRecord(parsed) && typeof parsed["active"] === "number" && typeof parsed["peak"] === "number");
	return { active: parsed["active"], peak: parsed["peak"] };
}

/**
 * @param {string} text
 * @param {string} other
 */
function compareText(text, other) {
	if (text < other) {
		return -1;
	}
	if (text > other) {
		return 1;
	}
	return 0;
}

await test("workspace root and subpath imports compile through a case-aliased checkout", async (t) => {
	const temporary = await mkdtemp(join(tmpdir(), "pi-workspace-build-"));
	t.after(() => rm(temporary, { recursive: true, force: true }));
	const root = join(realpathSync.native(temporary), "mixed");
	const alias = join(realpathSync.native(temporary), "MiXeD");
	await mkdir(root);
	if (!existsSync(alias)) {
		t.skip("requires a case-insensitive filesystem");
		return;
	}
	const files = {
		"tsconfig.base.json": await readFile(join(repo, "tsconfig.base.json"), "utf8"),
		// Copied verbatim: tsconfig files may contain comments.
		"packages/durable/tsconfig.build.json": await readFile(
			join(repo, "packages/durable/tsconfig.build.json"),
			"utf8",
		),
		// The fixture exercises workspace resolution, without unrelated ambient Node types or declaration files.
		"packages/durable/tsconfig.fixture.json": JSON.stringify({
			extends: "./tsconfig.build.json",
			files: [],
			compilerOptions: { types: [] },
		}),
		"packages/durable/package.json": JSON.stringify({ type: "module" }),
		"packages/durable/src/index.ts": `
import type { Delta } from "@earendil-works/chord";
import type { Delta as SubpathDelta } from "@earendil-works/chord/delta";
export const identity = (delta: Delta): SubpathDelta => delta;
`,
		"packages/chord/package.json": JSON.stringify({
			name: "@earendil-works/chord",
			version: "1.0.0",
			type: "module",
			exports: { ".": "./dist/index.d.ts", "./delta": "./dist/delta/index.d.ts" },
		}),
		"packages/chord/dist/index.d.ts": 'export type { Delta } from "./delta/index.js";\n',
		"packages/chord/dist/delta/index.d.ts": "export interface Delta { value: string; }\n",
	};
	for (const [path, content] of Object.entries(files)) {
		const fullPath = join(root, path);
		await mkdir(join(fullPath, ".."), { recursive: true });
		await writeFile(fullPath, content);
	}
	await mkdir(join(root, "node_modules/@earendil-works"), { recursive: true });
	await symlink("../../packages/chord", join(root, "node_modules/@earendil-works/chord"));
	const result = spawnSync(
		process.execPath,
		[
			join(repo, "node_modules/typescript/bin/tsc"),
			"--noEmit",
			"--project",
			join(alias, "packages/durable/tsconfig.fixture.json"),
		],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});

/** @param {import("node:test").TestContext} t */
async function createBuildFixture(t) {
	const temporary = await mkdtemp(join(tmpdir(), "pi-build-scheduler-"));
	t.after(() => rm(temporary, { recursive: true, force: true }));
	const root = join(realpathSync.native(temporary), "repo with spaces");
	await mkdir(join(root, "scripts"), { recursive: true });
	for (const script of ["build.mjs", "run-script.mjs"]) {
		await writeFile(join(root, "scripts", script), await readFile(join(repo, "scripts", script), "utf8"));
	}
	const packages = readWorkspacePackages(getPublicWorkspacePackages(join(repo, "packages")));
	/** @type {Record<string, string>} */
	const directories = {};
	for (const pkg of packages) {
		const name = basename(pkg.directory);
		directories[pkg.name] = name;
		await mkdir(join(root, "packages", name), { recursive: true });
		const manifest = {
			...parseManifest(await readFile(join(pkg.directory, "package.json"), "utf8")),
			scripts: {
				build: "node ../../scripts/run-script.mjs compile",
				compile: "node ../../record.cjs build",
				"build:offline": "node ../../record.cjs build:offline",
				"build:unbundled": "node ../../record.cjs build:unbundled",
			},
		};
		await writeFile(join(root, "packages", name, "package.json"), JSON.stringify(manifest));
	}
	const shell = join(root, "script-shell");
	await writeFile(shell, '#!/bin/sh\nexport BUILD_SHELL_DEPTH=$((${BUILD_SHELL_DEPTH:-0} + 1))\nexec sh "$@"\n', {
		mode: 0o755,
	});
	await writeFile(
		join(root, "record.cjs"),
		`
const fs = require("node:fs");
const path = require("node:path");
const cwd = process.cwd();
const name = path.basename(cwd);
const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
const directories = JSON.parse(process.env.BUILD_PACKAGE_DIRS);
const expectedDepth = process.argv[2] === "build" ? "2" : "1";
if (process.env.BUILD_SHELL_DEPTH !== expectedDepth) throw new Error("Configured script shell was bypassed");
const record = phase => fs.appendFileSync(process.env.BUILD_EVENTS, JSON.stringify({ phase, name, cwd, pwd: process.env.PWD, args: process.argv.slice(2) }) + "\\n");
for (const dependency of Object.keys(pkg.dependencies || {})) {
  if (directories[dependency] && !fs.existsSync(path.join(cwd, "..", directories[dependency], "finished"))) {
    console.error("Missing built dependency: " + dependency); process.exit(92);
  }
}
record("start");
function finish() {
  if (process.env.FAIL_PACKAGE === name) { record("failed"); process.exit(17); }
  fs.writeFileSync(path.join(cwd, "finished"), "");
  record("finish");
}
if (process.env.FAIL_PACKAGE) setTimeout(finish, process.env.FAIL_PACKAGE === name ? 10 : 200);
else finish();
`,
	);
	const events = join(root, "events.jsonl");
	return {
		root,
		events,
		packages,
		env: {
			...process.env,
			PWD: temporary,
			npm_config_script_shell: shell,
			BUILD_EVENTS: events,
			BUILD_PACKAGE_DIRS: JSON.stringify(directories),
		},
	};
}

await test("builds every runtime package after its dependencies with bounded overlap, native PWD and AI model-data mode", async (t) => {
	/** @type {readonly (readonly [string, number, number, boolean])[]} */
	const matrix = [
		["android", 16, 2, false],
		["linux", 6, 3, true],
		["darwin", 8, 4, true],
	];
	for (const [platform, cores, expectedPeak, offline] of matrix) {
		const fixture = await createBuildFixture(t);
		// Observe the scheduler's own children. Their nested compiler scripts can start far apart on a busy runner.
		const observer = join(fixture.root, "observe.cjs");
		await writeFile(
			observer,
			`
const { subscribe } = require("node:diagnostics_channel");
Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
require("node:os").availableParallelism = () => ${cores};
require("node:module").syncBuiltinESMExports();
let active = 0;
let peak = 0;
subscribe("child_process", ({ process: child }) => {
  child.once("spawn", () => { peak = Math.max(peak, ++active); });
  child.once("close", () => { active--; });
});
process.once("exit", () => require("node:fs").writeFileSync(1, JSON.stringify({ active, peak })));
`,
		);
		const result = spawnSync(
			process.execPath,
			["--require", observer, join(fixture.root, "scripts/build.mjs"), ...(offline ? ["--offline"] : [])],
			{
				cwd: fixture.root,
				env: fixture.env,
				encoding: "utf8",
			},
		);
		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
		const events = parseBuildEvents(await readFile(fixture.events, "utf8"));
		const starts = events.filter((event) => event.phase === "start");
		assert.deepEqual(
			starts.map((event) => event.name).sort(compareText),
			fixture.packages.map((pkg) => basename(pkg.directory)).sort(compareText),
		);
		for (const event of events) {
			assert.equal(event.pwd, event.cwd);
			assert.deepEqual(event.args, [event.name === "ai" && offline ? "build:offline" : "build"]);
		}
		const { active, peak } = parsePeakMetrics(result.stdout);
		assert.equal(active, 0, "all owned builds must finish");
		// Four packages have no dependencies, so all four can start on larger hosts.
		assert.equal(peak, expectedPeak, `${platform} with ${cores} CPUs`);
	}
});

await test("returns the failed build status after draining owned children without starting dependents", async (t) => {
	const fixture = await createBuildFixture(t);
	const result = spawnSync(process.execPath, [join(fixture.root, "scripts/build.mjs"), "--offline"], {
		cwd: fixture.root,
		env: { ...fixture.env, FAIL_PACKAGE: "chord" },
		encoding: "utf8",
	});
	assert.equal(result.status, 17, `${result.stdout}${result.stderr}`);
	const events = parseBuildEvents(await readFile(fixture.events, "utf8"));
	const started = events.filter((event) => event.phase === "start").map((event) => event.name);
	assert.ok(started.includes("chord"));
	assert.ok(started.includes("ai"));
	const manifests = new Map(
		fixture.packages.map((pkg) => [
			basename(pkg.directory),
			parseManifest(readFileSync(join(pkg.directory, "package.json"), "utf8")),
		]),
	);
	const dependents = new Set(["chord"]);
	for (let changed = true; changed; ) {
		changed = false;
		for (const [name, manifest] of manifests) {
			if (dependents.has(name)) {
				continue;
			}
			const dependencies = Object.keys(manifest.dependencies ?? {});
			if (
				[...dependents].some((dependent) => {
					const dependentManifest = manifests.get(dependent);
					return dependentManifest !== undefined && dependencies.includes(dependentManifest.name);
				})
			) {
				dependents.add(name);
				changed = true;
			}
		}
	}
	assert.deepEqual(
		started.filter((name) => dependents.has(name)),
		["chord"],
	);
	assert.ok(events.some((event) => event.name === "chord" && event.phase === "failed"));
	assert.ok(
		events.some((event) => event.name === "ai" && event.phase === "finish"),
		"the remaining child must finish before the root returns",
	);
});

await test("builds only selected packages and their transitive local dependencies when package arguments are provided", async (t) => {
	const fixture = await createBuildFixture(t);
	const result = spawnSync(process.execPath, [join(fixture.root, "scripts/build.mjs"), "chord"], {
		cwd: fixture.root,
		env: fixture.env,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	const events = parseBuildEvents(await readFile(fixture.events, "utf8"));
	const started = events
		.filter((event) => event.phase === "start")
		.map((event) => event.name)
		.sort(compareText);
	assert.deepEqual(started, ["chord", "schema", "telemetry"]);

	const bad = spawnSync(process.execPath, [join(fixture.root, "scripts/build.mjs"), "nonexistent-pkg"], {
		cwd: fixture.root,
		env: fixture.env,
		encoding: "utf8",
	});
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /Unknown package: nonexistent-pkg/);
});

await test("Node profiling builds the CLI and its dependencies in both build modes", async (t) => {
	for (const bundle of [false, true]) {
		const fixture = await createBuildFixture(t);
		const scripts = join(fixture.root, "scripts");
		const dist = join(fixture.root, "packages/coding-agent/dist");
		await mkdir(join(scripts, "performance"));
		await mkdir(join(dist, "bundle"), { recursive: true });
		for (const script of ["profile-coding-agent-node.mjs", "performance/terminate.mjs"]) {
			await writeFile(join(scripts, script), await readFile(join(repo, "scripts", script), "utf8"));
		}
		await writeFile(join(dist, bundle ? "bundle/cli.js" : "cli.js"), "");
		const result = spawnSync(
			process.execPath,
			[
				join(scripts, "profile-coding-agent-node.mjs"),
				"--runtime",
				"node",
				"--mode",
				"rpc",
				"--runs",
				"0",
				...(bundle ? ["--bundle"] : []),
			],
			{ cwd: fixture.root, env: fixture.env, encoding: "utf8", timeout: 20_000 },
		);
		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
		const events = parseBuildEvents(await readFile(fixture.events, "utf8"));
		const starts = events.filter((event) => event.phase === "start");
		assert.deepEqual(starts.map((event) => event.name).sort(compareText), [
			"agent",
			"ai",
			"chord",
			"codemode",
			"coding-agent",
			"durable",
			"mcp",
			"schema",
			"telemetry",
			"tui",
		]);
		assert.deepEqual(starts.find((event) => event.name === "coding-agent")?.args, [
			bundle ? "build" : "build:unbundled",
		]);
	}
});

await test(
	"workspace scripts report a missing or non-executable configured shell",
	{ skip: process.platform === "win32" },
	async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-workspace-shell-"));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		await writeFile(join(cwd, "package.json"), JSON.stringify({ scripts: { build: "exit 17" } }));
		const shell = join(cwd, "fixture-shell");
		const run = () =>
			spawnSync(process.execPath, [join(repo, "scripts/run-script.mjs"), "build"], {
				cwd,
				env: { ...process.env, npm_config_script_shell: shell },
				encoding: "utf8",
			});
		const missing = run();
		assert.equal(missing.status, 127, missing.stderr);
		assert.match(missing.stderr, /ENOENT/);
		await writeFile(shell, "#!/bin/sh\n", { mode: 0o644 });
		const denied = run();
		assert.equal(denied.status, 126, denied.stderr);
		assert.match(denied.stderr, /EACCES/);
	},
);

await test("incremental compilation reuses intact outputs, repairs partial cleans and still reports type errors", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-incremental-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "packages", "fixture");
	await mkdir(join(cwd, "src"), { recursive: true });
	await writeFile(
		join(cwd, "tsconfig.build.json"),
		JSON.stringify({
			compilerOptions: {
				outDir: "dist",
				rootDir: "src",
				sourceMap: true,
				declaration: true,
				declarationMap: true,
				types: [],
			},
			include: ["src/*.ts"],
		}),
	);
	const source = join(cwd, "src/index.ts");
	const js = join(cwd, "dist/index.js");
	const declaration = join(cwd, "dist/index.d.ts");
	function compile() {
		return spawnSync(process.execPath, [join(repo, "scripts/compile.mjs")], {
			cwd,
			encoding: "utf8",
			env: { ...process.env, PATH: `${join(repo, "node_modules/.bin")}${delimiter}${process.env["PATH"] ?? ""}` },
		});
	}
	function build() {
		const result = compile();
		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	}
	await writeFile(source, "export const answer = 42;");
	build();
	const original = await readFile(js, "utf8");
	await utimes(js, 1, 1);
	build();
	assert.equal((await stat(js)).mtimeMs, 1000);
	await rm(js);
	build();
	assert.equal(await readFile(js, "utf8"), original);
	await writeFile(declaration, "stale");
	build();
	assert.match(await readFile(declaration, "utf8"), /answer = 42/);
	await writeFile(source, 'export const answer: number = "wrong";');
	const failed = compile();
	assert.notEqual(failed.status, 0);
	assert.match(failed.stdout + failed.stderr, /TS2322/);
	await writeFile(source, "export const answer = 43;");
	build();
	assert.match(await readFile(js, "utf8"), /answer = 43/);
});
