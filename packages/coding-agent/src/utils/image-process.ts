import { convertImageBytesToPng } from "./image-convert.ts";
import { compressImageLosslessly } from "./image-lossless.ts";
import { formatDimensionNote, type ImageResizeOptions, resizeImage } from "./image-resize.ts";
import { getPngBytesDimensions } from "./mime.ts";

export interface ProcessImageOptions {
	/** Whether to resize images to inline provider limits. Default: true */
	autoResizeImages?: boolean;
	/** Optional resize overrides. Uses resizeImage defaults when omitted. */
	resizeOptions?: ImageResizeOptions;
	signal?: AbortSignal;
}

export type ProcessImageResult =
	| {
			ok: true;
			data: string;
			mimeType: string;
			hints: string[];
	  }
	| {
			ok: false;
			message: string;
	  };

interface NormalizedImage {
	bytes: Uint8Array;
	mimeType: string;
	convertedFrom?: string;
}

function baseMimeType(mimeType: string): string {
	return mimeType.split(";")[0]?.trim().toLowerCase() ?? mimeType.toLowerCase();
}

function normalizeSupportedImageMimeType(mimeType: string): string | null {
	switch (baseMimeType(mimeType)) {
		case "image/png":
			return "image/png";
		case "image/jpeg":
		case "image/jpg":
			return "image/jpeg";
		case "image/gif":
			return "image/gif";
		case "image/webp":
			return "image/webp";
		default:
			return null;
	}
}

async function normalizeImage(bytes: Uint8Array, mimeType: string): Promise<NormalizedImage | null> {
	const normalizedMimeType = normalizeSupportedImageMimeType(mimeType);
	if (normalizedMimeType) {
		return { bytes, mimeType: normalizedMimeType };
	}

	const pngBytes = await convertImageBytesToPng(bytes);
	if (!pngBytes) {
		return null;
	}

	return {
		bytes: pngBytes,
		mimeType: "image/png",
		convertedFrom: baseMimeType(mimeType),
	};
}

function conversionHint(from: string | undefined, to: string): string | undefined {
	if (!from || from === to) return undefined;
	return `[Image converted from ${from} to ${to}.]`;
}

export async function processImage(
	bytes: Uint8Array,
	mimeType: string,
	options?: ProcessImageOptions,
): Promise<ProcessImageResult> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const normalized = await normalizeImage(bytes, mimeType);
	if (!normalized) {
		return {
			ok: false,
			message: "[Image omitted: could not be converted to a supported inline image format.]",
		};
	}

	if (autoResizeImages) {
		// Avoid double-encoding PNGs that already exceed target dimensions and will be downscaled anyway.
		// For within-dimension PNGs, run lossless WebP first so images over maxBytes as PNG can fit
		// losslessly without falling back to lossy JPEG re-encoding.
		const maxWidth = options?.resizeOptions?.maxWidth ?? 2000;
		const maxHeight = options?.resizeOptions?.maxHeight ?? 2000;
		const pngDims = normalized.mimeType === "image/png" ? getPngBytesDimensions(normalized.bytes) : null;
		const needsDimensionResize = pngDims !== null && (pngDims.width > maxWidth || pngDims.height > maxHeight);
		const candidate = needsDimensionResize
			? normalized
			: await compressImageLosslessly(normalized.bytes, normalized.mimeType);

		const resized = await resizeImage(candidate.bytes, candidate.mimeType, options?.resizeOptions, options?.signal);
		if (!resized) {
			return {
				ok: false,
				message: "[Image omitted: could not be resized below the inline image size limit.]",
			};
		}

		let finalData = resized.data;
		let finalMimeType = resized.mimeType;
		if (resized.wasResized && resized.mimeType === "image/png") {
			const resizedBytes = Buffer.from(resized.data, "base64");
			const compressedResized = await compressImageLosslessly(resizedBytes, resized.mimeType);
			if (compressedResized.compressed) {
				finalData = Buffer.from(compressedResized.bytes).toString("base64");
				finalMimeType = compressedResized.mimeType;
			}
		}

		const hints: string[] = [];
		const convertedHint = conversionHint(normalized.convertedFrom, finalMimeType);
		if (convertedHint) hints.push(convertedHint);
		const dimensionNote = formatDimensionNote(resized);
		if (dimensionNote) hints.push(dimensionNote);

		return {
			ok: true,
			data: finalData,
			mimeType: finalMimeType,
			hints,
		};
	}

	const compressed = await compressImageLosslessly(normalized.bytes, normalized.mimeType);
	const hints: string[] = [];
	const convertedHint = conversionHint(normalized.convertedFrom, compressed.mimeType);
	if (convertedHint) hints.push(convertedHint);

	return {
		ok: true,
		data: Buffer.from(compressed.bytes).toString("base64"),
		mimeType: compressed.mimeType,
		hints,
	};
}
