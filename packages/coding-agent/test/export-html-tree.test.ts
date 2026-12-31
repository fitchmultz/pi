import { describe, expect, it } from "vitest";
import type { SessionEntry, SessionMessageEntry } from "../src/core/session-manager.ts";
import { loadExportTemplate } from "./export-html-test-utils.ts";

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
	it.each([100, 20_000])("retains every entry and navigates a %i-entry chain", (count) => {
		const entries = Array.from({ length: count }, (_, i) => message(`m${i}`, i === 0 ? null : `m${i - 1}`));
		const leafId = `m${count - 1}`;
		const view = loadExportTemplate({ entries, leafId }, false);
		const rows = view.flattenTree(view.buildTree(), view.buildActivePathIds(leafId));

		expect(rows.map((row) => row.node.entry.id)).toEqual(entries.map((entry) => entry.id));
		expect(rows.every((row) => row.indent === 0 && !row.showConnector)).toBe(true);
		expect([...view.buildActivePathIds(leafId)]).toEqual(entries.map((entry) => entry.id).reverse());
		expect(view.getPath(leafId).map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
		expect(view.findNewestLeaf("m0")).toBe(leafId);
		expect(view.findNewestLeaf(leafId)).toBe(leafId);
	});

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
		const view = loadExportTemplate({ entries, leafId: "active-leaf" }, false);
		const roots = view.buildTree();
		expect(roots.map((node) => node.entry.id)).toEqual(["other-root", "root"]);
		expect(roots[1]?.children.map((node) => node.entry.id)).toEqual([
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
		const visible = (leafId: string) => loadExportTemplate({ entries, leafId }, false).filterEntryIds(leafId);

		expect(visible("record")).toEqual(["question"]);
		expect(visible("thinking")).toEqual(["question", "thinking"]);
	});
});
