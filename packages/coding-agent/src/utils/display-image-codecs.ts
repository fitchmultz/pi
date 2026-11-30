// Image codecs shared by the display worker and the in-process fallback.
import type { ImageTranscoder, SixelEncodeRequest, SixelImageEncoder } from "@earendil-works/pi-tui";
import { applyExifOrientation } from "./exif-orientation.ts";
import { encodePngSync } from "./image-resize-core.ts";
import { loadPhoton } from "./photon.ts";
import { loadSharp } from "./sharp.ts";

/**
 * Load photon and return a synchronous PNG transcoder for pi-tui's Kitty image rendering.
 * Returns undefined if photon cannot be loaded.
 */
export async function loadPngTranscoder(): Promise<ImageTranscoder | undefined> {
	const photon = await loadPhoton();
	if (!photon) return undefined;
	return (base64Data, _mimeType, maxWidthPx, maxHeightPx) => {
		const pngBytes = encodePngSync(photon, Buffer.from(base64Data, "base64"), maxWidthPx, maxHeightPx);
		return pngBytes ? Buffer.from(pngBytes).toString("base64") : null;
	};
}

type SixelModule = typeof import("sixel");

function encodeRgbaToSixel(rgba: Uint8Array, width: number, height: number, sixelMod: SixelModule): string {
	let hasTransparent = false;
	let opaqueCount = 0;
	for (let i = 3; i < rgba.length; i += 4) {
		if (rgba[i] === 0) {
			hasTransparent = true;
		} else {
			opaqueCount++;
		}
	}

	if (!hasTransparent) {
		// Normalize non-zero alpha to 255 so image2sixel's quantizer never creates an alpha=0 palette entry.
		for (let i = 3; i < rgba.length; i += 4) {
			rgba[i] = 255;
		}
		return sixelMod.image2sixel(rgba, width, height, 256, 1);
	}

	if (opaqueCount === 0) {
		return `${sixelMod.introducer(1)}"1;1;${width};${height}${sixelMod.FINALIZER}`;
	}

	// Workaround for sixel@0.16.0 (tracked upstream at https://github.com/jerch/node-sixel/issues/34):
	// image2sixel/sixelEncodeIndexed mis-indexes palette slots when alpha=0 entries are present, while
	// sixelEncode handles alpha=0 correctly when every opaque pixel matches a palette entry.
	const uniqueColors = new Map<number, [number, number, number]>();
	let exceeds256 = false;
	for (let i = 0; i < rgba.length; i += 4) {
		if (rgba[i + 3] === 0) {
			rgba[i] = 0;
			rgba[i + 1] = 0;
			rgba[i + 2] = 0;
			continue;
		}
		rgba[i + 3] = 255;
		if (!exceeds256) {
			const key = (rgba[i]! << 16) | (rgba[i + 1]! << 8) | rgba[i + 2]!;
			if (!uniqueColors.has(key)) {
				if (uniqueColors.size >= 256) {
					exceeds256 = true;
				} else {
					uniqueColors.set(key, [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!]);
				}
			}
		}
	}

	let palette: Array<[number, number, number]>;
	if (!exceeds256) {
		palette = Array.from(uniqueColors.values());
	} else {
		// Quantize opaque pixels onto a 6x7x6 RGB cube (<=252 entries) so every opaque pixel matches the palette.
		const cubeColors = new Map<number, [number, number, number]>();
		for (let i = 0; i < rgba.length; i += 4) {
			if (rgba[i + 3] === 0) continue;
			const r = Math.round(rgba[i]! / 51) * 51;
			const g = Math.round((rgba[i + 1]! * 6) / 255) * 42 + (rgba[i + 1]! > 233 ? 3 : 0);
			const b = Math.round(rgba[i + 2]! / 51) * 51;
			rgba[i] = r;
			rgba[i + 1] = g;
			rgba[i + 2] = b;
			const key = (r << 16) | (g << 8) | b;
			if (!cubeColors.has(key)) {
				cubeColors.set(key, [r, g, b]);
			}
		}
		palette = Array.from(cubeColors.values());
	}

	return `${sixelMod.introducer(1)}${sixelMod.sixelEncode(rgba, width, height, palette)}${sixelMod.FINALIZER}`;
}

/**
 * Load photon and sixel and return a synchronous Sixel encoder for pi-tui.
 * Returns undefined if photon or sixel cannot be loaded.
 */
async function loadSixelModule(): Promise<SixelModule | undefined> {
	// Workaround for sixel@0.16.0: upng.js executes sloppy-mode `module.exports = UPNG = {};` and
	// references `UPNG` inside `UPNG.quantize`, throwing `ReferenceError: UPNG is not defined` in
	// strict ESM bundles (esbuild and Bun `--compile`). Remove once upstream sixel declares `UPNG`.
	if (!("UPNG" in globalThis)) {
		(globalThis as Record<string, unknown>).UPNG = undefined;
	}
	const sixelImport = await import("sixel").catch(() => undefined);
	// Split strict-ESM bundles wrap CJS dynamic imports behind `default` (`export default require_lib()`).
	const sixelMod =
		sixelImport && "image2sixel" in sixelImport
			? sixelImport
			: (sixelImport as { default?: SixelModule } | undefined)?.default;
	if (!sixelMod?.image2sixel || !sixelMod?.sixelEncode) return undefined;
	return sixelMod;
}

/**
 * Decode and resize with sharp, then Sixel-encode the RGBA result.
 * Returns null if sharp is unavailable or cannot decode the input.
 */
async function encodeDisplaySixelWithSharp(request: SixelEncodeRequest): Promise<string | null> {
	const sharp = loadSharp();
	if (!sharp) return null;
	const sixelMod = await loadSixelModule();
	if (!sixelMod) return null;
	try {
		const bytes = Buffer.from(request.base64Data, "base64");
		const boxW = Math.max(1, Math.round(request.widthPx));
		const boxH = Math.max(1, Math.round(request.heightPx));
		// autoOrient + fit:"inside" handles EXIF rotation and aspect-preserving resize in one pass.
		// Sixel draws 1:1 device pixels, so small images scale up to fill the box (no withoutEnlargement).
		const { data, info } = await sharp(bytes)
			.autoOrient()
			.resize({ width: boxW, height: boxH, fit: "inside" })
			.ensureAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true });
		const rgba = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		return encodeRgbaToSixel(rgba, info.width, info.height, sixelMod);
	} catch {
		return null;
	}
}

/**
 * Encode a display PNG using native sharp, returning base64 or null if sharp is unavailable.
 */
export async function encodeDisplayPngWithSharp(
	base64Data: string,
	maxWidthPx?: number,
	maxHeightPx?: number,
): Promise<string | null> {
	const sharp = loadSharp();
	if (!sharp) return null;
	try {
		const bytes = Buffer.from(base64Data, "base64");
		let pipeline = sharp(bytes).autoOrient().keepIccProfile();
		const finiteW = Number.isFinite(maxWidthPx) && maxWidthPx! > 0 ? Math.max(1, Math.round(maxWidthPx!)) : undefined;
		const finiteH =
			Number.isFinite(maxHeightPx) && maxHeightPx! > 0 ? Math.max(1, Math.round(maxHeightPx!)) : undefined;
		if (finiteW || finiteH) {
			pipeline = pipeline.resize({
				width: finiteW,
				height: finiteH,
				fit: "inside",
				withoutEnlargement: true,
			});
		}
		const result = await pipeline.png({ compressionLevel: 3 }).toBuffer();
		return result.toString("base64");
	} catch {
		return null;
	}
}

export async function loadSixelEncoder(): Promise<SixelImageEncoder | undefined> {
	const [photon, sixelMod] = await Promise.all([loadPhoton(), loadSixelModule()]);
	if (!photon || !sixelMod) return undefined;
	return ({ base64Data, widthPx, heightPx }) => {
		try {
			const bytes = new Uint8Array(Buffer.from(base64Data, "base64"));
			const rawImage = photon.PhotonImage.new_from_byteslice(bytes);
			const oriented = applyExifOrientation(photon, rawImage, bytes);
			if (oriented !== rawImage) rawImage.free();
			const boxW = Math.max(1, Math.round(widthPx));
			const boxH = Math.max(1, Math.round(heightPx));
			const srcW = Math.max(1, oriented.get_width());
			const srcH = Math.max(1, oriented.get_height());
			const scale = Math.min(boxW / srcW, boxH / srcH);
			const targetW = Math.max(1, Math.min(boxW, Math.round(srcW * scale)));
			const targetH = Math.max(1, Math.min(boxH, Math.round(srcH * scale)));
			let resized: ReturnType<typeof photon.PhotonImage.new_from_byteslice> | undefined;
			try {
				if (oriented.get_width() !== targetW || oriented.get_height() !== targetH) {
					resized = photon.resize(oriented, targetW, targetH, photon.SamplingFilter.Triangle);
				}
				const source = resized ?? oriented;
				const rgba = source.get_raw_pixels();
				return encodeRgbaToSixel(rgba, source.get_width(), source.get_height(), sixelMod);
			} finally {
				resized?.free();
				oriented.free();
			}
		} catch {
			return null;
		}
	};
}

export type DisplayImageRequest =
	| { op: "convert-png"; base64Data: string; mimeType: string; maxWidthPx?: number; maxHeightPx?: number }
	| ({ op: "encode-sixel" } & SixelEncodeRequest);

let png: ReturnType<typeof loadPngTranscoder> | undefined;
let sixel: ReturnType<typeof loadSixelEncoder> | undefined;

export async function encodeDisplayImage(request: DisplayImageRequest): Promise<string | null> {
	if (request.op === "convert-png") {
		const sharpResult = await encodeDisplayPngWithSharp(request.base64Data, request.maxWidthPx, request.maxHeightPx);
		if (sharpResult !== null) return sharpResult;
		png ??= loadPngTranscoder();
		const encode = await png;
		return encode?.(request.base64Data, request.mimeType, request.maxWidthPx, request.maxHeightPx) ?? null;
	}
	// encode-sixel: try sharp for decode/resize, then Sixel-encode the RGBA.
	const sharpSixel = await encodeDisplaySixelWithSharp(request);
	if (sharpSixel !== null) return sharpSixel;
	sixel ??= loadSixelEncoder();
	const encode = await sixel;
	return encode?.(request) ?? null;
}
