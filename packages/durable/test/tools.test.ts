// Ported from packages/agent/test/harness/tools.test.ts and adapted to ToolRegistration: tools take the environment
// from `api.env`, stream through `api.output()`, and report notices as diagnostics instead of content text.
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { OutputBuffer } from "@earendil-works/chord/output";
import type {
	ToolDiagnostic,
	ToolExecutionApi,
	ToolExecutionResult,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import { applyPatch } from "diff";
import { afterAll, describe, expect, it } from "vitest";
import {
	type ExecutionEnv,
	ExecutionError,
	err,
	type FileError,
	getOrThrow,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	type ShellOutputSkip,
	type ShellOutputWindow,
} from "../src/env/index.ts";
import { NodeExecutionEnv } from "../src/env/node.ts";
import { withFileMutationQueue } from "../src/tools/file-mutation-queue.ts";
import { detectSupportedImageMimeType } from "../src/tools/image.ts";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createPowerShellTool,
	createReadTool,
	createWriteTool,
} from "../src/tools/index.ts";
import { DEFAULT_MAX_LINES } from "../src/truncate.ts";

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function createTempDir(): string {
	const dir = join(tmpdir(), `pi-durable-tools-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	tempDirs.push(dir);
	return dir;
}

function createEnv(): NodeExecutionEnv {
	return new NodeExecutionEnv({ cwd: createTempDir() });
}

const SHELL_IDENTITY = {
	PI_SESSION_ID: "1",
	PI_SESSION_FILE: "",
	PI_PROVIDER: "",
	PI_MODEL: "",
	PI_REASONING_LEVEL: "off",
};

/** A minimal execution API: the environment, collected output and diagnostics, and nothing durable. */
function fakeApi(
	env: ExecutionEnv | undefined,
	limits?: ToolRegistration["outputLimits"],
): {
	api: ToolExecutionApi;
	output: string[];
	diagnostics: ToolDiagnostic[];
} {
	const output: string[] = [];
	const diagnostics: ToolDiagnostic[] = [];
	const bounded =
		limits === undefined
			? undefined
			: new OutputBuffer({
					maxLines: limits.maxLines ?? DEFAULT_MAX_LINES,
					maxBytes: limits.maxBytes ?? 50 * 1024,
					retain: limits.retain ?? "head",
				});
	const api = {
		taskId: 1,
		conversationId: 1,
		callId: "call",
		caller: "model",
		env,
		outputWindow:
			limits === undefined
				? undefined
				: {
						maxLines: limits.maxLines ?? DEFAULT_MAX_LINES,
						maxBytes: limits.maxBytes ?? 50 * 1024,
						retain: limits.retain ?? "head",
					},
		output: (chunk: string | Uint8Array) => {
			const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
			output.push(text);
			bounded?.push(text);
		},
		retainedOutput: () => {
			if (bounded !== undefined) return bounded.snapshot();
			const text = output.join("");
			return {
				text,
				truncated: false,
				droppedBytes: 0,
				droppedLines: 0,
				totalBytes: new TextEncoder().encode(text).byteLength,
				totalLines: text === "" ? 0 : text.split("\n").length,
				outputBytes: new TextEncoder().encode(text).byteLength,
				outputLines: text === "" ? 0 : text.split("\n").length,
				lastLinePartial: false,
				firstLineBytes: 0,
			};
		},
		diagnostic: (diagnostic: ToolDiagnostic) => diagnostics.push(diagnostic),
		details: async () => {},
		// No model: `read` treats it as one that sees images.
		agent: async () => ({ thinkingLevel: "off" }),
	} as unknown as ToolExecutionApi;
	return { api, output, diagnostics };
}

async function run(
	tool: ToolRegistration,
	args: JsonValue,
	env: ExecutionEnv | undefined,
	context: Context = BACKGROUND_CONTEXT,
): Promise<ToolExecutionResult & { streamed: string[]; reported: ToolDiagnostic[] }> {
	const { api, output, diagnostics } = fakeApi(env, tool.outputLimits);
	// The coding tools never park.
	const result = (await tool.execute(args, api, context)) as ToolExecutionResult;
	return { ...result, streamed: output, reported: diagnostics };
}

/** Run a tool expected to throw; returns the error with what it streamed and reported first. */
async function runFailing(
	tool: ToolRegistration,
	args: JsonValue,
	env: ExecutionEnv,
): Promise<{ error: Error; streamed: string[]; reported: ToolDiagnostic[] }> {
	const { api, output, diagnostics } = fakeApi(env);
	try {
		await tool.execute(args, api, BACKGROUND_CONTEXT);
	} catch (error) {
		return { error: error as Error, streamed: output, reported: diagnostics };
	}
	throw new Error("Expected the tool to throw");
}

function textOutput(result: ToolExecutionResult): string {
	return (result.output ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function diagnosticText(result: ToolExecutionResult): string {
	return (result.diagnostics ?? []).map((diagnostic) => diagnostic.message).join("\n");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

class SlowReadExecutionEnv extends NodeExecutionEnv {
	override async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
		await delay(20);
		return super.readBinaryFile(path, context);
	}
}

class BlockingWriteExecutionEnv extends NodeExecutionEnv {
	readonly firstWriteStarted = deferred();
	readonly finishFirstWrite = deferred();
	secondWriteStarted = false;

	override async writeFile(
		path: string,
		content: string | Uint8Array,
		context: Context,
	): Promise<Result<void, FileError>> {
		if (content === "first\n") {
			this.firstWriteStarted.resolve();
			await this.finishFirstWrite.promise;
		} else if (content === "second\n") {
			this.secondWriteStarted = true;
		}
		return super.writeFile(path, content, context);
	}
}

class BlockingEditExecutionEnv extends NodeExecutionEnv {
	readonly firstEditWriteStarted = deferred();
	readonly finishFirstEditWrite = deferred();
	firstEditWriteSettled = false;
	secondEditWriteStarted = false;

	override async writeFile(
		path: string,
		content: string | Uint8Array,
		context: Context,
	): Promise<Result<void, FileError>> {
		if (content === "ALPHA\nbeta\n") {
			this.firstEditWriteStarted.resolve();
			await this.finishFirstEditWrite.promise;
			const result = await super.writeFile(path, content, BACKGROUND_CONTEXT);
			this.firstEditWriteSettled = true;
			return result;
		}
		if (content === "ALPHA\nBETA\n" || content === "alpha\nBETA\n") {
			this.secondEditWriteStarted = true;
		}
		return super.writeFile(path, content, context);
	}
}

const TRUNCATED_OUTPUT_LINES = DEFAULT_MAX_LINES + 1;

class TimeoutOutputExecutionEnv extends NodeExecutionEnv {
	override async exec(
		_command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		const output = `${Array.from({ length: TRUNCATED_OUTPUT_LINES }, (_, index) => `line-${index + 1}`).join("\n")}\n`;
		const spillPath = getOrThrow(await this.createTempFile({ prefix: "timeout-", suffix: ".log" }, context));
		getOrThrow(await this.writeFile(spillPath, output, context));
		options?.onOutput?.(output, context, { stream: "stdout" });
		const error = new ExecutionError("timeout", `timeout:${options?.timeout}`);
		error.spillPath = spillPath;
		return err(error);
	}
}

/** Times out every command as an environment does whose shell exited with code 3 after 0.24 s. */
class ExitedBeforeTimeoutEnv extends NodeExecutionEnv {
	override async exec(
		_command: string | readonly string[],
		options: ShellExecOptions | undefined,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		const error = new ExecutionError("timeout", `timeout:${options?.timeout}`);
		error.exited = { exitCode: 3, afterMs: 240 };
		return err(error);
	}
}

describe("durable tools", () => {
	it.each([
		{ create: createBashTool, command: "rg needle src", label: "bash" },
		{ create: createPowerShellTool, command: "Get-ChildItem src -Recurse", label: "PowerShell" },
	])("passes the bounded search timeout to the $label environment", async ({ create, command }) => {
		const timeouts: (number | undefined)[] = [];
		const env = new (class extends NodeExecutionEnv {
			override async exec(
				_command: string | readonly string[],
				options: ShellExecOptions | undefined,
			): Promise<Result<ShellExecResult, ExecutionError>> {
				timeouts.push(options?.timeout);
				const error = new ExecutionError("timeout", `timeout:${options?.timeout}`);
				error.exited = { exitCode: 3, afterMs: 240 };
				return err(error);
			}
		})({ cwd: process.cwd() });
		const tool = create({ commandPrefix: "prepare-runtime" });
		const defaulted = await runFailing(tool, { command }, env);
		const explicit = await runFailing(tool, { command, timeout: 0.5 }, env);
		const capped = await runFailing(tool, { command, timeout: 200 }, env);
		expect(timeouts).toEqual([30, 0.5, 60]);
		expect(defaulted.error.message).toMatch(/^Command timed out after 30 seconds \(search command limit\)/);
		expect(explicit.error.message).toMatch(/^Command timed out after 0.5 seconds\./);
		expect(capped.error.message).toMatch(
			/^Command timed out after 60 seconds \(maximum search command limit; requested 200s was capped\)\. The shell exited with code 3 after 0.2 seconds/,
		);
		expect(capped.error.message).toContain("The search process group was terminated.\n\n");
		expect(capped.error.message).toContain("Narrow the root path to a specific subdirectory");
		expect(capped.error.message).not.toContain("background_command");
	});

	it("fail with an ordinary error when no environment is configured", async () => {
		await expect(run(createReadTool(), { path: "x" }, undefined)).rejects.toThrow("No execution environment");
	});

	describe("read", () => {
		it.each(["GIF87a", "GIF89a"])("detects the complete %s signature", (signature) => {
			expect(detectSupportedImageMimeType(Buffer.from(signature, "ascii"))).toBe("image/gif");
		});

		it("reads text with offsets and limits and reports continuation as a diagnostic", async () => {
			const env = createEnv();
			getOrThrow(
				await env.writeFile(
					"test.txt",
					Array.from({ length: 100 }, (_, index) => `Line ${index + 1}`).join("\n"),
					BACKGROUND_CONTEXT,
				),
			);
			const result = await run(createReadTool(), { path: "test.txt", offset: 41, limit: 20 }, env);
			const output = textOutput(result);
			expect(output).not.toContain("Line 40");
			expect(output).toContain("Line 41");
			expect(output).toContain("Line 60");
			expect(output).not.toContain("Line 61");
			expect(output).not.toContain("more lines");
			expect(diagnosticText(result)).toBe("40 more lines in file. Use offset=61 to continue.");
		});

		it("truncates large text by line count", async () => {
			const env = createEnv();
			getOrThrow(
				await env.writeFile(
					"large.txt",
					Array.from({ length: 2500 }, (_, index) => `Line ${index + 1}`).join("\n"),
					BACKGROUND_CONTEXT,
				),
			);
			const result = await run(createReadTool(), { path: "large.txt" }, env);
			expect(diagnosticText(result)).toBe("Showing lines 1-2000 of 2500. Use offset=2001 to continue.");
			expect(result.diagnostics?.[0]?.code).toBe("truncated");
			expect((result.details as { truncation?: unknown } | undefined)?.truncation).toMatchObject({
				truncated: true,
				truncatedBy: "lines",
				totalLines: 2500,
				outputLines: 2000,
			});
		});

		it("does not count a trailing newline as an extra line at the truncation limit", async () => {
			const env = createEnv();
			getOrThrow(
				await env.writeFile(
					"exact.txt",
					`${Array.from({ length: 2000 }, () => "x").join("\n")}\n`,
					BACKGROUND_CONTEXT,
				),
			);
			const result = await run(createReadTool(), { path: "exact.txt" }, env);
			expect(result.details).toBeUndefined();
			expect(result.diagnostics).toEqual([]);
		});

		it("shows the start of a line longer than the byte limit", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("long.txt", `${"é".repeat(40_000)}\nnext\n`, BACKGROUND_CONTEXT));
			const result = await run(createReadTool(), { path: "long.txt" }, env);
			const text = textOutput(result);
			// Two-byte characters: the cut lands on a character boundary at or below the limit.
			expect(text).toBe("é".repeat(25_600));
			expect(diagnosticText(result)).toBe(
				"Line 1 is 78.1KB, exceeds the 50.0KB limit; showing its first 50.0KB. Use bash: sed -n '1p' long.txt | tail -c +51201",
			);
			expect((result.details as { truncation: object }).truncation).toMatchObject({
				truncated: true,
				firstLineExceedsLimit: true,
				outputBytes: 51_200,
				outputLines: 1,
			});
			expect(result.details).not.toHaveProperty("truncation.content");
		});

		it("truncates by the line and byte limits it was made with, and says them in its description", async () => {
			const env = createEnv();
			const lines = Array.from({ length: 100 }, (_, index) => `Line ${index + 1}`).join("\n");
			getOrThrow(await env.writeFile("lines.txt", lines, BACKGROUND_CONTEXT));
			const byLines = createReadTool({ maxLines: 10 });
			expect(byLines.description).toContain("truncated to 10 lines or 50KB");
			expect(byLines.outputLimits).toEqual({ maxLines: 10, maxBytes: 50 * 1024 });
			const result = await run(byLines, { path: "lines.txt" }, env);
			expect(textOutput(result).split("\n")).toHaveLength(10);
			expect(diagnosticText(result)).toBe("Showing lines 1-10 of 100. 90 lines remain. Use offset=11 to continue.");
			const byBytes = createReadTool({ maxBytes: 64 });
			expect(byBytes.description).toContain("truncated to 2000 lines or 64B");
			const cut = await run(byBytes, { path: "lines.txt" }, env);
			expect(Buffer.byteLength(textOutput(cut))).toBeLessThanOrEqual(64);
			expect(diagnosticText(cut)).toMatch(/^Showing lines 1-\d+ of 100 \(64B limit\)/);
			// More than the defaults: a read past 2000 lines returns them all.
			getOrThrow(
				await env.writeFile(
					"large.txt",
					Array.from({ length: 2500 }, (_, index) => `Line ${index + 1}`).join("\n"),
					BACKGROUND_CONTEXT,
				),
			);
			const whole = await run(createReadTool({ maxLines: 5000 }), { path: "large.txt" }, env);
			expect(textOutput(whole)).toContain("Line 2500");
			expect(result.diagnostics?.[0]?.code).toBe("truncated");
			expect(whole.diagnostics).toEqual([]);
		});

		it("recovers the tail for offsets past the end with and without limit without consuming output lines", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("short.txt", "one\ntwo\nthree", BACKGROUND_CONTEXT));
			const recovered = await run(createReadTool(), { path: "short.txt", offset: 100 }, env);
			expect(diagnosticText(recovered)).toContain(
				"Offset 100 is past the end: the file has 3 lines. Reading from line 1 instead.",
			);
			expect(textOutput(recovered)).toBe("one\ntwo\nthree");
			expect(recovered.structuredOutput).toBe("one\ntwo\nthree");

			const withLimit = await run(createReadTool(), { path: "short.txt", offset: 100, limit: 2 }, env);
			expect(diagnosticText(withLimit)).toContain(
				"Offset 100 is past the end: the file has 3 lines. Reading from line 2 instead.",
			);
			expect(textOutput(withLimit)).toBe("two\nthree");
			expect(withLimit.structuredOutput).toBe("two\nthree");

			// A 10-line past-EOF tail request with maxLines=10 returns all 10 file lines cleanly (notice stays in diagnostics).
			const lines25 = Array.from({ length: 25 }, (_, i) => `line-${i + 1}`).join("\n");
			getOrThrow(await env.writeFile("tail25.txt", lines25, BACKGROUND_CONTEXT));
			const tail10 = await run(
				createReadTool({ maxLines: 10 }),
				{ path: "tail25.txt", offset: 100, limit: 10 },
				env,
			);
			expect(textOutput(tail10).split("\n")).toEqual(Array.from({ length: 10 }, (_, i) => `line-${i + 16}`));
			expect(diagnosticText(tail10)).toContain("Reading from line 16 instead.");
			expect(tail10.diagnostics?.some((d) => d.code === "truncated")).toBe(false);
		});

		it("clamps non-positive/fractional offset and limit cleanly with integer continuation offsets", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("a.txt", "one\ntwo\nthree\nfour\n", BACKGROUND_CONTEXT));
			const clamped = await run(createReadTool(), { path: "a.txt", offset: -4, limit: 1.5 }, env);
			expect(textOutput(clamped)).toBe("one");
			expect(diagnosticText(clamped)).toBe("3 more lines in file. Use offset=2 to continue.");
			const nanLimit = await run(createReadTool(), { path: "a.txt", offset: -4, limit: Number.NaN }, env);
			expect(textOutput(nanLimit)).toBe("");
			expect(nanLimit.diagnostics).toEqual([]);

			// Fractional offset uses the actual sliced integer line index for truncation and first-line-too-large hints.
			const truncFractional = await run(createReadTool({ maxLines: 2 }), { path: "a.txt", offset: 1.5 }, env);
			expect(textOutput(truncFractional)).toBe("one\ntwo");
			expect(diagnosticText(truncFractional)).toBe("Showing lines 1-2 of 4. Use offset=3 to continue.");

			getOrThrow(await env.writeFile("long-line.txt", `${"x".repeat(120)}\nsecond\n`, BACKGROUND_CONTEXT));
			const longFractional = await run(
				createReadTool({ maxBytes: 40 }),
				{ path: "long-line.txt", offset: 1.5 },
				env,
			);
			expect(textOutput(longFractional)).toBe("x".repeat(40));
			expect(diagnosticText(longFractional)).toContain(
				"Line 1 is 120B, exceeds the 40B limit; showing its first 40B.",
			);
			expect(diagnosticText(longFractional)).toContain("sed -n '1p' long-line.txt | tail -c +41");
		});

		it("selects JSON and JSONC subtrees and fields via json.path and json.fields", async () => {
			const env = createEnv();
			getOrThrow(
				await env.writeFile(
					"data.jsonc",
					`// comment\n{\n  "rows": [\n    { "id": 1, "name": "alpha", "secret": "x" },\n    { "id": 2, "name": "beta", "secret": "y" }\n  ],\n  "a/b": { "c~d": 42 },\n}\n`,
					BACKGROUND_CONTEXT,
				),
			);
			const filtered = await run(
				createReadTool(),
				{ path: "data.jsonc", json: { path: "/rows", fields: ["id", "name"] } },
				env,
			);
			expect(JSON.parse(textOutput(filtered))).toEqual([
				{ id: 1, name: "alpha" },
				{ id: 2, name: "beta" },
			]);
			const escaped = await run(createReadTool(), { path: "data.jsonc", json: { path: "/a~1b/c~0d" } }, env);
			expect(textOutput(escaped)).toBe("42");
			await expect(run(createReadTool(), { path: "data.jsonc", json: { path: "/missing" } }, env)).rejects.toThrow(
				/does not exist/,
			);

			// Oversized JSON files fail before allocating/reading the file body into memory.
			let fullReadCalled = false;
			const hugeJsonEnv = Object.create(env) as NodeExecutionEnv;
			hugeJsonEnv.openBinaryReader = async (path, options, ctx) => {
				const opened = await env.openBinaryReader(path, options, ctx);
				if (!opened.ok) return opened;
				const reader = opened.value;
				const origRead = reader.read.bind(reader);
				reader.info = async (infoCtx) => {
					const info = await env.fileInfo(path, infoCtx);
					if (!info.ok) return info;
					return { ok: true, value: { ...info.value, size: 11 * 1024 * 1024 } };
				};
				reader.read = async (pos, len, readCtx) => {
					if (len > 4096) fullReadCalled = true;
					return origRead(pos, len, readCtx);
				};
				return opened;
			};
			await expect(run(createReadTool(), { path: "data.jsonc", json: {} }, hugeJsonEnv)).rejects.toThrow(
				/JSON selection: file is too large/,
			);
			expect(fullReadCalled).toBe(false);
		});

		it("names up to 5 remaining pages in continuation notices and bounds lookahead on a giant line", async () => {
			const env = createEnv();
			const content = Array.from({ length: 35 }, (_, index) => `line-${index + 1}`).join("\n");
			getOrThrow(await env.writeFile("pages.txt", content, BACKGROUND_CONTEXT));
			const tool = createReadTool({ maxLines: 10 });
			const res = await run(tool, { path: "pages.txt" }, env);
			expect(diagnosticText(res)).toContain("call read at offsets 11, 21 and 31 in one response");
			// Unpaged read under 1 MiB delivers full uncut content in structuredOutput.
			expect(res.structuredOutput).toBe(content);
			// Explicit limit caps structuredOutput to the requested page.
			const limited = await run(tool, { path: "pages.txt", limit: 10 }, env);
			expect(limited.structuredOutput).toBe(textOutput(limited));

			// Giant single line (> 1 MiB so uncutText is bypassed) after page 1 stops lookahead safely without reading the whole file.
			const giantPath = "giant-after-page1.txt";
			getOrThrow(
				await env.writeFile(
					giantPath,
					`${Array.from({ length: 10 }, (_, i) => `p1-${i}`).join("\n")}\n${"z".repeat(1_200_000)}\n`,
					BACKGROUND_CONTEXT,
				),
			);
			let bytesRead = 0;
			const countingEnv = Object.create(env) as NodeExecutionEnv;
			countingEnv.openBinaryReader = async (path, options, ctx) => {
				const opened = await env.openBinaryReader(path, options, ctx);
				if (!opened.ok) return opened;
				const reader = opened.value;
				const origRead = reader.read.bind(reader);
				reader.read = async (pos, len, readCtx) => {
					const chunk = await origRead(pos, len, readCtx);
					if (chunk.ok) bytesRead += chunk.value.length;
					return chunk;
				};
				return opened;
			};
			const bounded = await run(createReadTool({ maxLines: 10, maxBytes: 1024 }), { path: giantPath }, countingEnv);
			expect(diagnosticText(bounded)).toContain("Use offset=11 to continue.");
			expect(bytesRead).toBeLessThan(200_000);

			// Explicit limit that exceeds maxBytes by 1 line must still count the unshown line at scanEnd without skipping lines.
			const numbered = Array.from(
				{ length: 711 },
				(_, i) => `line-${String(i + 1).padStart(4, "0")}-${"x".repeat(35)}`,
			).join("\n");
			getOrThrow(await env.writeFile("numbered.txt", numbered, BACKGROUND_CONTEXT));
			const byteCut = await run(
				createReadTool({ maxLines: 20, maxBytes: 88 }),
				{ path: "numbered.txt", offset: 705, limit: 2 },
				env,
			);
			expect(textOutput(byteCut).split("\n")).toHaveLength(1);
			// Remaining lines 706..711 (6 lines, 45 bytes each): at 88 bytes/page, 1 line per page = 6 pages (> 5 MAX_NAMED_PAGES),
			// OR with maxBytes=92 (2 lines = 91 bytes per page): pages at 706, 708, 710 covering ALL 6 lines (706-711).
			const byteCut2 = await run(
				createReadTool({ maxLines: 20, maxBytes: 91 }),
				{ path: "numbered.txt", offset: 705, limit: 3 },
				env,
			);
			// Lines 705+706 fit in 91 bytes (45+1+45=91), line 707 is unshown inside scanEnd; remaining are 707..711 (5 lines) -> 707, 709, 711!
			expect(textOutput(byteCut2).split("\n")).toHaveLength(2);
			expect(diagnosticText(byteCut2)).toContain(
				"5 lines remain: to read them all, call read at offsets 707, 709 and 711 with no limit in one response",
			);
			expect(diagnosticText(byteCut)).toContain("6 lines remain.");
		});

		it("enforces the 1 MiB structuredOutput cap even when display maxBytes is larger", async () => {
			const env = createEnv();
			const bigText = `${"a".repeat(1000)}\n`.repeat(1500);
			getOrThrow(await env.writeFile("big-1.5mb.txt", bigText, BACKGROUND_CONTEXT));
			const res = await run(
				createReadTool({ maxLines: 5000, maxBytes: 2 * 1024 * 1024 }),
				{ path: "big-1.5mb.txt" },
				env,
			);
			expect(Buffer.byteLength(textOutput(res), "utf8")).toBeGreaterThan(1024 * 1024);
			expect(typeof res.structuredOutput).toBe("string");
			expect(Buffer.byteLength(res.structuredOutput as string, "utf8")).toBeLessThanOrEqual(1024 * 1024);
		});

		it("falls back to the bounded page when invalid UTF-8 expands past 1 MiB on decode", async () => {
			const env = createEnv();
			// 400 KiB raw (< 1 MiB) of 0xff bytes separated into lines expands to ~1.2 MiB of U+FFFD (> 1 MiB).
			const lineCount = 400;
			const bytesPerLine = 1024;
			const raw = new Uint8Array(lineCount * (bytesPerLine + 1));
			for (let line = 0; line < lineCount; line++) {
				const base = line * (bytesPerLine + 1);
				raw.fill(0xff, base, base + bytesPerLine);
				raw[base + bytesPerLine] = 0x0a;
			}
			getOrThrow(await env.writeFile("invalid-utf8.bin", raw, BACKGROUND_CONTEXT));
			const res = await run(createReadTool({ maxLines: 10, maxBytes: 4096 }), { path: "invalid-utf8.bin" }, env);
			expect(typeof res.structuredOutput).toBe("string");
			expect(res.structuredOutput).toBe(textOutput(res));
			expect(Buffer.byteLength(res.structuredOutput as string, "utf8")).toBeLessThanOrEqual(1024 * 1024);
		});

		it("suggests nearby filenames via withMissingPathHint when a file does not exist", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("readme.md", "hi", BACKGROUND_CONTEXT));
			await expect(run(createReadTool(), { path: "readm.md" }, env)).rejects.toThrow(/readme\.md/);
			await expect(
				run(createEditTool(), { path: "readm.md", edits: [{ oldText: "hi", newText: "bye" }] }, env),
			).rejects.toThrow(/readme\.md/);
		});

		it("reads a log that grows while it is read", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("app.log", "one\ntwo\n", BACKGROUND_CONTEXT));
			const logPath = join(env.cwd, "app.log");
			// Every read appends, as a busy writer would; the scanned lines stay as they were.
			const growing = Object.create(env) as NodeExecutionEnv;
			growing.openBinaryReader = async (path, options, context) => {
				const opened = await env.openBinaryReader(path, options, context);
				if (!opened.ok) return opened;
				const reader = opened.value;
				const read = reader.read.bind(reader);
				reader.read = async (position, length, readContext) => {
					appendFileSync(logPath, "more\n");
					return read(position, length, readContext);
				};
				return opened;
			};
			const result = await run(createReadTool(), { path: "app.log", limit: 2 }, growing);
			expect(textOutput(result)).toBe("one\ntwo");
		});

		it("returns images by content as one image block", async () => {
			const env = createEnv();
			const data =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
			getOrThrow(await env.writeFile("image.txt", Uint8Array.from(Buffer.from(data, "base64")), BACKGROUND_CONTEXT));
			const result = await run(createReadTool(), { path: "image.txt" }, env);
			expect(result.output).toEqual([{ type: "image", data, mimeType: "image/png" }]);
			expect(result.isError).toBeUndefined();
			expect(diagnosticText(result)).toBe("Read image file image.txt [image/png].");
		});
	});

	describe("write", () => {
		it("names the file it writes as a call's subject, for callers that list their calls", () => {
			expect(createWriteTool().subject!({ path: "src/a.ts", content: "x".repeat(10_000) })).toEqual({
				path: "src/a.ts",
			});
		});

		it("writes files and creates parent directories", async () => {
			const env = createEnv();
			const result = await run(createWriteTool(), { path: "nested/dir/file.txt", content: "hello" }, env);
			expect(textOutput(result)).toBe("Successfully wrote to nested/dir/file.txt");
			expect(getOrThrow(await env.readTextFile("nested/dir/file.txt", BACKGROUND_CONTEXT))).toBe("hello");
		});

		it("keeps the mutation queue locked until an aborted write settles", async () => {
			const env = new BlockingWriteExecutionEnv({ cwd: createTempDir() });
			const tool = createWriteTool();
			const controller = new AbortController();
			const firstWrite = run(
				tool,
				{ path: "file.txt", content: "first\n" },
				env,
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			);
			await env.firstWriteStarted.promise;
			controller.abort();
			const secondWrite = run(tool, { path: "file.txt", content: "second\n" }, env);
			await delay(20);
			expect(env.secondWriteStarted).toBe(false);
			env.finishFirstWrite.resolve();
			await expect(firstWrite).rejects.toThrow();
			await secondWrite;
			expect(getOrThrow(await env.readTextFile("file.txt", BACKGROUND_CONTEXT))).toBe("second\n");
		});
	});

	describe("edit", () => {
		// Regression for upstream #10655: fuzzy edits must not rewrite unrelated text on the same line.
		it.each(["\n", "\r\n"])("preserves same-line quotes and trailing spaces with %j endings", async (ending) => {
			const env = createEnv();
			getOrThrow(
				await env.writeFile("edit.txt", `const value = “old”; // preserve “note”  ${ending}`, BACKGROUND_CONTEXT),
			);
			await run(createEditTool(), { path: "edit.txt", edits: [{ oldText: '"old"', newText: '"new"' }] }, env);
			expect(getOrThrow(await env.readTextFile("edit.txt", BACKGROUND_CONTEXT))).toBe(
				`const value = "new"; // preserve “note”  ${ending}`,
			);
		});

		it("rejects invalid UTF-8 without changing any bytes", async () => {
			const env = createEnv();
			const bytes = Uint8Array.from([0x61, 0x3d, 0x31, 0x0a, 0xe9, 0x0a]);
			getOrThrow(await env.writeFile("edit.txt", bytes, BACKGROUND_CONTEXT));
			const { error } = await runFailing(
				createEditTool(),
				{ path: "edit.txt", edits: [{ oldText: "a=1", newText: "a=2" }] },
				env,
			);
			expect(Uint8Array.from(getOrThrow(await env.readBinaryFile("edit.txt", BACKGROUND_CONTEXT)))).toEqual(bytes);
			expect(error).toBeInstanceOf(Error);
			expect(error.message).toBe("Cannot edit file: input is not valid UTF-8.");
		});

		it.each(["\n", "\r\n"])(
			"maps mixed exact and fuzzy edits through Unicode while preserving literal CR (%j)",
			async (ending) => {
				const env = createEnv();
				getOrThrow(
					await env.writeFile(
						"edit.txt",
						`\uFEFFﬃ prefix  ${ending}😀cafe\u0301 “first” tail   ${ending}middle\rCR  ${ending}ＡＢＣ “second” tail   ${ending}keep  ${ending}`,
						BACKGROUND_CONTEXT,
					),
				);
				await run(
					createEditTool(),
					{
						path: "edit.txt",
						edits: [
							{ oldText: "ＡＢＣ", newText: "EXACT" },
							{ oldText: '"second"', newText: '"SECOND"' },
							{ oldText: 'café "first"', newText: '"FIRST"' },
						],
					},
					env,
				);
				expect(getOrThrow(await env.readTextFile("edit.txt", BACKGROUND_CONTEXT))).toBe(
					`\uFEFFﬃ prefix  ${ending}😀"FIRST" tail   ${ending}middle\rCR  ${ending}EXACT "SECOND" tail   ${ending}keep  ${ending}`,
				);
			},
		);

		it.each([
			{ text: "xﬃy", oldText: "fi", newText: "new" },
			{ text: "x\u{1D400}y", oldText: "\uD835", newText: "new" },
			{ text: "old", oldText: "old", newText: "\uDC00" },
		])("rejects unsafe Unicode edits without writing ($text)", async ({ text, oldText, newText }) => {
			const env = createEnv();
			getOrThrow(await env.writeFile("edit.txt", text, BACKGROUND_CONTEXT));
			await expect(run(createEditTool(), { path: "edit.txt", edits: [{ oldText, newText }] }, env)).rejects.toThrow(
				/Unicode|boundary/,
			);
			expect(getOrThrow(await env.readTextFile("edit.txt", BACKGROUND_CONTEXT))).toBe(text);
		});

		it("names the file it edits as a call's subject, for callers that list their calls", () => {
			const edits = [{ oldText: "a".repeat(5000), newText: "b" }];
			expect(createEditTool().subject!({ path: "src/a.ts", edits })).toEqual({ path: "src/a.ts" });
		});

		it("applies disjoint edits and returns both diff formats", async () => {
			const env = createEnv();
			const original = "alpha\nbeta\ngamma\ndelta\n";
			getOrThrow(await env.writeFile("edit.txt", original, BACKGROUND_CONTEXT));
			const result = await run(
				createEditTool(),
				{
					path: "edit.txt",
					edits: [
						{ oldText: "alpha\n", newText: "ALPHA\n" },
						{ oldText: "gamma\n", newText: "GAMMA\n" },
					],
				},
				env,
			);
			const details = result.details as { diff: string; patch: string };
			expect(textOutput(result)).toBe("Successfully replaced 2 block(s) in edit.txt.");
			expect(details.diff).toContain("ALPHA");
			expect(details.diff).toContain("GAMMA");
			expect(applyPatch(original, details.patch)).toBe("ALPHA\nbeta\nGAMMA\ndelta\n");
			expect(getOrThrow(await env.readTextFile("edit.txt", BACKGROUND_CONTEXT))).toBe("ALPHA\nbeta\nGAMMA\ndelta\n");
		});

		it("repairs edits sent as a JSON string, a single object, or top-level oldText/newText without mutating them", () => {
			const prepare = createEditTool().prepareArguments!;
			const edit = { oldText: "a", newText: "b" };
			const asString = { path: "f", edits: JSON.stringify([edit]) };
			expect(prepare(asString)).toEqual({ path: "f", edits: [edit] });
			expect(asString.edits).toBe(JSON.stringify([edit]));
			expect(prepare({ path: "f", edits: JSON.stringify(edit) })).toEqual({ path: "f", edits: [edit] });
			expect(prepare({ path: "f", edits: edit })).toEqual({ path: "f", edits: [edit] });
			expect(prepare({ path: "f", edits: [edit], oldText: "c", newText: "d" })).toEqual({
				path: "f",
				edits: [edit, { oldText: "c", newText: "d" }],
			});
			expect(prepare({ path: "f", edits: "not json" })).toEqual({ path: "f", edits: "not json" });
		});

		it("matches all edits against the original and rejects overlaps", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("edit.txt", "one\ntwo\nthree\n", BACKGROUND_CONTEXT));
			await expect(
				run(
					createEditTool(),
					{
						path: "edit.txt",
						edits: [
							{ oldText: "one\ntwo\n", newText: "ONE\nTWO\n" },
							{ oldText: "two\nthree\n", newText: "TWO\nTHREE\n" },
						],
					},
					env,
				),
			).rejects.toThrow(/overlap/);
			expect(getOrThrow(await env.readTextFile("edit.txt", BACKGROUND_CONTEXT))).toBe("one\ntwo\nthree\n");
		});

		it("rejects missing and duplicate target text", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("edit.txt", "foo foo foo", BACKGROUND_CONTEXT));
			const tool = createEditTool();
			await expect(
				run(tool, { path: "edit.txt", edits: [{ oldText: "bar", newText: "baz" }] }, env),
			).rejects.toThrow(/Could not find the exact text/);
			await expect(
				run(tool, { path: "edit.txt", edits: [{ oldText: "foo", newText: "bar" }] }, env),
			).rejects.toThrow(/Found 3 occurrences/);
		});

		it("keeps the mutation queue locked until an aborted edit write settles", async () => {
			const env = new BlockingEditExecutionEnv({ cwd: createTempDir() });
			getOrThrow(await env.writeFile("file.txt", "alpha\nbeta\n", BACKGROUND_CONTEXT));
			const tool = createEditTool();
			const controller = new AbortController();
			const firstEdit = run(
				tool,
				{ path: "file.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] },
				env,
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			);
			await env.firstEditWriteStarted.promise;
			controller.abort();
			const secondEdit = run(tool, { path: "file.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, env);
			await delay(20);
			expect(env.secondEditWriteStarted).toBe(false);
			env.finishFirstEditWrite.resolve();
			await expect(firstEdit).rejects.toThrow("Operation aborted");
			await secondEdit;
			expect(env.firstEditWriteSettled).toBe(true);
			expect(getOrThrow(await env.readTextFile("file.txt", BACKGROUND_CONTEXT))).toBe("ALPHA\nBETA\n");
		});

		it("serializes concurrent edits through canonical and symlink paths", async () => {
			const env = new SlowReadExecutionEnv({ cwd: createTempDir() });
			getOrThrow(await env.writeFile("target.txt", "alpha\nbeta\ngamma\n", BACKGROUND_CONTEXT));
			await symlink("target.txt", `${env.cwd}/link.txt`);
			const tool = createEditTool();
			await Promise.all([
				run(tool, { path: "target.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] }, env),
				run(tool, { path: "link.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, env),
			]);
			expect(getOrThrow(await env.readTextFile("target.txt", BACKGROUND_CONTEXT))).toBe("ALPHA\nBETA\ngamma\n");
		});

		it("serializes edits of one file across environment objects of one file system", async () => {
			const dir = createTempDir();
			const first = new SlowReadExecutionEnv({ cwd: dir });
			const second = new SlowReadExecutionEnv({ cwd: dir });
			getOrThrow(await first.writeFile("file.txt", "alpha\nbeta\n", BACKGROUND_CONTEXT));
			const tool = createEditTool();
			await Promise.all([
				run(tool, { path: "file.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] }, first),
				run(tool, { path: "file.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, second),
			]);
			expect(getOrThrow(await first.readTextFile("file.txt", BACKGROUND_CONTEXT))).toBe("ALPHA\nBETA\n");
		});

		it("serializes a new file created through a symlinked directory with its canonical path", async () => {
			const env = new BlockingWriteExecutionEnv({ cwd: createTempDir() });
			mkdirSync(`${env.cwd}/real`);
			await symlink(`${env.cwd}/real`, `${env.cwd}/link`);
			const tool = createWriteTool();
			const first = run(tool, { path: "link/new.txt", content: "first\n" }, env);
			await env.firstWriteStarted.promise;
			const second = run(tool, { path: "real/new.txt", content: "second\n" }, env);
			await delay(20);
			expect(env.secondWriteStarted).toBe(false);
			env.finishFirstWrite.resolve();
			await Promise.all([first, second]);
			expect(getOrThrow(await env.readTextFile("real/new.txt", BACKGROUND_CONTEXT))).toBe("second\n");
		});

		it.skipIf(process.platform === "win32")(
			"keys a missing file whose name contains a backslash like the created file",
			async () => {
				const env = createEnv();
				const created = deferred();
				const release = deferred();
				const first = withFileMutationQueue(
					env,
					"a\\b.txt",
					async () => {
						getOrThrow(await env.writeFile("a\\b.txt", "first\n", BACKGROUND_CONTEXT));
						created.resolve();
						await release.promise;
					},
					BACKGROUND_CONTEXT,
				);
				await created.promise;
				let entered = false;
				const second = withFileMutationQueue(
					env,
					"a\\b.txt",
					async () => {
						entered = true;
					},
					BACKGROUND_CONTEXT,
				);
				await delay(20);
				expect(entered).toBe(false);
				release.resolve();
				await Promise.all([first, second]);
				expect(entered).toBe(true);
			},
		);

		it("does not serialize the same path on different file systems", async () => {
			class OtherFileSystem extends BlockingWriteExecutionEnv {
				override readonly id = "other";
			}
			const dir = createTempDir();
			const local = new BlockingWriteExecutionEnv({ cwd: dir });
			const other = new OtherFileSystem({ cwd: dir });
			const tool = createWriteTool();
			const blocked = run(tool, { path: "file.txt", content: "first\n" }, local);
			await local.firstWriteStarted.promise;
			await run(tool, { path: "file.txt", content: "second\n" }, other);
			expect(other.secondWriteStarted).toBe(true);
			local.finishFirstWrite.resolve();
			await blocked;
		});

		it("edits regular files through symlinks", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("target.txt", "before\n", BACKGROUND_CONTEXT));
			await symlink("target.txt", `${env.cwd}/link.txt`);
			await run(createEditTool(), { path: "link.txt", edits: [{ oldText: "before", newText: "after" }] }, env);
			expect(getOrThrow(await env.readTextFile("target.txt", BACKGROUND_CONTEXT))).toBe("after\n");
		});

		it("preserves BOM and CRLF line endings", async () => {
			const env = createEnv();
			getOrThrow(await env.writeFile("edit.txt", "\uFEFFone\r\ntwo\r\n", BACKGROUND_CONTEXT));
			await run(createEditTool(), { path: "edit.txt", edits: [{ oldText: "two", newText: "TWO" }] }, env);
			expect(getOrThrow(await env.readTextFile("edit.txt", BACKGROUND_CONTEXT))).toBe("\uFEFFone\r\nTWO\r\n");
		});
	});

	describe("powershell", () => {
		/** An environment where only the listed programs exist; it records each command and its env, and prints `output`. */
		function programsEnv(installed: readonly string[], output: string, exitCode = 0) {
			const commands: (string | readonly string[])[] = [];
			const envs: (Record<string, string> | undefined)[] = [];
			class ProgramsEnv extends NodeExecutionEnv {
				override async exec(
					command: string | readonly string[],
					options: ShellExecOptions | undefined,
					context: Context,
				): Promise<Result<ShellExecResult, ExecutionError>> {
					commands.push(command);
					envs.push(options?.env);
					if (typeof command === "string" || !installed.includes(command[0]!)) {
						return err(new ExecutionError("spawn_error", `spawn ${command[0]} ENOENT`));
					}
					options?.onOutput?.(output, context, { stream: "stdout" });
					return { ok: true, value: { exitCode } };
				}
			}
			return { env: new ProgramsEnv({ cwd: createTempDir() }), commands, envs };
		}

		it("runs the command with pwsh as one argument, forcing UTF-8 output, telemetry off", async () => {
			const { env, commands, envs } = programsEnv(["pwsh"], "héllo\n");
			const result = await run(createPowerShellTool(), { command: "Write-Output 'héllo'" }, env);
			expect(result.streamed.join("")).toBe("héllo\n");
			expect(commands).toEqual([
				[
					"pwsh",
					"-NoProfile",
					"-NonInteractive",
					"-ExecutionPolicy",
					"Bypass",
					"-Command",
					"try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\nWrite-Output 'héllo'",
				],
			]);
			expect(envs).toEqual([{ POWERSHELL_TELEMETRY_OPTOUT: "1", ...SHELL_IDENTITY }]);
		});

		it("keeps the telemetry setting prepare chose", async () => {
			const { env, envs } = programsEnv(["pwsh"], "");
			const tool = createPowerShellTool({
				prepare: (execution) => {
					execution.env = { POWERSHELL_TELEMETRY_OPTOUT: "0", OTHER: "x" };
				},
			});
			await run(tool, { command: "1" }, env);
			expect(envs).toEqual([{ POWERSHELL_TELEMETRY_OPTOUT: "0", OTHER: "x", ...SHELL_IDENTITY }]);
		});

		it("falls back to Windows PowerShell and reports the last start failure", async () => {
			const windowsOnly = programsEnv(["powershell"], "ok");
			const result = await run(
				createPowerShellTool({ commandPrefix: "$x = 1" }),
				{ command: "$x" },
				windowsOnly.env,
			);
			expect(result.streamed.join("")).toBe("ok");
			expect(windowsOnly.commands.map((command) => command[0])).toEqual(["pwsh", "powershell"]);
			expect(String(windowsOnly.commands[1]?.at(-1))).toMatch(/\n\$x = 1\n\$x$/);

			const none = programsEnv([], "");
			const failed = await runFailing(createPowerShellTool(), { command: "1" }, none.env);
			expect(failed.error.message).toBe("spawn powershell ENOENT");
		});

		it("answers a nonzero exit with an error result carrying the exit code", async () => {
			const { env } = programsEnv(["pwsh"], "partial", 3);
			const result = await run(createPowerShellTool(), { command: "exit 3" }, env);
			expect(result).toMatchObject({
				isError: true,
				structuredOutput: { output: "partial", truncated: false, exitCode: 3 },
				diagnostics: [{ severity: "error", code: "exit_code", message: "Command exited with code 3" }],
			});
			expect(result.streamed.join("")).toBe("partial");
		});

		it("describes and enforces the 120s default and 300s maximum timeout before starting a program", async () => {
			const seenTimeouts: (number | undefined)[] = [];
			class RecordingEnv extends NodeExecutionEnv {
				override async exec(
					_command: string | readonly string[],
					options: ShellExecOptions | undefined,
					_context: Context,
				): Promise<Result<ShellExecResult, ExecutionError>> {
					seenTimeouts.push(options?.timeout);
					return { ok: true, value: { exitCode: 0 } };
				}
			}
			const env = new RecordingEnv({ cwd: createTempDir() });
			const tool = createPowerShellTool();
			expect(tool.description).toContain("without an explicit timeout stop after 120 seconds");
			expect(tool.description).toContain("pass an explicit timeout up to 300 seconds for longer foreground work");
			expect(tool.description).toContain(
				"If a background command tool is available, use it for builds, test suites, or watches expected to exceed 60 seconds.",
			);
			expect(tool.description).not.toContain("background_command");
			expect(JSON.stringify(tool.parameters)).toContain("Timeout in seconds (optional, default 120, max 300)");

			await run(tool, { command: "1" }, env);
			await run(tool, { command: "1", timeout: 300 }, env);
			expect(seenTimeouts).toEqual([120, 300]);

			for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
				await expect(run(tool, { command: "1", timeout }, env)).rejects.toThrow(
					"Invalid timeout: must be a finite positive number of seconds",
				);
			}
			await expect(run(tool, { command: "1", timeout: 301 }, env)).rejects.toThrow(
				"Invalid timeout: maximum is 300 seconds. Split longer work into shorter commands or run it in the background if a background tool is available.",
			);
			expect(seenTimeouts).toEqual([120, 300]);
		});

		it.runIf(process.platform === "win32")("runs real PowerShell with UTF-8 output", async () => {
			const result = await run(
				createPowerShellTool(),
				{ command: "Write-Output ('h' + [char]0xe9 + 'llo'); exit 0" },
				createEnv(),
			);
			expect(result.streamed.join("").trim()).toBe("héllo");
		});
	});

	describe("bash", () => {
		it("passes the retained window to the environment and forwards what it skipped", async () => {
			const window: ShellOutputWindow = { maxBytes: 4, maxLines: 1, minIntervalMs: 100, bytesPerSecond: 1024 };
			const skipped: ShellOutputSkip = { bytes: 6, newlines: 2, endsWithNewline: true };
			let received: ShellOutputWindow | undefined;
			class SkippingEnv extends NodeExecutionEnv {
				override async exec(
					_command: string | readonly string[],
					options: ShellExecOptions | undefined,
					context: Context,
				): Promise<Result<ShellExecResult, ExecutionError>> {
					received = options?.window;
					options?.onOutput?.("tail\n", context, { stream: "stdout", skipped });
					return { ok: true, value: { exitCode: 0 } };
				}
			}
			const calls: [string, ShellOutputSkip | undefined][] = [];
			const api = {
				...fakeApi(new SkippingEnv({ cwd: createTempDir() })).api,
				outputWindow: window,
				output: (chunk: string | Uint8Array, skip?: ShellOutputSkip) => calls.push([String(chunk), skip]),
			} as ToolExecutionApi;
			await createBashTool().execute({ command: "anything" }, api, BACKGROUND_CONTEXT);
			expect(received).toEqual(window);
			expect(calls).toEqual([["tail\n", skipped]]);
		});

		it("streams combined stdout and stderr, returns no output of its own, and repeats it with the exit code", async () => {
			const result = await run(createBashTool(), { command: "printf out; printf err >&2" }, createEnv());
			expect(result.streamed.join("")).toContain("out");
			expect(result.streamed.join("")).toContain("err");
			expect(result.output).toBeUndefined();
			expect(result.structuredOutput).toEqual({ output: result.streamed.join(""), truncated: false, exitCode: 0 });
		});

		it("answers a nonzero exit with an error result, and throws on a timeout, after streaming the output", async () => {
			const env = createEnv();
			const tool = createBashTool();
			const failed = await run(tool, { command: "printf failed; exit 7" }, env);
			expect(failed).toMatchObject({
				isError: true,
				structuredOutput: { output: "failed", truncated: false, exitCode: 7 },
				diagnostics: [{ code: "exit_code", message: "Command exited with code 7" }],
			});
			expect(failed.streamed.join("")).toBe("failed");
			const slow = await runFailing(tool, { command: "sleep 2", timeout: 0.01 }, env);
			expect(slow.error.message).toBe("Command timed out after 0.01 seconds");
		});

		// Regression test for https://github.com/earendil-works/pi/issues/11613
		it("gives the shell's exit code on a timeout that hit after the shell exited", async () => {
			const env = new ExitedBeforeTimeoutEnv({ cwd: createTempDir() });
			const failed = await runFailing(createBashTool(), { command: "anything", timeout: 1 }, env);
			expect(failed.error.message).toBe(
				"Command timed out after 1 seconds. The shell exited with code 3 after 0.2 seconds, but background processes it started kept writing output until the timeout.",
			);
		});

		it("reports the spill of a command that times out", async () => {
			const env = new TimeoutOutputExecutionEnv({ cwd: createTempDir() });
			const failed = await runFailing(
				createBashTool(),
				{ command: "emit-output-then-time-out", timeout: 0.05 },
				env,
			);
			expect(failed.error.message).toBe("Command timed out after 0.05 seconds");
			const fullOutputPath = failed.reported[0]?.message.match(/^Full output: (.+)$/)?.[1];
			expect(fullOutputPath).toBeDefined();
			const fullOutput = getOrThrow(await env.readTextFile(fullOutputPath!, BACKGROUND_CONTEXT));
			expect(fullOutput).toContain("line-1\nline-2");
			expect(fullOutput).toContain(`line-${DEFAULT_MAX_LINES}\nline-${TRUNCATED_OUTPUT_LINES}`);
		});

		it("prepares command, cwd, and an explicit environment with the call's api", async () => {
			const env = new NodeExecutionEnv({
				cwd: createTempDir(),
				shellEnv: { PI_BASH_PREPARE_INHERITED: "inherited" },
			});
			getOrThrow(await env.createDir("workspace", undefined, BACKGROUND_CONTEXT));
			const workspace = `${env.cwd}/workspace`;
			const controller = new AbortController();
			let receivedEnv: ExecutionEnv | undefined;
			let receivedSignal: AbortSignal | undefined;
			const tool = createBashTool({
				commandPrefix: "prefix=ready",
				prepare: async (execution, api, callContext) => {
					receivedEnv = api.env;
					receivedSignal = callContext.abortSignal;
					execution.cwd = workspace;
					execution.env = { PI_BASH_PREPARE_EXPLICIT: "explicit" };
					execution.inheritEnv = false;
					execution.command += `\n: > prepared-cwd\nprintf '%s:%s:%s' "$prefix" "\${PI_BASH_PREPARE_INHERITED-}" "$PI_BASH_PREPARE_EXPLICIT"`;
					// Git Bash on Windows reports $PWD as an MSYS path, so only POSIX compares it.
					if (process.platform !== "win32") execution.command += `\nprintf ':%s' "$PWD"`;
				},
			});
			const result = await run(tool, { command: ":" }, env, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
			expect(receivedEnv).toBe(env);
			expect(receivedSignal).toBe(controller.signal);
			const pwd =
				process.platform === "win32"
					? ""
					: `:${getOrThrow(await env.canonicalPath(workspace, BACKGROUND_CONTEXT))}`;
			expect(result.streamed.join("")).toBe(`ready::explicit${pwd}`);
			expect(getOrThrow(await env.exists(`${workspace}/prepared-cwd`, BACKGROUND_CONTEXT))).toBe(true);
		});

		it("supports command prefixes", async () => {
			const result = await run(
				createBashTool({ commandPrefix: "value=hello" }),
				{ command: "printf $value" },
				createEnv(),
			);
			expect(result.streamed.join("")).toBe("hello");
		});

		it("streams every byte and spills complete output beyond the default limits", async () => {
			const env = createEnv();
			const result = await run(
				createBashTool(),
				{ command: "i=1; while [ $i -le 3000 ]; do echo line-$i; i=$((i + 1)); done" },
				env,
			);
			const expected = Array.from({ length: 3000 }, (_, index) => `line-${index + 1}\n`).join("");
			expect(result.streamed.join("")).toBe(expected);
			const fullOutputPath = result.reported[0]?.message.match(/^Full output: (.+)$/)?.[1];
			expect(fullOutputPath).toBeDefined();
			expect(getOrThrow(await env.readTextFile(fullOutputPath!, BACKGROUND_CONTEXT))).toBe(expected);
		});

		it("spills past the limits it was made with, keeping them as its output limits and in its description", async () => {
			const env = createEnv();
			const tool = createBashTool({ maxLines: 10, maxBytes: 4096 });
			expect(tool.description).toContain("Returns up to 10 lines or 4KB");
			expect(tool.description).toContain("Truncated output shows the end, plus the beginning on nonzero exit");
			expect(tool.description).toContain(
				"If a background command tool is available, use it for builds, test suites, or watches expected to exceed 60 seconds.",
			);
			expect(tool.description).not.toContain("background_command");
			expect(tool.outputLimits).toEqual({ maxLines: 10, maxBytes: 4096, retain: "tail" });
			const result = await run(
				tool,
				{ command: "i=1; while [ $i -le 20 ]; do echo line-$i; i=$((i + 1)); done" },
				env,
			);
			expect(result.reported[0]?.message).toMatch(/^Full output: /);
			const within = await run(createBashTool({ maxLines: 10 }), { command: "printf 'a\\nb\\n'" }, env);
			expect(within.reported).toEqual([]);
		});

		it("hands the coding tools' limits to read and bash alike", () => {
			const { tools } = createCodingTools({ maxLines: 10, maxBytes: 4096 });
			const byName = new Map((tools ?? []).map((tool) => [tool.name, tool]));
			expect(byName.get("read")?.outputLimits).toEqual({ maxLines: 10, maxBytes: 4096 });
			expect(byName.get("bash")?.outputLimits).toEqual({ maxLines: 10, maxBytes: 4096, retain: "tail" });
			// Without limits: the descriptions as they always were.
			const defaults = new Map((createCodingTools().tools ?? []).map((tool) => [tool.name, tool]));
			expect(defaults.get("bash")?.description).toContain("Returns up to 2000 lines or 50KB");
			expect(defaults.get("read")?.description).toContain("truncated to 2000 lines or 50KB");
		});

		it("does not spill output within the limits", async () => {
			const result = await run(createBashTool(), { command: "printf small" }, createEnv());
			expect(result.reported).toEqual([]);
		});

		it("prepares the current agent's identity and shadows parent Pi variables in the shell", async () => {
			const env = new NodeExecutionEnv({
				cwd: createTempDir(),
				shellEnv: { PI_SESSION_FILE: "/parent", PI_PROVIDER: "old", PI_MODEL: "old", PI_REASONING_LEVEL: "old" },
			});
			const { api, output } = fakeApi(env);
			const active = {
				...api,
				agent: async (context: Context) => ({
					...(await api.agent(context)),
					model: { provider: "active", modelId: "new" },
					thinkingLevel: "high" as const,
				}),
			};
			const tool = createBashTool({
				prepare: (execution) => {
					expect(execution.env).toEqual({
						...SHELL_IDENTITY,
						PI_PROVIDER: "active",
						PI_MODEL: "new",
						PI_REASONING_LEVEL: "high",
					});
					execution.env.PI_MODEL = "override";
				},
			});
			const command = `printf '%s:%s:%s:%s:%s' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_PROVIDER" "$PI_MODEL" "$PI_REASONING_LEVEL"`;
			await tool.execute({ command }, active, BACKGROUND_CONTEXT);
			expect(output.join("")).toBe("1::active:override:high");
			expect((await run(createBashTool(), { command }, env)).streamed.join("")).toBe("1::::off");
		});

		it("injects PI_SESSION_ID and applies a 120s default timeout notice when timeout is omitted", async () => {
			const seenTimeouts: (number | undefined)[] = [];
			const seenEnvs: (Record<string, string> | undefined)[] = [];
			let failTimeout = false;
			class SpyEnv extends NodeExecutionEnv {
				override async exec(
					command: string | readonly string[],
					options: ShellExecOptions | undefined,
					context: Context,
				): Promise<Result<ShellExecResult, ExecutionError>> {
					seenTimeouts.push(options?.timeout);
					seenEnvs.push(options?.env);
					if (failTimeout) return err(new ExecutionError("timeout", "timed out"));
					return super.exec(command, options, context);
				}
			}
			const env = new SpyEnv({ cwd: createTempDir() });
			const ok = await run(createBashTool(), { command: 'printf "%s" "$PI_SESSION_ID"' }, env);
			expect(ok.streamed.join("")).toBe("1");
			expect(seenTimeouts[0]).toBe(120);
			expect(seenEnvs[0]).toEqual(SHELL_IDENTITY);

			failTimeout = true;
			const defaultTimedOut = await runFailing(createBashTool(), { command: "sleep 1" }, env);
			expect(defaultTimedOut.error.message).toContain("Command timed out after 120 seconds (the default limit)");
			expect(defaultTimedOut.error.message).toContain(
				"Pass an explicit timeout up to 300 seconds if you need the foreground result in this turn, or split longer work into shorter commands.",
			);
			expect(defaultTimedOut.error.message).not.toContain("background_command");
			const maxTimedOut = await runFailing(createBashTool(), { command: "sleep 1", timeout: 300 }, env);
			expect(maxTimedOut.error.message).toContain("Command timed out after 300 seconds");
			expect(maxTimedOut.error.message).not.toContain("(the default limit)");
			expect(maxTimedOut.error.message).toContain("Split longer work into shorter commands.");
			expect(maxTimedOut.error.message).not.toContain("background_command");
			const explicitTimedOut = await runFailing(createBashTool(), { command: "sleep 1", timeout: 5 }, env);
			expect(explicitTimedOut.error.message).toBe("Command timed out after 5 seconds");
		});

		it("accepts 300s and rejects invalid or over-limit timeouts before spawning", async () => {
			const seenTimeouts: (number | undefined)[] = [];
			let spawned = 0;
			class RecordingEnv extends NodeExecutionEnv {
				override async exec(
					_command: string | readonly string[],
					options: ShellExecOptions | undefined,
					_context: Context,
				): Promise<Result<ShellExecResult, ExecutionError>> {
					spawned++;
					seenTimeouts.push(options?.timeout);
					return { ok: true, value: { exitCode: 0 } };
				}
			}
			const env = new RecordingEnv({ cwd: createTempDir() });
			const tool = createBashTool();
			expect(tool.description).toContain("without an explicit timeout stop after 120 seconds");
			expect(tool.description).toContain("pass an explicit timeout up to 300 seconds for longer foreground work");
			expect(tool.description).toContain(
				"If a background command tool is available, use it for builds, test suites, or watches expected to exceed 60 seconds.",
			);
			expect(tool.description).not.toContain("background_command");
			expect(JSON.stringify(tool.parameters)).toContain("Timeout in seconds (optional, default 120, max 300)");

			await run(tool, { command: "anything" }, env);
			await run(tool, { command: "anything", timeout: 300 }, env);
			expect(seenTimeouts).toEqual([120, 300]);

			for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
				const failed = await runFailing(tool, { command: "anything", timeout }, env);
				expect(failed.error.message).toBe("Invalid timeout: must be a finite positive number of seconds");
			}
			const overLimit = await runFailing(tool, { command: "anything", timeout: 301 }, env);
			expect(overLimit.error.message).toBe(
				"Invalid timeout: maximum is 300 seconds. Split longer work into shorter commands or run it in the background if a background tool is available.",
			);
			expect(overLimit.error.message).not.toContain("background_command");
			expect(spawned).toBe(2);
		});

		it("shows opening and end preview on truncated nonzero exit and reports UTF-8 partial-line byte size", async () => {
			const env = createEnv();
			const tool = createBashTool({ maxLines: 10, maxBytes: 400 });
			const failed = await run(
				tool,
				{ command: "i=1; while [ $i -le 40 ]; do echo line-$i; i=$((i + 1)); done; exit 2" },
				env,
			);
			expect(failed.isError).toBe(true);
			expect(textOutput(failed)).toContain("line-1");
			expect(textOutput(failed)).toContain("[... middle omitted ...]");
			expect(textOutput(failed)).toContain("line-40");

			// Single oversized UTF-8 line reports partial-line size cleanly on exit 0.
			const longLineTool = createBashTool({ maxLines: 10, maxBytes: 64 });
			const partial = await run(
				longLineTool,
				{ command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('é'.repeat(80))"` },
				env,
			);
			expect(partial.diagnostics?.some((d) => d.code === "partial_line" && d.message.includes("160B"))).toBe(true);
		});
	});
});
