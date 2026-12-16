import { execFileSync } from "child_process";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "fs";
import type * as fsPromises from "fs/promises";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createReadToolDefinition, type ReadOperations } from "../src/core/tools/read.ts";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult, truncateHead } from "../src/core/tools/truncate.ts";

/**
 * The offsets a notice names for reading lines from `start` (0-indexed) to the end, found by reading page
 * after page with truncateHead: undefined for more than five pages or a line no read can return.
 */
function referencePageOffsets(allLines: string[], start: number): number[] | undefined {
	const offsets: number[] = [];
	const total = allLines.at(-1) === "" && allLines.length > 1 ? allLines.length - 1 : allLines.length;
	for (let line = start; line < total; ) {
		const page = truncateHead(allLines.slice(line).join("\n"));
		if (page.firstLineExceedsLimit || offsets.length === 5) return undefined;
		offsets.push(line + 1);
		if (!page.truncated) break;
		line += page.outputLines;
	}
	return offsets;
}

function referenceReadCalls(offsets: number[], limit: number | undefined): string {
	const list =
		offsets.length === 1
			? `offset ${offsets[0]}`
			: `offsets ${offsets.slice(0, -1).join(", ")} and ${offsets.at(-1)}`;
	return `call read at ${list}${limit === undefined ? "" : " with no limit"}${offsets.length > 1 ? " in one response" : ""}`;
}

// Observe real file operations, including the position of indexed reads and changes between chunks.
const openHook = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
const readHook = vi.hoisted(() => ({
	run: undefined as ((position: number | null, length: number) => void) | undefined,
}));
vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof fsPromises>();
	const open: typeof actual.open = async (...args) => {
		openHook.run?.();
		const handle = await actual.open(...args);
		if (readHook.run) {
			const read = handle.read.bind(handle);
			handle.read = new Proxy(read, {
				async apply(target, receiver, args) {
					const result = await Reflect.apply(target, receiver, args);
					readHook.run?.(args[3], result.bytesRead);
					return result;
				},
			});
		}
		return handle;
	};
	return { ...actual, open };
});

// The read tool's text path before it streamed (#9654), kept as the reference the new path must match.
function referenceRead(
	textContent: string,
	path: string,
	offset: number | undefined,
	limit: number | undefined,
	// The original limit stays in notices even when the tail is read without a limit.
	requestedLimit = limit,
): { text: string; details: { truncation: TruncationResult } | undefined } {
	const allLines = textContent.split("\n");
	const totalFileLines = textContent.endsWith("\n") ? allLines.length - 1 : allLines.length;
	const startLine = (offset ?? 1) - 1;
	const startLineDisplay = startLine + 1;
	if (startLine >= allLines.length) {
		const tailStart = Math.max(0, totalFileLines - (limit ?? 100));
		const note = `[Offset ${offset} is past the end: the file has ${totalFileLines} lines.`;
		const tail = referenceRead(textContent, path, tailStart + 1, undefined, requestedLimit);
		return {
			text: `${note} Reading from line ${tailStart + 1} instead.]\n\n${tail.text}`,
			details: tail.details,
		};
	}
	let selectedContent: string;
	let userLimitedLines: number | undefined;
	if (limit !== undefined) {
		const endLine = Math.min(startLine + limit, allLines.length);
		selectedContent = allLines.slice(startLine, endLine).join("\n");
		userLimitedLines = endLine - startLine;
	} else {
		selectedContent = allLines.slice(startLine).join("\n");
	}
	const truncation = truncateHead(selectedContent);
	let outputText: string;
	let details: { truncation: TruncationResult } | undefined;
	if (truncation.firstLineExceedsLimit) {
		const firstLineSize = formatSize(Buffer.byteLength(allLines[startLine], "utf-8"));
		outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' '${path}' | head -c ${DEFAULT_MAX_BYTES}]`;
		details = { truncation };
	} else if (truncation.truncated) {
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		const remaining = totalFileLines - endLineDisplay;
		const offsets = referencePageOffsets(allLines, nextOffset - 1);
		const byteLimit = truncation.truncatedBy === "lines" ? "" : ` (${formatSize(DEFAULT_MAX_BYTES)} limit)`;
		const shown = `Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}${byteLimit}.`;
		const notice =
			remaining === 0
				? `${shown} Only the final newline was omitted.`
				: offsets === undefined
					? `${shown} ${remaining} lines remain. Use offset=${nextOffset} to continue.`
					: offsets.length > 1 || requestedLimit !== undefined
						? `${shown} ${remaining} lines remain: to read them all, ${referenceReadCalls(offsets, requestedLimit)}. For a part, use offset=${nextOffset} and a limit.`
						: `${shown} Use offset=${nextOffset} to continue.`;
		outputText = `${truncation.content}\n\n[${notice}]`;
		details = { truncation };
	} else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
		const remaining = totalFileLines - (startLine + userLimitedLines);
		const more = remaining === 1 ? "1 more line" : `${remaining} more lines`;
		const nextOffset = startLine + userLimitedLines + 1;
		outputText = `${truncation.content}\n\n[${more} in file. Use offset=${nextOffset} to continue.]`;
	} else {
		outputText = truncation.content;
	}
	return { text: outputText, details };
}

type ReadOutcome = { text: string; details: unknown } | { error: string };

const FILE_PATH = join(tmpdir(), "pi-read-streaming-test-missing", "file.txt");

function referenceOutcome(text: string, offset: number | undefined, limit: number | undefined): ReadOutcome {
	try {
		return referenceRead(text, FILE_PATH, offset, limit);
	} catch (error) {
		return { error: (error as Error).message };
	}
}

async function outcome(
	run: () => Promise<{ content: { type: string; text?: string }[]; details: unknown }>,
): Promise<ReadOutcome> {
	try {
		const result = await run();
		return { text: result.content[0].text ?? "", details: result.details };
	} catch (error) {
		return { error: (error as Error).message };
	}
}

/** Splits bytes into chunks of `size`, so characters and lines split at chunk ends. */
async function* chunked(bytes: Buffer, size: number): AsyncIterable<Uint8Array> {
	for (let position = 0; position < bytes.length; position += size) {
		yield bytes.subarray(position, position + size);
	}
}

function streamingOps(bytes: Buffer, chunkSize: number): ReadOperations {
	return {
		readFile: async () => {
			throw new Error("readFile must not be used when createReadStream is present");
		},
		access: async () => {},
		createReadStream: () => chunked(bytes, chunkSize),
	};
}

function readWith(ops: ReadOperations, offset: number | undefined, limit: number | undefined): Promise<ReadOutcome> {
	const tool = createReadToolDefinition(process.cwd(), { operations: ops });
	return outcome(() =>
		tool.execute("call", { path: FILE_PATH, offset, limit }, undefined, undefined, undefined as never),
	);
}

function lines(count: number, make: (i: number) => string): string {
	return Array.from({ length: count }, (_, i) => make(i)).join("\n");
}

const FIFTY_KB_OF_LINES = `${lines(512, () => "y".repeat(99))}y`;

// Inputs around the boundaries the notices and truncation depend on.
const TEXT_CASES: Record<string, string> = {
	empty: "",
	"no trailing newline": "alpha\nbeta\ngamma",
	"trailing newline": "alpha\nbeta\n",
	"terminated blank line": "alpha\n\n",
	CRLF: "alpha\r\nbeta\r\n\r\ngamma\r\n",
	"multi-byte characters and UTF-8 byte order mark": "\uFEFFé€😀\nñ\u{10348}字\n😀😀😀",
	"2001 lines": lines(2001, (i) => `line ${i}`),
	// truncateHead drops a trailing empty line: the empty line at the line cap must not end the stored lines.
	"2001 lines, an empty line and more": `${lines(2001, (i) => `line ${i}`)}\n\nmore`,
	"first line over 50KB": `${"é".repeat(DEFAULT_MAX_BYTES / 2 + 1)}\nsecond`,
	"line over 50KB after short lines": `a\nb\n${"z".repeat(60 * 1024)}\nc`,
	// 50KB + 1 byte: truncated, yet every line fits, so truncateHead reports truncatedBy "lines".
	"exactly 50KB and a trailing newline": `${FIFTY_KB_OF_LINES}\n`,
	"exactly 50KB, an empty line and more": `${FIFTY_KB_OF_LINES}\n\nmore`,
	"multi-byte characters over 50KB": lines(700, (i) => `${i} ${"€😀".repeat(13)}`),
	// Remaining pages: a last empty line stays on a page that is full by lines.
	"4000 lines and a trailing newline": `${lines(4000, (i) => `line ${i}`)}\n`,
	"five pages by bytes": lines(2400, () => "z".repeat(99)),
	// More pages remain than a notice names.
	"13000 lines": lines(13000, (i) => `${i}`),
};

describe("read tool streaming", () => {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-read-streaming-"));
	afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

	it("gives the same output as the whole-file algorithm", async () => {
		for (const [name, text] of Object.entries(TEXT_CASES)) {
			const bytes = Buffer.from(text, "utf-8");
			const total = text.split("\n").length;
			for (const offset of [undefined, 2, 3, total, total + 1]) {
				for (const limit of [undefined, 1, total]) {
					const expected = referenceOutcome(text, offset, limit);
					for (const chunkSize of [1, 4096]) {
						const label = `${name}, offset ${offset}, limit ${limit}, chunks of ${chunkSize}`;
						expect(await readWith(streamingOps(bytes, chunkSize), offset, limit), label).toEqual(expected);
					}
				}
			}
		}
	});

	it("keeps details key order, which session files serialize", async () => {
		const text = TEXT_CASES["2001 lines"];
		const streamed = (await readWith(streamingOps(Buffer.from(text), 4096), 1, undefined)) as { details: unknown };
		const expected = referenceOutcome(text, 1, undefined) as { details: unknown };
		expect(JSON.stringify(streamed.details)).toBe(JSON.stringify(expected.details));
	});

	it("resolves a cut read without a limit to all of its text for programmatic callers", async () => {
		const long = lines(3000, (i) => `line ${i} €`);
		const oneLine = JSON.stringify({ blob: "x".repeat(60 * 1024) });
		const cases: [name: string, text: string, input: { offset?: number; limit?: number }, all: string | undefined][] =
			[
				["cut at the line cap", long, {}, long],
				["cut, from an offset", long, { offset: 501 }, long.split("\n").slice(500).join("\n")],
				["one line over the byte cap", oneLine, {}, oneLine],
				// These resolve to the model-facing text: the page and its notice.
				["cut, with a limit", long, { limit: 2500 }, undefined],
				["over 1 MiB", lines(11000, () => "z".repeat(99)), {}, undefined],
				["past the end", long, { offset: 4000 }, undefined],
				["not cut", "alpha\nbeta\n", {}, undefined],
			];
		for (const [name, text, input, all] of cases) {
			const bytes = Buffer.from(text, "utf-8");
			const withoutStream: ReadOperations = { readFile: async () => bytes, access: async () => {} };
			for (const ops of [streamingOps(bytes, 5), streamingOps(bytes, 4096), withoutStream]) {
				const tool = createReadToolDefinition(process.cwd(), { operations: ops });
				const result = await tool.execute(
					"call",
					{ path: FILE_PATH, ...input },
					undefined,
					undefined,
					undefined as never,
				);
				const page = result.content[0].type === "text" ? result.content[0].text : "";
				// The model-facing text does not change.
				expect(page, name).toBe(referenceRead(text, FILE_PATH, input.offset, input.limit).text);
				expect(result.structuredContent, name).toBe(all ?? page);
			}
		}

		// A JSON selection is formatted first: all of the formatted text parses.
		const rows = Array.from({ length: 3000 }, (_, id) => ({ id, name: `row ${id}` }));
		const jsonOps: ReadOperations = {
			readFile: async () => Buffer.from(JSON.stringify({ rows })),
			access: async () => {},
		};
		const selected = await createReadToolDefinition(process.cwd(), { operations: jsonOps }).execute(
			"call",
			{ path: FILE_PATH, json: { path: "/rows" } },
			undefined,
			undefined,
			undefined as never,
		);
		expect(selected.content[0].type === "text" ? selected.content[0].text : "").toContain(
			"[Showing JSON selection lines",
		);
		expect(JSON.parse(selected.structuredContent as string)).toEqual(rows);
	});

	it("names offsets whose reads return the rest of the file without gaps or overlap", async () => {
		const path = join(tempDir, "paged.txt");
		// The pages end at the byte cap, at the line cap and at the end of the file.
		const text = [
			lines(900, (i) => `${i} ${"b".repeat(120)}`),
			lines(2500, (i) => `s${i}`),
			lines(200, (i) => `${i} ${"€".repeat(60)}`),
		].join("\n");
		writeFileSync(path, text);
		const tool = createReadToolDefinition(tempDir);
		const read = async (input: { offset?: number; limit?: number }) => {
			const result = await tool.execute("call", { path, ...input }, undefined, undefined, undefined as never);
			return result.content[0].type === "text" ? result.content[0].text : "";
		};
		const first = await read({ limit: 500 });
		const named = /to read them all, call read at offsets (.+) with no limit in one response\./.exec(first);
		const offsets = named?.[1].split(/, | and /).map(Number) ?? [];
		expect(offsets).toHaveLength(3);
		expect(offsets[0]).toBe(first.split("\n\n[Showing")[0].split("\n").length + 1);
		const pages = await Promise.all(offsets.map((offset) => read({ offset })));
		expect(pages.map((page) => page.replace(/\n\n\[Showing lines [^\]]*\]$/, "")).join("\n")).toBe(
			text
				.split("\n")
				.slice(offsets[0] - 1)
				.join("\n"),
		);
		expect(pages[2]).not.toContain("offset=");
	});

	it("decodes multi-byte characters split across chunks and invalid UTF-8 like Buffer.toString", async () => {
		const bytes = Buffer.concat([
			Buffer.from("aé€😀\n😀b\u{10348}\n", "utf-8"),
			Buffer.from([0x61, 0xc3, 0x0a, 0xe2, 0x82, 0x0a, 0xff, 0xfe, 0x80, 0xf0, 0x9f, 0x98, 0x0a, 0xed, 0xa0, 0x80]),
		]);
		for (const chunkSize of [1, 2, 3]) {
			expect(await readWith(streamingOps(bytes, chunkSize), undefined, undefined)).toEqual(
				referenceOutcome(bytes.toString("utf-8"), undefined, undefined),
			);
		}
	});

	it("uses readFile for operations without createReadStream", async () => {
		const text = "one\ntwo\nthree\nfour";
		const ops: ReadOperations = { readFile: async () => Buffer.from(text), access: async () => {} };
		for (const [offset, limit] of [
			[undefined, undefined],
			[2, 1],
			[9, undefined],
		] as const) {
			expect(await readWith(ops, offset, limit)).toEqual(referenceOutcome(text, offset, limit));
		}
	});

	it("reads local files through a single handle", async () => {
		const path = join(tempDir, "local.txt");
		const text = lines(3000, (i) => `${i} ${"w".repeat(i % 40)}`);
		writeFileSync(path, text);
		const tool = createReadToolDefinition(tempDir);
		for (const [offset, limit] of [
			[undefined, undefined],
			[1500, 10],
		] as const) {
			const result = await outcome(() =>
				tool.execute("call", { path, offset, limit }, undefined, undefined, undefined as never),
			);
			expect(result).toEqual(referenceRead(text, path, offset, limit));
		}
		await expect(tool.execute("call", { path: tempDir }, undefined, undefined, undefined as never)).rejects.toThrow(
			"EISDIR",
		);
	});

	it("reads and sniffs a small file once, even for a past-end offset", async () => {
		const path = join(tempDir, "short.txt");
		writeFileSync(path, "\nfirst\nlast\n");
		const opened = vi.fn();
		const reads = vi.fn();
		openHook.run = opened;
		readHook.run = reads;
		try {
			const result = await createReadToolDefinition(tempDir).execute(
				"call",
				{ path, offset: 8, limit: 2 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(result.structuredContent).toBe(
				"[Offset 8 is past the end: the file has 3 lines. Reading from line 2 instead.]\n\nfirst\nlast\n",
			);
			expect(opened).toHaveBeenCalledOnce();
			expect(reads).toHaveBeenCalledOnce();
		} finally {
			openHook.run = undefined;
			readHook.run = undefined;
		}
	});

	it("seeks to the indexed tail and pages, then discards the index on a same-size replacement", async () => {
		const path = join(tempDir, "indexed.txt");
		const text = `${lines(50000, (i) => `${i} ${"字".repeat(10)}`)}\n`;
		writeFileSync(path, text);
		const tool = createReadToolDefinition(tempDir);
		const positions: (number | null)[] = [];
		readHook.run = (pos) => positions.push(pos);
		const read = (offset: number, limit?: number) =>
			outcome(() => tool.execute("call", { path, offset, limit }, undefined, undefined, undefined as never));
		try {
			expect(await read(51000, 2)).toEqual(referenceRead(text, path, 51000, 2));
			const firstPass = Math.ceil(Buffer.byteLength(text) / (512 * 1024));
			expect(positions).toHaveLength(firstPass + 1);
			expect(positions.at(-1)).toBeGreaterThan(Buffer.byteLength(text) - 40_000);
			for (const [offset, limit] of [
				[48000, 2],
				[51000, 2],
				[2049, undefined],
			] as const) {
				positions.length = 0;
				expect(await read(offset, limit)).toEqual(referenceRead(text, path, offset, limit));
				expect(positions).toHaveLength(1);
				expect(positions[0]).toBeGreaterThan(0);
			}
			const replacement = text.replace("\n", " ");
			writeFileSync(`${path}.new`, replacement);
			renameSync(`${path}.new`, path);
			positions.length = 0;
			expect(await read(48000, 2)).toEqual(referenceRead(replacement, path, 48000, 2));
			expect(positions).toHaveLength(firstPass);
		} finally {
			readHook.run = undefined;
		}
	});

	it("preserves exact page counts and malformed UTF-8 bytes across local reads and cache hits", async () => {
		const path = join(tempDir, "invalid.txt");
		const bytes = Buffer.concat([
			Buffer.from("\uFEFFone\r\ntwo\n"),
			Buffer.alloc(512 * 1024 - 13, "x"),
			Buffer.from("😀\n"),
			Buffer.from("😀\n".repeat(115000)),
			Buffer.from([0xe2, 0x82, 0x0a, 0xed, 0xa0, 0x80, 0x0a]),
		]);
		writeFileSync(path, bytes);
		const text = bytes.toString("utf8");
		const tool = createReadToolDefinition(tempDir);
		for (const [offset, limit] of [[1], [1, 100000], [3], [4], [114999], [115007, 3]] as const) {
			const result = await outcome(() =>
				tool.execute("call", { path, offset, limit }, undefined, undefined, undefined as never),
			);
			expect(result, `${offset}, ${limit}`).toEqual(referenceRead(text, path, offset, limit));
		}
	});

	it("reads a local file up to its size when opened, like fs.readFile", async () => {
		const path = join(tempDir, "growing.txt");
		// Larger than a 512 KiB chunk, so the append lands before the reader reaches the end.
		writeFileSync(path, `head\n${"x".repeat(800_000)}`);
		readHook.run = () => {
			readHook.run = undefined;
			appendFileSync(path, "\nadded");
		};
		const tool = createReadToolDefinition(tempDir);
		const result = await tool.execute("call", { path, limit: 1 }, undefined, undefined, undefined as never);
		expect(result.content[0]).toEqual({
			type: "text",
			text: "head\n\n[1 more line in file. Use offset=2 to continue.]",
		});
	});

	// #11956
	it("rejects without an unhandled stream error when aborted while opening a local file", async () => {
		const path = join(tempDir, "abort-on-open.txt");
		writeFileSync(path, "line\n");
		const controller = new AbortController();
		openHook.run = () => {
			openHook.run = undefined;
			controller.abort();
		};
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		try {
			const tool = createReadToolDefinition(tempDir);
			await expect(tool.execute("call", { path }, controller.signal, undefined, undefined as never)).rejects.toThrow(
				"Operation aborted",
			);
			// The stream's 'error' would be emitted on a later tick.
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			process.off("uncaughtException", onUncaught);
			openHook.run = undefined;
		}
		expect(uncaught).toEqual([]);
	});

	it("stops reading a local file when aborted mid-read", async () => {
		const path = join(tempDir, "abort-mid-read.txt");
		// Abort after the first of several chunks.
		writeFileSync(path, "x".repeat(1024 * 1024));
		const controller = new AbortController();
		let chunks = 0;
		readHook.run = () => {
			chunks++;
			controller.abort();
		};
		try {
			const tool = createReadToolDefinition(tempDir);
			await expect(tool.execute("call", { path }, controller.signal, undefined, undefined as never)).rejects.toThrow(
				"Operation aborted",
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			readHook.run = undefined;
		}
		expect(chunks).toBe(1);
	});

	it("reads a 200 MB line with a 64 MB heap", () => {
		// A child process, so a regression that stores the whole line runs out of memory instead of passing.
		const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
		const readToolUrl = pathToFileURL(resolve(__dirname, "../src/core/tools/read.ts")).href;
		const script = `
			import { createReadToolDefinition } from ${JSON.stringify(readToolUrl)};
			// 64 KB chunks, as fs streams them: larger decoded strings live outside the V8 heap and its limit.
			const chunk = Buffer.alloc(64 * 1024, "x");
			async function* createReadStream() { for (let i = 0; i < 3200; i++) yield chunk; }
			const operations = { readFile: async () => Buffer.alloc(0), access: async () => {}, createReadStream };
			const tool = createReadToolDefinition(process.cwd(), { operations });
			const result = await tool.execute("call", { path: "big.log" });
			process.stdout.write(result.content[0].text);
		`;
		const output = execFileSync(
			process.execPath,
			["--max-old-space-size=64", "--import", sourceResolverUrl, "--input-type=module", "--eval", script],
			{ encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
		);
		expect(output).toBe(
			`[Line 1 is 200.0MB, exceeds 50.0KB limit. Use bash: sed -n '1p' '${resolve("big.log")}' | head -c ${DEFAULT_MAX_BYTES}]`,
		);
	});

	it("stops consuming the stream when aborted", async () => {
		const controller = new AbortController();
		let chunksRead = 0;
		let closed = false;
		const ops: ReadOperations = {
			readFile: async () => Buffer.alloc(0),
			access: async () => {},
			async *createReadStream(_path, { signal }) {
				expect(signal).toBe(controller.signal);
				try {
					while (true) {
						chunksRead++;
						if (chunksRead === 3) controller.abort();
						await new Promise((resolve) => setTimeout(resolve, 1));
						yield Buffer.from("line\n");
					}
				} finally {
					closed = true;
				}
			},
		};
		const tool = createReadToolDefinition(process.cwd(), { operations: ops });
		await expect(
			tool.execute("call", { path: FILE_PATH }, controller.signal, undefined, undefined as never),
		).rejects.toThrow("Operation aborted");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(closed).toBe(true);
		expect(chunksRead).toBe(3);
	});
});
