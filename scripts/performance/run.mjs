import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { cpus, homedir, loadavg, release, tmpdir, totalmem } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { detached, terminate } from "./terminate.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
	options: {
		repo: { type: "string" },
		before: { type: "string" },
		after: { type: "string" },
		out: { type: "string" },
		groups: { type: "string" },
		repeat: { type: "string", default: "3" },
		"artifact-repo": { type: "string" },
		smoke: { type: "boolean" },
		list: { type: "boolean" },
		help: { type: "boolean" },
	},
});
if (values.help === true) {
	console.log(`node scripts/performance/run.mjs --repo ROOT --groups GROUPS --out NEW_DIRECTORY [--repeat 3] [--smoke]
node scripts/performance/run.mjs --before ROOT --after ROOT --groups GROUPS --out NEW_DIRECTORY
--list lists cases/inputs without executing. Groups or individual case names are comma-separated.
Every case runs serially in a fresh process; before/after order alternates between repeats.
--artifact-repo ROOT fixes one payload for pack/Nix and the scan cwd for Biome comparisons.
Build, pack, nix-pack, startup, env-daemon, env-scan and biome are explicit opt-in groups.`);
	process.exit(0);
}
const repeats = Number(values.repeat);
assert.ok(Number.isSafeInteger(repeats) && repeats > 0, "--repeat must be a positive integer");
const smoke = values.smoke ?? false;
/** @typedef {{group:string, name:string, fixture:string, args:string[], env:Record<string,string>}} Benchmark */
/** @type {Benchmark[]} */
const cases = [];
/** @param {string} group @param {string} name @param {string} fixture @param {string[]} args @param {Record<string,string>} env */
function add(group, name, fixture, args = [], env = {}) {
	cases.push({ group, name, fixture, args, env });
}
const samples = smoke ? "1" : "7";
for (const mode of ["read-head", "read-page", "read-limit", "read-json", "grep-context"]) {
	const size = mode === "read-json" ? "8" : "32";
	add("tools", mode, "tools.mjs", [mode, smoke ? "0.01" : size, samples]);
}
for (const mode of ["exact", "fuzzy", "diff"]) {
	add("tools", `edit-${mode}`, "cpu.mjs", ["edit", smoke ? "0.01" : "8", smoke ? "2" : "32", samples, mode]);
}
for (const limit of [4718592, 50000]) {
	add("images", `image-${limit}`, "cpu.mjs", [
		"image",
		smoke ? "40" : "1600",
		smoke ? "30" : "1000",
		samples,
		"inprocess",
		String(limit),
	]);
}
add("ai", "ai-common", "ai.mjs", [
	smoke ? "--smoke" : "--iterations=3",
	`--samples=${samples}`,
	"--cases=repair,tools,transform,estimate,validate,agent",
]);
add("ai", "ai-queue-control", "ai.mjs", [
	smoke ? "--smoke" : "--iterations=1",
	`--samples=${samples}`,
	"--cases=queue",
]);
for (const [name, messages, bytes, burst] of /** @type {const} */ ([
	["cached", 3000, 1024, 1],
	["burst-1000", 20, 128, 1000],
])) {
	add("ai", `codex-${name}`, "codex.mjs", [
		`--messages=${smoke ? 4 : messages}`,
		`--bytes=${smoke ? 128 : bytes}`,
		`--burst=${smoke ? 4 : burst}`,
		`--samples=${samples}`,
		...(smoke ? ["--smoke"] : []),
	]);
}
for (const scenario of ["stream", "wrap", "preview", "editor", "input", "tree", "mermaid", "primitives"]) {
	const fullRuns = scenario === "tree" ? "5" : "40";
	add("tui", `tui-${scenario}`, "tui.ts", [scenario], {
		N: smoke ? "2" : fullRuns,
		SIZE: smoke ? "80" : "16000",
		DEPTH: smoke ? "10" : "1000",
		LEAVES: smoke ? "3" : "1000",
	});
}
add("tui", "mermaid-65536", "tui.ts", ["mermaid"], { N: smoke ? "2" : "40", SIZE: smoke ? "80" : "65536" });
for (const size of smoke ? [4096] : [1048576, 8388608]) {
	add("bridges", `sse-${size}`, "bridges.mjs", [
		"sse",
		`--size=${size}`,
		`--repeat=${samples}`,
		...(smoke ? ["--smoke"] : []),
	]);
}
for (const mode of ["metadata", "sandbox", "json", "http-error"]) {
	const sizeArgs = mode === "http-error" ? ["--size=8388608"] : [];
	add("bridges", `bridge-${mode}`, "bridges.mjs", [mode, `--repeat=${samples}`, ...(smoke ? ["--smoke"] : sizeArgs)]);
}
for (const count of smoke ? [20] : [10000, 100000]) {
	for (const mode of ["projection", "name", "branch", "boundary", "context"]) {
		add("sessions", `sessions-${mode}-${count}`, "sessions.mts", [mode, ...(smoke ? ["--smoke"] : [])], {
			SESSION_ENTRIES: String(count),
			SESSION_ITERATIONS: smoke ? "1" : "15",
		});
	}
}
for (const mode of ["fork", "list", "working", "split"]) {
	add("sessions", `sessions-${mode}`, "sessions.mts", [mode, ...(smoke ? ["--smoke"] : [])], {
		SESSION_ENTRIES: smoke ? "20" : "10000",
		SESSION_ITERATIONS: smoke ? "1" : "7",
	});
}
add("durable", "history", "durable-history.ts", [smoke ? "32" : "1024,8192,65536", smoke ? "2" : "1000"]);
add("durable", "node-longline", "durable-lines.ts", [smoke ? "1" : "1024,4096,16384", samples]);
for (const size of smoke ? [1] : [1, 1024]) {
	add("durable", `sqlite-${size}`, "durable-storage.ts", [String(size), smoke ? "2" : "30"]);
}
add("env-client", "env-small", "env-client.mjs", ["probe", smoke ? "1" : "1000", "3"]);
add("env-client", "env-tail", "env-client.mjs", ["probe", smoke ? "1" : "50", smoke ? "1025" : "524289"]);
add("env-client", "env-list", "env-client.mjs", ["list", samples, smoke ? "20" : "50000"]);
for (const size of smoke ? [1024] : [1048576, 4194304, 16777216]) {
	add("env-client", `env-longline-${size}`, "env-client.mjs", ["longline", samples, String(size)]);
	const fileCount = size === 16777216 ? "10000" : "1000";
	add("env-daemon", `env-daemon-${size}`, "env-daemon.mjs", [
		smoke ? "1" : "5",
		String(size),
		smoke ? "3" : fileCount,
	]);
}
add("env-scan", "env-scan", "env-scan.mjs", [smoke ? "10" : "1000000", smoke ? "1" : "5"]);
add("env-scan", "env-frame-control", "env-scan.mjs", ["frames", smoke ? "1024" : "524288", smoke ? "2" : "1000"]);
add("evals", "eval-report", "eval-report.mjs", [
	"--runs",
	samples,
	"--sizes",
	smoke ? "2" : "100,1000,10000",
	"--report-mib",
	smoke ? "0" : "0,1,10",
]);
add("evals", "eval-persistence", "eval-persistence.mjs", [
	"--runs",
	smoke ? "1" : "3",
	"--warmup",
	smoke ? "0" : "1",
	"--pairs",
	smoke ? "2" : "100,1000",
]);
add("background", "background-monitor", "background.mjs", [smoke ? "3" : "1000", smoke ? "1" : "9", smoke ? "0" : "2"]);
for (const owner of ["tool", "executor"]) {
	for (const sink of ["normal", "slow"]) {
		add("bash", `bash-${owner}-${sink}`, "bash.mjs", [sink, smoke ? "0.125" : "64", owner]);
	}
}
add("pack", "pack", "artifacts.mjs", ["pack"]);
add("nix-pack", "nix-pack", "nix-pack.mjs");
add("build", "build", "artifacts.mjs", ["build"]);
add("startup", "startup", "startup.mjs", [
	"{repo}/packages/coding-agent/dist/cli.js",
	smoke ? "1" : "9",
	smoke ? "0" : "2",
	"isolated",
]);
add("biome", "biome-native", "biome.mjs", ["native"]);
add("biome", "biome-fallback", "biome.mjs", ["fallback"]);

add("qualification", "ai-common-controls", "ai.mjs", [
	smoke ? "--smoke" : "--iterations=3",
	`--samples=${samples}`,
	"--cases=transform,estimate,validate",
]);
add("qualification", "history-current-65536", "durable-history.ts", [
	smoke ? "32" : "65536",
	smoke ? "2" : "1000",
	"--current-only",
]);
for (const [name, mode, size, smokeSize, runs] of /** @type {const} */ ([
	["ls-10000", "ls", "10000", "20", "7"],
	["resources-250", "resources", "250", "3", "7"],
	["background-1000", "background", "1000", "3", "7"],
	["spill-64mib", "spill", "64", "0.125", "3"],
])) {
	add("qualification", name, "tools.mjs", [mode, smoke ? smokeSize : size, smoke ? "1" : runs]);
}
add("qualification", "startup-bundled", "startup.mjs", [
	"{repo}/packages/coding-agent/dist/bundle/cli.js",
	smoke ? "1" : "9",
	smoke ? "0" : "2",
	"isolated",
]);
add(
	"qualification",
	"env-daemon-controls-16777216",
	"env-daemon.mjs",
	[smoke ? "1" : "5", smoke ? "1024" : "16777216", smoke ? "3" : "10000"],
	{ PI_PERF_DAEMON_CONTROLS: "1" },
);

const selected = new Set(values.groups?.split(",") ?? []);
const available = new Set(cases.flatMap((c) => [c.group, c.name]));
for (const name of selected) {
	assert.ok(available.has(name), `Unknown group/case: ${name}`);
}
const chosen = cases.filter((c) =>
	selected.size === 0 ? values.list === true : selected.has(c.group) || selected.has(c.name),
);
assert.ok(chosen.length > 0, "Select --groups (or use --list)");
if (values.list === true) {
	console.log(JSON.stringify(chosen, null, 2));
	process.exit(0);
}
assert.ok(values.out !== undefined && values.out.length > 0, "--out must name a new output directory");
const usage = "Use --repo or both --before and --after";
/** @type {[string,string][]} */
const roots = [];
if (values.repo !== undefined && values.repo.length > 0) {
	assert.ok((values.before ?? "") === "" && (values.after ?? "") === "", usage);
	roots.push(["repo", resolve(values.repo)]);
} else {
	assert.ok(
		values.before !== undefined && values.before !== "" && values.after !== undefined && values.after !== "",
		usage,
	);
	roots.push(["before", resolve(values.before)], ["after", resolve(values.after)]);
}
const artifactRepo =
	values["artifact-repo"] === undefined || values["artifact-repo"] === ""
		? undefined
		: resolve(values["artifact-repo"]);
assert.ok(
	roots.length === 1 || !chosen.some((benchmark) => benchmark.group === "biome") || artifactRepo !== undefined,
	"Paired Biome runs require --artifact-repo for one fixed scan payload",
);
const out = resolve(values.out);
assert.ok(!existsSync(out), "Output already exists; preserve evidence and use a new directory");
/** @param {string | Buffer} value */
const hash = (value) => createHash("sha256").update(value).digest("hex");
/** @param {string} root @param {(name:string) => boolean} include */
function hashes(root, include) {
	/** @type {Record<string,string>} */
	const result = {};
	/** @param {string} path */
	function visit(path) {
		for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(path, entry.name);
			if (entry.isDirectory()) {
				if (!["node_modules", ".git", ".pi", ".artifacts", ".eval", "target", "dist"].includes(entry.name)) {
					visit(full);
				}
			} else if (entry.isFile()) {
				const name = relative(root, full);
				if (include(name)) {
					result[name] = hash(readFileSync(full));
				}
			}
		}
	}
	visit(root);
	return result;
}
/** @param {string} root */
function sourceIdentity(root) {
	const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
	const sourceHashes = hashes(
		root,
		(path) =>
			/^(packages|apps)\/[^/]+\/(src|daemon\/src)\//.test(path) ||
			/^(scripts\/(?!performance\/).*\.(mjs|ts)|[^/]*lock[^/]*|tsconfig[^/]*|packages\/[^/]+\/package\.json|packages\/env\/daemon\/(Cargo\.(toml|lock)|rust-toolchain\.toml))$/.test(
				path,
			) ||
			/^packages\/coding-agent\/test\/(suite\/harness\.ts|utilities\.ts|model-runtime-test-utils\.ts)$/.test(path),
	);
	return { revision, sourceSha256: hash(JSON.stringify(sourceHashes)), sourceHashes };
}
const identities = Object.fromEntries(roots.map(([label, root]) => [label, sourceIdentity(root)]));
const SOURCE_CHANGED = "Measured source changed; discard this comparison";
const fixtureHashes = hashes(directory, () => true);
const npmScratch = mkdtempSync(join(tmpdir(), "pi-perf-npm-"));
let npmVersion;
try {
	const toolEnv = {
		PATH: process.env["PATH"],
		HOME: npmScratch,
		npm_config_userconfig: join(npmScratch, "user-npmrc"),
		npm_config_globalconfig: join(npmScratch, "global-npmrc"),
	};
	npmVersion = execFileSync("npm", ["--version"], {
		env: toolEnv,
		encoding: "utf8",
	}).trim();
} finally {
	rmSync(npmScratch, { recursive: true, force: true });
}
mkdirSync(out, { recursive: true });
/** @typedef {{case:string, label:string, trial:number, load:number[], log:string, status:string, verified:boolean, command:string[], cwd:string, records:unknown[], elapsedMs?:number, code?:number|string|null, error?:string}} Attempt */
/** @type {Attempt[]} */
const results = [];
const manifest = {
	schemaVersion: 2,
	smoke,
	repeats,
	environment: {
		node: process.version,
		npm: npmVersion,
		platform: process.platform,
		arch: process.arch,
		osRelease: release(),
		cpu: cpus()[0]?.model,
		cpuCount: cpus().length,
		memoryBytes: totalmem(),
	},
	identities,
	fixtureHashes,
	cases: chosen,
	results,
};
function saveManifest() {
	const path = join(out, "manifest.json");
	writeFileSync(`${path}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
	renameSync(`${path}.tmp`, path);
}
/** @type {Map<string,unknown[]>} */
const witnesses = new Map();

/** @param {string} scratch */
function redactor(scratch) {
	/** @type {[string,string][]} */
	const replacements = roots.map(([, path]) => [path, "<repo>"]);
	replacements.push([scratch, "<scratch>"], [directory, "<harness>"]);
	if (artifactRepo !== undefined) {
		replacements.push([artifactRepo, "<payload>"]);
	}
	replacements.sort((a, b) => b[0].length - a[0].length);
	return /** @param {string} input */ (input) =>
		replacements.reduce((text, [path, marker]) => text.replaceAll(path, marker), input);
}

/** @param {string} output @param {unknown[]} records */
function collect(output, records) {
	for (const line of output.split("\n")) {
		try {
			records.push(JSON.parse(line));
		} catch {
			// Human-readable product output is preserved in the log, not treated as a record.
		}
	}
}

/** @param {import("node:stream").Readable} stream @param {Attempt} attempt @param {ReturnType<typeof redactor>} redact @param {boolean} stdout */
function capture(stream, attempt, redact, stdout) {
	let pending = "";
	/** @param {boolean} final */
	function flush(final) {
		const end = final ? pending.length : pending.lastIndexOf("\n") + 1;
		if (end === 0) {
			return;
		}
		const output = redact(pending.slice(0, end));
		pending = pending.slice(end);
		appendFileSync(join(out, attempt.log), output);
		if (stdout) {
			collect(output, attempt.records);
		}
	}
	stream.setEncoding("utf8");
	stream.on(
		"data",
		/** @param {string} chunk */ (chunk) => {
			pending += chunk;
			flush(false);
		},
	);
	stream.on("end", () => flush(true));
}

/** @typedef {{interrupted?: NodeJS.Signals}} RunState */
/** @param {Parameters<typeof terminate>[0]} child @param {RunState} state @returns {Promise<number|string|null>} */
function waitForClose(child, state) {
	return new Promise((done, fail) => {
		// Let the startup fixture drain its own detached CLI group before forcing the fixture down.
		/** @type {NodeJS.Timeout | undefined} */
		let force;
		/** @param {NodeJS.Signals} signal */
		function stop(signal) {
			if (state.interrupted === undefined) {
				Object.assign(state, { interrupted: signal });
			}
			terminate(child, "SIGTERM");
			force ??= setTimeout(terminate, 2_000, child, "SIGKILL");
		}
		process.on("SIGINT", stop);
		process.on("SIGTERM", stop);
		/** @type {Error | undefined} */
		let failure;
		child.once("error", (error) => {
			failure = error;
		});
		child.once("close", (status, signal) => {
			clearTimeout(force);
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
			// A descendant can ignore SIGTERM and close both inherited pipes before the grace period ends.
			if (state.interrupted !== undefined && detached) {
				terminate(child, "SIGKILL");
			}
			if (failure !== undefined) {
				fail(failure);
			} else {
				done(state.interrupted ?? signal ?? status);
			}
		});
	});
}

/** @param {Benchmark} benchmark @param {Attempt} attempt */
function verify(benchmark, attempt) {
	const proof = attempt.records.flatMap((record) => {
		if (typeof record !== "object" || record === null || !("verification" in record)) {
			return [];
		}
		return [record.verification].filter(Boolean);
	});
	const { name } = benchmark;
	assert.equal(attempt.code, 0, `${name} failed; see ${attempt.log}`);
	assert.ok(proof.length > 0, `${name} emitted no output witness`);
	// Build source changes legitimately change dist; pack comparisons must use --artifact-repo for one payload.
	if (benchmark.group === "build" || (benchmark.group === "pack" && artifactRepo === undefined)) {
		return;
	}
	const previous = witnesses.get(name);
	if (previous === undefined) {
		witnesses.set(name, proof);
	} else {
		assert.ok(isDeepStrictEqual(proof, previous), `${name}: input/output witnesses changed`);
	}
}

/** @param {Benchmark} benchmark @param {string} root @param {string} scratch */
function environment(benchmark, root, scratch) {
	// Deliberate allowlist: no auth/provider variables, NODE_OPTIONS, shell startup hooks or user configuration.
	return {
		PATH: process.env["PATH"],
		HOME: join(scratch, "home"),
		TMPDIR: join(scratch, "tmp"),
		TMP: join(scratch, "tmp"),
		TEMP: join(scratch, "tmp"),
		PI_CODING_AGENT_DIR: join(scratch, "agent"),
		PI_PERF_REPO: root,
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
		PERF_SMOKE: smoke ? "1" : "0",
		PI_PERF_ARTIFACT_REPO: artifactRepo ?? root,
		PI_PERF_CARGO_HOME: process.env["CARGO_HOME"] ?? join(homedir(), ".cargo"),
		PI_PERF_RUSTUP_HOME: process.env["RUSTUP_HOME"] ?? join(homedir(), ".rustup"),
		npm_execpath: process.env["npm_execpath"],
		npm_config_userconfig: join(scratch, "home", ".npmrc"),
		npm_config_globalconfig: join(scratch, "home", "global-npmrc"),
		npm_config_offline: "true",
		npm_config_ignore_scripts: "true",
		PI_ENV_DAEMON: join(root, "packages/env/daemon/target/release/pi-env"),
		...benchmark.env,
	};
}

/** @param {Benchmark} benchmark @param {number} trial @param {[string,string]} source */
async function run(benchmark, trial, [label, root]) {
	const scratch = mkdtempSync(join(tmpdir(), "pi-perf-"));
	/** @type {RunState} */
	const state = {};
	try {
		for (const child of ["home", "tmp", "agent"]) {
			mkdirSync(join(scratch, child));
		}
		const env = environment(benchmark, root, scratch);
		const args = [
			"--expose-gc",
			"--import",
			join(root, "packages/coding-agent/src/experimental/source-resolver.ts"),
			"--import",
			join(directory, "source-hook.mjs"),
			join(directory, "fixtures", benchmark.fixture),
			...benchmark.args.map((a) => a.replaceAll("{repo}", root)),
		];
		const log = `${benchmark.name}-${label}-${trial}.log`;
		const redact = redactor(scratch);
		const load = loadavg();
		/** @type {Attempt} */
		const attempt = {
			case: benchmark.name,
			label,
			trial,
			load,
			log,
			status: "running",
			verified: false,
			command: ["node", ...args.map(redact)],
			cwd: "<repo>",
			records: [],
		};
		let started;
		try {
			writeFileSync(join(out, log), "", { flag: "wx" });
			manifest.results.push(attempt);
			saveManifest();
			started = performance.now();
			const child = spawn(process.execPath, args, { cwd: root, env, detached, stdio: ["ignore", "pipe", "pipe"] });
			capture(child.stdout, attempt, redact, true);
			capture(child.stderr, attempt, redact, false);
			const code = await waitForClose(child, state);
			attempt.elapsedMs = performance.now() - started;
			attempt.code = code;
			attempt.status = "verifying";
			saveManifest();
			verify(benchmark, attempt);
			attempt.verified = true;
			attempt.status = "passed";
			saveManifest();
			console.log(`${benchmark.name} ${label} ${trial}: passed`);
		} catch (error) {
			attempt.status = "failed";
			attempt.elapsedMs ??= started === undefined ? 0 : performance.now() - started;
			attempt.error = redact(error instanceof Error ? (error.stack ?? String(error)) : String(error));
			appendFileSync(join(out, log), `${attempt.error}\n`);
			saveManifest();
			if (state.interrupted !== undefined) {
				process.exitCode = state.interrupted === "SIGINT" ? 130 : 143;
				return false;
			}
			throw error;
		}
		return true;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** @param {Benchmark} benchmark */
async function runTrials(benchmark) {
	for (let trial = 0; trial < (smoke ? 1 : repeats); trial++) {
		const order = trial % 2 !== 0 ? [...roots].reverse() : roots;
		for (const source of order) {
			if (!(await run(benchmark, trial, source))) {
				return false;
			}
		}
	}
	return true;
}
try {
	for (const benchmark of chosen) {
		if (!(await runTrials(benchmark))) {
			break;
		}
	}
} finally {
	// Hash outside the trial loop: repeated full-tree reads disturb the caches and scale with sample count.
	const changed = new Set(
		roots
			.filter(([label, root]) => sourceIdentity(root).sourceSha256 !== identities[label]?.sourceSha256)
			.map(([label]) => label),
	);
	if (changed.size > 0) {
		for (const attempt of manifest.results) {
			if (!changed.has(attempt.label)) {
				continue;
			}
			attempt.status = "failed";
			attempt.verified = false;
			attempt.error ??= SOURCE_CHANGED;
			appendFileSync(join(out, attempt.log), `${SOURCE_CHANGED}\n`);
		}
		saveManifest();
		console.error(`${SOURCE_CHANGED} (${[...changed].join(", ")})`);
		process.exitCode ||= 1;
	}
}
if (process.exitCode === undefined || process.exitCode === 0) {
	console.log(
		`Saved ${manifest.results.length} serial fresh-process cases; smoke timings are not performance evidence.`,
	);
}
