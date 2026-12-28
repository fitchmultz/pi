import { readFileSync } from "node:fs";
import { isSet } from "node:util/types";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type { SessionEntry, SessionMessageEntry } from "../src/core/session-manager.ts";

interface EntrySummary {
	id: string;
}

interface ParsedTreeNode {
	entry: EntrySummary;
	children: ParsedTreeNode[];
}

interface ParsedFlatNode {
	node: ParsedTreeNode;
	indent: number;
	showConnector: boolean;
	isLast: boolean;
}

interface TreeView {
	buildTree: () => ParsedTreeNode[];
	flattenTree: (roots: ParsedTreeNode[], activePathIds: Set<string>) => ParsedFlatNode[];
	filterNodes: (rows: ParsedFlatNode[], leafId: string) => ParsedFlatNode[];
	buildActivePathIds: (id: string) => Set<string>;
	getPath: (id: string) => EntrySummary[];
	findNewestLeaf: (id: string) => string;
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

function parseEntrySummary(value: unknown): EntrySummary {
	if (!isRecord(value) || typeof value.id !== "string") {
		throw new Error("Expected entry with string id");
	}
	return { id: value.id };
}

function parseTreeForest(value: unknown, rawNodes: WeakMap<ParsedTreeNode, unknown>): ParsedTreeNode[] {
	if (!Array.isArray(value)) {
		throw new Error("Expected tree node array");
	}
	const roots: ParsedTreeNode[] = [];
	const stack: Array<{ raw: unknown; target: ParsedTreeNode[] }> = [];
	for (let i = value.length - 1; i >= 0; i--) {
		stack.push({ raw: value[i], target: roots });
	}
	// Iterative traversal preserves the #255 deep-chain stack safety test.
	while (stack.length > 0) {
		const item = stack.pop();
		if (!item) {
			break;
		}
		if (!isRecord(item.raw) || !Array.isArray(item.raw.children)) {
			throw new Error("Expected tree node");
		}
		const node: ParsedTreeNode = { entry: parseEntrySummary(item.raw.entry), children: [] };
		rawNodes.set(node, item.raw);
		item.target.push(node);
		for (let i = item.raw.children.length - 1; i >= 0; i--) {
			stack.push({ raw: item.raw.children[i], target: node.children });
		}
	}
	return roots;
}

function parseFlatNodes(value: unknown, rawRows: WeakMap<ParsedFlatNode, unknown>): ParsedFlatNode[] {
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
		const row: ParsedFlatNode = {
			node: { entry: parseEntrySummary(item.node.entry), children: [] },
			indent: item.indent,
			showConnector: item.showConnector,
			isLast: item.isLast,
		};
		rawRows.set(row, item);
		return row;
	});
}

function loadTree(entries: SessionEntry[], leafId: string): TreeView {
	const payload = Buffer.from(
		JSON.stringify({
			header: { type: "session", version: 3, id: "tree-test", timestamp: new Date(0).toISOString(), cwd: "/tmp" },
			entries,
			leafId,
		}),
	).toString("base64");
	const context = createContext({
		atob,
		TextDecoder,
		URLSearchParams,
		document: { getElementById: () => ({ textContent: payload }), querySelector: () => null },
		window: { location: { search: "" } },
	});
	const template = readFileSync(new URL("../src/core/export-html/template.js", import.meta.url), "utf8");
	// Use the same page payload without running the DOM handlers. Browser proof covers those handlers.
	const exported: unknown = runInContext(
		template.replace(
			"function renderTree()",
			"return { buildTree, flattenTree, filterNodes, buildActivePathIds, getPath, findNewestLeaf }; function renderTree()",
		),
		context,
	);
	if (!isRecord(exported)) {
		throw new Error("Expected template.js to return tree helpers");
	}
	const buildTreeRaw = expectFn(exported, "buildTree");
	const flattenTreeRaw = expectFn(exported, "flattenTree");
	const filterNodesRaw = expectFn(exported, "filterNodes");
	const buildActivePathIdsRaw = expectFn(exported, "buildActivePathIds");
	const getPathRaw = expectFn(exported, "getPath");
	const findNewestLeafRaw = expectFn(exported, "findNewestLeaf");
	const rawForests = new WeakMap<ParsedTreeNode[], unknown>();
	const rawTreeNodes = new WeakMap<ParsedTreeNode, unknown>();
	const rawFlatRows = new WeakMap<ParsedFlatNode, unknown>();
	return {
		buildTree: () => {
			const raw = buildTreeRaw();
			const forest = parseTreeForest(raw, rawTreeNodes);
			rawForests.set(forest, raw);
			return forest;
		},
		flattenTree: (roots, activePathIds) => {
			const rawRoots = rawForests.get(roots) ?? roots.map((root) => rawTreeNodes.get(root));
			return parseFlatNodes(flattenTreeRaw(rawRoots, activePathIds), rawFlatRows);
		},
		filterNodes: (rows, targetLeafId) => {
			const rawRows = rows.map((row) => rawFlatRows.get(row));
			return parseFlatNodes(filterNodesRaw(rawRows, targetLeafId), rawFlatRows);
		},
		buildActivePathIds: (id) => {
			const result = buildActivePathIdsRaw(id);
			if (!isSet(result)) {
				throw new Error("Expected Set of active path ids");
			}
			const ids = new Set<string>();
			for (const entry of result) {
				if (typeof entry !== "string") {
					throw new Error("Expected string active path id");
				}
				ids.add(entry);
			}
			return ids;
		},
		getPath: (id) => {
			const result = getPathRaw(id);
			if (!Array.isArray(result)) {
				throw new Error("Expected path array");
			}
			return result.map(parseEntrySummary);
		},
		findNewestLeaf: (id) => {
			const result = findNewestLeafRaw(id);
			if (typeof result !== "string") {
				throw new Error("Expected newest leaf id");
			}
			return result;
		},
	};
}

function message(id: string, parentId: string | null, time = 0): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(time).toISOString(),
		message: { role: "user", content: `Message ${id}`, timestamp: time },
	};
}

describe("HTML export tree", () => {
	// Regression for #255. These depths must not consume the JavaScript call stack.
	for (const count of [100, 20_000]) {
		it(`retains every entry and navigates a ${count}-entry chain`, () => {
			const entries = Array.from({ length: count }, (_, i) => message(`m${i}`, i === 0 ? null : `m${i - 1}`));
			const leafId = `m${count - 1}`;
			const view = loadTree(entries, leafId);
			const rows = view.flattenTree(view.buildTree(), view.buildActivePathIds(leafId));

			expect(rows.map((row) => row.node.entry.id)).toEqual(entries.map((entry) => entry.id));
			expect(rows.every((row) => row.indent === 0 && !row.showConnector)).toBe(true);
			expect([...view.buildActivePathIds(leafId)]).toEqual(entries.map((entry) => entry.id).reverse());
			expect(view.getPath(leafId).map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
			expect(view.findNewestLeaf("m0")).toBe(leafId);
			expect(view.findNewestLeaf(leafId)).toBe(leafId);
		});
	}

	it("keeps active branches first, timestamps stable, and root order intact", () => {
		const entries = [
			message("other-root", null),
			message("root", null),
			message("latest", "root", 3000),
			message("equal-first", "root", 2000),
			message("active", "root", 1000),
			message("equal-second", "root", 2000),
			message("active-leaf", "active", 4000),
			message("latest-leaf", "latest", 5000),
		];
		const view = loadTree(entries, "active-leaf");
		const roots = view.buildTree();
		expect(roots.map((node) => node.entry.id)).toEqual(["other-root", "root"]);
		expect(roots[1].children.map((node) => node.entry.id)).toEqual([
			"active",
			"equal-first",
			"equal-second",
			"latest",
		]);
		const rows = view.flattenTree(roots, view.buildActivePathIds("active-leaf"));
		expect(rows.map((row) => row.node.entry.id)).toEqual([
			"root",
			"active",
			"active-leaf",
			"equal-first",
			"equal-second",
			"latest",
			"latest-leaf",
			"other-root",
		]);
		expect(rows.map((row) => [row.indent, row.showConnector, row.isLast])).toEqual([
			[1, true, false],
			[2, true, false],
			[3, false, true],
			[2, true, false],
			[2, true, false],
			[2, true, true],
			[3, false, true],
			[1, true, true],
		]);
		expect(view.getPath("active-leaf").map((entry) => entry.id)).toEqual(["root", "active", "active-leaf"]);
		expect(view.findNewestLeaf("root")).toBe("latest-leaf");
		expect(view.findNewestLeaf("active")).toBe("active-leaf");
	});

	it("hides a custom entry in the default view even when it is the current leaf", () => {
		// A session that was only resumed ends in its `pi.runtime` record.
		const entries: SessionEntry[] = [
			message("question", null),
			{
				type: "custom",
				id: "record",
				parentId: "question",
				timestamp: new Date(1).toISOString(),
				customType: "pi.runtime",
			},
			{
				type: "thinking_level_change",
				id: "thinking",
				parentId: "record",
				timestamp: new Date(2).toISOString(),
				thinkingLevel: "off",
			},
		];
		const visible = (leafId: string) => {
			const view = loadTree(entries, leafId);
			return view
				.filterNodes(view.flattenTree(view.buildTree(), view.buildActivePathIds(leafId)), leafId)
				.map((row) => row.node.entry.id);
		};

		expect(visible("record")).toEqual(["question"]);
		// A leaf of another hidden type keeps its place, so the reader sees where the session stands.
		expect(visible("thinking")).toEqual(["question", "thinking"]);
	});
});
