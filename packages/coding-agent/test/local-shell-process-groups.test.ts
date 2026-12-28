import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { createLocalBashOperations, createLocalShellOperations } from "../src/core/tools/bash.ts";
import { terminateProcessGroup } from "../src/core/tools/local-shell.ts";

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

function processGroupExists(group: number): boolean {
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

function recordShellIds(path: string): string {
	return `printf '%s %s' "$$" "$(ps -o pgid= -p "$$" | tr -d ' ')" > ${quote(path)}`;
}

interface ShellIds {
	targetPid: number;
	groupPid: number;
}

function readShellIds(cleanup: Cleanup, path: string): ShellIds {
	const [targetText = "", groupText = ""] = readFileSync(path, "utf8").trim().split(/\s+/);
	const targetPid = Number.parseInt(targetText, 10);
	const groupPid = Number.parseInt(groupText, 10);
	if (!Number.isInteger(targetPid) || targetPid <= 0 || !Number.isInteger(groupPid) || groupPid <= 0) {
		throw new Error(`Invalid shell pids in ${path}`);
	}
	cleanup.pids.add(targetPid);
	cleanup.groups.add(groupPid);
	return { targetPid, groupPid };
}

function groupProcesses(groupPid: number): { pid: number; state: string }[] {
	const result = spawnSync("ps", ["-eo", "pid=,pgid=,stat="], { encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`ps failed: ${result.stderr}`);
	}
	const members: { pid: number; state: string }[] = [];
	for (const line of result.stdout.split("\n")) {
		const [pidText = "", pgidText = "", state = ""] = line.trim().split(/\s+/);
		if (pidText === "" || pgidText === "" || state === "") {
			continue;
		}
		if (Number.parseInt(pgidText, 10) === groupPid) {
			members.push({ pid: Number.parseInt(pidText, 10), state });
		}
	}
	return members;
}

function processState(pid: number): string | undefined {
	const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : undefined;
}

async function waitForGroupDisappearance(groupPid: number, timeoutMs: number, label: string): Promise<void> {
	await until(() => !processGroupExists(groupPid) && groupProcesses(groupPid).length === 0, timeoutMs, label);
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
			if (!processGroupExists(group)) {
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

function spawnShellOwner(
	cleanup: Cleanup,
	command: string,
	options: { disableWatchdog?: boolean } = {},
): { owner: ChildProcess; stderr: () => string } {
	const fixture = join(cleanup.cwd, "owner.ts");
	const bashSource = pathToFileURL(fileURLToPath(new URL("../src/core/tools/bash.ts", import.meta.url)));
	const watchdogPatch =
		options.disableWatchdog === true
			? `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const originalSpawn = childProcess.spawn;
childProcess.spawn = function (command, args, spawnOptions) {
	if (Array.isArray(args) && args.includes("pi-watchdog")) {
		throw new Error("watchdog unavailable");
	}
	return originalSpawn.call(this, command, args, spawnOptions);
};
syncBuiltinESMExports();
`
			: "";
	writeFileSync(
		fixture,
		`${watchdogPatch}const { createLocalBashOperations } = await import(${JSON.stringify(bashSource.href)});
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
		recordShellIds(shellPidFile),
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
			recordShellIds(shellPidFile),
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
		const { targetPid, groupPid } = readShellIds(cleanup, shellPidFile);
		const childPid = readPid(childPidFile);
		cleanup.pids.add(childPid);

		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(chunks).toString("utf8")).toBe("before\nafter\n");
		await waitForGroupDisappearance(groupPid, 3000, "the exited shell's process group to disappear");
		cleanup.groups.delete(groupPid);
		expect(isAlive(groupPid)).toBe(false);
		expect(isAlive(targetPid)).toBe(false);
		cleanup.pids.delete(targetPid);
		expect(isAlive(childPid)).toBe(false);
		cleanup.pids.delete(childPid);
	}, 15_000);

	it("kills same-group descendants when the shell is externally SIGKILLed", async () => {
		const cleanup = registerCleanup("pi-local-shell-shell-kill-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const childPidFile = join(cleanup.cwd, "child.pid");
		const readyFile = join(cleanup.cwd, "ready");
		const command = [
			recordShellIds(shellPidFile),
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
			const { targetPid, groupPid } = readShellIds(cleanup, shellPidFile);
			const childPid = readPid(childPidFile);
			cleanup.pids.add(childPid);

			process.kill(targetPid, "SIGKILL");
			const result = await pending;
			settled = true;
			expect(result.exitCode).toBe(137);
			await waitForGroupDisappearance(groupPid, 3000, "the killed shell's process group to disappear");
			cleanup.groups.delete(groupPid);
			expect(isAlive(groupPid)).toBe(false);
			cleanup.pids.delete(targetPid);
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
			recordShellIds(shellPidFile),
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
			const { groupPid } = readShellIds(cleanup, shellPidFile);
			await expect(pending).rejects.toThrow("timeout:");
			await waitForGroupDisappearance(groupPid, 5000, "the timed-out shell's process group to disappear");
			cleanup.groups.delete(groupPid);
			expect(isAlive(groupPid)).toBe(false);
		} finally {
			await pending.catch(() => {});
		}
	}, 15_000);

	it("kills a nested fork loop when its owner is SIGKILLed", async () => {
		const cleanup = registerCleanup("pi-local-shell-owner-kill-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const readyFile = join(cleanup.cwd, "ready");
		const command = [
			recordShellIds(shellPidFile),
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
		const { groupPid } = readShellIds(cleanup, shellPidFile);
		owner.kill("SIGKILL");
		await until(() => owner.exitCode !== null || owner.signalCode !== null, 3000, "the owner to exit");
		expect(owner.signalCode).toBe("SIGKILL");
		cleanup.children.delete(owner);
		await waitForGroupDisappearance(groupPid, 5000, "the owner-killed shell's process group to disappear");
		cleanup.groups.delete(groupPid);
		expect(groupProcesses(groupPid)).toEqual([]);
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
			const { groupPid } = readShellIds(cleanup, shellPidFile);
			await expect(pending).rejects.toThrow("timeout:");
			await waitForGroupDisappearance(groupPid, 1500, "the timed-out fork storm's process group to disappear");
			cleanup.groups.delete(groupPid);
			expect(isAlive(groupPid)).toBe(false);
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
		const { groupPid } = readShellIds(cleanup, shellPidFile);
		owner.kill("SIGKILL");
		await until(() => owner.exitCode !== null || owner.signalCode !== null, 3000, "the owner to exit");
		expect(owner.signalCode).toBe("SIGKILL");
		cleanup.children.delete(owner);
		await waitForGroupDisappearance(groupPid, 2000, "the owner-killed fork storm's process group to disappear");
		cleanup.groups.delete(groupPid);
		expect(groupProcesses(groupPid)).toEqual([]);
	}, 15_000);

	it("stops a background same-group descendant on abort before it writes a marker 30ms later", async () => {
		const cleanup = registerCleanup("pi-local-shell-abort-descendant-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const markerFile = join(cleanup.cwd, "survived");
		const command = [
			recordShellIds(shellPidFile),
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
			const { groupPid } = readShellIds(cleanup, shellPidFile);
			await expect(pending).rejects.toThrow("aborted");
			await delay(100);
			expect(existsSync(markerFile)).toBe(false);
			await waitForGroupDisappearance(groupPid, 2000, "the aborted shell's process group to disappear");
			cleanup.groups.delete(groupPid);
			expect(isAlive(groupPid)).toBe(false);
		} finally {
			controller.abort();
			await pending.catch(() => {});
		}
	}, 15_000);

	it("kills a stopped wrapper before launch without resuming it when the target never started", async () => {
		const cleanup = registerCleanup("pi-local-shell-prelaunch-cancel-");
		const readyFile = join(cleanup.cwd, "ready");
		const workerPidFile = join(cleanup.cwd, "worker.pid");
		const markerFile = join(cleanup.cwd, "launched");
		const script = [
			"sleep 30 &",
			`printf '%s' "$!" > ${quote(workerPidFile)}`,
			`printf ready > ${quote(readyFile)}`,
			"kill -STOP $$",
			`printf launched > ${quote(markerFile)}`,
			"sleep 30",
		].join("\n");
		const child = spawn("/bin/sh", ["-c", script], {
			cwd: cleanup.cwd,
			detached: true,
			stdio: "ignore",
		});
		const pid = child.pid;
		if (pid === undefined || pid <= 0) {
			throw new Error("Wrapper did not start");
		}
		cleanup.groups.add(pid);
		cleanup.children.add(child);
		let exited = false;
		child.once("exit", () => {
			exited = true;
		});
		await until(
			() =>
				!exited &&
				existsSync(workerPidFile) &&
				existsSync(readyFile) &&
				processState(pid)?.startsWith("T") === true,
			5000,
			"the wrapper to stop before launching its target",
		);
		const workerPid = readPid(workerPidFile);
		cleanup.pids.add(workerPid);
		let finishLeaderCalls = 0;
		await terminateProcessGroup(child, {
			workerPid,
			targetExited: false,
			finishLeader: () => {
				finishLeaderCalls += 1;
			},
		});
		await until(() => exited, 2000, "the cancelled wrapper to be reaped");
		expect(finishLeaderCalls).toBe(0);
		expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
		expect(existsSync(markerFile)).toBe(false);
		await until(
			() => groupProcesses(pid).every((member) => member.state.startsWith("Z")),
			2000,
			"the cancelled wrapper's live group members to exit",
		);
		cleanup.groups.delete(pid);
		cleanup.pids.delete(workerPid);
		expect(groupProcesses(pid).filter((member) => !member.state.startsWith("Z"))).toEqual([]);
	}, 15_000);

	it("leaves no processes or zombies in the group and reaps the leader after a normal command", async () => {
		const cleanup = registerCleanup("pi-local-shell-zero-zombies-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const result = await createLocalBashOperations().exec(`${recordShellIds(shellPidFile)}\ntrue`, cleanup.cwd, {
			onData: () => {},
		});
		const { targetPid, groupPid } = readShellIds(cleanup, shellPidFile);

		expect(result.exitCode).toBe(0);
		expect(processGroupExists(groupPid)).toBe(false);
		expect(groupProcesses(groupPid)).toEqual([]);
		expect(isAlive(groupPid)).toBe(false);
		expect(isAlive(targetPid)).toBe(false);
		cleanup.groups.delete(groupPid);
		cleanup.pids.delete(targetPid);
	}, 15_000);

	it.each([
		{ signal: "SIGINT" as const, expectedExitCode: 130 },
		{ signal: "SIGQUIT" as const, expectedExitCode: 131 },
	])(
		"preserves the default $signal disposition in the target shell",
		async ({ signal, expectedExitCode }) => {
			const cleanup = registerCleanup("pi-local-shell-signal-default-");
			const shellPidFile = join(cleanup.cwd, "shell.pid");
			const readyFile = join(cleanup.cwd, "ready");
			const command = [recordShellIds(shellPidFile), `printf ready > ${quote(readyFile)}`, "exec sleep 30"].join(
				"\n",
			);
			const controller = new AbortController();
			const pending = createLocalBashOperations().exec(command, cleanup.cwd, {
				signal: controller.signal,
				onData: () => {},
			});
			let settled = false;
			try {
				await until(
					() =>
						existsSync(shellPidFile) &&
						readFileSync(shellPidFile, "utf8").trim().length > 0 &&
						existsSync(readyFile),
					5000,
					"the target shell to start",
				);
				const { targetPid, groupPid } = readShellIds(cleanup, shellPidFile);
				process.kill(targetPid, signal);
				const result = await pending;
				settled = true;
				expect(result.exitCode).toBe(expectedExitCode);
				await waitForGroupDisappearance(groupPid, 3000, "the signalled shell's process group to disappear");
				cleanup.groups.delete(groupPid);
				expect(groupProcesses(groupPid)).toEqual([]);
				expect(isAlive(groupPid)).toBe(false);
				cleanup.pids.delete(targetPid);
			} finally {
				if (!settled) {
					controller.abort();
				}
				await pending.catch(() => {});
			}
		},
		15_000,
	);

	it("kills a long-running shell and its descendants when its owner is SIGKILLed without a watchdog", async () => {
		const cleanup = registerCleanup("pi-local-shell-owner-kill-no-watchdog-");
		const shellPidFile = join(cleanup.cwd, "shell.pid");
		const childPidFile = join(cleanup.cwd, "child.pid");
		const readyFile = join(cleanup.cwd, "ready");
		const command = [
			recordShellIds(shellPidFile),
			"( trap '' TERM; sleep 15 ) &",
			`printf '%s' "$!" > ${quote(childPidFile)}`,
			`printf ready > ${quote(readyFile)}`,
			"wait",
		].join("\n");
		const { owner, stderr } = spawnShellOwner(cleanup, command, { disableWatchdog: true });
		await until(
			() => {
				if (owner.exitCode !== null || owner.signalCode !== null) {
					throw new Error(`Owner exited before starting the shell: ${stderr()}`);
				}
				return existsSync(shellPidFile) && existsSync(childPidFile) && existsSync(readyFile);
			},
			5000,
			"the owned shell and child to start",
		);
		const { targetPid, groupPid } = readShellIds(cleanup, shellPidFile);
		const childPid = readPid(childPidFile);
		cleanup.pids.add(childPid);

		owner.kill("SIGKILL");
		await until(() => owner.exitCode !== null || owner.signalCode !== null, 3000, "the owner to exit");
		expect(owner.signalCode).toBe("SIGKILL");
		cleanup.children.delete(owner);
		await waitForGroupDisappearance(groupPid, 5000, "the owner-killed shell's process group to disappear");
		cleanup.groups.delete(groupPid);
		expect(groupProcesses(groupPid)).toEqual([]);
		expect(isAlive(targetPid)).toBe(false);
		expect(isAlive(childPid)).toBe(false);
		cleanup.pids.delete(targetPid);
		cleanup.pids.delete(childPid);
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
