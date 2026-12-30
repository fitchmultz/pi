import type { Dirent } from "node:fs";
import { readdir as fsReaddir, stat as fsStat } from "node:fs/promises";
import nodePath from "path";
import { type Static, Type } from "typebox";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import type { AgentToolResult, ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { withMissingPathHint } from "./missing-path.ts";
import { existing, findExisting, localEntry, lookupFailure, pathExists, readCandidates } from "./path-utils.ts";
import { lsRenderers } from "./renderers/ls.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, formatCountLimit, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";

const lsSchema = Type.Object({
	path: Type.Optional(Type.String({ description: "Directory to list (default: current directory)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of entries to return (default: 500)" })),
});

export const lsToolSystemPromptContribution = {
	snippet: "List directory contents",
	guidelines: [],
} as const;

export type LsToolInput = Static<typeof lsSchema>;

const DEFAULT_LIMIT = 500;

export interface LsToolDetails {
	truncation?: TruncationResult;
	entryLimitReached?: number;
}

type LsEntry = string | Pick<Dirent, "name" | "isDirectory" | "isSymbolicLink">;

/**
 * Pluggable operations for the ls tool.
 * Override these to delegate directory listing to remote systems (for example SSH).
 */
export interface LsOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Get file or directory stats. Throws if not found. */
	stat: (absolutePath: string) => Promise<{ isDirectory: () => boolean }> | { isDirectory: () => boolean };
	/** Read directory entries (names or Dirent-like objects) */
	readdir: (absolutePath: string) => Promise<LsEntry[]> | LsEntry[];
}

const defaultLsOperations: LsOperations = {
	exists: pathExists,
	stat: fsStat,
	readdir: (dirPath) => fsReaddir(dirPath, { withFileTypes: true }),
};

export interface LsToolOptions {
	/** Custom operations for directory listing. Default: local filesystem */
	operations?: LsOperations;
}

export function createLsToolDefinition(
	cwd: string,
	options?: LsToolOptions,
): ToolDefinition<typeof lsSchema, LsToolDetails | undefined> {
	const ops = options?.operations ?? defaultLsOperations;
	return {
		name: "ls",
		label: "ls",
		description: `List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${DEFAULT_LIMIT} entries or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
		promptSnippet: lsToolSystemPromptContribution.snippet,
		parameters: lsSchema,
		async execute(
			_toolCallId,
			{ path, limit }: { path?: string; limit?: number },
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			try {
				return await raceWithAbortSignal(
					listDirectory(ctx?.cwd || cwd, path || ".", limit ?? DEFAULT_LIMIT, ops, signal),
					signal,
				);
			} catch (error) {
				if (signal?.aborted) throw new Error("Operation aborted");
				throw error;
			}
		},
		...lsRenderers,
	};
}

// The race releases the caller even if a remote operation hangs. Stop the traversal itself between operations.
async function listDirectory(
	cwd: string,
	path: string,
	limit: number,
	ops: LsOperations,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<LsToolDetails | undefined>> {
	signal?.throwIfAborted();
	const lookup = await findExisting(
		readCandidates(path, cwd),
		ops === defaultLsOperations ? localEntry : existing((candidate) => ops.exists(candidate)),
		signal,
	);
	signal?.throwIfAborted();
	if (lookup.kind === "failed") throw lookupFailure(lookup.candidate, lookup.error);
	const dirPath = lookup.candidate.absolutePath;
	const checked = lookup.kind === "found" && lookup.answer === "exists";
	const missing = lookup.kind === "missing" || (!checked && !(await ops.exists(dirPath)));
	signal?.throwIfAborted();
	const nameOf = (entry: LsEntry) => (typeof entry === "string" ? entry : entry.name);
	if (missing) {
		const message = await withMissingPathHint(`Path not found: ${dirPath}`, dirPath, {
			exists(candidate) {
				signal?.throwIfAborted();
				return ops.exists(candidate);
			},
			async readdir(parent) {
				signal?.throwIfAborted();
				return (await ops.readdir(parent)).map(nameOf);
			},
		});
		throw new Error(message);
	}

	const stat = await ops.stat(dirPath);
	signal?.throwIfAborted();
	if (!stat.isDirectory()) throw new Error(`Not a directory: ${dirPath}`);

	let entries: LsEntry[];
	try {
		entries = await ops.readdir(dirPath);
	} catch (error) {
		throw new Error(`Cannot read directory: ${error instanceof Error ? error.message : String(error)}`, {
			cause: error,
		});
	}
	signal?.throwIfAborted();
	const sorted = entries.map((entry) => {
		const name = nameOf(entry);
		return { entry, name, key: name.toLowerCase() };
	});
	sorted.sort((a, b) => a.key.localeCompare(b.key) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	entries = sorted.map((item) => item.entry);

	// A limit of 0 would report "(empty directory)" for a nonempty directory.
	const effectiveLimit = Math.max(1, Math.floor(limit));
	const results: string[] = [];
	let entryLimitReached = false;
	for (const entry of entries) {
		signal?.throwIfAborted();
		const name = nameOf(entry);
		// Node resolves unknown directory entry types. Follow symlinks as before, skipping broken links.
		let entryStat: typeof stat;
		if (typeof entry === "string" || entry.isSymbolicLink()) {
			try {
				entryStat = await ops.stat(nodePath.join(dirPath, name));
			} catch {
				continue;
			}
			signal?.throwIfAborted();
		} else {
			entryStat = entry;
		}
		if (results.length >= effectiveLimit) {
			entryLimitReached = true;
			break;
		}
		results.push(entryStat.isDirectory() ? `${name}/` : name);
	}

	if (results.length === 0) {
		return { content: [{ type: "text", text: "(empty directory)" }], details: undefined };
	}
	const rawOutput = results.join("\n");
	// Apply byte truncation. There is no separate line limit because entry count is already capped.
	const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
	let output = truncation.content;
	const details: LsToolDetails = {};
	// Build actionable notices for truncation and entry limits.
	const notices: string[] = [];
	if (entryLimitReached) {
		notices.push(formatCountLimit("entries", effectiveLimit, truncation));
		details.entryLimitReached = effectiveLimit;
	}
	if (truncation.truncated) {
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
		details.truncation = truncation;
	}
	if (notices.length > 0) {
		output += `\n\n[${notices.join(". ")}]`;
	}

	return {
		content: [{ type: "text", text: output }],
		details: Object.keys(details).length > 0 ? details : undefined,
	};
}

export function createLsTool(cwd: string, options?: LsToolOptions): TypeBoxAgentTool<typeof lsSchema> {
	return wrapToolDefinition(createLsToolDefinition(cwd, options));
}
