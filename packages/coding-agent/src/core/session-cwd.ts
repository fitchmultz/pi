import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { findNodePackageDir } from "../config.ts";
import { canonicalizePath, normalizePath, resolvePath } from "../utils/paths.ts";
import type { EventBus } from "./event-bus.ts";
import { isSyntheticPath, type SourceInfo } from "./source-info.ts";

export interface SessionCwdIssue {
	sessionFile?: string;
	sessionCwd: string;
	fallbackCwd: string;
}

interface SessionCwdSource {
	getCwd(): string;
	getSessionFile(): string | undefined;
}

export function getMissingSessionCwdIssue(
	sessionManager: SessionCwdSource,
	fallbackCwd: string,
): SessionCwdIssue | undefined {
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) {
		return undefined;
	}

	const sessionCwd = sessionManager.getCwd();
	if (!sessionCwd || existsSync(sessionCwd)) {
		return undefined;
	}

	return {
		sessionFile,
		sessionCwd,
		fallbackCwd,
	};
}

export function formatMissingSessionCwdError(issue: SessionCwdIssue): string {
	const sessionFile = issue.sessionFile ? `\nSession file: ${issue.sessionFile}` : "";
	return `Stored session working directory does not exist: ${issue.sessionCwd}${sessionFile}\nCurrent working directory: ${issue.fallbackCwd}`;
}

export function formatMissingSessionCwdPrompt(issue: SessionCwdIssue): string {
	return `Session cwd does not exist: ${issue.sessionCwd}`;
}

/** How to open a session whose stored cwd is missing: run it in the current cwd once, or fork it there. */
export type MissingSessionCwdChoice = "continue" | "fork";

/** Prompt options for a missing session cwd, naming the current cwd; `undefined` cancels. */
export function getMissingSessionCwdOptions(
	issue: SessionCwdIssue,
): Array<{ label: string; value: MissingSessionCwdChoice | undefined }> {
	return [
		{ label: `Continue in ${issue.fallbackCwd} (asks again next time)`, value: "continue" },
		{ label: `Fork into ${issue.fallbackCwd} (new session ID, original kept)`, value: "fork" },
		{ label: "Cancel", value: undefined },
	];
}

export class MissingSessionCwdError extends Error {
	readonly issue: SessionCwdIssue;

	constructor(issue: SessionCwdIssue) {
		super(formatMissingSessionCwdError(issue));
		this.name = "MissingSessionCwdError";
		this.issue = issue;
	}
}

export function assertSessionCwdExists(sessionManager: SessionCwdSource, fallbackCwd: string): void {
	const issue = getMissingSessionCwdIssue(sessionManager, fallbackCwd);
	if (issue) {
		throw new MissingSessionCwdError(issue);
	}
}

const INVALID_EXECUTION_CWD_ERROR =
	"pi-change-working-dir returned an invalid execution directory. Update the extension and restart Pi.";

export class SessionExecutionCwdError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionExecutionCwdError";
	}
}

/**
 * Validate a non-undefined reply from `pi-change-working-dir:resolve-execution-cwd`
 * and return its validated absolute `cwd` or throw `SessionExecutionCwdError`.
 */
export function parseExecutionCwdReply(result: unknown): string {
	if (!result || typeof result !== "object" || Array.isArray(result)) {
		throw new SessionExecutionCwdError(INVALID_EXECUTION_CWD_ERROR);
	}
	if ("error" in result && result.error !== undefined) {
		throw new SessionExecutionCwdError(
			typeof result.error === "string" && result.error.length > 0 ? result.error : INVALID_EXECUTION_CWD_ERROR,
		);
	}
	if (!("cwd" in result) || typeof result.cwd !== "string" || !isAbsolute(result.cwd) || result.cwd.includes("\0")) {
		throw new SessionExecutionCwdError(INVALID_EXECUTION_CWD_ERROR);
	}
	return result.cwd;
}

const EXTERNAL_CHANGE_WORKING_DIR_PACKAGE_NAMES: ReadonlySet<string> = new Set([
	"pi-change-working-dir",
	"@fitchmultz/pi-change-working-dir",
]);

const EXTERNAL_CHANGE_WORKING_DIR_SOURCE_PATTERN =
	/^(?:npm:(?:@fitchmultz\/)?pi-change-working-dir|git:(?:https?:\/\/|ssh:\/\/|git@)?github\.com[:/]fitchmultz\/pi-change-working-dir(?:\.git)?|(?:https?:\/\/|ssh:\/\/|git@)github\.com[:/]fitchmultz\/pi-change-working-dir(?:\.git)?)(?:[@#].+)?$/;

function hasExternalChangeWorkingDirPackageJson(directory: string | undefined): boolean {
	if (!directory || !isAbsolute(directory)) return false;
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
		return (
			typeof parsed === "object" &&
			parsed !== null &&
			"name" in parsed &&
			typeof parsed.name === "string" &&
			EXTERNAL_CHANGE_WORKING_DIR_PACKAGE_NAMES.has(parsed.name)
		);
	} catch {
		return false;
	}
}

export function isExternalChangeWorkingDirSourceInfo(source: SourceInfo): boolean {
	if (isSyntheticPath(source.path)) return false;
	if (EXTERNAL_CHANGE_WORKING_DIR_SOURCE_PATTERN.test(source.source)) return true;
	if (hasExternalChangeWorkingDirPackageJson(source.baseDir)) return true;
	return (
		isAbsolute(source.path) &&
		hasExternalChangeWorkingDirPackageJson(findNodePackageDir(canonicalizePath(source.path)))
	);
}

/**
 * Non-throwing lookup of the session's selected execution working directory (for `session.executionCwd`
 * and `ctx.executionCwd`). Returns the selected absolute directory even if it was deleted on disk;
 * execution callers that must fail closed on a missing directory use `resolveActiveSessionCwd()`.
 */
export function resolveSessionExecutionCwd(
	sessionManager: SessionCwdSource,
	fallbackCwd: string,
	eventBus?: EventBus,
): string {
	const resolvedFallback = resolvePath(fallbackCwd);
	if (!eventBus) return resolvedFallback;

	const request: { sessionManager: SessionCwdSource; allowUnavailable: true; result?: unknown } = {
		sessionManager,
		allowUnavailable: true,
	};
	eventBus.emit("pi-change-working-dir:resolve-execution-cwd", request);
	const result = request.result;
	if (!result || typeof result !== "object" || Array.isArray(result) || !("cwd" in result)) {
		return resolvedFallback;
	}
	return typeof result.cwd === "string" && isAbsolute(result.cwd) && !result.cwd.includes("\0")
		? result.cwd
		: resolvedFallback;
}

/**
 * Resolve the active working directory for a session, honoring `pi-change-working-dir`
 * overrides on `eventBus` when available and falling back to `fallbackCwd`.
 */
export function resolveActiveSessionCwd(
	sessionManager: SessionCwdSource,
	fallbackCwd: string,
	eventBus?: EventBus,
): string {
	const resolvedFallback = resolvePath(fallbackCwd);
	if (!eventBus) {
		return resolvedFallback;
	}

	const request: { sessionManager: SessionCwdSource; result?: unknown } = { sessionManager };
	eventBus.emit("pi-change-working-dir:resolve-execution-cwd", request);
	if (request.result === undefined) {
		return resolvedFallback;
	}
	return parseExecutionCwdReply(request.result);
}

/**
 * Resolve a session input path, skipping `pi-change-working-dir` lookup when `inputPath`
 * is already absolute after tilde/`file://` normalization.
 */
export function resolveSessionInputPath(
	inputPath: string,
	sessionManager: SessionCwdSource,
	fallbackCwd: string,
	eventBus?: EventBus,
): string {
	const normalized = normalizePath(inputPath);
	if (isAbsolute(normalized)) {
		return resolvePath(normalized);
	}
	return resolvePath(normalized, resolveActiveSessionCwd(sessionManager, fallbackCwd, eventBus));
}
