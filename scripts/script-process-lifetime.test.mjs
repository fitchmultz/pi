import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/** @param {import("node:test").TestContext} t */
function fixtureDirectory(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-script-lifetime-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

await test(
	"a single-platform binary build creates only that platform's output directory",
	{
		skip: process.platform === "win32",
	},
	(t) => {
		const root = fixtureDirectory(t);
		const scripts = join(root, "scripts");
		const out = join(root, "binaries with spaces");
		mkdirSync(scripts);
		mkdirSync(join(root, "packages/coding-agent"), { recursive: true });
		copyFileSync(new URL("./build-binaries.sh", import.meta.url), join(scripts, "build-binaries.sh"));
		// Stop at Bun: the platform directory must already exist when compilation starts.
		writeFileSync(join(root, "bun"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
		const result = spawnSync(
			"bash",
			[
				join(scripts, "build-binaries.sh"),
				"--skip-install",
				"--skip-build",
				"--platform",
				"darwin-arm64",
				"--out",
				out,
			],
			{
				env: { ...process.env, PATH: `${root}${delimiter}${process.env["PATH"] ?? ""}` },
				encoding: "utf8",
				timeout: 10_000,
			},
		);
		assert.ifError(result.error);
		assert.equal(result.status, 42, result.stderr);
		assert.deepEqual(readdirSync(out), ["darwin-arm64"]);
	},
);

await test("package-install checks keep shared artifacts until an errored worker exits", (t) => {
	const root = fixtureDirectory(t);
	const script = join(root, "check-package-install.mjs");
	copyFileSync(new URL("./check-package-install.mjs", import.meta.url), script);
	writeFileSync(
		join(root, "local-package-install.mjs"),
		`
export const installConsumer = () => {}, packageConsumerDirectoryName = (name) => name, smokeTestNpmConsumer = () => {};`,
	);
	writeFileSync(
		join(root, "coding-agent-smoke.mjs"),
		`export const codingAgentName = null, smokeTestCodingAgent = null;`,
	);
	writeFileSync(
		join(root, "package-artifacts.mjs"),
		`
import { parentPort } from "node:worker_threads";
export function produceArtifactSet({ outDir }) { return { manifestPath: outDir, packages: [{ name: "fixture" }] }; }
export function readArtifactSet() { parentPort.once("message", () => process.exit(1)); }`,
	);
	const preload = join(root, "worker-exit.cjs");
	const receipt = join(root, "exit");
	writeFileSync(
		preload,
		`
const { readdirSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { isMainThread, Worker } = require("node:worker_threads");
const emit = Worker.prototype.emit;
if (isMainThread) Worker.prototype.emit = function (event, ...args) {
	if (event === "online") {
		emit.call(this, "error", new Error("fixture worker failed"));
		setImmediate(() => {
			writeFileSync(${JSON.stringify(receipt)}, String(readdirSync(tmpdir()).some((name) => name.startsWith("pi-package-install-"))));
			this.postMessage("exit");
		});
	}
	return emit.call(this, event, ...args);
};`,
	);
	const result = spawnSync(process.execPath, ["--require", preload, script], {
		env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
		encoding: "utf8",
		timeout: 10_000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /fixture worker failed/);
	assert.equal(readFileSync(receipt, "utf8"), "true");
	assert.ok(readdirSync(root).every((name) => !name.startsWith("pi-package-install-")));
});

await test(
	"codemode smoke escalates a timeout and leaves the fixture intact until the process closes",
	{
		skip: process.platform === "win32",
	},
	(t) => {
		const root = fixtureDirectory(t);
		const binary = join(root, "smoke.js");
		writeFileSync(
			binary,
			`
process.on("SIGTERM", () => console.log("fixture-term"));
console.log("fixture-ready");
setTimeout(() => {}, 5000);`,
		);
		const preload = join(root, "smoke-timeout.cjs");
		const receipt = join(root, "closed");
		writeFileSync(
			preload,
			`
const { subscribe } = require("node:diagnostics_channel");
const { existsSync, readdirSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { mock } = require("node:test");
mock.timers.enable({ apis: ["setTimeout"] });
subscribe("child_process", ({ process: child }) => {
	child.once("spawn", () => child.stdout.on("data", (chunk) => {
		const output = String(chunk);
		if (output.includes("fixture-ready")) setImmediate(() => mock.timers.tick(30_000));
		if (output.includes("fixture-term")) setImmediate(() => mock.timers.tick(1_000));
	}));
	child.prependOnceListener("close", (code, signal) => {
		const scratch = readdirSync(tmpdir()).find((name) => name.startsWith("pi-codemode-binary-smoke-"));
		const hasModels = scratch !== undefined && existsSync(join(tmpdir(), scratch, "models.json"));
		writeFileSync(${JSON.stringify(receipt)}, String(signal) + ":" + hasModels);
	});
});`,
		);
		const script = fileURLToPath(new URL("./smoke-test-codemode-binary.mjs", import.meta.url));
		const result = spawnSync(process.execPath, ["--require", preload, script, binary], {
			env: { ...process.env, TMPDIR: root },
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.ifError(result.error);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /Smoke test timed out after 30000 ms/);
		assert.equal(readFileSync(receipt, "utf8"), "SIGKILL:true");
		assert.ok(readdirSync(root).every((name) => !name.startsWith("pi-codemode-binary-smoke-")));
	},
);
