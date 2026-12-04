import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJsonValue } from "@earendil-works/chord/json";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it } from "vitest";
import { exportSessionToHtml } from "../../src/core/export-html/index.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { exportSessionToJsonl } from "../../src/core/session-export.ts";
import { loadEntriesFromFile, type ReadonlySessionManager, SessionManager } from "../../src/core/session-manager.ts";
import {
	openWorkingSession,
	readWorkingSession,
	resolveWorkingSession,
	writeWorkingSession,
} from "../../src/core/working-session.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./harness.ts";

let dir: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-journal-images-")));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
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
	const path = writer.getSessionFile()!;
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
		expect(Object.values(JSON.parse(images![1]))).toEqual(
			expect.arrayContaining([
				{ mimeType: first.mimeType, data: first.data },
				{ mimeType: second.mimeType, data: second.data },
			]),
		);

		const hold = await h.session.acquireWorkingSession();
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
		const fork = manager.createBranchedSession(anchor)!;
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
	writer.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 } as never);
	writer.appendCompaction("summary", id, 1);
	const path = writer.getSessionFile()!;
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
	writer.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 } as never);
	writer.appendCompaction("summary", id, 1);
	const path = writer.getSessionFile()!;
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
	const keptId = writer.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "kept" }],
		timestamp: 2,
	} as never);
	writer.appendCompaction("summary", keptId, 1);
	writer.appendMessage({ role: "user", content: [activeImage], timestamp: 3 });
	const path = writer.getSessionFile()!;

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
	const path = seed.getSessionFile()!;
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
	const branchedPath = reopened.createBranchedSession(leafId)!;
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
	const firstId = manager.appendMessage({ role: "user", timestamp: 1, content: [firstImage] });
	const path = manager.getSessionFile()!;

	chmodSync(path, 0o400);
	expect(() => manager.appendMessage({ role: "user", timestamp: 2, content: [failedImage] })).toThrow();
	const failedId = manager.getLeafId()!;

	chmodSync(path, 0o600);
	const recoveredId = manager.appendMessage({ role: "user", timestamp: 3, content: [recoveredImage] });

	expect(manager.getEntries({ images: "defer" })).toMatchObject([
		{ id: firstId, message: { content: [{ data: "" }] } },
		{ id: failedId, message: { content: [{ data: "" }] } },
		{ id: recoveredId, message: { content: [{ data: "" }] } },
	]);
	expect(SessionManager.open(path).buildSessionContext().messages).toMatchObject([
		{ content: [firstImage] },
		{ content: [failedImage] },
		{ content: [recoveredImage] },
	]);
	expect(manager.getEntry(firstId)).toMatchObject({ message: { content: [firstImage] } });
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
	const path = writer.getSessionFile()!;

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

it("preserves deeply nested valid records across deferred read, entry materialization, and journal-backed working sessions", async () => {
	const writer = SessionManager.create(dir, dir);
	writer.flushWorkingSession();
	const path = writer.getSessionFile()!;
	const nestedJson = `${"[".repeat(5000)}"leaf"${"]".repeat(5000)}`;
	const imageData = "QUJD".repeat(100);
	const deepWithImage = `{"type":"message","id":"row","parentId":null,"timestamp":"2026-01-01T00:00:00.000Z","message":{"role":"toolResult","toolCallId":"call-deep","toolName":"read","isError":false,"timestamp":1,"details":${nestedJson},"content":[{"type":"image","mimeType":"image/png","data":"${imageData}"}]}}\n`;
	const deepPlain = `{"type":"custom","id":"plain","parentId":"row","timestamp":"2026-01-01T00:00:01.000Z","customType":"deep","data":${nestedJson}}\n`;
	writeFileSync(path, `${readFileSync(path, "utf8")}${deepWithImage}${deepPlain}`);

	const reopened = SessionManager.open(path);
	expect(reopened.getEntries({ images: "defer" }).map((e) => e.id)).toEqual(["row", "plain"]);
	const materialized = reopened.getEntry("row");
	expect(
		materialized?.type === "message" && materialized.message.role === "toolResult" && materialized.message.content[0],
	).toEqual({
		type: "image",
		mimeType: "image/png",
		data: imageData,
	});

	const h = await createHarness({ sessionManager: reopened });
	try {
		const hold = await h.session.acquireWorkingSession({ entries: "journal" });
		const artifact = join(dir, "deep-working-session.json");
		try {
			writeWorkingSession(artifact, hold.state);
		} finally {
			await hold.release();
		}
		const verified = resolveWorkingSession(artifact)!;
		expect(verified.entries.map((e) => e.id)).toEqual(["row", "plain"]);
		const { session: restored } = await createAgentSession({
			workingSession: artifact,
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			const restoredRow = restored.sessionManager.getEntry("row");
			expect(
				restoredRow?.type === "message" &&
					restoredRow.message.role === "toolResult" &&
					restoredRow.message.content[0],
			).toEqual({
				type: "image",
				mimeType: "image/png",
				data: imageData,
			});
			expect(restored.sessionManager.getEntry("plain")?.id).toBe("plain");
		} finally {
			restored.dispose();
		}
	} finally {
		h.cleanup();
	}
});
