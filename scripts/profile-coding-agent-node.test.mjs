import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";

await test("Node profiles retain and identify managed workers across repeated runs", (t) => {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-profile-tooling-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const scripts = join(root, "scripts");
	const packageDir = join(root, "packages", "coding-agent");
	const bundle = join(packageDir, "dist", "bundle");
	const profiles = join(root, "profiles");
	mkdirSync(scripts, { recursive: true });
	mkdirSync(join(scripts, "performance"));
	mkdirSync(bundle, { recursive: true });
	writeFileSync(join(packageDir, "package.json"), '{"type":"module"}\n');
	copyFileSync(new URL("./profile-coding-agent-node.mjs", import.meta.url), join(scripts, "profile.mjs"));
	copyFileSync(new URL("./performance/terminate.mjs", import.meta.url), join(scripts, "performance", "terminate.mjs"));
	writeFileSync(
		join(bundle, "cli.js"),
		`
import { runCliLauncher } from ${JSON.stringify(new URL("../packages/coding-agent/src/cli/launcher.ts", import.meta.url).href)};
process.exitCode = await runCliLauncher(process.argv.slice(2), process.argv[1]);
`,
	);
	const worker = `
import { createInterface } from "node:readline";
function workerStartupProbe() {
	// Spend 30ms on-CPU, not 30ms wall clock: V8 samples only while this thread runs, so a preempted wall-clock loop can go unsampled.
	const start = process.threadCpuUsage();
	let used = { user: 0, system: 0 };
	while (used.user + used.system < 30_000) used = process.threadCpuUsage(start);
}
workerStartupProbe();
console.error("--- Startup Timings ---\\n  fixture: 30ms\\n------------------------");
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
	const request = JSON.parse(line);
	console.log(JSON.stringify({ type: "response", id: request.id, command: "get_state", success: true }));
});
input.on("close", () => process.disconnect?.());
`;
	writeFileSync(join(bundle, "cli-worker.js"), worker);
	writeFileSync(join(packageDir, "dist", "cli.js"), worker);
	const resolver = new URL("../packages/coding-agent/src/experimental/source-resolver.ts", import.meta.url).href;
	/** @param {readonly string[]} args */
	const run = (args) => {
		const result = spawnSync(
			process.execPath,
			[
				join(scripts, "profile.mjs"),
				"--runtime",
				"node",
				"--mode",
				"rpc",
				"--skip-build",
				"--cpu-profile",
				"--profile-dir",
				profiles,
				"--label",
				"fixture",
				...args,
			],
			{
				cwd: root,
				env: { ...process.env, NODE_OPTIONS: `--import=${resolver}` },
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
		assert.match(result.stdout, /METRIC startup_time_ms=\d+\.\d/);
		assert.match(result.stdout, /METRIC fixture_ms=30\.0/);
		return result.stdout;
	};
	/**
	 * @param {unknown} value
	 * @returns {boolean}
	 */
	const hasWorkerProbeFrame = (value) => {
		assert.ok(
			typeof value === "object" && value !== null && "nodes" in value && Array.isArray(value.nodes),
			"expected profile with nodes array",
		);
		/** @type {unknown[]} */
		const nodes = value.nodes;
		let found = false;
		for (const node of nodes) {
			assert.ok(
				typeof node === "object" && node !== null && "callFrame" in node,
				"expected profile node with callFrame",
			);
			/** @type {unknown} */
			const frame = node.callFrame;
			assert.ok(
				typeof frame === "object" &&
					frame !== null &&
					"functionName" in frame &&
					typeof frame.functionName === "string",
				"expected callFrame with functionName",
			);
			if (frame.functionName === "workerStartupProbe") {
				found = true;
			}
		}
		return found;
	};
	const outputs = [run(["--bundle", "--warmup", "1"]), run(["--bundle"]), run([])];
	const retained = readdirSync(profiles, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".cpuprofile"))
		.map((file) => {
			const path = join(profiles, file);
			/** @type {unknown} */
			const rawProfile = JSON.parse(readFileSync(path, "utf8"));
			const hasWorkerFrames = hasWorkerProbeFrame(rawProfile);
			return { path: relative(root, path).replaceAll("\\", "/"), hasWorkerFrames };
		});
	assert.equal(
		retained.filter((entry) => entry.hasWorkerFrames).length,
		4,
		"every startup retains its actual worker frames",
	);
	assert.equal(retained.length, 7, "three managed runs retain launcher and worker; unbundled retains its CLI");
	const reported = outputs.flatMap((output) =>
		Array.from(output.matchAll(/^  (launcher|worker|CLI) profile: (.+)$/gm)),
	);
	assert.equal(
		new Set(reported.map((match) => match[2])).size,
		7,
		"all retained profiles are reported without stale-path reuse",
	);
	assert.equal(
		reported.filter(([, role]) => role === "worker").length,
		3,
		"managed workers are identified as workers",
	);
	for (const [, role, path] of reported) {
		assert.ok(role !== undefined && path !== undefined, "profile line must capture role and path");
		const entry = retained.find((candidate) => candidate.path === path);
		assert.ok(entry, `reported ${role} profile exists: ${path}`);
		assert.equal(entry.hasWorkerFrames, role !== "launcher", `${role} label matches the process actually profiled`);
	}
});

await test("RPC failures close stdin, and a stalled startup is killed if EOF does not stop it", (t) => {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-profile-rpc-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const scripts = join(root, "scripts");
	const dist = join(root, "packages/coding-agent/dist");
	mkdirSync(join(scripts, "performance"), { recursive: true });
	mkdirSync(dist, { recursive: true });
	copyFileSync(new URL("./profile-coding-agent-node.mjs", import.meta.url), join(scripts, "profile.mjs"));
	copyFileSync(new URL("./performance/terminate.mjs", import.meta.url), join(scripts, "performance/terminate.mjs"));
	writeFileSync(
		join(dist, "cli.js"),
		`
const { writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const type = process.env.FIXTURE_RESPONSE;
const input = createInterface({ input: process.stdin });
input.once("line", (line) => {
	if (type === "malformed") console.log("{");
	else if (type === "failure") console.log(JSON.stringify({
		type: "response", id: JSON.parse(line).id, command: "get_state", success: false, error: "fixture rejected get_state",
	}));
	else console.log('{"event":"fixture-ready"}');
});
input.once("close", () => {
	writeFileSync(process.env.FIXTURE_EOF, String(process.pid));
	if (type === "silent") {
		const hold = setInterval(() => {}, 1000);
		setTimeout(() => clearInterval(hold), 5000).unref();
		console.log('{"event":"fixture-eof"}');
	}
});`,
	);
	const preload = join(root, "advance-clock.cjs");
	writeFileSync(
		preload,
		`
const { subscribe } = require("node:diagnostics_channel");
const { mock } = require("node:test");
mock.timers.enable({ apis: ["setTimeout"] });
subscribe("child_process", ({ process: child }) => {
	child.once("spawn", () => child.stdout.on("data", (chunk) => {
		const output = String(chunk);
		if (output.includes("fixture-ready")) setImmediate(() => mock.timers.tick(30_000));
		if (output.includes("fixture-eof")) setImmediate(() => mock.timers.tick(1_000));
	}));
});`,
	);
	for (const [response, diagnostic] of /** @type {const} */ ([
		["malformed", /Invalid RPC JSON/],
		["failure", /fixture rejected get_state/],
		["silent", /Timed out waiting for RPC get_state response/],
	])) {
		const eof = join(root, `${response}-eof`);
		const result = spawnSync(
			process.execPath,
			[
				"--require",
				preload,
				join(scripts, "profile.mjs"),
				"--runtime",
				"node",
				"--mode",
				"rpc",
				"--skip-build",
				"--profile-dir",
				join(root, "profiles"),
			],
			{ env: { ...process.env, FIXTURE_RESPONSE: response, FIXTURE_EOF: eof }, encoding: "utf8", timeout: 10_000 },
		);
		assert.ifError(result.error);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, diagnostic);
		const pid = Number(readFileSync(eof, "utf8"));
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	}
});
