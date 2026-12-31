// vitest: isolated (the read card initializes the module-scoped theme)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { createReadTool, createReadToolDefinition } from "../src/core/tools/read.ts";
import { createWriteTool } from "../src/core/tools/write.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";
import { createToolContext, getTextOutput, useToolDirectory } from "./tools.test-fixtures.ts";

const readTool = createReadTool(process.cwd());
const writeTool = createWriteTool(process.cwd());

function createTinyBmp1x1Red24bpp(): Buffer {
	const buffer = Buffer.alloc(58);
	buffer.write("BM", 0, "ascii");
	buffer.writeUInt32LE(buffer.length, 2);
	buffer.writeUInt32LE(54, 10);
	buffer.writeUInt32LE(40, 14);
	buffer.writeInt32LE(1, 18);
	buffer.writeInt32LE(1, 22);
	buffer.writeUInt16LE(1, 26);
	buffer.writeUInt16LE(24, 28);
	buffer.writeUInt32LE(0, 30);
	buffer.writeUInt32LE(4, 34);
	buffer[56] = 0xff;
	return buffer;
}

let testDir: string;
useToolDirectory((cwd) => {
	testDir = cwd;
});

describe("read tool", () => {
	it("should read file contents that fit within limits", async () => {
		const testFile = join(testDir, "test.txt");
		const content = "Hello, world!\nLine 2\nLine 3";
		writeFileSync(testFile, content);

		const result = await readTool.execute("test-call-1", { path: testFile });

		expect(getTextOutput(result)).toBe(content);
		// No truncation message since file fits within limits
		expect(getTextOutput(result)).not.toContain("Use offset=");
		expect(result.details).toBeUndefined();
		expect(result.structuredContent).toBe(content);
	});

	it("should handle non-existent files", async () => {
		const testFile = join(testDir, "nonexistent.txt");

		await expect(readTool.execute("test-call-2", { path: testFile })).rejects.toThrow(/ENOENT|not found/i);
	});

	it("should truncate files exceeding line limit", async () => {
		const testFile = join(testDir, "large.txt");
		const lines = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`);
		writeFileSync(testFile, lines.join("\n"));

		const result = await readTool.execute("test-call-3", { path: testFile });
		const output = getTextOutput(result);

		expect(output).toContain("Line 1");
		expect(output).toContain("Line 2000");
		expect(output).not.toContain("Line 2001");
		expect(output).toContain("[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]");
		expect(result.details?.truncation).toMatchObject({
			truncated: true,
			truncatedBy: "lines",
			totalLines: 2500,
			outputLines: 2000,
		});
	});

	it("should truncate when byte limit exceeded", async () => {
		const testFile = join(testDir, "large-bytes.txt");
		// Create file that exceeds 50KB byte limit but has fewer than 2000 lines
		const lines = Array.from({ length: 500 }, (_, i) => `Line ${i + 1}: ${"x".repeat(200)}`);
		writeFileSync(testFile, lines.join("\n"));

		const result = await readTool.execute("test-call-4", { path: testFile });
		const output = getTextOutput(result);

		expect(output).toContain("Line 1:");
		// Should show byte limit message
		expect(output).toMatch(
			/\[Showing lines 1-\d+ of 500 \(.* limit\)\. \d+ lines remain: to read them all, call read at offsets \d+ and \d+ in one response\. For a part, use offset=\d+ and a limit\.\]/,
		);
		expect(result.structuredContent).toBe(lines.join("\n"));

		const paged = await readTool.execute("read-byte-limit-explicit", { path: testFile, limit: 2000 });
		expect(paged.structuredContent).toMatch(/\[Showing lines 1-\d+ of 500 \(50\.0KB limit\)/);
	});

	it.each([
		{ name: "offset", input: { offset: 51 }, from: 51, to: 100, more: 0 },
		{ name: "limit", input: { limit: 10 }, from: 1, to: 10, more: 90 },
		{ name: "offset and limit", input: { offset: 41, limit: 20 }, from: 41, to: 60, more: 40 },
	])("reads the requested page with $name", async ({ input, from, to, more }) => {
		const path = join(testDir, "paging.txt");
		const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
		writeFileSync(path, lines.join("\n"));

		const result = await readTool.execute("read-page", { path, ...input });
		const page = lines.slice(from - 1, to).join("\n");
		expect(getTextOutput(result)).toBe(
			more ? `${page}\n\n[${more} more lines in file. Use offset=${to + 1} to continue.]` : page,
		);
	});

	it("answers an offset past the end with the last lines and the line count", async () => {
		const shortFile = join(testDir, "short.txt");
		writeFileSync(shortFile, "Line 1\nLine 2\nLine 3");
		// Fewer lines than the default: the whole file.
		expect(getTextOutput(await readTool.execute("test-call-8", { path: shortFile, offset: 100 }))).toBe(
			"[Offset 100 is past the end: the file has 3 lines. Reading from line 1 instead.]\n\nLine 1\nLine 2\nLine 3",
		);
		const longFile = join(testDir, "long.txt");
		const lines = Array.from({ length: 250 }, (_, i) => `Line ${i + 1}`);
		writeFileSync(longFile, lines.join("\n"));
		// With a limit: the last `limit` lines.
		expect(getTextOutput(await readTool.execute("test-call-8", { path: longFile, offset: 400, limit: 3 }))).toBe(
			"[Offset 400 is past the end: the file has 250 lines. Reading from line 248 instead.]\n\nLine 248\nLine 249\nLine 250",
		);
		// Without a limit: the last 100 lines.
		expect(getTextOutput(await readTool.execute("test-call-8", { path: longFile, offset: 251 }))).toBe(
			`[Offset 251 is past the end: the file has 250 lines. Reading from line 151 instead.]\n\n${lines.slice(150).join("\n")}`,
		);
	});

	it.each([
		{ limit: -1 },
		{ limit: 0 },
		{ limit: 0.5 },
		{ limit: 1.5 },
		{ limit: 0, offset: 400 },
		{ offset: -1 },
		{ offset: 0 },
		{ offset: 0.5 },
		{ offset: 1.5 },
	])("PIF-387: rejects invalid line ranges %j even on direct SDK calls", async (input) => {
		const path = join(testDir, "read-paging.txt");
		writeFileSync(path, "one\ntwo\nthree\nfour\n");
		const field = input.limit === undefined ? "offset" : "limit";
		await expect(readTool.execute("read-range", { path, ...input })).rejects.toThrow(
			`${field} must be a positive integer`,
		);
	});

	it("PIF-387: advances by whole lines until the final page", async () => {
		const path = join(testDir, "read-paging.txt");
		writeFileSync(path, "one\ntwo\nthree\nfour\nfive\n");
		let offset = 1;
		for (const page of ["one\ntwo", "three\nfour", "five"]) {
			const output = getTextOutput(await readTool.execute("read-range", { path, offset, limit: 2 }));
			const [body, notice] = output.split("\n\n");
			expect(body.trimEnd()).toBe(page);
			if (page === "five") {
				expect(notice).toBeUndefined();
			} else {
				const next = Number(/offset=(\S+)/.exec(notice)?.[1]);
				expect(next).toBe(offset + 2);
				offset = next;
			}
		}
	});

	it.each([
		{ source: "", input: {}, expected: "" },
		{ source: "one\n", input: { offset: 2 }, expected: "" },
		{ source: "one\n", input: { limit: 1 }, expected: "one" },
		{ source: "one\r\ntwo\r\n", input: { offset: 2, limit: 1 }, expected: "two\r" },
		{ source: "one\r\ntwo\rthree\n", input: { offset: 2 }, expected: "two\rthree\n" },
	])("preserves paging and newline semantics for $input on $source", async ({ source, input, expected }) => {
		const testFile = join(testDir, "read-paging.txt");
		writeFileSync(testFile, source);
		const result = await readTool.execute("read-paging", { path: testFile, ...input });
		expect(getTextOutput(result)).toBe(expected);
		expect(result.structuredContent).toBe(expected);
		expect(result.details).toBeUndefined();
	});

	it("preserves selected UTF-8 byte totals at the head boundary", async () => {
		const testFile = join(testDir, "read-bytes.txt");
		const line = "é".repeat(25_600);
		writeFileSync(testFile, `skip\n${line}\nlast\n`);
		const result = await readTool.execute("read-bytes", { path: testFile, offset: 2 });
		expect(getTextOutput(result)).toBe(
			`${line}\n\n[Showing lines 2-2 of 3 (50.0KB limit). Use offset=3 to continue.]`,
		);
		expect(result.details?.truncation).toMatchObject({
			content: line,
			truncated: true,
			truncatedBy: "bytes",
			totalLines: 2,
			totalBytes: 51_206,
			outputLines: 1,
			outputBytes: 51_200,
			firstLineExceedsLimit: false,
		});
	});

	it("honors cancellation during an async custom read and permits a later call", async () => {
		const started = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<Buffer>();
		const controller = new AbortController();
		const tool = createReadTool(testDir, {
			operations: {
				access: async () => {},
				readFile: async () => {
					started.resolve();
					return pending.promise;
				},
			},
		});
		const rejected = expect(tool.execute("read-abort", { path: "remote.txt" }, controller.signal)).rejects.toThrow(
			"Operation aborted",
		);
		await started.promise;
		controller.abort();
		pending.resolve(Buffer.from("after\n"));
		await rejected;
		const result = await tool.execute("read-after-abort", { path: "remote.txt", limit: 1 });
		expect(getTextOutput(result)).toBe("after");
	});

	it("should detect image MIME type from file magic (not extension)", async () => {
		const png1x1Base64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
		const pngBuffer = Buffer.from(png1x1Base64, "base64");

		const testFile = join(testDir, "image.txt");
		writeFileSync(testFile, pngBuffer);

		const result = await readTool.execute("test-call-img-1", { path: testFile });

		expect(result.content[0]?.type).toBe("text");
		expect(getTextOutput(result)).toContain(`Read image file ${testFile} [image/png]`);

		const imageBlock = result.content.find(
			(c): c is { type: "image"; mimeType: string; data: string } => c.type === "image",
		);
		expect(imageBlock).toBeDefined();
		expect(imageBlock?.mimeType).toBe("image/png");
		expect((imageBlock?.data ?? "").length).toBeGreaterThan(0);
		// Programmatic callers get the same image as a block. https://github.com/earendil-works/pi/issues/10251
		expect(result.structuredContent).toEqual({
			type: "image",
			data: imageBlock?.data,
			mimeType: "image/png",
			width: 1,
			height: 1,
			note: getTextOutput(result),
		});
	});

	it("should keep a text-only model's image warning out of what the model gets", async () => {
		const png1x1Base64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
		const testFile = join(testDir, "text-model.png");
		writeFileSync(testFile, Buffer.from(png1x1Base64, "base64"));
		const ctx = await createToolContext(testDir, {
			...claudeSonnet45,
			id: "text-only",
			input: ["text"],
		});

		const result = await createReadToolDefinition(testDir).execute(
			"test-call-img-text-model",
			{ path: testFile },
			undefined,
			undefined,
			ctx,
		);

		// The result is replayed after a switch to a vision model, so it keeps the image and no
		// note saying the model cannot see it; pi-ai replaces the image per request instead.
		expect(getTextOutput(result)).toBe(`Read image file ${testFile} [image/png]`);
		expect(result.content.some((c) => c.type === "image")).toBe(true);

		// The user still sees the warning, collapsed and expanded.
		initTheme("dark");
		const component = new ToolExecutionComponent(
			"read",
			"test-call-img-text-model",
			{ path: testFile },
			{},
			createReadToolDefinition(testDir),
			new TuiAltScreen(new VirtualTerminal()),
			testDir,
		);
		component.updateResult({ ...result, isError: false });
		const warning = "[text-only does not support images; it saw a placeholder instead]";
		expect(stripVTControlCharacters(component.render(120).join("\n"))).toContain(warning);
		component.setExpanded(true);
		expect(stripVTControlCharacters(component.render(120).join("\n"))).toContain(warning);
	});

	it("should read BMP files from disk as PNG image attachments", async () => {
		const testFile = join(testDir, "image.bmp");
		writeFileSync(testFile, createTinyBmp1x1Red24bpp());

		const result = await readTool.execute("test-call-img-bmp", { path: testFile });

		expect(result.content[0]?.type).toBe("text");
		expect(getTextOutput(result)).toContain(`Read image file ${testFile} [image/png]`);
		expect(getTextOutput(result)).toContain("[Image converted from image/bmp to image/png.]");

		const imageBlock = result.content.find(
			(c): c is { type: "image"; mimeType: string; data: string } => c.type === "image",
		);
		expect(imageBlock).toBeDefined();
		expect(imageBlock?.mimeType).toBe("image/png");
		expect(Buffer.from(imageBlock?.data ?? "", "base64")[0]).toBe(0x89);
	});

	it("should treat files with image extension but non-image content as text", async () => {
		const testFile = join(testDir, "not-an-image.png");
		writeFileSync(testFile, "definitely not a png");

		const result = await readTool.execute("test-call-img-2", { path: testFile });
		const output = getTextOutput(result);

		expect(output).toContain("definitely not a png");
		expect(result.content.some((c) => c.type === "image")).toBe(false);
	});
});

describe("write tool", () => {
	it.each([
		["file", ["test.txt"]],
		["file with missing parents", ["nested", "dir", "test.txt"]],
	])("writes a %s", async (_name, parts) => {
		const path = join(testDir, ...parts);
		const result = await writeTool.execute("write-file", { path, content: "Written content" });

		expect(readFileSync(path, "utf8")).toBe("Written content");
		expect(getTextOutput(result)).toBe(`Successfully wrote to ${path}`);
	});
});
