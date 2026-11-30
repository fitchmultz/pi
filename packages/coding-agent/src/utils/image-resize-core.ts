import { applyExifOrientation } from "./exif-orientation.ts";
import { loadPhoton } from "./photon.ts";

type Photon = NonNullable<Awaited<ReturnType<typeof loadPhoton>>>;

export interface ImageResizeOptions {
	maxWidth?: number; // Default: 2000
	maxHeight?: number; // Default: 2000
	maxBytes?: number; // Default: 4.5MB of base64 payload (below Anthropic's 5MB limit)
	jpegQuality?: number; // Default: 80
}

export interface ResizedImage {
	data: string; // base64
	mimeType: string;
	originalWidth: number;
	originalHeight: number;
	width: number;
	height: number;
	wasResized: boolean;
}

/**
 * Tag on image resize worker replies. Node can post its own messages on the worker channel
 * (for example `{ "watch:require": [...] }` under `node --watch`), so replies must be identifiable.
 */
export const IMAGE_RESIZE_WORKER_RESPONSE_TYPE = "pi:image-resize-response";
export const IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE = "pi:image-convert-png-response";
export const IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE = "pi:image-encode-webp-lossless-response";

export type ResizeImageWorkerResponse =
	| { type: typeof IMAGE_RESIZE_WORKER_RESPONSE_TYPE; result: ResizedImage | null }
	| { type: typeof IMAGE_RESIZE_WORKER_RESPONSE_TYPE; error: string };

export type ConvertPngWorkerResponse =
	| { type: typeof IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE; result: Uint8Array<ArrayBuffer> | null }
	| { type: typeof IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE; error: string };

export type EncodeLosslessWebpWorkerResponse =
	| { type: typeof IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE; result: Uint8Array<ArrayBuffer> | null }
	| { type: typeof IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE; error: string };

export function encodePngSync(
	photon: Photon,
	bytes: Uint8Array,
	maxWidthPx = Infinity,
	maxHeightPx = Infinity,
): Uint8Array<ArrayBuffer> | null {
	try {
		const rawImage = photon.PhotonImage.new_from_byteslice(bytes);
		const image = applyExifOrientation(photon, rawImage, bytes);
		if (image !== rawImage) rawImage.free();
		let resized: typeof image | undefined;
		try {
			const width = image.get_width();
			const height = image.get_height();
			const scale = Math.min(maxWidthPx / width, maxHeightPx / height, 1);
			if (scale < 1) {
				resized = photon.resize(
					image,
					Math.max(1, Math.round(width * scale)),
					Math.max(1, Math.round(height * scale)),
					photon.SamplingFilter.Triangle,
				);
			}
			return new Uint8Array((resized ?? image).get_bytes());
		} finally {
			resized?.free();
			image.free();
		}
	} catch {
		return null;
	}
}

export async function convertImageBytesToPngInProcess(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer> | null> {
	const photon = await loadPhoton();
	if (!photon) {
		return null;
	}
	return encodePngSync(photon, bytes);
}

export function encodeLosslessWebpSync(photon: Photon, bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
	try {
		const rawImage = photon.PhotonImage.new_from_byteslice(bytes);
		const image = applyExifOrientation(photon, rawImage, bytes);
		if (image !== rawImage) rawImage.free();
		try {
			return new Uint8Array(image.get_bytes_webp());
		} finally {
			image.free();
		}
	} catch {
		return null;
	}
}

export async function encodeLosslessWebpInProcess(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer> | null> {
	const photon = await loadPhoton();
	if (!photon) {
		return null;
	}
	return encodeLosslessWebpSync(photon, bytes);
}

// 4.5 MiB of base64 payload. Provides headroom below Anthropic's 5 MiB per-image limit.
export const DEFAULT_IMAGE_RESIZE_MAX_BYTES = 4.5 * 1024 * 1024;

const DEFAULT_OPTIONS: Required<ImageResizeOptions> = {
	maxWidth: 2000,
	maxHeight: 2000,
	maxBytes: DEFAULT_IMAGE_RESIZE_MAX_BYTES,
	jpegQuality: 80,
};

interface EncodedCandidate {
	data: string;
	encodedSize: number;
	mimeType: string;
}

function encodeCandidate(buffer: Uint8Array, mimeType: string): EncodedCandidate {
	const data = Buffer.from(buffer).toString("base64");
	return {
		data,
		encodedSize: Buffer.byteLength(data, "utf-8"),
		mimeType,
	};
}

/**
 * Resize an image to fit within the specified max dimensions and encoded file size.
 * Returns null if the image cannot be resized below maxBytes.
 *
 * Uses Photon (Rust/WASM) for image processing. If Photon is not available,
 * returns null.
 *
 * Strategy for staying under maxBytes:
 * 1. First resize to maxWidth/maxHeight
 * 2. Prefer the smaller of PNG and JPEG at the requested quality
 * 3. If neither fits, try JPEG at 85, 70, 55, 40 (deduplicated), stopping below maxBytes
 * 4. If none fit, progressively reduce dimensions until 1x1
 */
export async function resizeImageInProcess(
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	const opts = { ...DEFAULT_OPTIONS, ...options };
	const inputBase64Size = Math.ceil(inputBytes.byteLength / 3) * 4;

	const photon = await loadPhoton();
	if (!photon) {
		return null;
	}

	let image: ReturnType<typeof photon.PhotonImage.new_from_byteslice> | undefined;
	try {
		const rawImage = photon.PhotonImage.new_from_byteslice(inputBytes);
		image = applyExifOrientation(photon, rawImage, inputBytes);
		if (image !== rawImage) rawImage.free();

		const originalWidth = image.get_width();
		const originalHeight = image.get_height();
		const format = mimeType.split("/")[1] ?? "png";

		// Check if already within all limits (dimensions AND encoded size)
		if (originalWidth <= opts.maxWidth && originalHeight <= opts.maxHeight && inputBase64Size < opts.maxBytes) {
			return {
				data: Buffer.from(inputBytes).toString("base64"),
				mimeType: mimeType || `image/${format}`,
				originalWidth,
				originalHeight,
				width: originalWidth,
				height: originalHeight,
				wasResized: false,
			};
		}

		// Calculate initial dimensions respecting max limits
		let targetWidth = originalWidth;
		let targetHeight = originalHeight;

		if (targetWidth > opts.maxWidth) {
			targetHeight = Math.round((targetHeight * opts.maxWidth) / targetWidth);
			targetWidth = opts.maxWidth;
		}
		if (targetHeight > opts.maxHeight) {
			targetWidth = Math.round((targetWidth * opts.maxHeight) / targetHeight);
			targetHeight = opts.maxHeight;
		}

		// Tried in order when neither the PNG nor the JPEG at the requested quality fits.
		const fallbackQualities = [85, 70, 55, 40].filter((quality) => quality !== opts.jpegQuality);

		function tryEncodings(width: number, height: number): EncodedCandidate | null {
			const resized = photon!.resize(image!, width, height, photon!.SamplingFilter.Lanczos3);

			try {
				const png = encodeCandidate(resized.get_bytes(), "image/png");
				const jpeg = encodeCandidate(resized.get_bytes_jpeg(opts.jpegQuality), "image/jpeg");
				const preferred = png.encodedSize <= jpeg.encodedSize ? png : jpeg;
				if (preferred.encodedSize < opts.maxBytes) return preferred;
				for (const quality of fallbackQualities) {
					const fallback = encodeCandidate(resized.get_bytes_jpeg(quality), "image/jpeg");
					if (fallback.encodedSize < opts.maxBytes) return fallback;
				}
				return null;
			} finally {
				resized.free();
			}
		}

		let currentWidth = targetWidth;
		let currentHeight = targetHeight;

		while (true) {
			const candidate = tryEncodings(currentWidth, currentHeight);
			if (candidate) {
				return {
					data: candidate.data,
					mimeType: candidate.mimeType,
					originalWidth,
					originalHeight,
					width: currentWidth,
					height: currentHeight,
					wasResized: true,
				};
			}

			if (currentWidth === 1 && currentHeight === 1) {
				break;
			}

			const nextWidth = currentWidth === 1 ? 1 : Math.max(1, Math.floor(currentWidth * 0.75));
			const nextHeight = currentHeight === 1 ? 1 : Math.max(1, Math.floor(currentHeight * 0.75));
			if (nextWidth === currentWidth && nextHeight === currentHeight) {
				break;
			}

			currentWidth = nextWidth;
			currentHeight = nextHeight;
		}

		return null;
	} catch {
		return null;
	} finally {
		if (image) {
			image.free();
		}
	}
}
