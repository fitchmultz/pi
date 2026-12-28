import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFindTool } from "../src/core/tools/find.ts";
import { createGrepTool } from "../src/core/tools/grep.ts";

// PEA-250: count real launches at the executable, including any blocking --version probes.
describe.skipIf(process.platform === "win32")("search command dispatch", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-search-"));
		vi.stubEnv("PATH", root);
		vi.stubEnv("PI_CODING_AGENT_DIR", root);
		vi.stubEnv("SEARCH_LOG", join(root, "calls"));
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function install(name: string, output = ""): void {
		const shell = process.platform === "android" ? "/system/bin/sh" : "/bin/sh";
		writeFileSync(
			join(root, name),
			`#!${shell}\necho "${name} $1" >> "$SEARCH_LOG"\n[ -n '${output}' ] && printf '%s\\0' '${output}'\n`,
			{
				mode: 0o755,
			},
		);
	}

	it.each(["missing", "not executable"])("uses fdfind without probes when fd is %s", async (state) => {
		if (state === "not executable") {
			writeFileSync(join(root, "fd"), "", { mode: 0o644 });
		}
		install("rg");
		install("fdfind", "match.ts");
		const find = createFindTool(root);
		const [files, matches] = await Promise.all([
			find.execute("files", { pattern: "*.ts" }),
			createGrepTool(root).execute("matches", { pattern: "needle" }),
		]);
		expect(files.content).toEqual([{ type: "text", text: "match.ts" }]);
		expect(matches.content).toEqual([{ type: "text", text: "No matches found" }]);
		expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n").sort()).toEqual([
			"fdfind --color=never",
			"rg --no-config",
		]);
	});

	it.skipIf(process.getuid?.() === 0)("distinguishes an inaccessible search directory from a missing rg", async () => {
		install("rg");
		const path = join(root, "locked");
		mkdirSync(path, { mode: 0o600 });
		await expect(createGrepTool(root).execute("matches", { path, pattern: "needle" })).rejects.toMatchObject({
			code: "EACCES",
		});
	});

	it("rechecks PATH and prefers a managed binary installed between calls", async () => {
		const find = createFindTool(root);
		const search = () => find.execute("files", { pattern: "*.ts" });
		await expect(search()).rejects.toThrow("fd is not available");
		install("fd", "system.ts");
		expect((await search()).content).toEqual([{ type: "text", text: "system.ts" }]);
		mkdirSync(join(root, "bin"));
		install("bin/fd", "managed.ts");
		expect((await search()).content).toEqual([{ type: "text", text: "managed.ts" }]);
	});

	it("does not discover a new command through a relative PATH in the search directory", async () => {
		install("rg");
		vi.stubEnv("PATH", ".");
		await expect(createGrepTool(root).execute("matches", { pattern: "needle" })).rejects.toThrow(
			"ripgrep (rg) is not available",
		);
	});

	it("does not retry a failed search under a different name", async () => {
		install("fd", "");
		install("fdfind", "wrong.ts");
		writeFileSync(join(root, "fd"), "echo 'bad pattern' >&2\nexit 1\n", { flag: "a" });
		await expect(createFindTool(root).execute("files", { pattern: "[" })).rejects.toThrow("bad pattern");
		expect(readFileSync(join(root, "calls"), "utf8")).toBe("fd --color=never\n");
	});
});
