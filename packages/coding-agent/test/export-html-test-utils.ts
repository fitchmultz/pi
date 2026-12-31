import { readFileSync } from "node:fs";
import { isMap, isSet } from "node:util/types";
import { createContext, runInContext } from "node:vm";
import { gunzipSync } from "node:zlib";

const templateDir = new URL("../src/core/export-html/", import.meta.url);
const vendorScriptCache = new Map<string, string>();

function readTemplateAsset(name: string): string {
	const cached = vendorScriptCache.get(name);
	if (cached !== undefined) {
		return cached;
	}
	const content = readFileSync(new URL(name, templateDir), "utf8");
	vendorScriptCache.set(name, content);
	return content;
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

function parseEntrySummary(value: unknown): { id: string } {
	if (!isRecord(value) || typeof value.id !== "string") {
		throw new Error("Expected entry with string id");
	}
	return { id: value.id };
}

export function decodeEmbeddedSessionPayload(html: string): string {
	const match = /<script id="session-data" type="application\/json"([^>]*)>([\s\S]*?)<\/script>/.exec(html);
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

export interface ExportTreeNode {
	entry: { id: string };
	children: ExportTreeNode[];
}

export interface ExportFlatNode {
	node: ExportTreeNode;
	indent: number;
	showConnector: boolean;
	isLast: boolean;
}

export interface ExportTemplateRuntime {
	safeMarkedParse: (text: string) => string;
	renderEntry: (entry: unknown) => string;
	renderEntryById: (entryId: string) => string;
	renderHeader: () => string;
	getTreeNodeDisplayHtml: (entry: unknown, label?: string) => string;
	getTreeNodeDisplayHtmlById: (entryId: string, label?: string) => string;
	getSearchableTextById: (entryId: string) => string;
	filterEntryIds: (leafId: string) => string[];
	buildTree: () => ExportTreeNode[];
	buildActivePathIds: (targetId: string) => Set<string>;
	flattenTree: (roots: ExportTreeNode[], activePathIds: Set<string>) => ExportFlatNode[];
	filterNodes: (rows: ExportFlatNode[], leafId: string) => ExportFlatNode[];
	findNewestLeaf: (nodeId: string) => string;
	getPath: (targetId: string) => Array<{ id: string }>;
}

function parseTreeForest(value: unknown, rawNodes: WeakMap<ExportTreeNode, unknown>): ExportTreeNode[] {
	if (!Array.isArray(value)) {
		throw new Error("Expected tree node array");
	}
	const roots: ExportTreeNode[] = [];
	const stack: Array<{ raw: unknown; target: ExportTreeNode[] }> = [];
	for (let i = value.length - 1; i >= 0; i--) {
		stack.push({ raw: value[i], target: roots });
	}
	// Iterative traversal preserves deep-chain stack safety (#255, #11225).
	while (stack.length > 0) {
		const item = stack.pop();
		if (item === undefined) {
			break;
		}
		if (!isRecord(item.raw) || !Array.isArray(item.raw.children)) {
			throw new Error("Expected tree node");
		}
		const node: ExportTreeNode = { entry: parseEntrySummary(item.raw.entry), children: [] };
		rawNodes.set(node, item.raw);
		item.target.push(node);
		for (let i = item.raw.children.length - 1; i >= 0; i--) {
			stack.push({ raw: item.raw.children[i], target: node.children });
		}
	}
	return roots;
}

function parseFlatNodes(value: unknown, rawRows: WeakMap<ExportFlatNode, unknown>): ExportFlatNode[] {
	if (!Array.isArray(value)) {
		throw new Error("Expected flat node array");
	}
	return value.map((item) => {
		if (
			!isRecord(item) ||
			!isRecord(item.node) ||
			typeof item.indent !== "number" ||
			typeof item.showConnector !== "boolean" ||
			typeof item.isLast !== "boolean"
		) {
			throw new Error("Expected flat node");
		}
		const row: ExportFlatNode = {
			node: { entry: parseEntrySummary(item.node.entry), children: [] },
			indent: item.indent,
			showConnector: item.showConnector,
			isLast: item.isLast,
		};
		rawRows.set(row, item);
		return row;
	});
}

function loadRuntimeFromPayload(payloadBase64: string, includeVendors: boolean): ExportTemplateRuntime {
	const context = createContext({
		atob,
		TextDecoder,
		URLSearchParams,
		...(includeVendors
			? {}
			: {
					marked: { parse: (text: string) => `<p>${text}</p>`, use: () => {} },
					markedCjkFriendly: () => ({ tokenizer: { emStrong: () => undefined } }),
					hljs: { getLanguage: () => undefined, highlightAuto: (code: string) => ({ value: code }) },
				}),
		document: {
			getElementById: (id: string) => (id === "session-data" ? { textContent: payloadBase64 } : null),
			querySelector: () => null,
			querySelectorAll: () => [],
		},
		window: { location: { search: "" } },
	});

	if (includeVendors) {
		for (const script of ["vendor/marked.min.js", "vendor/marked-cjk-friendly.min.js", "vendor/highlight.min.js"]) {
			runInContext(readTemplateAsset(script), context);
		}
	}

	const template = readTemplateAsset("template.js");
	const marker = "// Search input";
	if (!template.includes(marker)) {
		throw new Error("Expected template.js to contain '// Search input' marker");
	}
	const instrumented = template
		.replace("let thinkingExpanded = true;", "thinkingExpanded = true;")
		.replace("let toolOutputsExpanded = false;", "toolOutputsExpanded = false;")
		.replace("let showHiddenMessages = false;", "showHiddenMessages = false;")
		.replace(
			marker,
			"let thinkingExpanded = true; let toolOutputsExpanded = false; let showHiddenMessages = false; return { safeMarkedParse, renderEntry, renderHeader, getTreeNodeDisplayHtml, getSearchableText, buildTree, buildActivePathIds, flattenTree, findNewestLeaf, getPath, filterNodes, byId }; " +
				marker,
		);
	const exported: unknown = runInContext(instrumented, context);
	if (!isRecord(exported)) {
		throw new Error("Expected template.js to return runtime helpers");
	}

	const safeMarkedParseFn = expectFn(exported, "safeMarkedParse");
	const renderEntryFn = expectFn(exported, "renderEntry");
	const renderHeaderFn = expectFn(exported, "renderHeader");
	const getTreeNodeDisplayHtmlFn = expectFn(exported, "getTreeNodeDisplayHtml");
	const getSearchableTextFn = expectFn(exported, "getSearchableText");
	const buildTreeRaw = expectFn(exported, "buildTree");
	const buildActivePathIdsRaw = expectFn(exported, "buildActivePathIds");
	const flattenTreeRaw = expectFn(exported, "flattenTree");
	const findNewestLeafRaw = expectFn(exported, "findNewestLeaf");
	const getPathRaw = expectFn(exported, "getPath");
	const filterNodesRaw = expectFn(exported, "filterNodes");
	const byId = exported.byId;
	if (!isMap(byId)) {
		throw new Error("Expected template.js to expose byId Map");
	}

	const rawForests = new WeakMap<ExportTreeNode[], unknown>();
	const rawTreeNodes = new WeakMap<ExportTreeNode, unknown>();
	const rawFlatRows = new WeakMap<ExportFlatNode, unknown>();

	const getEntry = (entryId: string): unknown => {
		const entry = byId.get(entryId);
		if (entry === undefined) {
			throw new Error(`Missing entry ${entryId}`);
		}
		return entry;
	};

	const buildTree = (): ExportTreeNode[] => {
		const raw = buildTreeRaw();
		const forest = parseTreeForest(raw, rawTreeNodes);
		rawForests.set(forest, raw);
		return forest;
	};
	const buildActivePathIds = (targetId: string): Set<string> => {
		const ids = buildActivePathIdsRaw(targetId);
		if (!isSet(ids)) {
			throw new Error("Expected buildActivePathIds to return a Set");
		}
		const result = new Set<string>();
		for (const item of ids) {
			if (typeof item !== "string") {
				throw new Error("Expected string active path id");
			}
			result.add(item);
		}
		return result;
	};
	const flattenTree = (roots: ExportTreeNode[], activePathIds: Set<string>): ExportFlatNode[] => {
		const rawRoots = rawForests.get(roots) ?? roots.map((root) => rawTreeNodes.get(root));
		return parseFlatNodes(flattenTreeRaw(rawRoots, activePathIds), rawFlatRows);
	};
	const filterNodes = (rows: ExportFlatNode[], targetLeafId: string): ExportFlatNode[] => {
		const rawRows = rows.map((row) => rawFlatRows.get(row));
		return parseFlatNodes(filterNodesRaw(rawRows, targetLeafId), rawFlatRows);
	};

	return {
		safeMarkedParse: (text) => String(safeMarkedParseFn(text)),
		renderEntry: (entry) => String(renderEntryFn(entry)),
		renderEntryById: (entryId) => String(renderEntryFn(getEntry(entryId))),
		renderHeader: () => String(renderHeaderFn()),
		getTreeNodeDisplayHtml: (entry, label) => String(getTreeNodeDisplayHtmlFn(entry, label)),
		getTreeNodeDisplayHtmlById: (entryId, label) => String(getTreeNodeDisplayHtmlFn(getEntry(entryId), label)),
		getSearchableTextById: (entryId) => String(getSearchableTextFn(getEntry(entryId), undefined)),
		filterEntryIds: (targetLeafId) => {
			const rows = filterNodes(flattenTree(buildTree(), buildActivePathIds(targetLeafId)), targetLeafId);
			return rows.map((row) => row.node.entry.id);
		},
		buildTree,
		buildActivePathIds,
		flattenTree,
		filterNodes,
		findNewestLeaf: (nodeId) => String(findNewestLeafRaw(nodeId)),
		getPath: (targetId) => {
			const path = getPathRaw(targetId);
			if (!Array.isArray(path)) {
				throw new Error("Expected entry path array");
			}
			return path.map(parseEntrySummary);
		},
	};
}

export function loadExportTemplateFromHtml(html: string, includeVendors = true): ExportTemplateRuntime {
	return loadRuntimeFromPayload(decodeEmbeddedSessionPayload(html), includeVendors);
}

export function loadExportTemplate(
	session: { header?: Record<string, unknown>; entries: unknown[]; leafId?: string | null },
	includeVendors = true,
): ExportTemplateRuntime {
	const payloadBase64 = Buffer.from(
		JSON.stringify({
			header: session.header ?? {
				type: "session",
				version: 3,
				id: "test-session",
				timestamp: new Date(0).toISOString(),
				cwd: "/",
			},
			entries: session.entries,
			leafId: session.leafId ?? null,
		}),
	).toString("base64");
	return loadRuntimeFromPayload(payloadBase64, includeVendors);
}
