import { constants as bufferConstants } from "buffer";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findMostRecentSession, loadEntriesFromFile, SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, readSessionFileRoles, userMsg } from "../utilities.ts";

const HEADER_SCAN_LIMIT_BYTES = 1024 * 1024;

describe("loadEntriesFromFile", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function writeSessionHeader(file: string, cwd: string, id: string, prefix = ""): void {
		writeFileSync(
			file,
			`${prefix}${JSON.stringify({
				type: "session",
				version: 3,
				id,
				timestamp: "2025-01-01T00:00:00Z",
				cwd,
			})}\n`,
		);
	}

	it("returns empty array for non-existent file", () => {
		const entries = loadEntriesFromFile(join(tempDir, "nonexistent.jsonl"));
		expect(entries).toEqual([]);
	});

	it("returns empty array for empty file", () => {
		const file = join(tempDir, "empty.jsonl");
		writeFileSync(file, "");
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("returns empty array for file without valid session header", () => {
		const file = join(tempDir, "no-header.jsonl");
		writeFileSync(file, '{"type":"message","id":"1"}\n');
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("returns empty array for malformed JSON", () => {
		const file = join(tempDir, "malformed.jsonl");
		writeFileSync(file, "not json\n");
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("loads valid session file", () => {
		const file = join(tempDir, "valid.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
		expect(entries[0].type).toBe("session");
		expect(entries[1].type).toBe("message");
	});

	it("skips malformed lines but keeps valid ones", () => {
		const file = join(tempDir, "mixed.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				"not valid json\n" +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
	});

	it("leaves an unterminated valid record unchanged when reading", () => {
		const file = join(tempDir, "unterminated.jsonl");
		const content =
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toHaveLength(2);
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it("leaves an unterminated malformed final fragment unchanged when reading", () => {
		const file = join(tempDir, "malformed-tail.jsonl");
		const content =
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' + '{"type":"message"';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toHaveLength(1);
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it("does not modify an unterminated non-session file", () => {
		const file = join(tempDir, "invalid.jsonl");
		const content = '{"type":"message","id":"1"}';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it.each([
		["leading blank lines", "\n  \n", "leading-blank"],
		["leading malformed lines", "not json\n{broken json\n", "leading-malformed"],
		["a multi-buffer header", "", "a".repeat(8192)],
	])("reads cwd from a session with %s", (_description, prefix, sessionId) => {
		const file = join(tempDir, "header.jsonl");
		const storedCwd = join(tempDir, "stored-project");
		writeSessionHeader(file, storedCwd, sessionId, prefix);

		const sessionManager = SessionManager.open(file, tempDir);
		expect(sessionManager.getSessionId()).toBe(sessionId);
		expect(sessionManager.getCwd()).toBe(storedCwd);
	});

	it("opens compatible sessions beyond the discovery scan limit", () => {
		const storedCwd = join(tempDir, "stored-project");
		const overrideCwd = join(tempDir, "override-project");
		const cases = [
			{ name: "large-header", id: "a".repeat(HEADER_SCAN_LIMIT_BYTES + 1), prefix: "" },
			{
				name: "large-prefix",
				id: "large-prefix",
				prefix: `${"x".repeat(HEADER_SCAN_LIMIT_BYTES + 1)}\n`,
			},
		];

		for (const { name, id, prefix } of cases) {
			const file = join(tempDir, `${name}.jsonl`);
			writeSessionHeader(file, storedCwd, id, prefix);
			for (const cwdOverride of [undefined, overrideCwd]) {
				const sessionManager = SessionManager.open(file, tempDir, cwdOverride);
				expect(sessionManager.getSessionId()).toBe(id);
				expect(sessionManager.getCwd()).toBe(cwdOverride ?? storedCwd);
			}
		}
	});

	// #254: preserve complete records and branches when a giant line spans read buffers.
	it.each(["\n", "\r\n", ""])("opens multi-buffer Unicode records with final separator %j", (separator) => {
		const source = SessionManager.inMemory(tempDir, { id: "multi-buffer" });
		const root = source.appendMessage(userMsg("shared root"));
		source.appendSessionInfo("Unicode λ session");
		source.appendLabelChange(root, "root label");
		const side = source.appendMessage(assistantMsg("other branch"));
		source.branch(root);
		const message = {
			role: "toolResult" as const,
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text" as const, text: "" }],
			details: { path: "λ🌿.txt", nested: [true, null, { value: "preserved" }] },
			isError: false,
			timestamp: 1,
		};
		const leaf = source.appendMessage(message);
		const records = [source.getHeader(), ...source.getEntries()];
		const lines = records.map((entry) => JSON.stringify(entry));
		const lineSeparator = separator || "\n";
		const prefix = `${lines.slice(0, -1).join(lineSeparator)}${lineSeparator}`;
		const textOffset = lines.at(-1)!.indexOf('"text":"') + '"text":"'.length;
		const padding = 1024 * 1024 - 1 - Buffer.byteLength(prefix) - textOffset;
		message.content[0].text = `${"x".repeat(padding)}λ🌿\\"\n\r\t${"y".repeat(2 * 1024 * 1024)}`;
		const content = `${prefix}${JSON.stringify(records.at(-1))}${separator}`;
		const file = join(tempDir, "multi-buffer.jsonl");
		writeFileSync(file, content);

		const opened = SessionManager.open(file);
		expect(opened.getHeader()).toEqual(source.getHeader());
		expect(opened.getEntries()).toEqual(source.getEntries());
		expect(opened.getSessionName()).toBe("Unicode λ session");
		expect(opened.getLabel(root)).toBe("root label");
		expect(opened.getBranch(side)).toEqual(source.getBranch(side));
		expect(opened.getBranch(leaf)).toEqual(source.getBranch(leaf));
		expect(opened.buildSessionContext()).toEqual(source.buildSessionContext());
		expect(opened.getTree()).toEqual(source.getTree());
		expect(readFileSync(file, "utf8")).toBe(content);
		const appended = opened.appendCustomEntry("after-open", null);
		expect(SessionManager.open(file).getLeafId()).toBe(appended);
	});

	it("opens session files larger than Node's max string length", () => {
		const file = join(tempDir, "large.jsonl");
		writeFileSync(
			file,
			'{"type":"session","version":3,"id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n',
		);

		const fd = openSync(file, "r+");
		try {
			const newline = Buffer.from("\n");
			const stride = 16 * 1024 * 1024;
			for (let offset = stride; offset <= bufferConstants.MAX_STRING_LENGTH + stride; offset += stride) {
				writeSync(fd, newline, 0, newline.length, offset);
			}
		} finally {
			closeSync(fd);
		}

		appendFileSync(
			file,
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);

		const sessionManager = SessionManager.open(file, tempDir);
		expect(sessionManager.getSessionId()).toBe("abc");
		expect(sessionManager.getEntries()).toHaveLength(1);
		expect(sessionManager.buildSessionContext().messages).toEqual([{ role: "user", content: "hi", timestamp: 1 }]);
	});
});

describe("findMostRecentSession", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("returns null for empty directory", () => {
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("returns null for non-existent directory", () => {
		expect(findMostRecentSession(join(tempDir, "nonexistent"))).toBeNull();
	});

	it("ignores non-jsonl files", () => {
		writeFileSync(join(tempDir, "file.txt"), "hello");
		writeFileSync(join(tempDir, "file.json"), "{}");
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("ignores jsonl files without valid session header", () => {
		writeFileSync(join(tempDir, "invalid.jsonl"), '{"type":"message"}\n');
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("returns single valid session file", () => {
		const file = join(tempDir, "session.jsonl");
		writeFileSync(file, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
		expect(findMostRecentSession(tempDir)).toBe(file);
	});

	it("returns most recently modified session", async () => {
		const file1 = join(tempDir, "older.jsonl");
		const file2 = join(tempDir, "newer.jsonl");

		writeFileSync(file1, '{"type":"session","id":"old","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
		// Small delay to ensure different mtime
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(file2, '{"type":"session","id":"new","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(file2);
	});

	it("skips invalid files and returns valid one", async () => {
		const invalid = join(tempDir, "invalid.jsonl");
		const valid = join(tempDir, "valid.jsonl");

		writeFileSync(invalid, '{"type":"not-session"}\n');
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(valid, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("skips oversized corrupt files and returns a valid session", () => {
		const invalid = join(tempDir, "oversized.jsonl");
		const valid = join(tempDir, "valid.jsonl");
		writeFileSync(invalid, "x".repeat(HEADER_SCAN_LIMIT_BYTES + 1));
		writeFileSync(valid, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("filters most recent session by cwd", async () => {
		const projectA = join(tempDir, "project-a");
		const projectB = join(tempDir, "project-b");
		const fileA = join(tempDir, "a.jsonl");
		const fileB = join(tempDir, "b.jsonl");

		writeFileSync(
			fileA,
			`${JSON.stringify({ type: "session", id: "a", timestamp: "2025-01-01T00:00:00Z", cwd: projectA })}\n`,
		);
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(
			fileB,
			`${JSON.stringify({ type: "session", id: "b", timestamp: "2025-01-01T00:00:00Z", cwd: projectB })}\n`,
		);

		expect(findMostRecentSession(tempDir, projectA)).toBe(fileA);
		expect(findMostRecentSession(tempDir, projectB)).toBe(fileB);
	});
});

describe("SessionManager custom flat session directory", () => {
	let tempDir: string;
	let projectA: string;
	let projectB: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		projectA = join(tempDir, "project-a");
		projectB = join(tempDir, "project-b");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function createPersistedSession(cwd: string, label: string): string {
		const session = SessionManager.create(cwd, tempDir);
		session.appendMessage({ role: "user", content: label, timestamp: Date.now() });
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `reply to ${label}` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const sessionFile = session.getSessionFile();
		if (!sessionFile) {
			throw new Error("Expected persisted session file");
		}
		return sessionFile;
	}

	it("scopes current-folder APIs by cwd while listing all flat sessions", async () => {
		const sessionA = createPersistedSession(projectA, "from A");
		await new Promise((r) => setTimeout(r, 10));
		const sessionB = createPersistedSession(projectB, "from B");

		const progress: [number, number][] = [];
		const partialPaths: string[][] = [];
		const currentA = await SessionManager.list(projectA, tempDir, (loaded, total, partialSessions) => {
			progress.push([loaded, total]);
			if (partialSessions) partialPaths.push(partialSessions.map((session) => session.path));
		});
		expect(currentA.map((session) => session.path)).toEqual([sessionA]);
		expect(currentA[0]).toMatchObject({
			firstMessage: "from A",
			allMessagesText: "from A reply to from A",
			messageCount: 2,
		});
		expect(progress.at(-1)).toEqual([2, 2]);
		expect(partialPaths.flat().every((path) => path === sessionA)).toBe(true);

		const all = await SessionManager.listAll(tempDir);
		expect(new Set(all.map((session) => session.path))).toEqual(new Set([sessionA, sessionB]));

		const continuedA = SessionManager.continueRecent(projectA, tempDir);
		expect(continuedA.getSessionFile()).toBe(sessionA);
	});

	it("lists records across read-buffer boundaries the way open() loads them", async () => {
		const file = join(tempDir, "2025-01-01T00-00-00-000Z_boundary.jsonl");
		const header = `${JSON.stringify({ type: "session", version: 3, id: "boundary", timestamp: "2025-01-01T00:00:00Z", cwd: projectA })}\n`;
		const userLine = (text: string) =>
			JSON.stringify({
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2025-01-01T00:00:01Z",
				message: { role: "user", content: text, timestamp: 1 },
			});
		// Start a three-byte character one byte before the 1 MiB read boundary.
		const contentOffset = Buffer.byteLength(header) + userLine("").indexOf('"content":"') + '"content":"'.length;
		const text = `${"a".repeat(1024 * 1024 - 1 - contentOffset)}東京`;
		// JSON allows a raw carriage return as whitespace; open() keeps this record.
		const assistantLine = JSON.stringify({
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2025-01-01T00:00:02Z",
			message: { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2 },
		}).replace(',"timestamp":2', ',\r"timestamp":2');
		writeFileSync(file, `${header}${userLine(text)}\n${assistantLine}`);

		const [listed] = await SessionManager.list(projectA, tempDir);
		expect(listed).toMatchObject({ messageCount: 2, firstMessage: text, allMessagesText: `${text} done` });
		expect(listed?.modified.getTime()).toBe(2);
		expect(
			SessionManager.open(file)
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user", "assistant"]);
	});

	it.each(["current", "excluded", "all"] as const)("rejects a cancelled %s session listing", async (scope) => {
		createPersistedSession(projectA, "from A");
		createPersistedSession(projectB, "from B");
		const controller = new AbortController();
		const progress = (_loaded: number, _total: number, partialSessions?: readonly unknown[]) => {
			if (partialSessions) controller.abort();
		};
		const listing =
			scope === "all"
				? SessionManager.listAll(tempDir, progress, controller.signal)
				: SessionManager.list(
						scope === "current" ? projectA : join(tempDir, "other-project"),
						tempDir,
						progress,
						controller.signal,
					);

		await expect(listing).rejects.toMatchObject({ name: "AbortError" });
		await expect(SessionManager.listAll(undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
	});
});

describe("SessionManager.setSessionFile with corrupted files", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("truncates and rewrites empty file with valid header", () => {
		const emptyFile = join(tempDir, "empty.jsonl");
		writeFileSync(emptyFile, "");

		const sm = SessionManager.open(emptyFile, tempDir);

		// Should have created a new session with valid header
		expect(sm.getSessionId()).toBeTruthy();
		expect(sm.getHeader()).toBeTruthy();
		expect(sm.getHeader()?.type).toBe("session");

		// File should now contain a valid header
		const content = readFileSync(emptyFile, "utf-8");
		const lines = content.trim().split("\n").filter(Boolean);
		expect(lines.length).toBe(1);
		const header = JSON.parse(lines[0]);
		expect(header.type).toBe("session");
		expect(header.id).toBe(sm.getSessionId());
	});

	it("throws and preserves non-empty file without valid header", () => {
		const noHeaderFile = join(tempDir, "no-header.jsonl");
		const originalContent =
			'{"type":"message","id":"abc","parentId":"orphaned","timestamp":"2025-01-01T00:00:00Z","message":{"role":"assistant","content":"test"}}\n';
		writeFileSync(noHeaderFile, originalContent);

		expect(() => SessionManager.open(noHeaderFile, tempDir)).toThrow(
			`Session file is not a valid pi session: ${noHeaderFile}`,
		);
		expect(readFileSync(noHeaderFile, "utf-8")).toBe(originalContent);
	});

	it("throws and preserves non-session JSONL files", () => {
		const nonSessionFile = join(tempDir, "not-a-session.log");
		const originalContent = '{"type":"event","data":"not a session"}\n';
		writeFileSync(nonSessionFile, originalContent);

		expect(() => SessionManager.open(nonSessionFile, tempDir)).toThrow(
			`Session file is not a valid pi session: ${nonSessionFile}`,
		);
		expect(readFileSync(nonSessionFile, "utf-8")).toBe(originalContent);
	});

	it("preserves explicit session file path when recovering from corrupted file", () => {
		const explicitPath = join(tempDir, "my-session.jsonl");
		writeFileSync(explicitPath, "");

		const sm = SessionManager.open(explicitPath, tempDir);

		// The session file path should be preserved
		expect(sm.getSessionFile()).toBe(explicitPath);
	});

	it("keeps writing the current journal after refusing a non-session file", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("before"));
		const current = session.getSessionFile()!;
		const rejected = join(tempDir, "notes.jsonl");
		writeFileSync(rejected, "not a session\n");

		expect(() => session.setSessionFile(rejected)).toThrow(`Session file is not a valid pi session: ${rejected}`);
		session.appendMessage(userMsg("after"));

		expect(readFileSync(rejected, "utf8")).toBe("not a session\n");
		expect(SessionManager.open(current).buildSessionContext().messages).toMatchObject([
			{ content: "before" },
			{ content: "after" },
		]);
	});

	it("subsequent loads of initialized empty file work correctly", () => {
		const emptyFile = join(tempDir, "empty.jsonl");
		writeFileSync(emptyFile, "");

		const sm1 = SessionManager.open(emptyFile, tempDir);
		const sessionId = sm1.getSessionId();

		const sm2 = SessionManager.open(emptyFile, tempDir);
		expect(sm2.getSessionId()).toBe(sessionId);
		expect(sm2.getHeader()?.type).toBe("session");
	});
});

describe("SessionManager session file creation", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-session-persist-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("keeps the latest name global across navigation, clears, reload and new sessions", () => {
		const session = SessionManager.create(tempDir, tempDir);
		const root = session.appendMessage(userMsg("first question"));
		session.appendSessionInfo(" original name ");
		session.branch(root);
		const latestName = session.appendSessionInfo("latest name");
		session.resetLeaf();
		expect(session.getSessionName()).toBe("latest name");

		const info = session.getEntry(latestName);
		if (info?.type !== "session_info") throw new Error("missing name");
		info.name = " updated name ";
		expect(session.getSessionName()).toBe("updated name");

		const file = session.getSessionFile()!;
		expect(SessionManager.open(file).getSessionName()).toBe("latest name");
		session.appendSessionInfo(" ");
		expect(session.getSessionName()).toBeUndefined();
		expect(SessionManager.open(file).getSessionName()).toBeUndefined();
		session.newSession();
		expect(session.getSessionName()).toBeUndefined();
		session.setSessionFile(file);
		session.branch(root);
		session.createBranchedSession(root);
		expect(session.getSessionName()).toBeUndefined();
	});

	it("forks all branches into a private cross-workspace journal without changing their records", () => {
		const source = SessionManager.create(tempDir, tempDir);
		source.appendModelChange("anthropic", "source-model");
		source.appendThinkingLevelChange("high");
		const root = source.appendMessage(userMsg("shared question"));
		const firstBranch = source.appendMessage(userMsg("first branch"));
		source.branch(root);
		const secondBranch = source.appendMessage(userMsg("second branch"));
		source.appendCustomEntry("chunk-a", "λ".repeat(600_000));
		source.appendCustomEntry("chunk-b", "β".repeat(600_000));
		source.appendCustomEntry("oversized-record", "x".repeat(1_100_000));
		source.appendSessionInfo("fork name");
		const path = source.getSessionFile()!;
		const original = readFileSync(path, "utf8");
		const target = join(tempDir, "target");

		const fork = SessionManager.forkFrom(path, target, target, { id: "forked-session" });
		const forkPath = fork.getSessionFile()!;
		expect(fork.getHeader()).toMatchObject({
			type: "session",
			version: 3,
			id: "forked-session",
			cwd: target,
			parentSession: path,
		});
		expect(fork.getSessionName()).toBe("fork name");
		expect(readFileSync(forkPath, "utf8").split("\n").slice(1)).toEqual(original.split("\n").slice(1));
		expect(readFileSync(path, "utf8")).toBe(original);
		if (process.platform !== "win32") expect(statSync(forkPath).mode & 0o777).toBe(0o600);
		for (const manager of [fork, SessionManager.open(forkPath)]) {
			for (const [leaf, branchText] of [
				[firstBranch, "first branch"],
				[secondBranch, "second branch"],
			]) {
				manager.branch(leaf);
				expect(manager.buildSessionContext()).toMatchObject({
					thinkingLevel: "high",
					model: { provider: "anthropic", modelId: "source-model" },
					messages: [
						{ role: "user", content: "shared question" },
						{ role: "user", content: branchText },
					],
				});
			}
		}
	});

	it("does not create a file for a session with only setup entries", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendModelChange("anthropic", "claude-sonnet-4-5");
		session.appendThinkingLevelChange("off");

		expect(existsSync(session.getSessionFile()!)).toBe(false);
	});

	// #10000: the first prompt must survive a first turn that never produces an assistant message
	it("creates the file when the first user message is appended", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendModelChange("anthropic", "claude-sonnet-4-5");
		session.appendMessage(userMsg("first question"));

		const file = session.getSessionFile()!;
		expect(readSessionFileRoles(file)).toEqual(["session", "model_change", "user"]);
		expect(SessionManager.open(file, tempDir).buildSessionContext().messages).toHaveLength(1);
	});

	it("appends later entries to the file without rewriting earlier ones", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("first question"));
		session.appendCustomEntry("preset-state", { name: "plan" });
		session.appendMessage(assistantMsg("first answer"));

		expect(readSessionFileRoles(session.getSessionFile()!)).toEqual(["session", "user", "custom", "assistant"]);
	});

	it("keeps refusing appends while an unrelated file occupies a new session's path", () => {
		const file = join(tempDir, "explicit.jsonl");
		const session = SessionManager.open(file, tempDir);
		// Another writer creates the explicit path before this session's first conversation entry.
		writeFileSync(file, "unrelated\n");
		const eexist = expect.objectContaining({ code: "EEXIST" });

		expect(() => session.appendMessage(userMsg("first question"))).toThrow(eexist);
		expect(() => session.appendMessage(userMsg("second question"))).toThrow(eexist);
		expect(readFileSync(file, "utf8")).toBe("unrelated\n");
	});

	it("rolls back memory state when first creation fails with EEXIST and does not flush rejected entries later", () => {
		const file = join(tempDir, "explicit-rollback.jsonl");
		const session = SessionManager.open(file, tempDir);
		const setupId = session.appendModelChange("anthropic", "claude-sonnet-4-5");
		// Populate activeBranch cache before the colliding first-creation append.
		expect(session.buildSessionContext().messages).toEqual([]);

		writeFileSync(file, "unrelated\n");
		const eexist = expect.objectContaining({ code: "EEXIST" });

		expect(() => session.appendMessage(userMsg("rejected first"))).toThrow(eexist);
		expect(session.getLeafId()).toBe(setupId);
		expect(session.getEntries().map((entry) => entry.id)).toEqual([setupId]);
		expect(session.buildSessionContext().messages).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("unrelated\n");

		// Removing the colliding file and appending later must not silently flush the previously rejected entry.
		rmSync(file);
		const acceptedId = session.appendMessage(userMsg("accepted after removal"));
		expect(session.getLeafId()).toBe(acceptedId);
		expect(session.buildSessionContext().messages).toMatchObject([{ content: "accepted after removal" }]);

		const reopened = SessionManager.open(file, tempDir);
		expect(reopened.getLeafId()).toBe(acceptedId);
		expect(reopened.buildSessionContext().messages).toMatchObject([{ content: "accepted after removal" }]);
	});

	const canDenyWrites = process.platform !== "win32" && process.getuid?.() !== 0;
	const eacces = expect.objectContaining({ code: "EACCES" });

	// fitchmultz/pi#257: later appends must not leave entries from a failed append missing as their parents.
	it.runIf(canDenyWrites).each([
		{ recovery: "append", recover: (session: SessionManager) => session.appendMessage(userMsg("accepted after")) },
		{
			recovery: "save boundary",
			recover: (session: SessionManager) => {
				session.flushWorkingSession();
				session.appendMessage(userMsg("accepted after"));
			},
		},
	])("writes every entry from failed appends at the next $recovery once writable", ({ recover }) => {
		const session = SessionManager.create(tempDir, tempDir);
		const before = session.appendMessage(userMsg("durable before"));
		const file = session.getSessionFile()!;
		chmodSync(file, 0o400);
		expect(() => session.appendMessage(userMsg("failed during"))).toThrow(eacces);
		const failed = session.getLeafId()!;
		session.branch(before);
		expect(() => session.appendMessage(userMsg("other branch"))).toThrow(eacces);
		expect(() => session.flushWorkingSession()).toThrow(eacces);

		chmodSync(file, 0o600);
		recover(session);

		const reopened = SessionManager.open(file);
		expect(reopened.getLeafId()).toBe(session.getLeafId());
		expect(reopened.buildSessionContext()).toEqual(session.buildSessionContext());
		expect(reopened.buildSessionContext().messages).toMatchObject([
			{ content: "durable before" },
			{ content: "other branch" },
			{ content: "accepted after" },
		]);
		reopened.branch(failed);
		expect(reopened.buildSessionContext().messages).toMatchObject([
			{ content: "durable before" },
			{ content: "failed during" },
		]);
		session.flushWorkingSession();
	});

	it.runIf(canDenyWrites)("does not carry an unresolved write failure into a new session", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("old session"));
		chmodSync(session.getSessionFile()!, 0o400);
		expect(() => session.appendMessage(userMsg("unwritten"))).toThrow(eacces);

		session.newSession();
		session.appendMessage(userMsg("new session"));
		session.flushWorkingSession();
		expect(SessionManager.open(session.getSessionFile()!).buildSessionContext().messages).toMatchObject([
			{ content: "new session" },
		]);
	});
});

describe("SessionManager listing abort", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "session-list-abort-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	// #11956
	it("does not crash when aborted after a file that is not a session was skipped", async () => {
		// Larger than one 64 KB stream chunk, so the file is still being read when the listing skips it.
		writeFileSync(join(tempDir, "other.jsonl"), `{"type":"other"}\n${"x".repeat(1024 * 1024)}\n`);
		const controller = new AbortController();
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		try {
			expect(await SessionManager.listAll(tempDir, undefined, controller.signal)).toEqual([]);
			// The session picker aborts its loads when it closes, after files were skipped.
			controller.abort();
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			process.off("uncaughtException", onUncaught);
		}
		expect(uncaught).toEqual([]);
	});
});
