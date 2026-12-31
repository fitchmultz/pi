// A temporary Pi home and its command, with teardown of the exact processes the case started.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { serverLog } from "../src/files.ts";
import { COMMAND, filesOf } from "../src/install.ts";
import { ASK_MS, askServer, serverSocket, supervisorSocket } from "../src/local-socket.ts";
import { packed } from "./packed.ts";
import { alive, envWithHome, launchPi, PROBE, piDirsIn, startOf, temporaryHome } from "./support.ts";
import { eventually } from "./until.ts";

export const run = promisify(execFile);

/** What `pi-roam` printed and its exit code. */
export type Ran = { readonly code: number; readonly out: string };

/** Reads a field from socket or JSON test output before making assertions about its value. */
export function field(value: unknown, key: string): unknown {
	if (value !== null && typeof value === "object" && key in value) {
		return Reflect.get(value, key);
	}
}

export function rowsOf(value: unknown, key: string): readonly unknown[] {
	const rows = field(value, key);
	assert.ok(Array.isArray(rows), `expected an array at ${key}`);
	return rows;
}

type CommandHome = {
	readonly home: string;
	readonly env: NodeJS.ProcessEnv;
	readonly dataDir: string;
	readonly configDir: string;
	readonly log: string;
	readonly roam: (...args: string[]) => Promise<Ran>;
	readonly pids: (after?: number) => Promise<{
		readonly pid: number;
		readonly supervisor: number | undefined;
		readonly workers: readonly number[];
	}>;
	readonly withProbe: () => Promise<void>;
};

/** Runs the command with an isolated home and collects its exit code and output. */
export async function commandResult(
	command: readonly string[],
	env: NodeJS.ProcessEnv,
	...args: string[]
): Promise<Ran> {
	try {
		const { stdout } = await run(process.execPath, [...command, ...args], { env, timeout: 60_000 });
		return { code: 0, out: stdout };
	} catch (error) {
		if (!(error instanceof Error)) {
			throw error;
		}
		const code = "code" in error && typeof error.code === "number" ? error.code : 1;
		const stdout = "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
		const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
		return { code, out: `${stdout}${stderr}` };
	}
}

/**
 * A temporary home for the case `t`, removed after it with every Pi the case left running stopped: `roam(...args)` runs
 * the command with it, `pids()` reads the default Pi's server, supervisor and worker pids from `pi-roam status`. Every
 * process `pids()` named is killed after the case too, if it is still the same process (its start time): a case that
 * failed (or a mutated server that does not obey `pi-roam stop`) leaves nothing behind, and no other process is hit.
 */
export async function homeOf(t: TestContext, layout: "source" | "release" = "source"): Promise<CommandHome> {
	// The mutation runner edits a source copy for each rule; it has no shared release.
	const command =
		layout === "release" && process.env.PI_ROAM_TEST_JOB !== undefined
			? filesOf(join(await packed(), "dist", "main.js")).command
			: COMMAND;
	const home = await temporaryHome("pi-roam-home-");
	const env = envWithHome(home);
	const roam = (...args: string[]) => commandResult(command, env, ...args);
	/** Each process `pids()` named, by pid, with its start time then. */
	const seen = new Map<number, string>();
	t.after(async () => {
		// A stop launches the whole command. A Pi can be running only with a socket (on Windows a pipe,
		// so check only the directory). Check both: the supervisor stays up between server starts.
		for (const name of ["default", "two", "other"]) {
			const dir = piDirsIn(home, name).data;
			if (
				process.platform === "win32"
					? existsSync(dir)
					: existsSync(serverSocket(dir)) || existsSync(supervisorSocket(dir))
			) {
				await roam("stop", "--pi", name, "--wait", "1");
			}
		}
		for (const [pid, started] of seen) {
			if ((await startOf(pid)) !== started) {
				continue;
			}
			process.kill(pid, "SIGCONT");
			process.kill(pid, "SIGKILL");
		}
		await rm(home, { recursive: true, force: true });
	});
	const pids = async (after?: number) => {
		// Wait for a replacement on the socket, not by launching a command per poll. Still check what `pi-roam status`
		// says.
		if (after !== undefined) {
			await eventually(
				() => runningOn(dataDir),
				(pid) => pid !== undefined && pid !== after,
			);
		}
		const { out } = await roam("status");
		const pid = /^\s+pid\s+(\d+)$/m.exec(out)?.[1];
		assert.ok(pid !== undefined, out);
		if (after !== undefined) {
			assert.notEqual(Number(pid), after, out);
		}
		const supervisor = /^\s+supervisor\s+(\d+)$/m.exec(out)?.[1];
		const workers = /^\s+workers\s+([\d ]+)$/m.exec(out)?.[1]?.split(" ").map(Number) ?? [];
		const found = {
			pid: Number(pid),
			supervisor: supervisor === undefined ? undefined : Number(supervisor),
			workers,
		};
		for (const one of [found.pid, found.supervisor ?? found.pid, ...workers]) {
			const started = await startOf(one);
			if (started !== undefined && !seen.has(one)) {
				seen.set(one, started);
			}
		}
		return found;
	};
	const { data: dataDir, config: configDir, state } = piDirsIn(home);
	const log = serverLog(state);
	/** Puts the probe into the default Pi's user root, before its first start: its commands start a worker, commit. */
	const withProbe = async () => {
		await mkdir(configDir, { recursive: true, mode: 0o700 });
		await cp(PROBE, join(configDir, "plugins", "probe"), { recursive: true });
	};
	return { home, roam, pids, withProbe, env, dataDir, configDir, log };
}

/** A kill frees the sockets before the system necessarily reaps both processes. */
export async function reaped(server: number, supervisor: number): Promise<void> {
	await eventually(
		async () => alive(server) || alive(supervisor),
		(lives) => !lives,
	);
}

/** The pid of the server running on the data directory `dir`, if one does. */
export async function runningOn(dir: string): Promise<number | undefined> {
	const reply = await askServer(dir, { kind: "status" }, ASK_MS);
	return reply.kind === "answered" && reply.answer.kind === "running" ? reply.answer.pid : undefined;
}

/**
 * A foreground `pi-roam server` on the default Pi of `home`, killed after the case `t` (continued first if stopped).
 */
export async function foreground(
	t: TestContext,
	home: { readonly env: NodeJS.ProcessEnv; readonly dataDir: string },
): ReturnType<typeof launchPi> {
	const launched = await launchPi(COMMAND, "default", home.dataDir, home.env);
	t.after(() => {
		launched.kill("SIGCONT");
		launched.kill("SIGKILL");
	});
	return launched;
}

// Each start builds plugins in a real server. Starting them all at once on a four-CPU runner ran past the command's
// 30 s start limit. Allow two CPUs per case, at least two cases to overlap waits, in each job (slow and ordinary).
export const concurrency = Math.max(2, Math.floor(availableParallelism() / 2));
