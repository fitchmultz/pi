import * as Diff from "diff";
import { theme } from "../../theme/theme.ts";

/**
 * Parse diff line to extract prefix, line number, and content.
 * Format: "+123 content" or "-123 content" or " 123 content" or "     ..."
 */
function parseDiffLine(line: string): { prefix: string; lineNum: string; content: string } | null {
	const match = line.match(/^([+-\s])(\s*\d*)\s(.*)$/);
	if (!match) {
		return null;
	}
	return { prefix: match[1], lineNum: match[2], content: match[3] };
}

/**
 * Replace tabs with spaces for consistent rendering.
 */
function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

function highlightChange(value: string, first: boolean): string {
	const change = first ? value.trimStart() : value;
	const indent = value.slice(0, value.length - change.length);
	return change.length === 0 ? indent : indent + theme.inverse(change);
}

/**
 * Compute word-level diff and render with inverse on changed parts.
 * Separates common indentation before diffing so a leading insertion cannot consume it.
 */
function renderIntraLineDiff(oldContent: string, newContent: string): { removedLine: string; addedLine: string } {
	let commonIndentLength = 0;
	while (
		commonIndentLength < oldContent.length &&
		oldContent[commonIndentLength] === newContent[commonIndentLength] &&
		/\s/.test(oldContent[commonIndentLength])
	) {
		commonIndentLength++;
	}

	const commonIndent = oldContent.slice(0, commonIndentLength);
	const wordDiff = Diff.diffWords(oldContent.slice(commonIndentLength), newContent.slice(commonIndentLength));
	let removedLine = commonIndent;
	let addedLine = commonIndent;
	let isFirstRemoved = true;
	let isFirstAdded = true;

	for (const part of wordDiff) {
		if (part.removed) {
			removedLine += highlightChange(part.value, isFirstRemoved);
			isFirstRemoved = false;
		} else if (part.added) {
			addedLine += highlightChange(part.value, isFirstAdded);
			isFirstAdded = false;
		} else {
			removedLine += part.value;
			addedLine += part.value;
		}
	}

	return { removedLine, addedLine };
}

export interface RenderDiffOptions {
	/** File path (unused, kept for API compatibility) */
	filePath?: string;
}

function collectLines(lines: string[], start: number, prefix: string) {
	const collected: { lineNum: string; content: string }[] = [];
	for (let i = start; i < lines.length; i++) {
		const parsed = parseDiffLine(lines[i]);
		if (parsed?.prefix !== prefix) {
			break;
		}
		collected.push(parsed);
	}
	return collected;
}

/**
 * Render a diff string with colored lines and intra-line change highlighting.
 * - Context lines: dim/gray
 * - Removed lines: red, with inverse on changed tokens
 * - Added lines: green, with inverse on changed tokens
 */
export function renderDiff(diffText: string, _options: RenderDiffOptions = {}): string {
	const lines = diffText.split("\n");
	const result: string[] = [];

	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const parsed = parseDiffLine(line);

		if (!parsed) {
			result.push(theme.fg("toolDiffContext", line));
			i++;
			continue;
		}

		if (parsed.prefix === "-") {
			const removedLines = collectLines(lines, i, "-");
			i += removedLines.length;
			const addedLines = collectLines(lines, i, "+");
			i += addedLines.length;

			// Only do intra-line diffing when there's exactly one removed and one added line
			// (indicating a single line modification). Otherwise, show lines as-is.
			if (removedLines.length === 1 && addedLines.length === 1) {
				const removed = removedLines[0];
				const added = addedLines[0];

				const { removedLine, addedLine } = renderIntraLineDiff(
					replaceTabs(removed.content),
					replaceTabs(added.content),
				);

				result.push(theme.fg("toolDiffRemoved", `-${removed.lineNum} ${removedLine}`));
				result.push(theme.fg("toolDiffAdded", `+${added.lineNum} ${addedLine}`));
				continue;
			}
			// Show all removed lines first, then all added lines
			for (const removed of removedLines) {
				result.push(theme.fg("toolDiffRemoved", `-${removed.lineNum} ${replaceTabs(removed.content)}`));
			}
			for (const added of addedLines) {
				result.push(theme.fg("toolDiffAdded", `+${added.lineNum} ${replaceTabs(added.content)}`));
			}
		} else if (parsed.prefix === "+") {
			// Standalone added line
			result.push(theme.fg("toolDiffAdded", `+${parsed.lineNum} ${replaceTabs(parsed.content)}`));
			i++;
		} else {
			// Context line
			result.push(theme.fg("toolDiffContext", ` ${parsed.lineNum} ${replaceTabs(parsed.content)}`));
			i++;
		}
	}

	return result.join("\n");
}
