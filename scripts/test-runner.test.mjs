import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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
assert.ok(
	isRecord(rawManifest) && isRecord(rawManifest["scripts"]) && typeof rawManifest["scripts"]["test"] === "string",
);
const rootTestScript = rawManifest["scripts"]["test"];
// These keys escaped past denylists; an unknown key must be isolated too.
const credentialNames = [
	"KIMI_API_KEY",
	"HF_TOKEN",
	"FIREWORKS_API_KEY",
	"NVIDIA_API_KEY",
	"ANT_LING_API_KEY",
	"FUTURE_PROVIDER_API_KEY",
];

/**
 * @param {unknown} error
 * @returns {CommandResult}
 */
function readCommandFailure(error) {
	assert.ok(isRecord(error));
	const status = typeof error["status"] === "number" || error["status"] === null ? error["status"] : null;
	const stdout = typeof error["stdout"] === "string" ? error["stdout"] : "";
	const stderr = typeof error["stderr"] === "string" ? error["stderr"] : "";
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
		typeof parsed["phase"] === "string" &&
			Array.isArray(parsed["args"]) &&
			parsed["args"].every((/** @type {unknown} */ arg) => typeof arg === "string") &&
			typeof parsed["pid"] === "number" &&
			typeof parsed["home"] === "string" &&
			typeof parsed["tmuxTmpdir"] === "string" &&
			typeof parsed["tmuxTmpdirExists"] === "boolean" &&
			typeof parsed["authVisible"] === "boolean" &&
			isRecord(parsed["credentials"]),
	);
	assert.ok(parsed["grandchildPid"] === undefined || typeof parsed["grandchildPid"] === "number");
	assert.ok(parsed["tmux"] === undefined || typeof parsed["tmux"] === "string");
	/** @type {Record<string, string | undefined>} */
	const credentials = {};
	for (const [key, value] of Object.entries(parsed["credentials"])) {
		assert.ok(value === undefined || typeof value === "string");
		credentials[key] = value;
	}
	return {
		phase: parsed["phase"],
		args: parsed["args"],
		pid: parsed["pid"],
		...(parsed["grandchildPid"] !== undefined ? { grandchildPid: parsed["grandchildPid"] } : {}),
		home: parsed["home"],
		...(parsed["tmux"] !== undefined ? { tmux: parsed["tmux"] } : {}),
		tmuxTmpdir: parsed["tmuxTmpdir"],
		tmuxTmpdirExists: parsed["tmuxTmpdirExists"],
		authVisible: parsed["authVisible"],
		credentials,
	};
}

/**
 * @param {import("node:test").TestContext} t
 * @param {string=} failurePhase
 */
function fixture(t, failurePhase) {
	const root = mkdtempSync(join(tmpdir(), "pi-test-runner-"));
	/** @type {(() => void)[]} */
	const cleanups = [];
	t.after(() => {
		try {
			for (const cleanup of cleanups) {
				cleanup();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const callerHome = join(root, "caller home");
	const auth = join(callerHome, ".pi", "agent", "auth.json");
	mkdirSync(dirname(auth), { recursive: true });
	writeFileSync(auth, "caller credentials must not be touched");
	mkdirSync(join(root, "packages", "fixture"), { recursive: true });
	mkdirSync(join(root, "scripts"), { recursive: true });
	copyFileSync(join(repo, "test.sh"), join(root, "test.sh"));
	copyFileSync(join(repo, "scripts", "test-runner-exec.mjs"), join(root, "scripts", "test-runner-exec.mjs"));
	copyFileSync(join(repo, "scripts", "test-runner-process.mjs"), join(root, "scripts", "test-runner-process.mjs"));
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			private: true,
			workspaces: ["packages/*"],
			scripts: { test: rootTestScript, "test:scripts": "node probe.mjs scripts" },
		}),
	);
	writeFileSync(
		join(root, "packages", "fixture", "package.json"),
		JSON.stringify({
			name: "test-runner-fixture",
			scripts: { test: "node ../../probe.mjs workspace" },
		}),
	);
	const trappedGrandchild = `
const { writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {});
process.on("SIGINT", () => {});
writeFileSync(process.argv[1], "ready");
setTimeout(() => process.exit(0), 30_000);
`;
	const grandchildReady = join(root, "grandchild-ready.txt");
	writeFileSync(
		join(root, "probe.mjs"),
		`
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [phase, ...args] = process.argv.slice(2);
const rootPath = ${JSON.stringify(root)};
const grandchild = phase === "hold"
	? spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)", rootPath], { stdio: "ignore" })
	: phase === "trap"
		? spawn(process.execPath, ["-e", ${JSON.stringify(trappedGrandchild)}, ${JSON.stringify(grandchildReady)}], { stdio: "ignore" })
		: undefined;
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
} else if (phase === "trap") {
	process.on("SIGTERM", () => {});
	process.on("SIGINT", () => {});
	setTimeout(() => process.exit(0), 30_000);
} else if (phase === ${failurePhase === undefined ? "undefined" : JSON.stringify(failurePhase)}) process.exitCode = 17;
`,
	);
	const env = {
		...process.env,
		HOME: callerHome,
		USERPROFILE: callerHome,
		TMUX: "/caller/socket,123,0",
		TMUX_TMPDIR: callerHome,
		...Object.fromEntries(credentialNames.map((name) => [name, "harmless-test-sentinel"])),
	};
	return {
		root,
		env,
		callerHome,
		auth,
		/**
		 * @param {() => void} cleanup
		 */
		addCleanup: (cleanup) => {
			cleanups.push(cleanup);
		},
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
				if (predicate()) {
					resolve();
					return;
				}
			} catch {
				// Wait for the fixture to finish writing its first record.
			}
			if (Date.now() - started > timeout) {
				reject(new Error("Timed out waiting for the probe"));
				return;
			}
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
			if (isRecord(error) && error["code"] === "ESRCH") {
				return;
			}
			throw error;
		}
		const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
		if (stat.status === 0 && stat.stdout.trim().startsWith("Z")) {
			return;
		}
		if (Date.now() - started > timeout) {
			throw new Error(`Descendant ${pid} did not terminate`);
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 25);
		});
	}
}

/**
 * @param {number} pid
 * @returns {string | null}
 */
function processIdentity(pid) {
	if (process.platform === "win32") {
		return null;
	}
	if (process.platform === "darwin") {
		const result = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" });
		const value = result.status === 0 ? result.stdout.trim() : "";
		return value === "" ? null : `darwin:${value}`;
	}
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const end = stat.lastIndexOf(")");
		if (end < 0) {
			return null;
		}
		const startTime = stat
			.slice(end + 2)
			.trim()
			.split(/\s+/)[19];
		return startTime === undefined ? null : `proc:${startTime}`;
	} catch {
		return null;
	}
}

/**
 * @param {number} pid
 * @returns {string | null}
 */
function processCommandLine(pid) {
	const result = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
	if (result.status !== 0) {
		return null;
	}
	const command = result.stdout.trim();
	return command === "" ? null : command;
}

/**
 * @param {number} pid
 * @param {string | null | undefined} recordedIdentity
 * @param {string} tempRoot
 * @returns {boolean}
 */
function matchesTrackedProcess(pid, recordedIdentity, tempRoot) {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	const currentIdentity = processIdentity(pid);
	if (recordedIdentity !== undefined && recordedIdentity !== null) {
		if (currentIdentity === null || currentIdentity !== recordedIdentity) {
			return false;
		}
		const command = processCommandLine(pid);
		return command === null || command.includes(tempRoot);
	}
	const command = processCommandLine(pid);
	return command !== null && command.includes(tempRoot);
}

/**
 * @typedef {{
 *   recordObserved: (run: ObservedRun) => void;
 *   markProbeDead: () => void;
 *   markGrandchildDead: () => void;
 * }} FixtureRunTracker
 */

/**
 * @param {import("node:child_process").ChildProcess} child
 */
function killFixtureChild(child) {
	if (child.exitCode === null && child.signalCode === null) {
		try {
			child.kill("SIGKILL");
		} catch {
			// The wrapper already exited.
		}
	}
}

/**
 * @param {{ root: string }} f
 * @param {number} pid
 * @param {string | null | undefined} identity
 */
function killFixtureProbe(f, pid, identity) {
	if (!matchesTrackedProcess(pid, identity, f.root)) {
		return;
	}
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

/**
 * @param {{ root: string }} f
 * @param {number} pid
 * @param {string | null | undefined} identity
 */
function killFixtureGrandchild(f, pid, identity) {
	if (!matchesTrackedProcess(pid, identity, f.root)) {
		return;
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// The grandchild process already exited.
	}
}

/**
 * @param {ObservedRun} entry
 */
function removeFixtureTmux(entry) {
	if (
		existsSync(entry.tmuxTmpdir) &&
		dirname(entry.tmuxTmpdir) === "/tmp" &&
		basename(entry.tmuxTmpdir).startsWith("pi-tmux.")
	) {
		rmSync(entry.tmuxTmpdir, { recursive: true, force: true });
	}
}

/**
 * @param {{ root: string; observed: () => ObservedRun[]; addCleanup: (cleanup: () => void) => void }} f
 * @param {import("node:child_process").ChildProcess} child
 * @returns {FixtureRunTracker}
 */
function trackFixtureRun(f, child) {
	/** @type {ObservedRun | undefined} */
	let observedRun;
	/** @type {Map<number, string | null>} */
	const identities = new Map();
	let probeConfirmedDead = false;
	let grandchildConfirmedDead = false;
	f.addCleanup(() => {
		killFixtureChild(child);
		/** @type {ObservedRun[]} */
		let entries = [];
		if (observedRun !== undefined) {
			entries = [observedRun];
		} else {
			try {
				entries = f.observed();
			} catch {
				// The probe has not written its record yet.
			}
		}
		for (const entry of entries) {
			const grandchildPid = entry.grandchildPid;
			const probeDead = observedRun?.pid === entry.pid && probeConfirmedDead;
			const grandchildDead =
				grandchildPid !== undefined && observedRun?.grandchildPid === grandchildPid && grandchildConfirmedDead;
			if (!probeDead) {
				killFixtureProbe(f, entry.pid, identities.get(entry.pid));
			}
			if (!grandchildDead && grandchildPid !== undefined && grandchildPid > 0) {
				killFixtureGrandchild(f, grandchildPid, identities.get(grandchildPid));
			}
			removeFixtureTmux(entry);
		}
	});
	return {
		recordObserved: (run) => {
			observedRun = run;
			identities.set(run.pid, processIdentity(run.pid));
			if (run.grandchildPid !== undefined && run.grandchildPid > 0) {
				identities.set(run.grandchildPid, processIdentity(run.grandchildPid));
			}
		},
		markProbeDead: () => {
			probeConfirmedDead = true;
		},
		markGrandchildDead: () => {
			grandchildConfirmedDead = true;
		},
	};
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
		assert.deepEqual(
			observed.map((run) => run.phase),
			["scripts", "workspace"],
		);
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
	if (process.platform !== "darwin") {
		return;
	}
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
	assert.deepEqual(
		observed.map((run) => run.phase),
		["scripts"],
	);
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
const signalCases = [
	["SIGTERM", 143],
	["SIGINT", 130],
];
for (const [signal, expectedStatus] of signalCases) {
	await test(
		`${signal} reaps a live child and removes both temporary directories`,
		{ skip: process.platform === "win32" },
		async (t) => {
			const chosen = realpathSync(mkdtempSync(join(tmpdir(), "nested-".repeat(16))));
			t.after(() => rmSync(chosen, { recursive: true, force: true }));
			const f = fixture(t);
			const child = spawn("bash", ["./test.sh", "--", "node", join(f.root, "probe.mjs"), "hold"], {
				cwd: f.root,
				env: { ...f.env, TMPDIR: chosen },
				detached: true,
				stdio: "ignore",
			});
			const childPid = child.pid;
			assert.ok(childPid !== undefined);
			const cleanup = trackFixtureRun(f, child);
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
			cleanup.recordObserved(run);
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
			assert.throws(
				() => process.kill(run.pid, 0),
				{ code: "ESRCH" },
				"probe child must be reaped before test.sh exits",
			);
			cleanup.markProbeDead();
			await waitForDescendantTermination(grandchildPid);
			cleanup.markGrandchildDead();
			await waitFor(() => !existsSync(dirname(run.home)) && !existsSync(run.tmuxTmpdir));
			assert.equal(existsSync(run.home), false, "isolated home must be cleaned after interruption");
			assert.equal(existsSync(run.tmuxTmpdir), false, "tmux directory must be cleaned after interruption");
			assert.deepEqual(
				readdirSync(chosen).filter((name) => name.startsWith("pi-test.") || name.startsWith("pi-tmux.")),
				[],
			);
		},
	);
}

for (const [label, killOwner] of /** @type {const} */ ([
	["wrapper pid", (/** @type {number} */ pid) => process.kill(pid, "SIGKILL")],
	["wrapper process group", (/** @type {number} */ pid) => process.kill(-pid, "SIGKILL")],
])) {
	await test(
		`hard owner loss by ${label} stops the probing tree and removes both temporary directories`,
		{ skip: process.platform === "win32" },
		async (t) => {
			const chosen = realpathSync(mkdtempSync(join(tmpdir(), "nested-".repeat(16))));
			t.after(() => rmSync(chosen, { recursive: true, force: true }));
			const f = fixture(t);
			const child = spawn("bash", ["./test.sh", "--", "node", join(f.root, "probe.mjs"), "trap"], {
				cwd: f.root,
				env: { ...f.env, TMPDIR: chosen },
				detached: true,
				stdio: "ignore",
			});
			const childPid = child.pid;
			assert.ok(childPid !== undefined);
			const cleanup = trackFixtureRun(f, child);
			const grandchildReady = join(f.root, "grandchild-ready.txt");
			await waitFor(() => f.observed().length === 1 && existsSync(grandchildReady));
			const [run] = f.observed();
			assert.ok(run !== undefined);
			cleanup.recordObserved(run);
			assert.equal(existsSync(run.home), true);
			assert.equal(existsSync(run.tmuxTmpdir), true);
			const grandchildPid = run.grandchildPid;
			assert.ok(grandchildPid !== undefined && grandchildPid > 0);
			process.kill(run.pid, 0);
			process.kill(grandchildPid, 0);

			/** @type {Promise<{ code: number | null; signal: NodeJS.Signals | null }>} */
			const exited = new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`test.sh did not exit after ${label} SIGKILL`)), 10_000);
				child.once("exit", (code, exitSignal) => {
					clearTimeout(timer);
					resolve({ code, signal: exitSignal });
				});
			});
			killOwner(childPid);
			const result = await exited;
			assert.equal(result.code, null);
			assert.equal(result.signal, "SIGKILL");
			await waitForDescendantTermination(run.pid, 5_000);
			cleanup.markProbeDead();
			await waitForDescendantTermination(grandchildPid, 5_000);
			cleanup.markGrandchildDead();
			await waitFor(() => !existsSync(dirname(run.home)) && !existsSync(run.tmuxTmpdir), 5_000);
			assert.equal(existsSync(run.home), false, "isolated home must be cleaned after owner loss");
			assert.equal(existsSync(run.tmuxTmpdir), false, "tmux directory must be cleaned after owner loss");
			assert.deepEqual(
				readdirSync(chosen).filter((name) => name.startsWith("pi-test.") || name.startsWith("pi-tmux.")),
				[],
			);
		},
	);
}
