// Git on a machine, as reviews run it: the program itself (no shell), in a repository whose configuration is untrusted.
// No optional locks (the agent's own git never waits on a review), no prompts, no pager, no system configuration, no
// fsmonitor, literal pathspecs, and every clean, smudge and process filter the configuration names turned off, so
// reading a diff runs no program of the repository's choosing. Stdout is kept to a bound: past it the command is
// stopped and its output answered cut.

import { type Context, invalid, withCancel } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import { messages } from "./messages.ts";

/** What a git command answered: its exit code, its stdout (cut at the bound: `cut`), its stderr's start. */
export type GitOutput = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly cut: boolean;
};

/** How long a review's git command may run, in seconds (the unit of `exec`'s `timeout`). */
const GIT_TIMEOUT_SECONDS = 15;

/** The stderr a failure's words keep. */
const STDERR_MAX = 4 * 1024;

/** Per-call options for `Git` commands. */
export type GitCallOptions = {
	/**
	 * Allows pathspec magic (e.g. `:(exclude,literal)<path>`) instead of forcing global `--literal-pathspecs`.
	 * Only for internal callers that wrap every user path in explicit `:(...,literal)` magic.
	 */
	readonly magicPathspecs?: boolean;
	/**
	 * Streams stdout chunks incrementally instead of buffering up to `limit` and stopping early.
	 * The process runs to completion with its real exit code.
	 */
	readonly onStdout?: (chunk: string) => void;
};

/** The environment every command runs with: nothing waits on a person, nothing reads the system's configuration. */
const GIT_ENV: Record<string, string> = {
	GIT_OPTIONAL_LOCKS: "0",
	GIT_NO_LAZY_FETCH: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_LITERAL_PATHSPECS: "1",
	GIT_PAGER: "cat",
	LC_ALL: "C",
};

const GIT_MAGIC_ENV: Record<string, string> = {
	...GIT_ENV,
	GIT_LITERAL_PATHSPECS: "0",
};

/** The environment write commands run with: also disables interactive editors. */
const GIT_WRITE_ENV: Record<string, string> = {
	...GIT_ENV,
	GIT_EDITOR: "false",
};

const GIT_WRITE_MAGIC_ENV: Record<string, string> = {
	...GIT_MAGIC_ENV,
	GIT_EDITOR: "false",
};

/** Explicit allowlist of git subcommands permitted through `Git.write` / `Git.mustWrite`. */
export const ALLOWED_WRITE_COMMANDS: ReadonlySet<string> = new Set(["add", "reset", "restore", "rm", "commit"]);

/** A repository's git: its commands run in `cwd`, each with the filter overrides read once for it. */
export class Git {
	readonly #env: ExecutionEnv;
	readonly #cwd: string;
	#filters: Promise<readonly string[]> | undefined;

	constructor(env: ExecutionEnv, cwd: string) {
		this.#env = env;
		this.#cwd = cwd;
	}

	/** Runs `git <args>` hardened, its stdout kept to `limit` characters (or streamed when `options.onStdout` is set). */
	async run(args: readonly string[], limit: number, context: Context, options?: GitCallOptions): Promise<GitOutput> {
		const filters = await this.#filterOverrides(context);
		const magic = options?.magicPathspecs === true;
		const baseFlags = magic ? HARDENED_MAGIC : HARDENED;
		const env = magic ? GIT_MAGIC_ENV : GIT_ENV;
		return this.#capture(["git", ...baseFlags, ...filters, ...args], limit, env, context, {
			cancelOnCut: options?.onStdout === undefined,
			onStdout: options?.onStdout,
		});
	}

	/** As `run`, refused in the command's words unless it exits 0. */
	async must(args: readonly string[], limit: number, context: Context, options?: GitCallOptions): Promise<GitOutput> {
		const out = await this.run(args, limit, context, options);
		if (out.exitCode !== 0) throw failed(args, out.stderr, out.stdout);
		return out;
	}

	/**
	 * Runs an allowlisted working-tree write command (`ALLOWED_WRITE_COMMANDS`), hardened against untrusted filters,
	 * prompts, and editors. Refused if the subcommand is not in `ALLOWED_WRITE_COMMANDS`.
	 * Never cancels a mutating command mid-flight when stdout exceeds `limit`; drains remaining output until exit.
	 */
	async write(args: readonly string[], limit: number, context: Context, options?: GitCallOptions): Promise<GitOutput> {
		const command = args[0] ?? "";
		if (!ALLOWED_WRITE_COMMANDS.has(command))
			throw invalid("args", `git: write command "${command}" is not allowed`, {
				message: messages.message("disallowedWrite", command),
			});
		const filters = await this.#filterOverrides(context);
		const magic = options?.magicPathspecs === true;
		const baseFlags = magic ? HARDENED_MAGIC : HARDENED;
		const env = magic ? GIT_WRITE_MAGIC_ENV : GIT_WRITE_ENV;
		return this.#capture(["git", ...baseFlags, ...WRITE_HARDENED, ...filters, ...args], limit, env, context, {
			cancelOnCut: false,
			onStdout: options?.onStdout,
		});
	}

	/** As `write`, refused in the command's words unless it exits 0. */
	async mustWrite(
		args: readonly string[],
		limit: number,
		context: Context,
		options?: GitCallOptions,
	): Promise<GitOutput> {
		const out = await this.write(args, limit, context, options);
		if (out.exitCode !== 0) throw failed(args, out.stderr, out.stdout);
		return out;
	}

	/**
	 * The overrides that turn off every filter driver the configuration names: a clean or process filter runs on a
	 * stat-dirty file during status and diff. Read once per repository object (one call's lifetime).
	 */
	#filterOverrides(context: Context): Promise<readonly string[]> {
		this.#filters ??= this.#capture(
			["git", ...HARDENED, "config", "--name-only", "--get-regexp", "^filter\\."],
			64 * 1024,
			GIT_ENV,
			context,
			{ cancelOnCut: true },
		).then((out) => {
			const drivers = new Set<string>();
			for (const line of out.stdout.split("\n")) {
				const name = /^filter\.(.+)\.[^.]+$/.exec(line.trim())?.[1];
				if (name !== undefined) drivers.add(name);
			}
			return [...drivers].flatMap((name) => [
				"-c",
				`filter.${name}.clean=`,
				"-c",
				`filter.${name}.smudge=`,
				"-c",
				`filter.${name}.process=`,
				"-c",
				`filter.${name}.required=false`,
			]);
		});
		return this.#filters;
	}

	async #capture(
		argv: readonly string[],
		limit: number,
		env: Record<string, string>,
		context: Context,
		options: { readonly cancelOnCut: boolean; readonly onStdout?: ((chunk: string) => void) | undefined },
	): Promise<GitOutput> {
		const run = withCancel(context);
		let stdout = "";
		let stderr = "";
		let cut = false;
		const result = await this.#env.exec(
			argv,
			{
				cwd: this.#cwd,
				timeout: GIT_TIMEOUT_SECONDS,
				env,
				onOutput: (text, _context, info) => {
					if (info.stream === "stderr") {
						if (stderr.length < STDERR_MAX) stderr += text;
						return;
					}
					if (options.onStdout !== undefined) {
						options.onStdout(text);
						return;
					}
					if (cut) return;
					stdout += text;
					if (stdout.length > limit) {
						stdout = stdout.slice(0, limit);
						cut = true;
						if (options.cancelOnCut) run.cancel(new Error("git: output bound reached"));
					}
				},
			},
			run.context,
		);
		if (result.ok) return { exitCode: result.value.exitCode, stdout, stderr: stderr.slice(0, STDERR_MAX), cut };
		if (cut && options.cancelOnCut) return { exitCode: 0, stdout, stderr: "", cut };
		context.abortSignal?.throwIfAborted();
		const words =
			result.error.code === "timeout"
				? "it took too long"
				: result.error.code === "spawn_error"
					? "git is not installed on this machine"
					: result.error.message;
		throw invalid("args", `git: ${words}`, { message: messages.message("failed", words) });
	}
}

/** Hardening options shared by every command, without `--literal-pathspecs` (used with explicit `:(...,literal)` magic). */
const HARDENED_MAGIC = [
	"--no-optional-locks",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.quotepath=off",
	"-c",
	"core.pager=cat",
	"-c",
	"diff.external=",
	"-c",
	"diff.noprefix=false",
	"-c",
	"diff.mnemonicprefix=false",
	"-c",
	"color.ui=false",
];

/** The options every command runs with by default (see the file's head): always treats pathspecs literally. */
const HARDENED = ["--literal-pathspecs", ...HARDENED_MAGIC];

/** Extra hardening options for write commands: never spawn an interactive editor. */
const WRITE_HARDENED = ["-c", "core.editor=false"];

/** The refusal of a command that failed: its first non-empty line of stderr, falling back to stdout. */
function failed(args: readonly string[], stderr: string, stdout = "") {
	const text = stderr.trim() !== "" ? stderr.trim() : stdout.trim();
	const words = text.split("\n")[0] ?? "";
	return invalid("args", `git ${args[0] ?? ""}: ${words}`, { message: messages.message("failed", words) });
}
