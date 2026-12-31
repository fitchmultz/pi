import { describe, expect, it } from "vitest";
import { loadExportTemplate } from "./export-html-test-utils.ts";

describe("export HTML skill block rendering", () => {
	it("strips skill wrapper XML, renders markdown skill content and sibling user message, and shows both in sidebar", () => {
		const entry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: {
				role: "user",
				content:
					'<skill name="deploy" location="/skills/deploy/SKILL.md">\nRun **checks** first.\n</skill>\n\nShip the release.',
				timestamp: 0,
			},
		};
		const runtime = loadExportTemplate({ entries: [entry], leafId: "u1" });

		const html = runtime.renderEntryById("u1");
		expect(html).not.toContain("<skill ");
		expect(html).not.toContain("</skill>");
		expect(html).toContain('<div class="skill-invocation"');
		expect(html).toContain("<strong>checks</strong>");
		expect(html).toContain('<div class="user-message">');
		expect(html).toContain("Ship the release.");
		expect(html.indexOf('<div class="skill-invocation"')).toBeLessThan(html.indexOf('<div class="user-message">'));

		const treeHtml = runtime.getTreeNodeDisplayHtmlById("u1");
		expect(treeHtml).toContain('<span class="tree-role-skill">skill:</span> deploy');
		expect(treeHtml).toContain('<span class="tree-role-user">user:</span> Ship the release.');
	});

	it("omits the sibling user-message block when a skill invocation has no user prompt or media", () => {
		const entry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: {
				role: "user",
				content: '<skill name="deploy" location="/skills/deploy/SKILL.md">\nBody\n</skill>',
				timestamp: 0,
			},
		};
		const runtime = loadExportTemplate({ entries: [entry], leafId: "u1" });

		const html = runtime.renderEntryById("u1");
		expect(html).toContain('<div class="skill-invocation"');
		expect(html).not.toContain('<div class="user-message">');

		const treeHtml = runtime.getTreeNodeDisplayHtmlById("u1");
		expect(treeHtml).toContain('<span class="tree-role-skill">skill:</span> deploy');
		expect(treeHtml).not.toContain("tree-role-user");
	});
});
