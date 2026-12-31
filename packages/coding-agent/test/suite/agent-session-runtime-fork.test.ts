import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { InvalidResumeBranchError } from "../../src/core/agent-session-runtime.ts";
import { MissingSessionCwdError } from "../../src/core/session-cwd.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type {
	ExtensionAPI,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "../../src/index.ts";
import { createRuntimeForTest } from "./agent-session-runtime.test-support.ts";
import { getMessageText } from "./harness.ts";

type RecordedSessionEvent =
	| SessionBeforeSwitchEvent
	| SessionBeforeForkEvent
	| SessionShutdownEvent
	| SessionStartEvent;

function required<T>(value: T | null | undefined): T {
	assert(value !== undefined && value !== null, "Expected the fixture to have a saved session, header, or leaf");
	return value;
}

describe("AgentSessionRuntime resume, import, and fork", () => {
	it("keeps a custom session directory across resume, new session and fork", async () => {
		const { runtime, tempDir: cwd } = await createRuntimeForTest(() => {}, { sessionDir: "custom-sessions" });
		const sessionDir = join(cwd, "custom-sessions");
		await runtime.session.prompt("hello");
		const firstSessionFile = required(runtime.session.sessionFile);
		await runtime.newSession();

		await runtime.switchSession(firstSessionFile);
		expect(runtime.session.sessionManager.getCustomSessionDir()).toBe(sessionDir);

		await runtime.newSession();
		expect(parse(required(runtime.session.sessionFile)).dir).toBe(sessionDir);

		await runtime.switchSession(firstSessionFile);
		await runtime.fork(required(runtime.session.sessionManager.getLeafId()), { position: "at" });
		expect(parse(required(runtime.session.sessionFile)).dir).toBe(sessionDir);
	});

	it("clones a session continued in another cwd into that cwd", async () => {
		const { runtime, tempDir: cwd } = await createRuntimeForTest(() => {}, { sessionDir: "custom-sessions" });
		const sessionDir = join(cwd, "custom-sessions");
		const removedCwd = join(cwd, "removed");
		mkdirSync(removedCwd);
		const original = SessionManager.create(removedCwd, sessionDir);
		original.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		original.appendMessage(fauxAssistantMessage("reply one"));
		const secondUserId = original.appendMessage({ role: "user", content: "second", timestamp: Date.now() + 1 });
		rmSync(removedCwd, { recursive: true });

		await runtime.switchSession(required(original.getSessionFile()), { cwdOverride: cwd });
		await runtime.fork(required(runtime.session.sessionManager.getLeafId()), { position: "at" });

		expect(realpathSync(runtime.cwd)).toBe(realpathSync(cwd));
		expect(realpathSync(runtime.session.sessionManager.getCwd())).toBe(realpathSync(cwd));
		expect(realpathSync(required(runtime.session.sessionManager.getHeader()).cwd)).toBe(realpathSync(cwd));
		const cloneBash = await runtime.session.executeBash("pwd");
		expect(realpathSync(cloneBash.output.trim())).toBe(realpathSync(cwd));

		await runtime.switchSession(required(original.getSessionFile()), { cwdOverride: cwd });
		const forkBefore = await runtime.fork(secondUserId);
		expect(forkBefore).toEqual({ cancelled: false, selectedText: "second" });
		expect(realpathSync(runtime.cwd)).toBe(realpathSync(cwd));
		expect(realpathSync(runtime.session.sessionManager.getCwd())).toBe(realpathSync(cwd));
		expect(realpathSync(required(runtime.session.sessionManager.getHeader()).cwd)).toBe(realpathSync(cwd));
		const forkBash = await runtime.session.executeBash("pwd");
		expect(realpathSync(forkBash.output.trim())).toBe(realpathSync(cwd));
	});

	it.each(["resume", "import"] as const)("PEA-249 keeps the current session on a cyclic %s target", async (action) => {
		const shutdown = vi.fn<() => void>();
		const { runtime, tempDir } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", shutdown);
		});
		const original = runtime.session;
		const target = join(tempDir, "cycle.jsonl");
		const timestamp = new Date().toISOString();
		const journal = [
			{ type: "session", version: 3, id: "cycle", timestamp, cwd: tempDir },
			{ type: "custom", id: "loop", parentId: "loop", timestamp, customType: "cycle" },
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n");
		writeFileSync(target, journal);
		const change = action === "resume" ? runtime.switchSession(target) : runtime.importFromJsonl(target);
		await expect(change).rejects.toThrow(InvalidResumeBranchError);
		expect(shutdown).not.toHaveBeenCalled();
		expect(runtime.session).toBe(original);
		await original.prompt("still here");
		expect(readFileSync(target, "utf8")).toBe(journal);
	});

	// #11060
	it("leaves no copy behind when an import fails on a missing session cwd", async () => {
		const { runtime, tempDir } = await createRuntimeForTest(() => {});
		const sessionDir = runtime.session.sessionManager.getSessionDir();
		const importPath = join(tempDir, "import", "orphan.jsonl");
		mkdirSync(join(tempDir, "import"), { recursive: true });
		writeFileSync(
			importPath,
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: "orphan",
				timestamp: new Date().toISOString(),
				cwd: join(tempDir, "renamed-away"),
			})}\n`,
		);

		await expect(runtime.importFromJsonl(importPath)).rejects.toBeInstanceOf(MissingSessionCwdError);
		expect(existsSync(join(sessionDir, "orphan.jsonl"))).toBe(false);

		await runtime.importFromJsonl(importPath, tempDir);
		expect(runtime.session.sessionFile).toBe(join(sessionDir, "orphan.jsonl"));
		expect(existsSync(join(sessionDir, "orphan-1.jsonl"))).toBe(false);
	});

	it("preserves an existing session when importing a file with the same name", async () => {
		const { runtime, tempDir } = await createRuntimeForTest(() => {});
		const sessionDir = runtime.session.sessionManager.getSessionDir();
		const importDir = join(tempDir, "import");
		const filename = "collision.jsonl";
		const storedPath = join(sessionDir, filename);
		const importPath = join(importDir, filename);
		const storedSession = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "stored",
			timestamp: new Date().toISOString(),
			cwd: tempDir,
		})}\n`;
		const importedSession = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "imported",
			timestamp: new Date().toISOString(),
			cwd: tempDir,
		})}\n`;
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(importDir, { recursive: true });
		writeFileSync(storedPath, storedSession);
		writeFileSync(importPath, importedSession);

		await runtime.importFromJsonl(importPath);

		expect(readFileSync(storedPath, "utf8")).toBe(storedSession);
		expect(runtime.session.sessionFile).not.toBe(storedPath);
		expect(readFileSync(required(runtime.session.sessionFile), "utf8")).toContain('"id":"imported"');
	});

	it("emits session_before_switch and session_start for new and resume flows", async () => {
		const events: RecordedSessionEvent[] = [];
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		expect(events).toEqual([{ type: "session_start", reason: "startup" }]);
		events.length = 0;

		await runtime.session.prompt("hello");
		const originalSessionFile = runtime.session.sessionFile;
		const originalSession = runtime.session;

		const newSessionResult = await runtime.newSession();
		expect(newSessionResult.cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		expect(runtime.session).not.toBe(originalSession);
		expect(runtime.session.messages).toEqual([]);
		const secondSessionFile = runtime.session.sessionFile;
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "new", targetSessionFile: undefined },
			{ type: "session_shutdown", reason: "new", targetSessionFile: secondSessionFile },
			{ type: "session_start", reason: "new", previousSessionFile: originalSessionFile },
		]);

		events.length = 0;

		const switchResult = await runtime.switchSession(required(originalSessionFile));
		expect(switchResult.cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_shutdown", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_start", reason: "resume", previousSessionFile: secondSessionFile },
		]);
	});

	it("honors session_before_switch cancellation for new and resume", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelReason: "new" | "resume" | undefined;
		const { runtime, tempDir } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
				if (event.reason === cancelReason) {
					return { cancel: true };
				}
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		await runtime.session.prompt("hello");
		const originalSessionFile = runtime.session.sessionFile;

		cancelReason = "new";
		const newResult = await runtime.newSession();
		expect(newResult.cancelled).toBe(true);
		expect(runtime.session.sessionFile).toBe(originalSessionFile);

		events.length = 0;
		const otherDir = join(tempDir, "other");
		mkdirSync(otherDir);
		const otherSession = SessionManager.create(otherDir, undefined, { agentDir: tempDir });
		otherSession.appendMessage({ role: "user", content: [{ type: "text", text: "other" }], timestamp: Date.now() });
		const otherSessionFile = otherSession.getSessionFile();
		cancelReason = "resume";
		const resumeResult = await runtime.switchSession(required(otherSessionFile));
		expect(resumeResult.cancelled).toBe(true);
		expect(runtime.session.sessionFile).toBe(originalSessionFile);
	});

	it("emits session_before_fork and session_start and honors cancellation", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelNextFork = false;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_fork", (event) => {
				events.push(event);
				if (cancelNextFork) {
					cancelNextFork = false;
					return { cancel: true };
				}
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		events.length = 0;
		await runtime.session.prompt("hello");
		const userMessage = required(runtime.session.getUserMessagesForForking()[0]);
		const previousSessionFile = runtime.session.sessionFile;

		const successResult = await runtime.fork(userMessage.entryId);
		expect(successResult.cancelled).toBe(false);
		expect(successResult.selectedText).toBe("hello");
		await runtime.session.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_fork", entryId: userMessage.entryId, position: "before" },
			{ type: "session_shutdown", reason: "fork", targetSessionFile: runtime.session.sessionFile },
			{ type: "session_start", reason: "fork", previousSessionFile },
		]);
		const sessionFileName = parse(required(runtime.session.sessionFile)).name;
		expect(sessionFileName.endsWith(`_${runtime.session.sessionId}`)).toBe(true);

		events.length = 0;
		cancelNextFork = true;
		const cancelResult = await runtime.fork(userMessage.entryId);
		expect(cancelResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: userMessage.entryId, position: "before" }]);

		events.length = 0;
		cancelNextFork = true;
		const cancelAtResult = await runtime.fork("missing-entry", { position: "at" });
		expect(cancelAtResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: "missing-entry", position: "at" }]);
	});

	it("reports why an unflushed session cannot be forked", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		const sessionFile = runtime.session.sessionFile;
		const leafId = runtime.session.sessionManager.getLeafId();
		expect(sessionFile).toBeDefined();
		expect(existsSync(required(sessionFile))).toBe(false);
		expect(leafId).toBeTruthy();

		await expect(runtime.fork(required(leafId), { position: "at" })).rejects.toThrow(
			"This session has not been saved yet. Send a message before cloning or forking it.",
		);
	});

	it.each([false, true])(
		"duplicates the current active branch when forking at the current position (in-memory: %s)",
		async (inMemory) => {
			const { runtime } = await createRuntimeForTest(() => {}, { inMemory });
			await runtime.session.prompt("hello");
			await runtime.session.prompt("again");

			const conversation = () =>
				runtime.session.messages.map((message) => ({ role: message.role, text: getMessageText(message) }));
			const before = conversation();
			const previousId = runtime.session.sessionId;
			const previousFile = runtime.session.sessionFile;
			const leafId = runtime.session.sessionManager.getLeafId();
			expect(leafId).toBeTruthy();

			const result = await runtime.fork(required(leafId), { position: "at" });
			expect(result).toEqual({ cancelled: false, selectedText: undefined });
			expect(runtime.session.sessionId).not.toBe(previousId);
			expect(runtime.session.sessionFile !== undefined).toBe(!inMemory);
			expect(previousFile !== runtime.session.sessionFile).toBe(!inMemory);
			expect(conversation()).toEqual(before);
		},
	);

	it("sends a fork's requests under the session id whose provider cache holds the copied conversation", async () => {
		const { runtime, faux } = await createRuntimeForTest(() => {});
		faux.setResponses(["one", "two", "three", "four", "five"].map((text) => fauxAssistantMessage(text)));
		// The faux provider keeps one cached prompt per session id, as OpenAI routes by it.
		const lastUsage = () => {
			const message = runtime.session.messages.at(-1);
			assert(message?.role === "assistant", "Expected an assistant reply");
			return message.usage;
		};
		const forkAtLeaf = async () => {
			const previousId = runtime.session.sessionId;
			await runtime.fork(required(runtime.session.sessionManager.getLeafId()), { position: "at" });
			expect(runtime.session.sessionId).not.toBe(previousId);
		};

		await runtime.session.prompt("hello");
		await runtime.session.prompt("again");
		const parentId = runtime.session.sessionId;
		const parent = lastUsage();

		// A fork's first request reads everything its parent's last request read or wrote.
		await forkAtLeaf();
		await runtime.session.prompt("in the fork");
		const fork = lastUsage();
		expect(fork.cacheRead).toBe(parent.cacheRead + parent.cacheWrite);
		expect(runtime.session.sessionManager.getHeader()?.cacheSessionId).toBe(parentId);

		// A fork of the fork continues the same cache.
		await forkAtLeaf();
		await runtime.session.prompt("in the second fork");
		expect(lastUsage().cacheRead).toBe(fork.cacheRead + fork.cacheWrite);
		expect(runtime.session.sessionManager.getHeader()?.cacheSessionId).toBe(parentId);

		// A new session copies no conversation and keeps its own cache.
		await runtime.newSession({ parentSession: runtime.session.sessionFile });
		expect(runtime.session.sessionManager.getHeader()?.cacheSessionId).toBeUndefined();
		await runtime.session.prompt("hello");
		expect(lastUsage().cacheRead).toBe(0);
	});

	it("throws when forking with an invalid entry id", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await expect(runtime.fork("missing-entry")).rejects.toThrow("Invalid entry ID for forking");
	});

	it("restores the destination cwd, model, and thinking level on resume", async () => {
		const { runtime, faux, tempDir } = await createRuntimeForTest(() => {}, { bootstrapModel: false });
		await runtime.session.setModel(faux.getModel());
		runtime.session.setThinkingLevel("high");

		const otherDir = join(tempDir, "other");
		mkdirSync(otherDir);
		const target = SessionManager.create(otherDir, undefined, { agentDir: tempDir });
		const priorModel = faux.getModel();
		target.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		target.appendMessage({
			...fauxAssistantMessage("reply"),
			api: priorModel.api,
			provider: priorModel.provider,
			model: priorModel.id,
		});
		target.appendModelChange(faux.getModel().provider, "faux-2");
		target.appendThinkingLevelChange("low");

		await runtime.switchSession(required(target.getSessionFile()));

		expect(realpathSync(runtime.session.sessionManager.getCwd())).toBe(realpathSync(otherDir));
		expect(realpathSync(runtime.cwd)).toBe(realpathSync(otherDir));
		expect(runtime.session.model?.id).toBe("faux-2");
		expect(runtime.session.thinkingLevel).toBe("low");
	});
});
