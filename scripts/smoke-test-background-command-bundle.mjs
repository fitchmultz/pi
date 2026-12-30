#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { detached, terminate } from "./performance/terminate.mjs";

const usage = `Usage: node scripts/smoke-test-background-command-bundle.mjs [cli.js]

Starts a held background job through the bundled CLI using an isolated faux provider,
then verifies that its worker finishes after the CLI exits. Requires built workspaces.

Example: node scripts/smoke-test-background-command-bundle.mjs packages/coding-agent/dist/bundle/cli.js
Exit codes: 0 passed/help; 1 failed or invalid arguments.
`;
/** @param {string} value */
const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;

/** @param {number} pid */
async function waitForWorker(pid) {
	for (let i = 0; i < 250; i++) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ESRCH") {
				return true;
			}
			throw error;
		}
		await delay(20);
	}
	return false;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
	return typeof value === "object" && value !== null;
}

/** @param {string} stdout @param {boolean} interrupted */
function workerReceipt(stdout, interrupted) {
	// Record the worker before parsing any later line: a timeout may truncate the final event.
	const lines = stdout.split("\n");
	for (const [index, line] of lines.entries()) {
		if (line.trim() === "") {
			continue;
		}
		/** @type {unknown} */
		let event;
		try {
			event = JSON.parse(line);
		} catch (error) {
			if (interrupted && index === lines.length - 1) {
				break;
			}
			throw error;
		}
		if (
			!isObject(event) ||
			event["type"] !== "tool_execution_end" ||
			event["toolName"] !== "background_command" ||
			event["isError"] === true
		) {
			continue;
		}
		assert.ok(isObject(event["result"]) && isObject(event["result"]["details"]), "Expected worker PID");
		const { pid, logFile } = event["result"]["details"];
		assert.ok(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0, "Expected worker PID");
		return { pid, logFile };
	}
	return;
}

/**
 * @param {unknown} logFile
 * @param {string} tmpRoot
 */
function checkedLog(logFile, tmpRoot) {
	assert.ok(
		typeof logFile === "string" && logFile.startsWith(join(tmpRoot, "pi-background-commands-")),
		`Expected --no-session logFile inside isolated TMPDIR (${tmpRoot}), got: ${String(logFile)}`,
	);
	return logFile;
}

/** @param {string} stateFile */
async function workerStatus(stateFile) {
	/** @type {unknown} */
	const state = JSON.parse(await readFile(stateFile, "utf8"));
	assert.ok(isObject(state));
	return state["status"];
}

/** @param {string} stateFile */
async function finalStatus(stateFile) {
	let status;
	for (let i = 0; i < 250; i++) {
		status = await workerStatus(stateFile);
		if (status !== "running") {
			return status;
		}
		await delay(20);
	}
	return status;
}

/**
 * @param {string} logFile
 * @param {string} release
 * @param {string} marker
 */
async function finishWorker(logFile, release, marker) {
	const stateFile = join(dirname(logFile), "control", "state.json");
	assert.equal(await workerStatus(stateFile), "running");
	await writeFile(release, "go");
	assert.equal(await finalStatus(stateFile), "succeeded");
	assert.ok((await readFile(logFile, "utf8")) === `${marker}\n`);
}

/**
 * @param {number | undefined} pid
 * @param {string} root
 * @param {string} release
 */
async function cleanupWorker(pid, root, release) {
	await writeFile(release, "go");
	if (pid !== undefined && !(await waitForWorker(pid))) {
		try {
			process.kill(pid, "SIGKILL");
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
				throw error;
			}
		}
		if (!(await waitForWorker(pid))) {
			throw new Error(`Worker ${pid} still alive; keeping ${root}`);
		}
		await rm(root, { recursive: true, force: true });
		throw new Error(`Background worker ${pid} did not exit in time`);
	}
	await rm(root, { recursive: true, force: true });
}

/**
 * @typedef {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable>} Cli
 * @param {Cli} child
 * @param {() => void} stop
 */
async function collectOutput(child, stop) {
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += String(chunk);
	});
	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});
	/** @type {{failure?: Error}} */
	const result = {};
	/** @type {number | null} */
	const exitCode = await new Promise((resolveExit) => {
		const timer = setTimeout(stop, 30_000);
		child.once("error", (error) => {
			result.failure = error;
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolveExit(code);
		});
	});
	return { stdout, stderr, exitCode, failure: result.failure };
}

async function main() {
	if (process.argv.slice(2).some((argument) => argument === "--help" || argument === "-h")) {
		process.stdout.write(usage);
		return;
	}
	if (process.argv.length > 3 || process.argv[2]?.startsWith("-") === true) {
		throw new Error(usage);
	}
	const cli = resolve(process.argv[2] ?? "packages/coding-agent/dist/bundle/cli.js");
	const root = await mkdtemp(join(await realpath(tmpdir()), "pi-background-bundle-"));
	const tmpRoot = join(root, "tmp");
	const release = join(root, "release");
	const marker = "BUNDLED_BACKGROUND_WORKER_SURVIVED";
	const command = `${quote(process.execPath)} -e ${quote(`const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { console.log(${JSON.stringify(marker)}); clearInterval(timer); } }, 20);`)}`;
	let job;
	/** @type {Cli | undefined} */
	let child;
	/** @type {{interrupted?: Error}} */
	const state = {};
	function checkInterrupted() {
		if (state.interrupted) {
			throw state.interrupted;
		}
	}
	/** @param {NodeJS.Signals} [signal] */
	const stop = (signal) => {
		state.interrupted ??= new Error(
			signal !== undefined ? `Bundled smoke interrupted by ${signal}` : "Bundled CLI timed out",
		);
		if (child) {
			terminate(child, "SIGKILL");
		}
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	try {
		await mkdir(tmpRoot);
		const extension = join(root, "faux.mjs");
		await writeFile(
			extension,
			`
import { registerFauxProvider, getApiProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(new URL("../packages/ai/dist/compat.js", import.meta.url).href)};
export default function (pi) {
  const faux = registerFauxProvider({ provider: "background-smoke", api: "background-smoke", models: [{ id: "background-smoke" }] });
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: ${JSON.stringify(command)}, timeout: 30 }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Background job launched"),
  ]);
  pi.registerProvider(model.provider, {
    api: faux.api, baseUrl: model.baseUrl, apiKey: "faux-key",
    streamSimple: getApiProvider(faux.api).streamSimple,
    models: [{ id: model.id, name: model.name, input: model.input, reasoning: false,
      cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
  });
}
`,
		);
		checkInterrupted();
		child = spawn(
			process.execPath,
			[
				cli,
				"--provider",
				"background-smoke",
				"--model",
				"background-smoke",
				"--mode",
				"json",
				"--tools",
				"background_command",
				"--no-session",
				"--offline",
				"--no-context-files",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--no-extensions",
				"-e",
				"builtin:background-command",
				"-e",
				extension,
				"Start the held job",
			],
			{
				cwd: root,
				env: {
					...process.env,
					BASH_ENV: undefined,
					ENV: undefined,
					HOME: root,
					TMPDIR: tmpRoot,
					TMP: tmpRoot,
					TEMP: tmpRoot,
					PI_CODING_AGENT_DIR: root,
					PI_PACKAGE_DIR: resolve(dirname(cli), "../.."),
					PI_OFFLINE: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
				detached,
			},
		);
		const { stdout, stderr, exitCode, failure } = await collectOutput(child, stop);
		child = undefined;
		job = workerReceipt(stdout, state.interrupted !== undefined);
		checkInterrupted();
		const logFile = job && checkedLog(job.logFile, tmpRoot);
		if (failure) {
			throw failure;
		}
		assert.equal(exitCode, 0, `CLI failed: ${stderr.slice(-8192)}\n${stdout.slice(-8192)}`);
		assert.ok(logFile !== undefined, `No successful background start: ${stdout.slice(-8192)}`);
		await finishWorker(logFile, release, marker);
	} finally {
		try {
			await cleanupWorker(job?.pid, root, release);
		} finally {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
		}
	}
	checkInterrupted();
	console.log(
		"PASS: dist/bundle/cli.js launched its shipped worker; the job finished after CLI exit with intact raw output.",
	);
}

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
