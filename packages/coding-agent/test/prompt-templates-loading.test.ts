import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { loadPromptTemplates } from "../src/core/prompt-templates.ts";

function createPromptDirectory(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-test-prompts-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("loadPromptTemplates", () => {
	test.for([
		["required hint", 'argument-hint: "<PR-URL>"', "<PR-URL>"],
		["optional hint", 'argument-hint: "[instructions]"', "[instructions]"],
		["absent hint", "", undefined],
		["empty hint", 'argument-hint: ""', undefined],
	] as const)("loads a template with %s", ([, field, expected]) => {
		const dir = createPromptDirectory();
		writeFileSync(join(dir, "review.md"), `---\ndescription: Review a PR\n${field}\n---\nReview this: $@`);

		const { templates } = loadPromptTemplates({
			cwd: dir,
			agentDir: dir,
			promptPaths: [dir],
			includeDefaults: false,
		});

		expect(templates).toMatchObject([{ name: "review", description: "Review a PR" }]);
		expect(templates[0]?.argumentHint).toBe(expected);
	});

	// Regression test for #9354.
	test("reports invalid YAML frontmatter and keeps valid siblings", () => {
		const dir = createPromptDirectory();
		const invalidPromptPath = join(dir, "invalid.md");
		writeFileSync(invalidPromptPath, "---\ndescription: Broken: unquoted colon\n---\nDo something.\n");
		writeFileSync(join(dir, "valid.md"), "Valid prompt content.");

		const { templates, diagnostics } = loadPromptTemplates({
			cwd: dir,
			agentDir: dir,
			promptPaths: [dir],
			includeDefaults: false,
		});

		expect(templates.map((template) => template.name)).toEqual(["valid"]);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]).toMatchObject({ type: "warning", path: invalidPromptPath });
		expect(diagnostics[0]?.message).toContain("line 1, column 14");
	});
});
