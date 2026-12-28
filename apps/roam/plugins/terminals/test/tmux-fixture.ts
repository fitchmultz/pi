// A private tmux server for a case on This machine: its socket lives under a short temporary folder (macOS limits
// socket paths), its HOME is empty so no person's tmux config changes it, and the case's environment has no TMUX from
// a parent terminal. The native binary's folder goes first on PATH, so a safety wrapper never hides the server the
// test means to start.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join } from "node:path";

/** The native tmux binary, if this machine has one (`TMUX_BIN` overrides for a machine with it elsewhere). */
export function nativeTmux(): string | undefined {
	const configured = process.env.TMUX_BIN;
	if (configured !== undefined && existsSync(configured)) {
		return configured;
	}
	const prefix = process.env.PREFIX === undefined ? [] : [join(process.env.PREFIX, "bin", "tmux")];
	return ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux", ...prefix].find(existsSync);
}

/** A private tmux server and the environment the case's server and terminal shells inherit (see the file's head). */
export type TmuxFixture = {
	readonly native: string;
	readonly dir: string;
	readonly home: string;
	/** Runs native tmux with `args` against the private socket. */
	readonly run: (args: readonly string[], options?: { readonly cwd?: string }) => string;
	readonly create: (name: string, cwd?: string) => void;
	readonly has: (name: string) => boolean;
	readonly list: () => readonly string[];
	/** Stops this fixture's server and waits until its socket closes before another server uses it. */
	readonly stopServer: () => Promise<void>;
	readonly cleanup: () => Promise<void>;
};

const NONE = "no server running";

/** Whether `error` is tmux saying no server runs on this fixture's socket. */
function noServer(error: unknown): boolean {
	return error instanceof Error && "stderr" in error && String(error.stderr).toLowerCase().includes(NONE);
}

/** Starts the private server environment for a case; throws if tmux isn't installed. */
export async function tmuxFixture(): Promise<TmuxFixture> {
	const native = nativeTmux();
	if (native === undefined) {
		throw new Error("tmux-fixture: tmux isn't installed on this machine");
	}
	const dir = await mkdtemp(join("/tmp", "roam-tmux-"));
	const home = join(dir, "home");
	// Explicit -S socket in this fixture's own temp directory, at tmux's default path so the server's tmux calls
	// (which rely on TMUX_TMPDIR) reach the same server.
	const socket = join(dir, `tmux-${process.getuid?.() ?? 0}`, "default");
	await mkdir(home);
	await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
	const saved = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		TMUX_TMPDIR: process.env.TMUX_TMPDIR,
		TMUX: process.env.TMUX,
		TMUX_PANE: process.env.TMUX_PANE,
	};
	process.env.PATH = `${dirname(native)}:${process.env.PATH ?? ""}`;
	process.env.HOME = home;
	process.env.TMUX_TMPDIR = dir;
	delete process.env.TMUX;
	delete process.env.TMUX_PANE;
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, SHELL: "/bin/sh", TMUX_TMPDIR: dir };
	delete env.TMUX;
	delete env.TMUX_PANE;
	// `-u` keeps UTF-8 session names under this suite's C locale, as tmux does for a UTF-8 terminal.
	const run = (args: readonly string[], options: { readonly cwd?: string } = {}): string =>
		execFileSync(native, ["-u", "-S", socket, ...args], {
			encoding: "utf8",
			env,
			...(options.cwd === undefined ? {} : { cwd: options.cwd }),
		});
	const stopServer = async (): Promise<void> => {
		try {
			run(["kill-server"]);
		} catch (error) {
			if (!noServer(error)) {
				throw error;
			}
		}
		const deadline = Date.now() + 5000;
		while (!(await socketClosed(socket))) {
			if (Date.now() >= deadline) {
				throw new Error(`tmux-fixture: socket ${socket} did not close`);
			}
			await new Promise((resolve) => {
				setTimeout(resolve, 10);
			});
		}
	};
	return {
		native,
		dir,
		home,
		run,
		create(name: string, cwd = dir): void {
			run(["new-session", "-d", "-s", name, "-c", cwd]);
		},
		has(name: string): boolean {
			try {
				run(["has-session", "-t", `=${name}:`]);
				return true;
			} catch {
				return false;
			}
		},
		list(): readonly string[] {
			try {
				return run(["list-sessions", "-F", "#{session_name}"])
					.split("\n")
					.filter((name) => name !== "");
			} catch (error) {
				if (noServer(error)) {
					return [];
				}
				throw error;
			}
		},
		stopServer,
		async cleanup(): Promise<void> {
			try {
				await stopServer();
			} catch {
				// No server ran, or it is already gone.
			}
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) {
					delete process.env[name];
				} else {
					process.env[name] = value;
				}
			}
			await rm(dir, { recursive: true, force: true });
		},
	};
}

/** Whether the server's Unix socket has closed: removed, or refusing connections (even if the server is a zombie). */
function socketClosed(path: string): Promise<boolean> {
	if (!existsSync(path)) {
		return Promise.resolve(true);
	}
	return new Promise((resolve, reject) => {
		const connection = connect(path);
		connection.once("connect", () => {
			connection.destroy();
			resolve(false);
		});
		connection.once("error", (error: Error) => {
			const code = error instanceof Error && "code" in error ? error.code : undefined;
			if (code === "ENOENT" || code === "ECONNREFUSED") {
				connection.destroy();
				resolve(true);
			} else {
				reject(error);
			}
		});
	});
}
