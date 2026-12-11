import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { defineTool } from "../src/core/extensions/types.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import {
	exportSessionToDataFile,
	parseExportedSessionFile,
	serializeSessionBranch,
	writeExportStream,
} from "../src/core/session-export.ts";
import { type CompactionEntry, type LabelEntry, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { exportSessionForShare } from "../src/modes/interactive/session-share.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

describe("JSONL share export", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const tempDir of tempDirs.splice(0)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("adds presentation data without changing conversation IDs or links", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-jsonl-share-"));
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.inMemory(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			model: claudeSonnet45,
			settingsManager: SettingsManager.inMemory(),
			sessionManager,
			tools: ["share_tool"],
			customTools: [
				defineTool({
					name: "share_tool",
					label: "Share Tool",
					description: "Render a value for sharing",
					parameters: Type.Object({ value: Type.String({ description: "Value to render" }) }),
					execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
				}),
			],
		});

		try {
			const userId = sessionManager.appendMessage(userMsg("hello"));
			const assistant: AssistantMessage = {
				...assistantMsg(""),
				content: [{ type: "toolCall", id: "call-1", name: "share_tool", arguments: { value: "example" } }],
				stopReason: "toolUse",
			};
			const assistantId = sessionManager.appendMessage(assistant);
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "share_tool",
				content: [{ type: "text", text: "done" }],
				details: {},
				isError: false,
				timestamp: Date.now(),
			};
			const resultId = sessionManager.appendMessage(result);
			const originalEntryIds = sessionManager.getBranch().map((entry) => entry.id);

			const normalPath = join(tempDir, "normal.jsonl");
			session.exportToJsonl(normalPath);
			if (process.platform !== "win32") {
				const alias = join(tempDir, "alias.jsonl");
				symlinkSync("normal.jsonl", alias);
				await expect(session.exportToFile(alias)).rejects.toThrow("name the intended file explicitly");
				expect(() => session.exportToJsonl(alias)).toThrow("name the intended file explicitly");
				expect(lstatSync(alias).isSymbolicLink()).toBe(true);
				expect(SessionManager.open(normalPath).getSessionId()).toBe(sessionManager.getSessionId());
			}
			const normalRecords = readFileSync(normalPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(normalRecords.some((record) => record.type === "custom" && record.customType === "pi.share")).toBe(
				false,
			);

			const sharePath = join(tempDir, "share.jsonl");
			exportSessionForShare(sharePath, session);
			const records = readFileSync(sharePath, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const conversationRecords = records.slice(1, -1);
			expect(conversationRecords.map((record) => record.id)).toEqual(originalEntryIds);
			expect(conversationRecords.map((record) => record.parentId)).toEqual([null, ...originalEntryIds.slice(0, -1)]);
			expect(conversationRecords.slice(-3).map((record) => record.id)).toEqual([userId, assistantId, resultId]);

			const shareEntry = records.at(-1) as {
				id: string;
				data?: {
					systemPrompt?: string;
					tools?: Array<Record<string, unknown>>;
				};
			};
			expect(shareEntry).toMatchObject({
				type: "custom",
				customType: "pi.share",
				parentId: resultId,
				timestamp: expect.any(String),
			});
			expect(shareEntry.data?.systemPrompt).toBe(session.state.systemPrompt);
			expect(shareEntry.data?.tools).toEqual([
				expect.objectContaining({
					name: "share_tool",
					description: "Render a value for sharing",
				}),
			]);
			expect(shareEntry.data).not.toHaveProperty("renderedTools");
			expect(shareEntry.data).not.toHaveProperty("theme");
			expect(shareEntry.data).not.toHaveProperty("version");

			const imported = SessionManager.open(sharePath);
			expect(imported.getLeafId()).toBe(shareEntry.id);
			expect(imported.buildSessionContext().messages.map((message) => message.role)).toEqual([
				"user",
				"assistant",
				"toolResult",
			]);
		} finally {
			session.dispose();
		}
	});

	it("normalizes cross-branch labels and compaction label boundaries across /export, /share, and /bug serialization", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-export-labels-"));
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.inMemory(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			model: claudeSonnet45,
			settingsManager: SettingsManager.inMemory(),
			sessionManager,
		});

		try {
			// Branch 1: rootMsg -> staleLabel(rootMsg) -> boundaryLabel(rootMsg) -> keptMsg -> compaction(firstKeptEntryId: boundaryLabel) -> branch1Leaf
			const rootId = sessionManager.appendMessage(userMsg("root"));
			sessionManager.appendLabelChange(rootId, "stale-label");
			const boundaryLabelId = sessionManager.appendLabelChange(rootId, "boundary-checkpoint");
			const keptId = sessionManager.appendMessage(userMsg("kept-message"));
			const compactionId = sessionManager.appendCompaction("summary", boundaryLabelId, 100);
			const branch1LeafId = sessionManager.appendMessage(userMsg("branch-1-tail"));

			// Branch 2 from rootId: clear rootId's label, label keptId from this other branch, and label an off-branch message
			sessionManager.branch(rootId);
			const branch2MsgId = sessionManager.appendMessage(userMsg("branch-2-only"));
			sessionManager.appendLabelChange(rootId, undefined);
			const crossBranchLabelId = sessionManager.appendLabelChange(keptId, "cross-branch-tag");
			const crossBranchLabelEntry = sessionManager.getEntry(crossBranchLabelId) as LabelEntry;
			sessionManager.appendLabelChange(branch2MsgId, "off-branch-tag");

			// Switch back to Branch 1 and verify live state before exporting
			sessionManager.branch(branch1LeafId);
			expect(sessionManager.getLabel(rootId)).toBeUndefined();
			expect(sessionManager.getLabel(keptId)).toBe("cross-branch-tag");

			const verifyImported = (imported: SessionManager) => {
				expect(imported.getLabel(rootId)).toBeUndefined();
				expect(imported.getLabel(keptId)).toBe("cross-branch-tag");
				expect(imported.getLabel(branch2MsgId)).toBeUndefined();
				const labelEntries = imported.getEntries().filter((e): e is LabelEntry => e.type === "label");
				expect(labelEntries).toHaveLength(1);
				expect(labelEntries[0]).toMatchObject({
					targetId: keptId,
					label: "cross-branch-tag",
					timestamp: crossBranchLabelEntry.timestamp,
					parentId: branch1LeafId,
				});
				const importedCompaction = imported.getEntry(compactionId) as CompactionEntry;
				expect(importedCompaction.firstKeptEntryId).toBe(keptId);
				expect(imported.buildSessionContext().messages).toMatchObject([
					{ role: "compactionSummary", summary: "summary" },
					{ role: "user", content: "kept-message" },
					{ role: "user", content: "branch-1-tail" },
				]);
			};

			// 1. JSONL export (/export file.jsonl / exportToJsonl)
			const jsonlPath = join(tempDir, "branch.jsonl");
			await session.exportToFile(jsonlPath);
			verifyImported(SessionManager.open(jsonlPath));

			// 2. JSON export (/export file.json)
			const jsonPath = join(tempDir, "branch.json");
			await session.exportToFile(jsonPath);
			const parsedJson = parseExportedSessionFile(jsonPath);
			verifyImported(SessionManager.inMemory(tempDir, undefined, parsedJson));

			// 3. Share export (/share -> exportSessionForShare)
			const sharePath = join(tempDir, "share.jsonl");
			exportSessionForShare(sharePath, session);
			const shareImported = SessionManager.open(sharePath);
			verifyImported(shareImported);
			const shareEntries = shareImported.getEntries();
			const shareLabel = shareEntries.find((e): e is LabelEntry => e.type === "label")!;
			const shareCustom = shareEntries.at(-1)!;
			expect(shareCustom).toMatchObject({
				type: "custom",
				customType: "pi.share",
				parentId: shareLabel.id,
			});

			// 4. Bug-report transcript serialization (serializeSessionBranch)
			const bugSerialized = serializeSessionBranch(sessionManager);
			const bugEntries = bugSerialized
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			verifyImported(SessionManager.inMemory(tempDir, undefined, bugEntries));
		} finally {
			session.dispose();
		}
	});

	it("preserves restrictive destination permissions and existing bytes when streamed overwrite fails", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-export-perm-"));
		tempDirs.push(tempDir);
		const target = join(tempDir, "private-export.jsonl");
		writeFileSync(target, "original-content\n", { mode: 0o600 });
		if (process.platform !== "win32") {
			chmodSync(target, 0o600);
		}

		// A failing chunk generator must leave the destination untouched.
		async function* failingChunks() {
			yield "partial";
			throw new Error("boom");
		}
		await expect(writeExportStream(target, failingChunks())).rejects.toThrow("boom");
		expect(readFileSync(target, "utf8")).toBe("original-content\n");

		// A successful overwrite must preserve the destination's 0600 mode on POSIX.
		await writeExportStream(target, ["updated-content\n"]);
		expect(readFileSync(target, "utf8")).toBe("updated-content\n");
		if (process.platform !== "win32") {
			expect(statSync(target).mode & 0o777).toBe(0o600);
		}
	});

	it("PEA-245 publishes exclusive imports only after completion without overwriting a concurrent file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-export-exclusive-"));
		tempDirs.push(dir);
		const target = join(dir, "session.jsonl");
		async function* fail() {
			yield "partial";
			throw new Error("stream failed");
		}
		await expect(writeExportStream(target, fail(), "none", { flags: "wx", mode: 0o600 })).rejects.toThrow(
			"stream failed",
		);
		expect(existsSync(target)).toBe(false);
		expect(readdirSync(dir)).toEqual([]);

		async function* race() {
			yield "new session";
			writeFileSync(target, "concurrent session");
		}
		await expect(writeExportStream(target, race(), "none", { flags: "wx", mode: 0o600 })).rejects.toMatchObject({
			code: "EEXIST",
		});
		expect(readFileSync(target, "utf8")).toBe("concurrent session");
		expect(readdirSync(dir)).toEqual(["session.jsonl"]);

		rmSync(target);
		await writeExportStream(target, ["complete session"], "none", { flags: "wx", mode: 0o600 });
		expect(readFileSync(target, "utf8")).toBe("complete session");
		expect(readdirSync(dir)).toEqual(["session.jsonl"]);
		if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);
	});

	it.skipIf(process.platform === "win32")("PEA-245 rejects symlinks, dangling links and special targets", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-export-link-"));
		tempDirs.push(dir);
		const target = join(dir, "target.jsonl");
		const alias = join(dir, "alias.jsonl");
		writeFileSync(target, "original", { mode: 0o400 });
		chmodSync(target, 0o400);
		symlinkSync("target.jsonl", alias);
		await expect(writeExportStream(alias, ["updated"])).rejects.toThrow("name the intended file explicitly");
		expect(readFileSync(target, "utf8")).toBe("original");
		expect(lstatSync(alias).isSymbolicLink()).toBe(true);
		expect(statSync(target).mode & 0o777).toBe(0o400);

		const dangling = join(dir, "dangling.jsonl");
		symlinkSync("missing.jsonl", dangling);
		await expect(writeExportStream(dangling, ["data"])).rejects.toThrow("name the intended file explicitly");
		expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
		expect(existsSync(join(dir, "missing.jsonl"))).toBe(false);
		await expect(writeExportStream(dir, ["data"])).rejects.toThrow("not a regular file");
		await expect(writeExportStream("/dev/null", ["data"])).rejects.toThrow("not a regular file");
	});

	it.skipIf(process.platform === "win32")(
		"PEA-245 guards a symlink retargeted during export preparation",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "pi-export-retarget-"));
			tempDirs.push(dir);
			const session = SessionManager.create(dir, join(dir, "sessions"));
			session.appendMessage(userMsg("do not overwrite this journal"));
			const journal = session.getSessionFile()!;
			const before = readFileSync(journal);
			const safe = join(dir, "safe.json");
			const alias = join(dir, "alias.json");
			writeFileSync(safe, "safe");
			await expect(
				exportSessionToDataFile(session, journal, { sourcePath: join(dir, "old-import.json") }),
			).rejects.toThrow("Cannot export JSONL over the session journal");
			writeFileSync(alias, "previous export");
			await expect(
				exportSessionToDataFile(session, alias, {
					sourcePath: join(dir, "old-import.json"),
					createTrailingEntries: () => {
						rmSync(alias);
						symlinkSync(journal, alias);
						return [];
					},
				}),
			).rejects.toThrow("name the intended file explicitly");
			expect(readFileSync(journal)).toEqual(before);
			expect(readFileSync(safe, "utf8")).toBe("safe");
			expect(lstatSync(alias).isSymbolicLink()).toBe(true);

			rmSync(alias);
			writeFileSync(alias, "previous export");
			async function* retargetWhileWriting() {
				rmSync(alias);
				symlinkSync(journal, alias);
				yield "complete export";
			}
			await expect(
				writeExportStream(alias, retargetWhileWriting(), "none", { sourcePath: journal, label: "JSON" }),
			).rejects.toThrow("name the intended file explicitly");
			expect(readFileSync(journal)).toEqual(before);
			expect(readFileSync(safe, "utf8")).toBe("safe");
			expect(lstatSync(alias).isSymbolicLink()).toBe(true);
		},
	);

	it("publishes through a differently cased spelling of the same directory", async ({ skip }) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-export-case-"));
		tempDirs.push(dir);
		const parent = join(dir, "Exports");
		const alias = join(dir, "exports");
		mkdirSync(parent);
		if (!existsSync(alias)) skip("Case-sensitive filesystem");
		await writeExportStream(join(alias, "session.html"), ["export"]);
		expect(readFileSync(join(parent, "session.html"), "utf8")).toBe("export");
	});

	it.skipIf(process.platform === "win32").each(["export", "import"] as const)(
		"PEA-245 refuses %s when a parent symlink changes during streaming",
		async (operation) => {
			const dir = mkdtempSync(join(tmpdir(), "pi-export-parent-"));
			tempDirs.push(dir);
			const first = join(dir, "first");
			const second = join(dir, "second");
			const alias = join(dir, "folder");
			mkdirSync(first);
			mkdirSync(second);
			symlinkSync(first, alias);
			if (operation === "export") writeFileSync(join(first, "output.json"), "original");
			writeFileSync(join(second, "output.json"), "untouched");
			async function* retarget() {
				rmSync(alias);
				symlinkSync(second, alias);
				yield "export";
			}
			const options = operation === "import" ? { flags: "wx", mode: 0o600 } : undefined;
			await expect(writeExportStream(join(alias, "output.json"), retarget(), "none", options)).rejects.toThrow(
				"Output directory changed or is unavailable; retry",
			);
			if (operation === "export") expect(readFileSync(join(first, "output.json"), "utf8")).toBe("original");
			else expect(existsSync(join(first, "output.json"))).toBe(false);
			expect(readFileSync(join(second, "output.json"), "utf8")).toBe("untouched");
			expect(readdirSync(first)).toEqual(operation === "export" ? ["output.json"] : []);
		},
	);

	it.skipIf(process.platform === "win32")(
		"PEA-245 refuses publication when the output parent disappears",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "pi-export-parent-missing-"));
			tempDirs.push(dir);
			const parent = join(dir, "parent");
			const alias = join(dir, "folder");
			mkdirSync(parent);
			symlinkSync(parent, alias);
			async function* removeAlias() {
				rmSync(alias);
				yield "export";
			}
			await expect(writeExportStream(join(alias, "output.json"), removeAlias())).rejects.toThrow(
				"Output directory changed or is unavailable; retry",
			);
			expect(readdirSync(parent)).toEqual([]);
		},
	);
});
