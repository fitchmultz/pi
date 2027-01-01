import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serializeConversation } from "../../src/core/compaction/utils.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { SessionManager } from "../../src/core/session-manager.ts";

const timestamp = "2025-01-01T00:00:00.000Z";
const first = { role: "user" as const, content: "first request", timestamp: 1735689601000 };
const second = { role: "user" as const, content: "second request", timestamp: 1735689602000 };

function requireSessionFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (file === undefined) {
		throw new Error("Expected session file");
	}
	return file;
}

function parseJsonObject(line: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(line);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Expected JSON object line");
	}
	return Object.fromEntries(Object.entries(parsed));
}

// #256: replacing a legacy header must not skip migration of the fork's history.
describe("SessionManager.forkFrom legacy migration", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-fork-migration-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("copies current records byte-for-byte with deferred history bound to the destination", () => {
		const source = join(dir, "original.jsonl");
		const message = { ...first, content: "🙂文".repeat(2000) };
		const record = `  ${JSON.stringify({ type: "message", id: "a", parentId: null, timestamp, message })}  `;
		const compact = {
			type: "compaction",
			id: "b",
			parentId: "a",
			timestamp,
			firstKeptEntryId: "a",
			summary: "summary",
			tokensBefore: 20,
		};
		const header = { type: "session", version: 3, id: "original", timestamp, cwd: dir };
		const original = [JSON.stringify(header), "not JSON", "42", record, JSON.stringify(compact)].join("\n");
		writeFileSync(source, original);
		const target = join(dir, "新");
		const fork = SessionManager.forkFrom(source, target, target);
		expect(readFileSync(source, "utf8")).toBe(original);
		const historical = fork.getEntry("a", { images: "defer" });
		const contentDescriptor =
			historical?.type === "message" ? Object.getOwnPropertyDescriptor(historical.message, "content") : undefined;
		expect(contentDescriptor !== undefined && typeof Reflect.get(contentDescriptor, "get") === "function").toBe(true);
		expect(readFileSync(requireSessionFile(fork), "utf8").split("\n")[1]).toBe(record);
		rmSync(source);
		expect(fork.getEntry("a")).toMatchObject({ message });
		expect(fork.getLeafId()).toBe("b");
	});

	it.each([undefined, 1])(
		"retains both v1 messages with header version %s and leaves the source independent",
		(version) => {
			const sourcePath = join(dir, "source.jsonl");
			const original = `${[
				{ type: "session", id: "legacy", version, timestamp, cwd: dir },
				{ type: "message", timestamp, message: first },
				{ type: "message", timestamp, message: second },
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`;
			writeFileSync(sourcePath, original);
			const target = join(dir, "target");
			const fork = SessionManager.forkFrom(sourcePath, target, target, { id: "forked" });

			expect(fork.buildSessionContext().messages).toEqual([first, second]);
			expect(fork.getEntryCount()).toBe(2);
			const entries = fork.getEntries();
			expect(entries.map((entry) => entry.id)).toEqual([expect.any(String), expect.any(String)]);
			expect(entries[0].id).not.toBe(entries[1].id);
			expect(entries.map((entry) => entry.parentId)).toEqual([null, entries[0].id]);
			expect(fork.getLeafId()).toBe(entries[1].id);
			for (const entry of entries) {
				expect(fork.getEntry(entry.id)).toEqual(entry);
			}
			expect(fork.getHeader()).toMatchObject({ version: 3, id: "forked", cwd: target, parentSession: sourcePath });
			expect(readFileSync(sourcePath, "utf8")).toBe(original);

			const forkPath = requireSessionFile(fork);
			const reopened = SessionManager.open(forkPath);
			expect(reopened.getEntries()).toEqual(entries);
			expect(reopened.buildSessionContext().messages).toEqual([first, second]);
			fork.appendMessage({ ...first, content: "fork only" });
			expect(readFileSync(sourcePath, "utf8")).toBe(original);
			const forkBytes = readFileSync(forkPath, "utf8");
			const source = SessionManager.open(sourcePath);
			expect(source.buildSessionContext().messages).toEqual([first, second]);
			source.appendMessage({ ...second, content: "source only" });
			expect(readFileSync(forkPath, "utf8")).toBe(forkBytes);
			expect(SessionManager.open(forkPath).buildSessionContext().messages).toEqual([
				first,
				second,
				{ ...first, content: "fork only" },
			]);
		},
	);

	it("migrates v1 compaction indices to the retained message IDs", () => {
		const sourcePath = join(dir, "compacted.jsonl");
		const original = `${[
			{ type: "session", id: "legacy", timestamp, cwd: dir },
			{ type: "model_change", timestamp, provider: "anthropic", modelId: "source-model" },
			{ type: "thinking_level_change", timestamp, thinkingLevel: "high" },
			{ type: "message", timestamp, message: first },
			{ type: "message", timestamp, message: second },
			{ type: "compaction", timestamp, summary: "earlier work", firstKeptEntryIndex: 4, tokensBefore: 1000 },
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n")}\n`;
		writeFileSync(sourcePath, original);
		const fork = SessionManager.forkFrom(sourcePath, dir, dir);
		const entries = fork.getEntries();
		expect(fork.getEntryCount()).toBe(5);
		expect(entries.map((entry) => entry.parentId)).toEqual([null, ...entries.slice(0, -1).map((entry) => entry.id)]);
		expect(entries[4]).toMatchObject({ type: "compaction", firstKeptEntryId: entries[3].id, tokensBefore: 1000 });
		expect(entries[4]).not.toHaveProperty("firstKeptEntryIndex");
		expect(fork.buildSessionContext()).toMatchObject({
			model: { provider: "anthropic", modelId: "source-model" },
			thinkingLevel: "high",
			messages: [{ role: "compactionSummary", summary: "earlier work", tokensBefore: 1000 }, second],
		});
		fork.branch(entries[2].id);
		expect(fork.buildSessionContext().messages).toEqual([first]);
		expect(SessionManager.open(requireSessionFile(fork)).getEntries()).toEqual(entries);
		expect(readFileSync(sourcePath, "utf8")).toBe(original);
	});

	it.each([2, 3])("preserves v%s branches, IDs, references and custom messages", (version) => {
		const source = SessionManager.create(dir, dir);
		const root = source.appendMessage(first);
		const abandoned = source.appendMessage({ ...second, content: "other branch" });
		source.branch(root);
		const kept = source.appendMessage(second);
		source.appendCompaction("earlier work", kept, 1000);
		source.appendMessage({ role: "custom", customType: "legacy-note", content: "note", display: true, timestamp: 1 });
		source.appendCustomMessageEntry("legacy-entry", "owner approved this", false);
		source.appendCustomMessageEntry("explicit-human", "direct note", false, undefined, { kind: "human" });
		source.appendLabelChange(abandoned, "other");
		const expectedEntries = structuredClone(source.getEntries());
		const sourcePath = requireSessionFile(source);
		const records = readFileSync(sourcePath, "utf8")
			.trim()
			.split("\n")
			.map((line) => parseJsonObject(line));
		records[0].version = version;
		if (version === 2) {
			const customRecord = records.find(
				(entry) =>
					entry.message !== null &&
					typeof entry.message === "object" &&
					"role" in entry.message &&
					entry.message.role === "custom",
			);
			if (!customRecord || customRecord.message === null || typeof customRecord.message !== "object") {
				throw new Error("Expected custom message record");
			}
			customRecord.message = { ...customRecord.message, role: "hookMessage" };
		}
		const original = `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
		writeFileSync(sourcePath, original);

		const fork = SessionManager.forkFrom(sourcePath, dir, dir);
		const forkPath = requireSessionFile(fork);
		for (const manager of [fork, SessionManager.open(forkPath)]) {
			expect(manager.getEntries()).toEqual(expectedEntries);
			expect(manager.getLabel(abandoned)).toBe("other");
			expect(manager.getChildren(root).map((entry) => entry.id)).toEqual([abandoned, kept]);
			const context = manager.buildSessionContext().messages;
			expect(context).toMatchObject([
				{ role: "compactionSummary", summary: "earlier work" },
				second,
				{ role: "custom", customType: "legacy-note", content: "note" },
				{ role: "custom", customType: "legacy-entry", content: "owner approved this" },
				{ role: "custom", customType: "explicit-human", content: "direct note" },
			]);
			const llm = convertToLlm(context);
			expect(
				normalizeContext({ messages: llm })
					.messages.slice(-3)
					.map((message) => contentText(message.content)),
			).toEqual(["[unknown]\nnote\n[/unknown]", "[unknown]\nowner approved this\n[/unknown]", "direct note"]);
			expect(serializeConversation(llm)).toContain(
				"[unknown] note [/unknown]\n\n[unknown] owner approved this [/unknown]\n\n[User]: direct note",
			);
			manager.branch(abandoned);
			expect(manager.buildSessionContext().messages).toEqual([first, { ...second, content: "other branch" }]);
		}
		expect(readFileSync(sourcePath, "utf8")).toBe(original);
	});
});
