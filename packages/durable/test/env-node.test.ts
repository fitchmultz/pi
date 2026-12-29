import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { access, chmod, type FileHandle, open, realpath, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import {
	createEditTool,
	createWriteTool,
	withFileMutationQueue,
	withFileMutationQueues,
} from "@earendil-works/pi-durable/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileError, getOrThrow, type ShellExecOptions } from "../src/env/index.ts";
import { NodeExecutionEnv } from "../src/env/node.ts";

const tempDirs: string[] = [];
const chmodRestorePaths: string[] = [];

function createTempDir(): string {
	const dir = join(tmpdir(), `pi-durable-env-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	tempDirs.push(dir);
	return dir;
}

/**
 * Remove a test directory. On Windows, `taskkill /T` runs asynchronously and can miss descendants such as Git Bash's
 * `sleep`, so a killed command's processes can hold the directory for a while after `exec` settles; retry until they
 * exit.
 */
async function removeTempDir(dir: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			rmSync(dir, { recursive: true, force: true });
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (attempt >= 80 || (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) throw error;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
}

function abortedContext() {
	const controller = new AbortController();
	controller.abort();
	return withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
}

async function fileHandlePrototype(path: string): Promise<FileHandle> {
	const handle = await open(path, "r");
	await handle.close();
	return Object.getPrototypeOf(handle) as FileHandle;
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`Condition not met within ${timeoutMs}ms`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timeoutId = setTimeout(() => {
			onTimeout?.();
			reject(new Error(`Timed out after ${ms}ms`));
		}, ms);
		promise.then(
			(value) => {
				clearTimeout(timeoutId);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timeoutId);
				reject(error);
			},
		);
	});
}

async function collectShellOutput(
	env: NodeExecutionEnv,
	command: string,
	options: ShellExecOptions | undefined,
	context: Parameters<NodeExecutionEnv["exec"]>[2],
): Promise<{ result: Awaited<ReturnType<NodeExecutionEnv["exec"]>>; output: string }> {
	let output = "";
	const result = await env.exec(
		command,
		{
			...options,
			onOutput: (text) => {
				output += text;
			},
		},
		context,
	);
	return { result, output };
}

function toBashSingleQuotedArg(value: string): string {
	return `'${value.replace(/\\/g, "/").replace(/'/g, `'"'"'`)}'`;
}

function createInheritedStdioCommand(pidFile: string): string {
	return (
		'node -e "' +
		"const fs=require('fs');" +
		"const {spawn}=require('child_process');" +
		"const child=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'inherit',detached:true});" +
		"fs.writeFileSync(process.argv[1], String(child.pid));" +
		"child.unref();" +
		"console.log('child-exiting');" +
		'" ' +
		toBashSingleQuotedArg(pidFile)
	);
}

function cleanupDetachedChild(pidFile: string): void {
	if (!existsSync(pidFile)) return;
	const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
	if (!Number.isFinite(pid) || pid <= 0) return;
	try {
		execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
	} catch {}
}

class FailingSpillExecutionEnv extends NodeExecutionEnv {
	override async createTempFile(
		options: Parameters<NodeExecutionEnv["createTempFile"]>[0],
		context: Parameters<NodeExecutionEnv["createTempFile"]>[1],
	) {
		if (options?.prefix === "pi-output-") {
			return { ok: true as const, value: join(this.cwd, "missing", "spill.log") };
		}
		return super.createTempFile(options, context);
	}
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const path of chmodRestorePaths.splice(0)) {
		try {
			await access(path);
			await chmod(path, 0o700);
		} catch {}
	}
	for (const dir of tempDirs.splice(0)) await removeTempDir(dir);
});

// One process writes ten ticks 20 ms apart, for longer than the grace after exit, and tells the shell through the
// `ready` pipe that it runs. A shell loop that starts a `sleep` per tick left gaps longer than the grace on slow runners.
const TICK_WRITER = `${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync("ready","\\n");let i=0;const t=setInterval(()=>{process.stdout.write("tick"+ ++i+"\\n");if(i===10)clearInterval(t)},20)'`;

describe("NodeExecutionEnv filesystem", () => {
	it("reports the local target and POSIX permission and special bits without the file type", async () => {
		const cwd = createTempDir();
		const env = new NodeExecutionEnv({ cwd });
		expect([env.os, env.arch]).toEqual([process.platform, process.arch]);
		const mode = process.platform === "win32" ? undefined : 0o1750;
		if (mode !== undefined) await chmod(cwd, mode);
		expect(getOrThrow(await env.fileInfo(cwd, BACKGROUND_CONTEXT)).mode).toBe(mode);
	});

	it("reads, writes, lists, and removes files and directories", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		expect(getOrThrow(await env.absolutePath("nested/child", BACKGROUND_CONTEXT))).toBe(join(root, "nested/child"));
		expect(getOrThrow(await env.joinPath([root, "nested", "child"], BACKGROUND_CONTEXT))).toBe(
			join(root, "nested", "child"),
		);
		getOrThrow(await env.createDir("nested/child", undefined, BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("nested/child/file.txt", "hel", BACKGROUND_CONTEXT));
		getOrThrow(await env.appendFile("nested/child/file.txt", "lo", BACKGROUND_CONTEXT));
		expect(getOrThrow(await env.readTextFile("nested/child/file.txt", BACKGROUND_CONTEXT))).toBe("hello");
		expect(getOrThrow(await env.readTextLines("nested/child/file.txt", { maxLines: 1 }, BACKGROUND_CONTEXT))).toEqual(
			["hello"],
		);
		expect(
			Buffer.from(getOrThrow(await env.readBinaryFile("nested/child/file.txt", BACKGROUND_CONTEXT))).toString(
				"utf8",
			),
		).toBe("hello");

		const entries = getOrThrow(await env.listDir("nested/child", BACKGROUND_CONTEXT));
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			name: "file.txt",
			path: join(root, "nested/child/file.txt"),
			kind: "file",
			size: 5,
		});
		expect(typeof entries[0]!.mtimeMs).toBe("number");

		expect(getOrThrow(await env.exists("nested/child/file.txt", BACKGROUND_CONTEXT))).toBe(true);
		getOrThrow(await env.remove("nested/child/file.txt", undefined, BACKGROUND_CONTEXT));
		expect(getOrThrow(await env.exists("nested/child/file.txt", BACKGROUND_CONTEXT))).toBe(false);
	});

	it("expands home-relative paths and file URLs", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		expect(getOrThrow(await env.absolutePath("~/pi-node-env-test", BACKGROUND_CONTEXT))).toBe(
			join(homedir(), "pi-node-env-test"),
		);
		const filePath = join(root, "file with spaces.txt");
		expect(getOrThrow(await env.absolutePath(pathToFileURL(filePath).href, BACKGROUND_CONTEXT))).toBe(filePath);
	});

	it("returns fileInfo for files, directories, and symlinks without following symlinks", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.createDir("dir", { recursive: true }, BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("dir/file.txt", "hello", BACKGROUND_CONTEXT));
		await symlink(join(root, "dir/file.txt"), join(root, "file-link"));
		await symlink(join(root, "dir"), join(root, "dir-link"));

		expect(getOrThrow(await env.fileInfo("dir", BACKGROUND_CONTEXT))).toMatchObject({
			name: "dir",
			path: join(root, "dir"),
			kind: "directory",
		});
		expect(getOrThrow(await env.fileInfo("dir/file.txt", BACKGROUND_CONTEXT))).toMatchObject({
			name: "file.txt",
			path: join(root, "dir/file.txt"),
			kind: "file",
			size: 5,
		});
		expect(getOrThrow(await env.fileInfo("file-link", BACKGROUND_CONTEXT))).toMatchObject({
			name: "file-link",
			path: join(root, "file-link"),
			kind: "symlink",
		});
		expect(getOrThrow(await env.fileInfo("dir-link", BACKGROUND_CONTEXT))).toMatchObject({
			name: "dir-link",
			path: join(root, "dir-link"),
			kind: "symlink",
		});
		expect(getOrThrow(await env.canonicalPath("file-link", BACKGROUND_CONTEXT))).toBe(
			await realpath(join(root, "dir/file.txt")),
		);
	});

	it("lists symlinks as symlinks", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("target.txt", "hello", BACKGROUND_CONTEXT));
		await symlink(join(root, "target.txt"), join(root, "link.txt"));

		const entries = getOrThrow(await env.listDir(".", BACKGROUND_CONTEXT));
		expect(
			entries.map((entry) => ({ name: entry.name, kind: entry.kind })).sort((a, b) => a.name.localeCompare(b.name)),
		).toEqual([
			{ name: "link.txt", kind: "symlink" },
			{ name: "target.txt", kind: "file" },
		]);
	});

	it("stops reading text lines at the requested limit", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("file.txt", "one\ntwo\nthree", BACKGROUND_CONTEXT));
		expect(getOrThrow(await env.readTextLines("file.txt", { maxLines: 1 }, BACKGROUND_CONTEXT))).toEqual(["one"]);
	});

	it("returns FileError for missing paths and keeps exists false for missing paths", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const info = await env.fileInfo("missing.txt", BACKGROUND_CONTEXT);
		expect(info.ok).toBe(false);
		if (!info.ok) {
			expect(info.error).toBeInstanceOf(FileError);
			expect(info.error).toMatchObject({
				name: "FileError",
				code: "not_found",
				path: join(root, "missing.txt"),
			});
		}
		expect(getOrThrow(await env.exists("missing.txt", BACKGROUND_CONTEXT))).toBe(false);
	});

	it("returns FileError for listing non-directories", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("file.txt", "hello", BACKGROUND_CONTEXT));
		const result = await env.listDir("file.txt", BACKGROUND_CONTEXT);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBeInstanceOf(FileError);
			expect(result.error).toMatchObject({ code: "not_directory" });
		}
	});

	it("appends to new files and creates parent directories", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.appendFile("new/nested/file.txt", "a", BACKGROUND_CONTEXT));
		getOrThrow(await env.appendFile("new/nested/file.txt", "b", BACKGROUND_CONTEXT));
		expect(getOrThrow(await env.readTextFile("new/nested/file.txt", BACKGROUND_CONTEXT))).toBe("ab");
	});

	it("atomically renames a file and replaces the destination", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("source.txt", "new", BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("destination.txt", "old", BACKGROUND_CONTEXT));

		getOrThrow(await env.renameFile("source.txt", "destination.txt", BACKGROUND_CONTEXT));

		expect(getOrThrow(await env.exists("source.txt", BACKGROUND_CONTEXT))).toBe(false);
		expect(getOrThrow(await env.readTextFile("destination.txt", BACKGROUND_CONTEXT))).toBe("new");
	});

	it("reports the source path when rename fails because the source is missing", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("destination.txt", "unchanged", BACKGROUND_CONTEXT));

		const result = await env.renameFile("missing-source.txt", "destination.txt", BACKGROUND_CONTEXT);

		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "not_found",
				path: join(root, "missing-source.txt"),
			},
		});
		expect(getOrThrow(await env.readTextFile("destination.txt", BACKGROUND_CONTEXT))).toBe("unchanged");
	});

	it("creates temporary directories and files", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const tempDir = getOrThrow(await env.createTempDir("node-env-test-", BACKGROUND_CONTEXT));
		tempDirs.push(tempDir);
		await expect(access(tempDir)).resolves.toBeUndefined();
		const tempFile = getOrThrow(await env.createTempFile({ prefix: "prefix-", suffix: ".txt" }, BACKGROUND_CONTEXT));
		tempDirs.push(join(tempFile, ".."));
		await expect(access(tempFile)).resolves.toBeUndefined();
		expect(tempFile.endsWith(".txt")).toBe(true);
		expect(getOrThrow(await env.readTextFile(tempFile, BACKGROUND_CONTEXT))).toBe("");
	});

	it("honors createDir recursive false and remove recursive/force options", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const createResult = await env.createDir("missing/child", { recursive: false }, BACKGROUND_CONTEXT);
		expect(createResult.ok).toBe(false);
		if (!createResult.ok) expect(createResult.error).toMatchObject({ code: "not_found" });

		getOrThrow(await env.writeFile("dir/child/file.txt", "hello", BACKGROUND_CONTEXT));
		const removeDirectory = await env.remove("dir", { recursive: false }, BACKGROUND_CONTEXT);
		expect(removeDirectory.ok).toBe(false);
		getOrThrow(await env.remove("dir", { recursive: true }, BACKGROUND_CONTEXT));
		expect(getOrThrow(await env.exists("dir", BACKGROUND_CONTEXT))).toBe(false);

		const removeMissing = await env.remove("missing", { force: false }, BACKGROUND_CONTEXT);
		expect(removeMissing.ok).toBe(false);
		getOrThrow(await env.remove("missing", { force: true }, BACKGROUND_CONTEXT));
	});

	it("returns aborted results without side effects for pre-aborted file operations", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("file.txt", "hello", BACKGROUND_CONTEXT));
		const context = abortedContext();

		const results = await Promise.all([
			env.readTextFile("file.txt", context),
			env.readTextLines("file.txt", undefined, context),
			env.readBinaryFile("file.txt", context),
			env.openTextLineReader("file.txt", context),
			env.writeFile("other.txt", "hello", context),
			env.appendFile("file.txt", " world", context),
			env.truncateFile("file.txt", 1, context),
			env.flushFile("file.txt", context),
			env.flushDir(".", context),
			env.renameFile("file.txt", "renamed.txt", context),
			env.fileInfo("file.txt", context),
			env.listDir(".", context),
			env.canonicalPath("file.txt", context),
			env.exists("file.txt", context),
			env.createDir("dir", undefined, context),
			env.remove("file.txt", undefined, context),
			env.createTempDir(undefined, context),
			env.createTempFile(undefined, context),
		]);
		for (const result of results) {
			expect(result).toMatchObject({ ok: false, error: { code: "aborted" } });
		}
		expect(getOrThrow(await env.readTextFile("file.txt", BACKGROUND_CONTEXT))).toBe("hello");
		expect(getOrThrow(await env.listDir(".", BACKGROUND_CONTEXT)).map((entry) => entry.name)).toEqual(["file.txt"]);
	});

	// https://github.com/earendil-works/pi/issues/13228
	it("finishes a write aborted after it emptied the file", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const file = join(root, "file.txt");
		writeFileSync(file, "old");
		// Far over 512 KiB: Node 26 writes less than that in one step an abort cannot interrupt.
		const content = Buffer.alloc(32 * 1024 * 1024, "n");
		const controller = new AbortController();
		const writing = env.writeFile("file.txt", content, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		let settled = false;
		void writing.then(() => {
			settled = true;
		});
		while (!settled && statSync(file).size === 3) await new Promise((resolve) => setImmediate(resolve));
		controller.abort();

		expect(await writing).toEqual({ ok: true, value: undefined });
		expect(readFileSync(file).equals(content)).toBe(true);
	});

	it("truncates and extends files to exact byte sizes", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const bytes = new Uint8Array([0x61, 0xc3, 0xa9, 0x0a, 0x62, 0x0a]);
		getOrThrow(await env.writeFile("file.bin", bytes, BACKGROUND_CONTEXT));

		// Truncation is byte-exact even when the boundary splits a UTF-8 sequence.
		getOrThrow(await env.truncateFile("file.bin", 2, BACKGROUND_CONTEXT));
		expect([...getOrThrow(await env.readBinaryFile("file.bin", BACKGROUND_CONTEXT))]).toEqual([0x61, 0xc3]);

		getOrThrow(await env.truncateFile("file.bin", 4, BACKGROUND_CONTEXT));
		expect([...getOrThrow(await env.readBinaryFile("file.bin", BACKGROUND_CONTEXT))]).toEqual([0x61, 0xc3, 0, 0]);

		getOrThrow(await env.truncateFile("file.bin", 0, BACKGROUND_CONTEXT));
		expect(getOrThrow(await env.fileInfo("file.bin", BACKGROUND_CONTEXT)).size).toBe(0);
	});

	it("rejects invalid truncation sizes and never creates missing files", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("file.txt", "hello", BACKGROUND_CONTEXT));
		for (const size of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
			expect(await env.truncateFile("file.txt", size, BACKGROUND_CONTEXT)).toMatchObject({
				ok: false,
				error: { code: "invalid", path: join(root, "file.txt") },
			});
		}
		expect(getOrThrow(await env.readTextFile("file.txt", BACKGROUND_CONTEXT))).toBe("hello");

		expect(await env.truncateFile("missing.txt", 0, BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "not_found", path: join(root, "missing.txt") },
		});
		expect(getOrThrow(await env.exists("missing.txt", BACKGROUND_CONTEXT))).toBe(false);
	});

	it("flushes existing files without changing content and reports missing paths", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("file.txt", "durable", BACKGROUND_CONTEXT));
		getOrThrow(await env.flushFile("file.txt", BACKGROUND_CONTEXT));
		expect(getOrThrow(await env.readTextFile("file.txt", BACKGROUND_CONTEXT))).toBe("durable");

		expect(await env.flushFile("missing.txt", BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "not_found", path: join(root, "missing.txt") },
		});
		expect(getOrThrow(await env.exists("missing.txt", BACKGROUND_CONTEXT))).toBe(false);

		getOrThrow(await env.createDir("dir", undefined, BACKGROUND_CONTEXT));
		expect(await env.flushFile("dir", BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "is_directory" },
		});
	});

	it("flushes a directory, and refuses a file and a missing path", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.createDir("dir", undefined, BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("dir/file.txt", "durable", BACKGROUND_CONTEXT));
		const prototype = await fileHandlePrototype(join(root, "dir", "file.txt"));
		const originalSync = prototype.sync;
		const synced: FileHandle[] = [];
		const kinds: string[] = [];
		const sync = vi.spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
			synced.push(this);
			kinds.push((await this.stat()).isDirectory() ? "directory" : "file");
			return Reflect.apply(originalSync, this, []);
		});
		try {
			getOrThrow(await env.flushDir("dir", BACKGROUND_CONTEXT));
			// Synced through the directory's own handle, closed afterwards.
			expect(kinds).toEqual(["directory"]);
			expect(synced[0]?.fd).toBe(-1);
		} finally {
			sync.mockRestore();
		}
		expect(await env.flushDir("dir/file.txt", BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "not_directory", path: join(root, "dir", "file.txt") },
		});
		expect(await env.flushDir("missing", BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "not_found", path: join(root, "missing") },
		});
	});

	it.skipIf(process.platform === "win32")("refuses a FIFO in flushDir at once instead of blocking on it", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		execFileSync("mkfifo", [join(root, "pipe")]);
		// Opening the path before checking its kind would block on a FIFO.
		expect(await env.flushDir("pipe", BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "not_directory" },
		});
	});

	it("syncs through an opened handle, returns sync failures, and always closes the handle", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("file.txt", "durable", BACKGROUND_CONTEXT));
		const prototype = await fileHandlePrototype(join(root, "file.txt"));
		const originalSync = prototype.sync;
		const synced: FileHandle[] = [];
		const sync = vi.spyOn(prototype, "sync").mockImplementation(function (this: FileHandle) {
			synced.push(this);
			return Reflect.apply(originalSync, this, []);
		});

		getOrThrow(await env.flushFile("file.txt", BACKGROUND_CONTEXT));
		expect(sync).toHaveBeenCalledTimes(1);
		expect(synced[0]?.fd).toBe(-1);

		sync.mockImplementationOnce(function (this: FileHandle) {
			synced.push(this);
			return Promise.reject(Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" }));
		});
		expect(await env.flushFile("file.txt", BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "unknown", path: join(root, "file.txt"), message: "EIO: i/o error, fsync" },
		});
		expect(sync).toHaveBeenCalledTimes(2);
		expect(synced[1]?.fd).toBe(-1);
	});

	it("cleanup is best-effort", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		await expect(env.cleanup(BACKGROUND_CONTEXT)).resolves.toBeUndefined();
	});
});

describe("NodeExecutionEnv text line reader", () => {
	it("reports whether each line was newline-terminated and preserves carriage returns", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("lines.txt", "one\r\n\ntwo\npartial", BACKGROUND_CONTEXT));
		const reader = getOrThrow(await env.openTextLineReader("lines.txt", BACKGROUND_CONTEXT));
		try {
			const lines = [];
			for (let line = getOrThrow(await reader.readLine(BACKGROUND_CONTEXT)); line !== undefined; ) {
				lines.push(line);
				line = getOrThrow(await reader.readLine(BACKGROUND_CONTEXT));
			}
			expect(lines).toEqual([
				{ text: "one\r", terminated: true },
				{ text: "", terminated: true },
				{ text: "two", terminated: true },
				{ text: "partial", terminated: false },
			]);
			expect(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT))).toBeUndefined();
		} finally {
			await reader.close(BACKGROUND_CONTEXT);
		}
	});

	it("returns no lines for an empty file and one terminated empty line for a lone newline", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("empty.txt", "", BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("newline.txt", "\n", BACKGROUND_CONTEXT));

		const empty = getOrThrow(await env.openTextLineReader("empty.txt", BACKGROUND_CONTEXT));
		expect(getOrThrow(await empty.readLine(BACKGROUND_CONTEXT))).toBeUndefined();
		await empty.close(BACKGROUND_CONTEXT);

		const newline = getOrThrow(await env.openTextLineReader("newline.txt", BACKGROUND_CONTEXT));
		expect(getOrThrow(await newline.readLine(BACKGROUND_CONTEXT))).toEqual({ text: "", terminated: true });
		expect(getOrThrow(await newline.readLine(BACKGROUND_CONTEXT))).toBeUndefined();
		await newline.close(BACKGROUND_CONTEXT);
	});

	it("decodes split multi-byte characters and BOMs across long lines", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		// The reader uses 64 KiB chunks; place a four-byte character across the first boundary.
		const first = `${"a".repeat(64 * 1024 - 5)}😀${"tail".repeat(20_000)}\ufeff\r`;
		const second = `${"é".repeat(100_000)}\ufeff`;
		getOrThrow(await env.writeFile("large.txt", `\ufeff${first}\n\n${second}`, BACKGROUND_CONTEXT));
		const reader = getOrThrow(await env.openTextLineReader("large.txt", BACKGROUND_CONTEXT));
		try {
			expect(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT))).toEqual({ text: first, terminated: true });
			expect(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT))).toEqual({ text: "", terminated: true });
			expect(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT))).toEqual({ text: second, terminated: false });
			expect(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT))).toBeUndefined();
		} finally {
			await reader.close(BACKGROUND_CONTEXT);
		}
	});

	it.each([
		{
			phase: "the first chunk",
			content: "one\ntwo\n",
			readNumber: 1,
			lines: [
				{ text: "one", terminated: true },
				{ text: "two", terminated: true },
			],
		},
		{
			phase: "a split UTF-8 character after a decoded prefix",
			content: `${"a".repeat(64 * 1024 - 2)}😀tail\nnext\n`,
			readNumber: 2,
			lines: [
				{ text: `${"a".repeat(64 * 1024 - 2)}😀tail`, terminated: true },
				{ text: "next", terminated: true },
			],
		},
		{
			phase: "EOF with an incomplete UTF-8 character",
			content: new Uint8Array([0x61, 0xc3]),
			readNumber: 2,
			lines: [{ text: "a\ufffd", terminated: false }],
		},
	])("retries without consuming bytes when cancelled during $phase", async ({ content, readNumber, lines }) => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("lines.txt", content, BACKGROUND_CONTEXT));
		const prototype = await fileHandlePrototype(join(root, "lines.txt"));
		const read = prototype.read;
		let markStarted: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reads = 0;
		vi.spyOn(prototype, "read").mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
			if (++reads === readNumber) {
				markStarted();
				await gate;
			}
			return Reflect.apply(read, this, args);
		} as unknown as FileHandle["read"]);

		const reader = getOrThrow(await env.openTextLineReader("lines.txt", BACKGROUND_CONTEXT));
		try {
			const controller = new AbortController();
			const pending = reader.readLine(withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
			await started;
			controller.abort();
			release();
			expect(await pending).toMatchObject({ ok: false, error: { code: "aborted" } });
			for (const line of lines) expect(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT))).toEqual(line);
			expect(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT))).toBeUndefined();
		} finally {
			await reader.close(BACKGROUND_CONTEXT);
		}
	});

	it("rejects reads after close and closes idempotently", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile("lines.txt", "one\n", BACKGROUND_CONTEXT));
		const reader = getOrThrow(await env.openTextLineReader("lines.txt", BACKGROUND_CONTEXT));
		await reader.close(BACKGROUND_CONTEXT);
		await expect(reader.close(BACKGROUND_CONTEXT)).resolves.toBeUndefined();
		expect(await reader.readLine(BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "invalid", path: join(root, "lines.txt") },
		});
	});

	it("reports missing files when opening a reader", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		expect(await env.openTextLineReader("missing.txt", BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { code: "not_found", path: join(root, "missing.txt") },
		});
	});
});

describe("NodeExecutionEnv shell", () => {
	it("executes commands in cwd with env overrides", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const collected = await collectShellOutput(
			env,
			'printf \'%s\' "$NODE_ENV_TEST" > cwd-marker.txt; printf \'%s:%s\' "$PWD" "$NODE_ENV_TEST"',
			{ env: { NODE_ENV_TEST: "ok" } },
			BACKGROUND_CONTEXT,
		);
		const result = getOrThrow(collected.result);
		expect(result.exitCode).toBe(0);
		expect(readFileSync(join(root, "cwd-marker.txt"), "utf8")).toBe("ok");
		// Git Bash on Windows reports $PWD as an MSYS path (/tmp/...), not the Windows path.
		if (process.platform !== "win32") expect(collected.output).toBe(`${await realpath(root)}:ok`);
	});

	it.each([
		["a missing override preserves the base value", undefined, "x:/stale/parent.jsonl"],
		["an empty override shadows the base value", { PI_SESSION_FILE: "" }, "x:"],
		[
			"a string override replaces the base value",
			{ PI_SESSION_FILE: "/sessions/current.jsonl" },
			"x:/sessions/current.jsonl",
		],
	] as const)(
		"applies string shell environment overrides when %s",
		async (_description, overrides, expectedSessionFile) => {
			const root = createTempDir();
			const env = new NodeExecutionEnv({
				cwd: root,
				shellEnv: {
					PI_SESSION_FILE: "/stale/parent.jsonl",
					PI_CODING_AGENT: "true",
					PI_NODE_ENV_PRESERVED_TEST: "preserved",
				},
			});
			const collected = await collectShellOutput(
				env,
				`printf '%s:%s|%s|%s' "\${PI_SESSION_FILE+x}" "\${PI_SESSION_FILE-}" "$PI_CODING_AGENT" "$PI_NODE_ENV_PRESERVED_TEST"`,
				{ env: overrides },
				BACKGROUND_CONTEXT,
			);
			getOrThrow(collected.result);
			expect(collected.output).toBe(`${expectedSessionFile}|true|preserved`);
		},
	);

	it("can replace rather than inherit the default shell environment", async () => {
		const root = createTempDir();
		const inheritedKey = "PI_NODE_ENV_INHERITED_TEST";
		const configuredKey = "PI_NODE_ENV_CONFIGURED_TEST";
		const explicitKey = "PI_NODE_ENV_EXPLICIT_TEST";
		const previousInherited = process.env[inheritedKey];
		process.env[inheritedKey] = "host";
		try {
			const env = new NodeExecutionEnv({ cwd: root, shellEnv: { [configuredKey]: "configured" } });
			const collected = await collectShellOutput(
				env,
				`printf '%s:%s:%s' "\${${inheritedKey}-}" "\${${configuredKey}-}" "\${${explicitKey}-}"`,
				{ inheritEnv: false, env: { [explicitKey]: "explicit" } },
				BACKGROUND_CONTEXT,
			);
			getOrThrow(collected.result);
			expect(collected.output).toBe("::explicit");
		} finally {
			if (previousInherited === undefined) delete process.env[inheritedKey];
			else process.env[inheritedKey] = previousInherited;
		}
	});

	// #9490: legacy WSL detection must also handle a custom Windows directory.
	it.each([
		["C:\\Windows\\System32\\bash.exe", undefined, "-s"],
		["D:\\WinNT\\System32\\bash.exe", "D:\\WinNT", "-s"],
		["D:\\WinNT\\Sysnative\\bash.exe", "D:\\WinNT", "-s"],
		["D:\\WinNT\\System32\\bash.exe", "", "-c"],
		["E:\\Windows\\System32\\bash.exe", "D:\\WinNT", "-c"],
	] as const)("selects command transport for %s (SystemRoot=%j)", async (shellPath, systemRoot, expectedArg) => {
		if (process.platform === "win32") return;
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(
			await env.writeFile(
				shellPath,
				'#!/bin/sh\nprintf \'args:%s\\n\' "$*" >&2\nexec /bin/bash "$@"\n',
				BACKGROUND_CONTEXT,
			),
		);
		await chmod(join(root, shellPath), 0o755);

		const originalCwd = process.cwd();
		const originalPath = process.env.PATH;
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		try {
			process.chdir(root);
			process.env.PATH = `${root}${delimiter}${originalPath ?? ""}`;
			vi.stubEnv("SystemRoot", systemRoot);
			Object.defineProperty(process, "platform", {
				configurable: true,
				value: "win32",
			});

			const wslEnv = new NodeExecutionEnv({ cwd: root, shellPath });
			const nameExpansion = "$" + "{name}";
			const collected = await collectShellOutput(
				wslEnv,
				`name='World'; echo "Hello, ${nameExpansion}!"`,
				undefined,
				BACKGROUND_CONTEXT,
			);
			const result = getOrThrow(collected.result);
			expect(collected.output).toContain("Hello, World!");
			expect(collected.output).toContain(`args:${expectedArg}`);
			expect(result.exitCode).toBe(0);
		} finally {
			process.chdir(originalCwd);
			process.env.PATH = originalPath;
			vi.unstubAllEnvs();
			if (platformDescriptor) {
				Object.defineProperty(process, "platform", platformDescriptor);
			}
		}
	});

	// #12340: Git Bash cuts quoted arguments after about 8 KB and splits unquoted ones at newlines.
	it.skipIf(process.platform === "win32" && !existsSync(`${process.env.ProgramFiles}\\Git\\bin\\bash.exe`))(
		"passes Windows bash commands in an environment variable",
		async () => {
			const root = createTempDir();
			let shellPath = `${process.env.ProgramFiles}\\Git\\bin\\bash.exe`;
			const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
			if (process.platform !== "win32") {
				shellPath = join(root, "bash.exe");
				getOrThrow(
					await new NodeExecutionEnv({ cwd: root }).writeFile(
						shellPath,
						'#!/bin/sh\nprintf \'args:%s\\n\' "$1" >&2\nexec /bin/bash "$@"\n',
						BACKGROUND_CONTEXT,
					),
				);
				await chmod(shellPath, 0o755);
				Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			}
			try {
				const bashEnv = new NodeExecutionEnv({ cwd: root, shellPath });
				const command = `printf 'START\\n'; # ${"a ".repeat(10_000)}\ntrue\nprintf '%s\\n' "\${PI_BASH_COMMAND-unset}" DONE`;
				const collected = await collectShellOutput(bashEnv, command, { inheritEnv: false }, BACKGROUND_CONTEXT);
				const result = getOrThrow(collected.result);
				expect(collected.output.replace(/^args:.*\n/m, "")).toBe("START\nunset\nDONE\n");
				expect(result.exitCode).toBe(0);
			} finally {
				if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
			}
		},
	);

	it.skipIf(process.platform !== "win32")(
		"settles after the shell exits when a detached descendant retains inherited stdio",
		async () => {
			const root = createTempDir();
			const pidFile = join(root, "grandchild.pid");
			const env = new NodeExecutionEnv({ cwd: root });
			const controller = new AbortController();
			try {
				const collected = await withTimeout(
					collectShellOutput(
						env,
						createInheritedStdioCommand(pidFile),
						undefined,
						withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
					),
					3000,
					() => controller.abort(),
				);
				getOrThrow(collected.result);
				expect(collected.output).toContain("child-exiting");
			} finally {
				controller.abort();
				cleanupDetachedChild(pidFile);
			}
		},
	);

	// Descendants that inherit the pipes can outlive the shell (earendil-works/pi#5303 lost their output in coding-agent).
	// exec() reads what they write while they keep writing; once they fall silent, a descendant that still holds the
	// pipes no longer keeps it waiting.
	it.skipIf(process.platform === "win32")(
		"reads what descendants write after the shell exits and settles once they fall silent",
		async () => {
			const root = createTempDir();
			const env = new NodeExecutionEnv({ cwd: root });
			const started = Date.now();
			try {
				const collected = await collectShellOutput(
					env,
					`echo $$ > group.pid; mkfifo ready; sleep 3 & ${TICK_WRITER} & read _ < ready; exit 3`,
					undefined,
					BACKGROUND_CONTEXT,
				);
				expect(getOrThrow(collected.result)).toEqual({ exitCode: 3 });
				expect(collected.output).toBe(Array.from({ length: 10 }, (_, index) => `tick${index + 1}\n`).join(""));
				// Well before the silent `sleep 3` releases the pipes.
				expect(Date.now() - started).toBeLessThan(2000);
			} finally {
				// `sleep 3` outlives exec(); end what is left of its process group.
				try {
					process.kill(-Number.parseInt(readFileSync(join(root, "group.pid"), "utf8"), 10), "SIGKILL");
				} catch {}
			}
		},
	);

	it("cleanup terminates active shell processes", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const execution = env.exec("touch started; sleep 60", undefined, BACKGROUND_CONTEXT);
		try {
			await waitFor(async () => getOrThrow(await env.exists("started", BACKGROUND_CONTEXT)), 10_000);
		} finally {
			await env.cleanup(BACKGROUND_CONTEXT);
		}
		await expect(withTimeout(execution, 3000)).resolves.toMatchObject({ ok: true });
	});

	it("streams combined stdout and stderr", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const collected = await collectShellOutput(env, "printf out; printf err >&2", undefined, BACKGROUND_CONTEXT);
		expect(getOrThrow(collected.result)).toEqual({ exitCode: 0 });
		expect(collected.output).toContain("out");
		expect(collected.output).toContain("err");
	});

	it("decodes UTF-8 split across raw process chunks", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const script =
			"const b=Buffer.from('😀');process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),50)";
		const collected = await collectShellOutput(
			env,
			`${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
			undefined,
			BACKGROUND_CONTEXT,
		);
		expect(collected.output).toBe("😀");
	});

	it("reports a missing working directory before spawning", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: join(root, "missing") });
		const result = await env.exec("printf ok", undefined, BACKGROUND_CONTEXT);

		expect(result).toMatchObject({
			ok: false,
			error: { code: "spawn_error", message: expect.stringContaining("Working directory does not exist") },
		});
	});

	it("returns non-zero command exit codes as successful execution results", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const result = getOrThrow(await env.exec("exit 7", undefined, BACKGROUND_CONTEXT));
		expect(result).toEqual({ exitCode: 7 });
	});

	// Regression test for https://github.com/earendil-works/pi/issues/8992
	it.skipIf(process.platform === "win32")("maps signal-killed processes to a non-zero exit code", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const result = getOrThrow(await env.exec("kill -9 $$", undefined, BACKGROUND_CONTEXT));
		expect(result.exitCode).toBe(128 + 9);
	});

	it("returns timeout errors for commands exceeding the timeout", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const result = await env.exec("sleep 5", { timeout: 0.01 }, BACKGROUND_CONTEXT);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toMatchObject({ code: "timeout" });
			expect(result.error.exited).toBeUndefined();
		}
	});

	// Regression test for https://github.com/earendil-works/pi/issues/11613. Unix only: on Windows the timeout cannot
	// kill what the shell left running once the shell is gone, so the call would wait until its output pauses.
	it.skipIf(process.platform === "win32")(
		"gives the exit code and run time of a process that exited before a timeout its background output reached",
		async () => {
			const env = new NodeExecutionEnv({ cwd: createTempDir() });
			const ticker = `"${process.execPath}" -e "setInterval(() => console.log('tick'), 20)"`;
			const result = await env.exec(`${ticker} & sleep 0.2; exit 3`, { timeout: 1 }, BACKGROUND_CONTEXT);
			expect(result).toMatchObject({ ok: false, error: { code: "timeout", exited: { exitCode: 3 } } });
			const afterMs = result.ok ? undefined : result.error.exited?.afterMs;
			// Below the sleep: the shell already runs while spawn() returns, and the clock starts after that.
			expect(afterMs).toBeGreaterThanOrEqual(100);
			expect(afterMs).toBeLessThan(1000);
		},
	);

	it("rejects invalid timeouts before spawning", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_484]) {
			expect(await env.exec("touch spawned", { timeout }, BACKGROUND_CONTEXT)).toMatchObject({
				ok: false,
				error: { code: "timeout", message: expect.stringContaining("Invalid timeout") },
			});
		}
		expect(getOrThrow(await env.exists("spawned", BACKGROUND_CONTEXT))).toBe(false);
	});

	it("returns callback errors from exec stream handlers", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const result = await env.exec(
			"printf out",
			{
				onOutput: () => {
					throw new Error("callback failed");
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toMatchObject({ code: "callback_error", message: "callback failed" });
	});

	it("returns shell unavailable and spawn errors", async () => {
		const root = createTempDir();
		const missingShellEnv = new NodeExecutionEnv({ cwd: root, shellPath: join(root, "missing-shell") });
		const missingShell = await missingShellEnv.exec("printf ok", undefined, BACKGROUND_CONTEXT);
		expect(missingShell.ok).toBe(false);
		if (!missingShell.ok) expect(missingShell.error).toMatchObject({ code: "shell_unavailable" });

		const shellPath = join(root, "not-executable-shell");
		const env = new NodeExecutionEnv({ cwd: root });
		getOrThrow(await env.writeFile(shellPath, "not executable", BACKGROUND_CONTEXT));
		const spawnErrorEnv = new NodeExecutionEnv({ cwd: root, shellPath });
		const spawnError = await spawnErrorEnv.exec("printf ok", undefined, BACKGROUND_CONTEXT);
		expect(spawnError.ok).toBe(false);
		if (!spawnError.ok) expect(spawnError.error).toMatchObject({ code: "spawn_error" });
	});

	it("returns an aborted result for pre-aborted and aborted commands", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		expect(await env.exec("touch spawned", undefined, abortedContext())).toMatchObject({
			ok: false,
			error: { code: "aborted" },
		});
		expect(getOrThrow(await env.exists("spawned", BACKGROUND_CONTEXT))).toBe(false);

		const controller = new AbortController();
		const promise = env.exec("sleep 5", undefined, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		controller.abort();
		const result = await promise;
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toMatchObject({ code: "aborted" });
	});

	it.skipIf(process.platform === "win32")("ignores asynchronous taskkill spawn errors during abort", async () => {
		const root = createTempDir();
		const pidFile = join(root, "shell.pid");
		const controller = new AbortController();
		const env = new NodeExecutionEnv({ cwd: root, shellPath: "/bin/bash" });
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const previousSystemRoot = process.env.SystemRoot;
		process.env.SystemRoot = "/definitely/missing/windows";
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });

		let pid: number | undefined;
		try {
			const execution = env.exec(
				`echo $$ > ${toBashSingleQuotedArg(pidFile)}; exec sleep 60`,
				undefined,
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			);
			for (let attempt = 0; attempt < 100 && !existsSync(pidFile); attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(existsSync(pidFile)).toBe(true);

			controller.abort();
			await new Promise((resolve) => setTimeout(resolve, 0));
			pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
			process.kill(pid, "SIGKILL");

			const result = await execution;
			expect(result).toMatchObject({ ok: false, error: { code: "aborted" } });
		} finally {
			if (pid === undefined && existsSync(pidFile)) {
				pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
			}
			if (pid !== undefined && Number.isFinite(pid)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
			if (previousSystemRoot === undefined) delete process.env.SystemRoot;
			else process.env.SystemRoot = previousSystemRoot;
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	it("does not create a spill before output crosses its thresholds", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const result = getOrThrow(
			await env.exec(
				"printf short",
				{
					spill: { afterBytes: 100, afterLines: 10 },
				},
				BACKGROUND_CONTEXT,
			),
		);
		expect(result.spillPath).toBeUndefined();
	});

	it("preserves exact raw bytes in the spill while streaming decoded text", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const expected = [0x66, 0x80, 0x00, 0x6f];
		const result = getOrThrow(
			await env.exec(
				`${JSON.stringify(process.execPath)} -e "process.stdout.write(Buffer.from([${expected.join(",")}]))"`,
				{
					spill: { afterBytes: 1, afterLines: 10 },
				},
				BACKGROUND_CONTEXT,
			),
		);
		expect(result.spillPath).toBeDefined();
		tempDirs.push(join(result.spillPath!, ".."));
		expect([...getOrThrow(await env.readBinaryFile(result.spillPath!, BACKGROUND_CONTEXT))]).toEqual(expected);
	});

	it("reports the spill of a command that times out", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const result = await env.exec(
			"printf 12345678901234567890; sleep 5",
			{ timeout: 0.3, spill: { afterBytes: 10, afterLines: 10 } },
			BACKGROUND_CONTEXT,
		);
		expect(result).toMatchObject({ ok: false, error: { code: "timeout", spillPath: expect.any(String) } });
		const spillPath = (result as { error: { spillPath: string } }).error.spillPath;
		tempDirs.push(join(spillPath, ".."));
		expect(getOrThrow(await env.readTextFile(spillPath, BACKGROUND_CONTEXT))).toBe("12345678901234567890");
	});

	it("fails rather than silently losing a requested spill", async () => {
		const root = createTempDir();
		const env = new FailingSpillExecutionEnv({ cwd: root });
		const result = await env.exec(
			"printf 12345678901234567890",
			{
				spill: { afterBytes: 10, afterLines: 10 },
			},
			BACKGROUND_CONTEXT,
		);
		expect(result).toMatchObject({
			ok: false,
			error: { code: "unknown", message: expect.stringContaining("Failed to preserve complete shell output") },
		});
	});

	it("preserves complete large output in the spill", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const size = 500_000;
		const result = getOrThrow(
			await env.exec(
				`${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(${size}))"`,
				{
					spill: { afterBytes: 10, afterLines: 10 },
				},
				BACKGROUND_CONTEXT,
			),
		);
		expect(result.spillPath).toBeDefined();
		tempDirs.push(join(result.spillPath!, ".."));
		expect(getOrThrow(await env.readTextFile(result.spillPath!, BACKGROUND_CONTEXT))).toHaveLength(size);
	});

	it("streams every line and spills them all once output crosses its line threshold", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const collected = await collectShellOutput(
			env,
			"i=1; while [ $i -le 15000 ]; do echo line-$i; i=$((i+1)); done",
			{ spill: { afterBytes: 1024 * 1024, afterLines: 100 } },
			BACKGROUND_CONTEXT,
		);
		const result = getOrThrow(collected.result);
		expect(collected.output).toBe(Array.from({ length: 15000 }, (_, index) => `line-${index + 1}\n`).join(""));
		expect(result.spillPath).toBeDefined();
		tempDirs.push(join(result.spillPath!, ".."));
		const spilled = getOrThrow(await env.readTextLines(result.spillPath!, undefined, BACKGROUND_CONTEXT));
		expect(spilled).toHaveLength(15000);
		expect(spilled.at(-1)).toBe("line-15000");
	});

	it("pipes ShellExecOptions.stdin", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });

		const pipedStr = await collectShellOutput(env, "cat", { stdin: "hello-stdin\n" }, BACKGROUND_CONTEXT);
		expect(getOrThrow(pipedStr.result).exitCode).toBe(0);
		expect(pipedStr.output).toBe("hello-stdin\n");

		const pipedBytes = await collectShellOutput(
			env,
			"cat",
			{ stdin: new TextEncoder().encode("bytes-stdin") },
			BACKGROUND_CONTEXT,
		);
		expect(getOrThrow(pipedBytes.result).exitCode).toBe(0);
		expect(pipedBytes.output).toBe("bytes-stdin");

		if (process.platform !== "win32") {
			const wslShellPath = "C:\\Windows\\System32\\bash.exe";
			getOrThrow(await env.writeFile(wslShellPath, '#!/bin/sh\nexec /bin/bash "$@"\n', BACKGROUND_CONTEXT));
			await chmod(join(root, wslShellPath), 0o755);
			const originalCwd = process.cwd();
			try {
				process.chdir(root);
				vi.stubEnv("SystemRoot", undefined);
				const stdinShellEnv = new NodeExecutionEnv({ cwd: root, shellPath: wslShellPath });
				const conflict = await stdinShellEnv.exec("echo hi", { stdin: "conflict" }, BACKGROUND_CONTEXT);
				expect(conflict.ok).toBe(false);
				if (!conflict.ok) expect(conflict.error.message).toContain("stdin");
			} finally {
				process.chdir(originalCwd);
				vi.unstubAllEnvs();
			}
		}
	});
});

describe("file mutation queues", () => {
	// Node's path lookups don't install abort listeners. A listener still attached means the call is waiting
	// on its predecessors, not merely still resolving a path.
	async function waitUntilQueued(signal: AbortSignal): Promise<void> {
		await waitFor(async () => getEventListeners(signal, "abort").length > 0, 2000);
	}

	async function hold(env: NodeExecutionEnv, paths: readonly string[]) {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const writer = withFileMutationQueues(
			env,
			paths,
			async () => {
				started.resolve();
				await release.promise;
			},
			BACKGROUND_CONTEXT,
		);
		await Promise.race([started.promise, writer]);
		return async () => {
			release.resolve();
			await writer;
		};
	}

	it("serializes single-file mutations", async () => {
		const root = createTempDir();
		const env = new NodeExecutionEnv({ cwd: root });
		const order: string[] = [];
		const target = join(root, "queued.txt");
		const started1 = Promise.withResolvers<void>();
		const release1 = Promise.withResolvers<void>();
		const first = withFileMutationQueue(
			env,
			target,
			async () => {
				order.push("start-1");
				started1.resolve();
				await release1.promise;
				order.push("end-1");
			},
			BACKGROUND_CONTEXT,
		);
		await started1.promise;
		const { signal } = new AbortController();
		const second = withFileMutationQueue(
			env,
			target,
			async () => {
				order.push("start-2");
				order.push("end-2");
			},
			withAbortSignal(signal, BACKGROUND_CONTEXT),
		);
		try {
			await waitUntilQueued(signal);
			expect(order).toEqual(["start-1"]);
		} finally {
			release1.resolve();
		}
		await Promise.all([first, second]);
		expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
	});

	it("serializes simultaneous reverse-ordered batches without deadlocking", async () => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		const { signal } = new AbortController();
		const started: string[] = [];
		const release = Promise.withResolvers<void>();
		const run = (paths: string[]) =>
			withFileMutationQueues(
				env,
				paths,
				async () => {
					started.push(paths[0]);
					await release.promise;
				},
				withAbortSignal(signal, BACKGROUND_CONTEXT),
			);
		const both = Promise.all([run(["a", "b"]), run(["b", "a"])]);
		try {
			await waitFor(async () => started.length > 0, 2000);
			await waitUntilQueued(signal);
			expect(started).toHaveLength(1);
		} finally {
			release.resolve();
		}
		await both;
		expect(started.sort()).toEqual(["a", "b"]);
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
	});

	it("runs a disjoint batch and an empty batch while a writer holds another file", async () => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		const release = await hold(env, ["a"]);
		try {
			for (const paths of [["b"], []]) {
				const run = withFileMutationQueues(env, paths, async () => "ran", BACKGROUND_CONTEXT);
				await expect(withTimeout(run, 2000)).resolves.toBe("ran");
			}
		} finally {
			await release();
		}
	});

	it("serializes duplicate paths and symlink aliases against concurrent writes without self-deadlock", async () => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		getOrThrow(await env.writeFile("target", "before", BACKGROUND_CONTEXT));
		await symlink(join(env.cwd, "target"), join(env.cwd, "link"));
		const release = await hold(env, ["link", "target", "target"]);
		const { signal } = new AbortController();
		const waiter = withFileMutationQueue(
			env,
			"target",
			() => env.writeFile("target", "after", BACKGROUND_CONTEXT),
			withAbortSignal(signal, BACKGROUND_CONTEXT),
		);
		try {
			await waitUntilQueued(signal);
			expect(getOrThrow(await env.readTextFile("target", BACKGROUND_CONTEXT))).toBe("before");
		} finally {
			await release();
		}
		await withTimeout(waiter, 2000);
		expect(getOrThrow(await env.readTextFile("target", BACKGROUND_CONTEXT))).toBe("after");
	});

	it("serializes reservations of a self-looping symlink through a directory alias", async () => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		mkdirSync(join(env.cwd, "real"));
		await symlink("real", join(env.cwd, "alias"), "dir");
		await symlink("loop", join(env.cwd, "real", "loop"));
		const release = await hold(env, ["real/loop"]);
		const { signal } = new AbortController();
		const run = vi.fn(async () => {});
		const waiter = withFileMutationQueues(env, ["alias/loop"], run, withAbortSignal(signal, BACKGROUND_CONTEXT));
		try {
			// Wait past the path lookup's abort listener before checking that the writer is blocked.
			const [lookup] = getEventListeners(signal, "abort");
			await waitFor(async () => getEventListeners(signal, "abort")[0] !== lookup, 2000);
			expect(run).not.toHaveBeenCalled();
		} finally {
			await release();
		}
		await waiter;
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("preserves the canonical path error for a child of a looping symlink", async () => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		await symlink("loop", join(env.cwd, "loop"), "dir");
		const run = vi.fn(async () => {});
		await expect(withFileMutationQueues(env, ["loop/child"], run, BACKGROUND_CONTEXT)).rejects.toMatchObject({
			path: join(env.cwd, "loop", "child"),
			cause: { syscall: "realpath" },
		});
		expect(run).not.toHaveBeenCalled();
	});

	it.each(["single", "edit", "write"])("holds the second file of a batch against %s", async (operation) => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		getOrThrow(await env.writeFile("b", "before", BACKGROUND_CONTEXT));
		const release = await hold(env, ["a", "b"]);
		const { signal } = new AbortController();
		const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
		// Both tools use only the invocation's environment.
		const api = { env } as unknown as ToolExecutionApi;
		const mutation =
			operation === "edit"
				? createEditTool().execute({ path: "b", edits: [{ oldText: "before", newText: "after" }] }, api, context)
				: operation === "write"
					? createWriteTool().execute({ path: "b", content: "after" }, api, context)
					: withFileMutationQueue(env, "b", () => env.writeFile("b", "after", context), context);
		try {
			await waitUntilQueued(signal);
			expect(getOrThrow(await env.readTextFile("b", BACKGROUND_CONTEXT))).toBe("before");
		} finally {
			await release();
		}
		await mutation;
		expect(getOrThrow(await env.readTextFile("b", BACKGROUND_CONTEXT))).toBe("after");
	});

	it("rejects a pre-aborted call before looking up paths or running an empty batch", async () => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		const absolute = vi.spyOn(env, "absolutePath");
		const context = withAbortSignal(AbortSignal.abort("cancelled"), BACKGROUND_CONTEXT);
		const run = vi.fn(async () => {});
		for (const paths of [["a"], []]) {
			await expect(withFileMutationQueues(env, paths, run, context)).rejects.toThrow("Operation aborted");
		}
		expect(absolute).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
	});

	it("honors cancellation while canonical path resolution is still pending", async () => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		getOrThrow(await env.writeFile("a", "", BACKGROUND_CONTEXT));
		const release = await hold(env, ["a"]);
		const controller = new AbortController();
		const reason = new Error("cancelled during lookup");
		const lookupStarted = Promise.withResolvers<void>();
		const lookupRelease = Promise.withResolvers<void>();
		const canonical = env.canonicalPath.bind(env);
		vi.spyOn(env, "canonicalPath").mockImplementationOnce(async (path, context) => {
			lookupStarted.resolve();
			await lookupRelease.promise;
			return canonical(path, context);
		});
		const run = vi.fn(async () => {});
		const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		try {
			const pending = withFileMutationQueues(env, ["a"], run, context);
			await lookupStarted.promise;
			controller.abort(reason);
			await expect(withTimeout(pending, 2000)).rejects.toBe(reason);
			expect(run).not.toHaveBeenCalled();
		} finally {
			lookupRelease.resolve();
			await release();
		}
	});

	it.each(["single", "batch"])("aborts a queued %s without letting followers bypass the writer", async (kind) => {
		const env = new NodeExecutionEnv({ cwd: createTempDir() });
		const release = await hold(env, ["b"]);
		const controller = new AbortController();
		const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		const reason = new Error("cancelled while queued");
		const run = vi.fn(async () => {});
		const waiter =
			kind === "single"
				? withFileMutationQueue(env, "b", run, context)
				: withFileMutationQueues(env, ["a", "b"], run, context);
		const follow = vi.fn(async () => {});
		const followers: Promise<void>[] = [];
		try {
			await waitUntilQueued(controller.signal);
			controller.abort(reason);
			await expect(withTimeout(waiter, 2000)).rejects.toBe(reason);
			// Even a new arrival after the rejection must wait on the abandoned reservation.
			for (const path of kind === "single" ? ["b"] : ["b", "a"]) {
				const { signal } = new AbortController();
				followers.push(withFileMutationQueue(env, path, follow, withAbortSignal(signal, BACKGROUND_CONTEXT)));
				await waitUntilQueued(signal);
			}
			expect(follow).not.toHaveBeenCalled();
		} finally {
			await release();
		}
		await Promise.all(followers);
		expect(follow).toHaveBeenCalledTimes(followers.length);
		expect(run).not.toHaveBeenCalled();
	});
});
