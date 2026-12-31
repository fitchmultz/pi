import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, formatTruncatedResponseNotice } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { exportFromFile, exportSessionToHtml } from "../src/core/export-html/index.ts";
import { CURRENT_SESSION_VERSION, SessionManager } from "../src/core/session-manager.ts";
import { loadExportTemplateFromHtml } from "./export-html-test-utils.ts";

function makeAssistantMessage(
	overrides: Partial<Pick<AssistantMessage, "rawStopReason" | "errorMessage" | "content">> & {
		outputTokens?: number;
		timestamp?: number;
	} = {},
): AssistantMessage {
	const output = overrides.outputTokens ?? 0;
	return {
		role: "assistant",
		content: overrides.content ?? [],
		api: "google-generative-ai",
		provider: "google",
		model: "gemini-4-neon",
		usage: {
			input: 0,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "length",
		...(overrides.rawStopReason !== undefined ? { rawStopReason: overrides.rawStopReason } : {}),
		...(overrides.errorMessage !== undefined ? { errorMessage: overrides.errorMessage } : {}),
		timestamp: overrides.timestamp ?? 1,
	};
}

describe("export HTML truncation notices", () => {
	it("computes truncatedNotice via pi-ai during HTML export and renders all variants end-to-end", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-export-html-truncation-"));
		try {
			const sm = SessionManager.create(dir, dir);
			const variants: Array<{ label: string; message: AssistantMessage; hasPartialText: boolean }> = [
				{
					label: "empty MAX_TOKENS",
					message: makeAssistantMessage({ rawStopReason: "MAX_TOKENS", outputTokens: 1234, timestamp: 100 }),
					hasPartialText: false,
				},
				{
					label: "incomplete status with usage",
					message: makeAssistantMessage({ rawStopReason: "incomplete", outputTokens: 1234, timestamp: 200 }),
					hasPartialText: false,
				},
				{
					label: "CONTINUATION",
					message: makeAssistantMessage({ rawStopReason: "CONTINUATION", outputTokens: 42, timestamp: 300 }),
					hasPartialText: false,
				},
				{
					label: "partial text with model_context_window_exceeded",
					message: makeAssistantMessage({
						content: [{ type: "text", text: "Partial answer before context limit" }],
						rawStopReason: "model_context_window_exceeded",
						outputTokens: 500,
						timestamp: 400,
					}),
					hasPartialText: true,
				},
				{
					label: "persistent deadline",
					message: makeAssistantMessage({
						rawStopReason: "incomplete.reasoning_deadline_exceeded",
						outputTokens: 900,
						timestamp: 500,
					}),
					hasPartialText: false,
				},
				{
					label: "explicit errorMessage",
					message: makeAssistantMessage({
						errorMessage: "  Custom provider truncation message  ",
						rawStopReason: "MAX_TOKENS",
						timestamp: 600,
					}),
					hasPartialText: false,
				},
				{
					label: "generic fallback",
					message: makeAssistantMessage({ timestamp: 700 }),
					hasPartialText: false,
				},
			];

			const recorded: Array<{
				userId: string;
				assistantId: string;
				expectedTreeHtml: string;
				expectedSearchTerms: string[];
				expectedRenderTerms: string[];
			}> = [];
			for (const variant of variants) {
				const userId = sm.appendMessage({
					role: "user",
					content: `prompt for ${variant.label}`,
					timestamp: variant.message.timestamp - 1,
				});
				const assistantId = sm.appendMessage(variant.message);
				const expectedNotice = formatTruncatedResponseNotice(variant.message);
				const partialText = "Partial answer before context limit";
				recorded.push({
					userId,
					assistantId,
					expectedTreeHtml: variant.hasPartialText
						? partialText
						: `<span class="tree-error">${expectedNotice}</span>`,
					expectedSearchTerms: variant.hasPartialText
						? [expectedNotice.toLowerCase(), partialText.toLowerCase()]
						: [expectedNotice.toLowerCase()],
					expectedRenderTerms: variant.hasPartialText
						? [`<div class="error-text">${expectedNotice}</div>`, partialText]
						: [`<div class="error-text">${expectedNotice}</div>`],
				});
			}

			const lastRecorded = recorded.at(-1);
			if (lastRecorded === undefined) {
				throw new Error("Expected at least one recorded entry");
			}
			const leafId = lastRecorded.assistantId;
			const sessionFile = sm.getSessionFile();
			if (sessionFile === undefined || sessionFile === "") {
				throw new Error("Expected session file");
			}

			const fromSessionPath = join(dir, "from-session.html");
			const fromFilePath = join(dir, "from-file.html");
			await exportSessionToHtml(sm, undefined, { outputPath: fromSessionPath });
			await exportFromFile(sessionFile, { outputPath: fromFilePath });

			for (const htmlPath of [fromSessionPath, fromFilePath]) {
				const helpers = loadExportTemplateFromHtml(readFileSync(htmlPath, "utf-8"), false);
				const expectedIds = recorded.flatMap(({ userId, assistantId }) => [userId, assistantId]);
				expect(helpers.filterEntryIds(leafId)).toEqual(expectedIds);

				for (const item of recorded) {
					expect(helpers.getTreeNodeDisplayHtmlById(item.assistantId)).toContain(item.expectedTreeHtml);
					const searchable = helpers.getSearchableTextById(item.assistantId);
					for (const term of item.expectedSearchTerms) {
						expect(searchable).toContain(term);
					}
					const rendered = helpers.renderEntryById(item.assistantId);
					expect(rendered).not.toBe("");
					for (const term of item.expectedRenderTerms) {
						expect(rendered).toContain(term);
					}
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("exports legacy JSONL length entries without a usage field without throwing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-export-html-legacy-truncation-"));
		try {
			const sessionPath = join(dir, "legacy.jsonl");
			const outputPath = join(dir, "legacy.html");
			const lines = [
				JSON.stringify({
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: "legacy-truncation-test",
					timestamp: new Date(0).toISOString(),
					cwd: dir,
				}),
				JSON.stringify({
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: new Date(1000).toISOString(),
					message: { role: "user", content: "legacy prompt", timestamp: 1000 },
				}),
				JSON.stringify({
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: new Date(2000).toISOString(),
					message: {
						role: "assistant",
						content: [],
						api: "google-generative-ai",
						provider: "google",
						model: "gemini-4-neon",
						stopReason: "length",
						rawStopReason: "MAX_TOKENS",
						timestamp: 2000,
					},
				}),
			];
			writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf-8");

			await exportFromFile(sessionPath, { outputPath });
			const helpers = loadExportTemplateFromHtml(readFileSync(outputPath, "utf-8"), false);
			const expectedNotice = "Response reached the output token limit.";

			expect(helpers.filterEntryIds("a1")).toEqual(["u1", "a1"]);
			expect(helpers.getTreeNodeDisplayHtmlById("a1")).toContain(
				`<span class="tree-error">${expectedNotice}</span>`,
			);
			expect(helpers.getSearchableTextById("a1")).toContain(expectedNotice.toLowerCase());
			expect(helpers.renderEntryById("a1")).toContain(`<div class="error-text">${expectedNotice}</div>`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
