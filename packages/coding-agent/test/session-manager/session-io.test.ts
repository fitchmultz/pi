import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findCutPoint } from "../../src/core/compaction/compaction.ts";
import { projectionForAccounting, SessionManager } from "../../src/core/session-manager.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-session-io-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function user(content: string, timestamp = 1) {
	return { role: "user" as const, content, timestamp };
}

it("lists text across chunk boundaries without parsing large inline media strings, including incremental tails", async () => {
	const path = join(dir, "inline.jsonl");
	const header = { type: "session", version: 3, id: "inline", cwd: dir, timestamp: "2026-01-01T00:00:00Z" };
	const data = "Q".repeat(1024 * 1024 + 128);
	const record = (text: string, timestamp: number) =>
		JSON.stringify({
			type: "message",
			message: {
				role: "user",
				timestamp,
				content: [
					{ type: "text", text },
					{ type: "image", mimeType: "image/png", data },
					{ type: "audio", mimeType: "audio/wav", data: "YWJj" },
					{ type: "text", text: "尾" },
				],
			},
		});
	writeFileSync(path, `${JSON.stringify(header)}\nnot JSON\n${record("界🙂", 123)}\n`);
	const parse = vi.spyOn(JSON, "parse");
	try {
		const [first] = await SessionManager.listSummaries(dir, dir);
		expect(first).toMatchObject({ firstMessage: "界🙂 尾", messageCount: 1, modified: new Date(123) });
		appendFileSync(path, `${record('"data":"quoted"', 456)}\n{"type":"session_info","name":" renamed "}`);
		const [summary] = await SessionManager.listSummaries(dir, dir);
		const [full] = await SessionManager.list(dir, dir);
		expect(summary).toEqual({ ...full, isSummary: true, allMessagesText: "" });
		expect(full).toMatchObject({
			allMessagesText: '界🙂 尾 "data":"quoted" 尾',
			name: "renamed",
			messageCount: 2,
			modified: new Date(456),
		});
		expect(parse.mock.calls.some(([line]) => line.includes(data))).toBe(false);
	} finally {
		parse.mockRestore();
	}
});

it("reopens the append target on replacement and releases it when switching journals", () => {
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage(user("begin"));
	manager.appendMessage(user("next"));
	const path = manager.getSessionFile()!;
	const original = readFileSync(path, "utf8");
	const previous = join(dir, "old");
	renameSync(path, previous);
	copyFileSync(previous, path);
	const image = { type: "image" as const, mimeType: "image/png", data: "YWJj" };
	const id = manager.appendMessage({ role: "user", timestamp: 3, content: [image] });
	expect(manager.getEntry(id)).toMatchObject({ message: { content: [image] } });
	expect(readFileSync(previous, "utf8")).toBe(original);
	expect(SessionManager.open(path).getLeafId()).toBe(id);
	manager.newSession();
	manager.appendMessage(user("another"));
	manager.appendMessage(user("session"));
	manager.flushWorkingSession();
	expect(SessionManager.open(path).getLeafId()).toBe(id);
});

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
	"honors chmod during an append burst and rewrites the failed tail once",
	() => {
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage(user("one"));
		manager.appendMessage(user("two"));
		const path = manager.getSessionFile()!;
		chmodSync(path, 0o400);
		expect(() => manager.appendMessage(user("three"))).toThrow(expect.objectContaining({ code: "EACCES" }));
		chmodSync(path, 0o600);
		manager.appendMessage(user("four"));
		manager.appendSessionInfo("recovered");
		expect(SessionManager.open(path).getEntries()).toEqual(manager.getEntries());
	},
);

it("keeps rename activity file-wide through forks of the active path, clears, and rewrites", async () => {
	const manager = SessionManager.create(dir, dir);
	const a = manager.appendMessage(user("first", 100));
	manager.appendMessage(user("abandoned", 900));
	manager.appendSessionInfo("before");
	manager.branch(a);
	const b = manager.appendMessage(user("kept", 800));
	manager.appendSessionInfo(" ");
	expect(await SessionManager.listSummaries(dir, dir)).toMatchObject([
		{ name: undefined, firstMessage: "first", messageCount: 3, modified: new Date(900) },
	]);
	manager.createBranchedSession(b);
	manager.appendSessionInfo("branch");
	const rows = await SessionManager.listSummaries(dir, dir);
	expect(rows[1]).toMatchObject({ name: "branch", messageCount: 2, modified: new Date(800) });
});

it("validates filename hints and keeps earlier renamed duplicates ahead of a canonical match", async () => {
	const manager = SessionManager.create(dir, dir, { id: "target" });
	manager.appendMessage(user("a"));
	const path = manager.getSessionFile()!;
	const earlier = join(dir, "0.jsonl");
	copyFileSync(path, earlier);
	await SessionManager.listSummaries(dir, dir);
	expect(SessionManager.findById(dir, "target", dir)).toBe(earlier);
	writeFileSync(earlier, readFileSync(path, "utf8").replace('"target"', '"other"'));
	expect(SessionManager.findById(dir, "target", dir)).toBe(path);
	renameSync(path, join(dir, basename(path).replace("target", "other")));
	expect(SessionManager.findById(dir, "other", dir)).toBe(earlier);
});

it("shares only read-only projections until the branch, edits or checkpoint change", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(user("initial"));
	const project = () => projectionForAccounting(manager);
	const first = project();
	expect(project()).toBe(first);
	expect(Object.isFrozen(first)).toBe(true);
	expect(Object.isFrozen(first.entries)).toBe(true);
	expect(Object.isFrozen(first.messages)).toBe(true);
	expect(Object.isFrozen(first.entries[0])).toBe(true);
	expect(Object.isFrozen(first.entries[0]!.messages)).toBe(true);
	const writable = manager.buildSessionProjection();
	writable.messages.length = 0;
	writable.entries[0]!.messages.length = 0;
	expect(project().messages).toEqual([user("initial")]);
	expect(project().entries[0]!.messages).toEqual([user("initial")]);
	manager.appendContextEdit(id, { content: "edited" });
	const edited = manager.buildSessionProjection();
	const message = edited.messages[0]!;
	if (message.role !== "user") throw new Error("Expected user message");
	message.content = "caller mutation";
	expect(project().messages).toEqual([user("edited")]);
	expect(manager.buildSessionProjection().messages).toEqual([user("edited")]);
	manager.branch(id);
	expect(project().messages).toEqual([user("initial")]);
	manager.appendCompaction("summary", null, 100);
	expect(project().messages).toMatchObject([{ role: "compactionSummary", summary: "summary" }]);
	manager.resetLeaf();
	expect(project().messages).toEqual([]);
});

it.skipIf(process.platform === "win32").each([false, true])(
	"rejects a media store switch between hard links without accepting the append (reopened: %s)",
	(reopen) => {
		const original = SessionManager.create(dir, dir);
		original.appendMessage(user("start"));
		const path = original.getSessionFile()!;
		const second = join(dir, "other");
		mkdirSync(second);
		const other = join(second, "same-inode.jsonl");
		linkSync(path, other);
		const current = join(dir, "current.jsonl");
		symlinkSync(path, current);
		let manager = SessionManager.open(current);
		const append = (byte: number) =>
			manager.appendMessage({
				role: "user",
				timestamp: byte,
				content: [{ type: "image", mimeType: "image/png", data: Buffer.alloc(40_000, byte).toString("base64") }],
			});
		append(1);
		const last = append(2);
		if (reopen) manager = SessionManager.open(current);
		const accepted = manager.getEntries();
		const before = readFileSync(path, "utf8");
		rmSync(current);
		symlinkSync(other, current);
		expect(() => manager.appendMessage(user("text after retarget"))).toThrow(/media store changed.*reopen/i);
		expect(() => append(3)).toThrow(/media store changed.*reopen/i);
		expect(manager.getLeafId()).toBe(last);
		expect(manager.getEntries()).toEqual(accepted);
		manager.flushWorkingSession();
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(readdirSync(join(dir, "blobs"))).toHaveLength(2);
		expect(existsSync(join(second, "blobs"))).toBe(false);
		expect(SessionManager.open(path).getEntries()).toEqual(accepted);

		// Reopening after copying the complete store intentionally changes the binding.
		rmSync(other);
		copyFileSync(path, other);
		mkdirSync(join(second, "blobs"));
		for (const file of readdirSync(join(dir, "blobs"))) {
			copyFileSync(join(dir, "blobs", file), join(second, "blobs", file));
		}
		manager.setSessionFile(current);
		append(3);
		expect(SessionManager.open(other).getEntries()).toEqual(manager.getEntries());
		expect(SessionManager.open(path).getEntries()).toEqual(accepted);
	},
);

it.skipIf(process.platform === "win32")("rejects a text append after the blobs symlink changes targets", () => {
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage(user("initial"));
	const path = manager.getSessionFile()!;
	const blobs = join(dir, "blobs");
	const targets = [join(dir, "a"), join(dir, "b")];
	for (const target of targets) mkdirSync(target);
	symlinkSync(targets[0]!, blobs, "dir");
	const opened = SessionManager.open(path);
	const last = opened.appendMessage(user("before"));
	const before = readFileSync(path, "utf8");
	rmSync(blobs);
	symlinkSync(targets[1]!, blobs, "dir");
	expect(() => opened.appendMessage(user("after"))).toThrow(/media store changed.*reopen/i);
	expect(opened.getLeafId()).toBe(last);
	expect(readFileSync(path, "utf8")).toBe(before);
});

it("retries missing media on the same branch after a blob sync", () => {
	const manager = SessionManager.create(dir, dir);
	const image = { type: "image" as const, mimeType: "image/png", data: Buffer.alloc(40_000).toString("base64") };
	manager.appendMessage({ role: "user", timestamp: 1, content: [image] });
	const blobs = join(dir, "blobs");
	const path = join(blobs, readdirSync(blobs)[0]!);
	renameSync(path, `${path}.pending`);
	const project = () => projectionForAccounting(manager);
	expect(project().messages).toMatchObject([{ content: [{ type: "text" }] }]);
	renameSync(`${path}.pending`, path);
	expect(project().messages).toMatchObject([{ content: [image] }]);
});

it("prices tool arguments once for both retention and replay budgets", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(user("question"));
	let reads = 0;
	manager.appendMessage({
		...fauxAssistantMessage("reply"),
		content: [
			{
				type: "toolCall",
				id: "call",
				name: "tool",
				arguments: {
					get text() {
						reads++;
						return "value";
					},
				},
				thoughtSignature: "replay",
			},
		],
	});
	const entries = manager.getBranch();
	findCutPoint(entries, 0, entries.length, 1000);
	expect(reads).toBe(1);
});
