import {
	encodeKittyUnicodeUpload,
	KITTY_PLACEHOLDER_LIMIT,
	registerKittyUnicodeImage,
	renderKittyUnicodePlaceholderLines,
} from "../kitty-unicode.ts";
import {
	allocateImageId,
	calculateImageCellSize,
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	getPngDimensions,
	type ImageDimensions,
	imageFallback,
	renderImage,
} from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { truncateToWidth } from "../utils.ts";

/**
 * Converts base64 image data to base64 PNG data, or returns null if it cannot.
 * Called synchronously during rendering.
 */
export type ImageTranscoder = (base64Data: string, mimeType: string) => string | null;

let imageTranscoder: ImageTranscoder | undefined;
// Backstop for callers that recreate Image instances. Keyed by source data, least recently used first.
const MAX_PNG_CACHE_ENTRIES = 32;
const MAX_PNG_CACHE_CHARS = 16 * 1024 * 1024;
const pngCache = new Map<string, string | null>();
let pngCacheChars = 0;

function pngCacheEntryChars(source: string, png: string | null): number {
	return source.length + (png?.length ?? 0);
}

/**
 * Register the converter used for non-PNG images on Kitty-protocol terminals, which only accept PNG.
 * Without one, such images render as text fallbacks.
 */
export function setImageTranscoder(transcoder: ImageTranscoder | undefined): void {
	imageTranscoder = transcoder;
	pngCache.clear();
	pngCacheChars = 0;
}

function toPng(base64Data: string, mimeType: string): string | null {
	if (!imageTranscoder) return null;
	if (pngCache.has(base64Data)) {
		const cached = pngCache.get(base64Data) ?? null;
		pngCache.delete(base64Data);
		pngCache.set(base64Data, cached);
		return cached;
	}
	const png = imageTranscoder(base64Data, mimeType);
	const entryChars = pngCacheEntryChars(base64Data, png);
	if (entryChars > MAX_PNG_CACHE_CHARS) {
		return png;
	}
	pngCache.set(base64Data, png);
	pngCacheChars += entryChars;
	while (pngCache.size > MAX_PNG_CACHE_ENTRIES || pngCacheChars > MAX_PNG_CACHE_CHARS) {
		const oldest = pngCache.entries().next();
		if (oldest.done) break;
		const [oldestKey, oldestPng] = oldest.value;
		pngCache.delete(oldestKey);
		pngCacheChars -= pngCacheEntryChars(oldestKey, oldestPng);
	}
	return png;
}

export interface ImageTheme {
	fallbackColor: (str: string) => string;
}

export interface ImageOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	filename?: string;
	/** Kitty image ID. If provided, reuses this ID (for animations/updates). */
	imageId?: number;
}

export class Image implements Component {
	private base64Data: string;
	private mimeType: string;
	private dimensions: ImageDimensions;
	private theme: ImageTheme;
	private options: ImageOptions;
	private imageId?: number;
	/** Converted PNG data for Kitty. Failures are not stored so a later transcoder can retry. */
	private pngData?: string;

	private cachedLines?: string[];
	private cachedWidth?: number;

	constructor(
		base64Data: string,
		mimeType: string,
		theme: ImageTheme,
		options: ImageOptions = {},
		dimensions?: ImageDimensions,
	) {
		this.base64Data = base64Data;
		this.mimeType = mimeType;
		this.theme = theme;
		this.options = options;
		this.dimensions = dimensions || getImageDimensions(base64Data, mimeType) || { widthPx: 800, heightPx: 600 };
		this.imageId = options.imageId;
	}

	/** Get the Kitty image ID used by this image (if any). */
	getImageId(): number | undefined {
		return this.imageId;
	}

	invalidate(): void {
		this.cachedLines = undefined;
		this.cachedWidth = undefined;
	}

	render(width: number): readonly string[] {
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}

		const maxWidth = Math.max(1, Math.min(width - 2, this.options.maxWidthCells ?? 60));
		const cellDimensions = getCellDimensions();
		const defaultMaxHeight = Math.max(1, Math.ceil((maxWidth * cellDimensions.widthPx) / cellDimensions.heightPx));
		const maxHeight = this.options.maxHeightCells ?? defaultMaxHeight;

		const caps = getCapabilities();
		let data: string | null = this.base64Data;
		let dimensions = this.dimensions;
		if (caps.images === "kitty" && this.mimeType !== "image/png") {
			this.pngData ??= toPng(this.base64Data, this.mimeType) ?? undefined;
			data = this.pngData ?? null;
			// Conversion may apply EXIF rotation, so prefer the PNG's own dimensions.
			if (data) dimensions = getPngDimensions(data) ?? dimensions;
		}
		let lines: string[];

		if (caps.images && data) {
			if (caps.images === "kitty") {
				this.imageId ??= allocateImageId();
				if (caps.kittyPlaceholders) {
					const { columns, rows } = calculateImageCellSize(
						dimensions,
						Math.min(maxWidth, KITTY_PLACEHOLDER_LIMIT),
						Math.min(maxHeight, KITTY_PLACEHOLDER_LIMIT),
						cellDimensions,
						true,
					);
					const passthrough = caps.tmuxPassthrough ?? false;
					const imageId = this.imageId;
					registerKittyUnicodeImage(
						this,
						imageId,
						() => encodeKittyUnicodeUpload(data, imageId, columns, rows, passthrough),
						dimensions.widthPx * dimensions.heightPx * 4,
						passthrough,
					);
					this.cachedWidth = width;
					this.cachedLines = renderKittyUnicodePlaceholderLines(this.imageId, columns, rows);
					return this.cachedLines;
				}
			}
			const result = renderImage(data, dimensions, {
				maxWidthCells: maxWidth,
				maxHeightCells: maxHeight,
				imageId: this.imageId,
				moveCursor: false,
				mimeType: this.mimeType,
			});

			if (result) {
				// Store the image ID for later cleanup
				if (result.imageId) {
					this.imageId = result.imageId;
				}

				if (caps.images === "kitty" || caps.images === "sixel") {
					// Kitty (C=1) and Sixel are top-anchored: emit sequence on the first row
					// followed by empty reservation rows so cropping and layout share one model.
					lines = [result.sequence];

					// Return `rows` lines so TUI accounts for image height.
					for (let i = 0; i < result.rows - 1; i++) {
						lines.push("");
					}
				} else {
					// Return `rows` lines so TUI accounts for image height.
					// First (rows-1) lines are empty and cleared before the image is drawn.
					// Last line: move cursor back up, draw the image, then move back down
					// so TUI cursor accounting stays inside the scroll area.
					lines = [];
					for (let i = 0; i < result.rows - 1; i++) {
						lines.push("");
					}
					const rowOffset = result.rows - 1;
					const moveUp = rowOffset > 0 ? `\x1b[${rowOffset}A` : "";
					lines.push(moveUp + result.sequence);
				}
			} else {
				const fallback = imageFallback(this.mimeType, this.dimensions, this.options.filename);
				lines = [truncateToWidth(this.theme.fallbackColor(fallback), width)];
			}
		} else {
			const fallback = imageFallback(this.mimeType, this.dimensions, this.options.filename);
			lines = [truncateToWidth(this.theme.fallbackColor(fallback), width)];
		}

		this.cachedLines = lines;
		this.cachedWidth = width;

		return lines;
	}
}
