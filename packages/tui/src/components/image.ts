import { createImageContentKey, notifyAsyncImageReady, pngEncoding, sixelEncoding } from "../image-encoding.ts";
import { isDeferredScrollLayout, type ViewportActivationOptions } from "../image-visibility.ts";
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
	renderKittyImage,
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
	private readonly base64Data: string;
	private mimeType: string;
	private dimensions: ImageDimensions;
	private theme: ImageTheme;
	private options: ImageOptions;
	private imageId?: number;
	private cachedRenderMode?: string;
	private encodingGeneration?: number;
	private encoded?: { format: "png" | "sixel"; key: string; value: string | null };
	private contentKey?: string;
	private readonly pngReady = (key: string, value: string | null): void => {
		if (getCapabilities().images !== "kitty") return;
		this.encoded = { format: "png", key, value };
		this.invalidate();
	};
	private readonly sixelReady = (key: string, value: string | null): void => {
		if (getCapabilities().images !== "sixel") return;
		this.encoded = { format: "sixel", key, value };
		this.invalidate();
	};

	private cachedLines?: string[];
	private cachedWidth?: number;

	/** Closure that starts the deferred async encode when activated by the viewport walk. */
	private pendingEncode?: () => void;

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

	/** Called by the viewport activation walk after layout to start deferred work. */
	activateInViewport(_options: ViewportActivationOptions): void {
		const pending = this.pendingEncode;
		if (!pending) return;
		this.pendingEncode = undefined;
		pending();
	}

	render(width: number): readonly string[] {
		const caps = getCapabilities();
		const renderMode = `${caps.images ?? "none"}:${caps.kittyPlaceholders ? 1 : 0}:${caps.tmuxPassthrough ? 1 : 0}`;
		const generation = caps.images === "sixel" ? sixelEncoding.generation : pngEncoding.generation;
		if (this.cachedRenderMode !== renderMode || this.encodingGeneration !== generation) {
			this.cachedRenderMode = renderMode;
			this.encodingGeneration = generation;
			this.encoded = undefined;
			this.pendingEncode = undefined;
			this.invalidate();
		}
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}
		this.pendingEncode = undefined;
		if (!this.base64Data) return this.placeholder(width, 1);

		const maxWidth = Math.max(1, Math.min(width - 2, this.options.maxWidthCells ?? 60));
		const cellDimensions = getCellDimensions();
		const defaultMaxHeight = Math.max(1, Math.ceil((maxWidth * cellDimensions.widthPx) / cellDimensions.heightPx));
		const maxHeight = this.options.maxHeightCells ?? defaultMaxHeight;

		if (caps.images === "kitty") {
			return this.renderKitty(
				width,
				maxWidth,
				maxHeight,
				cellDimensions,
				caps.kittyPlaceholders ?? false,
				caps.tmuxPassthrough ?? false,
			);
		}
		if (caps.images === "sixel") {
			return this.renderSixel(width, maxWidth, maxHeight, cellDimensions);
		}
		if (!caps.images) return this.placeholder(width, 1);
		const result = renderImage(this.base64Data, this.dimensions, {
			maxWidthCells: maxWidth,
			maxHeightCells: maxHeight,
		});
		if (!result) return this.placeholder(width, 1);
		// iTerm2 draws last, after its reservation rows have been cleared.
		const rowOffset = result.rows - 1;
		const moveUp = rowOffset > 0 ? `\x1b[${rowOffset}A` : "";
		this.cachedLines = [...Array<string>(rowOffset).fill(""), moveUp + result.sequence];
		this.cachedWidth = width;
		return this.cachedLines;
	}

	private renderKitty(
		width: number,
		maxWidth: number,
		maxHeight: number,
		cellDimensions: { widthPx: number; heightPx: number },
		kittyPlaceholders: boolean,
		tmuxPassthrough: boolean,
	): readonly string[] {
		const limit = kittyPlaceholders ? KITTY_PLACEHOLDER_LIMIT : Infinity;
		const getSize = (dimensions: ImageDimensions) =>
			calculateImageCellSize(
				dimensions,
				Math.min(maxWidth, limit),
				Math.min(maxHeight, limit),
				cellDimensions,
				true,
			);
		let size = getSize(this.dimensions);
		let displayDimensions = this.dimensions;
		let data = this.base64Data;
		const targetMaxW = Math.max(1, Math.round(size.columns * cellDimensions.widthPx));
		const targetMaxH = Math.max(1, Math.round(size.rows * cellDimensions.heightPx));
		const isPng = this.mimeType === "image/png";
		if (!isPng || displayDimensions.widthPx > targetMaxW || displayDimensions.heightPx > targetMaxH) {
			this.contentKey ??= createImageContentKey(this.base64Data);
			const key = `${this.contentKey}\0${targetMaxW}x${targetMaxH}`;

			// Check cache first.
			if (this.encoded?.format === "png" && this.encoded.key === key) {
				// Already have it — fall through.
			} else {
				const cached = pngEncoding.peek(key);
				if (cached !== undefined) {
					this.encoded = { format: "png", key, value: cached };
				} else if (isDeferredScrollLayout() && pngEncoding.async) {
					// Defer the async encode until the viewport walk activates this image.
					this.pendingEncode = () => {
						// A sibling may have populated the cache since we deferred.
						const nowCached = pngEncoding.peek(key);
						if (nowCached !== undefined) {
							this.encoded = { format: "png", key, value: nowCached };
							this.invalidate();
							notifyAsyncImageReady();
							return;
						}
						pngEncoding.encode(
							key,
							this.pngReady,
							this.base64Data,
							this.mimeType,
							targetMaxW,
							targetMaxH,
							this.contentKey,
						);
					};
					return this.placeholder(width, size.rows);
				} else {
					const png = pngEncoding.encode(
						key,
						this.pngReady,
						this.base64Data,
						this.mimeType,
						targetMaxW,
						targetMaxH,
						this.contentKey,
					);
					if (png === undefined) return this.placeholder(width, size.rows);
					this.encoded = { format: "png", key, value: png };
				}
			}

			const png = this.encoded!.value;
			if (png) {
				data = png;
				displayDimensions = getPngDimensions(png) ?? displayDimensions;
				// Keep the selected grid for PNG downscales. Other formats may have
				// been rotated by EXIF or lacked dimensions before conversion.
				if (!isPng) size = getSize(displayDimensions);
			} else if (!isPng) {
				return this.placeholder(width, 1);
			}
		}
		if (!data) return this.placeholder(width, 1);

		this.imageId ??= allocateImageId();
		const imageId = this.imageId;
		const { columns, rows } = size;
		if (kittyPlaceholders) {
			const passthrough = tmuxPassthrough;
			// Skip .kimg persistence for offscreen images in deferred scroll layout.
			const persistNow = !isDeferredScrollLayout();
			registerKittyUnicodeImage(
				this,
				imageId,
				() => encodeKittyUnicodeUpload(data, imageId, columns, rows, passthrough),
				displayDimensions.widthPx * displayDimensions.heightPx * 4,
				passthrough,
				{ base64Png: data, columns, rows },
				persistNow,
			);
			this.cachedLines = renderKittyUnicodePlaceholderLines(imageId, columns, rows);
		} else {
			const { sequence } = renderKittyImage(data, displayDimensions, size, { imageId, moveCursor: false });
			// Kitty (C=1) draws downward from its first row; reserve the rest for layout and cropping.
			this.cachedLines = [sequence, ...Array<string>(rows - 1).fill("")];
		}
		this.cachedWidth = width;
		return this.cachedLines;
	}

	private renderSixel(
		width: number,
		maxWidth: number,
		maxHeight: number,
		cellDimensions: { widthPx: number; heightPx: number },
	): readonly string[] {
		const dimensions = this.dimensions;
		const size = calculateImageCellSize(dimensions, maxWidth, maxHeight, cellDimensions, true);
		let pending = false;
		const result = renderSixelImage(this.base64Data, this.mimeType, dimensions, size, (request) => {
			this.contentKey ??= createImageContentKey(request.base64Data);
			const key = `${this.contentKey}\0${request.widthPx}x${request.heightPx}`;
			if (this.encoded?.format === "sixel" && this.encoded.key === key) return this.encoded.value;
			const cached = sixelEncoding.peek(key);
			if (cached !== undefined) {
				this.encoded = { format: "sixel", key, value: cached };
				return cached;
			}
			if (isDeferredScrollLayout() && sixelEncoding.async) {
				pending = true;
				this.pendingEncode = () => {
					const nowCached = sixelEncoding.peek(key);
					if (nowCached !== undefined) {
						this.encoded = { format: "sixel", key, value: nowCached };
						this.invalidate();
						notifyAsyncImageReady();
						return;
					}
					sixelEncoding.encode(key, this.sixelReady, request);
				};
				return null;
			}
			const value = sixelEncoding.encode(key, this.sixelReady, request);
			if (value === undefined) pending = true;
			else this.encoded = { format: "sixel", key, value };
			return value ?? null;
		});
		if (!result) return this.placeholder(width, pending ? size.rows : 1);
		this.cachedWidth = width;
		this.cachedLines = [result.sequence, ...Array<string>(size.rows - 1).fill("")];
		return this.cachedLines;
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
