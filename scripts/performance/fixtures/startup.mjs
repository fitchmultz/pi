import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { sha256, witness } from "../proof.mjs";
import { detached, terminate } from "../terminate.mjs";

// Profiles deliberately use Node's default PID-specific filenames. The launcher forwards execArgv
// to its worker, so an explicit --cpu-prof-name would let the launcher overwrite the worker profile.
const [entryArg, runsArg = "9", warmupArg = "2", variant = "isolated", profileArg, cwdArg] = process.argv.slice(2);
const repo = process.env["PI_PERF_REPO"];
if (repo === undefined) {
	throw new Error("Missing PI_PERF_REPO");
}
if (entryArg === undefined || entryArg === "") {
	throw new Error("CLI entry path is required");
}
const entry = resolve(entryArg),
	runs = Number(runsArg),
	warmup = Number(warmupArg);
for (const name of ["packages/coding-agent/dist/cli.js", "packages/coding-agent/dist/bundle/cli.js"]) {
	const path = join(repo, name);
	if (existsSync(path)) {
		console.log(JSON.stringify({ sourceArtifact: { name, sha256: sha256(readFileSync(path)) } }));
	}
}
if (!Number.isInteger(runs) || runs < 1 || !Number.isInteger(warmup) || warmup < 0) {
	throw new Error("invalid run count");
}
if (variant !== "isolated") {
	throw new Error("only isolated startup is portable; configured extension startup needs separate private evidence");
}
const profileDir =
	profileArg !== undefined && profileArg !== "" && profileArg !== "-" ? resolve(profileArg) : undefined;
const cwd = cwdArg !== undefined && cwdArg !== "" ? resolve(cwdArg) : process.env["HOME"];
if (profileDir !== undefined) {
	mkdirSync(profileDir, { recursive: true });
}
console.log(
	JSON.stringify({
		entry: entry.slice(repo.length + 1),
		runs,
		warmup,
		variant,
		node: process.version,
		note: "fresh process per sample; filesystem/Jiti caches not evicted",
	}),
);
/** @param {string} line @param {string} id */
function parseResponse(line, id) {
	/** @type {unknown} */
	const value = JSON.parse(line);
	if (
		typeof value !== "object" ||
		value === null ||
		!("type" in value) ||
		value.type !== "response" ||
		!("id" in value) ||
		value.id !== id ||
		!("command" in value) ||
		value.command !== "get_state"
	) {
		return;
	}
	return responseStatus(value);
}
/** @param {object} value */
function responseStatus(value) {
	if ("success" in value && value.success === true) {
		return /** @type {const} */ ({ success: true });
	}
	return {
		success: /** @type {const} */ (false),
		error: "error" in value && typeof value.error === "string" ? value.error : "get_state failed",
	};
}
/** @type {number[]} */
const samples = [];
for (let i = 0; i < warmup + runs; i++) {
	const temp = mkdtempSync(join(tmpdir(), "pi-startup-"));
	try {
		const env = {
			...process.env,
			PI_TIMING: "1",
			PI_OFFLINE: "1",
			PI_SKIP_VERSION_CHECK: "1",
			PI_CODING_AGENT_DIR: join(temp, "agent"),
		};
		mkdirSync(env.PI_CODING_AGENT_DIR);
		const args = [
			"--import",
			fileURLToPath(new URL("../source-hook.mjs", import.meta.url)),
			...(profileDir !== undefined ? ["--cpu-prof", `--cpu-prof-dir=${profileDir}`] : []),
			entry,
			"--mode",
			"rpc",
			"--no-session",
		];
		const child = spawn(process.execPath, args, { cwd, env, detached, stdio: ["pipe", "pipe", "pipe"] });
		let buffer = "";
		let stderr = "";
		/** @type {{elapsedMs?:number,failure?:string}} */
		const state = {};
		const id = `startup-${i}`,
			started = performance.now();
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on(
			"data",
			/** @param {string} chunk */ (chunk) => {
				buffer += chunk;
				for (;;) {
					const newline = buffer.indexOf("\n");
					if (newline < 0) {
						break;
					}
					const line = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					if (line.trim().length === 0) {
						continue;
					}
					try {
						const response = parseResponse(line, id);
						if (response === undefined) {
							continue;
						}
						if (!response.success) {
							state.failure = response.error;
							child.stdin.end();
							continue;
						}
						if (state.elapsedMs === undefined) {
							state.elapsedMs = performance.now() - started;
							child.stdin.end();
						}
					} catch (error) {
						state.failure = String(error);
						child.stdin.end();
					}
				}
			},
		);
		child.stderr.on(
			"data",
			/** @param {string} chunk */ (chunk) => {
				stderr += chunk;
			},
		);
		child.stdin.on("error", (error) => {
			state.failure = String(error);
		});
		/** @type {Promise<{code:number|null,signal: NodeJS.Signals|null}>} */
		const closed = new Promise((done) => {
			/** @param {string} reason */
			const stop = (reason) => {
				state.failure ??= reason;
				terminate(child, "SIGKILL");
			};
			const timer = setTimeout(stop, 30_000, "Startup timed out");
			process.on("SIGINT", stop);
			process.on("SIGTERM", stop);
			child.once("error", (error) => {
				state.failure = String(error);
			});
			child.once("close", (code, signal) => {
				clearTimeout(timer);
				process.off("SIGINT", stop);
				process.off("SIGTERM", stop);
				done({ code, signal });
			});
		});
		child.stdin.write(`${JSON.stringify({ id, type: "get_state" })}\n`);
		const status = await closed;
		const { failure, elapsedMs } = state;
		if (status.code !== 0 || (failure !== undefined && failure.length > 0) || elapsedMs === undefined) {
			throw new Error(JSON.stringify({ status, failure, stderr }));
		}
		witness("startup", { runs, warmup, variant }, { command: "get_state", success: true });
		const sample = {
			run: i - warmup,
			warmup: i < warmup,
			elapsedMs,
			timings: stderr.match(/--- Startup Timings[\s\S]*?------------------------/)?.[0],
		};
		console.log(JSON.stringify(sample));
		if (i >= warmup) {
			samples.push(elapsedMs);
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}
const ordered = samples.toSorted((a, b) => a - b),
	middle = Math.floor(ordered.length / 2);
const lower = ordered[Math.floor((ordered.length - 1) / 2)];
const upper = ordered[middle];
if (lower === undefined || upper === undefined) {
	throw new Error("Missing sample");
}
console.log(
	JSON.stringify({
		minMs: ordered[0],
		medianMs: ordered.length % 2 !== 0 ? upper : (lower + upper) / 2,
		maxMs: ordered.at(-1),
	}),
);
