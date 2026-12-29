import { readFileSync } from "node:fs";
import { isMap } from "node:util/types";
import { createContext, runInContext } from "node:vm";
import { type AssistantMessage, formatTruncatedResponseNotice } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager.ts";

interface TemplateHelpers {
	formatTruncatedResponseNotice: (msg: Partial<AssistantMessage>) => string;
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

function loadTemplate(entries: SessionEntry[], leafId: string): TemplateHelpers {
	const payload = Buffer.from(
		JSON.stringify({
			header: {
				type: "session",
				version: 3,
				id: "truncation-test",
				timestamp: new Date(0).toISOString(),
				cwd: "/tmp",
			},
			entries,
			leafId,
		}),
	).toString("base64");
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
			"return { formatTruncatedResponseNotice, buildTree, flattenTree, filterNodes, buildActivePathIds, getSearchableText, getTreeNodeDisplayHtml, renderEntry, byId }; function renderEntryToNode(entry)",
		),
		context,
	);
	if (!isRecord(exported)) {
		throw new Error("Expected template.js to return helpers");
	}
	const formatFn = expectFn(exported, "formatTruncatedResponseNotice");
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
		formatTruncatedResponseNotice: (msg) => String(formatFn(msg)),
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
		timestamp: 1,
	};
}

describe("export HTML truncation notices", () => {
	it("matches pi-ai formatTruncatedResponseNotice across every branch", () => {
		const helpers = loadTemplate([], "");
		const cases: AssistantMessage[] = [
			makeAssistantMessage({ rawStopReason: "incomplete.reasoning_deadline_exceeded", outputTokens: 900 }),
			makeAssistantMessage({ errorMessage: "  Custom provider truncation message  ", rawStopReason: "MAX_TOKENS" }),
			makeAssistantMessage({ errorMessage: "   ", rawStopReason: "MAX_TOKENS", outputTokens: 1234 }),
			makeAssistantMessage({ rawStopReason: "CONTINUATION", outputTokens: 42 }),
			makeAssistantMessage({ rawStopReason: "requires_continuation" }),
			makeAssistantMessage({ rawStopReason: "model_context_window_exceeded", outputTokens: 1234 }),
			makeAssistantMessage({ rawStopReason: "MODEL_CONTEXT_WINDOW_EXCEEDED" }),
			makeAssistantMessage({ rawStopReason: "MAX_TOKENS", outputTokens: 1234 }),
			makeAssistantMessage({ rawStopReason: "max_tokens" }),
			makeAssistantMessage({ rawStopReason: "incomplete.max_output_tokens", outputTokens: 64_000 }),
			makeAssistantMessage({ rawStopReason: "incomplete", outputTokens: 1234 }),
			makeAssistantMessage({ rawStopReason: "incomplete" }),
			makeAssistantMessage({ outputTokens: 250 }),
			makeAssistantMessage(),
		];

		for (const msg of cases) {
			expect(helpers.formatTruncatedResponseNotice(msg)).toBe(formatTruncatedResponseNotice(msg));
		}

		// Exported JSONL may contain legacy assistant entries without a usage field.
		expect(
			helpers.formatTruncatedResponseNotice({
				role: "assistant",
				stopReason: "length",
				rawStopReason: "MAX_TOKENS",
			}),
		).toBe("Response reached the output token limit.");
	});

	it("keeps, indexes, labels, and renders empty-content and partial-text length entries", () => {
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: new Date(1000).toISOString(),
				message: { role: "user", content: "first prompt", timestamp: 1000 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: new Date(2000).toISOString(),
				message: makeAssistantMessage({
					content: [],
					rawStopReason: "MAX_TOKENS",
					outputTokens: 1234,
				}),
			},
			{
				type: "message",
				id: "u2",
				parentId: "a1",
				timestamp: new Date(3000).toISOString(),
				message: { role: "user", content: "second prompt", timestamp: 3000 },
			},
			{
				type: "message",
				id: "a2",
				parentId: "u2",
				timestamp: new Date(4000).toISOString(),
				message: makeAssistantMessage({
					content: [{ type: "text", text: "Partial answer before cut" }],
					rawStopReason: "MODEL_CONTEXT_WINDOW_EXCEEDED",
					outputTokens: 500,
				}),
			},
		];

		const helpers = loadTemplate(entries, "a2");
		const emptyNotice = "Response reached the output token limit (1,234 output tokens used).";
		const partialNotice = "Response stopped because the model context window was exceeded (500 output tokens used).";

		// 1. filterNodes keeps both the empty-content length entry and the partial-text length entry.
		expect(helpers.filterEntryIds("a2")).toEqual(["u1", "a1", "u2", "a2"]);

		// 2. Tree sidebar preview renders the formatted truncation notice for empty-content and partial-text length entries.
		expect(helpers.getTreeNodeDisplayHtml("a1")).toContain(`<span class="tree-error">${emptyNotice}</span>`);
		expect(helpers.getTreeNodeDisplayHtml("a2")).toContain("Partial answer before cut");

		// 3. getSearchableText indexes the formatted truncation notice (lowercased) for both entries.
		expect(helpers.getSearchableText("a1")).toContain(emptyNotice.toLowerCase());
		expect(helpers.getSearchableText("a2")).toContain("partial answer before cut");
		expect(helpers.getSearchableText("a2")).toContain(partialNotice.toLowerCase());

		// 4. renderEntry renders non-empty HTML with <div class="error-text">...</div> for both entries.
		const renderedEmpty = helpers.renderEntry("a1");
		expect(renderedEmpty).not.toBe("");
		expect(renderedEmpty).toContain(`<div class="error-text">${emptyNotice}</div>`);

		const renderedPartial = helpers.renderEntry("a2");
		expect(renderedPartial).toContain("Partial answer before cut");
		expect(renderedPartial).toContain(`<div class="error-text">${partialNotice}</div>`);
	});
});
