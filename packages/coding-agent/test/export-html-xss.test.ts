import { describe, expect, it } from "vitest";
import { loadExportTemplate } from "./export-html-test-utils.ts";

describe("export HTML XSS sanitization", () => {
	it.each([
		{ label: "javascript link", markdown: "[click](javascript:alert(1))", forbidden: "javascript:", kept: "click" },
		{
			label: "C0-obfuscated javascript link",
			markdown: "[click](java\x01script:alert(1))",
			forbidden: "href=",
			kept: "click",
		},
		{
			label: "data image",
			markdown: "![alt](data:text/html,<script>alert(1)</script>)",
			forbidden: "<img",
			kept: "alt",
		},
		{ label: "vbscript link", markdown: "[v](vbscript:msgbox(1))", forbidden: "vbscript:", kept: "v" },
	])("blocks unsafe markdown URL ($label)", ({ markdown, forbidden, kept }) => {
		const runtime = loadExportTemplate({ entries: [] });
		const html = runtime.safeMarkedParse(markdown);

		expect(html).not.toContain(forbidden);
		expect(html).toContain(kept);
	});

	it("allows safe markdown schemes and escapes href/title attributes against breakout", () => {
		const runtime = loadExportTemplate({ entries: [] });
		const linkHtml = runtime.safeMarkedParse('[docs](https://example.com/a?x=1&y=2 "t\\" onclick=alert(1)")');
		const mailHtml = runtime.safeMarkedParse("[mail](mailto:user@example.com)");
		const imgHtml = runtime.safeMarkedParse('![pic" onerror=x](https://example.com/a.png?b=1&c=2)');

		expect(linkHtml).toContain('href="https://example.com/a?x=1&amp;y=2"');
		expect(linkHtml).toContain('title="t&quot; onclick=alert(1)"');
		expect(mailHtml).toContain('href="mailto:user@example.com"');
		expect(imgHtml).toContain('<img src="https://example.com/a.png?b=1&amp;c=2" alt="pic&quot; onerror=x">');
	});

	it("escapes entry IDs, image mimeType/data attributes, tree metadata, and header model names", () => {
		const xss = '"><img src=x onerror=alert(1)>';
		const entries = [
			{
				type: "message",
				id: `id-${xss}`,
				parentId: null,
				timestamp: new Date(0).toISOString(),
				message: {
					role: "user",
					content: [{ type: "image", mimeType: `image/png${xss}`, data: `AAAA${xss}` }],
					timestamp: 0,
				},
			},
			{
				type: "message",
				id: "a1",
				parentId: `id-${xss}`,
				timestamp: new Date(1000).toISOString(),
				message: {
					role: "assistant",
					model: `model-${xss}`,
					content: [{ type: "text", text: "ok" }],
					timestamp: 1000,
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: new Date(2000).toISOString(),
				message: { role: "toolResult", toolName: `tool-${xss}`, content: [], timestamp: 2000 },
			},
			{
				type: "message",
				id: "custom-role",
				parentId: "tr1",
				timestamp: new Date(3000).toISOString(),
				message: { role: `role-${xss}`, content: "x", timestamp: 3000 },
			},
			{
				type: "model_change",
				id: "mc1",
				parentId: "custom-role",
				modelId: `m-${xss}`,
				timestamp: new Date(4000).toISOString(),
			},
			{
				type: "thinking_level_change",
				id: "tl1",
				parentId: "mc1",
				thinkingLevel: `high-${xss}`,
				timestamp: new Date(5000).toISOString(),
			},
			{ type: `type-${xss}`, id: "unk1", parentId: "tl1", timestamp: new Date(6000).toISOString() },
		];
		const runtime = loadExportTemplate({ entries, leafId: "unk1" });

		const userHtml = runtime.renderEntry(entries[0]);
		expect(userHtml).not.toContain("<img src=x onerror=alert(1)>");
		expect(userHtml).toContain("entry-id-&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
		expect(userHtml).toContain(
			"data:image/png&quot;&gt;&lt;img src=x onerror=alert(1)&gt;;base64,AAAA&quot;&gt;&lt;img",
		);

		for (const entry of [entries[2], entries[3], entries[4], entries[5], entries[6]]) {
			const treeHtml = runtime.getTreeNodeDisplayHtml(entry);
			expect(treeHtml).not.toContain("<img src=x onerror=alert(1)>");
			expect(treeHtml).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
		}

		const headerHtml = runtime.renderHeader();
		expect(headerHtml).not.toContain("<img src=x onerror=alert(1)>");
		expect(headerHtml).toContain("model-&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
	});
});
