import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

// Nothing else loads the fixtures, so APIs that upstream syncs deleted or changed under them (the assistant frame
// API, Chord v1, Storage.commit) left this command failing unnoticed.
await test("the smoke command in docs/performance.md runs every selected case", async (t) => {
	const temporary = await mkdtemp(join(tmpdir(), "pi-performance-smoke-"));
	t.after(() => rm(temporary, { recursive: true, force: true }));
	const groups = "tools,images,ai,tui,bridges,sessions,durable,env-client,evals,background";
	const result = spawnSync(
		process.execPath,
		["scripts/performance/run.mjs", "--repo", root, "--groups", groups, "--smoke", "--out", join(temporary, "out")],
		{ cwd: root, encoding: "utf8" },
	);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

await test("checks each startup source twice and invalidates all trials of a changed root", async (t) => {
	const temporary = await realpath(await mkdtemp(join(tmpdir(), "pi-performance-identities-")));
	t.after(() => rm(temporary, { recursive: true, force: true }));
	const source = "packages/coding-agent/src/bench-input.ts";
	for (const label of ["before", "after"]) {
		const repo = join(temporary, label);
		await mkdir(join(repo, "packages/coding-agent/src/experimental"), { recursive: true });
		await mkdir(join(repo, "packages/coding-agent/dist/bundle"), { recursive: true });
		await writeFile(join(repo, "packages/coding-agent/src/experimental/source-resolver.ts"), "");
		await writeFile(join(repo, source), "export const input = 0;\n");
		const entry = `const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const lines = createInterface({ input: process.stdin });
lines.once("line", (line) => {
	${label === "after" ? `appendFileSync(${JSON.stringify(join(repo, source))}, "// changed\\n");` : ""}
	console.log(JSON.stringify({ type: "response", id: JSON.parse(line).id, command: "get_state", success: true }));
});`;
		await writeFile(join(repo, "packages/coding-agent/dist/cli.js"), entry);
		await writeFile(join(repo, "packages/coding-agent/dist/bundle/cli.js"), entry);
		const git = (/** @type {string[]} */ args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
		git(["init", "-q"]);
		git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "test"]);
	}

	const audit = join(temporary, "hash-reads");
	const preload = join(temporary, "audit.cjs");
	const inputs = Object.fromEntries(["before", "after"].map((label) => [join(temporary, label, source), label]));
	await writeFile(
		preload,
		`const fs = require("node:fs");
const inputs = ${JSON.stringify(inputs)};
const read = fs.readFileSync;
fs.readFileSync = function (path, ...args) {
	if (typeof path === "string" && Object.hasOwn(inputs, path)) {
		fs.appendFileSync(${JSON.stringify(audit)}, inputs[path] + "\\n");
	}
	return read.call(this, path, ...args);
};
require("node:module").syncBuiltinESMExports();`,
	);
	const out = join(temporary, "out");
	const result = spawnSync(
		process.execPath,
		[
			"--require",
			preload,
			"scripts/performance/run.mjs",
			"--before",
			join(temporary, "before"),
			"--after",
			join(temporary, "after"),
			"--groups",
			"startup,startup-bundled",
			"--smoke",
			"--out",
			out,
		],
		{ cwd: root, encoding: "utf8", timeout: 60_000 },
	);
	assert.ifError(result.error);
	assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
	assert.match(result.stderr, /Measured source changed.*\(after\)/);
	assert.deepEqual((await readFile(audit, "utf8")).trim().split("\n").sort(), ["after", "after", "before", "before"]);
	/** @type {unknown} */
	const manifest = JSON.parse(await readFile(join(out, "manifest.json"), "utf8"));
	assert.ok(
		typeof manifest === "object" && manifest !== null && "results" in manifest && Array.isArray(manifest.results),
	);
	/** @type {unknown[]} */
	const attempts = manifest.results;
	assert.deepEqual(
		attempts.map((attempt) => {
			assert.ok(
				typeof attempt === "object" &&
					attempt !== null &&
					"label" in attempt &&
					"case" in attempt &&
					"status" in attempt &&
					"verified" in attempt,
			);
			return [attempt.label, attempt.case, attempt.status, attempt.verified];
		}),
		[
			["before", "startup", "passed", true],
			["after", "startup", "failed", false],
			["before", "startup-bundled", "passed", true],
			["after", "startup-bundled", "failed", false],
		],
	);
});
