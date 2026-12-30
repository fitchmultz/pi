import type { Context } from "@earendil-works/chord/context";
import { sanitizeOutput } from "@earendil-works/chord/output";
import { bool, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import {
	type BinaryReader,
	type ExecutionEnv,
	type ExecutionError,
	rangeDecoder,
	StreamDecoder,
} from "../env/index.ts";
import { defineTool } from "../harness/define.ts";
import type {
	RetainedOutput,
	ToolDiagnostic,
	ToolExecutionApi,
	ToolExecutionResult,
	ToolRegistration,
} from "../harness/types.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatLimit,
	formatSize,
	STRUCTURED_MAX_BYTES,
	type TruncationResult,
	truncateShellFailure,
	utf8ByteLength,
} from "../truncate.ts";
import { requireEnv } from "./env.ts";
import {
	DEFAULT_SEARCH_TIMEOUT_SECONDS,
	formatShellSearchTimeoutMessage,
	MAX_SEARCH_TIMEOUT_SECONDS,
	resolveShellTimeout,
	type ShellTimeout,
} from "./search-bounds.ts";

/** Default foreground timeout in seconds when no explicit `timeout` argument is supplied. */
export const DEFAULT_TIMEOUT_SECONDS = 120;

/** Hard maximum for an explicit foreground timeout in seconds; longer work should be split into shorter commands. */
const MAX_TIMEOUT_SECONDS = 300;

// Open objects, as the tools accepted extra arguments when their schemas were TypeBox's.
const bashSchema = obj(
	{
		command: str({ description: "Bash command to execute" }),
		timeout: opt(
			num({
				description: `Timeout in seconds (optional, default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS})`,
			}),
		),
	},
	{ open: true },
);

const powershellSchema = obj(
	{
		command: str({ description: "PowerShell command to execute" }),
		timeout: opt(
			num({
				description: `Timeout in seconds (optional, default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS})`,
			}),
		),
	},
	{ open: true },
);

/** What a program that calls `bash` or `powershell` receives. */
const shellStructuredOutputSchema = obj(
	{
		output: str({
			description:
				"Combined stdout and stderr, whole up to 1 MiB (or the tool's own byte limit, when higher). Longer output keeps its start and end around an omission marker; when the full output's file cannot be read, only its end.",
		}),
		truncated: bool({ description: "Whether `output` omits part of the command's output" }),
		fullOutputPath: opt(str({ description: "File with the complete output, when it was spilled" })),
		exitCode: num(),
	},
	{ open: true },
);

export type BashToolInput = Static<typeof bashSchema>;
export type PowerShellToolInput = Static<typeof powershellSchema>;
export type ShellStructuredOutput = Static<typeof shellStructuredOutputSchema>;

/** A command about to run, which `prepare` may change: the script, its working directory and environment. */
export interface BashExecution {
	command: string;
	cwd: string;
	env: Record<string, string>;
	inheritEnv: boolean;
}

export type BashPrepare = (execution: BashExecution, api: ToolExecutionApi, context: Context) => void | Promise<void>;

/**
 * The most output a shell call returns to the model, as its retained tail; past either, the whole output is spilled to a
 * file, from which a call another tool makes gets more (`PROGRAM_OUTPUT_BYTES`).
 */
export interface ShellOutputOptions {
	/** Default `DEFAULT_MAX_LINES`. */
	maxLines?: number;
	/** Default `DEFAULT_MAX_BYTES`. */
	maxBytes?: number;
}

export interface BashToolOptions extends ShellOutputOptions {
	commandPrefix?: string;
	prepare?: BashPrepare;
}

export interface PowerShellToolOptions extends ShellOutputOptions {
	/** Lines run before each command. */
	commandPrefix?: string;
	prepare?: BashPrepare;
	/** PowerShell programs to try in order; default `pwsh`, then `powershell`. A program that cannot start is skipped. */
	programs?: readonly string[];
}

/** A shell call's output limits, the defaults filled in. */
type ShellLimits = { readonly maxLines: number; readonly maxBytes: number };

/** `options`' output limits, the defaults filled in. */
function shellLimits(options: ShellOutputOptions | undefined): ShellLimits {
	return { maxLines: options?.maxLines ?? DEFAULT_MAX_LINES, maxBytes: options?.maxBytes ?? DEFAULT_MAX_BYTES };
}

/** What a shell tool's description says of its output, within `limits`. */
function outputLine({ maxLines, maxBytes }: ShellLimits): string {
	return `Returns up to ${maxLines} lines or ${formatLimit(maxBytes)} of stdout and stderr. Truncated output shows the end, plus the beginning on nonzero exit, with the full log saved to a temp file.`;
}

function validateTimeout(timeout: number | undefined): void {
	if (timeout === undefined) return;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite positive number of seconds");
	}
	if (timeout > MAX_TIMEOUT_SECONDS) {
		throw new Error(
			`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds. Split longer work into shorter commands or run it in the background if a background tool is available.`,
		);
	}
}

/** The execution of one call: the command with its prefix, in the environment's working directory, then `prepare`. */
async function prepareExecution(
	command: string,
	options: { commandPrefix?: string; prepare?: BashPrepare } | undefined,
	api: ToolExecutionApi,
	context: Context,
): Promise<BashExecution> {
	const { model, thinkingLevel } = await api.agent(context);
	// Shell environments are overlays, including on remote machines. Empty values shadow a parent Pi's
	// identity when there is no counterpart here (Durable has no coding-agent session file).
	const identity = {
		PI_SESSION_ID: String(api.conversationId),
		PI_SESSION_FILE: "",
		PI_PROVIDER: model?.provider ?? "",
		PI_MODEL: model?.modelId ?? "",
		PI_REASONING_LEVEL: thinkingLevel,
	};
	const execution: BashExecution = {
		command: options?.commandPrefix ? `${options.commandPrefix}\n${command}` : command,
		cwd: requireEnv(api).cwd,
		env: { ...identity },
		inheritEnv: true,
	};
	await options?.prepare?.(execution, api, context);
	// A hook can replace the whole overlay. Keep explicit overrides and fill any missing identity fields.
	execution.env = { ...identity, ...execution.env };
	return execution;
}

/**
 * Run each command form in turn until one starts, streaming output to `api.output()` within the retained window, and
 * turn the result into the tool's result: a spill diagnostic, an error result for a nonzero exit, and a thrown error for
 * a failure such as a timeout. The structured output has the output for programs (`programOutput`) and the exit code.
 */
async function runCommand(
	commands: readonly (string | readonly string[])[],
	execution: BashExecution,
	timeout: ShellTimeout,
	limits: ShellLimits,
	api: ToolExecutionApi,
	context: Context,
): Promise<ToolExecutionResult> {
	const env = requireEnv(api);
	let result: Awaited<ReturnType<typeof env.exec>> | undefined;
	for (const command of commands) {
		result = await env.exec(
			command,
			{
				cwd: execution.cwd,
				env: execution.env,
				inheritEnv: execution.inheritEnv,
				timeout: timeout.effectiveTimeoutSeconds,
				onOutput: (text, _context, info) => api.output(text, info.skipped),
				spill: { afterBytes: limits.maxBytes, afterLines: limits.maxLines },
				// An environment may then omit output outside the retained tail and report the omission.
				...(api.outputWindow === undefined ? {} : { window: api.outputWindow }),
			},
			context,
		);
		// A program that could not start produced no output; the next form may.
		if (result.ok || result.error.code !== "spawn_error") break;
	}
	if (result === undefined) throw new Error("No command to run");
	const spillPath = result.ok ? result.value.spillPath : result.error.spillPath;
	if (spillPath !== undefined) {
		api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${spillPath}` });
	}
	if (!result.ok) {
		if (result.error.code === "aborted" && context.abortSignal?.aborted) throw result.error;
		if (result.error.code === "timeout") {
			const { effectiveTimeoutSeconds, isDefaultTimeout, clampedFromSeconds } = timeout;
			const { exited } = result.error;
			throw new Error(
				timeout.kind === "search"
					? formatShellSearchTimeoutMessage({
							timeoutSeconds: effectiveTimeoutSeconds,
							isDefaultTimeout,
							...(clampedFromSeconds === undefined ? {} : { clampedFromSeconds }),
							...(exited === undefined
								? {}
								: {
										shellExit: {
											exitCode: exited.exitCode,
											afterSeconds: Math.round(exited.afterMs / 100) / 10,
										},
									}),
						})
					: timeoutMessage(effectiveTimeoutSeconds, exited, isDefaultTimeout),
			);
		}
		if (result.error.code === "aborted") throw new Error("Command aborted");
		throw result.error;
	}
	const exitCode = result.value.exitCode;
	const retained = api.retainedOutput();
	const window = api.outputWindow;
	// Read the spill once when either a program needs structured output or a nonzero exit needs opening+end preview.
	// A wrapper that transforms output unsets `outputWindow`; never bypass it by reading raw spilled bytes.
	let spilled: ProgramOutput | undefined;
	if (
		retained.truncated &&
		spillPath !== undefined &&
		window !== undefined &&
		(api.caller !== "model" || exitCode !== 0)
	) {
		const cap = Math.max(STRUCTURED_MAX_BYTES, window.maxBytes);
		spilled = await readSpill(env, spillPath, cap, context);
		// An abort fails the read too; it ends the call, which must not reach `afterTool` as a success.
		context.abortSignal?.throwIfAborted();
	}
	const programOut: ProgramOutput = api.caller === "model" || window === undefined ? retained : (spilled ?? retained);
	const structuredOutput: ShellStructuredOutput = {
		output: programOut.text,
		truncated: programOut.truncated,
		...(spillPath === undefined ? {} : { fullOutputPath: spillPath }),
		exitCode,
	};
	if (exitCode === 0) {
		const partial = partialLineDiagnostic(retained, spillPath);
		return partial === undefined ? { structuredOutput } : { structuredOutput, diagnostics: [partial] };
	}
	const exited: ToolDiagnostic = {
		severity: "error",
		code: "exit_code",
		message: `Command exited with code ${exitCode}`,
	};
	if (retained.truncated && spilled !== undefined) {
		const truncation = retainedToTruncationResult(retained, limits);
		const preview = truncateShellFailure(truncation, { content: spilled.text, truncated: spilled.truncated });
		const output = preview.content === "" ? [] : [{ type: "text" as const, text: preview.content }];
		if (preview.truncated) {
			const notice: ToolDiagnostic = {
				severity: "warn",
				code: "truncated",
				message: `Output truncated: showing beginning and end (${formatSize(preview.outputBytes)}). Full output: ${spillPath}`,
			};
			return { output, structuredOutput, isError: true, diagnostics: [exited, notice] };
		}
		return { output, structuredOutput, isError: true, diagnostics: [exited] };
	}
	const partial = partialLineDiagnostic(retained, spillPath);
	return {
		structuredOutput,
		isError: true,
		diagnostics: partial === undefined ? [exited] : [partial, exited],
	};
}

type ProgramOutput = { readonly text: string; readonly truncated: boolean };

function retainedToTruncationResult(retained: RetainedOutput, limits: ShellLimits): TruncationResult {
	const totalLines = retained.totalLines ?? 0;
	const totalBytes = retained.totalBytes ?? utf8ByteLength(retained.text);
	const outputLines = retained.outputLines ?? 0;
	const outputBytes = retained.outputBytes ?? utf8ByteLength(retained.text);
	return {
		content: retained.text,
		truncated: retained.truncated,
		truncatedBy: retained.truncated
			? outputLines >= limits.maxLines && outputBytes <= limits.maxBytes
				? "lines"
				: "bytes"
			: null,
		totalLines,
		totalBytes,
		outputLines,
		outputBytes,
		lastLinePartial: retained.lastLinePartial === true,
		firstLineExceedsLimit: false,
		maxLines: limits.maxLines,
		maxBytes: limits.maxBytes,
	};
}

function partialLineDiagnostic(retained: RetainedOutput, spillPath: string | undefined): ToolDiagnostic | undefined {
	if (!retained.truncated || !retained.lastLinePartial) return undefined;
	const startLine = Math.max(1, retained.totalLines - retained.outputLines + 1);
	const shownBytes = utf8ByteLength(retained.text.split("\n", 1)[0] ?? "");
	const fullOutput = spillPath === undefined ? "" : ` Full output: ${spillPath}`;
	return {
		severity: "info",
		code: "partial_line",
		message: `[Showing last ${formatSize(shownBytes)} of line ${startLine} (line is ${formatSize(retained.firstLineBytes)}).${fullOutput}]`,
	};
}

/**
 * The spilled output, sanitized like the retained one: whole within `maxBytes`, else its first and last halves of that
 * around a marker. `undefined` when the file cannot be read, or not all that is asked of it.
 */
async function readSpill(
	env: ExecutionEnv,
	path: string,
	maxBytes: number,
	context: Context,
): Promise<ProgramOutput | undefined> {
	const opened = await env.openBinaryReader(path, undefined, context);
	if (!opened.ok) return undefined;
	const reader = opened.value;
	try {
		const info = await reader.info(context);
		if (!info.ok) return undefined;
		const { size } = info.value;
		if (size <= maxBytes) {
			const whole = await readAll(reader, 0, size, context);
			return whole && { text: sanitizeOutput(new TextDecoder().decode(whole)), truncated: false };
		}
		const half = Math.floor(maxBytes / 2);
		const head = await readAll(reader, 0, half, context);
		const tail = head && (await readAll(reader, size - half, half, context));
		if (tail === undefined) return undefined;
		// A character cut by the tail's start: at most three continuation bytes, though output that is not UTF-8 may have
		// any number in a row. The head's decoder holds back the one its end cuts, which `omitted` leaves uncounted.
		let start = 0;
		while (start < 3 && ((tail[start] ?? 0) & 0xc0) === 0x80) start++;
		const first = sanitizeOutput(new StreamDecoder().decode(head));
		const last = sanitizeOutput(rangeDecoder().decode(tail.subarray(start)));
		const omitted = size - 2 * half + start;
		return { text: `${first}\n\n[... ${omitted} bytes omitted ...]\n\n${last}`, truncated: true };
	} finally {
		await reader.close(context);
	}
}

/** Exactly `length` bytes at `offset`; `undefined` on a failure, or when the file ends before, cut since its size was read. */
async function readAll(
	reader: BinaryReader,
	offset: number,
	length: number,
	context: Context,
): Promise<Uint8Array | undefined> {
	const read = await reader.read(offset, length, context);
	return read.ok && read.value.length === length ? read.value : undefined;
}

/**
 * A timeout's message. When the shell had exited before the deadline, it gives the shell's exit code, so a command that
 * finished and failed is not taken for a slow one: only background processes kept writing to its output (pi #11613).
 */
function timeoutMessage(timeout: number, exited: ExecutionError["exited"], isDefaultTimeout: boolean): string {
	const timedOut = `Command timed out after ${timeout} seconds${isDefaultTimeout ? " (the default limit)" : ""}`;
	const detail =
		exited === undefined
			? timedOut
			: `${timedOut}. The shell exited with code ${exited.exitCode} after ${Math.round(exited.afterMs / 100) / 10} seconds, but background processes it started kept writing output until the timeout.`;
	if (!isDefaultTimeout) {
		return timeout === MAX_TIMEOUT_SECONDS ? `${detail}\n\nSplit longer work into shorter commands.` : detail;
	}
	return `${detail}\n\nPass an explicit timeout up to ${MAX_TIMEOUT_SECONDS} seconds if you need the foreground result in this turn, or split longer work into shorter commands.`;
}

const searchLimitDescription = `Filesystem and content searches time out after ${DEFAULT_SEARCH_TIMEOUT_SECONDS} seconds by default and at most ${MAX_SEARCH_TIMEOUT_SECONDS} seconds.`;

/**
 * Runs a command through the environment's shell. Its output streams to `api.output()`, where the Harness keeps the
 * tail within the limits (`maxLines`, `maxBytes`; the defaults without them); the result content is that retained output. The retained window goes to the
 * environment, which may omit output outside it and report how much it omitted, so dropped counts stay exact. Output
 * beyond the limits is spilled to a file whose path is reported as a diagnostic. A nonzero exit is an error result with
 * the exit code; a timeout throws, which makes an error result that still carries the output and diagnostics.
 */
export function createBashTool(options?: BashToolOptions): ToolRegistration<typeof bashSchema> {
	const limits = shellLimits(options);
	return defineTool({
		name: "bash",
		description: `Execute a bash command in the current working directory. ${outputLine(limits)} If a background command tool is available, use it for builds, test suites, or watches expected to exceed 60 seconds. Commands without an explicit timeout stop after ${DEFAULT_TIMEOUT_SECONDS} seconds; pass an explicit timeout up to ${MAX_TIMEOUT_SECONDS} seconds for longer foreground work. ${searchLimitDescription}`,
		parameters: bashSchema,
		structuredOutputSchema: shellStructuredOutputSchema,
		outputLimits: { ...limits, retain: "tail" },
		async execute(args, api, context) {
			validateTimeout(args.timeout);
			const timeout = resolveShellTimeout({
				command: args.command,
				requestedTimeout: args.timeout,
				defaultTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
			});
			const execution = await prepareExecution(args.command, options, api, context);
			return runCommand([execution.command], execution, timeout, limits, api, context);
		},
	});
}

/** Output in UTF-8 whatever the console's code page, as the coding agent's `powershell` tool does. */
const UTF8_OUTPUT = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}";
const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"] as const;

/**
 * Runs a PowerShell command, like `bash` but through PowerShell instead of the environment's shell: `pwsh` (PowerShell
 * 7), else Windows PowerShell, started directly with the command as an argument, so no other shell parses it.
 * PowerShell 7 telemetry is off unless `prepare` set `POWERSHELL_TELEMETRY_OPTOUT`.
 */
export function createPowerShellTool(options?: PowerShellToolOptions): ToolRegistration<typeof powershellSchema> {
	const programs = options?.programs ?? ["pwsh", "powershell"];
	const limits = shellLimits(options);
	return defineTool({
		name: "powershell",
		description: `Execute a PowerShell command in the current working directory. ${outputLine(limits)} If a background command tool is available, use it for builds, test suites, or watches expected to exceed 60 seconds. Commands without an explicit timeout stop after ${DEFAULT_TIMEOUT_SECONDS} seconds; pass an explicit timeout up to ${MAX_TIMEOUT_SECONDS} seconds for longer foreground work. ${searchLimitDescription}`,
		parameters: powershellSchema,
		structuredOutputSchema: shellStructuredOutputSchema,
		outputLimits: { ...limits, retain: "tail" },
		async execute(args, api, context) {
			validateTimeout(args.timeout);
			const timeout = resolveShellTimeout({
				command: args.command,
				shell: "powershell",
				requestedTimeout: args.timeout,
				defaultTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
			});
			const execution = await prepareExecution(args.command, options, api, context);
			const script = `${UTF8_OUTPUT}\n${execution.command}`;
			const commands = programs.map((program) => [program, ...POWERSHELL_ARGS, script]);
			// pwsh spends ~25 ms of every start on telemetry, and this starts one per command.
			const env = { POWERSHELL_TELEMETRY_OPTOUT: "1", ...execution.env };
			return runCommand(commands, { ...execution, env }, timeout, limits, api, context);
		},
	});
}
