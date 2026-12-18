import { type FileHandle, open } from "node:fs/promises";
import { extname } from "node:path";
import { DOCUMENT_MIME_TYPES } from "@earendil-works/pi-ai/utils/document";
import { zipDocumentMimeType } from "./document-file.ts";

const IMAGE_TYPE_SNIFF_BYTES = 4100;
// Match the first buffered read of a remote stream. WebM metadata can precede its track declarations.
export const MEDIA_HEADER_BYTES = 64 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function detectSupportedImageMimeType(buffer: Uint8Array): string | null {
	if (startsWith(buffer, [0xff, 0xd8, 0xff])) {
		return buffer[3] === 0xf7 ? null : "image/jpeg";
	}
	if (startsWith(buffer, PNG_SIGNATURE)) {
		return isPng(buffer) && !isAnimatedPng(buffer) ? "image/png" : null;
	}
	if (startsWithAscii(buffer, 0, "GIF87a") || startsWithAscii(buffer, 0, "GIF89a")) {
		return "image/gif";
	}
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) {
		return "image/webp";
	}
	if (startsWithAscii(buffer, 0, "BM") && isBmp(buffer)) {
		return "image/bmp";
	}
	return null;
}

/** Sniff the same header for `read` and CLI attachments, regardless of the filename. */
export function detectSupportedMediaMimeType(buffer: Uint8Array, filePath?: string): string | null {
	return (
		detectSupportedImageMimeType(buffer.subarray(0, IMAGE_TYPE_SNIFF_BYTES)) ??
		detectNonImageMediaMimeType(buffer, filePath)
	);
}

/** Also used by custom operations that delegate image detection. ZIPs still need a directory check. */
export function detectNonImageMediaMimeType(buffer: Uint8Array, filePath?: string): string | null {
	const recording = detectRecordingMimeType(buffer, filePath);
	if (recording) return recording;
	if (startsWithAscii(buffer, 0, "%PDF-") && buffer[6] === 0x2e && buffer.length >= 8) return DOCUMENT_MIME_TYPES.pdf;
	if (startsWithAscii(buffer, 0, "{\\rtf1")) return DOCUMENT_MIME_TYPES.rtf;
	if (startsWithAscii(buffer, 0, "PK\x03\x04") && /\.(?:docx|dotx|xlsx|pptx|odt|odp|ods)$/i.test(filePath ?? "")) {
		return "application/zip";
	}
	// Legacy Word, Excel and PowerPoint share the Compound File Binary container.
	if (startsWithAscii(buffer, 0, "\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")) {
		const ext = extname(filePath ?? "")
			.slice(1)
			.toLowerCase();
		if (ext === "doc" || ext === "xls" || ext === "ppt") return DOCUMENT_MIME_TYPES[ext];
	}
	return null;
}

/** Audio and video share containers. Classify them together. */
function detectRecordingMimeType(bytes: Uint8Array, filePath?: string): string | null {
	const buffer = bytes.subarray(0, MEDIA_HEADER_BYTES);
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WAVE")) return "audio/wav";
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "AVI ")) return "video/x-msvideo";
	if (startsWithAscii(buffer, 0, "FLV\x01") && buffer[4] & 1) return "video/x-flv";
	if (startsWith(buffer, [0, 0, 1, 0xba]) || startsWith(buffer, [0, 0, 1, 0xb3])) return "video/mpeg";
	if (startsWith(buffer, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) {
		// ASF also carries audio-only WMA. Look for the video stream type GUID.
		const header = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length);
		return header.includes("c0ef19bc4d5bcf11a8fd00805f5c442b", "hex") ? "video/x-ms-wmv" : null;
	}
	if (
		startsWithAscii(buffer, 0, "FORM") &&
		(startsWithAscii(buffer, 8, "AIFF") || startsWithAscii(buffer, 8, "AIFC"))
	) {
		return "audio/aiff";
	}
	// FLAC's first metadata block is always STREAMINFO (34 bytes).
	if (startsWithAscii(buffer, 0, "fLaC") && (readUint32BE(buffer, 4) & 0x7fffffff) === 34) return "audio/flac";
	// QuickTime predates ftyp. These box names alone are also common in plain text.
	if (buffer[0] === 0 && filePath?.toLowerCase().endsWith(".mov") && hasMovieBox(buffer, 0)) {
		return "video/quicktime";
	}
	if (startsWithAscii(buffer, 4, "ftyp") && readUint32BE(buffer, 0) >= 16) {
		// ISO BMFF also carries still images. Only recognize known media brands.
		// https://mp4ra.org/registered-types/brands
		const header = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length);
		const brand = header.toString("latin1", 8, 12);
		if (brand === "qt  ") return "video/quicktime";
		if (brand.startsWith("3gp")) return "video/3gpp";
		if (/^M4V[ HP]$/.test(brand)) return "video/mp4";
		if (!/^(?:M4A |isom|iso[2-9]|mp4[12]|avc1|dash)$/.test(brand)) return null;
		if (header.includes("hdlr\0\0\0\0\0\0\0\0vide")) return "video/mp4";
		// Android audio recorders also use isom/mp42. A non-faststart MP4 can put its tracks
		// after the media, so accept the next box as evidence even without a video handler.
		if (brand === "M4A " || ((brand === "isom" || brand === "mp42") && filePath?.toLowerCase().endsWith(".m4a"))) {
			return "audio/mp4";
		}
		return hasMovieBox(header, readUint32BE(header, 0)) || /\.(?:mp4|m4v)$/i.test(filePath ?? "")
			? "video/mp4"
			: null;
	}
	if (startsWithAscii(buffer, 0, "OggS\0")) return isAudioOgg(buffer) ? "audio/ogg" : null;
	if (startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) {
		// WebM and Matroska share EBML magic. Check DocType and TrackType (2 audio, 1 video)
		// before the first Cluster, not the encoded samples. https://www.matroska.org/technical/elements.html
		const header = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length);
		const webm = header.includes("4282847765626d", "hex");
		if (!webm && !header.includes("4282886d6174726f736b61", "hex")) return null;
		const tracks = header.indexOf("1654ae6b", "hex");
		if (tracks < 0) return null;
		const cluster = header.indexOf("1f43b675", tracks, "hex");
		const metadata = header.subarray(tracks, cluster < 0 ? header.length : cluster);
		if (metadata.includes("838101", "hex")) return webm ? "video/webm" : "video/x-matroska";
		return webm && metadata.includes("838102", "hex") ? "audio/webm" : null;
	}
	// ID3v2 tags can precede either MP3 or ADTS frames. Skip the syncsafe tag size when available.
	let offset = 0;
	if (startsWithAscii(buffer, 0, "ID3") && buffer.length >= 10 && buffer[3] >= 2 && buffer[3] <= 4) {
		for (let i = 6; i < 10; i++) {
			if (buffer[i] >= 128) return null;
			offset = offset * 128 + buffer[i];
		}
		offset += 10;
		// ID3v2.4 excludes the optional footer from the tag size. https://id3.org/id3v2.4.0-structure
		if (buffer[3] === 4 && (buffer[5] & 0x10) !== 0) offset += 10;
	}
	if (buffer[offset] === 0xff && offset + 4 <= buffer.length) {
		const flags = buffer[offset + 1];
		const rates = buffer[offset + 2];
		// ADTS has a 12-bit sync word and layer 0. MPEG Layer III has 11 sync bits and layer 1.
		if ((flags & 0xf6) === 0xf0 && ((rates >> 2) & 15) <= 12 && offset + 7 <= buffer.length) return "audio/aac";
		if ((flags & 0xe6) === 0xe2 && (flags & 0x18) !== 8 && rates < 0xf0 && (rates & 12) !== 12) return "audio/mpeg";
	}
	return offset > 0 && offset + 4 > buffer.length ? "audio/mpeg" : null;
}

function hasMovieBox(buffer: Uint8Array, offset: number): boolean {
	const box = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length).toString("latin1", offset + 4, offset + 8);
	return /^(?:free|wide|moov|mdat|moof)$/.test(box);
}

function isAudioOgg(buffer: Uint8Array): boolean {
	// All beginning-of-stream pages come first. A Vorbis stream can precede a Theora video.
	let page = 0;
	do {
		const segments = buffer[page + 26];
		if (!segments) return false;
		const packet = page + 27 + segments;
		if (!["OpusHead", "\x01vorbis", "\x7fFLAC", "Speex   "].some((codec) => startsWithAscii(buffer, packet, codec))) {
			return false;
		}
		let end = packet;
		for (let i = page + 27; i < packet; i++) end += buffer[i];
		page = end;
	} while (startsWithAscii(buffer, page, "OggS\0") && (buffer[page + 5] & 2) !== 0);
	return true;
}

/**
 * Return true when `buffer` is a static PNG with <=8 bits per channel (IHDR byte 24 !== 16),
 * which can be losslessly represented by 8-bit static WebP (`VP8L`).
 */
export function isLosslessWebpEligiblePng(buffer: Uint8Array): boolean {
	if (!startsWith(buffer, PNG_SIGNATURE) || !isPng(buffer) || isAnimatedPng(buffer)) {
		return false;
	}
	// IHDR data starts at byte 16: width (4), height (4), bit depth (1) at byte 24.
	return buffer.length >= 25 && buffer[24] !== 16;
}

/** Read width and height from a PNG IHDR header without decoding pixel data. */
export function getPngBytesDimensions(buffer: Uint8Array): { width: number; height: number } | null {
	if (!startsWith(buffer, PNG_SIGNATURE) || !isPng(buffer) || buffer.length < 24) {
		return null;
	}
	const width = readUint32BE(buffer, 16);
	const height = readUint32BE(buffer, 20);
	if (width <= 0 || height <= 0) return null;
	return { width, height };
}

export async function detectSupportedImageMimeTypeFromFile(filePath: string): Promise<string | null> {
	return readMediaHeader(filePath, IMAGE_TYPE_SNIFF_BYTES, detectSupportedImageMimeType);
}

export async function detectSupportedMediaMimeTypeFromFile(filePath: string): Promise<string | null> {
	return readMediaHeader(filePath, MEDIA_HEADER_BYTES, async (header, handle) => {
		const mimeType = detectSupportedMediaMimeType(header, filePath);
		return mimeType === "application/zip"
			? zipDocumentMimeType(filePath, header, handle, (await handle.stat()).size)
			: mimeType;
	});
}

async function readMediaHeader(
	filePath: string,
	length: number,
	detect: (header: Buffer, handle: FileHandle) => string | null | Promise<string | null>,
): Promise<string | null> {
	const fileHandle = await open(filePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(length);
		const { bytesRead } = await fileHandle.read(buffer, 0, length, 0);
		return await detect(buffer.subarray(0, bytesRead), fileHandle);
	} finally {
		await fileHandle.close();
	}
}

function isPng(buffer: Uint8Array): boolean {
	return (
		buffer.length >= 16 && readUint32BE(buffer, PNG_SIGNATURE.length) === 13 && startsWithAscii(buffer, 12, "IHDR")
	);
}

function isAnimatedPng(buffer: Uint8Array): boolean {
	let offset = PNG_SIGNATURE.length;
	while (offset + 8 <= buffer.length) {
		const chunkLength = readUint32BE(buffer, offset);
		const chunkTypeOffset = offset + 4;
		if (startsWithAscii(buffer, chunkTypeOffset, "acTL")) return true;
		if (startsWithAscii(buffer, chunkTypeOffset, "IDAT")) return false;

		const nextOffset = offset + 8 + chunkLength + 4;
		if (nextOffset <= offset || nextOffset > buffer.length) return false;
		offset = nextOffset;
	}
	return false;
}

function isBmp(buffer: Uint8Array): boolean {
	if (buffer.length < 26) return false;

	const declaredFileSize = readUint32LE(buffer, 2);
	const pixelDataOffset = readUint32LE(buffer, 10);
	const dibHeaderSize = readUint32LE(buffer, 14);
	if (declaredFileSize !== 0 && declaredFileSize < 26) return false;
	if (pixelDataOffset < 14 + dibHeaderSize) return false;
	if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) return false;

	let colorPlanes: number;
	let bitsPerPixel: number;
	if (dibHeaderSize === 12) {
		colorPlanes = readUint16LE(buffer, 22);
		bitsPerPixel = readUint16LE(buffer, 24);
	} else if (dibHeaderSize >= 40 && dibHeaderSize <= 124) {
		if (buffer.length < 30) return false;
		colorPlanes = readUint16LE(buffer, 26);
		bitsPerPixel = readUint16LE(buffer, 28);
	} else {
		return false;
	}

	return colorPlanes === 1 && [1, 4, 8, 16, 24, 32].includes(bitsPerPixel);
}

function readUint16LE(buffer: Uint8Array, offset: number): number {
	return (buffer[offset] ?? 0) + ((buffer[offset + 1] ?? 0) << 8);
}

function readUint32BE(buffer: Uint8Array, offset: number): number {
	return (
		(buffer[offset] ?? 0) * 0x1000000 +
		((buffer[offset + 1] ?? 0) << 16) +
		((buffer[offset + 2] ?? 0) << 8) +
		(buffer[offset + 3] ?? 0)
	);
}

function readUint32LE(buffer: Uint8Array, offset: number): number {
	return (
		(buffer[offset] ?? 0) +
		((buffer[offset + 1] ?? 0) << 8) +
		((buffer[offset + 2] ?? 0) << 16) +
		(buffer[offset + 3] ?? 0) * 0x1000000
	);
}

function startsWith(buffer: Uint8Array, bytes: number[]): boolean {
	if (buffer.length < bytes.length) return false;
	return bytes.every((byte, index) => buffer[index] === byte);
}

function startsWithAscii(buffer: Uint8Array, offset: number, text: string): boolean {
	if (buffer.length < offset + text.length) return false;
	for (let index = 0; index < text.length; index++) {
		if (buffer[offset + index] !== text.charCodeAt(index)) return false;
	}
	return true;
}
