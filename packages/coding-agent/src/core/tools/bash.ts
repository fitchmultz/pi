import {
	DEFAULT_SEARCH_TIMEOUT_SECONDS,
	formatShellSearchTimeoutMessage,
	MAX_SEARCH_TIMEOUT_SECONDS,
	resolveShellTimeout,
} from "@earendil-works/pi-durable/tools/search-bounds";
import { type Static, Type } from "typebox";
import { getShellEnv } from "../../utils/shell.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import {
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	createLocalBashOperations,
	createLocalShellOperations,
	ShellTimeoutError,
} from "./local-shell.ts";
import { type FullOutput, OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { BASH_UPDATE_THROTTLE_MS, createShellRenderers } from "./renderers/bash.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	STRUCTURED_MAX_BYTES,
	type TruncationResult,
	truncateShellFailure,
} from "./truncate.ts";

/**
 * Foreground commands without an explicit timeout stop after this long, so a silent hang cannot block a
 * session until someone aborts it; longer work belongs in background_command. Comparable agent shells
 * bound the no-timeout call similarly: Claude Code stops foreground Bash at 120 s
 * (BASH_DEFAULT_TIMEOUT_MS), Codex unified exec at 10 s (DEFAULT_EXEC_COMMAND_TIMEOUT_MS in
 * codex-rs/core/src/exec.rs), and Gemini CLI's shell at a 300 s limit (tools.shell.inactivityTimeout).
 */
export const DEFAULT_TIMEOUT_SECONDS = 120;

/** Hard maximum for an explicit foreground timeout in seconds; longer work belongs in background_command. */
const MAX_TIMEOUT_SECONDS = 300;

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(
		Type.Number({
			description: `Timeout in seconds (optional, default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS})`,
		}),
	),
});

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands",
	guidelines: ["You can inspect PI_* environment variables for current model and session details."],
} as const;

export type BashToolInput = Static<typeof bashSchema>;

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * `output` is not limited like the model-facing output: callers decide how much of it reaches the model.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
}

export {
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	createLocalBashOperations,
	createLocalShellOperations,
	ShellTimeoutError,
};

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
}

function validateTimeout(timeout: number | undefined): void {
	if (timeout === undefined) return;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite positive number of seconds");
	}
	if (timeout > MAX_TIMEOUT_SECONDS) {
		throw new Error(
			`Invalid timeout: ${timeout} seconds exceeds the maximum foreground timeout of ${MAX_TIMEOUT_SECONDS} seconds. Use background_command for longer commands.`,
		);
	}
}

export function createShellToolDefinition(
	cwd: string,
	config: ShellToolConfig,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	return {
		name: config.name,
		label: config.label,
		description: `Execute a ${config.shellName} command in the current working directory. Returns up to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB of stdout and stderr. Truncated output shows the end, plus the beginning on nonzero exit, with the full log saved to a temp file. For builds, test suites or watches expected to exceed 60 seconds, use background_command from the start. Commands without an explicit timeout stop after ${DEFAULT_TIMEOUT_SECONDS} seconds; pass a timeout up to ${MAX_TIMEOUT_SECONDS} seconds for longer foreground work, or use background_command for commands expected to exceed ${MAX_TIMEOUT_SECONDS} seconds. Filesystem and content searches time out after ${DEFAULT_SEARCH_TIMEOUT_SECONDS} seconds by default and at most ${MAX_SEARCH_TIMEOUT_SECONDS} seconds.`,
		promptSnippet: config.promptSnippet,
		promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ command, timeout }: { command: string; timeout?: number },
			signal?: AbortSignal,
			onUpdate?,
			ctx?: ExtensionContext,
		) {
			validateTimeout(timeout);
			const resolvedTimeout = resolveShellTimeout({
				command,
				shell: config.name === "powershell" ? "powershell" : "bash",
				requestedTimeout: timeout,
				defaultTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
			});
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				ctx?.cwd || cwd,
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);
			const output = new OutputAccumulator({ tempFilePrefix: config.tempFilePrefix });
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				const written = output.append(data);
				scheduleOutputUpdate();
				return written;
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				try {
					emitOutputUpdate();
				} finally {
					// The file path is only final after closing: a write can still fail while the file flushes.
					await output.closeTempFile();
				}
				return output.snapshot({ persistIfTruncated: true });
			};

			const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)", failedOutput?: FullOutput) => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, ...outputFileDetails(snapshot) };
					const file = snapshot.fullOutputFile;
					if (failedOutput !== undefined && file?.kind === "saved") {
						const preview = truncateShellFailure(truncation, failedOutput);
						return {
							text: `${preview.content}\n\n[Full output: ${file.path}]`,
							details: { ...details, truncation: preview },
						};
					}
					const fullOutput =
						file?.kind === "failed"
							? `Could not save the full output: ${file.error}`
							: `Full output: ${file?.path}`;
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const { shownBytes, totalBytes } = output.getPartialLineSize(truncation.content);
						text += `\n\n[Showing last ${formatSize(shownBytes)} of line ${startLine} (line is ${formatSize(totalBytes)}). ${fullOutput}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			const startedAt = performance.now();

			try {
				let exitCode: number | null;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout: resolvedTimeout.effectiveTimeoutSeconds,
						env: spawnContext.env,
					});
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text, details } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						if (resolvedTimeout.kind === "search") {
							const status = formatShellSearchTimeoutMessage({
								timeoutSeconds: resolvedTimeout.effectiveTimeoutSeconds,
								isDefaultTimeout: resolvedTimeout.isDefaultTimeout,
								clampedFromSeconds: resolvedTimeout.clampedFromSeconds,
								shellExit: err instanceof ShellTimeoutError ? err.shellExit : undefined,
							});
							return {
								content: [{ type: "text", text: appendStatus(text, status) }],
								details,
								isError: true,
							};
						}
						const timeoutSecs = err.message.split(":")[1];
						let status = `Command timed out after ${timeoutSecs} seconds`;
						if (timeout === undefined) {
							status += " (the default limit)";
						}
						if (err instanceof ShellTimeoutError && err.shellExit) {
							// Both facts matter: the command's real result, and that its background processes
							// were still writing output when the timeout hit (#11613).
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						if (timeout === undefined) {
							status += `\n\nUse background_command for long builds, tests, and watches. Pass an explicit timeout up to ${MAX_TIMEOUT_SECONDS} seconds if you need the foreground result in this turn.`;
						} else if (timeout === MAX_TIMEOUT_SECONDS) {
							status += `\n\nUse background_command for commands that need longer than ${MAX_TIMEOUT_SECONDS} seconds.`;
						}
						// Do not return structuredContent: a timeout can have no exit code, and scripts must
						// still reject even if the shell had exited before its output pipes closed.
						return {
							content: [{ type: "text", text: appendStatus(text, status) }],
							details,
							isError: true,
						};
					}
					throw err;
				}

				const snapshot = await finishOutput();
				if (exitCode === null) {
					throw new Error(appendStatus(formatOutput(snapshot).text, "Command terminated without an exit code"));
				}
				const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
				const fullOutput = await output.readFullOutput(STRUCTURED_MAX_BYTES);
				const { text: outputText, details } = formatOutput(
					snapshot,
					undefined,
					exitCode !== 0 ? fullOutput : undefined,
				);
				const structuredContent: BashToolOutput = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "saved"
						? { full_output_path: snapshot.fullOutputFile.path }
						: {}),
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "failed"
						? { full_output_error: snapshot.fullOutputFile.error }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: wallTimeSeconds,
				};
				if (exitCode !== 0) {
					return {
						content: [{ type: "text", text: appendStatus(outputText, `Command exited with code ${exitCode}`) }],
						details,
						structuredContent,
						isError: true,
					};
				}
				return { content: [{ type: "text", text: outputText }], details, structuredContent };
			} finally {
				clearUpdateTimer();
			}
		},
		...createShellRenderers(config.prompt),
	};
}

/** Where a snapshot's full output went: its file, or why it could not be saved. */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

const bashToolConfig: ShellToolConfig = {
	name: "bash",
	label: "bash",
	shellName: "bash",
	prompt: "$",
	promptSnippet: bashToolSystemPromptContribution.snippet,
	promptGuidelines: bashToolSystemPromptContribution.guidelines,
	tempFilePrefix: "pi-bash",
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	return createShellToolDefinition(cwd, bashToolConfig, options);
}

export function createBashTool(cwd: string, options?: BashToolOptions): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
