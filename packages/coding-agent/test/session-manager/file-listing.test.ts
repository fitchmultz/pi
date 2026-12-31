import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findMostRecentSession, SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

let tempDir: string;
beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "session-list-"));
});
afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

function writeSession(file: string, cwd: string, id: string, mtime: number): void {
	writeFileSync(
		file,
		`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00Z", cwd })}\n`,
	);
	utimesSync(file, mtime, mtime);
}

describe("findMostRecentSession", () => {
	it("returns null when no session directory exists", () => {
		expect(findMostRecentSession(join(tempDir, "nonexistent"))).toBeNull();
	});

	it("returns null for an empty directory", () => {
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it.for([
		[
			"non-JSONL",
			"notes.txt",
			'{"type":"session","version":3,"id":"ignored","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n',
		],
		["missing header", "invalid.jsonl", '{"type":"message"}\n'],
		["over discovery scan limit", "oversized.jsonl", "x".repeat(1024 * 1024 + 1)],
	] as const)("skips a newer %s file and returns the valid session", ([, name, content]) => {
		const valid = join(tempDir, "valid.jsonl");
		writeSession(valid, tempDir, "valid", 1000);
		const ignored = join(tempDir, name);
		writeFileSync(ignored, content);
		utimesSync(ignored, 2000, 2000);

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("picks the most recently modified session in the requested directory scope", () => {
		const projectA = join(tempDir, "project-a");
		const projectB = join(tempDir, "project-b");
		const fileA = join(tempDir, "a.jsonl");
		const fileB = join(tempDir, "b.jsonl");
		writeSession(fileB, projectB, "b", 2000);
		writeSession(fileA, projectA, "a", 1000);

		expect(findMostRecentSession(tempDir)).toBe(fileB);
		expect(findMostRecentSession(tempDir, projectA)).toBe(fileA);
		expect(findMostRecentSession(tempDir, projectB)).toBe(fileB);
	});
});

describe("SessionManager custom flat session directory", () => {
	let projectA: string;
	let projectB: string;

	beforeEach(() => {
		projectA = join(tempDir, "project-a");
		projectB = join(tempDir, "project-b");
		mkdirSync(projectA);
		mkdirSync(projectB);
	});

	function createPersistedSession(cwd: string, label: string): string {
		const session = SessionManager.create(cwd, tempDir);
		session.appendMessage(userMsg(label));
		session.appendMessage(assistantMsg(`reply to ${label}`));
		const sessionFile = session.getSessionFile();
		if (sessionFile === undefined) {
			throw new Error("Expected persisted session file");
		}
		return sessionFile;
	}

	it("scopes current-folder APIs by cwd while listing all flat sessions", async () => {
		const sessionA = createPersistedSession(projectA, "from A");
		const sessionB = createPersistedSession(projectB, "from B");

		const progress: [number, number][] = [];
		const partialPaths: string[][] = [];
		const currentA = await SessionManager.list(projectA, tempDir, (loaded, total, partialSessions) => {
			progress.push([loaded, total]);
			if (partialSessions !== undefined) {
				partialPaths.push(partialSessions.map((session) => session.path));
			}
		});
		expect(currentA.map((session) => session.path)).toEqual([sessionA]);
		expect(currentA[0]).toMatchObject({
			firstMessage: "from A",
			allMessagesText: "from A reply to from A",
			messageCount: 2,
		});
		expect(progress.at(-1)).toEqual([2, 2]);
		expect(new Set(partialPaths.flat())).toEqual(new Set([sessionA]));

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
		expect(listed.modified.getTime()).toBe(2);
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
			if (partialSessions !== undefined) {
				controller.abort();
			}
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
	});
});

it("rejects a pre-aborted all-sessions listing with the signal shorthand", async () => {
	await expect(SessionManager.listAll(undefined, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});

describe("SessionManager listing abort", () => {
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
			await delay(20);
		} finally {
			process.off("uncaughtException", onUncaught);
		}
		expect(uncaught).toEqual([]);
	});
});
