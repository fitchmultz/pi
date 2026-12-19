/**
 * Shared diff computation utilities for the edit and similar tools.
 */

import * as Diff from "diff";

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Apply replacements matched in `normalizeToLF(originalContent)` to `originalContent` itself.
 * Text outside the replaced ranges keeps its bytes, including its line endings. Line breaks in
 * the new text get the line ending of the line where the replaced range starts. The result,
 * normalized to LF, equals the replacements applied to the normalized content.
 */
export function applyReplacementsToOriginal(originalContent: string, replacements: TextReplacement[]): string {
	// Only CRLF changes length when normalizing: the LF of the n-th CRLF (at original offset p) is at
	// p - n in the normalized text. Adding the number of CRLFs before a normalized offset gives the
	// original offset, and a range that covers that LF covers the whole CRLF.
	let crlfBefore = 0;
	let nextCrlf = originalContent.indexOf("\r\n");
	const toOriginal = (offset: number): number => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};

	const parts: string[] = [];
	let endsWithCr = false;
	const push = (part: string): void => {
		if (part.length === 0) return;
		// A CR before a seam and an LF after it would merge into one CRLF line break, for example a kept
		// lone CR followed by inserted text that starts with LF, or both sides of a deleted range. Adding
		// an LF turns the CR into a CRLF of its own, so the written file has the line breaks the diff shows.
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};
	let position = 0;
	for (const replacement of replacements) {
		const start = toOriginal(replacement.matchIndex);
		push(originalContent.slice(position, start));
		const ending = getLineEndingAt(originalContent, start);
		push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
		position = toOriginal(replacement.matchIndex + replacement.matchLength);
	}
	push(originalContent.slice(position));
	return parts.join("");
}

/**
 * Line ending of the line containing `offset`: its own LF or CRLF, or that of the line before
 * for an unterminated last line. A lone CR only counts in files without any LF (classic Mac
 * line endings); elsewhere it is more likely a control character inside a line.
 */
function getLineEndingAt(content: string, offset: number): "\r\n" | "\n" | "\r" {
	let lineFeed = content.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
	if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
	return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

/**
 * Normalize text for fuzzy matching. Applies progressive transformations:
 * - Strip trailing whitespace from each line
 * - Normalize smart quotes to ASCII equivalents
 * - Normalize Unicode dashes/hyphens to ASCII hyphen
 * - Normalize special Unicode spaces to regular space
 */
export function normalizeForFuzzyMatch(text: string): string {
	// Skip clean ASCII spans. Batch nearby changes, but only cut at LF: a combining character can
	// compose with its ASCII predecessor, never across a newline.
	const change = /[^\x00-\x7f]|[ \t\v\f](?=\n|$)/g;
	const parts: string[] = [];
	let from = 0;
	for (let match = change.exec(text); match; match = change.exec(text)) {
		const start = lineStartBefore(text, match.index);
		const newline = text.indexOf("\n", match.index + 64 * 1024);
		const end = newline === -1 ? text.length : newline;
		const block = text.slice(start, end);
		const normalized = /[^\x00-\x7f]/.test(block) ? normalizeUnicode(block) : block;
		// Only try each run once, even for long runs of indentation.
		const trimmed = normalized.replace(/(?<![^\S\r\n])[^\S\r\n]+(?=\n|$)/gu, "");
		if (trimmed !== block) {
			parts.push(text.slice(from, start), trimmed);
			from = end;
		}
		change.lastIndex = end + 1;
	}
	if (parts.length === 0) return text;
	parts.push(text.slice(from));
	return parts.join("");
}

function normalizeUnicode(text: string): string {
	return (
		text
			.normalize("NFKC")
			// Smart single quotes → '
			.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
			// Smart double quotes → "
			.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
			// Various dashes/hyphens → -
			// U+2010 hyphen, U+2011 non-breaking hyphen, U+2012 figure dash,
			// U+2013 en-dash, U+2014 em-dash, U+2015 horizontal bar, U+2212 minus
			.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
			// Special spaces → regular space
			// U+00A0 NBSP, U+2002-U+200A various spaces, U+202F narrow NBSP,
			// U+205F medium math space, U+3000 ideographic space
			.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")
	);
}

interface MatchedEdit {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

/** Replacement of `matchLength` characters at `matchIndex` with `newText`. */
export type TextReplacement = Pick<MatchedEdit, "matchIndex" | "matchLength" | "newText">;

function applyReplacements(content: string, replacements: TextReplacement[]): string {
	const parts: string[] = [];
	let position = 0;
	for (const replacement of replacements) {
		parts.push(content.slice(position, replacement.matchIndex), replacement.newText);
		position = replacement.matchIndex + replacement.matchLength;
	}
	parts.push(content.slice(position));
	return parts.join("");
}

/** Find an original code-point boundary, then verify that normalization does not cross it. */
function originalLineOffset(line: string, offset: number): number {
	const normalized = normalizeUnicode(line);
	if (line === normalized) return offset;
	const decomposedOffset = line.normalize("NFKC").slice(0, offset).normalize("NFKD").length;
	let decomposedLength = 0;
	let boundary = 0;
	for (const char of line) {
		if (decomposedLength >= decomposedOffset) break;
		decomposedLength += char.normalize("NFKD").length;
		boundary += char.length;
	}
	// Lengths nominate a candidate; composition and canonical reordering can invalidate it.
	if (
		decomposedLength === decomposedOffset &&
		normalizeUnicode(line.slice(0, boundary)) === normalized.slice(0, offset) &&
		normalizeUnicode(line.slice(boundary)) === normalized.slice(offset)
	)
		return boundary;
	throw new Error(
		"Cannot split a Unicode normalization expansion at the match boundary. Include the whole character in oldText.",
	);
}

interface TextMatch {
	text: string;
	index: number;
	occurrences: number;
	next: number;
}

const escapeRegExp = (key: string): string => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function countOccurrences(content: string, text: string): number {
	if (text === "") return content.length - 1;
	let count = 0;
	for (let i = content.indexOf(text); i !== -1; i = content.indexOf(text, i + text.length)) {
		count++;
	}
	return count;
}

function scanUpToTwoMatches(content: string, match: TextMatch, fromIndex: number): void {
	for (
		let i = content.indexOf(match.text, fromIndex);
		i !== -1 && match.occurrences < 2;
		i = content.indexOf(match.text, i + match.text.length)
	) {
		if (match.index === -1) match.index = i;
		match.occurrences++;
		match.next = i + match.text.length;
	}
}

/** Find each literal's first match and whether a second non-overlapping occurrence exists. */
function findMatches(content: string, texts: string[]): Map<string, TextMatch> {
	const matches = new Map<string, TextMatch>();
	for (const text of texts) {
		// split("") counts UTF-16 code units, with no extra element on either side; empty fuzzyOldText never fuzzy-matches (index: -1).
		matches.set(text, {
			text,
			index: -1,
			occurrences: text === "" ? content.length - 1 : 0,
			next: 0,
		});
	}
	// One alternative must never hide another at the same position. In sorted order, a prefix conflict
	// in a batch first appears between neighbors. Search whole literals, not potentially common prefixes.
	const keys = Array.from(matches.keys())
		.filter((key) => key !== "")
		.sort();
	for (let start = 0; start < keys.length; ) {
		let end = start + 1;
		let length = keys[start].length;
		// V8 rejects large regular expressions (e.g. two 64 KiB literals). Batch smaller edits and
		// leave long literals and small pairs to indexOf, which has no pattern size limit.
		while (end < keys.length && length + keys[end].length <= 16 * 1024 && !keys[end].startsWith(keys[end - 1])) {
			length += keys[end++].length;
		}
		if (end - start <= 2) {
			for (let k = start; k < end; k++) {
				scanUpToTwoMatches(content, matches.get(keys[k])!, 0);
			}
		} else {
			const pattern = new RegExp(keys.slice(start, end).map(escapeRegExp).join("|"), "g");
			for (let hit = pattern.exec(content); hit; hit = pattern.exec(content)) {
				// A different edit can start inside this match, though never at hit.index in a prefix-free batch.
				const nextScan = hit.index + 1;
				const match = matches.get(hit[0])!;
				const overlapping = hit.index < match.next;
				if (!overlapping) {
					if (match.index === -1) match.index = hit.index;
					match.occurrences++;
					match.next = hit.index + match.text.length;
				}
				// Switch the batch to bounded indexOf on the first self-overlap or duplicate without recompiling the alternation.
				if (overlapping || match.occurrences >= 2) {
					for (let k = start; k < end; k++) {
						const remaining = matches.get(keys[k])!;
						if (remaining.occurrences < 2) {
							scanUpToTwoMatches(content, remaining, Math.max(nextScan, remaining.next));
						}
					}
					break;
				}
				pattern.lastIndex = nextScan;
			}
		}
		start = end;
	}
	return matches;
}

/** Index only requested boundaries, advancing both line cursors once even for edits in reverse order. */
function fuzzyOffsetLookup(content: string, fuzzyContent: string, offsets: number[]) {
	if (content === fuzzyContent) return (offset: number) => offset;
	const lines = new Map<
		number,
		{ originalStart: number; originalEnd: number; fuzzyStart: number; fuzzyEnd: number }
	>();
	offsets.sort((a, b) => a - b);
	let originalStart = 0;
	let fuzzyStart = 0;
	for (let i = 0; i < offsets.length; ) {
		const originalNewline = content.indexOf("\n", originalStart);
		const fuzzyNewline = fuzzyContent.indexOf("\n", fuzzyStart);
		const originalEnd = originalNewline === -1 ? content.length : originalNewline;
		const fuzzyEnd = fuzzyNewline === -1 ? fuzzyContent.length : fuzzyNewline;
		if (offsets[i] <= fuzzyEnd) {
			const line = { originalStart, originalEnd, fuzzyStart, fuzzyEnd };
			while (i < offsets.length && offsets[i] <= fuzzyEnd) lines.set(offsets[i++], line);
		}
		originalStart = originalEnd + 1;
		fuzzyStart = fuzzyEnd + 1;
	}
	// Check normalization boundaries in edit order, so earlier failures take precedence.
	return (offset: number, side: "start" | "end"): number => {
		const { originalStart, originalEnd, fuzzyStart, fuzzyEnd } = lines.get(offset)!;
		// Starting at a newline skips its preceding spaces; ending there leaves those spaces intact.
		if (side === "start" && offset === fuzzyEnd) return originalEnd;
		return originalStart + originalLineOffset(content.slice(originalStart, originalEnd), offset - fuzzyStart);
	};
}

export interface Edit {
	oldText: string;
	newText: string;
}

export interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
	/** Sorted replacements of `baseContent` that turn it into `newContent` */
	replacements: TextReplacement[];
}

function getNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`,
		);
	}
	return new Error(
		`Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`,
	);
}

function getDuplicateError(path: string, editIndex: number, totalEdits: number, occurrences: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
		);
	}
	return new Error(
		`Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
	);
}

function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(`oldText must not be empty in ${path}.`);
	}
	return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function getNoChangeError(path: string, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
		);
	}
	return new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

/**
 * Apply one or more exact-text replacements to LF-normalized content.
 *
 * All edits are matched against the same original content. Replacements are
 * then joined with the unchanged slices in file order. Fuzzy boundaries are
 * mapped back to the original content so only the matched spans change.
 */
export function applyEditsToNormalizedContent(
	normalizedContent: string,
	edits: Edit[],
	path: string,
): AppliedEditsResult {
	const normalizedEdits = edits.map((edit) => ({
		oldText: normalizeToLF(edit.oldText),
		newText: normalizeToLF(edit.newText),
	}));

	for (let i = 0; i < normalizedEdits.length; i++) {
		if (normalizedEdits[i].oldText.length === 0) {
			throw getEmptyOldTextError(path, i, normalizedEdits.length);
		}
		if (!normalizedEdits[i].oldText.isWellFormed() || !normalizedEdits[i].newText.isWellFormed()) {
			throw new Error("Edit text must not split Unicode surrogate pairs.");
		}
	}

	const matchedEdits: MatchedEdit[] = [];
	const fuzzyContent = normalizeForFuzzyMatch(normalizedContent);
	const oldTexts = normalizedEdits.map((edit) => edit.oldText);
	const fuzzyTexts = oldTexts.map(normalizeForFuzzyMatch);
	// Even an exact match must be unique after normalization. Share the search when the file is unchanged.
	const unchanged = fuzzyContent === normalizedContent;
	const exact = findMatches(normalizedContent, unchanged ? oldTexts.concat(fuzzyTexts) : oldTexts);
	const fuzzy = unchanged ? exact : findMatches(fuzzyContent, fuzzyTexts);
	const offsets: number[] = [];
	for (let i = 0; i < oldTexts.length; i++) {
		if (exact.get(oldTexts[i])!.index !== -1) continue;
		const { index, text } = fuzzy.get(fuzzyTexts[i])!;
		if (index !== -1) offsets.push(index, index + text.length);
	}
	const originalOffset = fuzzyOffsetLookup(normalizedContent, fuzzyContent, offsets);
	for (let i = 0; i < normalizedEdits.length; i++) {
		const edit = normalizedEdits[i];
		const exactMatch = exact.get(edit.oldText)!;
		const fuzzyMatch = fuzzy.get(fuzzyTexts[i])!;
		const usedFuzzyMatch = exactMatch.index === -1;
		const { index, text } = usedFuzzyMatch ? fuzzyMatch : exactMatch;
		if (index === -1) {
			throw getNotFoundError(path, i, normalizedEdits.length);
		}

		if (fuzzyMatch.occurrences > 1) {
			throw getDuplicateError(path, i, normalizedEdits.length, countOccurrences(fuzzyContent, fuzzyTexts[i]));
		}

		const matchStart = usedFuzzyMatch ? originalOffset(index, "start") : index;
		const matchEnd = usedFuzzyMatch ? originalOffset(index + text.length, "end") : index + text.length;
		matchedEdits.push({
			editIndex: i,
			matchIndex: matchStart,
			matchLength: matchEnd - matchStart,
			newText: edit.newText,
		});
	}

	matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < matchedEdits.length; i++) {
		const previous = matchedEdits[i - 1];
		const current = matchedEdits[i];
		if (previous.matchIndex + previous.matchLength > current.matchIndex) {
			throw new Error(
				`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
	}

	const baseContent = normalizedContent;
	const newContent = applyReplacements(normalizedContent, matchedEdits);

	if (baseContent === newContent) {
		throw getNoChangeError(path, normalizedEdits.length);
	}

	return { baseContent, newContent, replacements: matchedEdits };
}

/** Generate a standard unified patch. */
export function generateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
	return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: contextLines,
		headerOptions: Diff.FILE_HEADERS_ONLY,
	});
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateDiffString(
	oldContent: string,
	newContent: string,
	contextLines = 4,
): { diff: string; firstChangedLine: number | undefined } {
	const lineNumWidth = String(Math.max(countLines(oldContent), countLines(newContent))).length;
	const { output, firstChangedLine } = formatDisplayDiff(
		Diff.diffLines(oldContent, newContent),
		1,
		1,
		lineNumWidth,
		contextLines,
	);
	return { diff: output.join("\n"), firstChangedLine };
}

/** Number of lines as `text.split("\n").length` counts them, without building the array. */
function countLines(text: string): number {
	return countLineFeeds(text, 0, text.length) + 1;
}

function countLineFeeds(text: string, start: number, end: number): number {
	let count = 0;
	for (let index = text.indexOf("\n", start); index !== -1 && index < end; index = text.indexOf("\n", index + 1)) {
		count++;
	}
	return count;
}

/** Format jsdiff line parts as display diff lines, numbering from the given 1-based old and new lines. */
function formatDisplayDiff(
	parts: Diff.ChangeObject<string>[],
	oldStartLine: number,
	newStartLine: number,
	lineNumWidth: number,
	contextLines: number,
): { output: string[]; firstChangedLine: number | undefined } {
	const output: string[] = [];

	let oldLineNum = oldStartLine;
	let newLineNum = newStartLine;
	let lastWasChange = false;
	let firstChangedLine: number | undefined;

	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") {
			raw.pop();
		}

		if (part.added || part.removed) {
			// Capture the first changed line (in the new file)
			if (firstChangedLine === undefined) {
				firstChangedLine = newLineNum;
			}

			// Show the change
			for (const line of raw) {
				if (part.added) {
					const lineNum = String(newLineNum).padStart(lineNumWidth, " ");
					output.push(`+${lineNum} ${line}`);
					newLineNum++;
				} else {
					// removed
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(`-${lineNum} ${line}`);
					oldLineNum++;
				}
			}
			lastWasChange = true;
		} else {
			// Context lines - only show a few before/after changes
			const nextPartIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);
			const hasLeadingChange = lastWasChange;
			const hasTrailingChange = nextPartIsChange;

			if (hasLeadingChange && hasTrailingChange) {
				if (raw.length <= contextLines * 2) {
					for (const line of raw) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}
				} else {
					const leadingLines = raw.slice(0, contextLines);
					const trailingLines = raw.slice(raw.length - contextLines);
					const skippedLines = raw.length - leadingLines.length - trailingLines.length;

					for (const line of leadingLines) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}

					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;

					for (const line of trailingLines) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}
				}
			} else if (hasLeadingChange) {
				const shownLines = raw.slice(0, contextLines);
				const skippedLines = raw.length - shownLines.length;

				for (const line of shownLines) {
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(` ${lineNum} ${line}`);
					oldLineNum++;
					newLineNum++;
				}

				if (skippedLines > 0) {
					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;
				}
			} else if (hasTrailingChange) {
				const skippedLines = Math.max(0, raw.length - contextLines);
				if (skippedLines > 0) {
					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;
				}

				for (const line of raw.slice(skippedLines)) {
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(` ${lineNum} ${line}`);
					oldLineNum++;
					newLineNum++;
				}
			} else {
				// Skip these context lines entirely
				oldLineNum += raw.length;
				newLineNum += raw.length;
			}

			lastWasChange = false;
		}
	}

	return { output, firstChangedLine };
}

/** Display diff and unified patch of an edit, as returned in the edit tool's details. */
export interface EditDiff {
	diff: string;
	patch: string;
	firstChangedLine: number | undefined;
}

/**
 * Unchanged lines diffed on each side of a replacement. Well above the 4 context lines shown, so jsdiff
 * aligns a change within its window as it would over the whole file.
 */
const DIFF_WINDOW_MARGIN_LINES = 32;

/**
 * Diff an edit only around its replacements, so time and memory follow the size of the change instead of
 * the file. The result matches generateDiffString and generateUnifiedPatch over the whole contents, except
 * that jsdiff may align runs of repeated lines differently within a window.
 */
export function generateEditDiff(
	path: string,
	baseContent: string,
	newContent: string,
	replacements: TextReplacement[],
	contextLines = 4,
): EditDiff {
	const lineNumWidth = String(Math.max(countLines(baseContent), countLines(newContent))).length;
	const skipMarker = ` ${"".padStart(lineNumWidth, " ")} ...`;
	const output: string[] = [];
	const hunks: Diff.StructuredPatchHunk[] = [];
	let firstChangedLine: number | undefined;
	for (const window of getDiffWindows(baseContent, replacements)) {
		const oldText = baseContent.slice(window.oldStart, window.oldEnd);
		const newText = newContent.slice(window.newStart, window.newEnd);
		const shown = formatDisplayDiff(
			Diff.diffLines(oldText, newText),
			window.oldLine + 1,
			window.newLine + 1,
			lineNumWidth,
			contextLines,
		);
		firstChangedLine ??= shown.firstChangedLine;
		// Both windows around a run of unchanged lines mark it as skipped; the whole-file diff shows one marker.
		if (output.at(-1) === skipMarker && shown.output[0] === skipMarker) shown.output.shift();
		// A loop, not push(...lines): spreading a replacement of many lines overflows the call stack.
		for (const line of shown.output) output.push(line);
		const patch = Diff.structuredPatch(path, path, oldText, newText, undefined, undefined, { context: contextLines });
		for (const hunk of patch.hunks) {
			hunks.push({ ...hunk, oldStart: hunk.oldStart + window.oldLine, newStart: hunk.newStart + window.newLine });
		}
	}
	const patch = Diff.formatPatch(
		{ oldFileName: path, newFileName: path, oldHeader: undefined, newHeader: undefined, hunks },
		Diff.FILE_HEADERS_ONLY,
	);
	return { diff: output.join("\n"), patch, firstChangedLine };
}

/** Matching ranges of the old and new contents around one or more replacements: offsets and 0-based first lines. */
interface DiffWindow {
	oldStart: number;
	oldEnd: number;
	oldLine: number;
	newStart: number;
	newEnd: number;
	newLine: number;
}

/** Start of the line that contains `offset`. */
function lineStartBefore(text: string, offset: number): number {
	// lastIndexOf treats a negative position as 0 and would find a line feed at offset 0.
	return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

/** Whole-line windows with margin around the replacements, which are sorted and disjoint; overlapping windows merge. */
function getDiffWindows(baseContent: string, replacements: TextReplacement[]): DiffWindow[] {
	const windows: DiffWindow[] = [];
	// Offset and line deltas of the replacements before the current one, and a line-counting cursor.
	let offsetDelta = 0;
	let lineDelta = 0;
	let cursorOffset = 0;
	let cursorLine = 0;
	for (const replacement of replacements) {
		const matchEnd = replacement.matchIndex + replacement.matchLength;
		let start = lineStartBefore(baseContent, replacement.matchIndex);
		for (let i = 0; i < DIFF_WINDOW_MARGIN_LINES && start > 0; i++) {
			start = lineStartBefore(baseContent, start - 1);
		}
		let end = matchEnd;
		for (let i = 0; i <= DIFF_WINDOW_MARGIN_LINES && end < baseContent.length; i++) {
			const lineFeed = baseContent.indexOf("\n", i === 0 ? Math.max(matchEnd - 1, replacement.matchIndex) : end);
			end = lineFeed === -1 ? baseContent.length : lineFeed + 1;
		}
		const replacementOffsetDelta = replacement.newText.length - replacement.matchLength;
		const replacementLineDelta =
			countLineFeeds(replacement.newText, 0, replacement.newText.length) -
			countLineFeeds(baseContent, replacement.matchIndex, matchEnd);
		const previous = windows.at(-1);
		if (previous && start <= previous.oldEnd) {
			previous.oldEnd = Math.max(previous.oldEnd, end);
			previous.newEnd = previous.oldEnd + offsetDelta + replacementOffsetDelta;
		} else {
			cursorLine += countLineFeeds(baseContent, cursorOffset, start);
			cursorOffset = start;
			windows.push({
				oldStart: start,
				oldEnd: end,
				oldLine: cursorLine,
				newStart: start + offsetDelta,
				newEnd: end + offsetDelta + replacementOffsetDelta,
				newLine: cursorLine + lineDelta,
			});
		}
		offsetDelta += replacementOffsetDelta;
		lineDelta += replacementLineDelta;
	}
	return windows;
}
