import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createGrepTool } from "../src/core/tools/grep.ts";
import { DEFAULT_MAX_BYTES } from "../src/core/tools/truncate.ts";
import type { GrepOperations } from "../src/index.ts";
import * as toolsManager from "../src/utils/tools-manager.ts";

const expectedContent = [{ type: "text", text: "file.txt:\n 1- before\n 2: needle\n 3- after" }];
const expectedFlat = "file.txt-1- before\nfile.txt:2: needle\nfile.txt-3- after";

describe("PIF-401: grep respects .gitignore outside repositories", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-grep-archive-"));
	const grep = createGrepTool(cwd);
	afterAll(() => rmSync(cwd, { recursive: true, force: true }));

	mkdirSync(join(cwd, "src"));
	mkdirSync(join(cwd, "build"));
	writeFileSync(join(cwd, ".gitignore"), "/build/\n");
	writeFileSync(join(cwd, "src/main.ts"), "needle current\n");
	writeFileSync(join(cwd, "build/main.ts"), "needle stale\n");

	it.each([undefined, "{src,build}/**/*.ts"])("skips ignored copies with glob %s", async (glob) => {
		const result = await grep.execute("grep", { pattern: "needle", glob });
		expect(result.structuredContent).toBe("src/main.ts:1: needle current");
	});

	it("still searches an explicitly named ignored file", async () => {
		const result = await grep.execute("grep", { path: "build/main.ts", pattern: "needle" });
		expect(result.structuredContent).toBe("main.ts:1: needle stale");
	});

	it("stops parent ignore rules at nested repositories when searching from a repo subdirectory", async () => {
		mkdirSync(join(cwd, "repo/.git"), { recursive: true });
		mkdirSync(join(cwd, "repo/packages/nested/.git"), { recursive: true });
		writeFileSync(join(cwd, "repo/.gitignore"), "local.ts\n");
		writeFileSync(join(cwd, "repo/packages/local.ts"), "repo ignored\n");
		writeFileSync(join(cwd, "repo/packages/nested/local.ts"), "repo tracked\n");
		symlinkSync(join(cwd, "repo/packages"), join(cwd, "alias"), "junction");
		for (const path of ["repo/packages", "alias"]) {
			const result = await grep.execute("grep", { path, pattern: "repo" });
			expect(result.structuredContent).toBe("nested/local.ts:1: repo tracked");
		}
	});
});

describe("PIF-386: non-UTF-8 paths in grep listings", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-grep-encoding-"));
	const grep = createGrepTool(cwd);
	afterAll(() => rmSync(cwd, { recursive: true, force: true }));
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("only rejects invalid names selected by the glob on a byte-preserving filesystem", async ({ skip }) => {
		const dir = mkdtempSync(join(cwd, "real-"));
		const invalid = (folder: string) =>
			Buffer.concat([Buffer.from(join(dir, folder, "/")), Buffer.from([0xff]), Buffer.from(".ts")]);
		mkdirSync(join(dir, "src"));
		mkdirSync(join(dir, "other"));
		try {
			writeFileSync(invalid("other"), "unrelated\n");
		} catch (error) {
			if (error instanceof Error && "code" in error && (error.code === "EILSEQ" || error.code === "EINVAL")) {
				return skip("Filesystem rejects non-UTF-8 filenames");
			}
			throw error;
		}
		writeFileSync(join(dir, "src/foo.ts"), "needle\n");
		const search = (glob: string) => grep.execute("grep", { path: dir, pattern: "needle", glob });
		expect((await search("{src,test}/**")).content).toEqual([{ type: "text", text: "src/foo.ts:1: needle" }]);
		writeFileSync(invalid("src"), "needle\n");
		expect((await search("{src,test}/foo.ts")).content).toEqual([{ type: "text", text: "src/foo.ts:1: needle" }]);
		await expect(search("{src,test}/*.ts")).rejects.toThrow(/non-UTF-8.*omit.*glob/i);
	});

	// Exercise raw listing bytes even on filesystems such as APFS that cannot store the invalid name.
	it.each(["src", "other"])("does not alias a raw byte in %s to a real replacement character", async (folder) => {
		const dir = mkdtempSync(join(cwd, "shim-"));
		mkdirSync(join(dir, "src"));
		mkdirSync(join(dir, "bin"));
		writeFileSync(join(dir, "src/\ufffd.ts"), "needle\n");
		const shell = process.platform === "android" ? "/system/bin/sh" : "/bin/sh";
		writeFileSync(
			join(dir, "bin/rg"),
			`#!${shell}
case " $* " in
  *" --files "*) printf './${folder}/\\377.ts\\000./src/\ufffd.ts\\000' ;;
  *) exec rg "$@" ;;
esac
`,
			{ mode: 0o755 },
		);
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const search = grep.execute("grep", { path: dir, pattern: "needle", glob: "{src,test}/**" });
		if (folder === "src") {
			await expect(search).rejects.toThrow(/non-UTF-8.*omit.*glob/i);
			expect(launches).toHaveBeenCalledOnce();
			expect(launches.mock.calls[0][1]).toContain("--files");
		} else {
			expect((await search).content).toEqual([{ type: "text", text: "src/\ufffd.ts:1: needle" }]);
		}
	});
});

describe("PIF-386: filter paths before searching contents", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-grep-paths-"));
	const grep = createGrepTool(cwd);
	afterAll(() => rmSync(cwd, { recursive: true, force: true }));
	afterEach(() => vi.restoreAllMocks());

	it.each(["src/**", "src/**/*.ts", "src/*", "src/a.ts", "many/*.ts", "{src,test}/**/*.ts"])(
		"never opens ignored or out-of-scope files with %s",
		async (glob) => {
			const dir = mkdtempSync(join(cwd, "scope-"));
			const folder = glob.startsWith("many") ? "many" : "src";
			mkdirSync(join(dir, ".git"));
			mkdirSync(join(dir, folder));
			writeFileSync(join(dir, ".gitignore"), `${folder}/ignored.ts\n`);
			writeFileSync(join(dir, folder, "a.ts"), "needle\n");
			const ignored = join(dir, folder, "ignored.ts");
			writeFileSync(ignored, "needle\n");
			// A literal backslash in a POSIX filename is not a directory boundary.
			if (process.platform !== "win32") writeFileSync(join(dir, `${folder}\\decoy.ts`), "needle\n");
			const other = join(dir, "unrelated.ts");
			writeFileSync(other, "needle\n");
			chmodSync(other, 0);
			chmodSync(ignored, 0);
			// Observe actual launches as well: root can read files even with mode 000.
			const launches = vi.spyOn(toolsManager, "spawnSearchTool");
			try {
				const result = await grep.execute("grep", { path: dir, glob, pattern: "needle" });
				expect(result.content).toEqual([{ type: "text", text: `${folder}/a.ts:1: needle` }]);
				expect(result.structuredContent).toBe(`${folder}/a.ts:1: needle`);
				const args = launches.mock.calls.at(-1)![1];
				expect(args).toContain("--json");
				if (glob.startsWith("{")) {
					expect(launches).toHaveBeenCalledTimes(2);
					expect(launches.mock.calls[0][1]).toContain("--files");
					expect(args.slice(args.indexOf("--") + 1)).toEqual([expect.stringMatching(/^(?:\.\/)?src\/a\.ts$/)]);
				} else {
					expect(launches).toHaveBeenCalledOnce();
					expect(args).toContainEqual(expect.stringMatching(/^!\/\{/));
					expect(args.slice(args.indexOf("--") + 1)).toEqual(["."]);
				}
			} finally {
				chmodSync(other, 0o600);
				chmodSync(ignored, 0o600);
			}
		},
	);

	it("does not launch a content search for an empty selection", async () => {
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const result = await grep.execute("grep", { glob: "absent/**", pattern: "needle" });
		expect(result.content).toEqual([{ type: "text", text: "No matches found" }]);
		expect(launches).toHaveBeenCalledOnce();
		expect(launches.mock.calls[0][1]).toContain("--files");
	});

	it("prunes the safe prefix even when the remainder needs a listing", async () => {
		const dir = mkdtempSync(join(cwd, "nested-"));
		mkdirSync(join(dir, "root/src/lib"), { recursive: true });
		writeFileSync(join(dir, "root/src/lib/x.ts"), "needle\n");
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const result = await grep.execute("grep", { path: dir, glob: "root/src/{lib,test}/*.ts", pattern: "needle" });
		expect(result.structuredContent).toBe("root/src/lib/x.ts:1: needle");
		expect(launches).toHaveBeenCalledTimes(2);
		const listing = launches.mock.calls[0][1];
		expect(listing).toContain("--files");
		expect(listing).toContainEqual(expect.stringMatching(/^!\/\{/));
		expect(listing).toContainEqual(expect.stringMatching(/^!\/root\/\{/));
	});

	it("keeps the exact directory depth, case, and ignore rules for nested prefixes", async () => {
		const dir = mkdtempSync(join(cwd, "depth-"));
		mkdirSync(join(dir, ".git"));
		mkdirSync(join(dir, "pkg/src/deep"), { recursive: true });
		mkdirSync(join(dir, "pkg/ignored"));
		writeFileSync(join(dir, ".gitignore"), "pkg/ignored/\n");
		for (const path of ["pkg/src/!foo.ts", "pkg/src/deep/bar.ts", "pkg/ignored/a.ts", "pkg/src.ts"]) {
			writeFileSync(join(dir, path), "needle\n");
		}
		const search = async (glob: string) =>
			(await grep.execute("grep", { path: dir, glob, pattern: "needle" })).structuredContent;
		expect(await search("pkg/src/*")).toBe("pkg/src/!foo.ts:1: needle");
		expect(await search("pkg/src/*.ts")).toBe("pkg/src/!foo.ts:1: needle");
		expect(await search("pkg/SRC/**/*.ts")).toBe("No matches found");
		expect(await search("pkg/ignored/**")).toBe("No matches found");
	});

	it.skipIf(process.platform === "win32")("falls back when the prefix names a file or a symlink", async () => {
		const dir = mkdtempSync(join(cwd, "prefix-"));
		mkdirSync(join(dir, "actual/src"), { recursive: true });
		writeFileSync(join(dir, "actual/src/a.ts"), "needle\n");
		writeFileSync(join(dir, "file"), "needle\n");
		symlinkSync("actual", join(dir, "link"));
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		for (const glob of ["file/**", "link/src/**"]) {
			const result = await grep.execute("grep", { path: dir, glob, pattern: "needle" });
			expect(result.structuredContent).toBe("No matches found");
			expect(launches).toHaveBeenCalledOnce();
			expect(launches.mock.calls[0][1]).toContain("--files");
			launches.mockClear();
		}
	});

	it("keeps basename, negative, and explicit-file filters single-pass", async () => {
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const path = join(cwd, "single.ts");
		writeFileSync(path, "single-pass\n");
		const filters = [undefined, "*.ts", "*.{ts,js}", "**/*.ts", "!dist/**"];
		for (const glob of filters) {
			const result = await grep.execute("grep", { pattern: "single-pass", glob });
			expect(result.structuredContent).toBe("single.ts:1: single-pass");
		}
		const file = await grep.execute("grep", { pattern: "single-pass", path, glob: "absent/**" });
		expect(file.content).toEqual([{ type: "text", text: "single.ts:1: single-pass" }]);
		expect(launches).toHaveBeenCalledTimes(filters.length + 1);
		for (const [, args] of launches.mock.calls) expect(args).toContain("--json");
	});

	it("preserves a single path with a newline and leading dashes and treats the pattern as text", async () => {
		const file = "-dir/-two\nlines.txt";
		mkdirSync(join(cwd, "-dir"));
		writeFileSync(join(cwd, file), "before\n--hidden\nafter\n");
		const result = await grep.execute("grep", { glob: "-dir/**", pattern: "--hidden", context: 1 });
		expect(result.content).toEqual([{ type: "text", text: `${file}:\n 1- before\n 2: --hidden\n 3- after` }]);
		expect(result.structuredContent).toBe(`${file}-1- before\n${file}:2: --hidden\n${file}-3- after`);
	});

	it("shares context and the global match limit across bounded batches", async () => {
		mkdirSync(join(cwd, "many"));
		for (let i = 0; i < 525; i++) writeFileSync(join(cwd, `many/${i}.ts`), "a\nhit\nb\n");
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const result = await grep.execute("grep", { glob: "{many,other}/*.ts", pattern: "hit", context: 1, limit: 513 });
		expect(launches.mock.calls.filter(([, args]) => args.includes("--json")).length).toBeGreaterThan(1);
		expect(result.details?.matchLimitReached).toBe(513);
		const [block] = result.content;
		const rows = block.type === "text" ? block.text.split("\n\n")[0].split("\n") : [];
		expect(rows).toHaveLength(513 * 4);
		const files = new Set<string>();
		const flat: string[] = [];
		for (let i = 0; i < rows.length; i += 4) {
			const name = rows[i].slice(0, -1);
			files.add(name);
			expect(rows.slice(i, i + 4)).toEqual([`${name}:`, " 1- a", " 2: hit", " 3- b"]);
			flat.push(`${name}-1- a`, `${name}:2: hit`, `${name}-3- b`);
		}
		expect(files.size).toBe(513);
		expect(result.structuredContent).toBe(
			`${flat.join("\n")}\n\n[513 matches limit reached. Use limit=1026 for more, or refine pattern]`,
		);
	});

	it("bounds multibyte path arguments and stops listing once a batch proves truncation", async () => {
		mkdirSync(join(cwd, "long"));
		const prefix = "文".repeat(70);
		for (let i = 0; i < 360; i++) writeFileSync(join(cwd, `long/${prefix}${i}.ts`), "hit\n");
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const options = { pattern: "hit", glob: "{long,other}/*.ts" };
		const all = await grep.execute("grep", { ...options, limit: 360 });
		expect(all.details?.truncation?.totalLines).toBe(360);
		expect(all.details?.matchLimitReached).toBeUndefined();
		const searches = launches.mock.calls.filter(([, args]) => args.includes("--json"));
		expect(searches.length).toBeGreaterThan(1);
		for (const [, args] of searches) {
			const files = args.slice(args.indexOf("--") + 1);
			expect(files.reduce((size, file) => size + Buffer.byteLength(file) + 1, 0)).toBeLessThanOrEqual(64 * 1024);
		}
		launches.mockClear();
		const { signal } = new AbortController();
		const limited = await grep.execute("grep", { ...options, limit: 1 }, signal);
		expect(limited.details?.matchLimitReached).toBe(1);
		expect(launches).toHaveBeenCalledTimes(2);
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
	});

	it.each(["--files", "--json"])("stops both stages when cancelled during %s", async (stage) => {
		const controller = new AbortController();
		const spawn = toolsManager.spawnSearchTool;
		const launches = vi.spyOn(toolsManager, "spawnSearchTool").mockImplementation(async (...args) => {
			const child = await spawn(...args);
			if (args[1].includes(stage)) controller.abort();
			return child;
		});
		const dir = `abort-${stage}`;
		mkdirSync(join(cwd, dir));
		// More than one batch so the listing stays suspended during the first content search.
		for (let i = 0; i < 520; i++) writeFileSync(join(cwd, dir, `${i}.ts`), "hit\n");
		await expect(
			grep.execute("grep", { glob: `{${dir},other}/**`, pattern: "hit" }, controller.signal),
		).rejects.toThrow("Operation aborted");
		expect(launches).toHaveBeenCalledTimes(stage === "--files" ? 1 : 2);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});
});

describe("grouped output and path-glob edge cases", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-grep-grouped-"));
	const grep = createGrepTool(cwd);
	const path = "12066-file.txt";
	const file = join(cwd, path);
	afterAll(() => rmSync(cwd, { recursive: true, force: true }));
	afterEach(() => vi.restoreAllMocks());

	it("returns inline single hits, grouped runs, and flat structuredContent", async () => {
		writeFileSync(file, "first\nNeedle [x]\nlast\n");
		expect(grep.outputSchema).toMatchObject({ type: "string" });
		const single = await grep.execute("grep", { path, pattern: "Needle" });
		expect(single.content).toEqual([{ type: "text", text: `${path}:2: Needle [x]` }]);
		expect(single.structuredContent).toBe(`${path}:2: Needle [x]`);
		const miss = await grep.execute("grep", { path, pattern: "missing" });
		expect(miss.structuredContent).toBe("No matches found");
	});

	it.each([3, 7])("keeps rows and flat output aligned with %i bytes left for another run", async (room) => {
		const dir = mkdtempSync(join(cwd, "cap-"));
		// Whichever file rg visits first, leave room for only a header, or for one inline row.
		const lines = ["x", ...Array<string>(103).fill("x".repeat(490))];
		const grouped = (name: string) => [`${name}:`, ...lines.map((line, i) => ` ${i + 1}: ${line}`)].join("\n");
		const padding = DEFAULT_MAX_BYTES - room - Buffer.byteLength(`${grouped("a")}\n 105: `);
		lines.push("x".repeat(padding));
		for (const name of ["a", "b"]) writeFileSync(join(dir, name), lines.join("\n"));
		const result = await grep.execute("grep", { path: dir, pattern: "x", limit: 300 });
		const page = result.details?.truncation;
		const first = page?.content[0];
		const second = first === "a" ? "b" : "a";
		const extra = room === 7 ? `\n${second}:1: x` : "";
		const body = grouped(first) + extra;
		const flat = lines.map((line, i) => `${first}:${i + 1}: ${line}`).join("\n") + extra;
		expect(page).toMatchObject({
			content: body,
			truncated: true,
			truncatedBy: "bytes",
			totalLines: 212,
			totalBytes: Buffer.byteLength(`${grouped("a")}\n${grouped("b")}`),
			outputLines: body.split("\n").length,
			outputBytes: Buffer.byteLength(body),
		});
		expect(result.content).toEqual([{ type: "text", text: `${body}\n\n[50.0KB limit reached]` }]);
		expect(result.structuredContent).toBe(`${flat}\n\n[50.0KB limit reached]`);
	});

	it("matches binary files and character-level ? globs under anchored path globs", async () => {
		const dir = mkdtempSync(join(cwd, "glob-edge-"));
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "bin.ts"), "needle\n\0\nneedle\n");
		writeFileSync(join(dir, "src", "Ω.ts"), "needle\n");
		writeFileSync(join(dir, "src", "ab.ts"), "needle\n");

		for (const glob of ["src/*.ts", "src/**", "src/**/*.ts", "src/bin.ts"]) {
			const res = await grep.execute("grep", { path: dir, pattern: "needle", glob });
			expect(res.structuredContent).toContain("src/bin.ts:1: needle");
			expect(res.structuredContent).toContain("src/bin.ts:4: needle");
		}
		const qRes = await grep.execute("grep", { path: dir, pattern: "needle", glob: "src/??.ts" });
		expect(qRes.structuredContent).toBe("src/ab.ts:1: needle");
	});

	it.each(["src/**/*.ts", "src/?.ts", "src/[ab].ts", "{src,test}"])(
		"appends a glob parameter hint when missing path %j contains glob metacharacters",
		async (globPath) => {
			await expect(grep.execute("grep", { path: globPath, pattern: "needle" })).rejects.toThrow(
				/path must be an existing file or directory; move wildcards to the glob parameter/,
			);
		},
	);

	it("omits the glob hint for ordinary missing paths and keeps existing literal paths with metacharacters working", async () => {
		await expect(grep.execute("grep", { path: "missing-file.ts", pattern: "needle" })).rejects.toThrow(
			/^Path not found:.*(?<!move wildcards to the glob parameter\.?)$/s,
		);
		const literalFile = join(cwd, "literal[1].txt");
		writeFileSync(literalFile, "needle\n");
		const result = await grep.execute("grep", { path: "literal[1].txt", pattern: "needle" });
		expect(result.structuredContent).toBe("literal[1].txt:1: needle");
	});
});

describe("GrepOperations", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-grep-operations-"));
	writeFileSync(join(cwd, "file.txt"), "before\nneedle\nafter\n");
	afterAll(() => rmSync(cwd, { recursive: true, force: true }));

	// #9276: restoring the public hook must not reintroduce whole-file reads for context.
	it.each([
		{ name: "synchronous", readFile: (_absolutePath: string) => "custom context" },
		{ name: "asynchronous", readFile: async (_absolutePath: string) => "custom context" },
	])("accepts a deprecated $name readFile hook without calling it", async ({ readFile }) => {
		const legacyReadFile = vi.fn(readFile);
		const operations: GrepOperations = { isDirectory: () => true, readFile: legacyReadFile };
		const tool = createGrepTool(cwd, { operations });

		const result = await tool.execute("grep", { pattern: "needle", context: 1 });

		expect(result.content).toEqual(expectedContent);
		expect(result.structuredContent).toBe(expectedFlat);
		expect(legacyReadFile).not.toHaveBeenCalled();
	});

	it("allows custom operations without a readFile hook", async () => {
		const operations: GrepOperations = { isDirectory: () => true };
		const tool = createGrepTool(cwd, { operations });

		const result = await tool.execute("grep", { pattern: "needle", context: 1 });

		expect(result.content).toEqual(expectedContent);
	});
});
