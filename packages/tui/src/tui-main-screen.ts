import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { flushPendingImageEncodings, hasPendingImageEncodings } from "./image-encoding.ts";
import { type CachedKittyImage, deleteKittyUnicodeImages, prepareKittyUnicodeUploads } from "./kitty-unicode.ts";
import { stripSelectionMetadata } from "./selection-markers.ts";
import {
	deleteKittyImage,
	getCapabilities,
	getImagePlacementRows,
	getMaxImageRows,
	isImageLine,
	isSixelImageLine,
	type TerminalCapabilities,
} from "./terminal-image.ts";
import { getRenderedChildLines, SEGMENT_RESET, type TUI, TuiBase, type TuiStopOptions } from "./tui.ts";
import { visibleWidth } from "./utils.ts";

/** OSC 133 prompt markers at the start of a rendered line. Fullscreen uses them for prompt navigation. */
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

const KITTY_SEQUENCE_PREFIX = "\x1b_G";
const MAX_RENDER_WRITE_CHARS = 1024 * 1024;

/**
 * Streams terminal output in 1 MiB chunks so a full render never forms one string large enough to exceed V8's limit.
 *
 * `append()` fills the current chunk and flushes it when full. Oversized input is split at chunk boundaries, preserving
 * surrogate pairs so each write remains valid UTF-16. Callers append synchronized-output begin/end sequences themselves;
 * the final `flush()` writes any remainder, including the end sequence.
 */
class BoundedTerminalWriter {
	private buffer = "";
	private writtenChars = 0;
	private readonly write: (data: string) => void;

	constructor(write: (data: string) => void) {
		this.write = write;
	}

	/**
	 * Append terminal data, flushing full chunks as needed. Callers must call `flush()` after the final append.
	 * @param value Terminal data to write in order; oversized values are split without splitting surrogate pairs.
	 */
	append(value: string): void {
		let offset = 0;
		while (offset < value.length) {
			const capacity = MAX_RENDER_WRITE_CHARS - this.buffer.length;
			if (capacity === 0) {
				this.flush();
				continue;
			}

			let end = Math.min(value.length, offset + capacity);
			if (
				end < value.length &&
				value.charCodeAt(end - 1) >= 0xd800 &&
				value.charCodeAt(end - 1) <= 0xdbff &&
				value.charCodeAt(end) >= 0xdc00 &&
				value.charCodeAt(end) <= 0xdfff
			) {
				end--;
			}
			if (end === offset) {
				this.flush();
				continue;
			}

			this.buffer += value.slice(offset, end);
			offset = end;
			if (this.buffer.length === MAX_RENDER_WRITE_CHARS) {
				this.flush();
			}
		}
	}

	/** Write the current chunk, if any, and retain only its character count for debug output. */
	flush(): void {
		if (!this.buffer) return;
		this.write(this.buffer);
		this.writtenChars += this.buffer.length;
		this.buffer = "";
	}

	get length(): number {
		return this.writtenChars + this.buffer.length;
	}

	get hasFlushed(): boolean {
		return this.writtenChars > 0;
	}
}

interface KittyImageHeader {
	ids: number[];
	rows: number;
}

function parseKittyImageHeader(line: string): KittyImageHeader | undefined {
	const sequenceStart = line.indexOf(KITTY_SEQUENCE_PREFIX);
	if (sequenceStart === -1) return undefined;
	const paramsStart = sequenceStart + KITTY_SEQUENCE_PREFIX.length;
	const paramsEnd = line.indexOf(";", paramsStart);
	if (paramsEnd === -1) return undefined;

	const ids: number[] = [];
	let rows = 1;
	for (const param of line.slice(paramsStart, paramsEnd).split(",")) {
		const [key, value] = param.split("=", 2);
		if (value === undefined) continue;
		const numberValue = Number(value);
		if (!Number.isInteger(numberValue) || numberValue <= 0 || numberValue > 0xffffffff) continue;
		if (key === "i") ids.push(numberValue);
		else if (key === "r") rows = numberValue;
	}
	return { ids, rows };
}

function extractKittyImageIds(line: string): number[] {
	return parseKittyImageHeader(line)?.ids ?? [];
}

function extractKittyImageRows(line: string): number {
	return parseKittyImageHeader(line)?.rows ?? 1;
}

function isTermuxSession(): boolean {
	return Boolean(process.env.TERMUX_VERSION);
}

// Stands for a row whose terminal content is unknown: no rendered line equals it, so the next frame redraws the row.
const REDRAW_LINE = "\x1b_pi:redraw\x07";

function firstUnprintedRow(printed: readonly string[], lines: readonly string[]): number {
	let row = 0;
	while (row < lines.length && printed[row] === lines[row]) row++;
	return row;
}

/** The lines of a frame, ready for the terminal except for the SEGMENT_RESET written after each text line. */
interface PreparedFrame {
	/** Component output the lines were made from. */
	rawLines: readonly string[];
	lines: string[];
	/** Rows below this index were made from their component line alone; prepareFrame() may reuse them. */
	pureRows: number;
	/** Rows whose line may hold a Kitty image. */
	kittyRows: Set<number>;
	cursorPos: { row: number; col: number } | null;
}

export interface TuiMainScreenRenderState {
	previousLines: string[];
	previousWidth: number;
	previousHeight: number;
	cursorRow: number;
	hardwareCursorRow: number;
	maxLinesRendered: number;
	previousViewportTop: number;
}

/** TUI implementation that renders into the terminal's main screen and scrollback. */
export class TuiMainScreen extends TuiBase implements TUI {
	readonly mode = "regular" as const;
	private previousLines: string[] = [];
	// The frame `previousLines` was made from; prepareFrame() reuses its rows.
	private previousRawLines: readonly string[] = [];
	private previousPureRows = 0;
	private previousKittyRows: ReadonlySet<number> = new Set();
	private previousKittyImageIds = new Set<number>();
	private readonly uploadedKittyUnicodeImages = new Map<number, CachedKittyImage>();
	private previousWidth = 0;
	private previousHeight = 0;
	private cursorRow = 0;
	private hardwareCursorRow = 0;
	private maxLinesRendered = 0;
	private previousViewportTop = 0;
	private printedTranscript?: TuiMainScreenRenderState;
	private deferOutputForImages = false;

	/** Print the exit transcript, waiting only if its actual render starts asynchronous image work. */
	async renderFinalTranscript(): Promise<void> {
		this.deferOutputForImages = true;
		try {
			// A resize while encoding can make the result obsolete before the next render.
			for (let pass = 0; pass < 4; pass++) {
				this.renderNow();
				if (!hasPendingImageEncodings()) return;
				await flushPendingImageEncodings();
			}
		} finally {
			this.deferOutputForImages = false;
		}
		this.renderNow();
	}

	captureRenderState(): TuiMainScreenRenderState {
		return {
			previousLines: [...this.previousLines],
			previousWidth: this.previousWidth,
			previousHeight: this.previousHeight,
			cursorRow: this.cursorRow,
			hardwareCursorRow: this.hardwareCursorRow,
			maxLinesRendered: this.maxLinesRendered,
			previousViewportTop: this.previousViewportTop,
		};
	}

	restoreRenderState(state: TuiMainScreenRenderState): void {
		this.printedTranscript = undefined;
		this.previousLines = state.previousLines.map((line) => (isImageLine(line) ? REDRAW_LINE : line));
		this.previousRawLines = [];
		this.previousPureRows = 0;
		this.previousKittyRows = new Set();
		this.previousKittyImageIds = new Set();
		this.previousWidth = state.previousWidth;
		this.previousHeight = state.previousHeight;
		this.cursorRow = state.cursorRow;
		this.hardwareCursorRow = state.hardwareCursorRow;
		this.maxLinesRendered = state.maxLinesRendered;
		this.previousViewportTop = state.previousViewportTop;
	}

	/** @internal The editor left these rows in shell history. Never erase them to replay a changed frame. */
	restorePrintedTranscript(state: TuiMainScreenRenderState): void {
		this.restoreRenderState(state);
		this.printedTranscript = state;
	}

	protected override onCapabilitiesChanged(capabilities: TerminalCapabilities): void {
		this.uploadedKittyUnicodeImages.clear();
		super.onCapabilitiesChanged(capabilities);
	}

	protected override resetRenderState(): void {
		this.previousLines = [];
		this.previousRawLines = [];
		this.previousPureRows = 0;
		this.previousKittyRows = new Set();
		this.previousWidth = -1;
		this.previousHeight = -1;
		this.cursorRow = 0;
		this.hardwareCursorRow = 0;
		this.maxLinesRendered = 0;
		this.previousViewportTop = 0;
	}

	protected override beforeTerminalStop(options: TuiStopOptions): void {
		// The main screen's scrollback still references these uploads after Pi exits.
		this.uploadedKittyUnicodeImages.clear();
		if (options.preserveScreen || this.previousLines.length === 0) return;
		this.terminal.write(" ");
		const targetRow = this.previousLines.length;
		const lineDiff = targetRow - this.hardwareCursorRow;
		if (lineDiff > 0) this.terminal.write(`\x1b[${lineDiff}B`);
		else if (lineDiff < 0) this.terminal.write(`\x1b[${-lineDiff}A`);
		this.terminal.write("\r\n");
		// The cursor has left the frame the render state describes, so the first frame after start() redraws the screen.
		this.resetRenderState();
	}

	private clearKittyUnicodeImages(): string {
		if (this.uploadedKittyUnicodeImages.size === 0) return "";
		const deletions = deleteKittyUnicodeImages(
			this.uploadedKittyUnicodeImages.keys(),
			getCapabilities().tmuxPassthrough === true,
		);
		this.uploadedKittyUnicodeImages.clear();
		return deletions;
	}

	private updateKittyUnicodeImages(lines: string[]): string {
		if (!getCapabilities().kittyPlaceholders && this.uploadedKittyUnicodeImages.size === 0) return "";
		const visible = new Set<number>();
		let commands = prepareKittyUnicodeUploads(lines, this.uploadedKittyUnicodeImages, visible);
		const removedIds: number[] = [];
		for (const id of this.uploadedKittyUnicodeImages.keys()) {
			if (!visible.has(id)) {
				removedIds.push(id);
				this.uploadedKittyUnicodeImages.delete(id);
			}
		}
		if (removedIds.length > 0) {
			commands += deleteKittyUnicodeImages(removedIds, getCapabilities().tmuxPassthrough === true);
		}
		return commands;
	}

	/**
	 * Render the components and make their lines ready for the terminal.
	 *
	 * Rows above the bottom screen depend only on their component line: overlays and the hardware
	 * cursor work on the bottom screen. The exceptions, images an overlay hides and a change of the
	 * hardware cursor setting, are handled below and in setShowHardwareCursor(). Components return the
	 * same string objects while their output is unchanged, so a row above the screen whose line is the
	 * same object as last frame takes last frame's result. A frame of a long transcript then does real
	 * work only for changed lines and the bottom screen, and the diff compares the reused rows by identity.
	 *
	 * The SEGMENT_RESET ending each text line is written with it, not stored: most lines then need
	 * no change and are kept as the components' own strings instead of a second copy.
	 */
	private prepareFrame(width: number, height: number): PreparedFrame {
		const rawLines = this.render(width);
		let pureRows = Math.max(0, rawLines.length - height);
		const reuseEnd = Math.min(this.previousPureRows, pureRows);
		let lines = new Array<string>(rawLines.length);
		const kittyRows = new Set<number>();
		for (let i = 0; i < rawLines.length; i++) {
			const raw = rawLines[i]!;
			if (i < reuseEnd && raw === this.previousRawLines[i]) {
				lines[i] = this.previousLines[i]!;
				if (this.previousKittyRows.has(i)) kittyRows.add(i);
				continue;
			}
			// Resolve fake cursors before compositing so overlays and line slicing see plain SGR codes.
			// Drop OSC 133 markers: the terminal reads 133;A as a new shell prompt, which ends program status (OSC 7501).
			lines[i] = this.resolveFakeCursor(raw.replace(OSC133_ZONE_PREFIX, ""));
			if (i < pureRows) lines[i] = this.prepareLine(lines[i]!, i, kittyRows);
		}

		// Composite overlays into the rendered lines (before differential compare)
		if (this.hasOverlayEntries) {
			const composited = this.compositeOverlays(lines, width, height);
			// An overlay hides the images that reach into it, also those whose line is above the screen. Such a
			// row is not pure this frame: prepare it again below (preparing is idempotent), so it is not reused.
			for (let i = Math.max(0, pureRows - getMaxImageRows()); i < pureRows; i++) {
				if (composited[i] !== lines[i]) {
					pureRows = i;
					break;
				}
			}
			lines = composited;
		}

		// Extract cursor position before preparing the lines, which drops the markers
		const cursorPos = this.extractCursorPosition(lines, height);

		for (let i = pureRows; i < lines.length; i++) lines[i] = this.prepareLine(lines[i]!, i, kittyRows);
		return { rawLines, lines, pureRows, kittyRows, cursorPos };
	}

	/** Prepare one line and note its row in `kittyRows` if it may hold a top-anchored Kitty or Sixel image. */
	private prepareLine(line: string, row: number, kittyRows: Set<number>): string {
		const cleaned = stripSelectionMetadata(line);
		if (!isImageLine(cleaned)) return this.prepareTextLine(cleaned);
		if (cleaned.includes(KITTY_SEQUENCE_PREFIX) || isSixelImageLine(cleaned)) kittyRows.add(row);
		return cleaned;
	}

	/** The hardware cursor setting changes how fake cursors resolve, so no row's last result stays valid. */
	override setShowHardwareCursor(enabled: boolean): void {
		if (enabled !== this.getShowHardwareCursor()) this.previousPureRows = 0;
		super.setShowHardwareCursor(enabled);
	}

	/** Keep a frame's lines as the terminal's content, for the next frame's diff and reuse. */
	private commitFrame(frame: PreparedFrame): void {
		this.previousLines = frame.lines;
		this.previousRawLines = frame.rawLines;
		this.previousPureRows = frame.pureRows;
		this.previousKittyRows = frame.kittyRows;
		this.previousKittyImageIds = this.collectKittyImageIds(frame.lines, frame.kittyRows);
	}

	private collectKittyImageIds(lines: string[], kittyRows: ReadonlySet<number>): Set<number> {
		const ids = new Set<number>();
		for (const row of kittyRows) {
			for (const id of extractKittyImageIds(lines[row]!)) {
				ids.add(id);
			}
		}
		return ids;
	}

	private deleteKittyImages(ids: Iterable<number>): string {
		let buffer = "";
		for (const id of ids) {
			buffer += deleteKittyImage(id);
		}
		return buffer;
	}

	private getTopAnchoredImageReservedRows(lines: string[], index: number, maxIndex = lines.length - 1): number {
		const line = lines[index] ?? "";
		const isSixel = isSixelImageLine(line);
		const rows = isSixel ? (getImagePlacementRows(line) ?? 1) : extractKittyImageRows(line);
		if (rows <= 1) return 1;

		const maxRows = Math.min(rows, maxIndex - index + 1, lines.length - index);
		let reservedRows = 1;
		while (reservedRows < maxRows) {
			const nextLine = lines[index + reservedRows] ?? "";
			// Sixel reservation rows inside a Box or HStack carry space/background padding or sibling text,
			// so treat every non-image row in the Sixel block as covered and draw the Sixel sequence last.
			if (isImageLine(nextLine) || (!isSixel && visibleWidth(nextLine) > 0)) break;
			reservedRows++;
		}
		return reservedRows;
	}

	private expandChangedRangeForTopAnchoredImages(
		firstChanged: number,
		lastChanged: number,
		newLines: string[],
		newKittyRows: ReadonlySet<number>,
	): { firstChanged: number; lastChanged: number } {
		let expandedFirstChanged = firstChanged;
		let expandedLastChanged = lastChanged;
		const expandForLines = (lines: string[], imageRows: ReadonlySet<number>): void => {
			for (const i of imageRows) {
				const line = lines[i] ?? "";
				if (extractKittyImageIds(line).length === 0 && !isSixelImageLine(line)) continue;
				const blockEnd = i + this.getTopAnchoredImageReservedRows(lines, i) - 1;
				if (i >= firstChanged || (i <= lastChanged && blockEnd >= firstChanged)) {
					expandedFirstChanged = Math.min(expandedFirstChanged, i);
					expandedLastChanged = Math.max(expandedLastChanged, blockEnd);
				}
			}
		};

		expandForLines(this.previousLines, this.previousKittyRows);
		expandForLines(newLines, newKittyRows);
		return { firstChanged: expandedFirstChanged, lastChanged: expandedLastChanged };
	}

	private deleteChangedKittyImages(firstChanged: number, lastChanged: number): string {
		if (firstChanged < 0 || lastChanged < firstChanged) return "";

		const ids = new Set<number>();
		const maxLine = Math.min(lastChanged, this.previousLines.length - 1);
		for (let i = firstChanged; i <= maxLine; i++) {
			for (const id of extractKittyImageIds(this.previousLines[i] ?? "")) {
				ids.add(id);
			}
		}

		return this.deleteKittyImages(ids);
	}

	protected doRender(): void {
		if (this.stopped) return;
		this.contentChanged = false;
		this.dirtyComponents = undefined;
		const width = this.terminal.columns;
		const height = this.terminal.rows;
		const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width;
		const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height;
		const previousBufferLength = this.previousHeight > 0 ? this.previousViewportTop + this.previousHeight : height;
		let prevViewportTop = heightChanged ? Math.max(0, previousBufferLength - height) : this.previousViewportTop;
		let viewportTop = prevViewportTop;
		let hardwareCursorRow = this.hardwareCursorRow;
		const computeLineDiff = (targetRow: number): number => {
			const currentScreenRow = hardwareCursorRow - prevViewportTop;
			const targetScreenRow = targetRow - viewportTop;
			return targetScreenRow - currentScreenRow;
		};

		const printed = this.printedTranscript;
		// Compare at the printed width, then use the same text anchor as a resized scroll view.
		// Comparing wrapped rows directly would replay everything after the first rewrapped paragraph.
		const prior =
			printed && printed.previousWidth !== width
				? this.prepareFrame(printed.previousWidth, printed.previousHeight).lines
				: undefined;
		const first = printed && prior ? firstUnprintedRow(printed.previousLines, prior) : undefined;
		const anchor = first === undefined ? undefined : getRenderedChildLines(this)?.anchorAt(first);
		const frame = this.prepareFrame(width, height);
		if (this.deferOutputForImages && hasPendingImageEncodings()) return;
		this.printedTranscript = undefined;
		const { lines: newLines, cursorPos } = frame;

		// Helper to clear scrollback and viewport and render all new lines
		const fullRender = (clear: boolean): void => {
			this.fullRedrawCount += 1;
			const output = new BoundedTerminalWriter((data) => this.terminal.write(data));
			output.append("\x1b[?2026h"); // Begin synchronized output
			let start = 0;
			if (clear && printed) {
				// Rows above the viewport cannot be rewritten without erasing unrelated shell output.
				// Keep what the terminal already shows and append from the first changed row.
				if (anchor) start = getRenderedChildLines(this)?.rowOf(anchor) ?? 0;
				else if (prior && first === prior.length) start = newLines.length;
				else start = firstUnprintedRow(printed.previousLines, newLines);
				output.append("\r");
			} else if (clear) {
				output.append(this.deleteKittyImages(this.previousKittyImageIds));
				output.append(this.clearKittyUnicodeImages());
				output.append("\x1b[2J\x1b[H\x1b[3J"); // Clear screen, home, then clear scrollback
			}
			output.append(this.updateKittyUnicodeImages(newLines));
			for (let i = start; i < newLines.length; i++) {
				if (i > start) output.append("\r\n");
				const line = newLines[i];
				const isImage = isImageLine(line);
				const isSixel = isImage && isSixelImageLine(line);
				const imageReservedRows = isImage ? this.getTopAnchoredImageReservedRows(newLines, i) : 1;
				if (imageReservedRows > 1 && imageReservedRows <= height) {
					for (let row = 1; row < imageReservedRows; row++) {
						const rowLine = newLines[i + row] ?? "";
						output.append(isSixel && visibleWidth(rowLine) > 0 ? `\r\n${rowLine}${SEGMENT_RESET}\r` : "\r\n");
					}
					output.append(`\x1b[${imageReservedRows - 1}A`);
					output.append(isSixel ? `\x1b7${line}\x1b8` : line);
					output.append(`\x1b[${imageReservedRows - 1}B`);
					i += imageReservedRows - 1;
					continue;
				}
				if (isSixel && imageReservedRows > height) {
					const predrawRows = Math.max(1, height);
					for (let row = 1; row < predrawRows; row++) {
						const rowLine = newLines[i + row] ?? "";
						output.append(visibleWidth(rowLine) > 0 ? `\r\n${rowLine}${SEGMENT_RESET}\r` : "\r\n");
					}
					if (predrawRows > 1) output.append(`\x1b[${predrawRows - 1}A`);
					output.append(`\x1b7${line}\x1b8`);
					if (predrawRows > 1) output.append(`\x1b[${predrawRows - 1}B`);
					for (let row = predrawRows; row < imageReservedRows; row++) {
						output.append("\r\n");
					}
					i += imageReservedRows - 1;
					continue;
				}
				output.append(isSixel ? `\x1b7${line}\x1b8` : line);
				if (!isImage) output.append(SEGMENT_RESET);
			}
			output.append("\x1b[?2026l"); // End synchronized output
			output.flush();
			this.cursorRow = Math.max(0, newLines.length - 1);
			this.hardwareCursorRow = this.cursorRow;
			// Reset max lines when clearing, otherwise track growth
			if (clear) {
				this.maxLinesRendered = newLines.length;
			} else {
				this.maxLinesRendered = Math.max(this.maxLinesRendered, newLines.length);
			}
			const bufferLength = Math.max(height, newLines.length);
			this.previousViewportTop = Math.max(0, bufferLength - height);
			this.positionHardwareCursor(cursorPos, newLines.length);
			this.commitFrame(frame);
			this.previousWidth = width;
			this.previousHeight = height;
		};

		const redrawLogDirectory = process.env.PI_TUI_DEBUG_REDRAW === "1" ? this.logDirectory : undefined;
		const logRedraw = (reason: string): void => {
			if (redrawLogDirectory === undefined) return;
			const logPath = path.join(redrawLogDirectory, "pi-tui-debug.log");
			const msg = `[${new Date().toISOString()}] fullRender: ${reason} (prev=${this.previousLines.length}, new=${newLines.length}, height=${height})\n`;
			fs.mkdirSync(path.dirname(logPath), { recursive: true });
			fs.appendFileSync(logPath, msg);
		};

		// First render - just output everything without clearing (assumes clean screen)
		if (this.previousLines.length === 0 && !widthChanged && !heightChanged) {
			logRedraw("first render");
			fullRender(false);
			return;
		}

		// Width changes always need a full re-render because wrapping changes.
		if (widthChanged) {
			logRedraw(`terminal width changed (${this.previousWidth} -> ${width})`);
			fullRender(true);
			return;
		}

		// Height changes normally need a full re-render to keep the visible viewport aligned,
		// but Termux changes height when the software keyboard shows or hides.
		// In that environment, a full redraw causes the entire history to replay on every toggle.
		if (heightChanged && !isTermuxSession()) {
			logRedraw(`terminal height changed (${this.previousHeight} -> ${height})`);
			fullRender(true);
			return;
		}

		// Content shrunk below the working area and no overlays - re-render to clear empty rows
		// (overlays need the padding, so only do this when no overlays are active)
		// Configurable via setClearOnShrink()
		if (this.getClearOnShrink() && newLines.length < this.maxLinesRendered && !this.hasOverlayEntries) {
			logRedraw(`clearOnShrink (maxLinesRendered=${this.maxLinesRendered})`);
			fullRender(true);
			return;
		}

		// Find first and last changed lines
		let firstChanged = -1;
		let lastChanged = -1;
		const maxLines = Math.max(newLines.length, this.previousLines.length);
		for (let i = 0; i < maxLines; i++) {
			// A missing row differs from every line, also from an empty one, so added and removed rows count as changed.
			const oldLine = i < this.previousLines.length ? this.previousLines[i] : undefined;
			const newLine = i < newLines.length ? newLines[i] : undefined;

			if (oldLine !== newLine) {
				if (firstChanged === -1) {
					firstChanged = i;
				}
				lastChanged = i;
			}
		}
		const appendedLines = newLines.length > this.previousLines.length;
		if (firstChanged !== -1) {
			const expandedRange = this.expandChangedRangeForTopAnchoredImages(
				firstChanged,
				lastChanged,
				newLines,
				frame.kittyRows,
			);
			firstChanged = expandedRange.firstChanged;
			lastChanged = expandedRange.lastChanged;
		}
		const appendStart = appendedLines && firstChanged === this.previousLines.length && firstChanged > 0;

		// No changes - but still need to update hardware cursor position if it moved
		if (firstChanged === -1) {
			// Replacing the PNG for an existing ID need not change any of its text cells.
			const commands = this.updateKittyUnicodeImages(newLines);
			if (commands) this.terminal.write(commands);
			this.positionHardwareCursor(cursorPos, newLines.length);
			// Same content, but rows made again this frame are new string objects: keep them for the next frame's reuse.
			this.commitFrame(frame);
			this.previousViewportTop = prevViewportTop;
			this.previousHeight = height;
			return;
		}

		// All changes are in deleted lines (nothing to render, just clear)
		if (firstChanged >= newLines.length) {
			if (this.previousLines.length > newLines.length) {
				const output = new BoundedTerminalWriter((data) => this.terminal.write(data));
				output.append("\x1b[?2026h");
				output.append(this.deleteChangedKittyImages(firstChanged, lastChanged));
				// Move to end of new content (clamp to 0 for empty content)
				const targetRow = Math.max(0, newLines.length - 1);
				if (targetRow < prevViewportTop) {
					logRedraw(`deleted lines moved viewport up (${targetRow} < ${prevViewportTop})`);
					fullRender(true);
					return;
				}
				const lineDiff = computeLineDiff(targetRow);
				if (lineDiff > 0) output.append(`\x1b[${lineDiff}B`);
				else if (lineDiff < 0) output.append(`\x1b[${-lineDiff}A`);
				output.append("\r");
				// Clear extra lines without scrolling
				const extraLines = this.previousLines.length - newLines.length;
				if (extraLines > height) {
					logRedraw(`extraLines > height (${extraLines} > ${height})`);
					fullRender(true);
					return;
				}
				const clearStartOffset = newLines.length === 0 ? 0 : 1;
				if (extraLines > 0 && clearStartOffset > 0) {
					output.append(`\x1b[${clearStartOffset}B`);
				}
				for (let i = 0; i < extraLines; i++) {
					output.append("\r\x1b[2K");
					if (i < extraLines - 1) output.append("\x1b[1B");
				}
				const moveBack = Math.max(0, extraLines - 1 + clearStartOffset);
				if (moveBack > 0) {
					output.append(`\x1b[${moveBack}A`);
				}
				output.append(this.updateKittyUnicodeImages(newLines));
				output.append("\x1b[?2026l");
				output.flush();
				this.cursorRow = targetRow;
				this.hardwareCursorRow = targetRow;
			}
			this.positionHardwareCursor(cursorPos, newLines.length);
			this.commitFrame(frame);
			this.previousWidth = width;
			this.previousHeight = height;
			this.previousViewportTop = prevViewportTop;
			return;
		}

		// Differential rendering can only touch what was actually visible.
		// If the first changed line is above the previous viewport, we need a full redraw.
		if (firstChanged < prevViewportTop) {
			logRedraw(`firstChanged < viewportTop (${firstChanged} < ${prevViewportTop})`);
			fullRender(true);
			return;
		}

		const prevViewportBottom = prevViewportTop + height - 1;
		const moveTargetRow = appendStart ? firstChanged - 1 : firstChanged;
		const scroll = Math.max(0, moveTargetRow - prevViewportBottom);
		let moveToBottom = 0;
		if (scroll > 0) {
			const currentScreenRow = Math.max(0, Math.min(height - 1, hardwareCursorRow - prevViewportTop));
			moveToBottom = height - 1 - currentScreenRow;
			prevViewportTop += scroll;
			viewportTop += scroll;
			hardwareCursorRow = moveTargetRow;
		}

		// Decide whether the differential frame fits before any write or Kitty cache change.
		const renderEnd = Math.min(lastChanged, newLines.length - 1);
		let imageRows: Map<number, number> | undefined;
		if (frame.kittyRows.size > 0) {
			for (let i = firstChanged; i <= renderEnd; i++) {
				if (!frame.kittyRows.has(i)) continue;
				const reservedRows = this.getTopAnchoredImageReservedRows(newLines, i, renderEnd);
				if (reservedRows <= 1) continue;
				// Kitty can scroll while reserving rows at the bottom; Sixel keeps its full-redraw path.
				const imageStartScreenRow = i - viewportTop;
				if (
					reservedRows > height ||
					(isSixelImageLine(newLines[i]!) &&
						(imageStartScreenRow < 0 || imageStartScreenRow + reservedRows > height))
				) {
					logRedraw(`image pre-clear would not fit (${imageStartScreenRow} + ${reservedRows} > ${height})`);
					fullRender(true);
					return;
				}
				imageRows ??= new Map();
				imageRows.set(i, reservedRows);
				i += reservedRows - 1;
			}
		}

		// Keep updates wrapped in synchronized output while writing bounded chunks.
		const output = new BoundedTerminalWriter((data) => this.terminal.write(data));
		output.append("\x1b[?2026h"); // Begin synchronized output
		output.append(this.deleteChangedKittyImages(firstChanged, lastChanged));
		output.append(this.updateKittyUnicodeImages(newLines));
		if (moveToBottom > 0) output.append(`\x1b[${moveToBottom}B`);
		if (scroll > 0) output.append("\r\n".repeat(scroll));

		// Move cursor to first changed line (use hardwareCursorRow for actual position)
		const lineDiff = computeLineDiff(moveTargetRow);
		if (lineDiff > 0) {
			output.append(`\x1b[${lineDiff}B`); // Move down
		} else if (lineDiff < 0) {
			output.append(`\x1b[${-lineDiff}A`); // Move up
		}

		output.append(appendStart ? "\r\n" : "\r"); // Move to column 0

		// Only render changed lines (firstChanged to lastChanged), not all lines to end
		// This reduces flicker when only a single line changes (e.g., spinner animation)
		for (let i = firstChanged; i <= renderEnd; i++) {
			if (i > firstChanged) output.append("\r\n");
			const line = newLines[i];
			const isImage = isImageLine(line);
			const isSixel = isImage && isSixelImageLine(line);
			const imageReservedRows = imageRows?.get(i);
			if (imageReservedRows !== undefined) {
				output.append("\x1b[2K");
				for (let row = 1; row < imageReservedRows; row++) {
					const rowLine = newLines[i + row] ?? "";
					output.append(
						isSixel && visibleWidth(rowLine) > 0 ? `\r\n\x1b[2K${rowLine}${SEGMENT_RESET}\r` : "\r\n\x1b[2K",
					);
				}
				output.append(`\x1b[${imageReservedRows - 1}A`);
				output.append(isSixel ? `\x1b7${line}\x1b8` : line);
				output.append(`\x1b[${imageReservedRows - 1}B`);
				i += imageReservedRows - 1;
				continue;
			}

			output.append("\x1b[2K"); // Clear current line
			if (!isImage && visibleWidth(line) > width) {
				// Log all lines to crash file for debugging
				const crashLogPath = path.join(this.logDirectory ?? os.tmpdir(), "pi-tui-crash.log");
				const crashData = [
					`Crash at ${new Date().toISOString()}`,
					`Terminal width: ${width}`,
					`Line ${i} visible width: ${visibleWidth(line)}`,
					"",
					"=== All rendered lines ===",
					...newLines.map((l, idx) => `[${idx}] (w=${visibleWidth(l)}) ${l}`),
					"",
				].join("\n");
				// A failed write (full or unwritable temp dir) must not hide the width error or skip `stop()`.
				let crashLogStatus = `Debug log written to: ${crashLogPath}`;
				try {
					fs.mkdirSync(path.dirname(crashLogPath), { recursive: true });
					fs.writeFileSync(crashLogPath, crashData);
				} catch (error) {
					crashLogStatus = `Could not write debug log to ${crashLogPath}: ${error instanceof Error ? error.message : String(error)}`;
				}

				// A flushed chunk has already entered synchronized output. Finish the buffered
				// prefix and close the frame before moving the cursor in stop().
				if (output.hasFlushed) {
					output.append("\x1b[?2026l");
					output.flush();
					this.hardwareCursorRow = i;
				}
				this.stop();

				const errorMsg = [
					`Rendered line ${i} exceeds terminal width (${visibleWidth(line)} > ${width}).`,
					"",
					"This is likely caused by a custom TUI component not truncating its output.",
					"Use visibleWidth() to measure and truncateToWidth() to truncate lines.",
					"",
					crashLogStatus,
				].join("\n");
				throw new Error(errorMsg);
			}
			output.append(isSixel ? `\x1b7${line}\x1b8` : line);
			if (!isImage) output.append(SEGMENT_RESET);
		}

		// Track where cursor ended up after rendering
		let finalCursorRow = renderEnd;

		// If we had more lines before, clear them and move cursor back
		if (this.previousLines.length > newLines.length) {
			// Move to end of new content first if we stopped before it
			if (renderEnd < newLines.length - 1) {
				const moveDown = newLines.length - 1 - renderEnd;
				output.append(`\x1b[${moveDown}B`);
				finalCursorRow = newLines.length - 1;
			}
			const extraLines = this.previousLines.length - newLines.length;
			for (let i = newLines.length; i < this.previousLines.length; i++) {
				output.append("\r\n\x1b[2K");
			}
			// Move cursor back to end of new content
			output.append(`\x1b[${extraLines}A`);
		}

		output.append("\x1b[?2026l"); // End synchronized output

		if (process.env.PI_TUI_DEBUG === "1") {
			const debugDir = "/tmp/tui";
			fs.mkdirSync(debugDir, { recursive: true });
			const debugPath = path.join(debugDir, `render-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
			const debugData = [
				`firstChanged: ${firstChanged}`,
				`viewportTop: ${viewportTop}`,
				`cursorRow: ${this.cursorRow}`,
				`height: ${height}`,
				`lineDiff: ${lineDiff}`,
				`hardwareCursorRow: ${hardwareCursorRow}`,
				`renderEnd: ${renderEnd}`,
				`finalCursorRow: ${finalCursorRow}`,
				`cursorPos: ${JSON.stringify(cursorPos)}`,
				`newLines.length: ${newLines.length}`,
				`previousLines.length: ${this.previousLines.length}`,
				"",
				"=== newLines ===",
				JSON.stringify(newLines, null, 2),
				"",
				"=== previousLines ===",
				JSON.stringify(this.previousLines, null, 2),
				"",
				"=== buffer ===",
				`[${output.length} chars written in bounded chunks]`,
			].join("\n");
			fs.writeFileSync(debugPath, debugData);
		}

		output.flush();

		// Track cursor position for next render
		// cursorRow tracks end of content (for viewport calculation)
		// hardwareCursorRow tracks actual terminal cursor position (for movement)
		this.cursorRow = Math.max(0, newLines.length - 1);
		this.hardwareCursorRow = finalCursorRow;
		// Track terminal's working area (grows but doesn't shrink unless cleared)
		this.maxLinesRendered = Math.max(this.maxLinesRendered, newLines.length);
		this.previousViewportTop = Math.max(prevViewportTop, finalCursorRow - height + 1);

		// Position hardware cursor for IME
		this.positionHardwareCursor(cursorPos, newLines.length);

		this.commitFrame(frame);
		this.previousWidth = width;
		this.previousHeight = height;
	}

	/**
	 * Position the hardware cursor for IME candidate window.
	 * @param cursorPos The cursor position extracted from rendered output, or null
	 * @param totalLines Total number of rendered lines
	 */
	private positionHardwareCursor(cursorPos: { row: number; col: number } | null, totalLines: number): void {
		if (!cursorPos || totalLines <= 0) {
			this.terminal.hideCursor();
			return;
		}

		// Clamp cursor position to valid range
		const targetRow = Math.max(0, Math.min(cursorPos.row, totalLines - 1));
		const targetCol = Math.max(0, cursorPos.col);

		// Move cursor from current position to target
		const rowDelta = targetRow - this.hardwareCursorRow;
		let buffer = "";
		if (rowDelta > 0) {
			buffer += `\x1b[${rowDelta}B`; // Move down
		} else if (rowDelta < 0) {
			buffer += `\x1b[${-rowDelta}A`; // Move up
		}
		// Move to absolute column (1-indexed)
		buffer += `\x1b[${targetCol + 1}G`;

		if (buffer) {
			this.terminal.write(buffer);
		}

		this.hardwareCursorRow = targetRow;
		if (this.getShowHardwareCursor()) {
			this.terminal.showCursor();
		} else {
			this.terminal.hideCursor();
		}
	}
}
