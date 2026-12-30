import { createInterface } from "node:readline";
import chalk from "chalk";
import { ENV_SESSION_DIR, expandTildePath } from "../config.ts";
import type { AppMode } from "../core/project-trust.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	getMissingSessionCwdOptions,
	MissingSessionCwdError,
} from "../core/session-cwd.ts";
import {
	assertValidSessionId,
	listAllSessionSummaries,
	listProjectSessionSummaries,
	SessionManager,
} from "../core/session-manager.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { stopThemeWatcher } from "../core/theme/theme.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { type Args, normalizeSessionName } from "./args.ts";
import { loadSessionPicker, loadStartupUi } from "./commands.lazy.ts";

/** Result from resolving a session argument */
type ResolvedSession =
	| { kind: "path"; path: string } // Direct file path
	| { kind: "local"; path: string } // Found in current project
	| { kind: "global"; path: string; cwd: string } // Found in different project
	| { kind: "not_found"; arg: string }; // Not found anywhere

function findLocalSessionByExactId(
	sessionId: string,
	cwd: string,
	sessionDir?: string,
): { kind: "local"; path: string } | undefined {
	const path = SessionManager.findById(cwd, sessionId, sessionDir);
	return path !== undefined && path !== "" ? { kind: "local", path } : undefined;
}

/**
 * Resolve a session argument to a file path.
 * If it looks like a path, use as-is. Otherwise try to match as session ID prefix.
 */
async function resolveSessionPath(sessionArg: string, cwd: string, sessionDir?: string): Promise<ResolvedSession> {
	// If it looks like a file path, resolve it before handing it to the session manager.
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		return { kind: "path", path: resolvePath(sessionArg, cwd) };
	}

	// Exact IDs only require reading session headers. Prefix lookups fully read
	// only matching sessions, whose activity times order ambiguous matches.
	const exactLocalMatch = findLocalSessionByExactId(sessionArg, cwd, sessionDir);
	if (exactLocalMatch) {
		return exactLocalMatch;
	}

	const localMatch = (await listProjectSessionSummaries(cwd, sessionDir, { idPrefix: sessionArg })).at(0);
	if (localMatch) {
		return { kind: "local", path: localMatch.path };
	}

	// Try global search across all projects
	const globalMatches = await listAllSessionSummaries(sessionDir, { idPrefix: sessionArg });
	const globalMatch = globalMatches.find((s) => s.id === sessionArg) ?? globalMatches.at(0);

	if (globalMatch) {
		return { kind: "global", path: globalMatch.path, cwd: globalMatch.cwd };
	}

	// Not found anywhere
	return { kind: "not_found", arg: sessionArg };
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.once("close", () => {
			if (!settled) {
				resolve(false);
			}
		});
		rl.question(`${message} [y/N] `, (answer) => {
			settled = true;
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

export function validateSessionFlags(parsed: Args): void {
	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}
	validateJournalSelection(parsed);
}

function validateJournalSelection(parsed: Args): void {
	const conflicts = [
		parsed.session !== undefined && parsed.session !== "" ? "--session" : undefined,
		parsed.continue === true ? "--continue" : undefined,
		parsed.resume === true ? "--resume" : undefined,
	].filter((flag) => flag !== undefined);

	if (parsed.fork !== undefined && parsed.fork !== "") {
		const forkConflicts = parsed.noSession === true ? [...conflicts, "--no-session"] : conflicts;
		if (forkConflicts.length > 0) {
			console.error(chalk.red(`Error: --fork cannot be combined with ${forkConflicts.join(", ")}`));
			process.exit(1);
		}
	}
	if (parsed.sessionId !== undefined) {
		validateSessionId(parsed.sessionId, conflicts);
	}
}

function validateSessionId(sessionId: string, conflictingFlags: string[]): void {
	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --session-id cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}

	try {
		assertValidSessionId(sessionId);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function openSessionOrExit(path: string, sessionDir?: string): SessionManager {
	try {
		return SessionManager.open(path, sessionDir);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string, sessionId?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir, { id: sessionId });
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

async function resolveSelectedSession(
	session: string,
	cwd: string,
	sessionDir: string | undefined,
): Promise<SessionManager> {
	const resolved = await resolveSessionPath(session, cwd, sessionDir);

	switch (resolved.kind) {
		case "path":
		case "local":
			return openSessionOrExit(resolved.path, sessionDir);

		case "global": {
			console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
			const shouldFork = await promptConfirm("Fork this session into current directory?");
			if (!shouldFork) {
				console.log(chalk.dim("Aborted."));
				process.exit(0);
			}
			return forkSessionOrExit(resolved.path, cwd, sessionDir);
		}

		case "not_found":
			console.error(chalk.red(`No session found matching '${resolved.arg}'`));
			process.exit(1);
	}
}

async function pickSession(
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
): Promise<SessionManager> {
	try {
		const { selectSession } = await loadSessionPicker();
		const selectedPath = await selectSession(
			(onProgress, signal) => SessionManager.listSummaries(cwd, sessionDir, onProgress, signal),
			(onProgress, signal) => SessionManager.listAllSummaries(sessionDir, onProgress, signal),
			settingsManager,
			{
				currentFullTextLoader: (onProgress, signal) => SessionManager.list(cwd, sessionDir, onProgress, signal),
				allFullTextLoader: (onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal),
			},
		);
		if (selectedPath === null || selectedPath === "") {
			console.log(chalk.dim("No session selected"));
			process.exit(0);
		}
		return SessionManager.open(selectedPath, sessionDir);
	} finally {
		stopThemeWatcher();
	}
}

async function forkSelectedSession(
	source: string,
	cwd: string,
	sessionDir: string | undefined,
	sessionId: string | undefined,
): Promise<SessionManager> {
	if (sessionId !== undefined && sessionId !== "") {
		const existingTarget = findLocalSessionByExactId(sessionId, cwd, sessionDir);
		if (existingTarget) {
			console.error(chalk.red(`Session already exists with id '${sessionId}'`));
			process.exit(1);
		}
	}

	const resolved = await resolveSessionPath(source, cwd, sessionDir);
	if (resolved.kind === "not_found") {
		console.error(chalk.red(`No session found matching '${resolved.arg}'`));
		process.exit(1);
	}
	return forkSessionOrExit(resolved.path, cwd, sessionDir, sessionId);
}

function openOrCreateSession(
	cwd: string,
	sessionDir: string | undefined,
	sessionId: string | undefined,
): SessionManager {
	if (sessionId !== undefined && sessionId !== "") {
		const existingSession = findLocalSessionByExactId(sessionId, cwd, sessionDir);
		if (existingSession) {
			return SessionManager.open(existingSession.path, sessionDir);
		}
		console.error(
			chalk.yellow(`Warning: No project session found with id '${sessionId}'; creating a new session with that id.`),
		);
	}

	return SessionManager.create(cwd, sessionDir, { id: sessionId });
}

export function isRuntimeMetadataCommand(parsed: Args): boolean {
	return parsed.help === true || parsed.listModels !== undefined;
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
): Promise<SessionManager> {
	if (parsed.noSession === true || isRuntimeMetadataCommand(parsed)) {
		return SessionManager.inMemory(cwd, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
	}
	if (parsed.fork !== undefined && parsed.fork !== "") {
		return forkSelectedSession(parsed.fork, cwd, sessionDir, parsed.sessionId);
	}
	if (parsed.session !== undefined && parsed.session !== "") {
		return resolveSelectedSession(parsed.session, cwd, sessionDir);
	}
	if (parsed.resume === true) {
		return pickSession(cwd, sessionDir, settingsManager);
	}
	if (parsed.continue === true) {
		return SessionManager.continueRecent(cwd, sessionDir);
	}
	return openOrCreateSession(cwd, sessionDir, parsed.sessionId);
}

async function resolveSessionCwd(
	manager: SessionManager,
	cwd: string,
	sessionDir: string | undefined,
	appMode: AppMode,
	settings: SettingsManager,
): Promise<SessionManager> {
	const issue = getMissingSessionCwdIssue(manager, cwd);
	if (!issue) {
		return manager;
	}
	if (appMode !== "interactive" || issue.sessionFile === undefined) {
		console.error(chalk.red(new MissingSessionCwdError(issue).message));
		process.exit(1);
	}

	const { showStartupSelector } = await loadStartupUi();
	const choice = await showStartupSelector(
		settings,
		formatMissingSessionCwdPrompt(issue),
		getMissingSessionCwdOptions(issue),
	);
	switch (choice) {
		case "continue":
			return SessionManager.open(issue.sessionFile, sessionDir, cwd);
		// Fork like `--session <id>` from another project, so the choice sticks without rewriting history (#11060).
		case "fork":
			return forkSessionOrExit(issue.sessionFile, cwd, sessionDir);
		case undefined:
			process.exit(0);
	}
}

function resolveSessionDir(parsed: Args, settings: SettingsManager): string | undefined {
	if (parsed.sessionDir !== undefined && parsed.sessionDir !== "") {
		return normalizePath(parsed.sessionDir);
	}
	const envSessionDir = process.env[ENV_SESSION_DIR];
	return envSessionDir !== undefined && envSessionDir !== ""
		? expandTildePath(envSessionDir)
		: settings.getSessionDir();
}

/** Select the target project before creating cwd-bound services, even for cross-project resumes. */
export async function selectStartupSession(
	parsed: Args,
	cwd: string,
	appMode: AppMode,
	settings: SettingsManager,
	savedManager: SessionManager | undefined,
): Promise<SessionManager> {
	const sessionDir = resolveSessionDir(parsed, settings);
	const selected = savedManager ?? (await createSessionManager(parsed, cwd, sessionDir, settings));
	const sessionManager = await resolveSessionCwd(selected, cwd, sessionDir, appMode, settings);
	if (parsed.name !== undefined) {
		const name = normalizeSessionName(parsed.name);
		if (name === undefined) {
			console.error(chalk.red("Error: --name requires a non-empty value"));
			process.exit(1);
		}
		sessionManager.appendSessionInfo(name);
	}
	return sessionManager;
}
