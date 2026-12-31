import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_NAME, CONFIG_DIR_NAME, ENV_AGENT_DIR, getAgentDir } from "../src/config.ts";
import type { SessionManager } from "../src/core/session-manager.ts";
import { formatResumeCommand, getProgramResumeCommand } from "../src/modes/interactive/interactive-mode.ts";

const tempDirs: string[] = [];
const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

beforeEach(() => {
	vi.stubEnv(ENV_AGENT_DIR, undefined);
});

afterEach(() => {
	if (originalStdoutIsTTY) {
		Object.defineProperty(process.stdout, "isTTY", originalStdoutIsTTY);
	} else {
		Reflect.deleteProperty(process.stdout, "isTTY");
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function setStdoutIsTTY(value: boolean): void {
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value });
}

function createTempFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-format-resume-command-"));
	tempDirs.push(dir);
	const file = join(dir, "session.jsonl");
	writeFileSync(file, "\n");
	return file;
}

function createSessionManager(options: {
	persisted?: boolean;
	sessionFile?: string;
	sessionId?: string;
	sessionDir?: string;
	customSessionDir?: string;
	cwd?: string;
	agentDir?: string;
}): SessionManager {
	return {
		isPersisted: () => options.persisted ?? true,
		getSessionFile: () => options.sessionFile,
		getSessionId: () => options.sessionId ?? "0197f6e4-4cf9-7f44-a2d8-f8f7f49ee9d3",
		getSessionDir: () => options.sessionDir ?? (options.sessionFile ? dirname(options.sessionFile) : undefined),
		getCustomSessionDir: () => options.customSessionDir,
		getCwd: () => options.cwd ?? process.cwd(),
		getAgentDir: () => options.agentDir ?? getAgentDir(),
	} as unknown as SessionManager;
}

describe("formatResumeCommand", () => {
	it.each([
		{
			label: "default session dir",
			envAgentDir: undefined,
			options: {},
			expected: `${APP_NAME} --session test-session`,
		},
		{
			label: "unquoted safe custom session dir",
			envAgentDir: undefined,
			options: { customSessionDir: "/tmp/custom-pi-sessions" },
			expected: `${APP_NAME} --session-dir /tmp/custom-pi-sessions --session test-session`,
		},
		{
			label: "custom session dir with spaces",
			envAgentDir: undefined,
			options: { customSessionDir: "/tmp/custom pi sessions" },
			expected: `${APP_NAME} --session-dir '/tmp/custom pi sessions' --session test-session`,
		},
		{
			label: "custom session dir with single quotes",
			envAgentDir: undefined,
			options: { customSessionDir: "/tmp/custom pi's sessions" },
			expected: `${APP_NAME} --session-dir '/tmp/custom pi'\\''s sessions' --session test-session`,
		},
		{
			label: "non-default env agent dir",
			envAgentDir: "/tmp/custom-pi-agent",
			options: { customSessionDir: "/tmp/custom-pi-agent/sessions" },
			expected: `${APP_NAME} --agent-dir /tmp/custom-pi-agent --session-dir /tmp/custom-pi-agent/sessions --session test-session`,
		},
		{
			label: "env agent dir matching default",
			envAgentDir: join(homedir(), CONFIG_DIR_NAME, "agent"),
			options: {},
			expected: `${APP_NAME} --session test-session`,
		},
		{
			label: "explicit SDK agent dir without env var",
			envAgentDir: undefined,
			options: { agentDir: "/tmp/sdk-custom-agent" },
			expected: `${APP_NAME} --agent-dir /tmp/sdk-custom-agent --session test-session`,
		},
	])("formats command for $label", ({ envAgentDir, options, expected }) => {
		setStdoutIsTTY(true);
		if (envAgentDir !== undefined) {
			vi.stubEnv(ENV_AGENT_DIR, envAgentDir);
		}
		const sessionManager = createSessionManager({
			sessionFile: createTempFile(),
			sessionId: "test-session",
			...options,
		});
		expect(formatResumeCommand(sessionManager)).toBe(expected);
	});

	it("resumes a session file outside the session directory by its path", () => {
		setStdoutIsTTY(true);
		const sessionFile = createTempFile();
		const sessionManager = createSessionManager({ sessionFile, sessionDir: "/tmp/pi-sessions/--project--" });

		expect(formatResumeCommand(sessionManager)).toBe(`${APP_NAME} --session ${sessionFile}`);
	});

	it.each([
		{ label: "stdout is not a TTY", tty: false, options: () => ({ sessionFile: createTempFile() }) },
		{
			label: "in-memory session",
			tty: true,
			options: () => ({ persisted: false, sessionFile: createTempFile() }),
		},
		{
			label: "missing session file",
			tty: true,
			options: () => ({ sessionFile: "/tmp/pi-missing-session.jsonl" }),
		},
		{ label: "unset session file", tty: true, options: () => ({ sessionFile: undefined }) },
	])("returns undefined when $label", ({ tty, options }) => {
		setStdoutIsTTY(tty);
		expect(formatResumeCommand(createSessionManager(options()))).toBeUndefined();
	});
});

describe("getProgramResumeCommand", () => {
	it("appends typed flags in the session directory without mutating formatResumeCommand", () => {
		setStdoutIsTTY(true);
		const sessionManager = createSessionManager({ sessionFile: createTempFile(), sessionId: "test-session" });

		expect(getProgramResumeCommand(sessionManager, ["-t", "read", "-e", "./ext.ts"])).toEqual({
			argv: [APP_NAME, "--session", "test-session", "-t", "read", "-e", "./ext.ts"],
			cwd: process.cwd(),
		});
		expect(formatResumeCommand(sessionManager)).toBe(`${APP_NAME} --session test-session`);
	});

	it("returns undefined with flags from another directory, but resumes when started without flags", () => {
		const sessionManager = createSessionManager({
			sessionFile: createTempFile(),
			sessionId: "test-session",
			cwd: "/tmp/other-project",
		});

		expect(getProgramResumeCommand(sessionManager, ["-e", "./ext.ts"])).toBeUndefined();
		expect(getProgramResumeCommand(sessionManager, [])).toEqual({
			argv: [APP_NAME, "--session", "test-session"],
			cwd: "/tmp/other-project",
		});
	});
});
