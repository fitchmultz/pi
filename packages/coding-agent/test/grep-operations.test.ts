import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createGrepTool } from "../src/core/tools/grep.ts";
import type { GrepOperations } from "../src/index.ts";
import * as toolsManager from "../src/utils/tools-manager.ts";

const expectedContent = [{ type: "text", text: "file.txt-1- before\nfile.txt:2: needle\nfile.txt-3- after" }];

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
		expect((await search("src/**")).content).toEqual([{ type: "text", text: "src/foo.ts:1: needle" }]);
		writeFileSync(invalid("src"), "needle\n");
		expect((await search("src/foo.ts")).content).toEqual([{ type: "text", text: "src/foo.ts:1: needle" }]);
		await expect(search("src/*.ts")).rejects.toThrow(/non-UTF-8.*omit.*glob/i);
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
		const search = grep.execute("grep", { path: dir, pattern: "needle", glob: "src/**" });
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

	it.each(["src/**", "src/**/*.ts", "{src,test}/**/*.ts"])(
		"never opens ignored or out-of-scope files with %s",
		async (glob) => {
			mkdirSync(join(cwd, ".git"), { recursive: true });
			mkdirSync(join(cwd, "src"), { recursive: true });
			writeFileSync(join(cwd, ".gitignore"), "src/ignored.ts\n");
			writeFileSync(join(cwd, "src/a.ts"), "needle\n");
			writeFileSync(join(cwd, "src/ignored.ts"), "needle\n");
			// A literal backslash in a POSIX filename is not a directory boundary.
			if (process.platform !== "win32") writeFileSync(join(cwd, "src\\decoy.ts"), "needle\n");
			const other = join(cwd, "unrelated.ts");
			writeFileSync(other, "needle\n");
			chmodSync(other, 0);
			// Observe actual launches as well: root can read files even with mode 000.
			const launches = vi.spyOn(toolsManager, "spawnSearchTool");
			try {
				const result = await grep.execute("grep", { glob, pattern: "needle" });
				expect(result.content).toEqual([{ type: "text", text: "src/a.ts:1: needle" }]);
				const searches = launches.mock.calls.filter(([, args]) => args.includes("--json"));
				expect(searches).toHaveLength(1);
				const args = searches[0][1];
				expect(args.slice(args.indexOf("--") + 1)).toEqual([expect.stringMatching(/^(?:\.\/)?src\/a\.ts$/)]);
			} finally {
				chmodSync(other, 0o600);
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

	it("keeps basename and negative filters and explicit files single-pass", async () => {
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const path = join(cwd, "single.ts");
		writeFileSync(path, "single-pass\n");
		for (const glob of [undefined, "*.ts", "**/*.ts", "!dist/**"]) {
			await grep.execute("grep", { pattern: "single-pass", glob });
		}
		const file = await grep.execute("grep", { pattern: "single-pass", path, glob: "absent/**" });
		expect(file.content).toEqual([{ type: "text", text: "single.ts:1: single-pass" }]);
		expect(launches).toHaveBeenCalledTimes(5);
		for (const [, args] of launches.mock.calls) expect(args).toContain("--json");
	});

	it("preserves a single path with a newline and leading dashes and treats the pattern as text", async () => {
		const file = "-dir/-two\nlines.txt";
		mkdirSync(join(cwd, "-dir"));
		writeFileSync(join(cwd, file), "before\n--hidden\nafter\n");
		const result = await grep.execute("grep", { glob: "-dir/**", pattern: "--hidden", context: 1 });
		expect(result.content).toEqual([
			{ type: "text", text: `${file}-1- before\n${file}:2: --hidden\n${file}-3- after` },
		]);
	});

	it("shares context and the global match limit across bounded batches", async () => {
		mkdirSync(join(cwd, "many"));
		for (let i = 0; i < 525; i++) writeFileSync(join(cwd, `many/${i}.ts`), "a\nhit\nb\n");
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const result = await grep.execute("grep", { glob: "many/*.ts", pattern: "hit", context: 1, limit: 513 });
		expect(launches.mock.calls.filter(([, args]) => args.includes("--json")).length).toBeGreaterThan(1);
		expect(result.details?.matchLimitReached).toBe(513);
		const [block] = result.content;
		const rows = block.type === "text" ? block.text.split("\n\n")[0].split("\n") : [];
		expect(rows).toHaveLength(513 * 3);
		const files = new Set<string>();
		for (let i = 0; i < rows.length; i += 3) {
			const name = rows[i + 1].split(":")[0];
			files.add(name);
			expect(rows.slice(i, i + 3)).toEqual([`${name}-1- a`, `${name}:2: hit`, `${name}-3- b`]);
		}
		expect(files.size).toBe(513);
	});

	it("bounds multibyte path arguments and stops listing once a batch proves truncation", async () => {
		mkdirSync(join(cwd, "long"));
		const prefix = "文".repeat(70);
		for (let i = 0; i < 360; i++) writeFileSync(join(cwd, `long/${prefix}${i}.ts`), "hit\n");
		const launches = vi.spyOn(toolsManager, "spawnSearchTool");
		const options = { pattern: "hit", glob: "long/*.ts" };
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
		await expect(grep.execute("grep", { glob: `${dir}/**`, pattern: "hit" }, controller.signal)).rejects.toThrow(
			"Operation aborted",
		);
		expect(launches).toHaveBeenCalledTimes(stage === "--files" ? 1 : 2);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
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
		expect(legacyReadFile).not.toHaveBeenCalled();
	});

	it("allows custom operations without a readFile hook", async () => {
		const operations: GrepOperations = { isDirectory: () => true };
		const tool = createGrepTool(cwd, { operations });

		const result = await tool.execute("grep", { pattern: "needle", context: 1 });

		expect(result.content).toEqual(expectedContent);
	});
});
