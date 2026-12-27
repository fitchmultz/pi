import { statSync } from "node:fs";
import { copyJson } from "@earendil-works/chord/json";
import { StringEnum, type TextContent, validateToolArguments } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui/primitives";
import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../../core/extensions/types.ts";
import { isExternalChangeWorkingDirSourceInfo, parseExecutionCwdReply } from "../../core/session-cwd.ts";
import { formatExpandKeyHint, formatExpandMoreHint } from "../../core/tools/render-utils.ts";
import { VisualLinePreview } from "../../core/tools/visual-line-preview.ts";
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

type BackgroundCommandAction = "start" | "status" | "cancel";

const TOOL_NAME = "background_command";
const schema = Type.Object({
	action: Type.Unsafe<BackgroundCommandAction>(
		StringEnum(["start", "status", "cancel"], {
			description: 'Operation: "start", "status" (omit id to list jobs), or "cancel"',
		}),
	),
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
const ONE_SHOT_GUIDANCE =
	"This is a one-shot print/JSON invocation. It will not wait automatically for this job after the agent ends. Report a still-running job as pending, with its ID and logFile; do not promise a later reply from this invocation. Do not rerun this command to wait for it. For future commands, use bash when this invocation must wait for a result. A saved session can be resumed later; an unsaved session has only its job files.";

type JobDetails = BackgroundCommandJob & {
	cancelRequested?: boolean;
	outputTail: string;
	guidance?: string;
};
type ListDetails = {
	jobs: ReturnType<typeof summarizeBackgroundCommand>[];
	total: number;
	nextOffset: number | null;
};
type Details = JobDetails | ListDetails;
type ExecutionDetails = { kind: "job"; details: JobDetails } | { kind: "list"; details: ListDetails };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

function isBackgroundCommandInput(value: unknown): value is BackgroundCommandInput {
	return (
		isRecord(value) &&
		(value.action === "start" || value.action === "status" || value.action === "cancel") &&
		isOptionalString(value.command) &&
		isOptionalString(value.cwd) &&
		isOptionalString(value.id) &&
		(value.timeout === undefined || typeof value.timeout === "number") &&
		(value.offset === undefined || typeof value.offset === "number") &&
		(value.activeOnly === undefined || typeof value.activeOnly === "boolean")
	);
}

function hasExternalChangeWorkingDir(pi: ExtensionAPI): boolean {
	return (
		pi
			.getAllTools()
			.some((tool) => tool.name === "change_dir" && isExternalChangeWorkingDirSourceInfo(tool.sourceInfo)) ||
		pi
			.getCommands()
			.some(
				(command) =>
					/^cwd(?::\d+)?$/.test(command.name) && isExternalChangeWorkingDirSourceInfo(command.sourceInfo),
			)
	);
}

function resolveStartCwd(pi: ExtensionAPI, ctx: ExtensionContext, requestedCwd: string | undefined): string {
	const request: { sessionManager: ExtensionContext["sessionManager"]; result?: unknown } = {
		sessionManager: ctx.sessionManager,
	};
	pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
	let baseCwd = ctx.cwd;
	if (request.result !== undefined) {
		baseCwd = parseExecutionCwdReply(request.result);
	} else if (hasExternalChangeWorkingDir(pi)) {
		throw new Error(
			"Update pi-change-working-dir and restart Pi before starting background commands; the loaded owner cannot resolve its execution directory.",
		);
	}
	const cwd = resolvePath(requestedCwd ?? ".", baseCwd);
	try {
		if (!statSync(cwd).isDirectory()) {
			throw new Error(`Not a directory: ${cwd}`);
		}
	} catch (error) {
		if (requestedCwd === "null" && error instanceof Error && "code" in error && error.code === "ENOENT") {
			throw new Error(
				`${error.message}\n"null" was treated as a literal directory name. To use the current working directory, omit cwd or pass JSON null.`,
				{ cause: error },
			);
		}
		throw error;
	}
	return cwd;
}

function listJobsDetails(ctx: ExtensionContext, params: BackgroundCommandInput): ListDetails {
	const root = findBackgroundCommandDirectory(ctx.sessionManager);
	const jobs = (root !== undefined ? listBackgroundCommands(root) : []).filter(
		(job) => params.activeOnly !== true || !backgroundCommandFinished(job),
	);
	const offset = params.offset ?? 0;
	return {
		jobs: jobs.slice(offset, offset + 20).map(summarizeBackgroundCommand),
		total: jobs.length,
		nextOffset: offset + 20 < jobs.length ? offset + 20 : null,
	};
}

interface StartActionCall {
	pi: ExtensionAPI;
	storage: (ctx: ExtensionContext) => string;
	ctx: ExtensionContext;
	params: BackgroundCommandInput;
	signal: AbortSignal | undefined;
	onJobStarted?: (id: string) => void;
}

function buildStartEnv(ctx: ExtensionContext): Record<string, string | undefined> {
	return {
		...getShellEnv(),
		PI_SESSION_ID: ctx.sessionManager.getSessionId(),
		PI_SESSION_FILE: ctx.sessionManager.getSessionFile(),
		PI_PROVIDER: ctx.model?.provider,
		PI_MODEL: ctx.model?.id,
		PI_REASONING_LEVEL: ctx.thinkingLevel,
	};
}

function resolveStartCommand(commandPrefix: string | undefined, command: string): string {
	return commandPrefix !== undefined && commandPrefix !== "" ? `${commandPrefix}\n${command}` : command;
}

function resolveStartShellPath(shellPath: string | undefined): string | undefined {
	return shellPath !== undefined && shellPath !== "" ? resolvePath(shellPath) : undefined;
}

async function runStartAction(call: StartActionCall): Promise<BackgroundCommandJob> {
	const { pi, storage, ctx, params, signal, onJobStarted } = call;
	if (params.command === undefined || params.command.trim() === "") {
		throw new Error("start requires command");
	}
	const cwd = resolveStartCwd(pi, ctx, params.cwd);
	const settings = pi.getSettings();
	const job = await startBackgroundCommand(
		() => storage(ctx),
		params.command,
		{ command: resolveStartCommand(settings.shellCommandPrefix, params.command), cwd, env: buildStartEnv(ctx) },
		{
			shellPath: resolveStartShellPath(settings.shellPath),
			timeout: params.timeout,
			signal,
		},
	);
	if (signal?.aborted !== true) {
		onJobStarted?.(job.id);
	}
	return job;
}

async function runJobAction(
	params: BackgroundCommandInput,
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
): Promise<BackgroundCommandJob> {
	if (params.id === undefined || params.id === "") {
		throw new Error(`${params.action} requires id`);
	}
	const root = findBackgroundCommandDirectory(ctx.sessionManager);
	if (root === undefined) {
		throw new Error(NO_BACKGROUND_JOB);
	}
	return params.action === "cancel"
		? await cancelBackgroundCommand(root, params.id, signal)
		: readBackgroundCommand(root, params.id);
}

function buildJobDetails(
	params: BackgroundCommandInput,
	job: BackgroundCommandJob,
	ctx: ExtensionContext,
	hostWaits: boolean,
): JobDetails {
	const cancelRequested = params.action === "cancel" && !backgroundCommandFinished(job);
	const includeGuidance = params.action === "start" && !hostWaits && (ctx.mode === "print" || ctx.mode === "json");
	return {
		...job,
		outputTail: backgroundCommandOutputTail(job),
		...(cancelRequested ? { cancelRequested: true } : {}),
		...(includeGuidance ? { guidance: ONE_SHOT_GUIDANCE } : {}),
	};
}

function formatListSummary(detail: ListDetails, activeOnly: boolean | undefined): string {
	if (detail.total > 0) {
		return `${detail.jobs.length} shown · ${detail.total} total`;
	}
	return activeOnly === true ? "No active background jobs" : "No background jobs";
}

function formatJobLabel(detail: JobDetails, action: BackgroundCommandAction, running: boolean): string {
	if (detail.cancelRequested === true) {
		return "Cancellation requested";
	}
	if (!running) {
		const exitSuffix = detail.exitCode !== undefined && detail.exitCode !== null ? ` · exit ${detail.exitCode}` : "";
		return `Job ${detail.status}${exitSuffix}`;
	}
	return action === "start" ? "Started in background" : `Snapshot: ${detail.status}`;
}

function jobTone(detail: JobDetails, running: boolean): "success" | "muted" | "error" {
	if (detail.status === "succeeded") {
		return "success";
	}
	if (running || detail.status === "cancelled") {
		return "muted";
	}
	return "error";
}

function shouldMarkTerminalReply(params: BackgroundCommandInput, job: JobDetails): boolean {
	return params.action !== "start" && job.status !== "unknown" && backgroundCommandFinished(job);
}

async function resolveExecutionDetails(call: StartActionCall, hostWaits: boolean): Promise<ExecutionDetails> {
	const { ctx, params, signal } = call;
	if (params.action === "status" && (params.id === undefined || params.id === "")) {
		return { kind: "list", details: listJobsDetails(ctx, params) };
	}
	const job = params.action === "start" ? await runStartAction(call) : await runJobAction(params, ctx, signal);
	return { kind: "job", details: buildJobDetails(params, job, ctx, hostWaits) };
}

export function createBackgroundCommandTool(
	pi: ExtensionAPI,
	storage: (ctx: ExtensionContext) => string,
	{ hostWaits = false, onJobStarted }: { hostWaits?: boolean; onJobStarted?: (id: string) => void } = {},
): ToolDefinition<typeof schema, Details | undefined> {
	return {
		name: TOOL_NAME,
		label: "Background command",
		description:
			"Start a detached shell command, inspect status/output, or cancel it. Jobs and raw logs survive Pi exit/restart. Automatic completion reports status and logFile, with no output on success and up to 2KB/20 lines otherwise. Delivered after the foreground tool batch or when this session is idle or resumed. Explicit status includes up to 16KB/100 lines; read logFile for full output. Codemode returns JSON text. Use `JSON.parse(await tools.background_command(args))` to access fields.",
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
			const candidate =
				isRecord(input) && input.action === "status" && input.id === "null"
					? (({ id: _id, ...rest }) => rest)(input)
					: input;
			if (isBackgroundCommandInput(candidate)) {
				return candidate;
			}
			// Use the normal validator for field errors and coercions such as null optional values.
			const args = isRecord(candidate) ? copyJson(candidate, { omitUndefinedProperties: true }) : {};
			const validated: unknown = validateToolArguments(
				{ name: TOOL_NAME, description: "", parameters: schema },
				{ type: "toolCall", id: "", name: TOOL_NAME, arguments: isRecord(args) ? args : {} },
			);
			if (isBackgroundCommandInput(validated)) {
				return validated;
			}
			throw new Error(`Invalid arguments for tool "${TOOL_NAME}"`);
		},
		async execute(callId, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			if ((params.offset ?? 0) < 0) {
				throw new Error("offset must be >= 0");
			}
			const execution = await resolveExecutionDetails({ pi, storage, ctx, params, signal, onJobStarted }, hostWaits);
			const { details } = execution;
			const structuredContent = JSON.stringify(details);
			// The model already has the command in its start call. Status by ID still identifies the command.
			const text =
				params.action === "start" ? JSON.stringify({ ...details, command: undefined }) : structuredContent;
			const block: TextContent = { type: "text", text };
			if (execution.kind === "job" && shouldMarkTerminalReply(params, execution.details)) {
				markTerminalReplies(callId, block, [execution.details.id]);
			}
			return { content: [block], details, structuredContent };
		},
		renderCall(args, theme, context) {
			const rawAction: unknown = args.action;
			const action = typeof rawAction === "string" ? rawAction : "";
			const target = args.command ?? args.id?.slice(0, 8) ?? "";
			const text =
				theme.fg("toolTitle", theme.bold(`background ${action}`)) +
				(target !== "" ? ` ${theme.fg("muted", target)}` : "");
			if (context.expanded) {
				return new Text(text, 0, 0);
			}
			// A command can be a whole script. Limit wrapped rows, as codemode does for its script.
			return new VisualLinePreview({
				text,
				maxVisualLines: COMMAND_PREVIEW_LINES,
				keep: "start",
				formatHint: (hidden) =>
					formatExpandMoreHint(theme, `${hidden} more lines`, (keybinding, description) =>
						context.keyHint(keybinding, description),
					),
			});
		},
		renderResult(result, { expanded }, theme, context) {
			const details = result.details;
			// An error is shown in full, like an error of the built-in read tool.
			if (details === undefined || context.isError) {
				return new Text(
					result.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n"),
					0,
					0,
				);
			}
			if (expanded) {
				return new Text(JSON.stringify(details, null, 2), 0, 0);
			}
			// The status line stands for the whole record, which the expanded card shows.
			const hint = ` ${formatExpandKeyHint(theme, (keybinding, description) => context.keyHint(keybinding, description))}`;
			// The persisted tool result format has no tag. Only individual jobs carry an ID.
			const execution: ExecutionDetails = "id" in details ? { kind: "job", details } : { kind: "list", details };
			if (execution.kind === "list") {
				return new Text(formatListSummary(execution.details, context.args.activeOnly) + hint, 0, 0);
			}
			const detail = execution.details;
			const running = !backgroundCommandFinished(detail);
			const label = formatJobLabel(detail, context.args.action, running);
			return new Text(theme.fg(jobTone(detail, running), `${label} · ${detail.id.slice(0, 8)}`) + hint, 0, 0);
		},
	};
}
