import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { characterEnd } from "@earendil-works/chord/output";
import { afterAll, describe, expect, it } from "vitest";
import { NodeExecutionEnv } from "../src/env/node.ts";
import type { ToolDiagnostic, ToolExecutionApi } from "../src/harness/types.ts";
import { detectSupportedImageMimeType } from "../src/tools/image.ts";
import { createReadTool } from "../src/tools/read.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	STRUCTURED_MAX_BYTES,
	truncateHead,
	utf8ByteLength,
} from "../src/truncate.ts";

const MAX_NAMED_PAGES = 5;
const PAST_END_LINES = 100;

function referenceRemainingPageOffsets(
	allLines: readonly string[],
	start: number,
	totalFileLines: number,
): number[] | undefined {
	const offsets = [start + 1];
	let pageLines = 0;
	let pageBytes = 0;
	for (let line = start; line < totalFileLines; line++) {
		const size = utf8ByteLength(allLines[line]!);
		if (size > DEFAULT_MAX_BYTES) return undefined;
		const joinedBytes = pageBytes + size + (pageLines > 0 ? 1 : 0);
		if (pageLines < DEFAULT_MAX_LINES && joinedBytes <= DEFAULT_MAX_BYTES) {
			pageLines++;
			pageBytes = joinedBytes;
			continue;
		}
		if (offsets.length === MAX_NAMED_PAGES) return undefined;
		offsets.push(line + 1);
		pageLines = 1;
		pageBytes = size;
	}
	return offsets;
}

function referenceReadCallsAt(offsets: number[], qualifiers: string[]): string {
	const list =
		offsets.length === 1
			? `offset ${offsets[0]}`
			: `offsets ${offsets.slice(0, -1).join(", ")} and ${offsets[offsets.length - 1]}`;
	const conditions = qualifiers.length > 0 ? ` with ${qualifiers.join(" and ")}` : "";
	return `call read at ${list}${conditions}${offsets.length > 1 ? " in one response" : ""}`;
}

/**
 * The `read` tool before bounded reads, kept as the reference: it decodes the whole file, splits it into lines, and
 * truncates the selection. The tool must give the same result while reading only a bounded part of the file.
 */
function referenceRead(bytes: Uint8Array, path: string, offset: number | undefined, limit: number | undefined) {
	const mimeType = detectSupportedImageMimeType(bytes);
	if (mimeType) {
		const block = { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType };
		return {
			output: [block],
			structuredOutput: block,
			diagnostics: [{ severity: "info", code: "image", message: `Read image file ${path} [${mimeType}].` }],
		};
	}
	const textContent = new TextDecoder().decode(bytes);
	const allLines = textContent.split("\n");
	const fileEndsWithNewline = bytes.length > 0 && bytes[bytes.length - 1] === 0x0a;
	const totalFileLines = fileEndsWithNewline ? allLines.length - 1 : allLines.length;
	const requestedStart = offset ? Math.max(0, offset - 1) : 0;
	const recovered = requestedStart >= allLines.length;
	const tailLines = limit !== undefined && Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : PAST_END_LINES;
	const startLine = recovered ? Math.max(0, totalFileLines - tailLines) : requestedStart;
	const effectiveLimit = recovered ? undefined : limit;
	const sliceStart = Number.isNaN(startLine) ? 0 : Math.trunc(startLine);
	const startLineDisplay = sliceStart + 1;
	let selectedLines: string[];
	if (effectiveLimit !== undefined) {
		const endLine = Math.min(startLine + effectiveLimit, allLines.length);
		selectedLines = allLines.slice(startLine, endLine);
	} else {
		selectedLines = allLines.slice(startLine);
	}
	const selectedContent = selectedLines.join("\n");
	const { content: headText, ...truncation } = truncateHead(selectedContent);
	const diagnostics: ToolDiagnostic[] = [];
	if (recovered) {
		diagnostics.push({
			severity: "info",
			message: `Offset ${offset} is past the end: the file has ${totalFileLines} lines. Reading from line ${sliceStart + 1} instead.`,
		});
	}
	let outputText = headText;
	let details: object | undefined;
	if (truncation.firstLineExceedsLimit) {
		const lineBytes = new TextEncoder().encode(allLines[sliceStart]);
		const end = characterEnd(lineBytes, DEFAULT_MAX_BYTES);
		outputText = new TextDecoder().decode(lineBytes.subarray(0, end));
		diagnostics.push({
			severity: "warn",
			code: "truncated",
			message: `Line ${startLineDisplay} is ${formatSize(lineBytes.byteLength)}, exceeds the ${formatSize(DEFAULT_MAX_BYTES)} limit; showing its first ${formatSize(end)}. Use bash: sed -n '${startLineDisplay}p' ${path} | tail -c +${end + 1}`,
		});
		details = { truncation: { ...truncation, outputBytes: end, outputLines: 1 } };
	} else if (truncation.truncated) {
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		const remaining = totalFileLines - endLineDisplay;
		const limitText = truncation.truncatedBy === "lines" ? "" : ` (${formatSize(DEFAULT_MAX_BYTES)} limit)`;
		const shown = `Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}${limitText}.`;
		const next = `Use offset=${nextOffset} to continue.`;
		let notice: string;
		if (remaining <= 0) {
			notice = `${shown} Only the final newline was omitted.`;
		} else {
			const offsets = Number.isInteger(nextOffset)
				? referenceRemainingPageOffsets(allLines, nextOffset - 1, totalFileLines)
				: undefined;
			if (offsets === undefined) {
				notice = `${shown} ${remaining} lines remain. ${next}`;
			} else if (offsets.length === 1 && effectiveLimit === undefined) {
				notice = `${shown} ${next}`;
			} else {
				const qualifiers = effectiveLimit === undefined ? [] : ["no limit"];
				notice = `${shown} ${remaining} lines remain: to read them all, ${referenceReadCallsAt(offsets, qualifiers)}. For a part, use offset=${nextOffset} and a limit.`;
			}
		}
		diagnostics.push({
			severity: "info",
			code: "truncated",
			message: notice,
		});
		details = { truncation };
	} else if (effectiveLimit !== undefined && !Number.isNaN(effectiveLimit)) {
		const endLineExclusive = sliceStart + selectedLines.length;
		if (endLineExclusive < totalFileLines) {
			const remaining = totalFileLines - endLineExclusive;
			const nextOffset = endLineExclusive + 1;
			diagnostics.push({
				severity: "info",
				message: `${remaining} more ${remaining === 1 ? "line" : "lines"} in file. Use offset=${nextOffset} to continue.`,
			});
		}
	}
	const structuredOutput =
		limit === undefined && truncation.truncated && utf8ByteLength(selectedContent) <= STRUCTURED_MAX_BYTES
			? selectedContent
			: outputText;
	return {
		output: outputText === "" ? [] : [{ type: "text", text: outputText }],
		structuredOutput,
		...(details === undefined ? {} : { details }),
		diagnostics,
	};
}

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const PIECES = [
	[0x0a],
	[0x0a],
	[0x61],
	[0x62, 0x63, 0x64, 0x65],
	[0xef, 0xbb, 0xbf],
	[0xc3, 0xa9],
	[0xe2, 0x82, 0xac],
	[0xf0, 0x9f, 0x98, 0x80],
	[0xe2, 0x82],
	[0xff],
	[0x0d, 0x0a],
];

/** Mostly small files, some over the line limit, some over the byte limit, some with one huge line. */
function randomFile(next: () => number): Uint8Array {
	const kind = next();
	if (kind < 0.1) return Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("x\n".repeat(2100))]);
	if (kind < 0.2) {
		const line = new Uint8Array(DEFAULT_MAX_BYTES + 200 + Math.floor(next() * 400)).fill(0x61);
		line[DEFAULT_MAX_BYTES - 1 + Math.floor(next() * 3)] = 0xc3;
		return Uint8Array.from([...line, 0x0a, 0x62]);
	}
	if (kind < 0.3) return new TextEncoder().encode(`${"0123456789".repeat(30)}\n`.repeat(200));
	const bytes: number[] = [];
	const pieces = Math.floor(next() * 80);
	for (let index = 0; index < pieces; index++) bytes.push(...PIECES[Math.floor(next() * PIECES.length)]!);
	return Uint8Array.from(bytes);
}

const OFFSETS = [undefined, 0, 1, 2, 3, 2.5, -4, 50, 2001, 3000, 1e20, Number.NaN];
const LIMITS = [undefined, 0, 1, 2, -3, -1e20, 1.5, 7, 2000, 2500, 1e20, Number.NaN];

function apiFor(env: NodeExecutionEnv): ToolExecutionApi {
	return {
		env,
		output: () => {},
		outputWindow: undefined,
		diagnostic: () => {},
		details: async () => {},
		agent: async () => ({}),
	} as unknown as ToolExecutionApi;
}

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function outcome<T>(run: () => T | Promise<T>): Promise<T | { error: string }> {
	try {
		return await run();
	} catch (error) {
		return { error: (error as Error).message };
	}
}

describe("read tool", () => {
	it("returns exactly what reading the whole file returned", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-read-"));
		dirs.push(cwd);
		const env = new NodeExecutionEnv({ cwd });
		const tool = createReadTool();
		for (let seed = 1; seed <= 400; seed++) {
			const next = random(seed);
			const file = randomFile(next);
			writeFileSync(join(cwd, "f.txt"), file);
			for (let trial = 0; trial < 4; trial++) {
				const offset = OFFSETS[Math.floor(next() * OFFSETS.length)];
				const limit = LIMITS[Math.floor(next() * LIMITS.length)];
				const args = {
					path: "f.txt",
					...(offset === undefined ? {} : { offset }),
					...(limit === undefined ? {} : { limit }),
				};
				const actual = await outcome(() => tool.execute(args, apiFor(env), BACKGROUND_CONTEXT));
				const expected = await outcome(() => referenceRead(file, "f.txt", offset, limit));
				expect(actual, `seed ${seed} offset ${offset} limit ${limit}`).toEqual(expected);
			}
		}
	});

	it("detects animated PNGs whose acTL chunk lies far beyond the header", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-read-"));
		dirs.push(cwd);
		const chunk = (type: string, length: number): number[] => [
			(length >>> 24) & 0xff,
			(length >>> 16) & 0xff,
			(length >>> 8) & 0xff,
			length & 0xff,
			...new TextEncoder().encode(type),
			...new Array<number>(length + 4).fill(0),
		];
		const png = Uint8Array.from([
			0x89,
			0x50,
			0x4e,
			0x47,
			0x0d,
			0x0a,
			0x1a,
			0x0a,
			...chunk("IHDR", 13),
			...chunk("iCCP", 200_000),
			...chunk("acTL", 8),
			...chunk("IDAT", 10),
		]);
		writeFileSync(join(cwd, "a.png"), png);
		const env = new NodeExecutionEnv({ cwd });
		const actual = await outcome(() => createReadTool().execute({ path: "a.png" }, apiFor(env), BACKGROUND_CONTEXT));
		expect(actual).toEqual(await outcome(() => referenceRead(png, "a.png", undefined, undefined)));
	});
});
