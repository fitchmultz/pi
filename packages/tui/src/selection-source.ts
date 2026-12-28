import { diffArrays } from "diff";
import { stripKittyUnicodePlaceholders } from "./kitty-unicode.ts";
import {
	SELECTION_METADATA,
	SELECTION_SOURCE_END,
	SelectionSourceTracker,
	selectionRunMarker,
} from "./selection-markers.ts";
import {
	extractAnsiCode,
	getGraphemeSegmenter,
	isPrintableAscii,
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
} from "./utils.ts";

interface SourceSpan {
	start: number;
	end: number;
	sourceStart: number;
	sourceEnd: number;
	atomic?: boolean;
}
interface SourceRange {
	start: number;
	end: number;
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
interface SelectedSource {
	source: SelectionSource;
	ranges: SourceRange[];
}
export interface SelectionColumns {
	row: number;
	start: number;
	end: number;
}

const isIdentitySpan = (span: SourceSpan): boolean =>
	span.atomic !== true && span.end - span.start === span.sourceEnd - span.sourceStart;

const markerForSpan = (span: SourceSpan, id: number, offset: number): string =>
	selectionRunMarker(
		isIdentitySpan(span)
			? { kind: "identity", id, offset: span.sourceStart + offset }
			: { kind: "atomic", id, start: span.sourceStart, end: span.sourceEnd },
	);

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

let readerRendering = false;

/** Run a render whose Text and Markdown lines carry selection sources removed before output. */
export function renderForSelectionReader<T>(render: () => T): T {
	const outer = readerRendering;
	readerRendering = true;
	try {
		return render();
	} finally {
		readerRendering = outer;
	}
}

/** Whether the current render is for a selection reader, so components attach sources to their lines. */
export function isRenderingForSelectionReader(): boolean {
	return readerRendering;
}

let nextSourceId = 0;
const sourceRecords = new Map<number, WeakRef<SelectionSource>>();
const sourceCleanup = new FinalizationRegistry<number>((id) => sourceRecords.delete(id));
const PROMPT_MARKER = /^\x1b\]133;[ABC](?:\x07|\x1b\\)$/;

function advanceSpanIndex(spans: readonly SourceSpan[], start: number, pos: number): number {
	let idx = start;
	while (idx < spans.length && pos >= spans[idx].end) {
		idx++;
	}
	return idx;
}

function nextAnnotatedSegment(
	styled: string,
	i: number,
	pos: number,
	span: SourceSpan | undefined,
): { end: number; inside: boolean } {
	const inside = span !== undefined && pos >= span.start;
	const nextEsc = styled.indexOf("\x1b", i + 1);
	const rawEnd = nextEsc < 0 ? styled.length : nextEsc;
	const limit = span === undefined ? styled.length : i + (inside ? span.end : span.start) - pos;
	return { end: Math.min(rawEnd, limit), inside };
}

function annotateSpans(styled: string, source: SourceText, runId: number): string {
	let result = "";
	let pos = 0;
	let spanIdx = 0;
	let active = -1;
	for (let i = 0; i < styled.length; ) {
		const ansi = extractAnsiCode(styled, i);
		if (ansi) {
			result += ansi.code;
			i += ansi.length;
			continue;
		}
		spanIdx = advanceSpanIndex(source.spans, spanIdx, pos);
		const span = source.spans.at(spanIdx);
		const { end, inside } = nextAnnotatedSegment(styled, i, pos, span);
		if (inside && span !== undefined && active !== spanIdx) {
			result += markerForSpan(span, runId, pos - span.start);
			active = spanIdx;
		} else if (!inside && active !== -1) {
			result += SELECTION_SOURCE_END;
			active = -1;
		}
		result += styled.slice(i, end);
		pos += end - i;
		i = end;
	}
	return active !== -1 ? result + SELECTION_SOURCE_END : result;
}

/** Original document and the source blocks owned by its current rendered frame. */
export class SelectionDocument {
	text: string;
	readonly sources: SelectionSource[] = [];
	constructor(text = "") {
		this.text = text;
	}
}

/** One cached rendered block owns its source once, not once per wrapped screen row. */
export class SelectionSource {
	readonly id = ++nextSourceId;
	private runId = this.id;
	readonly text: string;
	readonly document: SelectionDocument;
	readonly offset: number;
	readonly formats: Array<readonly [number, number, number, number]> = [];
	private readonly kind: "content" | "trivia";
	private contentRanges: SourceRange[] = [];
	private fullyMapped = true;

	constructor(text: string, document?: SelectionDocument, offset = 0, kind: "content" | "trivia" = "content") {
		this.text = text;
		this.document = document ?? new SelectionDocument(text);
		this.offset = offset;
		this.kind = kind;
		if (!document) {
			this.document.sources.push(this);
		}
		sourceRecords.set(this.id, new WeakRef(this));
		sourceCleanup.register(this, this.id);
	}

	/** Keep intermediate rows independent of this frame's source. wrap() binds them before publication. */
	useLocalRuns(): void {
		this.runId = 0;
	}
	get rangeCount(): number {
		return this.contentRanges.length;
	}
	rangesSince(start: number): readonly SourceRange[] | undefined {
		return this.fullyMapped ? this.contentRanges.slice(start) : undefined;
	}
	includeRanges(ranges: readonly SourceRange[]): void {
		for (const range of ranges) {
			this.contentRanges.push(range);
		}
	}

	format(outer: SourceText, inner: SourceText): void {
		if (outer.spans.length === 0 || inner.spans.length === 0) {
			return;
		}
		this.formats.push([
			outer.spans[0].sourceStart,
			inner.spans[0].sourceStart,
			inner.spans[inner.spans.length - 1].sourceEnd,
			outer.spans[outer.spans.length - 1].sourceEnd,
		]);
	}

	annotate(styled: string, source: SourceText): string {
		const norm = source.text.includes("\x1b") ? stripAnsiSourceText(source) : source;
		if (norm.spans.length === 0) {
			if (!norm.allowUnmappedDecorations && stripTerminalSequences(styled).trim() !== "") {
				this.fullyMapped = false;
			}
			return styled;
		}
		for (const span of norm.spans) {
			this.contentRanges.push({ start: span.sourceStart, end: span.sourceEnd });
		}
		const cleaned = styled.replace(SELECTION_METADATA, "");
		if (norm.spans.length === 1 && norm.spans[0].start === 0 && norm.spans[0].end === norm.text.length) {
			return markerForSpan(norm.spans[0], this.runId, 0) + cleaned + SELECTION_SOURCE_END;
		}
		return annotateSpans(cleaned, norm, this.runId);
	}

	atomic(styled: string, source: SourceText, kind: "atomic" | "generated" = "atomic"): string {
		if (source.spans.length === 0 || styled === "") {
			return styled;
		}
		const start = source.spans[0].sourceStart;
		const end = source.spans[source.spans.length - 1].sourceEnd;
		if (kind === "atomic") {
			this.contentRanges.push({ start, end });
		}
		return selectionRunMarker({ kind, id: this.runId, start, end }) + styled + SELECTION_SOURCE_END;
	}

	/** A display-only prefix has no source range and does not require any adjacent text to be selected. */
	generatedPrefix(styled: string): string {
		return styled !== ""
			? selectionRunMarker({ kind: "generated", id: this.runId, start: 0, end: 0 }) + styled + SELECTION_SOURCE_END
			: "";
	}

	wrap(lines: string[]): string[] {
		if (lines.length === 0) {
			return lines;
		}
		if (this.contentRanges.length === 0 && lines.some((l) => stripTerminalSequences(l).trim() !== "")) {
			this.fullyMapped = false;
		}
		if (!this.fullyMapped) {
			return lines.map((l) => l.replace(SELECTION_METADATA, ""));
		}
		this.contentRanges = mergeRanges(this.contentRanges);
		return lines.map((rawLine, index) => {
			const line = this.runId === 0 ? rawLine.replace(/(\x1b\]pi:s[rag];)0;/g, `$1${this.id};`) : rawLine;
			let prompt = "";
			let prefix = "";
			let offset = 0;
			for (let ansi = extractAnsiCode(line, offset); ansi; ansi = extractAnsiCode(line, offset)) {
				if (PROMPT_MARKER.test(ansi.code)) {
					prompt += ansi.code;
				} else {
					prefix += ansi.code;
				}
				offset += ansi.length;
			}
			return `${prompt}${index === 0 ? `\x1b]pi:sd;${this.id}\x07` : ""}\x1b]pi:sc;${this.id}\x07${prefix}${line.slice(offset)}\x1b]pi:sz;${this.id}\x07`;
		});
	}

	covers(ranges: readonly SourceRange[], target: SourceRange): boolean {
		const selected = this.resolveRanges(ranges);
		return this.contentRanges.every((c) => {
			const s = Math.max(c.start, target.start);
			const e = Math.min(c.end, target.end);
			return e <= s || selected.some((r) => r.start <= s && r.end >= e);
		});
	}

	select(ranges: readonly SourceRange[]): { text: string; start: number; end: number; complete: boolean } {
		const selected = this.resolveRanges(ranges);
		if (selected.length === 0) {
			return {
				text: this.text.trim() !== "" ? "" : this.text,
				start: 0,
				end: this.text.length,
				complete: this.fullyMapped && this.kind === "trivia",
			};
		}
		if (this.contentRanges.every((c) => selected.some((r) => r.start <= c.start && r.end >= c.end))) {
			return { text: this.text, start: 0, end: this.text.length, complete: this.fullyMapped };
		}
		let start = selected[0].start;
		let end = selected[selected.length - 1].end;
		for (const [os, cs, ce, oe] of this.formats) {
			if (cs >= start) {
				start = Math.min(start, os);
			}
			if (ce <= end) {
				end = Math.max(end, oe);
			}
		}
		return {
			text: selected.map(({ start: s, end: e }) => this.text.slice(s, e)).join("\n"),
			start,
			end,
			complete: false,
		};
	}

	private resolveRanges(ranges: readonly SourceRange[]): SourceRange[] {
		const bridged: SourceRange[] = [];
		for (const range of mergeRanges(ranges)) {
			const prev = bridged.at(-1);
			const gapHasContent =
				prev !== undefined &&
				this.contentRanges.some(
					(c) =>
						c.start < range.start &&
						c.end > prev.end &&
						this.text.slice(Math.max(c.start, prev.end), Math.min(c.end, range.start)).trim() !== "",
				);
			if (prev !== undefined && !gapHasContent) {
				prev.end = range.end;
			} else {
				bridged.push({ ...range });
			}
		}
		let selected = bridged;
		for (const [start, cs, ce, end] of this.formats) {
			if (selected.some((r) => r.start <= cs && r.end >= ce)) {
				selected = mergeRanges([...selected, { start, end }]);
			}
		}
		return selected;
	}
}

/** Read the selected terminal cells without styles, private source markers, or image placeholders. */
export function displayedSelectionLine(line: string, start: number, end: number): string {
	return stripKittyUnicodePlaceholders(
		stripTerminalSequences(sliceByColumn(line, start, Math.max(0, end - start), true)),
	);
}

class RowCopySession {
	readonly tracker = new SelectionSourceTracker();
	readonly active = new Set<number>();
	fallback = "";
	mappedRow = false;
	rowDoc: SelectionDocument | undefined;
	mixedDocs = false;
	private readonly copyState: SelectionCopyState;

	constructor(copyState: SelectionCopyState) {
		this.copyState = copyState;
	}

	collect(text: string, from: number, to: number): void {
		const run = this.tracker.run;
		const src = run === undefined ? undefined : this.copyState.lookup(run.id);
		this.mappedRow = this.mappedRow || src !== undefined;
		if (to <= from) {
			return;
		}
		if (src === undefined || run === undefined) {
			this.fallback += this.active.size === 0 ? text.slice(from, to) : "";
			return;
		}
		this.recordSourceRun(run, src, from, to);
	}

	private recordSourceRun(
		run: NonNullable<SelectionSourceTracker["run"]>,
		src: SelectedSource,
		from: number,
		to: number,
	): void {
		this.mixedDocs = this.mixedDocs || (this.rowDoc !== undefined && this.rowDoc !== src.source.document);
		this.rowDoc = src.source.document;
		if (run.kind === "generated") {
			this.recordGenerated(run, src);
			return;
		}
		const start = run.kind === "identity" ? run.offset + from : run.start;
		const end = run.kind === "identity" ? run.offset + to : run.end;
		this.copyState.recordRange(src, start, end);
	}

	private recordGenerated(run: SourceRange, src: SelectedSource): void {
		if (run.start === run.end) {
			this.copyState.selectedPrefix = true;
		} else {
			this.copyState.generated.set(run, src);
		}
	}

	applyAnsi(code: string): void {
		const def = /^\x1b]pi:sd;(\d+)\x07$/.exec(code);
		if (def) {
			this.copyState.sources.delete(Number(def[1]));
		}
		const scope = /^\x1b]pi:sc;(\d+)\x07$/.exec(code);
		const end = /^\x1b]pi:sz;(\d+)\x07$/.exec(code);
		if (scope) {
			this.enterScope(Number(scope[1]));
		} else if (end) {
			this.active.delete(Number(end[1]));
		}
		this.tracker.process(code);
	}

	private enterScope(id: number): void {
		const selected = this.copyState.lookup(id);
		if (selected === undefined) {
			return;
		}
		this.active.add(id);
		this.mappedRow = true;
		if (selected.source.text.trim() === "" && !this.copyState.parts.includes(selected)) {
			this.copyState.parts.push(selected);
		}
	}

	scanChunk(chunk: string, startCol: number, columns: SelectionColumns): number {
		if (isPrintableAscii(chunk)) {
			const from = Math.max(0, Math.ceil(columns.start - startCol));
			const to = Math.min(chunk.length, Math.floor(columns.end - startCol));
			this.collect(chunk, from, to);
			this.tracker.advance(chunk.length);
			return chunk.length;
		}
		let width = 0;
		for (const { segment } of getGraphemeSegmenter().segment(chunk)) {
			const w = visibleWidth(segment);
			const inRange = startCol + width >= columns.start && startCol + width + w <= columns.end;
			this.collect(segment, 0, inRange ? segment.length : 0);
			this.tracker.advance(segment.length);
			width += w;
		}
		return width;
	}
}

class SelectionCopyState {
	readonly sources = new Map<number, SelectedSource>();
	readonly parts: Array<SelectedSource | string> = [];
	readonly generated = new Map<SourceRange, SelectedSource>();
	selectedPrefix = false;

	lookup(id: number): SelectedSource | undefined {
		const existing = this.sources.get(id);
		if (existing !== undefined) {
			return existing;
		}
		const source = sourceRecords.get(id)?.deref();
		if (source === undefined) {
			return undefined;
		}
		const created: SelectedSource = { source, ranges: [] };
		this.sources.set(id, created);
		return created;
	}

	recordRange(selected: SelectedSource, start: number, end: number): void {
		if (selected.ranges.length === 0) {
			this.parts.push(selected);
		}
		const prev = selected.ranges.at(-1);
		if (prev !== undefined && start <= prev.end && end >= prev.start) {
			prev.start = Math.min(prev.start, start);
			prev.end = Math.max(prev.end, end);
		} else {
			selected.ranges.push({ start, end });
		}
	}

	processRow(line: string, columns: SelectionColumns): boolean {
		const row = new RowCopySession(this);
		let col = 0;
		for (let i = 0; i < line.length; ) {
			const ansi = extractAnsiCode(line, i);
			if (ansi) {
				row.applyAnsi(ansi.code);
				i += ansi.length;
				continue;
			}
			const nextEsc = line.indexOf("\x1b", i);
			const textEnd = nextEsc < 0 ? line.length : Math.max(i + 1, nextEsc);
			col += row.scanChunk(line.slice(i, textEnd), col, columns);
			i = textEnd;
		}
		const clean = stripKittyUnicodePlaceholders(row.fallback);
		if (row.mixedDocs || (row.rowDoc !== undefined && clean.trim() !== "")) {
			return false;
		}
		if (!row.mappedRow || clean.trim() !== "") {
			this.parts.push(`${clean.trimEnd()}\n`);
		}
		return true;
	}
}

function joinDocumentGroup(
	parts: readonly (SelectedSource | string)[],
	start: number,
): [SelectionDocument, SelectedSource[], number] {
	const first = parts[start];
	if (typeof first === "string") {
		throw new Error("Expected selected source");
	}
	const doc = first.source.document;
	const group = [first];
	let end = start;
	while (end + 1 < parts.length) {
		const next = parts[end + 1];
		if (typeof next === "string" || next.source.document !== doc) {
			break;
		}
		group.push(next);
		end++;
	}
	return [doc, group, end];
}

function joinCopyParts(parts: readonly (SelectedSource | string)[]): string {
	let text = "";
	let prevDoc: SelectionDocument | undefined;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (typeof part === "string") {
			text += prevDoc !== undefined && text !== "" && !text.endsWith("\n") ? "\n" : "";
			text += i === parts.length - 1 ? part.slice(0, -1) : part;
			prevDoc = undefined;
			continue;
		}
		const [doc, group, end] = joinDocumentGroup(parts, i);
		text += prevDoc !== undefined && prevDoc !== doc && !text.endsWith("\n") ? "\n" : "";
		text += copyDocumentSelection(doc, group);
		prevDoc = doc;
		i = end;
	}
	return text;
}

/** Extract source ranges; components without source annotations keep terminal-cell copying. */
export function copySelectionSource(lines: readonly string[], selection: readonly SelectionColumns[]): string {
	const state = new SelectionCopyState();
	const displayedText = () =>
		selection.map(({ row, start, end }) => displayedSelectionLine(lines[row] ?? "", start, end).trimEnd()).join("\n");
	for (const columns of selection) {
		if (!state.processRow(lines[columns.row] ?? "", columns)) {
			return displayedText();
		}
	}
	for (const [range, selected] of state.generated) {
		if (!selected.source.covers(selected.ranges, range)) {
			return displayedText();
		}
	}
	const text = joinCopyParts(state.parts);
	if (text.trim() !== "" || state.selectedPrefix) {
		return text;
	}
	const displayed = displayedText();
	return displayed.trim() !== "" ? displayed : text;
}

function copyDocumentSelection(document: SelectionDocument, parts: readonly SelectedSource[]): string {
	const selected = new Map(parts.map((part) => [part.source, part.source.select(part.ranges)]));
	if (
		parts.some((part) => part.ranges.length > 0) &&
		document.sources.every((source) => (selected.get(source) ?? source.select([])).complete)
	) {
		return document.text;
	}
	let text = "";
	let previousEnd: number | undefined;
	for (const [source, sel] of selected) {
		if (previousEnd !== undefined) {
			text += document.text.slice(previousEnd, source.offset + sel.start);
		}
		text += sel.text;
		previousEnd = source.offset + sel.end;
	}
	return text;
}

function mergeRanges(ranges: readonly SourceRange[]): SourceRange[] {
	const result: SourceRange[] = [];
	for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
		const prev = result.at(-1);
		if (prev !== undefined && range.start <= prev.end) {
			prev.end = Math.max(prev.end, range.end);
		} else {
			result.push({ ...range });
		}
	}
	return result;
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

function stripAnsiSourceText(source: SourceText): SourceText {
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
