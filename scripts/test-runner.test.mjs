import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { execNpmSync } from "./npm-command.mjs";

/**
 * @typedef {{
 *   phase: string;
 *   args: string[];
 *   pid: number;
 *   grandchildPid?: number;
 *   home: string;
 *   tmux?: string;
 *   tmuxTmpdir: string;
 *   tmuxTmpdirExists: boolean;
 *   authVisible: boolean;
 *   credentials: Record<string, string | undefined>;
 * }} ObservedRun
 * @typedef {{ status: number | null; stdout: string; stderr: string }} CommandResult
 */

const repo = fileURLToPath(new URL("../", import.meta.url));
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @type {unknown} */
const rawManifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
assert.ok(isRecord(rawManifest) && isRecord(rawManifest.scripts) && typeof rawManifest.scripts.test === "string");
const rootTestScript = rawManifest.scripts.test;
// These keys escaped past denylists; an unknown key must be isolated too.
const credentialNames = ["KIMI_API_KEY", "HF_TOKEN", "FIREWORKS_API_KEY", "NVIDIA_API_KEY", "ANT_LING_API_KEY", "FUTURE_PROVIDER_API_KEY"];

/**
 * @param {unknown} error
 * @returns {CommandResult}
 */
function readCommandFailure(error) {
	assert.ok(isRecord(error));
	const status = typeof error.status === "number" || error.status === null ? error.status : null;
	const stdout = typeof error.stdout === "string" ? error.stdout : "";
	const stderr = typeof error.stderr === "string" ? error.stderr : "";
	return { status, stdout, stderr };
}

/**
 * @param {string} line
 * @returns {ObservedRun}
 */
function parseObservedRun(line) {
	/** @type {unknown} */
	const parsed = JSON.parse(line);
	assert.ok(isRecord(parsed));
	assert.ok(
		typeof parsed.phase === "string" &&
			Array.isArray(parsed.args) &&
			parsed.args.every((/** @type {unknown} */ arg) => typeof arg === "string") &&
			typeof parsed.pid === "number" &&
			typeof parsed.home === "string" &&
			typeof parsed.tmuxTmpdir === "string" &&
			typeof parsed.tmuxTmpdirExists === "boolean" &&
			typeof parsed.authVisible === "boolean" &&
			isRecord(parsed.credentials),
	);
	assert.ok(parsed.grandchildPid === undefined || typeof parsed.grandchildPid === "number");
	assert.ok(parsed.tmux === undefined || typeof parsed.tmux === "string");
	/** @type {Record<string, string | undefined>} */
	const credentials = {};
	for (const [key, value] of Object.entries(parsed.credentials)) {
		assert.ok(value === undefined || typeof value === "string");
		credentials[key] = value;
	}
	return {
		phase: parsed.phase,
		args: parsed.args,
		pid: parsed.pid,
		...(parsed.grandchildPid !== undefined ? { grandchildPid: parsed.grandchildPid } : {}),
		home: parsed.home,
		...(parsed.tmux !== undefined ? { tmux: parsed.tmux } : {}),
		tmuxTmpdir: parsed.tmuxTmpdir,
		tmuxTmpdirExists: parsed.tmuxTmpdirExists,
		authVisible: parsed.authVisible,
		credentials,
	};
}

/**
 * @param {import("node:test").TestContext} t
 * @param {string=} failurePhase
 */
function fixture(t, failurePhase) {
	const root = mkdtempSync(join(tmpdir(), "pi-test-runner-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const callerHome = join(root, "caller home");
	const auth = join(callerHome, ".pi", "agent", "auth.json");
	mkdirSync(dirname(auth), { recursive: true });
	writeFileSync(auth, "caller credentials must not be touched");
	mkdirSync(join(root, "packages", "fixture"), { recursive: true });
	copyFileSync(join(repo, "test.sh"), join(root, "test.sh"));
	writeFileSync(join(root, "package.json"), JSON.stringify({
		private: true,
		workspaces: ["packages/*"],
		scripts: { test: rootTestScript, "test:scripts": "node probe.mjs scripts" },
	}));
	writeFileSync(join(root, "packages", "fixture", "package.json"), JSON.stringify({
		name: "test-runner-fixture",
		scripts: { test: "node ../../probe.mjs workspace" },
	}));
	writeFileSync(join(root, "probe.mjs"), `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [phase, ...args] = process.argv.slice(2);
const grandchild = phase === "hold" ? spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" }) : undefined;
appendFileSync(new URL("observed.jsonl", import.meta.url), JSON.stringify({
	phase, args, pid: process.pid, grandchildPid: grandchild?.pid, home: process.env.HOME,
	tmux: process.env.TMUX, tmuxTmpdir: process.env.TMUX_TMPDIR,
	tmuxTmpdirExists: existsSync(process.env.TMUX_TMPDIR),
	authVisible: existsSync(join(process.env.HOME, ".pi", "agent", "auth.json")),
	credentials: Object.fromEntries(${JSON.stringify(credentialNames)}.map(name => [name, process.env[name]])),
}) + "\\n");
if (phase === "stdin") {
	appendFileSync(new URL("stdin.txt", import.meta.url), readFileSync(0, "utf8"));
} else if (phase === "hold") {
	setInterval(() => {}, 60_000);
} else if (phase === ${failurePhase === undefined ? "undefined" : JSON.stringify(failurePhase)}) process.exitCode = 17;
`);
	const env = {
		...process.env,
		HOME: callerHome,
		USERPROFILE: callerHome,
		TMUX: "/caller/socket,123,0",
		TMUX_TMPDIR: callerHome,
		...Object.fromEntries(credentialNames.map((name) => [name, "harmless-test-sentinel"])),
	};
	return {
		root, env, callerHome, auth,
		/**
		 * @param {string} command
		 * @param {readonly string[]} args
		 * @param {Record<string, string | undefined>} extra
		 * @returns {CommandResult}
		 */
		run: (command, args, extra = {}) =>
			spawnSync(command, args, { cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 30000 }),
		/** @returns {CommandResult} */
		runNpm: () => {
			try {
				/** @type {unknown} */
				const output = execNpmSync(["test"], { cwd: root, env, encoding: "utf8", timeout: 30000 });
				return { status: 0, stdout: typeof output === "string" ? output : "", stderr: "" };
			} catch (error) {
				return readCommandFailure(error);
			}
		},
		/** @returns {ObservedRun[]} */
		observed: () => readFileSync(join(root, "observed.jsonl"), "utf8").trim().split("\n").map(parseObservedRun),
	};
}

/**
 * @param {() => boolean} predicate
 * @param {number=} timeout
 * @returns {Promise<void>}
 */
function waitFor(predicate, timeout = 10_000) {
	const started = Date.now();
	return new Promise((resolve, reject) => {
		const check = () => {
			try {
				if (predicate()) { resolve(); return; }
			} catch {
				// Wait for the fixture to finish writing its first record.
			}
			if (Date.now() - started > timeout) { reject(new Error("Timed out waiting for the probe")); return; }
			setTimeout(check, 25);
		};
		check();
	});
}

/**
 * @param {number} pid
 * @param {number=} timeout
 */
async function waitForDescendantTermination(pid, timeout = 1_000) {
	const started = Date.now();
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if (isRecord(error) && error.code === "ESRCH") {return;}
			throw error;
		}
		const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
		if (stat.status === 0 && stat.stdout.trim().startsWith("Z")) {return;}
		if (Date.now() - started > timeout) {
			throw new Error(`Descendant ${pid} did not terminate`);
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 25);
		});
	}
}

for (const entry of ["npm test", "./test.sh"]) {
	await test(`${entry} isolates both script and workspace tests from caller credentials`, (t) => {
		const f = fixture(t);
		const result = entry === "npm test" ? f.runNpm() : f.run("bash", ["./test.sh"]);
		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
		const observed = f.observed();
		for (const run of observed) {
			for (const name of credentialNames) {
				assert.equal(run.credentials[name], undefined, `${entry} leaked ${name} into ${run.phase}`);
			}
			assert.notEqual(run.home, f.callerHome);
			assert.equal(run.tmux, undefined);
			assert.ok(run.tmuxTmpdirExists);
			assert.notEqual(run.tmuxTmpdir, f.callerHome);
			assert.equal(existsSync(run.tmuxTmpdir), false);
			assert.equal(run.authVisible, false);
			assert.equal(existsSync(run.home), false, "isolated home must be cleaned after the run");
		}
		assert.deepEqual(observed.map((run) => run.phase), ["scripts", "workspace"]);
		assert.equal(readFileSync(f.auth, "utf8"), "caller credentials must not be touched");
	});
}

await test("keeps a caller-chosen temporary directory and replaces macOS's per-user default", (t) => {
	const chosen = realpathSync(mkdtempSync(join(tmpdir(), "pi-test-runner-tmp-")));
	t.after(() => rmSync(chosen, { recursive: true, force: true }));
	const f = fixture(t);
	const result = f.run("bash", ["./test.sh", "--", "node", "probe.mjs", "focused"], { TMPDIR: chosen });
	assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	const first = f.observed()[0];
	assert.ok(first !== undefined);
	assert.equal(first.home.startsWith(`${chosen}/pi-test.`), true, first.home);
	if (process.platform !== "darwin") {return;}
	const perUser = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
	const defaulted = f.run("bash", ["./test.sh", "--", "node", "probe.mjs", "focused"], { TMPDIR: perUser });
	assert.equal(defaulted.status, 0, `${defaulted.stdout}${defaulted.stderr}`);
	const second = f.observed()[1];
	assert.ok(second !== undefined);
	assert.equal(second.home.startsWith("/tmp/pi-test."), true, second.home);
});

await test("keeps tmux sockets short and private under a long TMPDIR", { skip: process.platform === "win32" }, (t) => {
	const chosen = realpathSync(mkdtempSync(join(tmpdir(), "nested-".repeat(16))));
	t.after(() => rmSync(chosen, { recursive: true, force: true }));
	const f = fixture(t);
	const result = f.run("bash", ["./test.sh", "--", "node", "probe.mjs", "focused"], { TMPDIR: chosen });
	assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	const [run] = f.observed();
	assert.ok(run !== undefined);
	assert.ok(run.home.startsWith(`${chosen}/pi-test.`));
	assert.equal(run.tmux, undefined);
	assert.ok(run.tmuxTmpdirExists);
	const uid = process.getuid?.();
	assert.ok(uid !== undefined);
	assert.ok(Buffer.byteLength(join(run.tmuxTmpdir, `tmux-${uid}`, "default")) < 96);
	assert.equal(existsSync(run.tmuxTmpdir), false);
});

await test("stops before workspace tests when script tests fail and returns their exit status", (t) => {
	const f = fixture(t, "scripts");
	const result = f.runNpm();
	assert.equal(result.status, 17, `${result.stdout}${result.stderr}`);
	const observed = f.observed();
	assert.deepEqual(observed.map((run) => run.phase), ["scripts"]);
	const [first] = observed;
	assert.ok(first !== undefined);
	assert.equal(existsSync(first.home), false);
});

await test("forwards piped stdin to focused commands", { skip: process.platform === "win32" }, (t) => {
	const f = fixture(t);
	const result = spawnSync("bash", ["./test.sh", "--", "node", "probe.mjs", "stdin"], {
		cwd: f.root,
		env: f.env,
		input: "piped input\n",
		encoding: "utf8",
		timeout: 30000,
	});
	assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	assert.equal(readFileSync(join(f.root, "stdin.txt"), "utf8"), "piped input\n");
});

await test("focused commands preserve arguments and failure status without running the full suite", (t) => {
	const f = fixture(t, "focused");
	const result = f.run("bash", ["./test.sh", "--", "node", "probe.mjs", "focused", "with spaces", "$literal"]);
	assert.equal(result.status, 17, `${result.stdout}${result.stderr}`);
	const observed = f.observed();
	assert.equal(observed.length, 1);
	const [run] = observed;
	assert.ok(run !== undefined);
	assert.equal(run.phase, "focused");
	assert.deepEqual(run.args, ["with spaces", "$literal"]);
	assert.deepEqual(run.credentials, {});
	assert.equal(run.authVisible, false);
	assert.equal(existsSync(run.home), false);
	assert.equal(readFileSync(f.auth, "utf8"), "caller credentials must not be touched");
});

/** @type {readonly (readonly [NodeJS.Signals, number])[]} */
const signalCases = [["SIGTERM", 143], ["SIGINT", 130]];
for (const [signal, expectedStatus] of signalCases) {
	await test(`${signal} reaps a live child and removes both temporary directories`, { skip: process.platform === "win32" }, async (t) => {
		const chosen = realpathSync(mkdtempSync(join(tmpdir(), "nested-".repeat(16))));
		t.after(() => rmSync(chosen, { recursive: true, force: true }));
		const f = fixture(t);
		const child = spawn("bash", ["./test.sh", "--", "node", "probe.mjs", "hold"], {
			cwd: f.root,
			env: { ...f.env, TMPDIR: chosen },
			detached: true,
			stdio: "ignore",
		});
		const childPid = child.pid;
		assert.ok(childPid !== undefined);
		t.after(() => {
			try {
				process.kill(-childPid, "SIGKILL");
			} catch {
				// The process group already exited.
			}
			try {
				for (const entry of f.observed()) {
					for (const pid of [entry.grandchildPid, entry.pid]) {
						if (pid === undefined || pid === 0) {continue;}
						try {
							process.kill(-pid, "SIGKILL");
						} catch {
							// The probe process group already exited.
						}
						try {
							process.kill(pid, "SIGKILL");
						} catch {
							// The probe process already exited.
						}
					}
				}
			} catch {
				// The probe has not written its record yet.
			}
		});
		/** @type {Promise<{ code: number | null; signal: NodeJS.Signals | null }>} */
		const exited = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`test.sh did not exit after ${signal}`)), 10_000);
			child.once("exit", (code, exitSignal) => {
				clearTimeout(timer);
				resolve({ code, signal: exitSignal });
			});
		});
		await waitFor(() => f.observed().length === 1);
		const [run] = f.observed();
		assert.ok(run !== undefined);
		assert.match(basename(dirname(run.home)), /^pi-test\./);
		assert.match(basename(run.tmuxTmpdir), /^pi-tmux\./);
		assert.equal(existsSync(run.home), true);
		assert.equal(existsSync(run.tmuxTmpdir), true);
		const grandchildPid = run.grandchildPid;
		assert.ok(grandchildPid !== undefined && grandchildPid > 0);
		process.kill(run.pid, 0);
		process.kill(grandchildPid, 0);

		process.kill(childPid, signal);
		const result = await exited;
		assert.equal(result.code, expectedStatus, `expected exit status ${expectedStatus}`);
		assert.throws(() => process.kill(run.pid, 0), { code: "ESRCH" }, "probe child must be reaped before test.sh exits");
		await waitForDescendantTermination(grandchildPid);
		assert.equal(existsSync(run.home), false, "isolated home must be cleaned after interruption");
		assert.equal(existsSync(run.tmuxTmpdir), false, "tmux directory must be cleaned after interruption");
		assert.deepEqual(
			readdirSync(chosen).filter((name) => name.startsWith("pi-test.") || name.startsWith("pi-tmux.")),
			[],
		);
	});
}
