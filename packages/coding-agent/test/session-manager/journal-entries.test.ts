import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { JsonValue, SystemMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportFromFile } from "../../src/core/export-html/index.ts";
import { parseExportedSessionFile, parseExportedSessionFileAsync } from "../../src/core/session-archive.ts";
import {
	type CompactionEntry,
	loadEntriesFromFile,
	parseSessionEntries,
	SessionManager,
} from "../../src/core/session-manager.ts";
import { createReadTool } from "../../src/core/tools/read.ts";
import { attestWorkingSessionJournal } from "../../src/core/working-session.ts";

const lead: SystemMessage = {
	role: "system",
	content: "Initial instructions",
	sections: { rules: "Follow the rules.", context: "Use the current project." },
	toolsAdded: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }],
	timestamp: 17,
};

function compaction(manager: SessionManager, id: string): CompactionEntry {
	const entry = manager.getEntry(id);
	if (entry?.type !== "compaction") {
		throw new Error(`Expected compaction ${id}`);
	}
	return entry;
}

function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Expected JSON object");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function rawEntry(journal: string, id: string): unknown {
	return journal
		.trimEnd()
		.split("\n")
		.map((line) => parseJsonObject(line))
		.find((entry) => entry.id === id);
}

function requireHeader(sessionManager: SessionManager) {
	const header = sessionManager.getHeader();
	if (!header) {
		throw new Error("Expected session header");
	}
	return header;
}

function requireSessionFile(sessionManager: SessionManager): string {
	const sessionFile = sessionManager.getSessionFile();
	if (sessionFile === undefined) {
		throw new Error("Expected session file");
	}
	return sessionFile;
}

function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return true;
	}
	if (Array.isArray(value)) {
		return value.every((item) => isJsonValue(item));
	}
	if (typeof value === "object") {
		return Object.values(value).every((item) => item === undefined || isJsonValue(item));
	}
	return false;
}

function requireTruncation(details: unknown): Record<string, unknown> & { content: string } {
	if (details === null || typeof details !== "object" || !("truncation" in details)) {
		throw new Error("Expected truncation details");
	}
	const truncation = details.truncation;
	if (
		truncation === null ||
		typeof truncation !== "object" ||
		Array.isArray(truncation) ||
		!("content" in truncation) ||
		typeof truncation.content !== "string"
	) {
		throw new Error("Expected truncation content string");
	}
	return { ...Object.fromEntries(Object.entries(truncation)), content: truncation.content };
}

describe("SessionManager journal encoding", () => {
	let dir: string;
	let manager: SessionManager;
	let file: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-journal-entries-"));
		manager = SessionManager.create(dir, dir);
		file = requireSessionFile(manager);
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("defers historical payloads while preserving metadata, branch navigation and append-only persistence", () => {
		const body = "a large historical result 日本語\n".repeat(4096);
		const user = manager.appendMessage({ role: "user", content: body, timestamp: 1 });
		const old = manager.appendMessage({
			role: "toolResult",
			toolCallId: "id",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: body }],
			details: { body },
			timestamp: 2,
		});
		const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: 3 });
		manager.appendCompaction("summary", kept, 100);
		manager.appendMessage({ role: "user", content: body, timestamp: 4 });
		const before = readFileSync(file, "utf8");
		const reopened = SessionManager.open(file);
		expect(reopened.buildSessionContext()).toEqual(manager.buildSessionContext());
		const entry = reopened.getEntry(old);
		if (entry?.type !== "message" || entry.message.role !== "toolResult") {
			throw new Error("Missing result");
		}
		expect(entry.parentId).toBe(user);
		const contentDescriptor = Object.getOwnPropertyDescriptor(entry.message, "content");
		expect(contentDescriptor !== undefined && typeof Reflect.get(contentDescriptor, "get") === "function").toBe(true);
		expect(entry.message.details).toEqual({ body });
		expect(entry.message.content).toEqual([{ type: "text", text: body }]);
		expect(reopened.getBranch()).toEqual(manager.getBranch());
		expect(reopened.getEntries()).toEqual(manager.getEntries());
		reopened.branch(old);
		expect(reopened.buildSessionContext().messages).toEqual([
			{ role: "user", content: body, timestamp: 1 },
			entry.message,
		]);
		reopened.appendMessage({ role: "user", content: "fork", timestamp: 5 });
		expect(readFileSync(file, "utf8").startsWith(before)).toBe(true);
		expect(SessionManager.open(file).getBranch()).toEqual(reopened.getBranch());
	});

	it("hydrates deferred fields in place with visible enumerable properties", () => {
		const body = "a large historical result body\n".repeat(512);
		manager.appendMessage({ role: "user", content: body, timestamp: 1 });
		const id = manager.appendMessage({
			role: "toolResult",
			toolCallId: "deferred",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: body }],
			details: { body },
			timestamp: 2,
		});
		const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: 3 });
		manager.appendCompaction("summary", kept, 100);

		const reopened = SessionManager.open(file);
		const entry = reopened.getEntry(id);
		if (entry?.type !== "message" || entry.message.role !== "toolResult") {
			throw new Error("Missing result");
		}
		const message = entry.message;
		expect(Object.getOwnPropertyDescriptor(message, "content")).toMatchObject({
			enumerable: true,
			configurable: true,
		});
		expect(Object.getOwnPropertyDescriptor(message, "details")).toMatchObject({
			enumerable: true,
			configurable: true,
		});
		expect(Object.keys(message)).toEqual(expect.arrayContaining(["content", "details"]));

		const serialized = JSON.stringify(message);
		expect(JSON.parse(serialized)).toEqual({
			role: "toolResult",
			toolCallId: "deferred",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: body }],
			details: { body },
			timestamp: 2,
		});
		expect(message.content).toEqual([{ type: "text", text: body }]);
		expect(message.details).toEqual({ body });
		expect(Object.getOwnPropertyDescriptor(message, "content")).toMatchObject({
			value: [{ type: "text", text: body }],
			writable: true,
			enumerable: true,
			configurable: true,
		});
		expect(Object.getOwnPropertyDescriptor(message, "details")).toMatchObject({
			value: { body },
			writable: true,
			enumerable: true,
			configurable: true,
		});
	});

	it("skips non-record JSONL values before hydrating", () => {
		const valid = {
			type: "custom" as const,
			id: "valid",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			customType: "test",
		};
		expect(parseSessionEntries(["null", "[1,2]", "42", '"text"', JSON.stringify(valid)].join("\n"))).toEqual([valid]);
	});

	it("validates exported JSONL records and JSON envelope entries", async () => {
		const header = requireHeader(manager);
		const id = manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		const entry = manager.getEntry(id);
		if (!entry) {
			throw new Error("Expected appended entry");
		}
		const jsonlPath = join(dir, "malformed-records.jsonl");
		writeFileSync(jsonlPath, `${[JSON.stringify(header), "null", "[1,2]", JSON.stringify(entry)].join("\n")}\n`);
		for (const entries of [parseExportedSessionFile(jsonlPath), await parseExportedSessionFileAsync(jsonlPath)]) {
			expect(entries.map((item) => item.id)).toEqual([header.id, id]);
		}
		const jsonPath = join(dir, "malformed-envelope.json");
		writeFileSync(jsonPath, JSON.stringify({ header, entries: [entry, null, [1, 2]], leafId: id }));
		expect(parseExportedSessionFile(jsonPath)).toEqual([]);
		expect(await parseExportedSessionFileAsync(jsonPath)).toEqual([]);
	});

	it("persists actual read output once, without changing the live tool result or its metadata", async () => {
		const path = join(dir, "large.txt");
		writeFileSync(path, "a line of input\n".repeat(3000));
		const readResult = await createReadTool(dir).execute("call-1", { path });
		const { content } = readResult;
		const details: unknown = readResult.details;
		if (!isJsonValue(details)) {
			throw new Error("Expected JSON details");
		}
		const { content: truncatedContent, ...metadata } = requireTruncation(details);
		expect(truncatedContent).toContain("a line of input");

		manager.appendMessage({ role: "user", content: "Read the file", timestamp: 1 });
		const id = manager.appendMessage({
			role: "toolResult",
			toolName: "read",
			toolCallId: "call-1",
			content,
			details,
			isError: false,
			timestamp: 2,
		});

		const live = manager.getEntry(id);
		expect(live).toMatchObject({ message: { details: { truncation: { content: truncatedContent } } } });
		expect(requireTruncation(details).content).toBe(truncatedContent);
		const saved = { message: { content, details: { truncation: metadata } } };
		const journal = readFileSync(file, "utf8");
		expect(rawEntry(journal, id)).toMatchObject(saved);
		expect(rawEntry(journal, id)).not.toHaveProperty("message.details.truncation.content");
		expect(SessionManager.open(file).getEntry(id)).toMatchObject(saved);
		attestWorkingSessionJournal(file, requireHeader(manager), manager.getEntries());
	});

	it("preserves extension truncation text that is absent from the displayed result", () => {
		manager.appendMessage({ role: "user", content: "Run the extension tool", timestamp: 1 });
		const details = { truncation: { content: "original preview", truncated: true } };
		const id = manager.appendMessage({
			role: "toolResult",
			toolName: "extension_tool",
			toolCallId: "extension-call",
			content: [{ type: "text", text: "See preview" }],
			details,
			isError: false,
			timestamp: 2,
		});

		const journal = readFileSync(file, "utf8");
		expect(rawEntry(journal, id)).toHaveProperty("message.details", details);
		expect(SessionManager.open(file).getEntry(id)).toHaveProperty("message.details", details);
		attestWorkingSessionJournal(file, requireHeader(manager), manager.getEntries());
		writeFileSync(file, journal.replace('"content":"original preview",', ""));
		expect(() => attestWorkingSessionJournal(file, requireHeader(manager), manager.getEntries())).toThrow("differs");
	});

	it.each(["live", "reopened"] as const)(
		"does not reference a system message that changed in memory after it was saved (%s journal)",
		(mode) => {
			const initial: SystemMessage = {
				role: "system",
				content: "Initial instructions",
				sections: { rules: "Old rules." },
				timestamp: 17,
			};
			const source = manager.appendMessage(initial);
			manager.appendMessage({ role: "user", content: "Start", timestamp: 1 });
			if (mode === "reopened") {
				manager = SessionManager.open(file);
			}
			const earlier = manager.getEntry(source);
			if (earlier?.type !== "message" || earlier.message.role !== "system" || !earlier.message.sections) {
				throw new Error("Expected system message with sections");
			}
			earlier.message.sections.rules = "New rules.";

			const changed = manager.appendCompaction("changed", null, 100);
			const repeated = manager.appendCompaction("unchanged since last compaction", null, 100);
			const journal = readFileSync(file, "utf8");
			expect(rawEntry(journal, source)).toHaveProperty("message.sections.rules", "Old rules.");
			expect(rawEntry(journal, changed)).toHaveProperty("systemMessage.sections.rules", "New rules.");
			expect(rawEntry(journal, repeated)).toHaveProperty("systemMessageRef", changed);
			const reopened = SessionManager.open(file);
			expect(compaction(reopened, repeated).systemMessage?.sections?.rules).toBe("New rules.");
			const reloadedSource = reopened.getEntry(changed);
			if (reloadedSource?.type !== "compaction" || !reloadedSource.systemMessage?.sections) {
				throw new Error("Expected compaction systemMessage");
			}
			reloadedSource.systemMessage.sections.rules = "Mutated after reload.";
			expect(compaction(reopened, repeated).systemMessage?.sections?.rules).toBe("New rules.");
		},
	);

	it("uses earlier system messages and compactions as sources and treats section order as prompt state", () => {
		const leadingId = manager.appendMessage(lead);
		manager.appendMessage({ role: "user", content: "Start", timestamp: 1 });
		const standard = manager.appendCompaction("first", null, 100);
		if (!lead.sections) {
			throw new Error("Expected lead sections");
		}
		const changed = { context: lead.sections.context, rules: lead.sections.rules };
		// Removing both names and adding them again moves them to a different position in the prompt.
		manager.appendMessage({ role: "system", content: "", sections: { rules: null, context: null }, timestamp: 2 });
		manager.appendMessage({ role: "system", content: "", sections: changed, timestamp: 3 });
		const changedId = manager.appendCompaction("changed", null, 100);

		const resumed = SessionManager.open(file);
		const repeated = resumed.appendCompaction("same as changed", null, 100);
		const journal = readFileSync(file, "utf8");
		expect(rawEntry(journal, standard)).toHaveProperty("systemMessageRef", leadingId);
		expect(rawEntry(journal, standard)).not.toHaveProperty("systemMessageTimestamp");
		expect(compaction(manager, standard).systemMessage?.timestamp).toBe(
			Date.parse(compaction(manager, standard).timestamp),
		);
		expect(rawEntry(journal, changedId)).not.toHaveProperty("systemMessageRef");
		const changedSections = compaction(resumed, changedId).systemMessage?.sections;
		if (!changedSections) {
			throw new Error("Expected changed compaction sections");
		}
		expect(Object.keys(changedSections)).toEqual(["context", "rules"]);
		expect(rawEntry(journal, repeated)).toHaveProperty("systemMessageRef", changedId);
		expect(rawEntry(journal, repeated)).not.toHaveProperty("systemMessage");

		const reopened = SessionManager.open(file);
		expect(reopened.getEntries()).toEqual(resumed.getEntries());
		expect(reopened.getBranch()).toEqual(resumed.getBranch());
		expect(reopened.buildContextEntries()).toEqual(resumed.buildContextEntries());
		expect(parseSessionEntries(journal)).toEqual(loadEntriesFromFile(file));
	});

	it("retains the exact original system timestamp for a provider summary block", () => {
		const leadingId = manager.appendMessage(lead);
		manager.appendMessage({ role: "user", content: "Earlier message", timestamp: 1 });
		const kept = manager.appendMessage({ role: "user", content: "Kept message", timestamp: 2 });
		const id = manager.appendCompaction("signed summary", kept, 100, undefined, undefined, undefined, {
			provider: "anthropic",
			api: "anthropic-messages",
			model: "claude-test",
			seconds: 1,
			block: { type: "compaction", content: "Earlier message" },
		});
		const journal = readFileSync(file, "utf8");
		expect(rawEntry(journal, id)).toMatchObject({ systemMessageRef: leadingId, systemMessageTimestamp: 17 });

		const reopened = SessionManager.open(file);
		expect(compaction(reopened, id).systemMessage).toEqual(lead);
		expect(reopened.buildSessionContext().messages).toEqual(manager.buildSessionContext().messages);
		expect(reopened.buildSessionContext().messages[0]).toHaveProperty("providerSummary.block");
		attestWorkingSessionJournal(file, requireHeader(manager), manager.getEntries());
	});

	it("rewrites branch copies without references to another file and exports hydrated HTML", async () => {
		manager.appendMessage(lead);
		const root = manager.appendMessage({ role: "user", content: "Start", timestamp: 1 });
		const update: SystemMessage = { role: "system", content: "A prompt update", timestamp: 2 };
		manager.appendMessage(update);
		const source = manager.appendCompaction("first branch", null, 100);
		manager.branch(root);
		manager.appendMessage(update);
		const id = manager.appendCompaction("second branch", null, 100);
		const expected = compaction(manager, id).systemMessage;
		const journal = readFileSync(file, "utf8");
		expect(rawEntry(journal, id)).toHaveProperty("systemMessageRef", source);

		const compressed = join(dir, "archive.jsonl.gz");
		writeFileSync(compressed, gzipSync(journal));
		const forked = SessionManager.forkFrom(compressed, dir, dir);
		expect(compaction(SessionManager.open(requireSessionFile(forked)), id).systemMessage).toEqual(expected);
		const branch = SessionManager.open(file, dir).createBranchedSession(id);
		if (branch === undefined) {
			throw new Error("Expected branched session file");
		}
		const branchJournal = readFileSync(branch, "utf8");
		expect(rawEntry(branchJournal, source)).toBeUndefined();
		expect(rawEntry(branchJournal, id)).toHaveProperty("systemMessage", expected);
		expect(compaction(SessionManager.open(branch), id).systemMessage).toEqual(expected);

		const output = await exportFromFile(compressed, join(dir, "out.html"));
		const html = readFileSync(output, "utf8");
		const embedded = html.match(
			/<script id="session-data" type="application\/json"( data-encoding="gzip")?>([^<]+)<\/script>/,
		);
		if (!embedded) {
			throw new Error("Expected embedded session-data script");
		}
		const isGzip = typeof embedded[1] === "string" && embedded[1].length > 0;
		const data = parseJsonObject(isGzip ? gunzipSync(Buffer.from(embedded[2], "base64")).toString() : embedded[2]);
		expect(data.entries).toContainEqual(expect.objectContaining({ id, systemMessage: expected }));
	});

	it("keeps summaries readable when a journal has an orphaned reference", () => {
		manager.appendMessage({ role: "user", content: "Start", timestamp: 1 });
		const id = manager.appendCompaction("still readable", null, 100);
		const journal = readFileSync(file, "utf8");
		const broken = journal.replace(
			'"summary":"still readable"',
			'"summary":"still readable","systemMessageRef":"absent"',
		);
		writeFileSync(file, broken);
		const restored = compaction(SessionManager.open(file), id);
		expect(restored.summary).toBe("still readable");
		expect(restored.systemMessage).toBeUndefined();
		expect(restored).not.toHaveProperty("systemMessageRef");
	});

	it("preserves malformed message records without message fields alongside flanking valid entries", () => {
		const before = JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: "before", origin: { kind: "human" }, timestamp: 1 },
		});
		const missingMessage = JSON.stringify({
			type: "message",
			id: "bad-missing",
			parentId: "m1",
			timestamp: "2026-01-01T00:00:01.000Z",
		});
		const nullMessage = JSON.stringify({
			type: "message",
			id: "bad-null",
			parentId: "bad-missing",
			timestamp: "2026-01-01T00:00:02.000Z",
			message: null,
		});
		const after = JSON.stringify({
			type: "message",
			id: "m2",
			parentId: "bad-null",
			timestamp: "2026-01-01T00:00:03.000Z",
			message: { role: "user", content: "after", origin: "bad", timestamp: 2 },
		});

		const entries = parseSessionEntries([before, missingMessage, nullMessage, after].join("\n"));

		expect(entries).toHaveLength(4);
		expect(entries.map((entry) => entry.id)).toEqual(["m1", "bad-missing", "bad-null", "m2"]);
		expect(entries[3]).toMatchObject({
			type: "message",
			id: "m2",
			message: { role: "user", content: "after", origin: { kind: "unknown" } },
		});
	});
});
