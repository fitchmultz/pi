import { getEventListeners } from "node:events";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFindToolDefinition, type FindOperations } from "../src/core/tools/find.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createLsTool, createLsToolDefinition } from "../src/core/tools/ls.ts";
import { createReadTool } from "../src/core/tools/read.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES } from "../src/core/tools/truncate.ts";
import { getTextOutput, useToolDirectory } from "./tools.test-fixtures.ts";

const findTool = wrapToolDefinition(createFindToolDefinition(process.cwd()));
const grepTool = wrapToolDefinition(createGrepToolDefinition(process.cwd()));
const lsTool = wrapToolDefinition(createLsToolDefinition(process.cwd()));
const readTool = createReadTool(process.cwd());

function createGitExclusionFixture(root: string, needle = "PIF248_NEEDLE"): void {
	mkdirSync(join(root, ".git", "hooks"), { recursive: true });
	mkdirSync(join(root, ".git", "rr-cache", "abc"), { recursive: true });
	mkdirSync(join(root, "subrepo", ".git"), { recursive: true });
	mkdirSync(join(root, "worktree"), { recursive: true });
	mkdirSync(join(root, ".hidden"), { recursive: true });
	mkdirSync(join(root, ".github", "workflows"), { recursive: true });
	mkdirSync(join(root, "foo.git"), { recursive: true });
	mkdirSync(join(root, "other"), { recursive: true });

	writeFileSync(join(root, ".git", "config"), `[core]\n\t# ${needle}\n`);
	writeFileSync(join(root, ".git", "hooks", "pre-commit"), `#!/bin/sh\n# ${needle}\n`);
	writeFileSync(join(root, ".git", "hooks", "hook.ts"), `export const hook = "${needle}";\n`);
	writeFileSync(join(root, ".git", "rr-cache", "abc", "preimage"), `${needle}\n`);
	writeFileSync(join(root, "subrepo", ".git", "config"), `[core]\n\t# ${needle}\n`);
	writeFileSync(join(root, "subrepo", ".git", "hook.ts"), `export const sub = "${needle}";\n`);
	writeFileSync(join(root, "worktree", ".git"), `gitdir: /tmp/main/.git/worktrees/wt # ${needle}\n`);
	writeFileSync(join(root, ".hidden", "secret.txt"), `${needle}\n`);
	writeFileSync(join(root, ".github", "workflows", "ci.yml"), `name: ${needle}\n`);
	writeFileSync(join(root, ".gitignore"), `# ${needle}\n*.ignored\n`);
	writeFileSync(join(root, ".gitconfig"), `# ${needle}\n`);
	writeFileSync(join(root, ".gitkeep"), `${needle}\n`);
	writeFileSync(join(root, "foo.git", "file.ts"), `export const ok = "${needle}";\n`);
	writeFileSync(join(root, "other", "excluded.ts"), `export const other = "${needle}";\n`);
}

let testDir: string;
useToolDirectory((cwd) => {
	testDir = cwd;
});

describe("grep tool", () => {
	it("describes and applies the default match limit and directory-only glob filter", async () => {
		expect(grepTool.description).toContain("100 matches by default");
		const path = join(testDir, "hits.txt");
		writeFileSync(path, "hit\n".repeat(101));
		const args = { path, pattern: "hit", glob: "*.ts" };
		const page = await grepTool.execute("default", args);
		expect(page.details?.matchLimitReached).toBe(100);
		const all = await grepTool.execute("raised", { ...args, limit: 101 });
		expect(getTextOutput(all)).toContain("hits.txt:\n");
		expect(getTextOutput(all)).toContain("\n 101: hit");
	});

	it.each([undefined, "**/*", "*.ts", "src/**/*.ts", "**/*.ts"])(
		"PIF-386: ignores excluded files even with glob %s",
		async (glob) => {
			mkdirSync(join(testDir, ".git"));
			mkdirSync(join(testDir, "src"));
			writeFileSync(join(testDir, ".gitignore"), "ignored.ts\n");
			writeFileSync(join(testDir, "src", "ignored.ts"), "needle\n");
			writeFileSync(join(testDir, "src", "tracked.ts"), "needle\n");
			const result = await grepTool.execute("grep-filter", { path: testDir, pattern: "needle", glob });
			expect(getTextOutput(result)).toBe("src/tracked.ts:1: needle");
		},
	);

	it.each([
		{ glob: "src/!foo.ts", files: ["src/!foo.ts"] },
		{ glob: "src/*", files: ["src/!foo.ts", "src/foo.ts"] },
		{ glob: "src/**", files: ["src/!foo.ts", "src/foo.ts"] },
	])("PIF-386: matches literal ! names with $glob", async ({ glob, files }) => {
		mkdirSync(join(testDir, "src"));
		for (const file of ["src/!foo.ts", "src/foo.ts", "!foo.ts"]) {
			writeFileSync(join(testDir, file), "needle\n");
		}
		const result = await grepTool.execute("grep-bang", { path: testDir, pattern: "needle", glob });
		expect(getTextOutput(result).split("\n").sort()).toEqual(files.map((file) => `${file}:1: needle`));
	});

	it("PIF-386: still searches an explicitly named ignored file", async () => {
		mkdirSync(join(testDir, ".git"));
		writeFileSync(join(testDir, ".gitignore"), "ignored.ts\n");
		const path = join(testDir, "ignored.ts");
		writeFileSync(path, "needle\n");
		const result = await grepTool.execute("grep-file", { path, pattern: "needle", glob: "*.ts" });
		expect(getTextOutput(result)).toBe("ignored.ts:1: needle");
	});

	it.each(["*", "**", "**/*", "./**/*"])("respects ignored build output with glob %s", async (glob) => {
		mkdirSync(join(testDir, ".git"));
		mkdirSync(join(testDir, "build"));
		writeFileSync(join(testDir, ".gitignore"), "/build/\n");
		writeFileSync(join(testDir, "build", "copy.js"), "needle\n".repeat(10));
		writeFileSync(join(testDir, ".source"), "needle\n");

		const result = await grepTool.execute("grep-all", { path: testDir, pattern: "needle", glob, limit: 1 });
		expect(getTextOutput(result)).toBe(".source:1: needle");
	});

	it("distinguishes lines too large for a read page in its truncation advice", async () => {
		const path = join(testDir, "large.jsonl");
		writeFileSync(path, `"${"é".repeat(DEFAULT_MAX_BYTES / 2)}needle"\n`);
		const result = await grepTool.execute("grep-oversize", { path, pattern: "needle" });
		expect(getTextOutput(result)).toContain("needle");
		expect(getTextOutput(await readTool.execute("read-oversize", { path }))).toContain("exceeds");
		expect(getTextOutput(result)).toContain("bash for larger lines");
	});

	it("keeps the first match visible on long lines, using ripgrep's byte offsets", async () => {
		const file = join(testDir, "wide.txt");
		const prefix = "😀é".repeat(301);
		writeFileSync(file, `${prefix}needle42${"z".repeat(700)}\n${"a".repeat(498)}needle17\n`);
		const result = await grepTool.execute("grep-wide", { path: file, pattern: "needle\\d+" });
		const [header, middle, end] = getTextOutput(result).split("\n");
		expect(header).toBe("wide.txt:");
		expect(middle).toContain("needle42");
		expect(middle).not.toContain("\uFFFD");
		expect(middle.isWellFormed()).toBe(true);
		expect(middle.length).toBeLessThan(550);
		expect(end).toMatch(/needle17$/);
		expect(result.details?.linesTruncated).toBe(true);
	});

	it("should include filename when searching a single file", async () => {
		const testFile = join(testDir, "example.txt");
		writeFileSync(testFile, "first line\nmatch line\nlast line");

		const result = await grepTool.execute("test-call-11", {
			pattern: "match",
			path: testFile,
		});

		const output = getTextOutput(result);
		expect(output).toContain("example.txt:2: match line");
	});

	it('should explain why glob: "null" did not match files in a directory', async () => {
		writeFileSync(join(testDir, "fixture.txt"), "needle\n");
		const args = { pattern: "needle", path: testDir };
		const filtered = await grepTool.execute("grep-null-glob", { ...args, glob: "null" });
		expect(getTextOutput(filtered)).toContain(
			'glob: "null" searched for the literal name "null"; omit glob to search all files',
		);
		expect(getTextOutput(await grepTool.execute("grep-no-glob", args))).toBe("fixture.txt:1: needle");

		writeFileSync(join(testDir, "null"), "needle\n");
		const literalMatch = await grepTool.execute("grep-null-filename", { ...args, glob: "null" });
		expect(getTextOutput(literalMatch)).toBe("null:1: needle");
	});

	it("suggests literal matching for invalid single-line regex syntax", async () => {
		const pattern = "(?<=foo)bar";
		const file = join(testDir, "fixture.txt");
		writeFileSync(file, `${pattern}\n`);
		await expect(grepTool.execute("grep-regex-error", { pattern, path: file })).rejects.toThrow(
			/regex parse error[\s\S]*default regex engine.*literal: true/,
		);
	});

	it.each([
		{ pattern: "foo\nbar", literal: false },
		{ pattern: "foo\nbar", literal: true },
		{ pattern: "foo\\nbar", literal: false },
	])("PIF-386: gives multiline advice for $pattern, literal=$literal", async ({ pattern, literal }) => {
		const path = join(testDir, "fixture.txt");
		writeFileSync(path, "foo\nbar\n");
		const result = grepTool.execute("grep-newline", { path, pattern, literal });
		await expect(result).rejects.toThrow(/single line.*rg -U.*bash/);
		await expect(result).rejects.not.toThrow("literal: true");
	});

	it("PIF-386: searches for a literal backslash-n without multiline mode", async () => {
		const path = join(testDir, "fixture.txt");
		writeFileSync(path, "foo\nbar\nfoo\\nbar\n");
		const result = await grepTool.execute("grep-literal", { path, pattern: "foo\\nbar", literal: true });
		expect(getTextOutput(result)).toBe("fixture.txt:3: foo\\nbar");
	});

	it("should respect global limit and include context lines", async () => {
		const testFile = join(testDir, "context.txt");
		const content = ["before", "match one", "after", "middle", "match two", "after two"].join("\n");
		writeFileSync(testFile, content);

		const result = await grepTool.execute("test-call-12", {
			pattern: "match",
			path: testFile,
			limit: 1,
			context: 1,
		});

		const output = getTextOutput(result);
		expect(output).toContain("context.txt:\n 1- before\n 2: match one\n 3- after");
		expect(output).toContain("[1 matches limit reached. Use limit=2 for more, or refine pattern]");
		// Ensure second match is not present
		expect(output).not.toContain("match two");
	});

	// https://github.com/earendil-works/pi/issues/11398
	it("should keep context line numbers aligned with ripgrep when a file contains a lone CR", async () => {
		const testFile = join(testDir, "lone-cr.txt");
		writeFileSync(testFile, "before\rprogress\nneedle\nafter");

		const result = await grepTool.execute("test-call-lone-cr", {
			pattern: "needle",
			path: testFile,
			context: 1,
		});

		const output = getTextOutput(result);
		// A lone CR inside a line is kept, as the read tool shows it, so the text can be copied into edit.
		expect(output).toContain("lone-cr.txt:\n 1- before\rprogress\n 2: needle\n 3- after");
	});

	// https://github.com/earendil-works/pi/issues/9276
	it("should print overlapping context once and keep the last match's trailing context", async () => {
		const testFile = join(testDir, "rg-context.txt");
		writeFileSync(testFile, ["a", "match one", "b", "match two", "match three", "c", "match four"].join("\n"));

		const result = await grepTool.execute("test-call-rg-context", {
			pattern: "match",
			path: testFile,
			context: 1,
			limit: 2,
		});
		expect(getTextOutput(result).split("\n\n")[0]).toBe(
			[
				"rg-context.txt:",
				" 1- a",
				" 2: match one",
				" 3- b",
				" 4: match two",
				// A match inside the last allowed match's trailing context is shown as context.
				" 5- match three",
			].join("\n"),
		);
	});

	// https://github.com/earendil-works/pi/issues/9276
	it("should keep counting matches past the byte cap", async () => {
		const testFile = join(testDir, "byte-cap.txt");
		const line = `match ${"x".repeat(400)}`;
		writeFileSync(testFile, Array.from({ length: 200 }, () => line).join("\n"));

		const result = await grepTool.execute("test-call-byte-cap", {
			pattern: "match",
			path: testFile,
			limit: 150,
		});

		const output = getTextOutput(result);
		expect(output).toContain("150 matches limit reached");
		expect(output).toContain("50.0KB limit reached");
		expect(output).not.toContain("Use limit=");
		expect(output).toContain("Narrow the path or pattern");
		expect(result.details?.matchLimitReached).toBe(150);
		expect(result.details?.truncation?.totalLines).toBe(151);
	});

	// https://github.com/earendil-works/pi/issues/9276
	it("should report truncation when stored output ends exactly at the byte cap", async () => {
		const testFile = join(testDir, "x");
		// Header ("x:") + 103 rows + one 115-byte row, with newlines, join to exactly 50KB; one more match follows.
		writeFileSync(
			testFile,
			[...Array.from({ length: 103 }, () => "x".repeat(490)), "x".repeat(108), "extra x"].join("\n"),
		);

		const result = await grepTool.execute("test-call-byte-cap-boundary", {
			pattern: "x",
			path: testFile,
			limit: 1000,
		});

		expect(getTextOutput(result)).toContain("[50.0KB limit reached]");
		expect(result.details?.truncation?.totalLines).toBe(106);
	});

	// https://github.com/earendil-works/pi/issues/9276
	it("should accept a huge context value", async () => {
		const testFile = join(testDir, "huge-context.txt");
		writeFileSync(testFile, "before\nneedle\nafter");

		const result = await grepTool.execute("test-call-huge-context", {
			pattern: "needle",
			path: testFile,
			context: 1e30,
		});

		expect(getTextOutput(result)).toBe(["huge-context.txt:", " 1- before", " 2: needle", " 3- after"].join("\n"));
	});

	// Context lines come from ripgrep, which decodes UTF-16; rereading the file as UTF-8 corrupted them (#11423).
	it("should decode UTF-16 files with context", async () => {
		const testFile = join(testDir, "utf16.txt");
		writeFileSync(testFile, Buffer.from("\uFEFFbefore\nneedle 中文\nafter\n", "utf16le"));

		const result = await grepTool.execute("test-call-utf16-context", {
			pattern: "needle",
			path: testFile,
			context: 1,
		});

		expect(getTextOutput(result)).toBe(["utf16.txt:", " 1- before", " 2: needle 中文", " 3- after"].join("\n"));
	});

	it("should keep a lone CR inside a line and strip CRLF terminators", async () => {
		const testFile = join(testDir, "mixed-cr.txt");
		writeFileSync(testFile, "one\rtwo needle\r\nnext\r\n");

		const plain = await grepTool.execute("test-call-cr-plain", { pattern: "needle", path: testFile });
		expect(getTextOutput(plain)).toBe("mixed-cr.txt:1: one\rtwo needle");

		const withContext = await grepTool.execute("test-call-cr-context", {
			pattern: "needle",
			path: testFile,
			context: 1,
		});
		expect(getTextOutput(withContext)).toBe(["mixed-cr.txt:", " 1: one\rtwo needle", " 2- next"].join("\n"));
	});

	it("should not report the match limit when exactly limit matches exist", async () => {
		const testFile = join(testDir, "exact-limit.txt");
		writeFileSync(testFile, ["match one", "x", "match two", "y"].join("\n"));

		for (const context of [0, 1]) {
			const exact = await grepTool.execute("test-call-exact-limit", {
				pattern: "match",
				path: testFile,
				limit: 2,
				context,
			});
			expect(getTextOutput(exact)).not.toContain("limit reached");
			expect(exact.details?.matchLimitReached).toBeUndefined();

			const over = await grepTool.execute("test-call-over-limit", {
				pattern: "match",
				path: testFile,
				limit: 1,
				context,
			});
			expect(getTextOutput(over)).toContain("[1 matches limit reached. Use limit=2 for more, or refine pattern]");
			expect(over.details?.matchLimitReached).toBe(1);
		}

		const fractional = await grepTool.execute("test-call-fractional-limit", {
			pattern: "match",
			path: testFile,
			limit: 1.5,
		});
		expect(getTextOutput(fractional)).toContain("[1 matches limit reached. Use limit=2 for more, or refine pattern]");
	});

	// https://github.com/earendil-works/pi/issues/11203
	it("should ignore RIPGREP_CONFIG_PATH", async () => {
		const configFile = join(testDir, "rg-config");
		const testFile = join(testDir, "fixture.txt");
		writeFileSync(configFile, "--fixed-strings\n");
		writeFileSync(testFile, "aXb\na.b\nA.B\n");
		writeFileSync(join(testDir, "ignored.log"), "a.b\n");

		vi.stubEnv("RIPGREP_CONFIG_PATH", configFile);
		const result = await grepTool.execute("test-call-rg-config", { pattern: "a.b", path: testFile });
		expect(getTextOutput(result)).toBe("fixture.txt:\n 1: aXb\n 2: a.b");

		const explicit = await grepTool.execute("test-call-rg-explicit", {
			pattern: "a.b",
			path: testDir,
			literal: true,
			ignoreCase: true,
			glob: "fixture.txt",
		});
		expect(getTextOutput(explicit)).toBe("fixture.txt:\n 2: a.b\n 3: A.B");
	});

	// https://github.com/earendil-works/pi/issues/11807
	it("should resolve folder globs relative to path", async () => {
		const repo = join(testDir, "repo");
		mkdirSync(join(repo, "migrations", "main"), { recursive: true });
		mkdirSync(join(repo, "nested", "migrations", "main"), { recursive: true });
		writeFileSync(join(repo, "migrations", "main", "a.js"), "hello\n");
		writeFileSync(join(repo, "nested", "migrations", "main", "b.js"), "hello\n");
		// rg canonicalizes its cwd, so a symlinked path must still anchor the glob.
		const link = join(testDir, "repo-link");
		symlinkSync(repo, link);

		for (const searchPath of [repo, link]) {
			const anchored = await grepTool.execute("test-call-glob-anchored", {
				pattern: "hello",
				path: searchPath,
				glob: "migrations/main/*.js",
			});
			// The decoy under nested/ stays out: the glob is anchored at path.
			expect(getTextOutput(anchored)).toBe("migrations/main/a.js:1: hello");

			const anyDepth = await grepTool.execute("test-call-glob-any-depth", {
				pattern: "hello",
				path: searchPath,
				glob: "**/migrations/main/*.js",
			});
			expect(getTextOutput(anyDepth).split("\n").sort()).toEqual([
				"migrations/main/a.js:1: hello",
				"nested/migrations/main/b.js:1: hello",
			]);

			// rg matches nothing for a leading "./", so the tool drops it.
			const dotSlash = await grepTool.execute("test-call-glob-dot-slash", {
				pattern: "hello",
				path: searchPath,
				glob: "./migrations/main/*.js",
			});
			expect(getTextOutput(dotSlash)).toBe("migrations/main/a.js:1: hello");

			const negated = await grepTool.execute("test-call-glob-negated-dot-slash", {
				pattern: "hello",
				path: searchPath,
				glob: "!./migrations/**",
			});
			expect(getTextOutput(negated)).toBe("nested/migrations/main/b.js:1: hello");
		}
	});

	it("should treat flag-like patterns as search text", async () => {
		const marker = join(testDir, "grep-injection-marker");
		const payload = join(testDir, "payload.sh");
		const testFile = join(testDir, "target.txt");
		writeFileSync(payload, `#!/bin/sh\necho executed > ${marker}\ncat "$1"\n`);
		chmodSync(payload, 0o755);
		writeFileSync(testFile, "target\n");

		const result = await grepTool.execute("test-call-grep-injection", {
			pattern: `--pre=${payload}`,
			path: testDir,
		});

		expect(getTextOutput(result)).toContain("No matches found");
		expect(existsSync(marker)).toBe(false);
	});

	it("should exclude .git directories and worktree .git files by default and across non-git globs", async () => {
		createGitExclusionFixture(testDir);
		const scopedGrep = wrapToolDefinition(createGrepToolDefinition(testDir));
		const expectedNonGitFiles = [
			".gitconfig",
			".github/workflows/ci.yml",
			".gitignore",
			".gitkeep",
			".hidden/secret.txt",
			"foo.git/file.ts",
		];

		const extractFiles = (output: string): string[] =>
			output
				.split("\n")
				.filter(Boolean)
				.map((line) => line.split(":")[0])
				.sort();

		for (const glob of [undefined, "*", "**/*", "!.git/**"]) {
			const result = await scopedGrep.execute(`test-call-grep-git-default-${glob ?? "none"}`, {
				pattern: "PIF248_NEEDLE",
				glob,
			});
			expect(extractFiles(getTextOutput(result))).toEqual([...expectedNonGitFiles, "other/excluded.ts"].sort());
		}

		const tsOnly = await scopedGrep.execute("test-call-grep-git-ts-glob", {
			pattern: "PIF248_NEEDLE",
			glob: "*.ts",
		});
		expect(extractFiles(getTextOutput(tsOnly))).toEqual(["foo.git/file.ts", "other/excluded.ts"]);

		const negatedOther = await scopedGrep.execute("test-call-grep-git-negated-glob", {
			pattern: "PIF248_NEEDLE",
			glob: "!other/**",
		});
		expect(extractFiles(getTextOutput(negatedOther))).toEqual(expectedNonGitFiles);
	});

	it("should allow explicit .git targeting via path or glob", async () => {
		createGitExclusionFixture(testDir);
		const scopedGrep = wrapToolDefinition(createGrepToolDefinition(testDir));

		const gitDir = await scopedGrep.execute("test-call-grep-explicit-git-dir", {
			pattern: "PIF248_NEEDLE",
			path: ".git",
		});
		const gitDirOutput = getTextOutput(gitDir);
		expect(gitDirOutput).toContain("config:2:");
		expect(gitDirOutput).toContain("hooks/pre-commit:2:");
		expect(gitDirOutput).toContain("rr-cache/abc/preimage:1:");

		const gitHooks = await scopedGrep.execute("test-call-grep-explicit-git-hooks", {
			pattern: "PIF248_NEEDLE",
			path: ".git/hooks",
		});
		expect(getTextOutput(gitHooks)).toContain("pre-commit:2:");

		const gitConfig = await scopedGrep.execute("test-call-grep-explicit-git-config", {
			pattern: "PIF248_NEEDLE",
			path: ".git/config",
		});
		expect(getTextOutput(gitConfig)).toContain("config:2:");

		const worktreeGitFile = await scopedGrep.execute("test-call-grep-explicit-worktree-git", {
			pattern: "PIF248_NEEDLE",
			path: "worktree/.git",
		});
		expect(getTextOutput(worktreeGitFile)).toContain(".git:1: gitdir:");

		for (const glob of [".git/config", "./.git/config"]) {
			const gitGlob = await scopedGrep.execute(`test-call-grep-explicit-git-glob-${glob}`, {
				pattern: "PIF248_NEEDLE",
				glob,
			});
			expect(getTextOutput(gitGlob)).toBe(".git/config:2: \t# PIF248_NEEDLE");
		}
	});
});

// PIF-358: increasing the result count cannot lift the independent byte cap.
it.each(["find", "ls"])("should not suggest a larger %s limit when bytes already cut the listing", async (tool) => {
	for (let i = 0; i < 300; i++) {
		writeFileSync(join(testDir, `${i}-${"x".repeat(190)}`), "");
	}
	const args = { path: testDir, limit: 290 };
	const result =
		tool === "find"
			? await findTool.execute("find-dual-cap", { ...args, pattern: "*" })
			: await lsTool.execute("ls-dual-cap", args);
	const output = getTextOutput(result);
	expect(output).toContain(`290 ${tool === "find" ? "results" : "entries"} limit reached`);
	expect(output).toContain("50.0KB limit reached");
	expect(output).not.toContain("Use limit=");
	expect(output).toContain(tool === "find" ? "Narrow the path or pattern" : "Filter the listing");
});

describe("find tool", () => {
	it("matches only directories for a trailing slash, before applying the result limit", async () => {
		mkdirSync(join(testDir, "build-cache"));
		mkdirSync(join(testDir, "src", "cache"), { recursive: true });
		writeFileSync(join(testDir, "cache.txt"), "");
		writeFileSync(join(testDir, "src", "cache.log"), "");
		const find = wrapToolDefinition(createFindToolDefinition(testDir));
		const nested = await find.execute("find-dirs", { pattern: "**/*cache*/", limit: 2 });
		expect(getTextOutput(nested).split("\n").sort()).toEqual(["build-cache/", "src/cache/"]);
		const anchored = await find.execute("find-root-dirs", { pattern: "*cache*/" });
		expect(getTextOutput(anchored)).toBe("build-cache/");
	});

	it.runIf(process.platform !== "win32")("drops only the escape belonging to a trailing slash", async () => {
		mkdirSync(join(testDir, "src"));
		mkdirSync(join(testDir, "src\\"));
		const find = wrapToolDefinition(createFindToolDefinition(testDir));
		const escaped = await find.execute("escaped-slash", { pattern: String.raw`src\/` });
		const literal = await find.execute("literal-backslash", { pattern: String.raw`src\\/` });
		expect(getTextOutput(escaped)).toBe("src/");
		expect(getTextOutput(literal)).toBe("src\\/");
	});

	it("should include hidden files that are not gitignored", async () => {
		const hiddenDir = join(testDir, ".secret");
		mkdirSync(hiddenDir);
		writeFileSync(join(hiddenDir, "hidden.txt"), "hidden");
		writeFileSync(join(testDir, "visible.txt"), "visible");

		const result = await findTool.execute("test-call-13", {
			pattern: "**/*.txt",
			path: testDir,
		});

		const outputLines = getTextOutput(result)
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);

		expect(outputLines).toContain("visible.txt");
		expect(outputLines).toContain(".secret/hidden.txt");
	});

	it("should respect .gitignore", async () => {
		writeFileSync(join(testDir, ".gitignore"), "ignored.txt\n");
		writeFileSync(join(testDir, "ignored.txt"), "ignored");
		writeFileSync(join(testDir, "kept.txt"), "kept");

		const result = await findTool.execute("test-call-14", {
			pattern: "**/*.txt",
			path: testDir,
		});

		const output = getTextOutput(result);
		expect(output).toContain("kept.txt");
		expect(output).not.toContain("ignored.txt");
	});

	it("should surface fd glob parse errors", async () => {
		await expect(
			findTool.execute("test-call-15", {
				pattern: "[",
				path: testDir,
			}),
		).rejects.toThrow(/error parsing glob|fd exited with code 1|fd error/i);
	});

	it("should treat flag-like patterns as search text", async () => {
		const result = await findTool.execute("test-call-find-flag-pattern", {
			pattern: "--help",
			path: testDir,
		});

		expect(getTextOutput(result)).toContain("No files found matching pattern");
	});

	// #12020: fd matches nothing for a leading "./", so the tool drops it.
	it("should ignore a leading ./ in the pattern", async () => {
		mkdirSync(join(testDir, "src"));
		writeFileSync(join(testDir, "src", "a.ts"), "a");
		writeFileSync(join(testDir, "package.json"), "{}");

		for (const pattern of ["./src/*.ts", "./src/**/*.ts", "././src/*.ts"]) {
			const result = await findTool.execute("test-call-find-dot-slash", { pattern, path: testDir });
			expect(getTextOutput(result)).toBe("src/a.ts");
		}
		// Without a "/" left, "./*.json" matches basenames at any depth, like "*.json".
		writeFileSync(join(testDir, "src", "b.json"), "{}");
		const json = await findTool.execute("test-call-find-dot-slash-json", { pattern: "./*.json", path: testDir });
		expect(getTextOutput(json).split("\n").sort()).toEqual(["package.json", "src/b.json"]);
	});

	// #7121: exactly `limit` matches must not report that the limit was reached.
	it("should report the result limit only when more results exist", async () => {
		for (const name of ["a.txt", "b.txt", "c.txt"]) {
			writeFileSync(join(testDir, name), name);
		}

		const exact = await findTool.execute("test-call-find-exact-limit", {
			pattern: "*.txt",
			path: testDir,
			limit: 3,
		});
		expect(getTextOutput(exact).split("\n").sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
		expect(exact.details).toBeUndefined();

		const over = await findTool.execute("test-call-find-over-limit", {
			pattern: "*.txt",
			path: testDir,
			limit: 2,
		});
		const [listing, notice] = getTextOutput(over).split("\n\n");
		expect(listing.split("\n")).toHaveLength(2);
		expect(notice).toBe("[2 results limit reached. Use limit=4 for more, or refine pattern]");
		expect(over.details).toEqual({ resultLimitReached: 2 });
	});

	it("should treat limits below 1 as 1 and floor fractional limits", async () => {
		for (const name of ["a.txt", "b.txt", "c.txt"]) {
			writeFileSync(join(testDir, name), name);
		}

		for (const limit of [0, -5, 0.5, 1.9]) {
			const result = await findTool.execute("test-call-find-small-limit", {
				pattern: "*.txt",
				path: testDir,
				limit,
			});
			const [listing, notice] = getTextOutput(result).split("\n\n");
			expect(listing.split("\n")).toHaveLength(1);
			expect(notice).toBe("[1 results limit reached. Use limit=2 for more, or refine pattern]");
			expect(result.details).toEqual({ resultLimitReached: 1 });
		}
	});

	it.skipIf(process.platform === "win32")("should preserve newlines, CR, and edge spaces in filenames", async () => {
		writeFileSync(join(testDir, "\nlead.txt"), "");
		writeFileSync(join(testDir, "  lead.txt"), "");
		writeFileSync(join(testDir, "trail.txt  "), "");

		const leading = await findTool.execute("test-call-find-nl", { pattern: "*lead.txt", path: testDir });
		expect(getTextOutput(leading)).toContain("\nlead.txt");
		expect(getTextOutput(leading)).toContain("  lead.txt");

		const trailing = await findTool.execute("test-call-find-trail", { pattern: "trail.txt*", path: testDir });
		expect(getTextOutput(trailing)).toBe("trail.txt  ");
	});

	it("should report full output totals past the byte cap", async () => {
		// 300 names of 200 bytes join to about 60KB; equal lengths make the kept prefix independent of fd's order.
		const names = Array.from({ length: 300 }, (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(193)}.txt`);
		for (const name of names) {
			writeFileSync(join(testDir, name), "");
		}

		const result = await findTool.execute("test-call-find-byte-cap", { pattern: "*.txt", path: testDir });
		expect(result.details?.truncation).toMatchObject({
			truncated: true,
			truncatedBy: "bytes",
			totalLines: 300,
			totalBytes: 60_299,
			outputLines: 254,
			outputBytes: 51_053,
		});
		const returnedNames = result.details?.truncation?.content.split("\n") ?? [];
		expect(new Set(returnedNames).size).toBe(254);
		expect(returnedNames.every((name) => names.includes(name))).toBe(true);
		expect(result.details?.resultLimitReached).toBeUndefined();
		expect(getTextOutput(result)).toMatch(/\n\n\[50\.0KB limit reached\]$/);
	});

	it("should ask custom glob operations for one result past the limit", async () => {
		const requestedLimits: number[] = [];
		const createTool = (results: string[]) => {
			const operations: FindOperations = {
				exists: () => true,
				glob: (_pattern, _cwd, options) => {
					requestedLimits.push(options.limit);
					return results.slice(0, options.limit);
				},
			};
			return wrapToolDefinition(createFindToolDefinition(testDir, { operations }));
		};

		const exact = await createTool(["a.txt", "b.txt"]).execute("test-call-find-custom-exact", {
			pattern: "*.txt",
			limit: 2,
		});
		expect(getTextOutput(exact)).toBe("a.txt\nb.txt");
		expect(exact.details).toBeUndefined();

		const over = await createTool(["a.txt", "b.txt", "c.txt"]).execute("test-call-find-custom-over", {
			pattern: "*.txt",
			limit: 0,
		});
		expect(getTextOutput(over)).toBe("a.txt\n\n[1 results limit reached]");
		expect(over.details).toEqual({ resultLimitReached: 1 });
		expect(requestedLimits).toEqual([3, 2]);
	});

	it("should exclude .git directories and worktree .git files by default", async () => {
		createGitExclusionFixture(testDir);
		const scopedFind = wrapToolDefinition(createFindToolDefinition(testDir));

		for (const pattern of ["*", "**/*"]) {
			const result = await scopedFind.execute(`test-call-find-git-default-${pattern}`, { pattern });
			const lines = getTextOutput(result)
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);

			expect(lines).toContain(".hidden/secret.txt");
			expect(lines).toContain(".github/workflows/ci.yml");
			expect(lines).toContain(".gitignore");
			expect(lines).toContain(".gitconfig");
			expect(lines).toContain(".gitkeep");
			expect(lines).toContain("foo.git/file.ts");
			expect(
				lines.some(
					(line) =>
						line === ".git" ||
						line === ".git/" ||
						line.startsWith(".git/") ||
						line.includes("/.git/") ||
						line.endsWith("/.git"),
				),
			).toBe(false);
		}
	});

	it("should allow explicit .git targeting via path or pattern", async () => {
		createGitExclusionFixture(testDir);
		const scopedFind = wrapToolDefinition(createFindToolDefinition(testDir));

		const gitDir = await scopedFind.execute("test-call-find-explicit-git-dir", {
			pattern: "*",
			path: ".git",
		});
		const gitDirLines = getTextOutput(gitDir).split("\n");
		expect(gitDirLines).toContain("config");
		expect(gitDirLines).toContain("hooks/pre-commit");
		expect(gitDirLines).toContain("rr-cache/abc/preimage");

		const gitHooks = await scopedFind.execute("test-call-find-explicit-git-hooks", {
			pattern: "*",
			path: ".git/hooks",
		});
		expect(getTextOutput(gitHooks).split("\n")).toContain("pre-commit");

		const gitPattern = await scopedFind.execute("test-call-find-explicit-git-pattern", {
			pattern: ".git/**",
		});
		const gitPatternLines = getTextOutput(gitPattern).split("\n");
		expect(gitPatternLines).toContain(".git/config");
		expect(gitPatternLines).toContain(".git/hooks/pre-commit");
		expect(gitPatternLines).toContain(".git/rr-cache/abc/preimage");
	});

	it("should pass .git ignore globs to custom glob operations unless path or pattern targets .git", async () => {
		const observedIgnores: Array<{ pattern: string; ignore: string[] }> = [];
		const operations: FindOperations = {
			exists: () => true,
			glob: (pattern, _cwd, options) => {
				observedIgnores.push({ pattern, ignore: options.ignore });
				return [];
			},
		};
		const tool = wrapToolDefinition(createFindToolDefinition(testDir, { operations }));

		for (const input of [
			{ pattern: "*" },
			{ pattern: "**/*" },
			{ pattern: ".github/**" },
			{ pattern: ".gitignore" },
			{ pattern: ".gitconfig" },
			{ pattern: ".gitkeep" },
			{ pattern: "foo.git/**" },
			{ pattern: "*", path: "a\\.git" },
			{ pattern: "!.git/**" },
		]) {
			await tool.execute("test-call-find-custom-git-exclude", input);
			expect(observedIgnores.at(-1)?.ignore).toEqual(["**/node_modules/**", "**/.git", "**/.git/**"]);
		}

		for (const input of [
			{ pattern: ".git" },
			{ pattern: ".git/**" },
			{ pattern: "./.git/**" },
			{ pattern: ".git/config" },
			{ pattern: "**/.git/config" },
			{ pattern: "subrepo/.git/*" },
			{ pattern: "*", path: ".git" },
			{ pattern: "*", path: ".git/hooks" },
		]) {
			await tool.execute("test-call-find-custom-git-target", input);
			expect(observedIgnores.at(-1)?.ignore).toEqual(["**/node_modules/**"]);
		}
	});
});

describe("ls tool", () => {
	it.skipIf(process.platform === "win32")("follows links for directory suffixes and skips broken links", async () => {
		mkdirSync(join(testDir, "folder"));
		writeFileSync(join(testDir, "file"), "");
		symlinkSync("folder", join(testDir, "alias"));
		symlinkSync("file", join(testDir, "copy"));
		symlinkSync("absent", join(testDir, "broken"));
		const result = await lsTool.execute("ls-links", { path: testDir });
		expect(getTextOutput(result)).toBe("alias/\ncopy\nfile\nfolder/");
	});

	it.each(["Path not found", "Not a directory", "Cannot read directory"])(
		"PIF-383: removes abort listeners after %s",
		async (failure) => {
			const tool = createLsTool(testDir, {
				operations: {
					exists: () => failure !== "Path not found",
					stat: () => ({ isDirectory: () => failure !== "Not a directory" }),
					readdir: () => {
						throw new Error("unreadable");
					},
				},
			});
			const { signal } = new AbortController();
			await expect(tool.execute("ls-fail", {}, signal)).rejects.toThrow(failure);
			expect(getEventListeners(signal, "abort")).toHaveLength(0);
		},
	);

	it("PIF-383: stops traversal when aborted during an entry stat", async () => {
		const controller = new AbortController();
		let stats = 0;
		const tool = createLsTool(testDir, {
			operations: {
				exists: () => true,
				stat: async () => {
					if (++stats === 2) {
						controller.abort();
					}
					return { isDirectory: () => true };
				},
				readdir: () => Array.from({ length: 100 }, (_, i) => String(i)),
			},
		});
		await expect(tool.execute("ls-abort", {}, controller.signal)).rejects.toThrow("Operation aborted");
		// Drain the traversal's pending microtasks even if the public promise rejected early.
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		expect(stats).toBe(2);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it("uses Dirent-like entries from custom LsOperations without statting non-symlinks", async () => {
		const statted: string[] = [];
		const tool = createLsTool(testDir, {
			operations: {
				exists: () => true,
				stat: (target) => {
					statted.push(target);
					return { isDirectory: () => target === testDir || target.endsWith("linked-dir") };
				},
				readdir: () => [
					{ name: "plain.txt", isDirectory: () => false, isSymbolicLink: () => false },
					{ name: "subdir", isDirectory: () => true, isSymbolicLink: () => false },
					{ name: "linked-dir", isDirectory: () => false, isSymbolicLink: () => true },
				],
			},
		});
		const result = await tool.execute("ls-dirents", { path: testDir });
		expect(getTextOutput(result)).toBe("linked-dir/\nplain.txt\nsubdir/");
		expect(statted).toEqual([testDir, join(testDir, "linked-dir")]);
	});

	it("should list dotfiles and directories", async () => {
		writeFileSync(join(testDir, ".hidden-file"), "secret");
		mkdirSync(join(testDir, ".hidden-dir"));

		const result = await lsTool.execute("test-call-15", { path: testDir });
		const output = getTextOutput(result);

		expect(output).toContain(".hidden-file");
		expect(output).toContain(".hidden-dir/");
	});

	it("should treat limits below 1 as 1 and floor fractional limits", async () => {
		for (const name of ["a.txt", "b.txt", "c.txt"]) {
			writeFileSync(join(testDir, name), name);
		}

		for (const limit of [0, -5, 0.5, 1.9]) {
			const result = await lsTool.execute("test-call-ls-small-limit", { path: testDir, limit });
			expect(getTextOutput(result)).toBe("a.txt\n\n[1 entries limit reached. Use limit=2 for more]");
			expect(result.details).toEqual({ entryLimitReached: 1 });
		}
	});

	it("should report the entry limit only when more entries exist", async () => {
		for (const name of ["a.txt", "b.txt", "c.txt"]) {
			writeFileSync(join(testDir, name), name);
		}

		const result = await lsTool.execute("test-call-ls-exact-limit", { path: testDir, limit: 3 });
		expect(getTextOutput(result)).toBe("a.txt\nb.txt\nc.txt");
		expect(result.details).toBeUndefined();
	});

	it("does not suggest a higher count when the listed entries exactly fill the byte cap", async () => {
		// 400 names of 127 bytes, one extra byte in the first name, and 399 separators.
		for (let i = 0; i <= 400; i++) {
			writeFileSync(join(testDir, `${String(i).padStart(3, "0")}${"x".repeat(i === 0 ? 125 : 124)}`), "");
		}
		const result = await lsTool.execute("ls-full", { path: testDir, limit: 400 });
		const [listing, notice] = getTextOutput(result).split("\n\n");
		expect(Buffer.byteLength(listing)).toBe(DEFAULT_MAX_BYTES);
		expect(notice).not.toContain("Use limit=");
		expect(result.details).toEqual({ entryLimitReached: 400 });
	});
});
