import { describe, expect, it } from "vitest";
import { CodemodeSandbox, parseCodemodeSource } from "../src/index.ts";

async function syntaxError(code: string): Promise<string> {
	const sandbox = new CodemodeSandbox();
	try {
		const result = await sandbox.execute(code);
		if (result.ok) throw new Error("Expected a syntax error");
		expect(result.error).toMatchObject({
			kind: "script",
			name: "SyntaxError",
			message: "unexpected token in expression: ';'",
		});
		return result.error.stack ?? "";
	} finally {
		await sandbox.close();
	}
}

describe("compile diagnostics", () => {
	it("reports first-line columns without the async wrapper", async () => {
		const stack = await syntaxError("const b = ;");
		expect(stack).toContain("codemode.js:1:11\nconst b = ;\n          ^");
		expect(stack).not.toContain("codemode.js:1:25");
	});

	it("keeps the original column on later lines", async () => {
		expect(await syntaxError("const a = 1;\nconst b = ;")).toContain("codemode.js:2:11\nconst b = ;\n          ^");
	});

	it("keeps the caret aligned when clipping both ends of a long line", async () => {
		const code = `/*${"a".repeat(200)}*/ const b = ; // ${"b".repeat(200)}`;
		const stack = await syntaxError(code);
		expect(stack).toContain(`codemode.js:1:${code.indexOf(";") + 1}`);
		const [excerpt, caret] = stack.split("\n").slice(-2);
		expect(excerpt.length).toBeLessThanOrEqual(120);
		expect(excerpt).toMatch(/^….*…$/);
		expect(excerpt).toContain("const b = ;");
		expect(caret).toBe(`${" ".repeat(excerpt.indexOf(";"))}^`);
	});

	it.each([
		{ side: "start", code: `/*${"😀".repeat(70)}*/ const b = ;` },
		{ side: "end", code: `const b = ; /*${"😀".repeat(70)}*/` },
	])("keeps surrogate pairs intact at the $side of the excerpt", async ({ code }) => {
		const stack = await syntaxError(code);
		expect(stack.isWellFormed()).toBe(true);
		const [excerpt, caret] = stack.split("\n").slice(-2);
		expect(excerpt.length).toBeLessThanOrEqual(120);
		expect(excerpt).toContain("const b = ;");
		expect(caret).toBe(`${" ".repeat([...excerpt].indexOf(";"))}^`);
	});

	it("preserves the blank line left by the options directive", async () => {
		const { code } = parseCodemodeSource('// @options: {"timeout_ms": 500}\nconst b = ;');
		expect(await syntaxError(code)).toContain("codemode.js:2:11\nconst b = ;\n          ^");
	});

	it("maps QuickJS's UTF-8 byte column to the original text, keeping tabs", async () => {
		expect(await syntaxError('\t"é"; const b = ;')).toContain('\n\t"é"; const b = ;\n\t               ^');
	});
});
