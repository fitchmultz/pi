import { isUtf8 } from "node:buffer";
import { realpath, stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import { formatSearchToolTimeoutMessage } from "@earendil-works/pi-durable/tools/search-bounds";
import { Minimatch } from "minimatch";
import path from "path";
import { type Static, Type } from "typebox";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { buildPrefixExclusions } from "./glob-prune.ts";
import { localMissingPathLookup, withMissingPathHint } from "./missing-path.ts";
import {
	existing,
	findExisting,
	hasGitPathSegment,
	isAbsence,
	isInsideGitRepoSync,
	localEntry,
	lookupFailure,
	pathExists,
	readCandidates,
	targetsGitPath,
} from "./path-utils.ts";
import { findRenderers } from "./renderers/find.ts";
import {
	launchSearchProcess,
	resolveSearchToolTimeout,
	type SearchExecution,
	SearchTimeoutError,
	startSearchExecution,
} from "./search-process.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, formatCountLimit, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";

/** Relativize a find result against the search root and normalize it to posix separators. */
export function relativizeFindResultPath(
	resultPath: string,
	searchPath: string,
	pathModule: path.PlatformPath = path,
): string {
	const hadTrailingSeparator =
		resultPath.endsWith(pathModule.sep) || (pathModule.sep === "\\" && resultPath.endsWith("/"));
	const relativePath = pathModule.isAbsolute(resultPath) ? pathModule.relative(searchPath, resultPath) : resultPath;
	const posixPath = relativePath.split(pathModule.sep).join("/");
	return hadTrailingSeparator && !posixPath.endsWith("/") ? `${posixPath}/` : posixPath;
}

const findSchema = Type.Object({
	pattern: Type.String({
		description:
			"Glob relative to path, e.g. 'src/**/*.ts'. Without '/', '*.ts' matches at any depth. End with '/' for directories only.",
	}),
	path: Type.Optional(Type.String({ description: "Directory to search in (default: current directory)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results (default: 1000)" })),
});

export const findToolSystemPromptContribution = {
	snippet: "Find files by glob pattern (respects .gitignore)",
	guidelines: [],
} as const;

export type FindToolInput = Static<typeof findSchema>;

const DEFAULT_LIMIT = 1000;

export interface FindToolDetails {
	truncation?: TruncationResult;
	resultLimitReached?: number;
}

/**
 * Pluggable operations for the find tool.
 * Override these to delegate file search to remote systems (for example SSH).
 */
export interface FindOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Find files matching glob pattern. Returns relative or absolute paths. */
	glob: (pattern: string, cwd: string, options: { ignore: string[]; limit: number }) => Promise<string[]> | string[];
}

const defaultFindOperations: FindOperations = {
	exists: pathExists,
	// This is a placeholder. Actual fd execution happens in execute() when no custom glob is provided.
	glob: () => [],
};

export interface FindToolOptions {
	/** Custom operations for find. Default: local filesystem plus fd */
	operations?: FindOperations;
	/** Maximum local search time in seconds. Default: 30. */
	timeoutSeconds?: number;
}

/** A bad search root can fail at realpath, at chdir before fd starts, or in fd itself. */
async function searchError(searchPath: string, fallback: string, stderr = ""): Promise<Error> {
	let message = stderr || fallback;
	let notDirectory = false;
	try {
		notDirectory = !(await stat(searchPath)).isDirectory();
	} catch (error) {
		if (isAbsence(error)) message = `Path not found: ${searchPath}`;
		else if (error instanceof Error && "code" in error && error.code === "ENOTDIR") notDirectory = true;
	}
	if (notDirectory && !stderr) {
		message = `[fd error]: Search path "${searchPath}" is not a directory.\n[fd error]: No valid search paths given.`;
	}
	return new Error(await withMissingPathHint(message, searchPath, localMissingPathLookup));
}

/** Split fd -0 output on NUL before decoding, joining only entries that cross a chunk boundary. */
function scanFindEntries(
	stdout: Readable,
	onEntry: (buffer: Buffer, start: number, end: number, validUtf8: boolean) => void,
): void {
	const fragments: Buffer[] = [];
	const scan = (buffer: Buffer) => {
		const validUtf8 = isUtf8(buffer);
		let start = 0;
		for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0, start)) {
			if (end > start) onEntry(buffer, start, end, validUtf8);
			start = end + 1;
		}
		if (start < buffer.length) onEntry(buffer, start, buffer.length, validUtf8);
	};
	stdout.on("data", (chunk: Buffer) => {
		if (fragments.length > 0) {
			const end = chunk.indexOf(0);
			if (end === -1) {
				fragments.push(chunk);
				return;
			}
			fragments.push(chunk.subarray(0, end));
			scan(Buffer.concat(fragments));
			fragments.length = 0;
			chunk = chunk.subarray(end + 1);
		}
		const tail = chunk.lastIndexOf(0) + 1;
		if (tail > 0) scan(chunk.subarray(0, tail));
		if (tail < chunk.length) fragments.push(chunk.subarray(tail));
	});
	stdout.on("end", () => {
		if (fragments.length > 0) scan(Buffer.concat(fragments));
	});
}

export function createFindToolDefinition(
	cwd: string,
	options?: FindToolOptions,
): ToolDefinition<typeof findSchema, FindToolDetails | undefined> {
	const customOps = options?.operations;
	const timeoutSeconds = resolveSearchToolTimeout(options?.timeoutSeconds);
	return {
		name: "find",
		label: "find",
		description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
		promptSnippet: findToolSystemPromptContribution.snippet,
		parameters: findSchema,
		async execute(
			_toolCallId,
			{ pattern, path: searchDir, limit }: { pattern: string; path?: string; limit?: number },
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}

				let settled = false;
				let execution: SearchExecution | undefined;
				let resultCount = 0;
				const settle = (fn: () => void) => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", onAbort);
					fn();
				};
				const onAbort = () => {
					// Once fd starts, wait for its bounded process-group teardown before settling.
					if (execution === undefined) settle(() => reject(new Error("Operation aborted")));
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				(async () => {
					try {
						const ops = customOps ?? defaultFindOperations;
						const lookup = await findExisting(
							readCandidates(searchDir || ".", ctx?.cwd || cwd),
							customOps ? existing((candidate) => ops.exists(candidate)) : localEntry,
							signal,
						);
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						if (lookup.kind === "failed") {
							settle(() => reject(lookupFailure(lookup.candidate, lookup.error)));
							return;
						}
						const searchPath = lookup.candidate.absolutePath;
						// fd treats --max-results 0 as unlimited, so a limit below 1 means 1.
						const effectiveLimit =
							limit !== undefined && Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : DEFAULT_LIMIT;
						// On Windows `\` is a path separator, so native patterns like 'src\**\*.ts' are
						// normalized to '/' (#9262). On POSIX `\` stays a glob escape character.
						// fd's full paths never contain "/./", so "./src/*.ts" would find nothing; drop the "./".
						let effectivePattern = (
							process.platform === "win32" ? pattern.replaceAll("\\", "/") : pattern
						).replace(/^(?:\.\/)+/, "");
						const excludeGit = !targetsGitPath(effectivePattern) && !hasGitPathSegment(searchPath);

						// If custom operations provide glob(), use that instead of fd.
						if (customOps?.glob) {
							const checked = lookup.kind === "found" && lookup.answer === "exists";
							if (lookup.kind === "missing" || (!checked && !(await ops.exists(searchPath)))) {
								// FindOperations cannot list a directory, so the hint names the parent alone.
								const message = await withMissingPathHint(`Path not found: ${searchPath}`, searchPath, {
									exists: (absolutePath) => ops.exists(absolutePath),
								});
								settle(() => reject(new Error(message)));
								return;
							}
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							// One result past the limit tells "exactly N matches" apart from "more than N".
							const results = await ops.glob(pattern, searchPath, {
								ignore: excludeGit ? ["**/node_modules/**", "**/.git", "**/.git/**"] : ["**/node_modules/**"],
								limit: effectiveLimit + 1,
							});
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							if (results.length === 0) {
								settle(() =>
									resolve({
										content: [{ type: "text", text: "No files found matching pattern" }],
										details: undefined,
									}),
								);
								return;
							}

							const resultLimitReached = results.length > effectiveLimit;
							// Relativize paths against the search root for stable output.
							const relativized = results
								.slice(0, effectiveLimit)
								.map((p) => relativizeFindResultPath(p, searchPath));
							const rawOutput = relativized.join("\n");
							const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
							let resultOutput = truncation.content;
							const details: FindToolDetails = {};
							const notices: string[] = [];
							if (resultLimitReached) {
								notices.push(`${effectiveLimit} results limit reached`);
								details.resultLimitReached = effectiveLimit;
							}
							if (truncation.truncated) {
								notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
								details.truncation = truncation;
							}
							if (notices.length > 0) {
								resultOutput += `\n\n[${notices.join(". ")}]`;
							}
							settle(() =>
								resolve({
									content: [{ type: "text", text: resultOutput }],
									details: Object.keys(details).length > 0 ? details : undefined,
								}),
							);
							return;
						}

						// Default implementation uses fd.
						const search = startSearchExecution(timeoutSeconds, signal);
						execution = search;
						const args: string[] = ["--color=never", "--hidden", "-0"];
						if (excludeGit) args.push("--exclude", ".git");

						// Use fd's physical cwd for ignore rules and relative globs. Absolute globs
						// still match against the search path operand as written.
						const realSearchPath = await realpath(searchPath).catch(async (error: Error) => {
							throw await searchError(searchPath, error.message);
						});
						search.check();
						if (!isInsideGitRepoSync(realSearchPath)) args.push("--no-require-git");

						// fd --glob matches against the basename unless --full-path is set; in --full-path
						// mode it matches against the absolute candidate path.
						const isPathPattern = effectivePattern.includes("/");
						// fd prints directories with a slash but matches paths without it. Keep the
						// slash's anchoring effect and filter by type before fd counts results.
						if (effectivePattern.endsWith("/") && effectivePattern !== path.parse(effectivePattern).root) {
							args.push("--type", "directory");
							effectivePattern = effectivePattern.replace(/\/+$/, "");
							// In a POSIX glob an odd final backslash escaped the slash; pairs are literal.
							if (/(?:^|[^\\])(?:\\\\)*\\$/.test(effectivePattern)) {
								effectivePattern = effectivePattern.slice(0, -1);
							}
						}
						// fd's smart case: an all-lowercase pattern matches case-insensitively.
						const ignoreCase = effectivePattern === effectivePattern.toLowerCase();
						// A relative path pattern is anchored at the search path, like grep's glob (#12066):
						// 'src/*.ts' finds 'src/a.ts' but not 'pkg/src/b.ts'; '**/src/*.ts' finds both.
						// Absolute patterns are matched as given.
						const isRelativePathPattern = isPathPattern && !path.isAbsolute(effectivePattern);
						// fd before 10.5.1 never matches --full-path globs on Windows, and workarounds for that
						// break on fd 10.5.1 (sharkdp/fd#2067). Also, fd's globset treats `?` as one byte rather
						// than one UTF-8 character, dropping multibyte filenames like `é.ts`. In both cases fd
						// lists entries and minimatch applies the glob against the path relative to the search
						// path, or the absolute path for absolute patterns. The options keep fd's glob behavior:
						// `*` matches dotfiles, `+(a|b)` is literal, `#`/`!` are literal, and smart case.
						// A trailing '/**' becomes '/**/*' because minimatch's 'src/**' also matches 'src'
						// itself and fd's does not.
						const minimatchMatcher =
							(process.platform === "win32" && isPathPattern) || effectivePattern.includes("?")
								? new Minimatch(effectivePattern.replace(/\/\*\*$/, "/**/*"), {
										dot: true,
										noext: true,
										nocomment: true,
										nonegate: true,
										nocase: ignoreCase,
										matchBase: !isPathPattern,
									})
								: undefined;
						const relativeOutput = process.platform !== "win32" && (!isPathPattern || isRelativePathPattern);
						if (minimatchMatcher) {
							if (relativeOutput && isRelativePathPattern) {
								const prune = buildPrefixExclusions(effectivePattern, { ignoreCase });
								if (prune) {
									for (const exclusion of prune.exclusions) args.push("--exclude", exclusion);
								}
							}
							args.push("--", "");
							if (!relativeOutput) args.push(searchPath);
						} else {
							// One result past the limit tells "exactly N matches" apart from "more than N" (#7121).
							args.push("--glob", "--max-results", String(effectiveLimit + 1));
							if (isPathPattern) args.push("--full-path");
							if (isRelativePathPattern) {
								const prune = buildPrefixExclusions(effectivePattern, { ignoreCase });
								if (prune) {
									for (const exclusion of prune.exclusions) args.push("--exclude", exclusion);
								}
								const escapedRoot = realSearchPath.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&");
								effectivePattern = `${escapedRoot}/${effectivePattern}`;
								// Smart case depends only on the user's pattern, not the search root's letters.
								if (ignoreCase) args.push("--ignore-case");
							}
							args.push("--", effectivePattern);
							if (!relativeOutput) args.push(searchPath);
						}

						const fdCwd = relativeOutput ? searchPath : undefined;
						const child = await launchSearchProcess("fd", args, fdCwd, search).catch(async (error: Error) => {
							if (!relativeOutput || signal?.aborted || error instanceof SearchTimeoutError) throw error;
							throw await searchError(searchPath, error.message);
						});
						if (!child) {
							search.check();
							settle(() => reject(new Error("fd is not available and could not be downloaded")));
							return;
						}
						// Results within the limit, stored only up to the first one past the byte cap:
						// truncateHead drops the rest anyway, so they are counted but not kept.
						const storedResults: string[] = [];
						// Byte size of all results within the limit, each counted with a trailing newline.
						let outputBytes = 0;
						let resultLimitReached = false;

						const rootPrefix = searchPath.endsWith("/") ? searchPath : `${searchPath}/`;
						scanFindEntries(child.stdout, (buffer, start, end, validUtf8) => {
							if (resultLimitReached) return;
							const store = outputBytes - 1 <= DEFAULT_MAX_BYTES;
							let result: string | undefined;
							let bytes: number;
							if (relativeOutput) {
								if (end - start >= 2 && buffer[start] === 46 && buffer[start + 1] === 47) start += 2;
								if (end <= start) return;
								if (store || !validUtf8 || minimatchMatcher) result = buffer.toString("utf8", start, end);
								if (minimatchMatcher && !minimatchMatcher.match(result!)) return;
								bytes = validUtf8 ? end - start : Buffer.byteLength(result!);
							} else {
								const raw = buffer.toString("utf8", start, end);
								if (!raw) return;
								result =
									process.platform !== "win32" && raw.startsWith(rootPrefix)
										? raw.slice(rootPrefix.length)
										: relativizeFindResultPath(raw, searchPath);
								if (minimatchMatcher && !minimatchMatcher.match(isRelativePathPattern ? result : raw)) return;
								bytes = Buffer.byteLength(result);
							}
							if (resultCount === effectiveLimit) {
								resultLimitReached = true;
								search.stopEarly();
								child.terminate();
								return;
							}
							resultCount++;
							if (store && result !== undefined) storedResults.push(result);
							outputBytes += bytes + 1;
						});

						const { code, stderr, error: failure } = await child.settled;
						search.check();
						if (failure) throw new Error(`Failed to run fd: ${failure.message}`, { cause: failure });
						if (code !== 0 && resultCount === 0) {
							const error = await searchError(searchPath, `fd exited with code ${code}`, stderr.trim());
							settle(() => reject(error));
							return;
						}
						if (resultCount === 0) {
							settle(() =>
								resolve({
									content: [{ type: "text", text: "No files found matching pattern" }],
									details: undefined,
								}),
							);
							return;
						}

						// Stored results extend past the byte cap when more exist, so truncateHead decides
						// truncation as for the full output; only the totals need the unstored rest.
						const truncation = {
							...truncateHead(storedResults.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER }),
							totalLines: resultCount,
							totalBytes: outputBytes - 1,
						};
						let resultOutput = truncation.content;
						const details: FindToolDetails = {};
						const notices: string[] = [];
						if (resultLimitReached) {
							notices.push(formatCountLimit("results", effectiveLimit, truncation));
							details.resultLimitReached = effectiveLimit;
						}
						if (truncation.truncated) {
							notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
							details.truncation = truncation;
						}
						if (notices.length > 0) {
							resultOutput += `\n\n[${notices.join(". ")}]`;
						}
						settle(() =>
							resolve({
								content: [{ type: "text", text: resultOutput }],
								details: Object.keys(details).length > 0 ? details : undefined,
							}),
						);
					} catch (e) {
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						const error =
							e instanceof SearchTimeoutError
								? new Error(
										formatSearchToolTimeoutMessage({
											tool: "find",
											timeoutSeconds,
											displayPath: searchDir || ".",
											count: resultCount,
										}),
									)
								: e instanceof Error
									? e
									: new Error(String(e));
						settle(() => reject(error));
					} finally {
						execution?.close();
					}
				})();
			});
		},
		...findRenderers,
	};
}

export function createFindTool(cwd: string, options?: FindToolOptions): TypeBoxAgentTool<typeof findSchema> {
	return wrapToolDefinition(createFindToolDefinition(cwd, options));
}
