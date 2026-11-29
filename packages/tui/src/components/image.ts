import { pngEncoding, sixelEncoding } from "../image-encoding.ts";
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
	renderSixelImage,
} from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { truncateToWidth } from "../utils.ts";

export { type ImageTranscoder, setImageTranscoder } from "../image-encoding.ts";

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
	private encodingGeneration?: number;
	private encoded?: { key: string; value: string | null };
	private readonly imageReady = (key: string, value: string | null): void => {
		this.encoded = { key, value };
		this.invalidate();
	};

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
		const caps = getCapabilities();
		const generation = caps.images === "sixel" ? sixelEncoding.generation : pngEncoding.generation;
		if (this.encodingGeneration !== generation) {
			this.encodingGeneration = generation;
			this.encoded = undefined;
			this.invalidate();
		}
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}

		const maxWidth = Math.max(1, Math.min(width - 2, this.options.maxWidthCells ?? 60));
		const cellDimensions = getCellDimensions();
		const defaultMaxHeight = Math.max(1, Math.ceil((maxWidth * cellDimensions.widthPx) / cellDimensions.heightPx));
		const maxHeight = this.options.maxHeightCells ?? defaultMaxHeight;

		let data: string | null = this.base64Data;
		let dimensions = this.dimensions;
		if (caps.images === "kitty" && this.mimeType !== "image/png") {
			const key = this.base64Data;
			const png =
				this.encoded?.key === key
					? this.encoded.value
					: pngEncoding.encode(key, this.imageReady, key, this.mimeType);
			if (png === undefined) {
				const limit = caps.kittyPlaceholders ? KITTY_PLACEHOLDER_LIMIT : Infinity;
				const size = calculateImageCellSize(
					dimensions,
					Math.min(maxWidth, limit),
					Math.min(maxHeight, limit),
					cellDimensions,
					true,
				);
				return this.placeholder(width, size.rows);
			}
			this.encoded = { key, value: png };
			data = png;
			// The transcoder may have applied EXIF rotation.
			if (data) dimensions = getPngDimensions(data) ?? dimensions;
		}
		if (caps.images === "sixel") {
			const size = calculateImageCellSize(dimensions, maxWidth, maxHeight, cellDimensions, true);
			let pending = false;
			const result = renderSixelImage(this.base64Data, this.mimeType, dimensions, size, (request) => {
				const key = `${request.base64Data}\0${request.widthPx}x${request.heightPx}`;
				if (this.encoded?.key === key) return this.encoded.value;
				const value = sixelEncoding.encode(key, this.imageReady, request);
				if (value === undefined) pending = true;
				else this.encoded = { key, value };
				return value ?? null;
			});
			if (!result) return this.placeholder(width, pending ? size.rows : 1);
			this.cachedWidth = width;
			this.cachedLines = [result.sequence, ...Array<string>(size.rows - 1).fill("")];
			return this.cachedLines;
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
						{ base64Png: data, columns, rows },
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

				if (caps.images === "kitty") {
					// Kitty (C=1) is top-anchored: emit the sequence on the first row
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

	private placeholder(width: number, rows: number): readonly string[] {
		const fallback = imageFallback(this.mimeType, this.dimensions, this.options.filename);
		this.cachedWidth = width;
		this.cachedLines = [
			truncateToWidth(this.theme.fallbackColor(fallback), width),
			...Array<string>(rows - 1).fill(""),
		];
		return this.cachedLines;
	}
}
