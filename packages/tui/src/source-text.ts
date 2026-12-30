import { diffArrays } from "diff";
import { extractAnsiCode, stripTerminalSequences } from "./utils.ts";

export interface SourceSpan {
	start: number;
	end: number;
	sourceStart: number;
	sourceEnd: number;
	atomic?: boolean;
}
interface VisibleRun {
	rawStart: number;
	rawEnd: number;
	visStart: number;
	visEnd: number;
}
interface TextSlice {
	text: string;
	start: number;
}
interface TextSegment extends TextSlice {
	end: number;
}

export const isIdentitySpan = (span: SourceSpan): boolean =>
	span.atomic !== true && span.end - span.start === span.sourceEnd - span.sourceStart;

function appendConcatSpan(spans: SourceSpan[], span: SourceSpan, base: number): void {
	const start = base + span.start;
	const end = base + span.end;
	const prev = spans.at(-1);
	if (prev?.end === start) {
		const prevId = isIdentitySpan(prev);
		const nextId = isIdentitySpan(span);
		if (prevId && nextId && prev.sourceEnd === span.sourceStart) {
			prev.end = end;
			prev.sourceEnd = span.sourceEnd;
			return;
		}
		if (!prevId && !nextId && prev.sourceStart === span.sourceStart && prev.sourceEnd === span.sourceEnd) {
			prev.end = end;
			return;
		}
	}
	spans.push({ ...span, start, end });
}

function findFirstSpan(spans: readonly SourceSpan[], start: number): number {
	let low = 0;
	let high = spans.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		low = spans[mid].end <= start ? mid + 1 : low;
		high = spans[mid].end <= start ? high : mid;
	}
	return low;
}

function sliceSpan(span: SourceSpan, start: number, end: number): SourceSpan | undefined {
	const from = Math.max(start, span.start);
	const to = Math.min(end, span.end);
	if (to <= from) {
		return undefined;
	}
	const id = isIdentitySpan(span);
	const sourceStart = id ? span.sourceStart + from - span.start : span.sourceStart;
	const sourceEnd = id ? span.sourceStart + to - span.start : span.sourceEnd;
	return { start: from - start, end: to - start, sourceStart, sourceEnd, ...(id ? {} : { atomic: true }) };
}

/** Text after a declared rendering transformation, with positions in the original source. */
export class SourceText {
	readonly text: string;
	readonly spans: readonly SourceSpan[];
	readonly allowUnmappedDecorations: boolean;
	readonly #ordered: boolean;

	constructor(
		text: string,
		spans: readonly SourceSpan[] = [{ start: 0, end: text.length, sourceStart: 0, sourceEnd: text.length }],
		allowUnmappedDecorations = false,
	) {
		this.text = text;
		this.spans = spans;
		this.allowUnmappedDecorations = allowUnmappedDecorations;
		// Internal transforms emit disjoint ordered spans; the public constructor also accepts caller spans.
		this.#ordered = spans.length < 2 || spans.every((span, i) => i === 0 || spans[i - 1].end <= span.start);
	}

	slice(start: number, end = this.text.length): SourceText {
		const spans: SourceSpan[] = [];
		const first = this.#ordered ? findFirstSpan(this.spans, start) : 0;
		for (let i = first; i < this.spans.length; i++) {
			const span = this.spans[i];
			if (this.#ordered && span.start >= end) {
				break;
			}
			const clipped = sliceSpan(span, start, end);
			if (clipped !== undefined) {
				spans.push(clipped);
			}
		}
		return new SourceText(this.text.slice(start, end), spans, this.allowUnmappedDecorations);
	}

	replace(pattern: RegExp, replacement: string): SourceText {
		const parts: SourceText[] = [];
		const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
		let cursor = 0;
		for (const match of this.text.matchAll(global)) {
			parts.push(this.slice(cursor, match.index));
			const rep = this.slice(match.index, match.index + match[0].length);
			if (replacement !== "") {
				const spans =
					rep.spans.length > 0
						? [
								{
									start: 0,
									end: replacement.length,
									sourceStart: rep.spans[0].sourceStart,
									sourceEnd: rep.spans[rep.spans.length - 1].sourceEnd,
									atomic: true,
								},
							]
						: [];
				parts.push(new SourceText(replacement, spans, rep.spans.length === 0 && this.allowUnmappedDecorations));
			}
			cursor = match.index + match[0].length;
		}
		parts.push(this.slice(cursor));
		return SourceText.concat(parts);
	}

	trim(): SourceText {
		return this.slice(this.text.length - this.text.trimStart().length, this.text.trimEnd().length);
	}

	/** Marked supplies the dedented lines; each still belongs to the corresponding source line. */
	lines(text: string, firstLine = 0): SourceText {
		const rawLines = this.text.split("\n");
		const parts: SourceText[] = [];
		let offset = 0;
		for (let i = 0; i < firstLine && i < rawLines.length; i++) {
			offset += rawLines[i].length + 1;
		}
		for (const [index, line] of text.split("\n").entries()) {
			const raw = rawLines[firstLine + index] ?? "";
			const start = raw.lastIndexOf(line);
			if (start < 0) {
				return new SourceText(text, []);
			}
			let from = offset + start;
			if (index > 0) {
				if (start === 0 && this.#ordered) {
					from--;
				} else {
					parts.push(this.slice(offset - 1, offset));
				}
			}
			parts.push(this.slice(from, offset + start + line.length));
			offset += raw.length + 1;
		}
		return SourceText.concat(parts);
	}

	static concat(parts: readonly SourceText[]): SourceText {
		let text = "";
		const spans: SourceSpan[] = [];
		let allowUnmapped = false;
		for (const part of parts) {
			allowUnmapped = allowUnmapped || part.allowUnmappedDecorations;
			for (const span of part.spans) {
				appendConcatSpan(spans, span, text.length);
			}
			text += part.text;
		}
		return new SourceText(text, spans, allowUnmapped);
	}
}

function scanPlainSegments(text: string, onPlain: (start: number, end: number) => void): void {
	let plainStart = 0;
	for (let i = 0; i < text.length; ) {
		const ansi = extractAnsiCode(text, i);
		if (!ansi) {
			i++;
			continue;
		}
		if (i > plainStart) {
			onPlain(plainStart, i);
		}
		i += ansi.length;
		plainStart = i;
	}
	if (plainStart < text.length) {
		onPlain(plainStart, text.length);
	}
}

export function stripAnsiSourceText(source: SourceText): SourceText {
	const parts: SourceText[] = [];
	scanPlainSegments(source.text, (start, end) => parts.push(source.slice(start, end)));
	return parts.length === 1 && parts[0].text.length === source.text.length ? source : SourceText.concat(parts);
}

function decomposeVisibleText(raw: string, rawOffset: number): { text: string; runs: VisibleRun[] } {
	if (!raw.includes("\x1b")) {
		return {
			text: raw,
			runs:
				raw.length > 0
					? [{ rawStart: rawOffset, rawEnd: rawOffset + raw.length, visStart: 0, visEnd: raw.length }]
					: [],
		};
	}
	let text = "";
	const runs: VisibleRun[] = [];
	scanPlainSegments(raw, (start, end) => {
		const visStart = text.length;
		text += raw.slice(start, end);
		runs.push({ rawStart: rawOffset + start, rawEnd: rawOffset + end, visStart, visEnd: text.length });
	});
	return { text, runs };
}

function emitMappedRange(
	spans: SourceSpan[],
	runs: readonly VisibleRun[],
	visStart: number,
	visEnd: number,
	sourceStart: number,
	sourceEnd: number,
	atomic: boolean,
): void {
	if (visEnd <= visStart || sourceEnd <= sourceStart) {
		return;
	}
	for (const run of runs) {
		if (run.visEnd <= visStart) {
			continue;
		}
		if (run.visStart >= visEnd) {
			break;
		}
		const from = Math.max(visStart, run.visStart);
		const to = Math.min(visEnd, run.visEnd);
		const rawStart = run.rawStart + (from - run.visStart);
		const rawEnd = run.rawStart + (to - run.visStart);
		spans.push(
			atomic
				? { start: rawStart, end: rawEnd, sourceStart, sourceEnd, atomic: true }
				: {
						start: rawStart,
						end: rawEnd,
						sourceStart: sourceStart + (from - visStart),
						sourceEnd: sourceStart + (to - visStart),
					},
		);
	}
}

function splitLinesWithOffsets(text: string): TextSegment[] {
	const lines: TextSegment[] = [];
	let start = 0;
	for (const match of text.matchAll(/\r\n?|\n/g)) {
		const end = match.index + match[0].length;
		lines.push({ text: text.slice(start, match.index), start, end });
		start = end;
	}
	if (start < text.length || lines.length === 0) {
		lines.push({ text: text.slice(start), start, end: text.length });
	}
	return lines;
}

const ALIGN_TOKEN_REGEX = /\*\*|__|[`~*_[\]()#]+|[^ \t\r\n`~*_[\]()#]+/g;
const tokenizeForAlign = (text: string): TextSegment[] =>
	Array.from(text.matchAll(ALIGN_TOKEN_REGEX), (m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));

function matchSequence(a: readonly string[], b: readonly string[]): Array<[number, number]> {
	const pairs: Array<[number, number]> = [];
	let ai = 0;
	let bi = 0;
	for (const change of diffArrays([...a], [...b])) {
		if (change.removed) {
			ai += change.count;
		} else if (change.added) {
			bi += change.count;
		} else {
			for (let k = 0; k < change.count; k++) {
				pairs.push([ai + k, bi + k]);
			}
			ai += change.count;
			bi += change.count;
		}
	}
	return pairs;
}

function commonAffixLength(a: string, b: string, fromEnd: boolean, maxLen: number): number {
	let i = 0;
	while (
		i < maxLen &&
		(fromEnd
			? a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)
			: a.charCodeAt(i) === b.charCodeAt(i))
	) {
		i++;
	}
	return i;
}

function sharesWord(a: string, b: string): boolean {
	const aWords = a.match(/[A-Za-z0-9]{2,}/g);
	if (!aWords) {
		return false;
	}
	const bWords = new Set(b.match(/[A-Za-z0-9]{2,}/g));
	return bWords.size > 0 && aWords.some((word) => bWords.has(word));
}

function emitGap(
	spans: SourceSpan[],
	runs: readonly VisibleRun[],
	orig: TextSlice,
	vis: TextSlice,
	anchored: boolean,
): boolean {
	const prefix = commonAffixLength(orig.text, vis.text, false, Math.min(orig.text.length, vis.text.length));
	const suffix = commonAffixLength(orig.text, vis.text, true, Math.min(orig.text.length, vis.text.length) - prefix);
	emitMappedRange(spans, runs, vis.start, vis.start + prefix, orig.start, orig.start + prefix, false);
	const origEnd = orig.text.length - suffix;
	const visEnd = vis.text.length - suffix;
	const origRem = orig.text.slice(prefix, origEnd);
	const visRem = vis.text.slice(prefix, visEnd);
	let deleted = false;
	if (origRem.length > 0 && visRem.length > 0 && (anchored || sharesWord(origRem, visRem))) {
		emitMappedRange(
			spans,
			runs,
			vis.start + prefix,
			vis.start + visEnd,
			orig.start + prefix,
			orig.start + origEnd,
			true,
		);
	} else if (origRem.trim() !== "") {
		deleted = true;
	}
	emitMappedRange(
		spans,
		runs,
		vis.start + visEnd,
		vis.start + vis.text.length,
		orig.start + origEnd,
		orig.start + orig.text.length,
		false,
	);
	return deleted;
}

function alignRange(spans: SourceSpan[], orig: TextSlice, trans: TextSlice): boolean {
	if (orig.text === trans.text) {
		if (orig.text.length > 0) {
			spans.push({
				start: trans.start,
				end: trans.start + trans.text.length,
				sourceStart: orig.start,
				sourceEnd: orig.start + orig.text.length,
			});
		}
		return false;
	}
	const visible = decomposeVisibleText(trans.text, trans.start);
	if (visible.text === orig.text) {
		emitMappedRange(spans, visible.runs, 0, visible.text.length, orig.start, orig.start + orig.text.length, false);
		return false;
	}
	const origTokens = tokenizeForAlign(orig.text);
	const visTokens = tokenizeForAlign(visible.text);
	const matches = matchSequence(
		origTokens.map((t) => t.text),
		visTokens.map((t) => t.text),
	);
	const anchored = matches.length > 0;
	if (!anchored && !sharesWord(orig.text, visible.text)) {
		return orig.text.trim() !== "";
	}
	let oc = 0;
	let vc = 0;
	let deleted = false;
	for (const [oi, vi] of matches) {
		const ot = origTokens[oi];
		const vt = visTokens[vi];
		deleted =
			emitGap(
				spans,
				visible.runs,
				{ text: orig.text.slice(oc, ot.start), start: orig.start + oc },
				{ text: visible.text.slice(vc, vt.start), start: vc },
				anchored,
			) || deleted;
		emitMappedRange(spans, visible.runs, vt.start, vt.end, orig.start + ot.start, orig.start + ot.end, false);
		oc = ot.end;
		vc = vt.end;
	}
	return (
		emitGap(
			spans,
			visible.runs,
			{ text: orig.text.slice(oc), start: orig.start + oc },
			{ text: visible.text.slice(vc), start: vc },
			anchored,
		) || deleted
	);
}

function alignLineSegment(spans: SourceSpan[], orig: TextSegment, trans: TextSegment): boolean {
	const deleted = alignRange(spans, orig, trans);
	const sourceStart = orig.start + orig.text.length;
	const start = trans.start + trans.text.length;
	if (sourceStart < orig.end && start < trans.end) {
		spans.push({ start, end: trans.end, sourceStart, sourceEnd: orig.end, atomic: true });
	}
	return deleted;
}

function alignMismatchedLines(
	spans: SourceSpan[],
	original: string,
	transformed: string,
	origLines: readonly TextSegment[],
	transLines: readonly TextSegment[],
): boolean {
	const lineMatches = matchSequence(
		origLines.map((l) => l.text),
		transLines.map((l) => stripTerminalSequences(l.text)),
	);
	let oc = 0;
	let tc = 0;
	let deleted = false;
	const alignHunk = (origEnd: number, transEnd: number): boolean => {
		const os = oc < origLines.length ? origLines[oc].start : original.length;
		const oe = origEnd > oc ? origLines[origEnd - 1].end : os;
		const ts = tc < transLines.length ? transLines[tc].start : transformed.length;
		const te = transEnd > tc ? transLines[transEnd - 1].end : ts;
		if (oe === os) {
			return false;
		}
		if (te === ts) {
			return original.slice(os, oe).trim() !== "";
		}
		return alignRange(
			spans,
			{ text: original.slice(os, oe), start: os },
			{ text: transformed.slice(ts, te), start: ts },
		);
	};
	for (const [oi, ti] of lineMatches) {
		deleted = alignHunk(oi, ti) || deleted;
		deleted = alignLineSegment(spans, origLines[oi], transLines[ti]) || deleted;
		oc = oi + 1;
		tc = ti + 1;
	}
	return alignHunk(origLines.length, transLines.length) || deleted;
}

/**
 * Map transformed Markdown text back to positions in `original` while ignoring injected ANSI codes and
 * preserving atomic replacements and unmapped decorations. Returns `undefined` on omissions or unrelated rewrites.
 */
export function alignSourceText(original: string, transformed: string): SourceText | undefined {
	if (transformed === original) {
		return new SourceText(transformed);
	}
	const origLines = splitLinesWithOffsets(original);
	const transLines = splitLinesWithOffsets(transformed);
	const spans: SourceSpan[] = [];
	let deleted = false;
	if (origLines.length === transLines.length) {
		for (let i = 0; i < origLines.length; i++) {
			deleted = alignLineSegment(spans, origLines[i], transLines[i]) || deleted;
		}
	} else {
		deleted = alignMismatchedLines(spans, original, transformed, origLines, transLines);
	}
	return spans.length === 0 || deleted ? undefined : new SourceText(transformed, spans, true);
}
