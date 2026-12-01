import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJsonValue } from "@earendil-works/chord/json";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it } from "vitest";
import { exportSessionToHtml } from "../../src/core/export-html/index.ts";
import { exportSessionToJsonl } from "../../src/core/session-export.ts";
import { loadEntriesFromFile, SessionManager } from "../../src/core/session-manager.ts";
import { openWorkingSession, readWorkingSession, writeWorkingSession } from "../../src/core/working-session.ts";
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
	// The first data string uses an escaped slash; the second follows multi-byte text.
	const original = readFileSync(path, "utf8").replaceAll("/9j/QUJD", "\\/9j\\/QUJD");
	writeFileSync(path, original);
	return { path, original, old, anchor, writer, first, second };
}

it("keeps inactive image bytes on disk and restores plain JSON for context, tree, exports, working-session save and fork", async () => {
	const { path, original, old, anchor, writer, first, second } = journal();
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
		expect(manager.getEntry(old)).toEqual(writer.getEntry(old));
		expect(manager.getBranch()).toEqual(writer.getBranch());
		expect(manager.getEntries()).toEqual(writer.getEntries());
		expect(manager.getTree()).toEqual(writer.getTree());
		expect(isJsonValue(manager.getEntries())).toBe(true);
		expect(isJsonValue(manager.getTree(), { omitUndefinedProperties: true })).toBe(true);
		const exported = exportSessionToJsonl(manager, join(dir, "export.jsonl"));
		expect(loadEntriesFromFile(exported).slice(1)).toEqual(writer.getBranch());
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
			expect(saved.entries).toEqual(writer.getEntries());
			const restored = openWorkingSession(saved);
			expect(restored.getEntries()).toEqual(writer.getEntries());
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
		expect(SessionManager.open(fork).getEntry(old)).toEqual(writer.getEntry(old));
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
	const original = readFileSync(path, "utf8");

	// Escape only the first occurrence's slashes (`\/`), leaving the second plain.
	const escapedFirst = original.replace(`"data":"${payload}"`, `"data":"\\/9j\\/QUJD"`);
	expect(escapedFirst).not.toBe(original);
	writeFileSync(path, escapedFirst);

	const manager = SessionManager.open(path);
	const entry = manager.getEntry(id);
	expect(entry).toEqual(writer.getEntry(id));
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
