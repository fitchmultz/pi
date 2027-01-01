import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { atomicWriteFileSync } from "../src/utils/atomic-file.ts";

const settingsModule = new URL("../src/core/settings-manager.ts", import.meta.url).href;
const writer = `
import { once } from "node:events";
import { writeSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { SettingsManager } from ${JSON.stringify(settingsModule)};
const [cwd, agentDir, mode, model] = process.argv.slice(1);
const manager = SettingsManager.create(cwd, agentDir);
if (mode === "contended-id") {
  const lockSync = lockfile.lockSync;
  let reported = false;
  lockfile.lockSync = (...args) => {
    try { return lockSync(...args); }
    catch (error) {
      if (!reported && error.code === "ELOCKED") {
        reported = true;
        writeSync(1, "contended\\n");
      }
      throw error;
    }
  };
}
const start = once(process.stdin, "data");
console.log("ready");
await start;
if (mode !== "model") {
  console.log(manager.getOrCreateDeviceId());
} else {
  manager.setModelThinkingLevel("test", model, "high");
  let settled = false;
  const flushed = manager.flush().then(() => { settled = true; });
  await setImmediate();
  console.log(settled ? "settled" : "waiting");
  await flushed;
  for (const {error} of manager.drainErrors()) throw error;
}
`;

function startWriter(cwd: string, agentDir: string, signal: AbortSignal, args: readonly string[]) {
	const command = ["--input-type=module", "--eval", writer, "--", cwd, agentDir, ...args];
	const child = spawn(process.execPath, command, { signal, stdio: ["pipe", "pipe", "inherit"] });
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const exited = new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, termination) => {
			if (code === 0) {
				resolve();
			} else {
				reject(new Error(`Settings writer exited: ${String(code ?? termination)}`));
			}
		});
	});
	return {
		exited,
		readLine: async () => {
			const next = await lines.next();
			if (next.done === true) {
				throw new Error("Settings writer closed stdout");
			}
			return next.value;
		},
		start: () => child.stdin.end("start"),
	};
}

// PIF-490
describe("concurrent settings writers", () => {
	let cwd: string;
	let agentDir: string;
	let settingsPath: string;
	let children: AbortController;
	let exits: Promise<void>[];

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "pi-settings-"));
		agentDir = join(cwd, "agent");
		mkdirSync(agentDir);
		settingsPath = join(agentDir, "settings.json");
		children = new AbortController();
		exits = [];
	});

	afterEach(async () => {
		children.abort();
		await Promise.allSettled(exits);
		rmSync(cwd, { force: true, recursive: true });
	});

	function launch(...args: string[]) {
		const child = startWriter(cwd, agentDir, children.signal, args);
		// Attach now; each test checks the same exit promise after reading the output.
		void child.exited.catch(() => {});
		exits.push(child.exited);
		return child;
	}

	it("waits out a process holding the lock and saves every independent edit", async () => {
		const manager = SettingsManager.create(cwd, agentDir);
		const release = lockfile.lockSync(settingsPath, { realpath: false });
		const models = Array.from({ length: 8 }, (_, index) => `model-${index}`);
		const writers = models.map((model) => launch("model", model));
		try {
			for (const { readLine } of writers) {
				expect(await readLine()).toBe("ready");
			}
			for (const { start } of writers) {
				start();
			}
			for (const { readLine } of writers) {
				expect(await readLine()).toBe("waiting");
			}

			manager.setModelThinkingLevel("test", "local", "low");
			// Hold the actual lock beyond the old synchronous retry budget.
			await sleep(300);
			manager.setModelThinkingLevel("test", "local", "medium");
		} finally {
			release();
		}
		await Promise.all([manager.flushWorkingSession(), ...exits]);
		const saved = SettingsManager.create(cwd, agentDir);
		expect(saved.getAllModelThinkingLevels()).toEqual({
			...Object.fromEntries(models.map((model) => [`test/${model}`, "high"])),
			"test/local": "medium",
		});
		expect(lockfile.checkSync(settingsPath)).toBe(false);
	});

	// PIF-491
	it("bounds a burst behind a live settings lock and lets the other scope finish", async () => {
		const manager = SettingsManager.create(cwd, agentDir);
		const abandonedProjectLock = join(cwd, ".pi", "settings.json.lock");
		mkdirSync(abandonedProjectLock, { recursive: true });
		// The final attempt must reclaim an abandoned lock even if the queue used up the wait budget.
		const abandonedMtime = new Date(Date.now() - 1000);
		utimesSync(abandonedProjectLock, abandonedMtime, abandonedMtime);
		const release = lockfile.lockSync(settingsPath, { realpath: false });
		const lockPath = `${settingsPath}.lock`;
		const initialMtime = statSync(lockPath).mtimeMs;
		const models = Array.from({ length: 32 }, (_, index) => `model-${index}`);
		for (const model of models) {
			manager.setModelThinkingLevel("test", model, "high");
		}
		manager.setProjectSkillPaths(["skill.ts"]);
		const flush = manager.flush();
		const timeout = new AbortController();
		try {
			const outcome = await Promise.race([
				flush.then(() => "flushed"),
				sleep(15_000, "timed out", { ref: false, signal: timeout.signal }),
			]);
			// The process really refreshed the dependency's lock during the wait.
			expect(statSync(lockPath).mtimeMs).toBeGreaterThan(initialMtime);
			expect(outcome).toBe("flushed");
			expect(SettingsManager.create(cwd, agentDir).getProjectSettings().skills).toEqual(["skill.ts"]);
			const errors = manager.drainErrors();
			expect(errors.length).toBeGreaterThan(0);
			for (const error of errors) {
				expect(error).toMatchObject({ scope: "global", path: settingsPath, error: { code: "ELOCKED" } });
			}
			await expect(manager.flushWorkingSession()).rejects.toThrow("Lock file is already being held");
			expect(SettingsManager.create(cwd, agentDir).getAllModelThinkingLevels()).toEqual({});
		} finally {
			timeout.abort();
			release();
			await flush;
		}

		manager.setTheme("light");
		await manager.flushWorkingSession();
		const saved = SettingsManager.create(cwd, agentDir);
		expect(saved.getTheme()).toBe("light");
		expect(saved.getAllModelThinkingLevels()).toEqual(
			Object.fromEntries(models.map((model) => [`test/${model}`, "high"])),
		);
	});

	it("returns the same committed ID to processes that started without one", async () => {
		const readers = [launch(), launch()];
		for (const { readLine } of readers) {
			expect(await readLine()).toBe("ready");
		}
		for (const { start } of readers) {
			start();
		}
		const ids = await Promise.all(readers.map(({ readLine }) => readLine()));
		await Promise.all(exits);
		const stored = SettingsManager.create(cwd, agentDir).getGlobalSettings().deviceId;
		expect(stored).toMatch(/^[0-9a-f-]{36}$/);
		expect(ids).toEqual([stored, stored]);
	});

	it("adopts a first-use ID in an already-open manager and preserves it on staged reload", async () => {
		const first = SettingsManager.create(cwd, agentDir);
		const second = SettingsManager.create(cwd, agentDir);
		const staged = second.stageReload();
		await staged.settings.reload();
		const id = first.getOrCreateDeviceId();
		expect(second.getOrCreateDeviceId()).toBe(id);
		staged.commit();
		expect(second.getGlobalSettings().deviceId).toBe(id);
		expect(second.getSettings().deviceId).toBe(id);
	});

	it("reads the winner's published ID while its write lock is still held", async () => {
		const release = lockfile.lockSync(settingsPath, { realpath: false });
		const reader = launch("contended-id");
		try {
			expect(await reader.readLine()).toBe("ready");
			reader.start();
			expect(await reader.readLine()).toBe("contended");
			const deviceId = "committed-installation-id";
			atomicWriteFileSync(settingsPath, JSON.stringify({ deviceId }));
			expect(await reader.readLine()).toBe(deviceId);
			await reader.exited;
		} finally {
			release();
		}
	});

	it("clears a first-use write failure when a later call succeeds", async () => {
		const manager = SettingsManager.create(cwd, agentDir);
		const release = lockfile.lockSync(settingsPath, { realpath: false });
		try {
			expect(() => manager.getOrCreateDeviceId()).toThrow("Lock file is already being held");
		} finally {
			release();
		}
		await expect(manager.flushWorkingSession()).rejects.toThrow("Lock file is already being held");
		const deviceId = manager.getOrCreateDeviceId();
		await manager.flushWorkingSession();
		expect(SettingsManager.create(cwd, agentDir).getGlobalSettings().deviceId).toBe(deviceId);
	});

	it("records a genuine write failure and still vetoes a working-session cut after draining diagnostics", async () => {
		const manager = SettingsManager.create(cwd, agentDir);
		writeFileSync(settingsPath, "{");
		manager.setTheme("light");
		await manager.flush();
		const errors = manager.drainErrors();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ scope: "global", path: settingsPath });
		expect(errors[0]?.error).toBeInstanceOf(SyntaxError);
		await expect(manager.flushWorkingSession()).rejects.toThrow("Native settings flush failed");
		expect(lockfile.checkSync(settingsPath)).toBe(false);
		expect(readFileSync(settingsPath, "utf8")).toBe("{");

		writeFileSync(settingsPath, "{}");
		const deviceId = manager.getOrCreateDeviceId();
		await expect(manager.flushWorkingSession()).rejects.toThrow("Native settings flush failed");
		manager.setDefaultThinkingLevel("high");
		await manager.flushWorkingSession();
		expect(SettingsManager.create(cwd, agentDir).getGlobalSettings()).toEqual({
			theme: "light",
			defaultThinkingLevel: "high",
			deviceId,
		});
	});

	it("keeps package operations pending until their settings updates can finish", async () => {
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		const localPackage = join(agentDir, "local-package");
		mkdirSync(localPackage);
		for (const method of ["installAndPersist", "removeAndPersist"] as const) {
			const release = lockfile.lockSync(settingsPath, { realpath: false });
			let finished = false;
			const operation = (async () => {
				await manager[method](localPackage);
				finished = true;
			})();
			try {
				await nextTurn();
				expect(finished).toBe(false);
			} finally {
				release();
				await operation;
			}
			const packages = SettingsManager.create(cwd, agentDir).getPackages();
			expect(packages).toEqual(method === "installAndPersist" ? ["local-package"] : []);
		}
	});
});
