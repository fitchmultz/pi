import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMap } from "node:util/types";
import { createContext, runInContext } from "node:vm";
import { gunzipSync } from "node:zlib";
import { type AssistantMessage, formatTruncatedResponseNotice } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { exportFromFile, exportSessionToHtml } from "../src/core/export-html/index.ts";
import { CURRENT_SESSION_VERSION, SessionManager } from "../src/core/session-manager.ts";

interface TemplateHelpers {
	filterEntryIds: (leafId: string) => string[];
	getSearchableText: (entryId: string) => string;
	getTreeNodeDisplayHtml: (entryId: string) => string;
	renderEntry: (entryId: string) => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function expectFn(record: Record<string, unknown>, name: string): (...args: unknown[]) => unknown {
	const value = record[name];
	if (typeof value !== "function") {
		throw new Error(`Expected template.js to expose ${name}`);
	}
	return (...args: unknown[]): unknown => Reflect.apply(value, undefined, args);
}

function decodeEmbeddedSessionPayload(html: string): string {
	const match = html.match(/<script id="session-data" type="application\/json"([^>]*)>([\s\S]*?)<\/script>/);
	if (match === null) {
		throw new Error("Expected exported HTML to contain #session-data script");
	}
	const [, attrs = "", rawBase64Raw = ""] = match;
	const rawBase64 = rawBase64Raw.trim();
	if (!attrs.includes('data-encoding="gzip"')) {
		return rawBase64;
	}
	return gunzipSync(Buffer.from(rawBase64, "base64")).toString("base64");
}

function loadTemplateFromExportedHtml(html: string): TemplateHelpers {
	const payload = decodeEmbeddedSessionPayload(html);
	const context = createContext({
		atob,
		TextDecoder,
		URLSearchParams,
		marked: {
			parse: (text: string) => `<p>${text}</p>`,
		},
		document: { getElementById: () => ({ textContent: payload }), querySelector: () => null },
		window: { location: { search: "" } },
	});
	const template = readFileSync(new URL("../src/core/export-html/template.js", import.meta.url), "utf8");
	const exported: unknown = runInContext(
		template.replace(
			"function renderEntryToNode(entry)",
			"return { buildTree, flattenTree, filterNodes, buildActivePathIds, getSearchableText, getTreeNodeDisplayHtml, renderEntry, byId }; function renderEntryToNode(entry)",
		),
		context,
	);
	if (!isRecord(exported)) {
		throw new Error("Expected template.js to return helpers");
	}
	const buildTree = expectFn(exported, "buildTree");
	const flattenTree = expectFn(exported, "flattenTree");
	const filterNodes = expectFn(exported, "filterNodes");
	const buildActivePathIds = expectFn(exported, "buildActivePathIds");
	const getSearchableTextFn = expectFn(exported, "getSearchableText");
	const getTreeNodeDisplayHtmlFn = expectFn(exported, "getTreeNodeDisplayHtml");
	const renderEntryFn = expectFn(exported, "renderEntry");
	const byId = exported.byId;
	if (!isMap(byId)) {
		throw new Error("Expected template.js to expose byId Map");
	}

	const getEntry = (entryId: string): unknown => {
		const entry = byId.get(entryId);
		if (entry === undefined) {
			throw new Error(`Missing entry ${entryId}`);
		}
		return entry;
	};

	return {
		filterEntryIds: (targetLeafId) => {
			const roots = buildTree();
			const activePathIds = buildActivePathIds(targetLeafId);
			const flat = flattenTree(roots, activePathIds);
			const filtered = filterNodes(flat, targetLeafId);
			if (!Array.isArray(filtered)) {
				throw new Error("Expected filtered nodes array");
			}
			return filtered.map((item) => {
				if (
					!isRecord(item) ||
					!isRecord(item.node) ||
					!isRecord(item.node.entry) ||
					typeof item.node.entry.id !== "string"
				) {
					throw new Error("Expected flat node with entry.id");
				}
				return item.node.entry.id;
			});
		},
		getSearchableText: (entryId) => String(getSearchableTextFn(getEntry(entryId), undefined)),
		getTreeNodeDisplayHtml: (entryId) => String(getTreeNodeDisplayHtmlFn(getEntry(entryId), undefined)),
		renderEntry: (entryId) => String(renderEntryFn(getEntry(entryId))),
	};
}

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
			const variants: Array<{
				label: string;
				message: AssistantMessage;
				hasPartialText: boolean;
			}> = [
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
				const html = readFileSync(htmlPath, "utf-8");
				const helpers = loadTemplateFromExportedHtml(html);

				// 1. filterNodes keeps every empty-content and partial-text length entry on the branch.
				const expectedIds = recorded.flatMap(({ userId, assistantId }) => [userId, assistantId]);
				expect(helpers.filterEntryIds(leafId)).toEqual(expectedIds);

				for (const item of recorded) {
					// 2. Tree sidebar preview shows the formatted truncation notice for empty-content entries
					//    and the partial text for partial-text entries.
					expect(helpers.getTreeNodeDisplayHtml(item.assistantId)).toContain(item.expectedTreeHtml);

					// 3. getSearchableText indexes the formatted truncation notice (lowercased).
					const searchable = helpers.getSearchableText(item.assistantId);
					for (const term of item.expectedSearchTerms) {
						expect(searchable).toContain(term);
					}

					// 4. renderEntry renders non-empty HTML containing <div class="error-text">...</div>.
					const rendered = helpers.renderEntry(item.assistantId);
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
			const html = readFileSync(outputPath, "utf-8");
			const helpers = loadTemplateFromExportedHtml(html);
			const expectedNotice = "Response reached the output token limit.";

			expect(helpers.filterEntryIds("a1")).toEqual(["u1", "a1"]);
			expect(helpers.getTreeNodeDisplayHtml("a1")).toContain(`<span class="tree-error">${expectedNotice}</span>`);
			expect(helpers.getSearchableText("a1")).toContain(expectedNotice.toLowerCase());
			expect(helpers.renderEntry("a1")).toContain(`<div class="error-text">${expectedNotice}</div>`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
