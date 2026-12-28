import { describe, expect, it } from "vitest";
import { CodemodeSandbox, parseCodemodeSource } from "../src/index.ts";

describe("runtime diagnostics", () => {
	it("maps the first line back to the same UTF-8 byte column as later lines", async () => {
		const sandbox = new CodemodeSandbox();
		try {
			const code = '"é😀"; const t=[]; text(t[0].x)';
			const column = new TextEncoder().encode(code.slice(0, code.indexOf("t[0]"))).length + 1;
			for (const [index, source] of [code, `\n${code}`].entries()) {
				const result = await sandbox.execute(source);
				expect(result).toMatchObject({
					ok: false,
					error: {
						kind: "script",
						name: "TypeError",
					},
				});
				if (result.ok) {
					throw new Error("Expected a runtime error");
				}
				expect(result.error.stack).toContain(`(codemode.js:${index + 1}:${column})`);
			}
		} finally {
			await sandbox.close();
		}
	});

	it("only adjusts runtime frames, not message text or deterministic runs", async () => {
		const sandbox = new CodemodeSandbox();
		try {
			const message = "codemode.js:1:90\n    at anonymous (codemode.js:1:65)";
			const code = `const msg=${JSON.stringify(message)};throw new Error(msg)`;
			const stack = `Error: ${message}\n    at <anonymous> (codemode.js:1:`;
			expect(await sandbox.execute(code)).toMatchObject({
				ok: false,
				error: { message, stack: `${stack}${code.lastIndexOf("msg") + 1})` },
			});
			const run = sandbox.start(code, { startedAt: 0, seed: 1, onCall: () => undefined });
			expect(await run.result).toMatchObject({ ok: false, error: { message, stack: `${stack}97)` } });
		} finally {
			await sandbox.close();
		}
	});
});

async function syntaxError(code: string): Promise<string> {
	const sandbox = new CodemodeSandbox();
	try {
		const result = await sandbox.execute(code);
		if (result.ok) {
			throw new Error("Expected a syntax error");
		}
		expect(result.error).toMatchObject({
			kind: "script",
			phase: "parse",
			name: "SyntaxError",
			message: "unexpected token in expression: ';'",
		});
		return result.error.stack ?? "";
	} finally {
		await sandbox.close();
	}
}

describe("compile diagnostics", () => {
	it("marks only parse failures, even when a runtime SyntaxError escapes the wrapper during evaluation", async () => {
		const sandbox = new CodemodeSandbox();
		try {
			const fail = `throw Object.assign(new SyntaxError("unexpected token in expression: ';'"), { phase: "parse" })`;
			for (const { code, output } of [
				{ code: fail, output: [] },
				{ code: `}); ${fail}; (() => {`, output: [] },
				{ code: `}); text("once"); ${fail}; (() => {`, output: [{ type: "text", text: "once" }] },
			]) {
				const result = await sandbox.execute(code);
				if (result.ok) {
					throw new Error("Expected a runtime error");
				}
				expect(result.error).toMatchObject({ kind: "script", name: "SyntaxError" });
				expect(result.error).not.toHaveProperty("phase");
				expect(result.calls).toEqual([]);
				expect(result.output).toEqual(output);
			}
		} finally {
			await sandbox.close();
		}
	});

	it("keeps deterministic parse errors unchanged", async () => {
		const sandbox = new CodemodeSandbox();
		try {
			const result = await sandbox.start("const b = ;", { startedAt: 0, seed: 1, onCall: () => undefined }).result;
			if (result.ok) {
				throw new Error("Expected a syntax error");
			}
			expect(result.error).not.toHaveProperty("phase");
			expect(result.error.stack).toBe("SyntaxError: unexpected token in expression: ';'\n    at codemode.js:1:25");
		} finally {
			await sandbox.close();
		}
	});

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
		expect(caret).toBe(`${" ".repeat(Array.from(excerpt).indexOf(";"))}^`);
	});

	it("preserves the blank line left by the options directive", async () => {
		const { code } = parseCodemodeSource('// @options: {"timeout_ms": 500}\nconst b = ;');
		expect(await syntaxError(code)).toContain("codemode.js:2:11\nconst b = ;\n          ^");
	});

	it("maps QuickJS's UTF-8 byte column to the original text, keeping tabs", async () => {
		expect(await syntaxError('\t"é"; const b = ;')).toContain('\n\t"é"; const b = ;\n\t               ^');
	});

	it("attaches exact line:col, caret excerpt, and double-escape hint for QuickJS regex SyntaxErrors", async () => {
		const sandbox = new CodemodeSandbox();
		try {
			const runSyntaxError = async (code: string) => {
				const result = await sandbox.execute(code);
				if (result.ok) {
					throw new Error("Expected a syntax error");
				}
				expect(result.error).toMatchObject({ kind: "script", phase: "parse", name: "SyntaxError" });
				return result.error.stack ?? "";
			};

			const line1 = await runSyntaxError("const r = /foo\\\\(/;");
			expect(line1).toContain("codemode.js:1:11\nconst r = /foo\\\\(/;\n          ^");
			expect(line1).toContain("double-escaped");

			const later = await runSyntaxError(
				[
					"// /fake\\\\(/",
					"/* /fake\\\\)/ */",
					'const s = "/fake\\\\(/";',
					`const t = \`/fake(\${1})\\\\)/\`;`,
					"const d = 10 / 2;",
					"const r = /bar\\\\)/;",
				].join("\n"),
			);
			expect(later).toContain("codemode.js:6:11\nconst r = /bar\\\\)/;\n          ^");
			expect(later).toContain("double-escaped");

			for (const ratio of ["{} / 2 / divisor", "{} / 2 /divisor"]) {
				const plainInvalid = await runSyntaxError(`const ratio = ${ratio};\nconst r = /foo(/;`);
				expect(plainInvalid).toContain("codemode.js:2:11\nconst r = /foo(/;\n          ^");
				expect(plainInvalid).not.toContain("codemode.js:1:");
				expect(plainInvalid).not.toContain("double-escaped");
			}

			const badFlags = await runSyntaxError("const r = /abc/z;");
			expect(badFlags).toContain("codemode.js:1:11\nconst r = /abc/z;\n          ^");
			expect(badFlags).not.toContain("double-escaped");
			expect(await runSyntaxError(String.raw`const r = /a\/[/]b\\(/z;`)).toContain("double-escaped");
			expect(await runSyntaxError(String.raw`const r = /foo(/; // \\(`)).not.toContain("double-escaped");

			const tabbed = await runSyntaxError('\t"é"; const r = /foo\\\\(/;');
			expect(tabbed).toContain('\n\t"é"; const r = /foo\\\\(/;\n\t               ^');
		} finally {
			await sandbox.close();
		}
	});
});
