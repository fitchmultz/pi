import { statSync } from "node:fs";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../../core/extensions/types.ts";
import { isExternalChangeWorkingDirSourceInfo, parseExecutionCwdReply } from "../../core/session-cwd.ts";
import { formatExpandKeyHint, formatExpandMoreHint } from "../../core/tools/render-utils.ts";
import { VisualLinePreview } from "../../modes/interactive/components/visual-truncate.ts";
import { resolvePath } from "../../utils/paths.ts";
import { getShellEnv } from "../../utils/shell.ts";
import {
	type BackgroundCommandJob,
	backgroundCommandFinished,
	cancelBackgroundCommand,
	findBackgroundCommandDirectory,
	listBackgroundCommands,
	NO_BACKGROUND_JOB,
	readBackgroundCommand,
	startBackgroundCommand,
	summarizeBackgroundCommand,
} from "./jobs.ts";
import { backgroundCommandOutputTail } from "./output-tail.ts";
import { markTerminalReplies } from "./receipts.ts";

const schema = Type.Object({
	action: StringEnum(["start", "status", "cancel"] as const, {
		description: 'Operation: "start", "status" (omit id to list jobs), or "cancel"',
	}),
	command: Type.Optional(Type.String({ minLength: 1, description: "Shell command; required for start" })),
	cwd: Type.Optional(
		Type.String({ minLength: 1, description: "Absolute, ~, or relative to the current Bash working directory" }),
	),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds; no default" })),
	id: Type.Optional(
		Type.String({
			pattern: "^[a-f0-9-]{36}$",
			description: "Job ID from this session; required for cancel. Omit to list jobs",
		}),
	),
	activeOnly: Type.Optional(
		Type.Boolean({ description: "Status lists only: show starting/running jobs; default false" }),
	),
	offset: Type.Optional(Type.Integer({ description: "List offset after filtering; up to 20 jobs, newest first" })),
});
export type BackgroundCommandInput = Static<typeof schema>;
/** Rows of the call header before it is expanded: the row count of a collapsed codemode script. */
const COMMAND_PREVIEW_LINES = 10;
type Details =
	| (BackgroundCommandJob & { cancelRequested?: boolean; outputTail: string; guidance?: string })
	| { jobs: ReturnType<typeof summarizeBackgroundCommand>[]; total: number; nextOffset: number | null };

export function createBackgroundCommandTool(
	pi: ExtensionAPI,
	storage: (ctx: ExtensionContext) => string,
	{ hostWaits = false, onJobStarted }: { hostWaits?: boolean; onJobStarted?: (id: string) => void } = {},
): ToolDefinition<typeof schema, Details> {
	return {
		name: "background_command",
		label: "Background command",
		description:
			"Start a detached shell command, inspect status/output, or cancel it. Jobs and raw logs survive Pi exit/restart. Automatic completion reports status and logFile, with no output on success and up to 2KB/20 lines otherwise. Delivered after the foreground tool batch or when this session is idle or resumed. Explicit status includes up to 16KB/100 lines; read logFile for full output.",
		promptSnippet: "Run long commands without blocking; receive completion automatically, including after restart",
		promptGuidelines: [
			"Use background_command for long builds, tests and watches instead of &.",
			"After starting a job, do not sleep or poll its log. If nothing else is left, end the turn: the completion message wakes this session, and ending the turn does not end the task.",
			"To look at progress once, call background_command status with the job id.",
			...(hostWaits
				? []
				: ["Print-mode runs can exit before a job finishes; use bash when that run needs the result."]),
		],
		parameters: schema,
		// Scripts receive the complete job as a JSON string, even for a shortened start receipt.
		outputSchema: Type.String(),
		prepareArguments(input) {
			// Normalize just this placeholder before schema validation; all other arguments are unchanged.
			const args = input as BackgroundCommandInput;
			if (args?.action === "status" && args.id === "null") {
				const { id: _id, ...rest } = args;
				return rest;
			}
			return args;
		},
		async execute(callId, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			if ((params.offset ?? 0) < 0) throw new Error("offset must be >= 0");
			let details: Details;
			if (params.action === "status" && !params.id) {
				const root = findBackgroundCommandDirectory(ctx.sessionManager);
				const jobs = (root ? listBackgroundCommands(root) : []).filter(
					(job) => !params.activeOnly || !backgroundCommandFinished(job),
				);
				const offset = params.offset ?? 0;
				details = {
					jobs: jobs.slice(offset, offset + 20).map(summarizeBackgroundCommand),
					total: jobs.length,
					nextOffset: offset + 20 < jobs.length ? offset + 20 : null,
				};
			} else {
				let job: BackgroundCommandJob;
				if (params.action === "start") {
					const request: { sessionManager: ExtensionContext["sessionManager"]; result?: unknown } = {
						sessionManager: ctx.sessionManager,
					};
					pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
					let baseCwd = ctx.cwd;
					if (request.result !== undefined) {
						baseCwd = parseExecutionCwdReply(request.result);
					} else if (
						pi
							.getAllTools()
							.some(
								(tool) => tool.name === "change_dir" && isExternalChangeWorkingDirSourceInfo(tool.sourceInfo),
							) ||
						pi
							.getCommands()
							.some(
								(command) =>
									/^cwd(?::\d+)?$/.test(command.name) &&
									isExternalChangeWorkingDirSourceInfo(command.sourceInfo),
							)
					) {
						throw new Error(
							"Update pi-change-working-dir and restart Pi before starting background commands; the loaded owner cannot resolve its execution directory.",
						);
					}
					if (!params.command?.trim()) throw new Error("start requires command");
					const cwd = resolvePath(params.cwd ?? ".", baseCwd);
					try {
						if (!statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
					} catch (error) {
						if (params.cwd === "null" && error instanceof Error && "code" in error && error.code === "ENOENT") {
							throw new Error(
								`${error.message}\n"null" was treated as a literal directory name. To use the current working directory, omit cwd or pass JSON null.`,
								{ cause: error },
							);
						}
						throw error;
					}
					const settings = pi.getSettings();
					const env = {
						...getShellEnv(),
						PI_SESSION_ID: ctx.sessionManager.getSessionId(),
						PI_SESSION_FILE: ctx.sessionManager.getSessionFile(),
						PI_PROVIDER: ctx.model?.provider,
						PI_MODEL: ctx.model?.id,
						PI_REASONING_LEVEL: ctx.thinkingLevel,
					};
					const command = settings.shellCommandPrefix
						? `${settings.shellCommandPrefix}\n${params.command}`
						: params.command;
					job = await startBackgroundCommand(
						() => storage(ctx),
						params.command,
						{ command, cwd, env },
						{
							shellPath: settings.shellPath ? resolvePath(settings.shellPath) : undefined,
							timeout: params.timeout,
							signal,
						},
					);
					if (!signal?.aborted) onJobStarted?.(job.id);
				} else {
					if (!params.id) throw new Error(`${params.action} requires id`);
					const root = findBackgroundCommandDirectory(ctx.sessionManager);
					if (!root) throw new Error(NO_BACKGROUND_JOB);
					job =
						params.action === "cancel"
							? await cancelBackgroundCommand(root, params.id, signal)
							: readBackgroundCommand(root, params.id);
				}
				details = {
					...job,
					outputTail: backgroundCommandOutputTail(job),
					...(params.action === "cancel" && !backgroundCommandFinished(job) ? { cancelRequested: true } : {}),
					...(params.action === "start" && !hostWaits && (ctx.mode === "print" || ctx.mode === "json")
						? {
								guidance:
									"This is a one-shot print/JSON invocation. It will not wait automatically for this job after the agent ends. Report a still-running job as pending, with its ID and logFile; do not promise a later reply from this invocation. Do not rerun this command to wait for it. For future commands, use bash when this invocation must wait for a result. A saved session can be resumed later; an unsaved session has only its job files.",
							}
						: {}),
				};
			}
			const structuredContent = JSON.stringify(details, null, 2);
			// The model already has the command in its start call. Status by ID still identifies the command.
			const text =
				params.action === "start" ? JSON.stringify({ ...details, command: undefined }, null, 2) : structuredContent;
			const block = { type: "text" as const, text };
			if (
				params.action !== "start" &&
				"id" in details &&
				details.status !== "unknown" &&
				backgroundCommandFinished(details)
			) {
				markTerminalReplies(callId, block, [details.id]);
			}
			return { content: [block], details, structuredContent };
		},
		renderCall(args, theme, context) {
			const target = args.command ?? args.id?.slice(0, 8) ?? "";
			const text =
				theme.fg("toolTitle", theme.bold(`background ${args.action ?? ""}`)) +
				(target ? ` ${theme.fg("muted", target)}` : "");
			if (context.expanded) return new Text(text, 0, 0);
			// A command can be a whole script. Limit wrapped rows, as codemode does for its script.
			return new VisualLinePreview({
				text,
				maxVisualLines: COMMAND_PREVIEW_LINES,
				keep: "start",
				formatHint: (hidden) => formatExpandMoreHint(theme, `${hidden} more lines`, context.keyHint),
			});
		},
		renderResult(result, { expanded }, theme, context) {
			const detail = result.details;
			if (expanded && detail && !context.isError && context.args.action === "start") {
				return new Text(JSON.stringify(detail, null, 2), 0, 0);
			}
			// An error is shown in full, like an error of the built-in read tool.
			if (expanded || !detail || context.isError)
				return new Text(
					result.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n"),
					0,
					0,
				);
			// The status line stands for the whole record, which the expanded card shows.
			const hint = ` ${formatExpandKeyHint(theme, context.keyHint)}`;
			if (!("id" in detail))
				return new Text(
					(detail.total === 0
						? context.args.activeOnly
							? "No active background jobs"
							: "No background jobs"
						: `${detail.jobs.length} shown · ${detail.total} total`) + hint,
					0,
					0,
				);
			const running = !backgroundCommandFinished(detail);
			const label = detail.cancelRequested
				? "Cancellation requested"
				: !running
					? `Job ${detail.status}${detail.exitCode != null ? ` · exit ${detail.exitCode}` : ""}`
					: context.args.action === "start"
						? "Started in background"
						: `Snapshot: ${detail.status}`;
			return new Text(
				theme.fg(
					detail.status === "succeeded" ? "success" : running || detail.status === "cancelled" ? "muted" : "error",
					`${label} · ${detail.id.slice(0, 8)}`,
				) + hint,
				0,
				0,
			);
		},
	};
}
