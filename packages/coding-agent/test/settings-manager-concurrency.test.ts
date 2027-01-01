import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { atomicWriteFileSync } from "../src/utils/atomic-file.ts";
import { holdSettingsLock } from "./settings-lock-support.ts";

const settingsModule = new URL("../src/core/settings-manager.ts", import.meta.url).href;
const packageManagerModule = new URL("../src/core/package-manager.ts", import.meta.url).href;
const canDenyWrites = process.platform !== "win32" && process.getuid?.() !== 0;
const writer = `
import { once } from "node:events";
import { writeSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { FileSettingsStorage, SettingsManager } from ${JSON.stringify(settingsModule)};
import { DefaultPackageManager } from ${JSON.stringify(packageManagerModule)};
const [cwd, agentDir, mode, model, scope] = process.argv.slice(1);
class ObservedStorage extends FileSettingsStorage {
  reported = false;
  tryWithLock(...args) {
    const result = super.tryWithLock(...args);
    if (result.kind === "locked" && mode === "contended-id" && !this.reported) {
      this.reported = true;
      writeSync(1, "contended\\n");
    }
    return result;
  }
}
const storage = new ObservedStorage(cwd, agentDir);
const manager = SettingsManager.fromStorage(storage);
const start = once(process.stdin, "data");
console.log("ready");
await start;
if (mode === "install-package" || mode === "remove-package") {
  const packages = new DefaultPackageManager({ cwd, agentDir, settingsManager: manager });
  const options = { local: scope === "project" };
  if (mode === "install-package") {
    await packages.installAndPersist(model, options);
  } else if (!await packages.removeAndPersist(model, options)) {
    throw new Error("Expected to remove the configured package");
  }
} else if (mode === "holder") {
  storage.withLock("global", () => {
    writeSync(1, "locked\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  });
} else if (mode !== "model") {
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
		kill: () => child.kill("SIGKILL"),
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
		const release = holdSettingsLock(settingsPath);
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
		expect(existsSync(`${settingsPath}.lock`)).toBe(false);
	});

	// PIF-492
	it("bounds a burst behind a live settings lock and lets the other scope finish", async () => {
		const manager = SettingsManager.create(cwd, agentDir);
		const projectDir = join(cwd, ".pi");
		mkdirSync(projectDir);
		const projectPath = join(projectDir, "settings.json");
		const release = holdSettingsLock(settingsPath);
		let releaseProject: (() => void) | undefined = holdSettingsLock(projectPath);
		const models = Array.from({ length: 32 }, (_, index) => `model-${index}`);
		for (const model of models) {
			manager.setModelThinkingLevel("test", model, "high");
		}
		manager.setProjectSkillPaths(["skill.ts"]);
		const flush = manager.flush();
		try {
			await nextTurn();
			expect(existsSync(projectPath)).toBe(false);
			releaseProject();
			releaseProject = undefined;
			await vi.waitFor(() =>
				expect(SettingsManager.create(cwd, agentDir).getProjectSettings().skills).toEqual(["skill.ts"]),
			);
			expect(existsSync(settingsPath)).toBe(false);
			await flush;
			const errors = manager.drainErrors();
			expect(errors).toMatchObject([{ scope: "global", path: settingsPath, error: { code: "ELOCKED" } }]);
			await expect(manager.flushWorkingSession()).rejects.toThrow("Lock file is already being held");
			expect(SettingsManager.create(cwd, agentDir).getAllModelThinkingLevels()).toEqual({});
		} finally {
			releaseProject?.();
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
	}, 15_000);

	// PIF-492
	it("waits for a live holder of a symlinked destination, then recovers immediately after SIGKILL", async () => {
		const projectDir = join(cwd, ".pi");
		mkdirSync(projectDir);
		symlinkSync(settingsPath, join(projectDir, "settings.json"));
		const holder = launch("holder");
		expect(await holder.readLine()).toBe("ready");
		holder.start();
		expect(await holder.readLine()).toBe("locked");
		const manager = SettingsManager.create(cwd, agentDir);
		manager.setProjectSkillPaths(["skill.ts"]);
		let finished = false;
		const flush = manager.flush().finally(() => {
			finished = true;
		});
		await nextTurn();
		expect(finished).toBe(false);
		expect(existsSync(settingsPath)).toBe(false);
		holder.kill();
		await expect(holder.exited).rejects.toThrow("SIGKILL");
		await flush;
		expect(manager.drainErrors()).toEqual([]);
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ skills: ["skill.ts"] });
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
		const release = holdSettingsLock(settingsPath);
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
		const release = holdSettingsLock(settingsPath);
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

	// PIF-492
	it("keeps the event loop and cancellation responsive during first-use ID contention", async () => {
		const release = holdSettingsLock(settingsPath);
		const manager = SettingsManager.create(cwd, agentDir);
		const cancel = new AbortController();
		const pending = manager.getOrCreateDeviceIdAsync(cancel.signal);
		try {
			await nextTurn();
			expect(existsSync(settingsPath)).toBe(false);
			cancel.abort();
			await expect(pending).rejects.toMatchObject({ name: "AbortError" });
			expect(await manager.flushWrites()).toEqual([]);
		} finally {
			cancel.abort();
			release();
		}
		const id = await manager.getOrCreateDeviceIdAsync();
		expect(id).toBe(SettingsManager.create(cwd, agentDir).getOrCreateDeviceId());
	});

	// PIF-492
	it("cancels queued and failed project writes on revocation, without touching global edits", async () => {
		const projectDir = join(cwd, ".pi");
		mkdirSync(projectDir);
		const projectPath = join(projectDir, "settings.json");
		const manager = SettingsManager.create(cwd, agentDir);
		writeFileSync(projectPath, "{");
		manager.setProjectSkillPaths(["failed.ts"]);
		await expect(manager.flushWorkingSession()).rejects.toThrow("Native settings flush failed");

		writeFileSync(projectPath, "{}");
		const release = holdSettingsLock(projectPath);
		try {
			manager.setProjectSkillPaths(["queued.ts"]);
			await nextTurn();
			manager.setTheme("dark");
			manager.setProjectTrusted(false);
			expect(await manager.flushWrites()).toEqual([]);
			await manager.flushWorkingSession();
			expect(manager.getProjectSettings()).toEqual({});
			expect(manager.getTheme()).toBe("dark");
			manager.setProjectTrusted(true);
		} finally {
			release();
		}
		await manager.flushWorkingSession();
		expect(JSON.parse(readFileSync(projectPath, "utf8"))).toEqual({});
	});

	// PIF-492
	it("discards a pre-stage failed edit without later overwriting a concurrent save", async () => {
		writeFileSync(settingsPath, '{"theme":"dark"}');
		const manager = SettingsManager.create(cwd, agentDir);
		writeFileSync(settingsPath, "{");
		manager.setTheme("light");
		expect(await manager.flushWrites()).toMatchObject([{ scope: "global", path: settingsPath }]);

		writeFileSync(settingsPath, '{"theme":"dark"}');
		const staged = manager.stageReload();
		await staged.settings.reload();
		const other = SettingsManager.create(cwd, agentDir);
		other.setTheme("solarized");
		await other.flushWorkingSession();

		staged.commit();
		expect(manager.getTheme()).toBe("dark");
		expect(await manager.flushWrites()).toEqual([]);
		manager.setQuietStartup(true);
		await manager.flushWorkingSession();
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ theme: "solarized", quietStartup: true });
	});

	// PIF-492
	it("persists edits made during a staged reload once that scope's load error clears", async () => {
		const projectDir = join(cwd, ".pi");
		mkdirSync(projectDir);
		const projectPath = join(projectDir, "settings.json");
		writeFileSync(settingsPath, "{");
		writeFileSync(projectPath, "{");
		const manager = SettingsManager.create(cwd, agentDir);
		writeFileSync(settingsPath, '{"theme":"dark"}');
		writeFileSync(projectPath, '{"skills":["old.ts"]}');
		const staged = manager.stageReload();
		await staged.settings.reload();
		manager.setTheme("light");
		manager.setProjectSkillPaths(["new.ts"]);
		expect(await manager.flushWrites()).toMatchObject([{ scope: "global" }, { scope: "project" }]);

		staged.commit();
		expect(await manager.flushWrites()).toEqual([]);
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ theme: "light" });
		expect(JSON.parse(readFileSync(projectPath, "utf8"))).toEqual({ skills: ["new.ts"] });
	});

	// PIF-492
	it("retains a newer nested edit that fails during staged discovery, but discards the earlier failure", async () => {
		writeFileSync(settingsPath, '{"modelThinkingLevels":{"test/old":"low","test/new":"low"}}');
		const manager = SettingsManager.create(cwd, agentDir);
		writeFileSync(settingsPath, "{");
		manager.setModelThinkingLevel("test", "old", "high");
		await manager.flush();

		const external = '{"modelThinkingLevels":{"test/old":"medium","test/new":"low"}}';
		writeFileSync(settingsPath, external);
		const staged = manager.stageReload();
		await staged.settings.reload();
		writeFileSync(settingsPath, "{");
		manager.setModelThinkingLevel("test", "new", "high");
		await manager.flush();
		writeFileSync(settingsPath, external);

		staged.commit();
		expect(manager.getAllModelThinkingLevels()).toEqual({ "test/old": "medium", "test/new": "high" });
		await expect(manager.flushWorkingSession()).rejects.toThrow("Native settings flush failed");
		manager.setQuietStartup(true);
		await manager.flushWorkingSession();
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
			modelThinkingLevels: { "test/old": "medium", "test/new": "high" },
			quietStartup: true,
		});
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
		expect(existsSync(`${settingsPath}.lock`)).toBe(false);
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

	it("keeps concurrent package operations pending until their settings updates can finish", async () => {
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		const localPackage = join(agentDir, "local-package");
		mkdirSync(localPackage);
		for (const method of ["installAndPersist", "removeAndPersist"] as const) {
			const release = holdSettingsLock(settingsPath);
			let finished = 0;
			const operate = async () => {
				const result = await manager[method](localPackage);
				finished++;
				return result;
			};
			const operations = Promise.all([operate(), nextTurn().then(operate)]);
			try {
				await nextTurn();
				await nextTurn();
				expect(finished).toBe(0);
			} finally {
				release();
				await operations;
			}
			expect(await operations).toEqual(method === "installAndPersist" ? [undefined, undefined] : [true, true]);
			const packages = SettingsManager.create(cwd, agentDir).getPackages();
			expect(packages).toEqual(method === "installAndPersist" ? ["local-package"] : []);
		}
	});

	// PIF-492: each SDK process loads the same initial settings before either gets the write lock.
	it.each([
		{ action: "install", scope: "global" },
		{ action: "remove", scope: "global" },
		{ action: "install", scope: "project" },
		{ action: "remove", scope: "project" },
	] as const)(
		"preserves an independent install while another process performs $action ($scope)",
		async ({ action, scope }) => {
			const projectDir = join(cwd, ".pi");
			const first = join(cwd, "first-package");
			const second = join(cwd, "second-package");
			mkdirSync(projectDir);
			mkdirSync(first);
			mkdirSync(second);
			const path = scope === "project" ? join(projectDir, "settings.json") : settingsPath;
			const before = action === "remove" ? ["../first-package"] : [];
			writeFileSync(path, JSON.stringify({ packages: before }));
			const a = launch(`${action}-package`, first, scope);
			const b = launch("install-package", second, scope);
			expect(await a.readLine()).toBe("ready");
			expect(await b.readLine()).toBe("ready");
			a.start();
			b.start();
			await Promise.all(exits);
			const fresh = SettingsManager.create(cwd, agentDir);
			const saved = scope === "project" ? fresh.getProjectSettings() : fresh.getGlobalSettings();
			expect(saved.packages?.toSorted()).toEqual(
				action === "install" ? ["../first-package", "../second-package"] : ["../second-package"],
			);
		},
	);

	// PIF-492: retries use the same package and settings managers, including after write access is restored.
	it.skipIf(!canDenyWrites).each([
		{ action: "install", local: false },
		{ action: "remove", local: false },
		{ action: "install", local: true },
		{ action: "remove", local: true },
	] as const)("retries an unsaved $action declaration (local: $local)", async ({ action, local }) => {
		const projectDir = join(cwd, ".pi");
		const source = join(cwd, "local-package");
		mkdirSync(projectDir);
		mkdirSync(source);
		const dir = local ? projectDir : agentDir;
		const path = join(dir, "settings.json");
		const declaration = "../local-package";
		const before = action === "install" ? [] : [declaration];
		writeFileSync(path, JSON.stringify({ packages: before }));
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		const run = () =>
			action === "install"
				? manager.installAndPersist(source, { local })
				: manager.removeAndPersist(source, { local });
		try {
			chmodSync(dir, 0o500);
			for (let attempt = 0; attempt < 2; attempt++) {
				await expect(run()).rejects.toMatchObject({ name: "SettingsPersistenceError" });
				expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ packages: before });
			}
		} finally {
			chmodSync(dir, 0o700);
		}

		// Keep transient settings and settings committed by another manager in the same scope.
		settingsManager.applyOverrides({ theme: "light" });
		const other = SettingsManager.create(cwd, agentDir);
		if (local) {
			other.setProjectSkillPaths(["existing-skill.md"]);
		} else {
			other.setSkillPaths(["existing-skill.md"]);
		}
		const unrelated = join(cwd, "other-package");
		mkdirSync(unrelated);
		const otherManager = new DefaultPackageManager({ cwd, agentDir, settingsManager: other });
		await otherManager.installAndPersist(unrelated, { local });
		await expect(run()).resolves.toBe(action === "install" ? undefined : true);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			packages: action === "install" ? ["../other-package", declaration] : ["../other-package"],
			skills: ["existing-skill.md"],
		});
		expect(settingsManager.getTheme()).toBe("light");
	});

	// PIF-492: a checked retry can save pending edits after the failed scope becomes readable.
	it.each([false, true])("recovers an unsaved install after repairing settings (local: %s)", async (local) => {
		const projectDir = join(cwd, ".pi");
		const source = join(cwd, "local-package");
		mkdirSync(projectDir);
		mkdirSync(source);
		const projectPath = join(projectDir, "settings.json");
		const path = local ? projectPath : settingsPath;
		const otherPath = local ? settingsPath : projectPath;
		writeFileSync(path, "{");
		writeFileSync(otherPath, "{");
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		settingsManager.setSkillPaths(["pending-global.md"]);
		settingsManager.setProjectSkillPaths(["pending-project.md"]);
		settingsManager.applyOverrides({ theme: "light" });

		await expect(manager.installAndPersist(source, { local })).rejects.toMatchObject({
			name: "SettingsPersistenceError",
		});
		expect(readFileSync(path, "utf8")).toBe("{");
		writeFileSync(path, '{"packages":["existing"],"extensions":["existing.ts"]}');
		const release = holdSettingsLock(path);
		const retry = manager.installAndPersist(source, { local }).then(
			() => undefined,
			(error: unknown) => error,
		);
		try {
			await nextTurn();
			writeFileSync(path, '{"packages":["other"],"extensions":["other.ts"]}');
		} finally {
			release();
		}
		expect(await retry).toBeUndefined();
		const expected = {
			packages: ["other", "../local-package"],
			extensions: ["other.ts"],
			skills: [local ? "pending-project.md" : "pending-global.md"],
		};
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(expected);
		expect(local ? settingsManager.getProjectSettings() : settingsManager.getGlobalSettings()).toEqual(expected);
		expect(settingsManager.getTheme()).toBe("light");
		expect(readFileSync(otherPath, "utf8")).toBe("{");
		expect(await settingsManager.flushWrites()).toMatchObject([{ scope: local ? "global" : "project" }]);
	});

	it.skipIf(!canDenyWrites)(
		"keeps package no-ops independent of an unsaved declaration for another source",
		async () => {
			const existing = join(agentDir, "existing");
			const pending = join(agentDir, "pending");
			mkdirSync(existing);
			mkdirSync(pending);
			const before = '{"packages":["existing"]}';
			writeFileSync(settingsPath, before);
			const settingsManager = SettingsManager.create(cwd, agentDir);
			const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
			try {
				chmodSync(agentDir, 0o500);
				settingsManager.setTheme("light");
				await expect(manager.installAndPersist(pending)).rejects.toMatchObject({
					name: "SettingsPersistenceError",
				});
			} finally {
				chmodSync(agentDir, 0o700);
			}
			await expect(manager.installAndPersist(existing)).resolves.toBeUndefined();
			await expect(manager.removeAndPersist(join(agentDir, "missing"))).resolves.toBe(false);
			expect(readFileSync(settingsPath, "utf8")).toBe(before);
			expect(settingsManager.getGlobalSettings()).toMatchObject({
				packages: ["existing", "pending"],
				theme: "light",
			});
			expect(await settingsManager.flushWrites()).toHaveLength(1);
		},
	);

	it.skipIf(!canDenyWrites)("does not mistake a failed device ID save for a failed package save", async () => {
		const source = join(agentDir, "local-package");
		mkdirSync(source);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		try {
			chmodSync(agentDir, 0o500);
			expect(() => settingsManager.getOrCreateDeviceId()).toThrow("EACCES");
		} finally {
			chmodSync(agentDir, 0o700);
		}
		await expect(manager.installAndPersist(source)).resolves.toBeUndefined();
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ packages: ["local-package"] });
		expect(await settingsManager.flushWrites()).toHaveLength(1);
	});

	it("honors a bulk package replacement between queued source edits", async () => {
		writeFileSync(settingsPath, '{"packages":["existing"]}');
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		expect(manager.addSourceToSettings(join(agentDir, "superseded"))).toBe(true);
		settingsManager.setPackages(["replacement"]);
		expect(manager.addSourceToSettings(join(agentDir, "kept"))).toBe(true);
		await settingsManager.flushWorkingSession();
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ packages: ["replacement", "kept"] });
	});

	it("reports canceled package saves when project trust is revoked while waiting for the lock", async () => {
		const projectDir = join(cwd, ".pi");
		const localPackage = join(cwd, "local-package");
		mkdirSync(projectDir);
		mkdirSync(localPackage);
		const path = join(projectDir, "settings.json");
		writeFileSync(path, "{}");
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		const release = holdSettingsLock(path);
		try {
			const saving = manager.installAndPersist(localPackage, { local: true });
			await nextTurn();
			expect(settingsManager.getProjectSettings().packages).toEqual(["../local-package"]);
			settingsManager.setProjectTrusted(false);
			writeFileSync(path, "{");
			settingsManager.setProjectTrusted(true);
			settingsManager.setProjectSkillPaths(["new-trust.md"]);
			await expect(saving).rejects.toThrow("Package settings write was canceled");
			expect(readFileSync(path, "utf8")).toBe("{");
		} finally {
			release();
		}
	});

	it("reports a successful package save if project trust is revoked after the commit", async () => {
		const projectDir = join(cwd, ".pi");
		const localPackage = join(cwd, "local-package");
		mkdirSync(projectDir);
		mkdirSync(localPackage);
		const path = join(projectDir, "settings.json");
		writeFileSync(path, "{}");
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		expect(manager.addSourceToSettings(localPackage, { local: true })).toBe(true);
		const saving = settingsManager.flushPackageWrites("project");
		await Promise.resolve();
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ packages: ["../local-package"] });
		settingsManager.setProjectTrusted(false);
		await expect(saving).resolves.toBe(true);
	});

	it("only saves a no-op install if another manager removed the declaration", async () => {
		const requested = join(agentDir, "requested");
		mkdirSync(requested);
		const before = '{"packages":["requested"]}';
		writeFileSync(settingsPath, before);
		const manager = new DefaultPackageManager({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir),
		});
		const other = new DefaultPackageManager({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir),
		});
		await manager.installAndPersist(requested);
		expect(readFileSync(settingsPath, "utf8")).toBe(before);
		await expect(other.removeAndPersist(requested)).resolves.toBe(true);
		await manager.installAndPersist(requested);
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ packages: ["requested"] });
	});

	it.skipIf(!canDenyWrites).each(["before", "after"] as const)(
		"retains a retried package save when staged reload commits %s the settings save",
		async (when) => {
			const requested = join(agentDir, "requested");
			mkdirSync(requested);
			writeFileSync(settingsPath, "{}");
			const settingsManager = SettingsManager.create(cwd, agentDir);
			const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
			try {
				chmodSync(agentDir, 0o500);
				await expect(manager.installAndPersist(requested)).rejects.toMatchObject({
					name: "SettingsPersistenceError",
				});
			} finally {
				chmodSync(agentDir, 0o700);
			}
			const staged = settingsManager.stageReload();
			await staged.settings.reload();
			const release = holdSettingsLock(settingsPath);
			const saving = manager.installAndPersist(requested);
			try {
				await nextTurn();
				if (when === "before") {
					staged.commit();
				}
			} finally {
				release();
			}
			await saving;
			if (when === "after") {
				staged.commit();
			}
			expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ packages: ["requested"] });
			expect(settingsManager.getGlobalSettings().packages).toEqual(["requested"]);
		},
	);

	it.skipIf(!canDenyWrites).each(["install", "remove"] as const)(
		"saves the requested %s when another package is pending and storage changed since load",
		async (action) => {
			const requested = join(agentDir, "requested");
			const pending = join(agentDir, "pending");
			mkdirSync(requested);
			mkdirSync(pending);
			writeFileSync(settingsPath, JSON.stringify({ packages: action === "install" ? ["requested"] : [] }));
			const settingsManager = SettingsManager.create(cwd, agentDir);
			const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
			try {
				chmodSync(agentDir, 0o500);
				await expect(manager.installAndPersist(pending)).rejects.toMatchObject({
					name: "SettingsPersistenceError",
				});
			} finally {
				chmodSync(agentDir, 0o700);
			}
			const other = new DefaultPackageManager({
				cwd,
				agentDir,
				settingsManager: SettingsManager.create(cwd, agentDir),
			});
			if (action === "install") {
				await other.removeAndPersist(requested);
			} else {
				await other.installAndPersist(requested);
			}
			const staged = settingsManager.stageReload();
			await staged.settings.reload();
			const retry =
				action === "install" ? manager.installAndPersist(requested) : manager.removeAndPersist(requested);
			await expect(retry).resolves.toBe(action === "install" ? undefined : true);
			const packages = action === "install" ? ["pending", "requested"] : ["pending"];
			expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
				packages,
			});
			staged.commit();
			expect(settingsManager.getGlobalSettings().packages).toEqual(packages);
		},
	);
});
