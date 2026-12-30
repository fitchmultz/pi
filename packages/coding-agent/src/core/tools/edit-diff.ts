/**
 * Filesystem previews for the edit tool. Matching and diff policy live in Durable.
 */

import {
	applyEditsToNormalizedContent,
	type Edit,
	generateEditDiff,
	normalizeToLF,
} from "@earendil-works/pi-durable/tools/edit-diff";
import { constants } from "fs";
import { access, readFile } from "fs/promises";
import { decodeUtf8, splitBom } from "../../utils/text.ts";
import { findFile, readCandidates } from "./path-utils.ts";

export {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	type Edit,
	generateDiffString,
	generateEditDiff,
	generateUnifiedPatch,
	normalizeToLF,
	type TextReplacement,
} from "@earendil-works/pi-durable/tools/edit-diff";

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
}

export interface EditDiffError {
	error: string;
}

/** An access failure as `edit` and its preview report it: its code when it has one. */
export function accessErrorText(error: unknown): string {
	return error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
}

/**
 * Compute the diff for one or more edit operations without applying them.
 * Used for preview rendering in the TUI before the tool executes.
 */
export async function computeEditsDiff(
	path: string,
	edits: Edit[],
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	try {
		// Find the file as the edit tool does, and check it exists and is readable and writable
		const lookup = await findFile(
			readCandidates(path, cwd),
			(candidate) => access(candidate, constants.R_OK | constants.W_OK),
			"local",
		);
		const { spelling: shown, absolutePath } = lookup.candidate;
		if (lookup.kind === "failed")
			return { error: `Could not edit file: ${shown}. ${accessErrorText(lookup.error)}.` };

		// Read the file
		const rawContent = decodeUtf8(await readFile(absolutePath));

		// Strip BOM before matching (LLM won't include invisible BOM in oldText)
		const { text: content } = splitBom(rawContent);
		const normalizedContent = normalizeToLF(content);
		const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(normalizedContent, edits, shown);

		// Generate the diff
		const { diff, firstChangedLine } = generateEditDiff(shown, baseContent, newContent, replacements);
		return { diff, firstChangedLine };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * Compute the diff for a single edit operation without applying it.
 * Kept as a convenience wrapper for single-edit callers.
 */
export async function computeEditDiff(
	path: string,
	oldText: string,
	newText: string,
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	return computeEditsDiff(path, [{ oldText, newText }], cwd);
}
