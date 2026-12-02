import { convertImageBytesToPng } from "./image-convert.ts";
import { encodeLosslessWebpInWorker } from "./image-resize.ts";
import { isLosslessWebpEligiblePng } from "./mime.ts";
import { loadSharp } from "./sharp.ts";

/**
 * Skip lossless WebP re-encoding below 1 KiB: maximum possible savings are under 1 KiB
 * (not worth codec or Photon-worker overhead on tiny icons/fixtures), and tiny BMP-to-PNG
 * conversions keep their upstream `image/png` contract.
 */
export const MIN_LOSSLESS_COMPRESS_BYTES = 1024;

let activeLosslessWebpEncodes = 0;
const pendingLosslessWebpEncodes: Array<() => void> = [];

function getMaxConcurrentLosslessWebpEncodes(): number {
	const parsed = Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? "", 10);
	const poolSize = Number.isFinite(parsed) && parsed > 0 ? parsed : 4;
	// Leave at least two libuv worker threads free for interactive display PNG resizes and file I/O.
	return Math.max(1, poolSize - 2);
}

async function withLosslessWebpEncodeSlot<T>(run: () => Promise<T>): Promise<T> {
	const maxConcurrent = getMaxConcurrentLosslessWebpEncodes();
	if (activeLosslessWebpEncodes < maxConcurrent) {
		activeLosslessWebpEncodes += 1;
	} else {
		await new Promise<void>((resolve) => pendingLosslessWebpEncodes.push(resolve));
	}
	try {
		return await run();
	} finally {
		const next =
			activeLosslessWebpEncodes <= getMaxConcurrentLosslessWebpEncodes()
				? pendingLosslessWebpEncodes.shift()
				: undefined;
		if (next) {
			next();
		} else {
			activeLosslessWebpEncodes -= 1;
		}
	}
}

export interface LosslessCompressionResult {
	bytes: Uint8Array;
	mimeType: string;
	compressed: boolean;
}

/**
 * Encode image bytes as lossless WebP (`VP8L`), preserving EXIF orientation and ICC color profile
 * when `sharp` is available, and falling back to the Photon worker otherwise.
 */
export async function encodeLosslessWebp(bytes: Uint8Array): Promise<Uint8Array | null> {
	const sharp = loadSharp();
	if (sharp) {
		try {
			const encoded = await withLosslessWebpEncodeSlot(() =>
				sharp(bytes).autoOrient().keepIccProfile().webp({ lossless: true }).toBuffer(),
			);
			return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
		} catch {
			// Fall back to Photon below if sharp cannot decode this input.
		}
	}
	return encodeLosslessWebpInWorker(bytes);
}

/**
 * Losslessly transcode WebP bytes to PNG (for models/endpoints that reject `image/webp`).
 * Preserves EXIF orientation and ICC color profile when `sharp` is available, with Photon fallback.
 */
export async function transcodeWebpToPng(bytes: Uint8Array): Promise<Uint8Array | null> {
	const sharp = loadSharp();
	if (sharp) {
		try {
			const encoded = await sharp(bytes).autoOrient().keepIccProfile().png().toBuffer();
			return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
		} catch {
			// Fall back to Photon below.
		}
	}
	return convertImageBytesToPng(bytes);
}

/**
 * Losslessly compress eligible raster images to WebP (`VP8L`), keeping the original bytes
 * untouched unless lossless WebP is strictly smaller.
 *
 * Only static <=8-bit-per-channel PNGs are converted:
 * - JPEGs are already lossy (lossless WebP inflates them ~2x; re-encoding JPEG is lossy).
 * - GIFs may be animated.
 * - APNGs and 16-bit PNGs cannot be represented losslessly by 8-bit static WebP.
 * - WebP inputs are kept as-is.
 */
export async function compressImageLosslessly(bytes: Uint8Array, mimeType: string): Promise<LosslessCompressionResult> {
	if (
		mimeType !== "image/png" ||
		bytes.byteLength < MIN_LOSSLESS_COMPRESS_BYTES ||
		!isLosslessWebpEligiblePng(bytes)
	) {
		return { bytes, mimeType, compressed: false };
	}

	const webpBytes = await encodeLosslessWebp(bytes);
	if (!webpBytes || webpBytes.byteLength >= bytes.byteLength) {
		return { bytes, mimeType, compressed: false };
	}

	return { bytes: webpBytes, mimeType: "image/webp", compressed: true };
}
