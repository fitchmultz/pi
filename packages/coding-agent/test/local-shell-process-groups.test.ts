import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { createLocalBashOperations, createLocalShellOperations } from "../src/core/tools/bash.ts";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

async function until(condition: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) {
			throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
		}
		await delay(20);
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") {
			return false;
		}
		return true;
	}
}

function isGroupAlive(group: number): boolean {
	try {
		process.kill(-group, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") {
			return false;
		}
		return true;
	}
}

function readPid(path: string): number {
	const pid = Number.parseInt(readFileSync(path, "utf8"), 10);
	if (!Number.isInteger(pid) || pid <= 0) {
		throw new Error(`Invalid pid in ${path}`);
	}
	return pid;
}

interface Cleanup {
	cwd: string;
	groups: Set<number>;
	pids: Set<number>;
	children: Set<ChildProcess>;
}

function registerCleanup(prefix: string): Cleanup {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	const cleanup: Cleanup = { cwd, groups: new Set(), pids: new Set(), children: new Set() };
	onTestFinished(async () => {
		for (const child of cleanup.children) {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
		}
		for (const group of cleanup.groups) {
			if (!isGroupAlive(group)) {
				continue;
			}
			for (let wave = 0; wave < 4; wave++) {
				try {
					process.kill(-group, "SIGSTOP");
				} catch {
					// The group may have exited between the check and the signal.
				}
				await delay(5);
			}
			try {
				process.kill(-group, "SIGKILL");
			} catch {
				// The group may have exited between the check and the signal.
			}
		}
		for (const pid of cleanup.pids) {
			if (!isAlive(pid)) {
				continue;
			}
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// The process may have exited between the check and the signal.
			}
		}
		rmSync(cwd, { recursive: true, force: true });
	});
	return cleanup;
}

function readGroupPid(cleanup: Cleanup, path: string): number {
	const pid = readPid(path);
	cleanup.groups.add(pid);
	return pid;
}

function spawnShellOwner(cleanup: Cleanup, command: string): { owner: ChildProcess; stderr: () => string } {
	const fixture = join(cleanup.cwd, "owner.ts");
	const bashSource = pathToFileURL(fileURLToPath(new URL("../src/core/tools/bash.ts", import.meta.url)));
	writeFileSync(
		fixture,
		`import { createLocalBashOperations } from ${JSON.stringify(bashSource.href)};
const command = process.env.PI_TEST_OWNER_COMMAND;
const cwd = process.env.PI_TEST_OWNER_CWD;
if (!command || !cwd) throw new Error("Missing owner test environment");
await createLocalBashOperations().exec(command, cwd, { onData: () => {} });\n`,
	);
	const resolver = fileURLToPath(new URL("../src/experimental/source-resolver.ts", import.meta.url));
	const owner = spawn(process.execPath, ["--import", resolver, fixture], {
		cwd: cleanup.cwd,
		stdio: ["ignore", "ignore", "pipe"],
		env: { ...process.env, PI_OFFLINE: "1", PI_TEST_OWNER_COMMAND: command, PI_TEST_OWNER_CWD: cleanup.cwd },
	});
	cleanup.children.add(owner);
	let stderr = "";
	owner.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	return { owner, stderr: () => stderr };
}

const forkStormCommand = (shellPidFile: string, readyFile?: string) =>
	[
		`printf '%s' "$$" > ${quote(shellPidFile)}`,
		"for w in 1 2 3 4 5 6; do (",
		"  i=0",
		'  while [ "$i" -lt 400 ]; do',
		"    ( sleep 8 & sleep 8 & wait ) &",
		"    i=$((i + 1))",
		"  done",
		"  wait",
		") &",
		"done",
		...(readyFile === undefined ? [] : [`printf ready > ${quote(readyFile)}`]),
		"wait",
	].join("\n");

describe.skipIf(process.platform === "win32")("foreground local shell process ownership", () => {
	it("kills a TERM-ignoring same-group child on normal shell exit and preserves final output", async () => {
		const cleanup = registerCleanup("pi-local-shell-exit-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const childPidFile = join(cleanup.cwd, "child.pid");
		const command = [
			"printf 'before\\n'",
			`printf '%s' "$$" > ${quote(shellPidFile)}`,
			"( trap '' TERM; sleep 15 ) &",
			`printf '%s' "$!" > ${quote(childPidFile)}`,
			"printf 'after\\n'",
			"exit 0",
		].join("\n");
		const chunks: Buffer[] = [];
		const result = await createLocalBashOperations().exec(command, cleanup.cwd, {
			onData: (data) => {
				chunks.push(Buffer.from(data));
			},
		});
		const shellPid = readGroupPid(cleanup, shellPidFile);
		const childPid = readPid(childPidFile);
		cleanup.pids.add(childPid);

		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(chunks).toString("utf8")).toBe("before\nafter\n");
		await until(() => !isGroupAlive(shellPid), 3000, "the exited shell's process group to disappear");
		cleanup.groups.delete(shellPid);
		expect(isAlive(childPid)).toBe(false);
		cleanup.pids.delete(childPid);
	}, 15_000);

	it("kills same-group descendants when the shell is externally SIGKILLed", async () => {
		const cleanup = registerCleanup("pi-local-shell-shell-kill-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const childPidFile = join(cleanup.cwd, "child.pid");
		const readyFile = join(cleanup.cwd, "ready");
		const command = [
			`printf '%s' "$$" > ${quote(shellPidFile)}`,
			"( trap '' TERM; sleep 15 ) &",
			`printf '%s' "$!" > ${quote(childPidFile)}`,
			`printf ready > ${quote(readyFile)}`,
			'i=0; while [ "$i" -lt 15 ]; do sleep 1; i=$((i + 1)); done',
		].join("\n");
		const controller = new AbortController();
		const pending = createLocalBashOperations().exec(command, cleanup.cwd, {
			signal: controller.signal,
			onData: () => {},
		});
		let settled = false;
		try {
			await until(
				() => existsSync(shellPidFile) && existsSync(childPidFile) && existsSync(readyFile),
				5000,
				"the shell and child to start",
			);
			const shellPid = readGroupPid(cleanup, shellPidFile);
			const childPid = readPid(childPidFile);
			cleanup.pids.add(childPid);

			process.kill(shellPid, "SIGKILL");
			const result = await pending;
			settled = true;
			expect(result.exitCode).toBe(137);
			await until(() => !isGroupAlive(shellPid), 3000, "the killed shell's process group to disappear");
			cleanup.groups.delete(shellPid);
			expect(isAlive(childPid)).toBe(false);
			cleanup.pids.delete(childPid);
		} finally {
			if (!settled) {
				controller.abort();
			}
			await pending.catch(() => {});
		}
	}, 15_000);

	it("kills a nested fork loop when the foreground deadline fires", async () => {
		const cleanup = registerCleanup("pi-local-shell-timeout-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const command = [
			`printf '%s' "$$" > ${quote(shellPidFile)}`,
			'i=0; while [ "$i" -lt 40 ]; do ( sleep 8 & sleep 8 & wait ) & i=$((i + 1)); done',
			"wait",
		].join("\n");
		const pending = createLocalBashOperations().exec(command, cleanup.cwd, {
			timeout: 0.4,
			onData: () => {},
		});
		void pending.catch(() => {});
		try {
			await until(
				() => existsSync(shellPidFile) && readFileSync(shellPidFile, "utf8").trim().length > 0,
				5000,
				"the shell to write its pid",
			);
			const shellPid = readGroupPid(cleanup, shellPidFile);
			await expect(pending).rejects.toThrow("timeout:");
			await until(() => !isGroupAlive(shellPid), 5000, "the timed-out shell's process group to disappear");
			cleanup.groups.delete(shellPid);
		} finally {
			await pending.catch(() => {});
		}
	}, 15_000);

	it("kills a nested fork loop when its owner is SIGKILLed", async () => {
		const cleanup = registerCleanup("pi-local-shell-owner-kill-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const readyFile = join(cleanup.cwd, "ready");
		const command = [
			`printf '%s' "$$" > ${quote(shellPidFile)}`,
			"i=0",
			`while [ "$i" -lt 400 ]; do sleep 15 & i=$((i + 1)); if [ "$i" -eq 100 ]; then printf ready > ${quote(readyFile)}; fi; done`,
			"wait",
		].join("\n");
		const { owner, stderr } = spawnShellOwner(cleanup, command);
		await until(
			() => {
				if (owner.exitCode !== null || owner.signalCode !== null) {
					throw new Error(`Owner exited before starting the shell: ${stderr()}`);
				}
				return existsSync(shellPidFile) && existsSync(readyFile);
			},
			5000,
			"the owned shell to start",
		);
		const shellPid = readGroupPid(cleanup, shellPidFile);
		owner.kill("SIGKILL");
		await until(() => owner.exitCode !== null || owner.signalCode !== null, 3000, "the owner to exit");
		expect(owner.signalCode).toBe("SIGKILL");
		cleanup.children.delete(owner);
		await until(() => !isGroupAlive(shellPid), 5000, "the owner-killed shell's process group to disappear");
		cleanup.groups.delete(shellPid);
	}, 15_000);

	it("kills a 6-worker nested fork storm when the foreground deadline fires", async () => {
		const cleanup = registerCleanup("pi-local-shell-fork-storm-timeout-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const pending = createLocalBashOperations().exec(forkStormCommand(shellPidFile), cleanup.cwd, {
			timeout: 0.4,
			onData: () => {},
		});
		void pending.catch(() => {});
		try {
			await until(
				() => existsSync(shellPidFile) && readFileSync(shellPidFile, "utf8").trim().length > 0,
				5000,
				"the shell to write its pid",
			);
			const shellPid = readGroupPid(cleanup, shellPidFile);
			await expect(pending).rejects.toThrow("timeout:");
			await until(() => !isGroupAlive(shellPid), 1500, "the timed-out fork storm's process group to disappear");
			cleanup.groups.delete(shellPid);
		} finally {
			await pending.catch(() => {});
		}
	}, 15_000);

	it("kills a 6-worker nested fork storm when its owner is SIGKILLed", async () => {
		const cleanup = registerCleanup("pi-local-shell-fork-storm-owner-kill-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const readyFile = join(cleanup.cwd, "ready");
		const { owner, stderr } = spawnShellOwner(cleanup, forkStormCommand(shellPidFile, readyFile));
		await until(
			() => {
				if (owner.exitCode !== null || owner.signalCode !== null) {
					throw new Error(`Owner exited before starting the shell: ${stderr()}`);
				}
				return (
					existsSync(shellPidFile) && readFileSync(shellPidFile, "utf8").trim().length > 0 && existsSync(readyFile)
				);
			},
			5000,
			"the owned shell to start",
		);
		const shellPid = readGroupPid(cleanup, shellPidFile);
		owner.kill("SIGKILL");
		await until(() => owner.exitCode !== null || owner.signalCode !== null, 3000, "the owner to exit");
		expect(owner.signalCode).toBe("SIGKILL");
		cleanup.children.delete(owner);
		await until(() => !isGroupAlive(shellPid), 2000, "the owner-killed fork storm's process group to disappear");
		cleanup.groups.delete(shellPid);
	}, 15_000);

	it("stops a background same-group descendant on abort before it writes a marker 30ms later", async () => {
		const cleanup = registerCleanup("pi-local-shell-abort-descendant-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const markerFile = join(cleanup.cwd, "survived");
		const command = [
			`printf '%s' "$$" > ${quote(shellPidFile)}`,
			`( sleep 0.03; printf survived > ${quote(markerFile)} ) &`,
			"printf 'started\\n'",
			"sleep 30",
		].join("\n");
		const controller = new AbortController();
		const pending = createLocalBashOperations().exec(command, cleanup.cwd, {
			signal: controller.signal,
			onData: () => controller.abort(),
		});
		void pending.catch(() => {});
		try {
			await until(
				() => existsSync(shellPidFile) && readFileSync(shellPidFile, "utf8").trim().length > 0,
				5000,
				"the shell to write its pid",
			);
			const shellPid = readGroupPid(cleanup, shellPidFile);
			await expect(pending).rejects.toThrow("aborted");
			await delay(100);
			expect(existsSync(markerFile)).toBe(false);
			await until(() => !isGroupAlive(shellPid), 2000, "the aborted shell's process group to disappear");
			cleanup.groups.delete(shellPid);
		} finally {
			controller.abort();
			await pending.catch(() => {});
		}
	}, 15_000);

	it("reports missing shells as ENOENT and non-executable shells as EACCES", async () => {
		const cleanup = registerCleanup("pi-local-shell-diagnostics-");
		const missingShell = join(cleanup.cwd, "missing-shell");
		await expect(
			createLocalShellOperations("bash", () => ({ shell: missingShell, args: ["-c"] })).exec("true", cleanup.cwd, {
				onData: () => {},
			}),
		).rejects.toMatchObject({
			code: "ENOENT",
			message: `ENOENT: shell not found: ${missingShell}`,
		});

		const nonExecutableShell = join(cleanup.cwd, "non-executable-shell");
		writeFileSync(nonExecutableShell, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
		await expect(
			createLocalBashOperations({ shellPath: nonExecutableShell }).exec("true", cleanup.cwd, { onData: () => {} }),
		).rejects.toMatchObject({
			code: "EACCES",
			message: `EACCES: shell is not executable: ${nonExecutableShell}`,
		});

		const directoryShell = join(cleanup.cwd, "directory-shell");
		mkdirSync(directoryShell);
		await expect(
			createLocalBashOperations({ shellPath: directoryShell }).exec("true", cleanup.cwd, { onData: () => {} }),
		).rejects.toMatchObject({
			code: "EACCES",
			message: `EACCES: shell is not executable: ${directoryShell}`,
		});
	}, 15_000);
});
