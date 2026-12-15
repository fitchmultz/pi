import { stat as fsStat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Minimatch } from "minimatch";
import path from "path";
import { type Static, Type } from "typebox";
import { spawnSearchTool } from "../../utils/tools-manager.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { localMissingPathLookup, withMissingPathHint } from "./missing-path.ts";
import { findExisting, isAbsence, localEntry, lookupFailure, readCandidates, targetsGitPath } from "./path-utils.ts";
import { grepRenderers } from "./renderers/grep.ts";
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
				"Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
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
 * The search itself always runs the local ripgrep; to search a remote system, override the tool's execute().
 */
export interface GrepOperations {
	/**
	 * Check if path is a directory. Throws if path does not exist, with an error whose `code` is `ENOENT`: only then
	 * does the tool try the path's other spellings (Unicode spaces, macOS screenshot names).
	 */
	isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
	/**
	 * @deprecated Ignored. Context lines come directly from ripgrep. Override the tool's execute() for remote search.
	 */
	readFile?: (absolutePath: string) => Promise<string> | string;
}

const defaultGrepOperations: GrepOperations = {
	isDirectory: async (p) => (await fsStat(p)).isDirectory(),
};

/** Narrow the search without overriding ignore files. Return any path filter rg cannot apply by file type. */
function addGlobFilter(args: string[], glob: string | undefined): Minimatch | undefined {
	const pattern = glob?.replace(/^(!?)(?:\.\/)+/, "$1");
	if (!pattern || !targetsGitPath(pattern)) args.push("--glob", "!.git");
	if (!pattern || /^(?:\*\*\/)*\*{1,2}$/.test(pattern)) return undefined;
	if (pattern.startsWith("!")) {
		args.push("--glob", pattern);
		return undefined;
	}

	// Positive --glob and --iglob override .gitignore. A type filter runs after ignore rules and
	// checks basenames before opening files. Colons delimit type specs; brace alternatives can span paths.
	const slash = pattern.lastIndexOf("/");
	const basename = pattern.slice(slash + 1);
	if (
		basename &&
		basename !== "*" &&
		basename !== "**" &&
		!basename.startsWith("!") &&
		!basename.includes(":") &&
		!pattern.slice(0, slash + 1).includes("{")
	) {
		args.push("--type-add", `pifilter:${basename}`, "--type", "pifilter");
		if (slash < 0 || pattern === `**/${basename}`) return undefined;
	}
	return new Minimatch(pattern.replace(/^\//, ""), {
		dot: true,
		noext: true,
		nocomment: true,
		nonegate: true,
		matchBase: slash < 0,
	});
}

/** Decode a ripgrep JSON text field (path or line). Non-UTF-8 data arrives base64-encoded in `bytes`. */
function decodeRgText(data: { text?: string; bytes?: string } | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

interface RgLine {
	lines: { text?: string; bytes?: string };
	submatches?: { start: number; end: number }[];
}

/** Keep the first hit visible even on a minified line. Context lines retain their prefix. */
function previewLine(data: RgLine): { text: string; wasTruncated: boolean } {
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
}

export function createGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	const customOps = options?.operations;
	return {
		name: "grep",
		label: "grep",
		description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
		promptSnippet: grepToolSystemPromptContribution.snippet,
		parameters: grepSchema,
		async execute(
			_toolCallId,
			{
				pattern,
				path: searchDir,
				glob,
				ignoreCase,
				literal,
				context,
				limit,
			}: {
				pattern: string;
				path?: string;
				glob?: string;
				ignoreCase?: boolean;
				literal?: boolean;
				context?: number;
				limit?: number;
			},
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			if (pattern.includes("\n")) throw new Error(MULTILINE_HINT);
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				let settled = false;
				const settle = (fn: () => void) => {
					if (!settled) {
						settled = true;
						fn();
					}
				};
				// Before each step that asks the file system: an abort since the last one rejects and ends the search.
				const stoppedByAbort = (): boolean => {
					if (!signal?.aborted) return false;
					settle(() => reject(new Error("Operation aborted")));
					return true;
				};

				(async () => {
					try {
						const ops = customOps ?? defaultGrepOperations;
						// Custom `isDirectory` rejects with ENOENT for a path that names nothing; the lookup keeps its
						// answer. Locally the entry is found by lstat and then asked.
						const lookup = await findExisting<boolean | "entry">(
							readCandidates(searchDir || ".", ctx?.cwd || cwd),
							customOps ? (candidate) => ops.isDirectory(candidate) : localEntry,
							signal,
						);
						if (stoppedByAbort()) return;
						const searchPath = lookup.candidate.absolutePath;
						const notFound = async () => {
							const message = `Path not found: ${searchPath}`;
							return new Error(
								customOps ? message : await withMissingPathHint(message, searchPath, localMissingPathLookup),
							);
						};
						if (lookup.kind === "missing") {
							const error = await notFound();
							settle(() => reject(error));
							return;
						}
						if (lookup.kind === "failed") {
							settle(() => reject(lookupFailure(lookup.candidate, lookup.error)));
							return;
						}
						let isDirectory: boolean;
						if (lookup.kind === "found" && lookup.answer !== "entry") {
							isDirectory = lookup.answer;
						} else {
							try {
								isDirectory = await ops.isDirectory(searchPath);
							} catch (error) {
								const failure = isAbsence(error) ? await notFound() : lookupFailure(lookup.candidate, error);
								settle(() => reject(failure));
								return;
							}
							if (stoppedByAbort()) return;
						}

						// Clamp so String() never yields exponent notation, which rg rejects.
						const contextValue =
							context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
						const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
						const formatPath = (filePath: string): string => {
							if (isDirectory) {
								const relative = path.relative(searchPath, path.resolve(searchPath, filePath));
								if (relative && !relative.startsWith("..")) {
									return relative.replace(/\\/g, "/");
								}
							}
							return path.basename(filePath);
						};

						// --no-config: the tool contract (literal, glob, limit, ...) must not depend on
						// ambient user config like RIPGREP_CONFIG_PATH. Users can customize via bash or extensions.
						const args: string[] = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
						if (ignoreCase) args.push("--ignore-case");
						if (literal) args.push("--fixed-strings");
						// Like rg itself, always search an explicitly named file.
						const pathFilter = isDirectory ? addGlobFilter(args, glob) : undefined;
						// rg emits the surrounding lines as `context` events, so no matched file is ever read here (#9276).
						if (contextValue > 0) args.push("--context", String(contextValue));
						// Anchor globs at the search path (#11807).
						// It searches "." because rg canonicalizes its cwd: with an absolute path, a symlinked
						// searchPath (macOS /tmp) would no longer lie under the glob root.
						args.push("--", pattern, isDirectory ? "." : searchPath);

						const child = await spawnSearchTool("rg", args, signal, isDirectory ? searchPath : undefined);
						if (!child) {
							settle(() => reject(new Error("ripgrep (rg) is not available and could not be downloaded")));
							return;
						}
						const rl = createInterface({ input: child.stdout });
						let stderr = "";
						let matchCount = 0;
						let matchLimitReached = false;
						let linesTruncated = false;
						let aborted = false;
						let killedDueToLimit = false;
						const outputLines: string[] = [];

						const cleanup = () => {
							rl.close();
							signal?.removeEventListener("abort", onAbort);
						};
						const stopChild = (dueToLimit = false) => {
							if (!child.killed) {
								killedDueToLimit = dueToLimit;
								child.kill();
							}
						};
						const onAbort = () => {
							aborted = true;
							stopChild();
						};
						if (signal?.aborted) onAbort();
						else signal?.addEventListener("abort", onAbort, { once: true });
						child.stderr?.on("data", (chunk) => {
							stderr += chunk.toString();
						});

						// Size of the full output, including lines past the byte cap that are counted but not stored.
						let outputBytes = 0;
						let outputLineCount = 0;
						let lastFile: string | undefined;
						// Set at the last allowed match. rg still sends that match's trailing context, kept up to
						// trailingContextEnd, and the limit notice waits for proof of one more match.
						let limitHit = false;
						let trailingContextEnd = 0;
						let done = false;
						const finish = () => {
							done = true;
							stopChild(true);
						};
						const pushLine = (filePath: string, lineNumber: number, data: RgLine, isMatch: boolean) => {
							lastFile = filePath;
							const relativePath = formatPath(filePath);
							const { text: truncatedText, wasTruncated } = previewLine(data);
							if (wasTruncated) linesTruncated = true;
							const line = isMatch
								? `${relativePath}:${lineNumber}: ${truncatedText}`
								: `${relativePath}-${lineNumber}- ${truncatedText}`;
							// Byte truncation below drops everything past the cap, so keep counting but stop storing (#9276).
							// outputBytes counts a newline after every line; the joined output has one fewer.
							if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(line);
							outputBytes += Buffer.byteLength(line, "utf-8") + 1;
							outputLineCount++;
						};

						let skipFile = false;
						rl.on("line", (line) => {
							if (done || !line.trim()) return;
							let event: any;
							try {
								event = JSON.parse(line);
							} catch {
								return;
							}
							// rg groups each file's matches and context between begin/end events. Filter once
							// per file, before any of its rows can count toward the output or match limit.
							if (pathFilter && event.type === "begin") {
								skipFile = !pathFilter.match(formatPath(decodeRgText(event.data.path)));
							}
							if (skipFile) return;
							const isMatch = event.type === "match";
							if (!isMatch && event.type !== "context") return;
							const filePath = decodeRgText(event.data?.path);
							const lineNumber = event.data?.line_number;
							if (!filePath || typeof lineNumber !== "number") return;
							if (!limitHit) {
								pushLine(filePath, lineNumber, event.data, isMatch);
								if (!isMatch) return;
								matchCount++;
								if (matchCount >= effectiveLimit) {
									limitHit = true;
									trailingContextEnd = lineNumber + contextValue;
								}
								return;
							}
							const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
							// A match inside the last match's trailing context is shown as context.
							if (inWindow) pushLine(filePath, lineNumber, event.data, false);
							// Only another match proves that the limit cut results off.
							if (isMatch) matchLimitReached = true;
							if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) finish();
						});

						child.on("error", (error) => {
							cleanup();
							settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
						});
						child.on("close", (code) => {
							cleanup();
							if (aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							if (!killedDueToLimit && code !== 0 && code !== 1) {
								let errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
								if (errorMsg.startsWith(String.raw`rg: the literal "\n" is not allowed in a regex`)) {
									errorMsg += `\n\n${MULTILINE_HINT}`;
								} else if (!literal && errorMsg.startsWith("rg: regex parse error:")) {
									errorMsg +=
										"\n\ngrep uses ripgrep's default regex engine (no --pcre2 or --multiline). Use literal: true for exact text, or use regex syntax supported by the default engine.";
								}
								settle(() => reject(new Error(errorMsg)));
								return;
							}
							if (matchCount === 0) {
								const text =
									isDirectory && glob === "null"
										? 'No matches found\n\n[glob: "null" searched for the literal name "null"; omit glob to search all files.]'
										: "No matches found";
								settle(() => resolve({ content: [{ type: "text", text }], details: undefined }));
								return;
							}

							const rawOutput = outputLines.join("\n");
							// Apply byte truncation. There is no line limit here because the match limit already capped rows.
							const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
							truncation.totalLines = outputLineCount;
							truncation.totalBytes = outputBytes - 1;
							let output = truncation.content;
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
							if (linesTruncated) {
								notices.push(
									`Lines cut at ${GREP_MAX_LINE_LENGTH} chars. Use read up to ${DEFAULT_MAX_BYTES / 1024} KiB/line, bash for larger lines`,
								);
								details.linesTruncated = true;
							}
							if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
							settle(() =>
								resolve({
									content: [{ type: "text", text: output }],
									details: Object.keys(details).length > 0 ? details : undefined,
								}),
							);
						});
					} catch (err) {
						settle(() => reject(err as Error));
					}
				})();
			});
		},
		...grepRenderers,
	};
}

export function createGrepTool(cwd: string, options?: GrepToolOptions): TypeBoxAgentTool<typeof grepSchema> {
	return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
