import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createEditTool, createEditToolDefinition } from "../src/core/tools/edit.ts";
import { computeEditsDiff } from "../src/core/tools/edit-diff.ts";
import { createFindToolDefinition } from "../src/core/tools/find.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createLsToolDefinition } from "../src/core/tools/ls.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";
import { createToolContext, getTextOutput, useToolDirectory } from "./tools.test-fixtures.ts";

let testDir: string;
let ctx: ExtensionToolContext;
useToolDirectory(async (cwd) => {
	testDir = cwd;
	ctx = await createToolContext(cwd);
});

// A name holding a Unicode space is read, edited and written as written; a plain space typed for a macOS
// screenshot's U+202F still finds the file
describe("tool paths with Unicode spaces", () => {
	const cjk = "会議\u3000メモ.md";
	const screenshot = "Screenshot 2024-01-01 at 10.00.00\u202FAM.txt";
	const readTool = createReadToolDefinition("/");
	const writeTool = createWriteToolDefinition("/");
	const editTool = createEditToolDefinition("/");
	const lsTool = createLsToolDefinition("/");
	it("reads and edits a U+3000 name, not its plain-space sibling", async () => {
		writeFileSync(join(testDir, cjk), "before: real");
		writeFileSync(join(testDir, "会議 メモ.md"), "before: sibling");
		expect(getTextOutput(await readTool.execute("read-cjk", { path: cjk }, undefined, undefined, ctx))).toBe(
			"before: real",
		);
		await editTool.execute(
			"edit-cjk",
			{ path: cjk, edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(readFileSync(join(testDir, cjk), "utf-8")).toBe("after: real");
		expect(readFileSync(join(testDir, "会議 メモ.md"), "utf-8")).toBe("before: sibling");
	});

	it("writes a U+3000 or U+00A0 name exactly", async () => {
		for (const name of [cjk, "my\u00A0notes.md"]) {
			await writeTool.execute("write-space", { path: name, content: "written" }, undefined, undefined, ctx);
			expect(readFileSync(join(testDir, name), "utf-8")).toBe("written");
		}
		expect(existsSync(join(testDir, "会議 メモ.md"))).toBe(false);
		expect(existsSync(join(testDir, "my notes.md"))).toBe(false);
	});

	it("edits a macOS screenshot name typed with a plain space, and writes that spelling as a new file", async () => {
		writeFileSync(join(testDir, screenshot), "before: shot");
		const plain = screenshot.replace("\u202F", " ");
		await editTool.execute(
			"edit-shot",
			{ path: plain, edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(readFileSync(join(testDir, screenshot), "utf-8")).toBe("after: shot");
		await writeTool.execute("write-shot", { path: plain, content: "new" }, undefined, undefined, ctx);
		expect(readFileSync(join(testDir, screenshot), "utf-8")).toBe("after: shot");
		expect(readFileSync(join(testDir, plain), "utf-8")).toBe("new");
	});

	it("lists a folder whose name holds U+3000", async () => {
		mkdirSync(join(testDir, "会議\u3000資料"));
		writeFileSync(join(testDir, "会議\u3000資料", "a.txt"), "a");
		const result = await lsTool.execute("ls-cjk", { path: "会議\u3000資料" }, undefined, undefined, ctx);
		expect(getTextOutput(result)).toBe("a.txt");
	});

	it("greps and finds in a plain-space folder named with a no-break space", async () => {
		mkdirSync(join(testDir, "my dir"));
		writeFileSync(join(testDir, "my dir", "a.txt"), "needle");
		const grep = createGrepToolDefinition("/");
		const find = createFindToolDefinition("/");
		const grepped = await grep.execute(
			"grep-nbsp",
			{ pattern: "needle", path: "my\u00A0dir" },
			undefined,
			undefined,
			ctx,
		);
		expect(getTextOutput(grepped)).toContain("a.txt:1: needle");
		const found = await find.execute(
			"find-nbsp",
			{ pattern: "*.txt", path: "my\u00A0dir" },
			undefined,
			undefined,
			ctx,
		);
		expect(getTextOutput(found)).toBe("a.txt");
	});

	it("reads through custom operations, asking them about each spelling", async () => {
		const asked: string[] = [];
		const plain = join(testDir, "my notes.md");
		const read = createReadToolDefinition(testDir, {
			operations: {
				access: async (path) => {
					asked.push(path);
					if (path !== plain) {
						throw Object.assign(new Error("missing"), { code: "ENOENT" });
					}
				},
				readFile: async (path) => Buffer.from(`read ${path === plain ? "plain" : path}`),
			},
		});
		const result = await read.execute("read-custom", { path: "my\u00A0notes.md" }, undefined, undefined, ctx);
		expect(getTextOutput(result)).toBe("read plain");
		expect(asked).toEqual([join(testDir, "my\u00A0notes.md"), plain]);
	});

	// An entry named as written wins even when it can't be opened: the tool reports why, never touches a sibling.
	describe("an existing entry named as written wins over other spellings", () => {
		const written = "my 10.00 AM.md";
		const sibling = "my 10.00\u202FAM.md";
		const edits = [{ oldText: "before", newText: "after" }];

		it.each([
			["a read-only file, for edit", () => chmodSync(join(testDir, written), 0o444)],
			["a dangling link, for edit", () => symlinkSync("missing", join(testDir, written))],
		] as const)("%s", async (kind, prepare) => {
			writeFileSync(join(testDir, sibling), "before: sibling");
			if (kind.startsWith("a read-only")) {
				writeFileSync(join(testDir, written), "before: written");
			}
			prepare();
			await expect(
				createEditToolDefinition(testDir).execute("x", { path: written, edits }, undefined, undefined, ctx),
			).rejects.toThrow(`Could not edit file: ${written}.`);
			expect(readFileSync(join(testDir, sibling), "utf-8")).toBe("before: sibling");
		});

		it("an unreadable file, for read", async () => {
			writeFileSync(join(testDir, sibling), "before: sibling");
			writeFileSync(join(testDir, written), "before: written");
			chmodSync(join(testDir, written), 0o200);
			await expect(
				createReadToolDefinition(testDir).execute("x", { path: written }, undefined, undefined, ctx),
			).rejects.toThrow(/EACCES/);
		});

		it("a file custom operations can't reach, for edit", async () => {
			writeFileSync(join(testDir, sibling), "before: sibling");
			const edit = createEditToolDefinition(testDir, {
				operations: {
					access: async (path) => {
						if (path === join(testDir, written)) {
							throw new Error("disk offline");
						}
					},
					readFile: async (path) => readFileSync(path),
					writeFile: async (path, content) => writeFileSync(path, content),
				},
			});
			await expect(edit.execute("x", { path: written, edits }, undefined, undefined, ctx)).rejects.toThrow(
				"disk offline",
			);
			expect(readFileSync(join(testDir, sibling), "utf-8")).toBe("before: sibling");
		});

		it("a folder, for edit and its preview", async () => {
			mkdirSync(join(testDir, written));
			writeFileSync(join(testDir, sibling), "before: sibling");
			await expect(
				createEditToolDefinition(testDir).execute("x", { path: written, edits }, undefined, undefined, ctx),
			).rejects.toThrow(/EISDIR/);
			expect(await computeEditsDiff(written, edits, testDir)).toHaveProperty(
				"error",
				expect.stringMatching(/EISDIR/),
			);
			expect(readFileSync(join(testDir, sibling), "utf-8")).toBe("before: sibling");
		});
	});

	// ls, find and grep find their path by the same rule: a dangling link or a denied path named as written wins.
	describe("a search path named as written wins over other spellings", () => {
		const searches: [string, (path: string) => Promise<unknown>][] = [
			["ls", (path) => createLsToolDefinition(testDir).execute("x", { path }, undefined, undefined, ctx)],
			[
				"find",
				(path) =>
					createFindToolDefinition(testDir).execute("x", { pattern: "*.txt", path }, undefined, undefined, ctx),
			],
			[
				"grep",
				(path) =>
					createGrepToolDefinition(testDir).execute("x", { pattern: "needle", path }, undefined, undefined, ctx),
			],
		];

		for (const [name, search] of searches) {
			it(`a dangling link, for ${name}`, async () => {
				symlinkSync("missing", join(testDir, "my\u3000dir"));
				mkdirSync(join(testDir, "my dir"));
				writeFileSync(join(testDir, "my dir", "needle.txt"), "needle");
				await expect(search("my\u3000dir")).rejects.toThrow(/not found|does not exist|ENOENT/i);
			});
		}

		for (const [name, search] of searches.slice(0, 2)) {
			it(`a path under a folder it may not enter, for ${name}`, async () => {
				mkdirSync(join(testDir, "my\u3000dir"));
				mkdirSync(join(testDir, "my dir", "sub"), { recursive: true });
				writeFileSync(join(testDir, "my dir", "sub", "needle.txt"), "needle");
				chmodSync(join(testDir, "my\u3000dir"), 0);
				try {
					await expect(search("my\u3000dir/sub")).rejects.toThrow(/EACCES/);
				} finally {
					chmodSync(join(testDir, "my\u3000dir"), 0o700);
				}
			});
		}
	});

	it("moves to another spelling only when one names nothing, not on ENOTDIR", async () => {
		writeFileSync(join(testDir, "my\u3000dir"), "a file");
		mkdirSync(join(testDir, "my dir"));
		writeFileSync(join(testDir, "my dir", "file.md"), "before");
		const edits = [{ oldText: "before", newText: "after" }];
		await expect(
			createEditToolDefinition(testDir).execute(
				"x",
				{ path: "my\u3000dir/file.md", edits },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow("ENOTDIR");
		const writes: string[] = [];
		const custom = createEditToolDefinition(testDir, {
			operations: {
				access: async (path) => {
					if (path === join(testDir, "meeting\u3000notes.md")) {
						throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
					}
				},
				readFile: async () => Buffer.from("before"),
				writeFile: async (path) => {
					writes.push(path);
				},
			},
		});
		await expect(
			custom.execute("x", { path: "meeting\u3000notes.md", edits }, undefined, undefined, ctx),
		).rejects.toThrow("ENOTDIR");
		expect(writes).toEqual([]);
		expect(readFileSync(join(testDir, "my dir", "file.md"), "utf-8")).toBe("before");
	});

	it("reports a probe that failed on the spelling it failed on, never as a miss", async () => {
		const check = (path: string) => {
			throw path === join(testDir, "meeting\u3000notes.md")
				? Object.assign(new Error("missing"), { code: "ENOENT" })
				: Object.assign(new Error("disk offline"), { code: "EIO" });
		};
		const edit = createEditToolDefinition(testDir, {
			operations: {
				access: async (path) => check(path),
				readFile: async () => Buffer.from(""),
				writeFile: async () => {},
			},
		});
		await expect(
			edit.execute(
				"x",
				{ path: "meeting\u3000notes.md", edits: [{ oldText: "a", newText: "b" }] },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow("Could not edit file: meeting notes.md. Error code: EIO.");
		const grep = createGrepToolDefinition(testDir, { operations: { isDirectory: check } });
		await expect(
			grep.execute("x", { pattern: "a", path: "meeting\u3000notes.md" }, undefined, undefined, ctx),
		).rejects.toThrow(`Could not check ${join(testDir, "meeting notes.md")}: disk offline`);
	});

	// A file URL's forms are written back name by name, percent-encoded: a `%`, `\`, tab or `#` in a name stays in it.
	describe("a file URL's spellings round-trip", () => {
		const edits = [{ oldText: "before", newText: "after" }];
		const edit = (path: string) =>
			createEditToolDefinition(testDir).execute("x", { path, edits }, undefined, undefined, ctx);

		for (const [given, wrong] of [
			["Q%20A\u3000B.md", "Q A\u3000B.md"],
			["Q\\A\u3000B.md", "Q/A\u3000B.md"],
			["Q\tA\u3000B.md", "QA\u3000B.md"],
			["Q#A\u3000B.md", "Q/A\u3000B.md"],
		]) {
			it.skipIf(process.platform === "win32")(
				`edits only the plain-space spelling of ${JSON.stringify(given)}`,
				async () => {
					const expected = join(testDir, given.replace("\u3000", " "));
					const sibling = join(testDir, wrong);
					mkdirSync(dirname(sibling), { recursive: true });
					writeFileSync(expected, "before");
					writeFileSync(sibling, "before");
					await edit(pathToFileURL(join(testDir, given)).href);
					expect([readFileSync(expected, "utf-8"), readFileSync(sibling, "utf-8")]).toEqual(["after", "before"]);
				},
			);
		}

		for (const name of ["100%.md", "100%\u3000done.md"]) {
			it(`edits ${JSON.stringify(name)} through its own URL`, async () => {
				writeFileSync(join(testDir, name), "before");
				await edit(pathToFileURL(join(testDir, name)).href);
				expect(readFileSync(join(testDir, name), "utf-8")).toBe("after");
			});
		}
	});

	it("reads a macOS screenshot through a file URL typed with a plain space", async () => {
		writeFileSync(join(testDir, "10\u202FAM.txt"), "needle");
		const url = pathToFileURL(join(testDir, "10 AM.txt")).href;
		const result = await createReadToolDefinition(testDir).execute("x", { path: url }, undefined, undefined, ctx);
		expect(getTextOutput(result)).toBe("needle");
	});

	it("asks nothing more once aborted right after a call with a single spelling (read, ls, find, grep)", async () => {
		const asked: string[] = [];
		const check = (path: string) => {
			asked.push(path);
			return true;
		};
		const operations = {
			exists: check,
			isDirectory: check,
			stat: (path: string) => {
				check(path);
				return { isDirectory: () => true };
			},
			readdir: (path: string) => {
				check(path);
				return [];
			},
			glob: () => [],
		};
		const runs = [
			(signal: AbortSignal) =>
				createReadToolDefinition(testDir, {
					operations: {
						access: async (path) => {
							check(path);
						},
						readFile: async () => Buffer.from(""),
					},
				}).execute("x", { path: "file.md" }, signal, undefined, ctx),
			(signal: AbortSignal) =>
				createLsToolDefinition(testDir, { operations }).execute("x", { path: "." }, signal, undefined, ctx),
			(signal: AbortSignal) =>
				createFindToolDefinition(testDir, { operations }).execute(
					"x",
					{ pattern: "*.txt", path: "." },
					signal,
					undefined,
					ctx,
				),
			(signal: AbortSignal) =>
				createGrepToolDefinition(testDir, { operations: { isDirectory: check } }).execute(
					"x",
					{ pattern: "needle", path: "." },
					signal,
					undefined,
					ctx,
				),
		];
		for (const run of runs) {
			const controller = new AbortController();
			const running = run(controller.signal);
			controller.abort();
			await expect(running).rejects.toThrow(/aborted/i);
		}
		expect(asked).toEqual([]);
	});

	it("varies only the given spelling, never the working folder", async () => {
		const cwd = join(testDir, "O'Brien");
		const other = join(testDir, "O\u2019Brien");
		mkdirSync(cwd);
		mkdirSync(other);
		writeFileSync(join(other, "plan.md"), "before");
		await expect(
			createEditTool(cwd).execute("x", {
				path: "plan.md",
				edits: [{ oldText: "before", newText: "after" }],
			}),
		).rejects.toThrow("ENOENT");
		expect(readFileSync(join(other, "plan.md"), "utf-8")).toBe("before");
	});

	it("names the file a fallback edit changed in its message and patch", async () => {
		writeFileSync(join(testDir, "meeting notes.md"), "before");
		const result = await createEditToolDefinition(testDir).execute(
			"x",
			{
				path: "meeting\u3000notes.md",
				edits: [{ oldText: "before", newText: "after" }],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(getTextOutput(result)).toBe("Successfully replaced 1 block(s) in meeting notes.md.");
		expect(result.details?.patch).toContain("meeting notes.md");
		expect(result.details?.patch).not.toContain("meeting\u3000notes.md");
	});

	it.each(["my dir", "my\u00A0dir"])("binds custom operations to their receiver for %j", async (path) => {
		const operations = {
			root: join(testDir, "my dir"),
			exists(candidate: string) {
				return this.root === candidate;
			},
			async access(candidate: string) {
				if (candidate !== this.root) {
					throw Object.assign(new Error("missing"), { code: "ENOENT" });
				}
			},
			readdir: () => [],
			stat: () => ({ isDirectory: () => true }),
			glob: () => ["found.txt"],
			readFile: async () => Buffer.from("before"),
			writeFile: async () => {},
		};
		const read = await createReadToolDefinition(testDir, { operations }).execute(
			"x",
			{ path },
			undefined,
			undefined,
			ctx,
		);
		expect(getTextOutput(read)).toBe("before");
		await createEditToolDefinition(testDir, { operations }).execute(
			"x",
			{ path, edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			ctx,
		);
		await createLsToolDefinition(testDir, { operations }).execute("x", { path }, undefined, undefined, ctx);
		const find = await createFindToolDefinition(testDir, { operations }).execute(
			"x",
			{ pattern: "*", path },
			undefined,
			undefined,
			ctx,
		);
		expect(getTextOutput(find)).toBe("found.txt");
	});

	it("asks once about a path with a single spelling", async () => {
		writeFileSync(join(testDir, "a"), "before");
		const checks: string[] = [];
		const check = (path: string) => {
			checks.push(path);
			return true;
		};
		const operations = {
			exists: check,
			access: async (path: string) => {
				check(path);
			},
			readdir: () => [],
			stat: () => ({ isDirectory: () => true }),
			glob: () => [],
			readFile: async () => Buffer.from("before"),
			writeFile: async () => {},
		};
		const runs: [string, () => Promise<unknown>][] = [
			[
				"a",
				() =>
					createReadToolDefinition(testDir, { operations }).execute("x", { path: "a" }, undefined, undefined, ctx),
			],
			[
				"a",
				() =>
					createEditToolDefinition(testDir, { operations }).execute(
						"x",
						{
							path: "a",
							edits: [{ oldText: "before", newText: "after" }],
						},
						undefined,
						undefined,
						ctx,
					),
			],
			[
				".",
				() =>
					createLsToolDefinition(testDir, { operations }).execute("x", { path: "." }, undefined, undefined, ctx),
			],
			[
				".",
				() =>
					createFindToolDefinition(testDir, { operations }).execute(
						"x",
						{ pattern: "*", path: "." },
						undefined,
						undefined,
						ctx,
					),
			],
			[
				".",
				() =>
					createGrepToolDefinition(testDir, { operations: { isDirectory: check } }).execute(
						"x",
						{ pattern: "before", path: "." },
						undefined,
						undefined,
						ctx,
					),
			],
		];
		for (const [path, run] of runs) {
			checks.length = 0;
			await run();
			expect(checks).toEqual([join(testDir, path)]);
		}
	});

	it("a found spelling's probe answers for the tool: one check per spelling", async () => {
		const asked: string[] = [];
		const plain = join(testDir, "my notes.md");
		const edit = createEditToolDefinition(testDir, {
			operations: {
				access: async (path) => {
					asked.push(path);
					if (path !== plain) {
						throw Object.assign(new Error("missing"), { code: "ENOENT" });
					}
				},
				readFile: async () => Buffer.from("before"),
				writeFile: async () => {},
			},
		});
		await edit.execute(
			"x",
			{ path: "my\u00A0notes.md", edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(asked).toEqual([join(testDir, "my\u00A0notes.md"), plain]);
	});

	describe("an aborted lookup", () => {
		const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });

		it("asks nothing once aborted", async () => {
			const asked: string[] = [];
			const edit = createEditToolDefinition(testDir, {
				operations: {
					access: async (path) => {
						asked.push(path);
						throw missing();
					},
					readFile: async () => Buffer.from(""),
					writeFile: async () => {},
				},
			});
			await expect(
				edit.execute(
					"x",
					{ path: "meeting\u3000notes.md", edits: [{ oldText: "a", newText: "b" }] },
					AbortSignal.abort(),
					undefined,
					ctx,
				),
			).rejects.toThrow(/aborted/i);
			expect(asked).toEqual([]);
		});

		it("asks about no further spelling after an abort", async () => {
			const asked: string[] = [];
			const controller = new AbortController();
			const edit = createEditToolDefinition(testDir, {
				operations: {
					access: async (path) => {
						asked.push(path);
						controller.abort();
						throw missing();
					},
					readFile: async () => Buffer.from(""),
					writeFile: async () => {},
				},
			});
			await expect(
				edit.execute(
					"x",
					{ path: "meeting\u3000notes.md", edits: [{ oldText: "a", newText: "b" }] },
					controller.signal,
					undefined,
					ctx,
				),
			).rejects.toThrow(/aborted/i);
			expect(asked).toEqual([join(testDir, "meeting\u3000notes.md")]);
		});
	});
});

describe("tool cwd resolution", () => {
	it("read uses ctx.cwd when provided", async () => {
		const testFile = join(testDir, "ctx-cwd-read.txt");
		writeFileSync(testFile, "hello from ctx.cwd");
		const tool = createReadToolDefinition("/");
		const result = await tool.execute("test-read-ctx-cwd", { path: "ctx-cwd-read.txt" }, undefined, undefined, ctx);
		const output = getTextOutput(result);
		expect(output).toContain("hello from ctx.cwd");
	});

	it("write uses ctx.cwd when provided", async () => {
		const tool = createWriteToolDefinition("/");
		await tool.execute(
			"test-write-ctx-cwd",
			{ path: "ctx-cwd-write.txt", content: "written via ctx.cwd" },
			undefined,
			undefined,
			ctx,
		);
		const content = readFileSync(join(testDir, "ctx-cwd-write.txt"), "utf-8");
		expect(content).toBe("written via ctx.cwd");
	});

	it("edit uses ctx.cwd when provided", async () => {
		const testFile = join(testDir, "ctx-cwd-edit.txt");
		writeFileSync(testFile, "old text");
		const tool = createEditToolDefinition("/");
		await tool.execute(
			"test-edit-ctx-cwd",
			{ path: "ctx-cwd-edit.txt", edits: [{ oldText: "old text", newText: "new text" }] },
			undefined,
			undefined,
			ctx,
		);
		const content = readFileSync(testFile, "utf-8");
		expect(content).toBe("new text");
	});

	it("grep uses ctx.cwd when provided", async () => {
		const testFile = join(testDir, "ctx-cwd-grep.txt");
		writeFileSync(testFile, "match in ctx.cwd");
		const tool = createGrepToolDefinition("/");
		const result = await tool.execute("test-grep-ctx-cwd", { pattern: "match" }, undefined, undefined, ctx);
		const output = getTextOutput(result);
		expect(output).toContain("ctx-cwd-grep.txt");
	});

	it("find uses ctx.cwd when provided", async () => {
		writeFileSync(join(testDir, "ctx-cwd-find.txt"), "find me");
		const tool = createFindToolDefinition("/");
		const result = await tool.execute(
			"test-find-ctx-cwd",
			{ pattern: "ctx-cwd-find.txt" },
			undefined,
			undefined,
			ctx,
		);
		const output = getTextOutput(result);
		expect(output).toContain("ctx-cwd-find.txt");
	});

	it("ls uses ctx.cwd when provided", async () => {
		writeFileSync(join(testDir, "ctx-cwd-ls.txt"), "list me");
		const tool = createLsToolDefinition("/");
		const result = await tool.execute("test-ls-ctx-cwd", {}, undefined, undefined, ctx);
		const output = getTextOutput(result);
		expect(output).toContain("ctx-cwd-ls.txt");
	});

	it("bash uses ctx.cwd when provided", async () => {
		const tool = createBashToolDefinition("/", { exposeSessionEnvironment: false });
		const result = await tool.execute("test-bash-ctx-cwd", { command: "pwd" }, undefined, undefined, ctx);
		const output = getTextOutput(result);
		expect(output).toContain(testDir);
	});
});
