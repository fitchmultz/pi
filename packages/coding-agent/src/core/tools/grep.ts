import { isUtf8 } from "node:buffer";
import { stat as fsStat, lstat, realpath } from "node:fs/promises";
import type { Readable } from "node:stream";
import { formatSearchToolTimeoutMessage } from "@earendil-works/pi-durable/tools/search-bounds";
import { Minimatch } from "minimatch";
import path from "path";
import { type Static, Type } from "typebox";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { buildPrefixExclusions } from "./glob-prune.ts";
import { localMissingPathLookup, withMissingPathHint } from "./missing-path.ts";
import {
	findExisting,
	isAbsence,
	isInsideGitRepoSync,
	localEntry,
	lookupFailure,
	readCandidates,
	targetsGitPath,
} from "./path-utils.ts";
import { grepRenderers } from "./renderers/grep.ts";
import {
	launchSearchProcess,
	resolveSearchToolTimeout,
	type SearchExecution,
	SearchTimeoutError,
	startSearchExecution,
} from "./search-process.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import {
	DEFAULT_MAX_BYTES,
	formatCountLimit,
	formatSize,
	GREP_MAX_LINE_LENGTH,
	sliceTail,
	type TruncationResult,
	truncateHead,
	truncateLine,
} from "./truncate.ts";

const grepSchema = Type.Object({
	pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
	glob: Type.Optional(
		Type.String({
			description:
				"Filter directory searches only; explicit files ignore glob. Patterns are relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', they match file names at any depth.",
		}),
	),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(
		Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" }),
	),
	context: Type.Optional(
		Type.Number({ description: "Number of lines to show before and after each match (default: 0)" }),
	),
	limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
});

export const grepToolSystemPromptContribution = {
	snippet: "Search file contents for patterns (respects .gitignore)",
	guidelines: [],
} as const;

export type GrepToolInput = Static<typeof grepSchema>;
const DEFAULT_LIMIT = 100;
const MULTILINE_HINT = "Search a single line with grep, or run rg -U via bash for multiline matches.";

export interface GrepToolDetails {
	truncation?: TruncationResult;
	matchLimitReached?: number;
	linesTruncated?: boolean;
}

/**
 * Pluggable operations for the grep tool.
 * The search itself always runs locally; to search a remote system, override the tool's execute().
 */
export interface GrepOperations {
	/**
	 * Check if path is a directory. Throws if path does not exist, with an error whose `code` is `ENOENT`: only then
	 * does the tool try the path's other spellings (Unicode spaces, macOS screenshot names).
	 */
	isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
	/**
	 * @deprecated Ignored. Override the tool's execute() for remote search.
	 */
	readFile?: (absolutePath: string) => Promise<string> | string;
}

async function hasDirectoryPrefix(root: string, segments: readonly string[]): Promise<boolean> {
	let dir = root;
	for (const segment of segments) {
		dir = path.join(dir, segment);
		// Only real directories can be left unfiltered: rg would search a file with that name.
		const entry = await lstat(dir).catch(() => undefined);
		if (!entry?.isDirectory()) return false;
	}
	return true;
}

type PathFilter =
	| { readonly kind: "include"; readonly matcher: Minimatch }
	| { readonly kind: "exclude"; readonly matcher: Minimatch; readonly directoryOnly: boolean };

function createPathMatcher(pattern: string): Minimatch {
	return new Minimatch(pattern.replace(/^\//, ""), {
		dot: true,
		noext: true,
		nocomment: true,
		nonegate: true,
		matchBase: !pattern.includes("/"),
	});
}

function matchesPathFilter(relativePath: string, filter: PathFilter): boolean {
	if (filter.kind === "include") {
		return filter.matcher.match(relativePath);
	}
	if (!filter.directoryOnly && filter.matcher.match(relativePath)) {
		return false;
	}
	for (let slash = relativePath.indexOf("/"); slash !== -1; slash = relativePath.indexOf("/", slash + 1)) {
		if (filter.matcher.match(relativePath.slice(0, slash))) {
			return false;
		}
	}
	return true;
}

/** Narrow the search without overriding ignore files. Return any path filter rg cannot apply by file type. */
async function addDirectoryFilters(
	args: string[],
	root: string,
	glob: string | undefined,
): Promise<PathFilter | undefined> {
	// rg walks the physical cwd's ancestors, even when the search root is a symlink.
	const directory = await realpath(root);
	if (!isInsideGitRepoSync(directory)) args.push("--no-require-git");
	const pattern = glob?.replace(/^(!?)(?:\.\/)+/, "$1");
	if (!pattern || !targetsGitPath(pattern)) args.push("--glob", "!.git");
	if (!pattern || /^(?:\*\*\/)*\*{1,2}$/.test(pattern)) return undefined;
	if (pattern.startsWith("!")) {
		if (pattern.includes("?")) {
			// globset treats ? as one byte rather than one character; keep minimatch for negated ? patterns too.
			const stripped = pattern.slice(1);
			const directoryOnly = stripped.endsWith("/");
			const matchPattern = directoryOnly ? stripped.replace(/\/+$/, "") : stripped;
			return { kind: "exclude", matcher: createPathMatcher(matchPattern), directoryOnly };
		}
		args.push("--glob", pattern);
		return undefined;
	}

	// Positive --glob and --iglob override .gitignore. A type filter runs after ignore rules and
	// checks basenames before opening files. Colons delimit type specs; brace alternatives can span paths.
	const prune = pattern.includes("/") ? buildPrefixExclusions(pattern) : undefined;
	let remainder = pattern;
	if (prune && (await hasDirectoryPrefix(root, prune.literalDirs))) {
		for (const exclusion of prune.exclusions) args.push("--glob", `!${exclusion}`);
		remainder = prune.remainder;
		if (remainder === "**") {
			// Match explicit-file operands: path globs previously searched files passed directly to rg.
			args.push("--binary");
			return undefined;
		}
	}
	const slash = remainder.lastIndexOf("/");
	const basename = remainder.slice(slash + 1);
	const typeFilter =
		basename &&
		basename !== "*" &&
		basename !== "**" &&
		!basename.startsWith("!") &&
		!basename.includes(":") &&
		// globset treats ? as one byte rather than one character; keep minimatch for patterns with ?.
		!basename.includes("?") &&
		!(prune ? remainder : remainder.slice(0, slash + 1)).includes("{");
	if (typeFilter) {
		args.push("--type-add", `pifilter:${basename}`, "--type", "pifilter");
		if (remainder === `**/${basename}`) {
			if (prune) args.push("--binary");
			return undefined;
		}
	}
	if (slash < 0 && (typeFilter || remainder === "*")) {
		if (prune) args.push("--glob", `!/${prune.dirPrefix}*/`, "--binary");
		return undefined;
	}
	return { kind: "include", matcher: createPathMatcher(pattern) };
}

// Keep each path list well below the host's command-line budget, including space for the
// pattern and environment. An unusually large environment can still require smaller batches.
const MAX_BATCH_FILES = 512;
const MAX_BATCH_BYTES = process.platform === "win32" ? 16 * 1024 : 64 * 1024;

function relativeFilePath(file: string): string {
	const normalized = path.sep === "\\" ? file.replaceAll("\\", "/") : file;
	return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

/** Pause the ignore-aware listing while each batch is searched. Only matching files become search operands. */
async function* matchingBatches(
	cwd: string,
	filters: string[],
	pathFilter: PathFilter,
	execution: SearchExecution,
): AsyncGenerator<string[]> {
	let files: string[] = [];
	let bytes = 0;
	for await (const record of ripgrep(["--files", "-0", ...filters], ["."], cwd, execution, listedPaths)) {
		// A replacement character is safe for matching, but passing it back could open a different file.
		const valid = isUtf8(record);
		const file = record.toString("utf8");
		if (!matchesPathFilter(relativeFilePath(file), pathFilter)) continue;
		if (!valid) {
			throw new Error(
				"grep cannot pass a non-UTF-8 filename matched by this path glob to ripgrep. Omit glob or run rg directly via bash.",
			);
		}
		const size = record.length + 1;
		if (files.length > 0 && bytes + size > MAX_BATCH_BYTES) {
			yield files;
			files = [];
			bytes = 0;
		}
		files.push(file);
		bytes += size;
		if (files.length === MAX_BATCH_FILES) {
			yield files;
			files = [];
			bytes = 0;
		}
	}
	if (files.length > 0) yield files;
}

/** Split --files -0 without decoding. Only paths spanning chunks need a copy, once at their terminator. */
async function* listedPaths(stdout: Readable, check: () => void): AsyncGenerator<Buffer> {
	const fragments: Buffer[] = [];
	const chunks: AsyncIterable<Buffer> = stdout;
	for await (const chunk of chunks) {
		check();
		let start = 0;
		for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
			const part = chunk.subarray(start, end);
			if (fragments.length > 0) {
				fragments.push(part);
				yield Buffer.concat(fragments);
				fragments.length = 0;
			} else if (part.length > 0) {
				yield part;
			}
			start = end + 1;
		}
		if (start < chunk.length) fragments.push(chunk.subarray(start));
	}
}

async function* jsonLines(stdout: Readable, check: () => void): AsyncGenerator<string> {
	const chunks: AsyncIterable<string> = stdout.setEncoding("utf8");
	let partial = "";
	for await (const chunk of chunks) {
		check();
		const records = chunk.split("\n");
		records[0] = partial + records[0];
		partial = records.pop()!;
		for (const record of records) if (record) yield record;
	}
	if (partial) yield partial;
}

/** Own one rg process for the lifetime of its consumer, including early exit at the global match limit. */
async function* ripgrep<T>(
	args: string[],
	files: string[],
	cwd: string | undefined,
	execution: SearchExecution,
	records: (stdout: Readable, check: () => void) => AsyncGenerator<T>,
): AsyncGenerator<T> {
	let child: Awaited<ReturnType<typeof launchSearchProcess>>;
	try {
		child = await launchSearchProcess("rg", ["--no-config", "--hidden", ...args, "--", ...files], cwd, execution);
	} catch (error) {
		// Split only a failed launch, never replay a search that emitted results.
		const cause = error instanceof Error ? (error.cause ?? error) : error;
		if (files.length < 2 || !(cause instanceof Error && "code" in cause && cause.code === "E2BIG")) throw error;
		const middle = Math.floor(files.length / 2);
		yield* ripgrep(args, files.slice(0, middle), cwd, execution, records);
		yield* ripgrep(args, files.slice(middle), cwd, execution, records);
		return;
	}
	if (!child) throw new Error("ripgrep (rg) is not available and could not be downloaded");
	try {
		yield* records(child.stdout, execution.check);
		const { code, stderr, error } = await child.settled;
		execution.check();
		if (error) throw new Error(`Failed to run ripgrep: ${error.message}`, { cause: error });
		if (code !== 0 && code !== 1) {
			let message = stderr.trim() || `ripgrep exited with code ${code}`;
			if (message.startsWith(String.raw`rg: the literal "\n" is not allowed in a regex`)) {
				message += `\n\n${MULTILINE_HINT}`;
			} else if (!args.includes("--fixed-strings") && message.startsWith("rg: regex parse error:")) {
				message +=
					"\n\ngrep uses ripgrep's default regex engine (no --pcre2 or --multiline). Use literal: true for exact text, or use regex syntax supported by the default engine.";
			}
			throw new Error(message);
		}
	} finally {
		child.terminate();
		await child.settled;
		execution.check();
	}
}

interface RgText {
	text?: string;
	bytes?: string;
}

/** Decode a ripgrep JSON text field (path or line). Non-UTF-8 data arrives base64-encoded in `bytes`. */
function decodeRgText(data: RgText | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

interface LinePreview {
	lines: RgText;
	submatches?: { start: number; end: number }[];
}

interface RgLine extends LinePreview {
	path: RgText;
	line_number: number;
}

type VisitLine = (file: string, line: number, preview: LinePreview, isMatch: boolean) => boolean;

async function searchRipgrep(
	searchPath: string,
	isDirectory: boolean,
	{ pattern, ignoreCase, literal, glob }: GrepToolInput,
	context: number,
	visit: VisitLine,
	execution: SearchExecution,
): Promise<void> {
	const args = ["--json", "--line-number", "--color=never", "--with-filename"];
	if (ignoreCase) args.push("--ignore-case");
	if (literal) args.push("--fixed-strings");
	if (context > 0) args.push("--context", String(context));
	args.push("-e", pattern);

	// Directory searches run inside the target and start at "." even for symlinked roots (#11807).
	// An explicit file is always searched, regardless of the glob.
	const filters: string[] = [];
	const pathFilter = isDirectory ? await addDirectoryFilters(filters, searchPath, glob) : undefined;
	const batches = pathFilter
		? matchingBatches(searchPath, filters, pathFilter, execution)
		: [[isDirectory ? "." : searchPath]];
	if (!pathFilter) args.push(...filters);

	execution.check();
	for await (const files of batches) {
		for await (const line of ripgrep(args, files, isDirectory ? searchPath : undefined, execution, jsonLines)) {
			if (!line.startsWith('{"type":"match"') && !line.startsWith('{"type":"context"')) continue;
			let event: { type: string; data: RgLine };
			try {
				event = JSON.parse(line);
			} catch {
				continue;
			}
			const file = decodeRgText(event.data?.path);
			const number = event.data?.line_number;
			if (!file || typeof number !== "number") continue;
			if (!visit(file, number, event.data, event.type === "match")) {
				execution.stopEarly();
				return;
			}
		}
	}
}

/** Keep the first hit visible even on a minified line. Context lines retain their prefix. */
function previewLine(data: LinePreview): { text: string; wasTruncated: boolean } {
	const line = decodeRgText(data.lines).replace(/\r?\n?$/, "");
	const hit = data.submatches?.[0];
	if (line.length <= GREP_MAX_LINE_LENGTH || !hit || hit.end <= GREP_MAX_LINE_LENGTH) return truncateLine(line);

	// rg reports byte offsets into the original line, including for non-UTF-8 input.
	const bytes = data.lines.bytes ? Buffer.from(data.lines.bytes, "base64") : Buffer.from(line);
	const start = bytes.toString("utf8", 0, hit.start).length;
	const length = bytes.toString("utf8", hit.start, hit.end).length;
	if (start + length <= GREP_MAX_LINE_LENGTH) return truncateLine(line);
	const before = Math.max(0, Math.floor((GREP_MAX_LINE_LENGTH - length) / 2));
	const skip = Math.min(start - before, line.length - GREP_MAX_LINE_LENGTH);
	const window = sliceTail(line, line.length - skip);
	return { text: `... ${truncateLine(window).text}`, wasTruncated: true };
}

export interface GrepToolOptions {
	/** Custom operations for grep. Default: local filesystem plus ripgrep */
	operations?: GrepOperations;
	/** Maximum total search time in seconds, including all ripgrep passes. Default: 30. */
	timeoutSeconds?: number;
}

/** Count the complete grouped result, retaining only rows that fit and their flat codemode equivalents. */
class GrepOutput {
	private readonly grouped: string[] = [];
	private flat?: string[];
	private totalBytes = -1; // Count a separator with every row except the first.
	private totalLines = 0;
	private relativePath = "";
	private runLength = 0;
	lastFile?: string;
	linesTruncated = false;

	append(file: string, line: number, data: LinePreview, isMatch: boolean, isDirectory: boolean): void {
		if (file !== this.lastFile) {
			this.lastFile = file;
			this.relativePath = isDirectory ? relativeFilePath(file) : path.basename(file);
			this.runLength = 0;
		}
		const { text, wasTruncated } = previewLine(data);
		this.linesTruncated ||= wasTruncated;
		const separator = isMatch ? ":" : "-";
		const row = `${line}${separator} ${text}`;
		this.runLength++;
		this.totalBytes += Buffer.byteLength(row) + 2; // path delimiter or indent, plus newline
		this.totalLines++;
		if (this.runLength === 1) {
			this.totalBytes += Buffer.byteLength(this.relativePath);
			if (this.relativePath.includes("\n")) this.totalLines += this.relativePath.split("\n").length - 1;
		} else if (this.runLength === 2) {
			this.totalBytes += 2; // Promote the inline first row to a header, newline and indented row.
			this.totalLines++;
		}
		if (this.totalBytes > DEFAULT_MAX_BYTES) return;

		// Promote only if both rows fit. A cut between them leaves the first inline, never a bare header.
		if (this.runLength === 2) {
			this.flat ??= this.grouped.slice();
			const first = this.grouped.pop()!;
			this.grouped.push(`${this.relativePath}:`, ` ${first.slice(this.relativePath.length + 1)}`);
		}
		const inline = `${this.relativePath}${separator}${row}`;
		this.grouped.push(this.runLength === 1 ? inline : ` ${row}`);
		this.flat?.push(inline);
	}

	page(): TruncationResult {
		const page = truncateHead(this.grouped.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
		if (this.totalBytes > DEFAULT_MAX_BYTES) {
			page.truncated = true;
			page.truncatedBy = "bytes";
			page.totalLines = this.totalLines;
			page.totalBytes = this.totalBytes;
		}
		return page;
	}

	flatText(): string | undefined {
		return this.flat?.join("\n");
	}
}

export function createGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	const customOps = options?.operations;
	const timeoutSeconds = resolveSearchToolTimeout(options?.timeoutSeconds);
	return {
		name: "grep",
		label: "grep",
		description: `Search file contents for a pattern. Groups consecutive numbered lines by file; codemode returns flat path:line: text. Respects .gitignore. Returns up to ${DEFAULT_LIMIT} matches by default (override with limit), capped at ${DEFAULT_MAX_BYTES / 1024} KiB. Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
		promptSnippet: grepToolSystemPromptContribution.snippet,
		parameters: grepSchema,
		outputSchema: Type.String(),
		async execute(_toolCallId, params: GrepToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ExtensionContext) {
			const { pattern, path: searchDir, glob, context, limit } = params;
			if (pattern.includes("\n")) throw new Error(MULTILINE_HINT);
			if (signal?.aborted) throw new Error("Operation aborted");
			// A custom lookup can answer isDirectory directly. Locally, lstat finds the entry first.
			const lookup = await findExisting<boolean | "entry">(
				readCandidates(searchDir || ".", ctx?.cwd || cwd),
				customOps ? (candidate) => customOps.isDirectory(candidate) : localEntry,
				signal,
			);
			if (signal?.aborted) throw new Error("Operation aborted");
			const searchPath = lookup.candidate.absolutePath;
			const notFound = async () => {
				const message = `Path not found: ${searchPath}`;
				const base = customOps ? message : await withMissingPathHint(message, searchPath, localMissingPathLookup);
				return new Error(
					searchDir && /[*?[{]/.test(searchDir)
						? `${base}\nHint: path must be an existing file or directory; move wildcards to the glob parameter.`
						: base,
				);
			};
			if (lookup.kind === "missing") throw await notFound();
			if (lookup.kind === "failed") throw lookupFailure(lookup.candidate, lookup.error);
			let isDirectory: boolean;
			if (lookup.kind === "found" && lookup.answer !== "entry") {
				isDirectory = lookup.answer;
			} else {
				try {
					isDirectory = customOps
						? await customOps.isDirectory(searchPath)
						: (await fsStat(searchPath)).isDirectory();
				} catch (error) {
					throw isAbsence(error) ? await notFound() : lookupFailure(lookup.candidate, error);
				}
				if (signal?.aborted) throw new Error("Operation aborted");
			}

			// Clamp so String() never yields exponent notation, which rg rejects.
			const contextValue = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
			const effectiveLimit =
				limit !== undefined && Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : DEFAULT_LIMIT;
			const rows = new GrepOutput();
			let matchCount = 0;
			let matchLimitReached = false;
			let trailingContextEnd = 0;
			const visit: VisitLine = (file, number, data, isMatch) => {
				if (matchCount < effectiveLimit) {
					rows.append(file, number, data, isMatch, isDirectory);
					if (isMatch && ++matchCount === effectiveLimit) trailingContextEnd = number + contextValue;
					return true;
				}
				// Only another match proves truncation. Keep the last allowed match's trailing
				// context even if one of those lines is itself a match.
				const inWindow = file === rows.lastFile && number <= trailingContextEnd;
				if (inWindow) rows.append(file, number, data, false, isDirectory);
				if (isMatch) matchLimitReached = true;
				return !matchLimitReached || (inWindow && number < trailingContextEnd);
			};

			const execution = startSearchExecution(timeoutSeconds, signal);
			try {
				await searchRipgrep(searchPath, isDirectory, params, contextValue, visit, execution);
			} catch (error) {
				if (signal?.aborted) throw new Error("Operation aborted");
				if (!(error instanceof SearchTimeoutError)) throw error;
				throw new Error(
					formatSearchToolTimeoutMessage({
						tool: "grep",
						timeoutSeconds,
						displayPath: searchDir || ".",
						count: matchCount,
					}),
				);
			} finally {
				execution.close();
			}

			if (matchCount === 0) {
				const text =
					isDirectory && glob === "null"
						? 'No matches found\n\n[glob: "null" searched for the literal name "null"; omit glob to search all files.]'
						: "No matches found";
				return { content: [{ type: "text", text }], structuredContent: text, details: undefined };
			}
			const truncation = rows.page();
			const details: GrepToolDetails = {};
			// Build actionable notices for truncation and match limits.
			const notices: string[] = [];
			if (matchLimitReached) {
				notices.push(formatCountLimit("matches", effectiveLimit, truncation));
				details.matchLimitReached = effectiveLimit;
			}
			if (truncation.truncated) {
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
				details.truncation = truncation;
			}
			if (rows.linesTruncated) {
				notices.push(
					`Lines cut at ${GREP_MAX_LINE_LENGTH} chars. Use read up to ${DEFAULT_MAX_BYTES / 1024} KiB/line, bash for larger lines`,
				);
				details.linesTruncated = true;
			}
			const suffix = notices.length > 0 ? `\n\n[${notices.join(". ")}]` : "";
			const output = truncation.content + suffix;
			const flat = rows.flatText();
			return {
				content: [{ type: "text", text: output }],
				structuredContent: flat === undefined ? output : flat + suffix,
				details: Object.keys(details).length > 0 ? details : undefined,
			};
		},
		...grepRenderers,
	};
}

export function createGrepTool(cwd: string, options?: GrepToolOptions): TypeBoxAgentTool<typeof grepSchema> {
	return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
