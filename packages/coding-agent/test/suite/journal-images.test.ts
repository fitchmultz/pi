import { createHash } from "node:crypto";
import fs, {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { isJsonValue } from "@earendil-works/chord/json";
import { type DocumentAttachment, fauxAssistantMessage, type VideoContent } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { collectEntriesForBranchSummary, prepareCompaction } from "../../src/core/compaction/index.ts";
import { exportFromFile, exportSessionToHtml } from "../../src/core/export-html/index.ts";
import { type Journal, parseDeferredJournalLine, resolveBlobDir } from "../../src/core/journal-images.ts";
import { exportSessionToJsonl } from "../../src/core/session-export.ts";
import {
	listAllSessionSummaries,
	listAllSessions,
	loadEntriesFromFile,
	type ReadonlySessionManager,
	SessionManager,
} from "../../src/core/session-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import {
	copyWorkingSession,
	openWorkingSession,
	readWorkingSession,
	writeWorkingSession,
} from "../../src/core/working-session.ts";
import { readJournalImageBlob } from "../../src/index.ts";
import { createHarness } from "./harness.ts";

let dir: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-journal-images-")));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function requireSessionFile(manager: Pick<SessionManager, "getSessionFile">): string {
	const file = manager.getSessionFile();
	if (file === undefined) {
		throw new Error("Expected session file");
	}
	return file;
}

function requireString(value: string | null | undefined, label: string): string {
	if (value === undefined || value === null) {
		throw new Error(`Expected ${label}`);
	}
	return value;
}

function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function nestedContent(entry: Record<string, unknown>, field: "message" | "replacement"): unknown {
	const container = entry[field];
	if (typeof container !== "object" || container === null || Array.isArray(container)) {
		return undefined;
	}
	return Reflect.get(container, "content");
}

const largeBytes = Buffer.alloc(32 * 1024 + 1, 0xab);
const largeImage = Object.freeze({
	type: "image" as const,
	mimeType: "image/jpeg",
	data: largeBytes.toString("base64"),
});
const blobRef = `${createHash("sha256").update(largeBytes).digest("hex")}.jpg`;
const storedImage = { type: "image", mimeType: "image/jpeg", blobRef };

it("reads verified archive blobs without opening or rewriting their journals (PIF-389)", () => {
	const agentDir = join(dir, "agent");
	const customSessionDir = join(dir, "archive");
	const options = { agentDir, customSessionDir };
	const agent = SessionManager.create(dir, undefined, { agentDir });
	agent.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	expect(readJournalImageBlob(requireSessionFile(agent), blobRef, options)).toBe(largeImage.data);

	const journalPath = join(customSessionDir, "nested", "old.jsonl");
	mkdirSync(dirname(journalPath), { recursive: true });
	writeFileSync(journalPath, '{"type":"session","version":1}\n');
	const before = { bytes: readFileSync(journalPath), mtime: statSync(journalPath).mtimeMs };
	const blobs = join(customSessionDir, "blobs");
	const file = join(blobs, blobRef);
	mkdirSync(join(dir, "blobs"));
	writeFileSync(join(dir, "blobs", blobRef), largeBytes);
	expect(readJournalImageBlob(journalPath, blobRef, options)).toBeUndefined();
	expect(existsSync(blobs)).toBe(false);
	mkdirSync(blobs);
	writeFileSync(file, largeBytes);
	writeFileSync(join(customSessionDir, blobRef), largeBytes);
	expect(readJournalImageBlob(journalPath, `../${blobRef}`, options)).toBeUndefined();
	expect(readJournalImageBlob(journalPath, blobRef, options)).toBe(largeImage.data);
	expect(readJournalImageBlob(journalPath, blobRef, { agentDir })).toBe(largeImage.data);
	expect(existsSync(join(dirname(journalPath), "blobs"))).toBe(false);
	writeFileSync(file, "corrupt");
	expect(() => readJournalImageBlob(journalPath, blobRef, options)).toThrow("SHA-256 mismatch");
	rmSync(file);
	symlinkSync(join(dir, "blobs", blobRef), file);
	expect(() => readJournalImageBlob(journalPath, blobRef, options)).toThrow("symlink");
	rmSync(file);
	mkdirSync(file);
	expect(() => readJournalImageBlob(journalPath, blobRef, options)).toThrow("not a regular file");
	expect({ bytes: readFileSync(journalPath), mtime: statSync(journalPath).mtimeMs }).toEqual(before);
});

it("writes exact bytes once across images, entries, and sessions, while keeping small and noncanonical data inline", () => {
	const fullThreshold = { ...largeImage, data: largeBytes.subarray(1).toString("base64") };
	const noncanonical = { ...largeImage, data: `${largeImage.data}\n` };
	const message = {
		role: "user" as const,
		timestamp: 1,
		content: [largeImage, fullThreshold, noncanonical, largeImage],
	};
	const manager = SessionManager.create(dir, dir);
	const first = manager.appendMessage(message);
	const path = requireSessionFile(manager);
	const blobDir = join(dir, "blobs");
	const blob = join(blobDir, blobRef);
	expect(readFileSync(blob)).toEqual(largeBytes);
	const firstInode = statSync(blob).ino;
	const edit = manager.appendContextEdit(first, { content: [largeImage] });
	const other = SessionManager.create(dir, dir);
	other.appendMessage(message);
	expect(readdirSync(blobDir)).toEqual([blobRef]);
	expect(statSync(blob).ino).toBe(firstInode);

	const [header, persisted, persistedEdit] = readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line) => parseJsonObject(line));
	expect(header.type).toBe("session");
	expect(nestedContent(persisted, "message")).toEqual([storedImage, fullThreshold, noncanonical, storedImage]);
	expect(nestedContent(persistedEdit, "replacement")).toEqual([storedImage]);
	const reopened = SessionManager.open(path);
	expect(reopened.getEntry(first, { images: "defer" })).toMatchObject({
		message: { content: message.content.map(({ data: _data, ...block }) => ({ ...block, data: "" })) },
	});
	expect(reopened.getEntry(first)).toMatchObject({ message });
	expect(reopened.getEntry(edit)).toMatchObject({ replacement: { content: [largeImage] } });
	expect(loadEntriesFromFile(path)[1]).toMatchObject({ message });
	expect(message.content[0]).toEqual({ type: "image", mimeType: "image/jpeg", data: largeBytes.toString("base64") });
});

it.skipIf(process.platform === "win32")("restricts blob file and directory permissions to the owner", () => {
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const blobDir = join(dir, "blobs");
	const blob = join(blobDir, blobRef);
	expect(statSync(blob).mode & 0o777).toBe(0o600);
	expect(statSync(blobDir).mode & 0o777).toBe(0o700);
});

it("defers and replays inline and external audio in mixed messages, forks, exports and restarts", async () => {
	const audio = {
		type: "audio" as const,
		mimeType: "audio/wav",
		data: largeBytes.toString("base64"),
		durationSec: 30,
	};
	const inline = { ...audio, data: "YWJj" };
	const writer = SessionManager.create(dir, dir);
	const first = writer.appendMessage({ role: "user", timestamp: 1, content: [inline, largeImage, audio] });
	writer.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "read",
		isError: false,
		timestamp: 2,
		content: [audio],
	});
	const path = requireSessionFile(writer);
	const audioRef = `${createHash("sha256").update(largeBytes).digest("hex")}.bin`;
	expect(readFileSync(join(dir, "blobs", audioRef))).toEqual(largeBytes);
	expect(readFileSync(path, "utf8")).not.toContain(audio.data);
	const manager = SessionManager.open(path);
	expect(manager.getEntry(first, { images: "defer" })).toMatchObject({
		message: {
			content: [
				{ type: "audio", data: "" },
				{ type: "image", data: "" },
				{ type: "audio", data: "" },
			],
		},
	});
	expect(manager.buildSessionContext().messages).toMatchObject([
		{ role: "user", content: [inline, largeImage, audio] },
		{ role: "toolResult", content: [audio] },
	]);
	const expected = manager.getBranch();
	const fork = SessionManager.forkFrom(path, dir, join(dir, "copy"));
	expect(fork.getBranch()).toEqual(expected);
	expect(loadEntriesFromFile(exportSessionToJsonl(manager, join(dir, "export.jsonl"))).slice(1)).toEqual(expected);
	const h = await createHarness({ sessionManager: manager });
	try {
		const hold = await h.session.acquireWorkingSession({ entries: "inline" });
		try {
			const artifact = join(dir, "restart.json");
			writeWorkingSession(artifact, hold.state);
			expect(openWorkingSession(readWorkingSession(artifact)).getBranch()).toEqual(expected);
		} finally {
			await hold.release();
		}
	} finally {
		h.cleanup();
	}
	rmSync(join(dir, "blobs", audioRef));
	expect(SessionManager.open(path).getBranch().at(-1)).toMatchObject({
		message: { content: [{ type: "text", text: `[Audio unavailable: missing blob ${audioRef}]` }] },
	});
});

it("leaves noncanonical video data untouched instead of silently changing its bytes", () => {
	const manager = SessionManager.create(dir, dir);
	const video = { type: "video" as const, mimeType: "video/mp4", data: "bad!" };
	const content = [video, { ...video, data: "YWJj\n" }];
	const id = manager.appendMessage({ role: "user", timestamp: 1, content });
	expect(SessionManager.open(requireSessionFile(manager)).getEntry(id)).toMatchObject({ message: { content } });
});

async function verifyJournalRestart(manager: SessionManager, data: string) {
	const h = await createHarness({ sessionManager: manager });
	try {
		const hold = await h.session.acquireWorkingSession();
		try {
			const artifact = join(dir, "restart.json");
			writeWorkingSession(artifact, hold.state);
			expect(readFileSync(artifact, "utf8")).not.toContain(data);
			const saved = readWorkingSession(artifact);
			expect(openWorkingSession(saved).getBranch()).toEqual(manager.getBranch());
			return saved;
		} finally {
			await hold.release();
		}
	} finally {
		h.cleanup();
	}
}

it("stores tiny videos as blobs and restores references and explicit options across forks and restart", async () => {
	const writer = SessionManager.create(dir, dir);
	const bytes = Buffer.from("tiny video");
	const data = bytes.toString("base64");
	const ref = `${createHash("sha256").update(bytes).digest("hex")}.bin`;
	const mimeType = "video/mp4";
	const options = { startSec: 1, endSec: 3, fps: 2 };
	const inline: VideoContent = { type: "video", mimeType, data, options, durationSec: 10 };
	const file: VideoContent = {
		type: "video",
		mimeType,
		source: { kind: "file", path: join(dir, "clip.mp4"), size: 123, mtimeMs: 42.5 },
	};
	const uri: VideoContent = { type: "video", mimeType, source: { kind: "uri", uri: "gs://bucket/clip.mp4" } };
	const id = writer.appendMessage({ role: "user", timestamp: 1, content: [file, inline, uri] });
	const toolId = writer.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "read",
		isError: false,
		timestamp: 2,
		content: [{ ...inline, options: { resolution: "low" } }],
	});
	const path = requireSessionFile(writer);
	const raw = readFileSync(path, "utf8");
	expect(raw).not.toContain(data);
	expect(nestedContent(parseJsonObject(raw.split("\n")[1]), "message")).toEqual([
		file,
		{ type: "video", mimeType, options, durationSec: 10, blobRef: ref },
		uri,
	]);
	expect(readdirSync(join(dir, "blobs"))).toEqual([ref]);
	expect(readFileSync(join(dir, "blobs", ref))).toEqual(bytes);
	const manager = SessionManager.open(path, dir);
	expect(manager.getEntry(id, { images: "defer" })).toMatchObject({
		message: { content: [file, { ...inline, data: "" }, uri] },
	});
	expect(manager.getEntry(id)).toMatchObject({ message: { content: [file, inline, uri] } });
	expect(manager.getEntry(toolId)).toMatchObject({
		message: { content: [{ ...inline, options: { resolution: "low" } }] },
	});
	const expected = manager.getBranch();
	const fork = SessionManager.forkFrom(path, dir, join(dir, "copy"));
	expect(fork.getBranch()).toEqual(expected);
	expect(readFileSync(requireSessionFile(fork), "utf8")).not.toContain(data);
	const saved = await verifyJournalRestart(manager, data);
	const pending = { role: "user", timestamp: 3, content: [file, inline] };
	expect(copyWorkingSession({ ...saved, steering: [pending] }).steering).toEqual([pending]);
	expect(() => copyWorkingSession({ ...saved, steering: [{ ...pending, content: [{ ...file, data }] }] })).toThrow(
		"steering[0].content[0]",
	);
	rmSync(join(dir, "blobs", ref));
	expect(SessionManager.open(path).getEntry(id)).toMatchObject({
		message: { content: [file, { type: "text", text: `[Video unavailable: missing blob ${ref}]` }, uri] },
	});
});

it("keeps document names, page selections and order across lazy history, fork, export and restart (PIF-409)", async () => {
	const bytes = Buffer.from("%PDF-1.7\n%%EOF\n");
	const ref = `${createHash("sha256").update(bytes).digest("hex")}.bin`;
	const metadata = { type: "document" as const, mimeType: "application/pdf", filename: "station.pdf", pageCount: 4 };
	const inline: DocumentAttachment = {
		...metadata,
		data: bytes.toString("base64"),
		options: { startPage: 2, endPage: 3 },
	};
	const file: DocumentAttachment = {
		...metadata,
		source: { kind: "file", path: join(dir, metadata.filename), size: bytes.length, mtimeMs: 42.5 },
	};
	const uri: DocumentAttachment = { ...metadata, source: { kind: "uri", uri: "gs://bucket/station.pdf" } };
	const renamed: DocumentAttachment = { ...metadata, data: inline.data, filename: "other.pdf" };
	const writer = SessionManager.create(dir, dir);
	const id = writer.appendMessage({ role: "user", timestamp: 1, content: [file, inline, uri] });
	writer.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "read",
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: "second copy" }, renamed],
	});
	const path = requireSessionFile(writer);
	const raw = readFileSync(path, "utf8");
	expect(raw).not.toContain(inline.data);
	expect(nestedContent(parseJsonObject(raw.split("\n")[1]), "message")).toEqual([
		file,
		{ ...metadata, options: inline.options, blobRef: ref },
		uri,
	]);
	expect(readdirSync(join(dir, "blobs"))).toEqual([ref]);
	expect(readFileSync(join(dir, "blobs", ref))).toEqual(bytes);
	const manager = SessionManager.open(path, dir);
	expect(manager.getEntry(id, { images: "defer" })).toMatchObject({
		message: { content: [file, { ...inline, data: "" }, uri] },
	});
	const expected = manager.getBranch();
	expect(expected).toMatchObject([
		{ message: { content: [file, inline, uri] } },
		{ message: { content: [{ type: "text", text: "second copy" }, renamed] } },
	]);
	expect(SessionManager.forkFrom(path, dir, join(dir, "copy")).getBranch()).toEqual(expected);
	expect(loadEntriesFromFile(exportSessionToJsonl(manager, join(dir, "export.jsonl"))).slice(1)).toEqual(expected);
	const saved = await verifyJournalRestart(manager, inline.data);
	const invalid = { role: "user", timestamp: 3, content: [{ ...file, data: inline.data }] };
	expect(() => copyWorkingSession({ ...saved, steering: [invalid] })).toThrow("steering[0].content[0]");
	rmSync(join(dir, "blobs", ref));
	expect(SessionManager.open(path).getEntry(id)).toMatchObject({
		message: { content: [file, { type: "text", text: `[Document unavailable: missing blob ${ref}]` }, uri] },
	});
});

it("rejects a traversal blobRef before it can be used as a file path", () => {
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const path = requireSessionFile(manager);
	writeFileSync(path, readFileSync(path, "utf8").replace(blobRef, `../${blobRef}`));
	expect(() => SessionManager.open(path)).toThrow("Invalid session image blobRef");
	expect(() => loadEntriesFromFile(path)).toThrow("Invalid session image blobRef");
});

it("shares the agent store across project and agent-run journals, and isolates custom and arbitrary sessions", async () => {
	const agentDir = join(dir, "agent");
	const shared = join(agentDir, "sessions", "blobs");
	const runPath = join(agentDir, "sessions", "agent-runs", "owner", "run", "chat.jsonl");
	const custom = join(dir, "custom");
	const customPath = join(custom, "nested", "chat.jsonl");
	const isolatedPath = join(dir, "custom-other", "chat.jsonl");
	const project = SessionManager.create(dir, undefined, { agentDir });
	project.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	for (const path of [runPath, customPath, isolatedPath]) {
		mkdirSync(dirname(path), { recursive: true });
		const writer = SessionManager.open(path, custom, dir, { agentDir });
		const id = writer.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
		expect(SessionManager.open(path, custom, dir, { agentDir }).getEntry(id)).toMatchObject({
			message: { content: [largeImage] },
		});
	}
	expect(resolveBlobDir(runPath, agentDir, custom)).toBe(shared);
	expect(resolveBlobDir(customPath, agentDir, custom)).toBe(join(custom, "blobs"));
	expect(resolveBlobDir(isolatedPath, agentDir, custom)).toBe(join(dirname(isolatedPath), "blobs"));
	expect(readdirSync(shared)).toEqual([blobRef]);
	expect(readdirSync(join(custom, "blobs"))).toEqual([blobRef]);
	expect(readdirSync(join(dirname(isolatedPath), "blobs"))).toEqual([blobRef]);
	expect(existsSync(join(dirname(runPath), "blobs"))).toBe(false);
	expect(existsSync(join(dirname(customPath), "blobs"))).toBe(false);

	const projectFile = requireSessionFile(project);
	copyFileSync(projectFile, join(shared, "decoy.jsonl"));
	for (const list of [listAllSessions, listAllSessionSummaries]) {
		expect((await list(undefined, { agentDir })).map(({ path }) => path)).toEqual([projectFile]);
	}
	expect(existsSync(join(shared, ".session-index.json"))).toBe(false);

	initTheme("dark");
	const output = await exportFromFile(customPath, { outputPath: join(dir, "custom.html"), sessionDir: custom });
	const html = readFileSync(output, "utf8");
	const images = /<script id="session-images" type="application\/json">(.*?)<\/script>/s.exec(html);
	expect(Object.values(parseJsonObject(requireString(images?.[1], "session images script")))).toEqual([
		{ mimeType: largeImage.mimeType, data: largeImage.data },
	]);
});

it("getEntries with deferred images scans metadata without opening blobs; the default reads the bytes", () => {
	const writer = SessionManager.create(dir, dir);
	writer.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const manager = SessionManager.open(requireSessionFile(writer));
	const blob = join(dir, "blobs", blobRef);
	const opens = vi.spyOn(fs, "openSync");
	syncBuiltinESMExports();
	try {
		expect(manager.getEntries({ images: "defer" })).toMatchObject([{ message: { content: [{ data: "" }] } }]);
		expect(opens.mock.calls.some(([path]) => path === blob)).toBe(false);
		expect(manager.getEntries()).toMatchObject([{ message: { content: [largeImage] } }]);
		expect(opens.mock.calls.some(([path]) => path === blob)).toBe(true);
	} finally {
		opens.mockRestore();
		syncBuiltinESMExports();
	}
});

it("throws on corruption only when image bytes are needed", () => {
	const manager = SessionManager.create(dir, dir);
	const id = manager.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const path = requireSessionFile(manager);
	writeFileSync(join(dir, "blobs", blobRef), Buffer.alloc(largeBytes.length));
	const reopened = SessionManager.open(path);
	expect(reopened.getEntry(id, { images: "defer" })).toMatchObject({ message: { content: [{ data: "" }] } });
	expect(() => reopened.getEntry(id)).toThrow(
		`integrity check failed (SHA-256 mismatch): ${join(dir, "blobs", blobRef)}`,
	);
	expect(() => loadEntriesFromFile(path)).toThrow("integrity check failed");
});

it("heals a same-size corrupt blob when appending the original image again", () => {
	const writer = SessionManager.create(dir, dir);
	const message = { role: "user" as const, timestamp: 1, content: [largeImage] };
	const first = writer.appendMessage(message);
	const blob = join(dir, "blobs", blobRef);
	const corrupt = Buffer.from(largeBytes);
	corrupt[0] = 0;
	writeFileSync(blob, corrupt);

	writer.appendMessage(message);
	expect(readFileSync(blob)).toEqual(largeBytes);
	expect(SessionManager.open(requireSessionFile(writer)).getEntry(first)).toMatchObject({ message });
});

it.skipIf(process.platform === "win32")("rejects a blob file symlink on read and replaces the link on write", () => {
	const writer = SessionManager.create(dir, dir);
	const message = { role: "user" as const, timestamp: 1, content: [largeImage] };
	const id = writer.appendMessage(message);
	const path = requireSessionFile(writer);
	const blob = join(dir, "blobs", blobRef);
	const target = join(dir, "other-file");
	renameSync(blob, target);
	symlinkSync(target, blob);

	expect(() => SessionManager.open(path).getEntry(id)).toThrow(/blob integrity.*symlink/i);
	writer.appendMessage(message);
	expect(lstatSync(blob).isFile()).toBe(true);
	expect(readFileSync(blob)).toEqual(largeBytes);
	expect(readFileSync(target)).toEqual(largeBytes);
});

it.skipIf(process.platform === "win32")("rejects a symlinked blobs directory on both read and write", () => {
	const writer = SessionManager.create(dir, dir);
	const message = { role: "user" as const, timestamp: 1, content: [largeImage] };
	const id = writer.appendMessage(message);
	const path = requireSessionFile(writer);
	const store = join(dir, "blobs");
	const target = join(dir, "other-dir");
	renameSync(store, target);
	symlinkSync(target, store, "dir");

	expect(() => SessionManager.open(path).getEntry(id)).toThrow(/blob integrity.*symlink/i);
	const other = { ...largeImage, data: Buffer.alloc(largeBytes.length, 0xdd).toString("base64") };
	expect(() => writer.appendMessage({ ...message, content: [other] })).toThrow(/blob integrity.*symlink/i);
	expect(readdirSync(target)).toEqual([blobRef]);
});

it.skipIf(process.platform === "win32")(
	"uses the same blob store through a symlinked project directory and its real path",
	() => {
		const agentDir = join(dir, "agent");
		const sessions = join(agentDir, "sessions");
		const project = join(dir, "external-project");
		const alias = join(sessions, "--project-alias--");
		mkdirSync(sessions, { recursive: true });
		mkdirSync(project);
		symlinkSync(project, alias, "dir");
		const aliasPath = join(alias, "new-run", "chat.jsonl");
		const realPath = join(project, "new-run", "chat.jsonl");
		// Neither the journal nor its immediate parent exists yet.
		expect(resolveBlobDir(aliasPath, agentDir)).toBe(resolveBlobDir(realPath, agentDir));

		const writer = SessionManager.open(aliasPath, undefined, dir, { agentDir });
		const id = writer.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
		expect(SessionManager.open(realPath, undefined, dir, { agentDir }).getEntry(id)).toMatchObject({
			message: { content: [largeImage] },
		});
	},
);

it("projects a missing blob as text, preserves same-store refs, and rejects cross-store copies", async () => {
	const manager = SessionManager.create(dir, dir);
	const id = manager.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const path = requireSessionFile(manager);
	rmSync(join(dir, "blobs", blobRef));
	const reopened = SessionManager.open(path, dir);
	const placeholder = { type: "text", text: `[Image unavailable: missing blob ${blobRef}]` };
	expect(reopened.getEntry(id, { images: "defer" })).toMatchObject({ message: { content: [{ data: "" }] } });
	expect(reopened.buildSessionContext().messages).toMatchObject([{ content: [placeholder] }]);
	expect(loadEntriesFromFile(path)[1]).toMatchObject({ message: { content: [placeholder] } });

	initTheme("dark");
	const html = readFileSync(await exportFromFile(path, join(dir, "missing.html")), "utf8");
	const data = /<script id="session-data" type="application\/json"( data-encoding="gzip")?>([^<]+)<\/script>/.exec(
		html,
	);
	const encoded = Buffer.from(requireString(data?.[2], "session data payload"), "base64");
	const isGzip = data?.[1] !== undefined && data[1] !== "";
	const session = parseJsonObject((isGzip ? gunzipSync(encoded) : encoded).toString("utf8"));
	expect(session.entries).toMatchObject([{ message: { content: [placeholder] } }]);

	const branch = requireString(reopened.createBranchedSession(id), "branched session file");
	const fork = requireSessionFile(SessionManager.forkFrom(path, dir, dir));
	for (const file of [branch, fork]) {
		expect(nestedContent(parseJsonObject(readFileSync(file, "utf8").split("\n")[1]), "message")).toEqual([
			storedImage,
		]);
	}
	const target = join(dir, "external");
	expect(() => SessionManager.forkFrom(path, dir, target)).toThrow(`missing blob ${blobRef}`);
	expect(readdirSync(target)).toEqual([]);
	writeFileSync(join(dir, "blobs", blobRef), largeBytes);
	expect(reopened.getEntry(id)).toMatchObject({ message: { content: [largeImage] } });
});

it("preserves a missing blob reference when forking a nested journal within its custom store", () => {
	const custom = join(dir, "custom");
	const path = join(custom, "team", "run.jsonl");
	const writer = SessionManager.open(path, custom, dir);
	const id = writer.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const blob = join(custom, "blobs", blobRef);
	rmSync(blob);

	const fork = SessionManager.forkFrom(path, dir, custom);
	const forkPath = requireSessionFile(fork);
	expect(nestedContent(parseJsonObject(readFileSync(forkPath, "utf8").split("\n")[1]), "message")).toEqual([
		storedImage,
	]);
	expect(fork.getEntry(id)).toMatchObject({
		message: { content: [{ type: "text", text: `[Image unavailable: missing blob ${blobRef}]` }] },
	});

	writeFileSync(blob, largeBytes);
	expect(SessionManager.open(forkPath, custom).getEntry(id)).toMatchObject({
		message: { content: [largeImage] },
	});
});

it("copies a nested custom journal's blobs when forking into its parent custom root", () => {
	const archive = join(dir, "archive");
	const team = join(archive, "team");
	const path = join(team, "run.jsonl");
	const writer = SessionManager.open(path, team, dir);
	const id = writer.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const sourceBlob = join(team, "blobs", blobRef);
	const targetBlob = join(archive, "blobs", blobRef);
	expect(readFileSync(sourceBlob)).toEqual(largeBytes);
	expect(existsSync(targetBlob)).toBe(false);

	const fork = SessionManager.forkFrom(path, dir, archive);
	const forkPath = requireSessionFile(fork);
	expect(dirname(forkPath)).toBe(archive);
	expect(readFileSync(targetBlob)).toEqual(largeBytes);
	rmSync(sourceBlob);
	expect(SessionManager.open(forkPath, archive).getEntry(id)).toMatchObject({
		message: { content: [largeImage] },
	});
});

it("copies an ancestor archive blob when forking into a nested child destination root", () => {
	const archive = join(dir, "archive-parent");
	const team = join(archive, "team");
	const path = join(team, "runs", "job.jsonl");
	const writer = SessionManager.open(path, archive, dir);
	const id = writer.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const archiveBlob = join(archive, "blobs", blobRef);
	const teamBlob = join(team, "blobs", blobRef);
	expect(readFileSync(archiveBlob)).toEqual(largeBytes);
	expect(existsSync(teamBlob)).toBe(false);

	const fork = SessionManager.forkFrom(path, dir, team);
	const forkPath = requireSessionFile(fork);
	expect(readFileSync(teamBlob)).toEqual(largeBytes);
	rmSync(archiveBlob);
	expect(SessionManager.open(forkPath, team).getEntry(id)).toMatchObject({
		message: { content: [largeImage] },
	});
});

it("finds a nested custom journal's ancestor blob store for both full and branch-only forks", () => {
	const source = join(dir, "old");
	const path = join(source, "runs", "job.jsonl");
	const manager = SessionManager.open(path, source, dir);
	const id = manager.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	expect(resolveBlobDir(path)).toBe(join(source, "runs", "blobs"));
	expect(loadEntriesFromFile(path)[1]).toMatchObject({ message: { content: [largeImage] } });

	const target = join(dir, "fork");
	mkdirSync(join(target, "blobs"), { recursive: true });
	writeFileSync(join(target, "blobs", blobRef), Buffer.alloc(largeBytes.length));
	const fork = SessionManager.forkFrom(path, dir, target);
	expect(readFileSync(join(target, "blobs", blobRef))).toEqual(largeBytes);
	const branchTarget = join(dir, "branch");
	const branch = SessionManager.open(path, branchTarget);
	const branchPath = requireString(branch.createBranchedSession(id), "branched session file");
	expect(readFileSync(join(branchTarget, "blobs", blobRef))).toEqual(largeBytes);
	rmSync(join(source, "blobs", blobRef));
	expect(fork.getEntry(id)).toMatchObject({ message: { content: [largeImage] } });
	expect(SessionManager.open(branchPath).getEntry(id)).toMatchObject({ message: { content: [largeImage] } });
});

function journal() {
	const writer = SessionManager.create(dir, dir);
	const first = { type: "image" as const, mimeType: "image/jpeg", data: "/9j/QUJD" };
	const second = { ...first, data: "eHl6" };
	const old = writer.appendMessage({
		role: "user",
		timestamp: 1,
		content: [{ type: "text", text: "界🙂" }, first, second],
	});
	const anchor = writer.appendCustomEntry("checkpoint");
	const kept = writer.appendMessage({ role: "user", timestamp: 2, content: [{ ...first, data: "YWJj" }] });
	writer.appendCompaction("older conversation", kept, 123);
	const path = requireSessionFile(writer);
	const expected = {
		oldEntry: writer.getEntry(old),
		branch: writer.getBranch(),
		entries: writer.getEntries(),
		tree: writer.getTree(),
	};
	// The first data string uses an escaped slash; the second follows multi-byte text.
	const original = readFileSync(path, "utf8").replaceAll("/9j/QUJD", "\\/9j\\/QUJD");
	writeFileSync(path, original);
	return { path, original, old, anchor, expected, first, second };
}

it("checks both paths but only hydrates the branch being left after the common ancestor", () => {
	const writer = SessionManager.create(dir, dir);
	const image = { ...largeImage, data: "YWJj" };
	const root = writer.appendMessage({ role: "user", timestamp: 1, content: [largeImage] });
	const target = writer.appendMessage({ role: "user", timestamp: 2, content: [image] });
	writer.branch(root);
	const first = writer.appendMessage({ role: "user", timestamp: 3, content: [image] });
	const last = writer.appendMessage({ role: "user", timestamp: 4, content: [image, largeImage] });
	const path = requireSessionFile(writer);
	const manager = SessionManager.open(path);
	const collect = () => collectEntriesForBranchSummary(manager, last, target);
	expect(collect()).toEqual({ commonAncestorId: root, entries: [writer.getEntry(first), writer.getEntry(last)] });

	// An eager read would have cached both unused entries for the rest of this synchronous turn.
	const blob = join(dir, "blobs", blobRef);
	writeFileSync(blob, "corrupt");
	expect(collect).toThrow("SHA-256 mismatch");
	writeFileSync(blob, largeBytes);
	writeFileSync(path, readFileSync(path, "utf8").replace(image.data, "eHl6"));
	expect(collect).toThrow("Session journal changed");
});

it("prepares the same compaction from active media and deferred ancestry as from the full branch", () => {
	const { path } = journal();
	const manager = SessionManager.open(path);
	const edited = manager.appendMessage({ role: "user", timestamp: 3, content: "replace me" });
	manager.appendContextEdit(edited, { content: [largeImage] });
	manager.appendMessage({ role: "user", timestamp: 4, content: "keep me" });
	const settings = { enabled: true, keepRecentTokens: 1, reserveTokens: 100 };
	const preparation = prepareCompaction(
		manager.getBranch({ images: "defer" }),
		settings,
		undefined,
		manager.buildSessionProjection(),
		undefined,
		"manual",
	);
	expect(preparation?.turnPrefixMessages).toContainEqual({ role: "user", timestamp: 3, content: [largeImage] });
	expect(preparation).toStrictEqual(
		prepareCompaction(manager.getBranch(), settings, undefined, undefined, undefined, "manual"),
	);
});

async function runCompactionHookCase(hook: boolean) {
	const { path, old, expected } = journal();
	const manager = SessionManager.open(path);
	manager.appendMessage({ role: "user", timestamp: 3, content: "keep this" });
	let historicalEntry: unknown;
	const harness = await createHarness({
		sessionManager: manager,
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi) => {
				if (hook) {
					pi.on("session_before_compact", (event) => {
						historicalEntry = event.branchEntries.find((entry) => entry.id === old);
					});
				}
			},
		],
	});
	try {
		harness.setResponses([fauxAssistantMessage("new summary")]);
		await harness.session.compact();
		return { path, old, manager, historicalEntry, expectedOldEntry: expected.oldEntry };
	} finally {
		harness.cleanup();
	}
}

it("hydrates inactive media for a registered compaction hook", async () => {
	const { historicalEntry, expectedOldEntry } = await runCompactionHookCase(true);
	expect(historicalEntry).toEqual(expectedOldEntry);
});

it("keeps inactive media deferred when no compaction hook is registered", async () => {
	const { path, old, manager, historicalEntry } = await runCompactionHookCase(false);
	expect(historicalEntry).toBeUndefined();
	writeFileSync(path, readFileSync(path, "utf8").replace("eHl6", "QUJD"));
	expect(() => manager.getEntry(old)).toThrow("Session journal changed");
});

it("keeps inactive image bytes on disk and restores plain JSON for context, tree, exports, working-session save and fork", async () => {
	const { path, original, old, anchor, expected, first, second } = journal();
	const manager = SessionManager.open(path);
	const h = await createHarness({ sessionManager: manager });
	try {
		expect(manager.buildSessionContext().messages).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: [{ ...first, data: "YWJj" }],
			}),
		);
		expect(manager.getBranch({ images: "defer" }).find((entry) => entry.id === old)).toMatchObject({
			message: { content: [{ type: "text" }, { data: "" }, { data: "" }] },
		});
		expect(manager.getEntry(old)).toEqual(expected.oldEntry);
		expect(manager.getBranch()).toEqual(expected.branch);
		expect(manager.getEntries()).toEqual(expected.entries);
		expect(manager.getTree()).toEqual(expected.tree);
		expect(isJsonValue(manager.getEntries())).toBe(true);
		expect(isJsonValue(manager.getTree(), { omitUndefinedProperties: true })).toBe(true);
		const exported = exportSessionToJsonl(manager, join(dir, "export.jsonl"));
		expect(loadEntriesFromFile(exported).slice(1)).toEqual(expected.branch);
		initTheme("dark");
		const html = await exportSessionToHtml(manager, undefined, join(dir, "export.html"));
		const images = /<script id="session-images" type="application\/json">(.*?)<\/script>/s.exec(
			readFileSync(html, "utf8"),
		);
		expect(Object.values(parseJsonObject(requireString(images?.[1], "session images script")))).toEqual(
			expect.arrayContaining([
				{ mimeType: first.mimeType, data: first.data },
				{ mimeType: second.mimeType, data: second.data },
			]),
		);

		const hold = await h.session.acquireWorkingSession({ entries: "inline" });
		try {
			const artifact = join(dir, "working-session.json");
			writeWorkingSession(artifact, hold.state);
			const saved = readWorkingSession(artifact);
			expect(saved.entries).toEqual(expected.entries);
			const restored = openWorkingSession(saved);
			expect(restored.getEntries()).toEqual(expected.entries);
			expect(restored.getBranch({ images: "defer" })[0]).toEqual(manager.getBranch({ images: "defer" })[0]);
		} finally {
			await hold.release();
		}

		await h.session.navigateTree(anchor);
		expect(h.session.messages).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: [{ type: "text", text: "界🙂" }, first, second],
			}),
		);
		const fork = requireString(manager.createBranchedSession(anchor), "branched session file");
		expect(SessionManager.open(fork).getEntry(old)).toEqual(expected.oldEntry);
		expect(readFileSync(path, "utf8")).toBe(original);
	} finally {
		h.cleanup();
	}
});

it.each(["replace", "rewrite", "truncate"])("refuses wrong bytes after %s; metadata stays readable", (change) => {
	const { path, old, original } = journal();
	const manager = SessionManager.open(path);
	if (change === "replace") {
		const replacement = join(dir, "replacement");
		writeFileSync(replacement, original);
		renameSync(replacement, path);
	} else if (change === "rewrite") {
		writeFileSync(path, original.replace("eHl6", "QUJD"));
	} else {
		truncateSync(path, original.indexOf("eHl6"));
	}
	expect(manager.getEntries({ images: "defer" }).map((entry) => entry.id)).toContain(old);
	expect(manager.getEntry(old, { images: "defer" })).toMatchObject({
		message: { content: [{ type: "text" }, { data: "" }, { data: "" }] },
	});
	expect(() => manager.getEntry(old)).toThrow("Session journal changed");
});

it("binds duplicate and substring image payloads on the same line to distinct byte spans", () => {
	const dup = { type: "image" as const, mimeType: "image/png", data: "YWJjZGVm" };
	const sub = { type: "image" as const, mimeType: "image/png", data: "YWJj" };
	const writer = SessionManager.create(dir, dir);
	const id = writer.appendMessage({
		role: "user",
		content: [{ type: "text", text: "YWJjZGVm" }, dup, dup, sub],
		timestamp: 1,
	});
	writer.appendMessage({ ...fauxAssistantMessage("ok"), timestamp: 2 });
	writer.appendCompaction("summary", id, 1);
	const path = requireSessionFile(writer);
	const original = readFileSync(path, "utf8");

	// Corrupt only the second identical image payload on disk.
	const firstImagePos = original.indexOf('"data":"YWJjZGVm"');
	const secondImagePos = original.indexOf('"data":"YWJjZGVm"', firstImagePos + 1);
	expect(firstImagePos).toBeGreaterThan(-1);
	expect(secondImagePos).toBeGreaterThan(firstImagePos);

	const manager = SessionManager.open(path);
	const mutated = `${original.slice(0, secondImagePos)}"data":"QUJDREVm"${original.slice(secondImagePos + '"data":"YWJjZGVm"'.length)}`;
	writeFileSync(path, mutated);
	expect(() => manager.getEntry(id)).toThrow("Session journal changed");
});

it("handles mixed JSON-escaped and plain duplicate image payloads without throwing", () => {
	const payload = "/9j/QUJD";
	const img = { type: "image" as const, mimeType: "image/jpeg", data: payload };
	const writer = SessionManager.create(dir, dir);
	const id = writer.appendMessage({ role: "user", content: [img, img], timestamp: 1 });
	writer.appendMessage({ ...fauxAssistantMessage("ok"), timestamp: 2 });
	writer.appendCompaction("summary", id, 1);
	const path = requireSessionFile(writer);
	const expected = writer.getEntry(id);
	const original = readFileSync(path, "utf8");

	// Escape only the first occurrence's slashes (`\/`), leaving the second plain.
	const escapedFirst = original.replace(`"data":"${payload}"`, `"data":"\\/9j\\/QUJD"`);
	expect(escapedFirst).not.toBe(original);
	writeFileSync(path, escapedFirst);

	const manager = SessionManager.open(path);
	const entry = manager.getEntry(id);
	expect(entry).toEqual(expected);
});

it("AgentSession boundary preview keeps compaction-inactive images deferred while hydrating active context", async () => {
	const oldImage = { type: "image" as const, mimeType: "image/png", data: "QUJDREVm" };
	const activeImage = { type: "image" as const, mimeType: "image/png", data: "YWJjZGVm" };
	const writer = SessionManager.create(dir, dir);
	const oldId = writer.appendMessage({ role: "user", content: [oldImage], timestamp: 1 });
	const keptId = writer.appendMessage({ ...fauxAssistantMessage("kept"), timestamp: 2 });
	writer.appendCompaction("summary", keptId, 1);
	writer.appendMessage({ role: "user", content: [activeImage], timestamp: 3 });
	const path = requireSessionFile(writer);

	const manager = SessionManager.open(path);
	// Mutate only the pre-compaction image on disk BEFORE the boundary runs so any eager hydration
	// in AgentSession._createBoundaryPreviewManager throws "Session journal changed".
	const original = readFileSync(path, "utf8");
	const mutated = original.replace(`"data":"${oldImage.data}"`, `"data":"ZZZZZZZZ"`);
	expect(mutated).not.toBe(original);
	writeFileSync(path, mutated);

	let observedActiveImage: unknown;
	let observedNoticeInPreview = false;
	const harness = await createHarness({
		sessionManager: manager,
		settings: { compaction: { enabled: false } },
		extensionFactories: [
			(pi) => {
				pi.on("agent_before_settle", () => ({
					entries: [{ type: "custom_message", customType: "notice", content: "done", display: true }],
				}));
				pi.on("agent_before_settle", (event) => {
					const activeUser = event.context.contextMessages.find(
						(m) => m.role === "user" && Array.isArray(m.content) && m.content.some((p) => p.type === "image"),
					);
					observedActiveImage =
						activeUser && activeUser.role === "user" && Array.isArray(activeUser.content)
							? activeUser.content[0]
							: undefined;
					observedNoticeInPreview = event.context.contextMessages.some(
						(m) => m.role === "custom" && m.customType === "notice",
					);
				});
			},
		],
	});
	try {
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("follow up");
		expect(observedActiveImage).toEqual(activeImage);
		expect(observedNoticeInPreview).toBe(true);
		expect(manager.getEntries({ images: "defer" })).toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: "notice" }),
		);
		// Confirm the pre-compaction image really stayed deferred (explicitly hydrating it sees the disk change).
		expect(() => manager.getEntry(oldId)).toThrow("Session journal changed");
	} finally {
		harness.cleanup();
	}
});

it("defers live-appended images across initial persist, incremental appends, and in-memory isolation", () => {
	const setupImage = { type: "image" as const, mimeType: "image/png", data: "c2V0dXA=" };
	const firstImage = { type: "image" as const, mimeType: "image/jpeg", data: "/9j/bGl2ZTE=" };
	const secondImage = { type: "image" as const, mimeType: "image/webp", data: "dG9vbHJlcw==" };
	const editedImage = { type: "image" as const, mimeType: "image/png", data: "ZWRpdGVk" };

	const manager = SessionManager.create(dir, dir);
	const setupId = manager.appendCustomMessageEntry("setup-note", [{ type: "text", text: "界🙂" }, setupImage], true);
	// Warm activeBranch before the journal file is created so initial persist must invalidate cached entries.
	expect(manager.getBranch()).toHaveLength(1);

	const firstMsg = {
		role: "user" as const,
		timestamp: 1,
		content: [{ type: "text" as const, text: "界🙂" }, firstImage],
	};
	const firstId = manager.appendMessage(firstMsg);
	const toolResultMsg = {
		role: "toolResult" as const,
		toolCallId: "call-1",
		toolName: "read",
		isError: false,
		timestamp: 2,
		content: [{ type: "text" as const, text: "ok" }, secondImage],
	};
	const secondId = manager.appendMessage(toolResultMsg);
	const editId = manager.appendContextEdit(firstId, { content: [{ type: "text", text: "edited" }, editedImage] });

	// Caller-owned objects stay untouched.
	expect(firstImage.data).toBe("/9j/bGl2ZTE=");
	expect(secondImage.data).toBe("dG9vbHJlcw==");
	expect(editedImage.data).toBe("ZWRpdGVk");

	const deferredEntries = manager.getEntries({ images: "defer" });
	expect(deferredEntries.find((entry) => entry.id === setupId)).toMatchObject({
		content: [{ type: "text", text: "界🙂" }, { data: "" }],
	});
	expect(deferredEntries.find((entry) => entry.id === firstId)).toMatchObject({
		message: { content: [{ type: "text", text: "界🙂" }, { data: "" }] },
	});
	expect(deferredEntries.find((entry) => entry.id === secondId)).toMatchObject({
		message: { content: [{ type: "text", text: "ok" }, { data: "" }] },
	});
	expect(deferredEntries.find((entry) => entry.id === editId)).toMatchObject({
		replacement: { content: [{ type: "text", text: "edited" }, { data: "" }] },
	});
	expect(manager.getBranch(undefined, { images: "defer" })).toEqual(deferredEntries);

	expect(manager.getEntry(setupId)).toMatchObject({
		content: [{ type: "text", text: "界🙂" }, setupImage],
	});
	expect(manager.getEntry(firstId)).toMatchObject({ message: firstMsg });
	expect(manager.getEntry(secondId)).toMatchObject({ message: toolResultMsg });
	expect(manager.getEntry(editId)).toMatchObject({
		replacement: { content: [{ type: "text", text: "edited" }, editedImage] },
	});
	expect(manager.getEntries()).toHaveLength(4);
	expect(manager.getBranch()).toEqual(manager.getEntries());
	expect(manager.buildSessionContext().messages).toMatchObject([
		{ role: "custom", content: [{ type: "text", text: "界🙂" }, setupImage] },
		{ role: "user", content: [{ type: "text", text: "edited" }, editedImage] },
		{ role: "toolResult", content: [{ type: "text", text: "ok" }, secondImage] },
	]);
	expect(isJsonValue(manager.getEntries(), { omitUndefinedProperties: true })).toBe(true);

	// In-memory managers keep payloads intact even when defer is requested.
	const memory = SessionManager.inMemory(dir);
	memory.appendMessage(firstMsg);
	expect(memory.getEntries({ images: "defer" })[0]).toMatchObject({ message: firstMsg });
	expect(memory.getBranch(undefined, { images: "defer" })[0]).toMatchObject({ message: firstMsg });
});

it("keeps live-appended images deferred with exact byte recovery across separator-check appends and rewrites", () => {
	const existingImage = { type: "image" as const, mimeType: "image/png", data: "ZXhpc3Rpbmc=" };
	const appendedImage = { type: "image" as const, mimeType: "image/png", data: "YXBwZW5kZWQ=" };
	const branchedImage = { type: "image" as const, mimeType: "image/png", data: "YnJhbmNoZWQ=" };

	const seed = SessionManager.create(dir, dir);
	const existingId = seed.appendMessage({
		role: "user",
		timestamp: 1,
		content: [{ type: "text", text: "seed" }, existingImage],
	});
	const path = requireSessionFile(seed);
	// Strip the trailing newline so the next append hits checkSeparator: true.
	const withoutNewline = readFileSync(path, "utf8").replace(/\n$/, "");
	writeFileSync(path, withoutNewline);

	const reopened = SessionManager.open(path, dir);
	const appendedId = reopened.appendMessage({
		role: "user",
		timestamp: 2,
		content: [{ type: "text", text: "界🙂" }, appendedImage],
	});

	expect(reopened.getBranch(undefined, { images: "defer" })).toMatchObject([
		{ id: existingId, message: { content: [{ type: "text" }, { data: "" }] } },
		{ id: appendedId, message: { content: [{ type: "text" }, { data: "" }] } },
	]);
	expect(reopened.getEntry(appendedId)).toMatchObject({
		message: { content: [{ type: "text", text: "界🙂" }, appendedImage] },
	});

	// Rewrite via createBranchedSession() into a new file and verify offsets/inode are rebound.
	const leafId = reopened.appendMessage({
		role: "user",
		timestamp: 3,
		content: [{ type: "text", text: "leaf" }, branchedImage],
	});
	const branchedPath = requireString(reopened.createBranchedSession(leafId), "branched session file");
	expect(reopened.getEntries({ images: "defer" })).toMatchObject([
		{ id: existingId, message: { content: [{ type: "text" }, { data: "" }] } },
		{ id: appendedId, message: { content: [{ type: "text" }, { data: "" }] } },
		{ id: leafId, message: { content: [{ type: "text" }, { data: "" }] } },
	]);
	expect(SessionManager.open(branchedPath).buildSessionContext().messages).toMatchObject([
		{ content: [{ type: "text", text: "seed" }, existingImage] },
		{ content: [{ type: "text", text: "界🙂" }, appendedImage] },
		{ content: [{ type: "text", text: "leaf" }, branchedImage] },
	]);
	expect(reopened.getEntry(leafId)).toMatchObject({
		message: { content: [{ type: "text", text: "leaf" }, branchedImage] },
	});

	// Tampering with the rewritten file must be detected against the rebound inode/spans.
	const rewritten = readFileSync(branchedPath, "utf8");
	writeFileSync(branchedPath, rewritten.replace(appendedImage.data, "VEVTVElORzEy"));
	expect(() => reopened.getEntry(appendedId)).toThrow("Session journal changed");
});

const canDenyWrites = process.platform !== "win32" && process.getuid?.() !== 0;

it.runIf(canDenyWrites)("rebinds deferred live images when _rewriteFile() recovers from a failed append", () => {
	const firstImage = { type: "image" as const, mimeType: "image/png", data: "Zmlyc3Q=" };
	const failedImage = { type: "image" as const, mimeType: "image/png", data: "ZmFpbGVk" };
	const recoveredImage = { type: "image" as const, mimeType: "image/png", data: "cmVjb3ZlcmVk" };

	const manager = SessionManager.create(dir, dir);
	const firstId = manager.appendMessage({ role: "user", timestamp: 1, content: [firstImage, largeImage] });
	const path = requireSessionFile(manager);
	rmSync(join(dir, "blobs", blobRef));
	const missing = { type: "text", text: `[Image unavailable: missing blob ${blobRef}]` };

	chmodSync(path, 0o400);
	expect(() => manager.appendMessage({ role: "user", timestamp: 2, content: [failedImage] })).toThrow(
		/EACCES|EPERM|permission/i,
	);
	const failedId = requireString(manager.getLeafId(), "failed leaf id");

	chmodSync(path, 0o600);
	const recoveredId = manager.appendMessage({ role: "user", timestamp: 3, content: [recoveredImage] });

	expect(manager.getEntries({ images: "defer" })).toMatchObject([
		{ id: firstId, message: { content: [{ data: "" }, { data: "" }] } },
		{ id: failedId, message: { content: [{ data: "" }] } },
		{ id: recoveredId, message: { content: [{ data: "" }] } },
	]);
	expect(SessionManager.open(path).buildSessionContext().messages).toMatchObject([
		{ content: [firstImage, missing] },
		{ content: [failedImage] },
		{ content: [recoveredImage] },
	]);
	expect(manager.getEntry(firstId)).toMatchObject({ message: { content: [firstImage, missing] } });
	expect(readFileSync(path, "utf8")).toContain(`"blobRef":"${blobRef}"`);
	expect(manager.getEntry(failedId)).toMatchObject({ message: { content: [failedImage] } });

	writeFileSync(path, readFileSync(path, "utf8").replace(recoveredImage.data, "QUJDREVGR0hJ"));
	expect(() => manager.getEntry(recoveredId)).toThrow("Session journal changed");
});

it("supports Official-Pi-safe getBranch(fromId, { images: 'defer' }) for active leaf and non-leaf branches", () => {
	const rootImg = { type: "image" as const, mimeType: "image/png", data: "cm9vdA==" };
	const sideImg = { type: "image" as const, mimeType: "image/png", data: "c2lkZQ==" };
	const mainImg = { type: "image" as const, mimeType: "image/png", data: "bWFpbg==" };

	const manager = SessionManager.create(dir, dir);
	const rootId = manager.appendMessage({ role: "user", timestamp: 1, content: [rootImg] });
	const sideId = manager.appendMessage({ role: "user", timestamp: 2, content: [sideImg] });
	manager.branch(rootId);
	const mainId = manager.appendMessage({ role: "user", timestamp: 3, content: [mainImg] });

	const readonly: ReadonlySessionManager = manager;

	// Active leaf via undefined + options, explicit leafId + options, and legacy 1-arg options.
	expect(readonly.getBranch(undefined, { images: "defer" })).toMatchObject([
		{ id: rootId, message: { content: [{ data: "" }] } },
		{ id: mainId, message: { content: [{ data: "" }] } },
	]);
	expect(readonly.getBranch(mainId, { images: "defer" })).toMatchObject([
		{ id: rootId, message: { content: [{ data: "" }] } },
		{ id: mainId, message: { content: [{ data: "" }] } },
	]);
	expect(readonly.getBranch({ images: "defer" })).toMatchObject([
		{ id: rootId, message: { content: [{ data: "" }] } },
		{ id: mainId, message: { content: [{ data: "" }] } },
	]);

	// Non-leaf branch path with deferred images.
	expect(readonly.getBranch(sideId, { images: "defer" })).toMatchObject([
		{ id: rootId, message: { content: [{ data: "" }] } },
		{ id: sideId, message: { content: [{ data: "" }] } },
	]);

	// Unknown fromId with defer options returns empty.
	expect(readonly.getBranch("missing-id", { images: "defer" })).toEqual([]);

	// Default calls without defer still return complete payloads.
	expect(readonly.getBranch()).toMatchObject([
		{ id: rootId, message: { content: [rootImg] } },
		{ id: mainId, message: { content: [mainImg] } },
	]);
	expect(readonly.getBranch(sideId)).toMatchObject([
		{ id: rootId, message: { content: [rootImg] } },
		{ id: sideId, message: { content: [sideImg] } },
	]);
});

it("splices only unescaped JSON ASCII across unaligned byte groups and their tails", () => {
	const testJournal: Journal = { path: join(dir, "test.jsonl"), dev: 0n, ino: 0n, blobStore: { kind: "agent", dir } };
	const prefix = '{"type":"message","message":{"role":"user","content":[{"type":"image","data":"';
	const source = Buffer.from(`${prefix}${"A".repeat(293)}"}]}}`);
	const start = prefix.length;
	const positions = [0, 1, ...Array.from({ length: 16 }, (_, i) => 18 + i), 289, 290, 291, 292];
	const mismatches: number[][] = [];
	for (const position of positions) {
		for (let byte = 0; byte <= 255; byte++) {
			if (byte === 0x22) {
				continue;
			} // Raw quotes terminate the field before validation.
			source[start + position] = byte;
			let spliced = false;
			try {
				parseDeferredJournalLine(source, 0, testJournal, (slice) => {
					spliced = slice.length < source.length;
					return slice.toString("utf8");
				});
			} catch (error) {
				// Unescaped controls and invalid escapes must reach the ordinary JSON parser.
				if (!(error instanceof SyntaxError)) {
					throw error;
				}
			}
			if (spliced !== (byte >= 0x20 && byte <= 0x7f && byte !== 0x5c)) {
				mismatches.push([position, byte]);
			}
		}
		source[start + position] = 0x41;
	}
	expect(mismatches).toEqual([]);
});

it("splices unescaped base64 image spans before JSON.parse while leaving non-image data fields intact", () => {
	const largeImageA = { type: "image" as const, mimeType: "image/png", data: "QUJD".repeat(120) };
	const largeImageB = { type: "image" as const, mimeType: "image/jpeg", data: "/9j/".repeat(140) };
	const customPayload = "X".repeat(512);
	const argPayload = "Y".repeat(512);
	const detailPayload = "Z".repeat(512);

	const writer = SessionManager.create(dir, dir);
	const customId = writer.appendCustomEntry("opaque", { data: customPayload });
	const imgOnlyId = writer.appendMessage({
		role: "user",
		timestamp: 1,
		content: [
			{ type: "text", text: `literal {"type":"image","data":"${"Q".repeat(400)}"}` },
			largeImageA,
			largeImageB,
		],
	});
	const mixedToolId = writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-mixed",
		toolName: "read",
		isError: false,
		timestamp: 2,
		details: { data: detailPayload },
		content: [{ type: "text", text: "ok" }, largeImageA],
	});
	const assistantId = writer.appendMessage({
		role: "assistant",
		timestamp: 3,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-6",
		stopReason: "toolUse",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [{ type: "toolCall", id: "tc-1", name: "write", arguments: { data: argPayload } }],
	});
	const path = requireSessionFile(writer);

	const reopened = SessionManager.open(path);
	const deferred = reopened.getEntries({ images: "defer" });
	expect(deferred.find((e) => e.id === customId)).toMatchObject({ data: { data: customPayload } });
	expect(deferred.find((e) => e.id === assistantId)).toMatchObject({
		message: { content: [{ type: "toolCall", arguments: { data: argPayload } }] },
	});
	expect(deferred.find((e) => e.id === mixedToolId)).toMatchObject({
		message: { details: { data: detailPayload }, content: [{ type: "text", text: "ok" }, { data: "" }] },
	});
	expect(deferred.find((e) => e.id === imgOnlyId)).toMatchObject({
		message: {
			content: [
				{ type: "text", text: `literal {"type":"image","data":"${"Q".repeat(400)}"}` },
				{ data: "" },
				{ data: "" },
			],
		},
	});

	expect(reopened.getEntries()).toEqual(writer.getEntries());
	expect(reopened.getBranch()).toEqual(writer.getBranch());

	const raw = readFileSync(path, "utf8");
	writeFileSync(path, raw.replace(largeImageB.data, "WFlab".padEnd(largeImageB.data.length, "A")));
	const tampered = SessionManager.open(path);
	tampered.getEntries({ images: "defer" });
	writeFileSync(path, raw);
	expect(() => tampered.getEntry(imgOnlyId)).toThrow("Session journal changed");
});
