import { open } from "node:fs/promises";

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
		detectSupportedAudioMimeType(buffer, filePath)
	);
}

export function detectSupportedAudioMimeType(buffer: Uint8Array, filePath?: string): string | null {
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WAVE")) return "audio/wav";
	if (
		startsWithAscii(buffer, 0, "FORM") &&
		(startsWithAscii(buffer, 8, "AIFF") || startsWithAscii(buffer, 8, "AIFC"))
	) {
		return "audio/aiff";
	}
	// FLAC's first metadata block is always STREAMINFO (34 bytes).
	if (startsWithAscii(buffer, 0, "fLaC") && (readUint32BE(buffer, 4) & 0x7fffffff) === 34) return "audio/flac";
	if (startsWithAscii(buffer, 4, "ftyp") && readUint32BE(buffer, 0) >= 16) {
		// Android recorders use the same brands for audio and video. Require the audio extension
		// for those brands, and let an explicit video track override the filename.
		const recorder =
			(startsWithAscii(buffer, 8, "isom") || startsWithAscii(buffer, 8, "mp42")) &&
			filePath?.toLowerCase().endsWith(".m4a");
		if (!recorder && !startsWithAscii(buffer, 8, "M4A ")) return null;
		const header = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length);
		return header.includes("hdlr\0\0\0\0\0\0\0\0vide") ? null : "audio/mp4";
	}
	if (startsWithAscii(buffer, 0, "OggS\0")) return isAudioOgg(buffer) ? "audio/ogg" : null;
	if (startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) {
		// WebM and Matroska share EBML magic. Check DocType and TrackType (2 audio, 1 video)
		// before the first Cluster, not the encoded samples. https://www.matroska.org/technical/elements.html
		const header = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length);
		if (!header.includes("4282847765626d", "hex")) return null;
		const tracks = header.indexOf("1654ae6b", "hex");
		if (tracks < 0) return null;
		const cluster = header.indexOf("1f43b675", tracks, "hex");
		const metadata = header.subarray(tracks, cluster < 0 ? header.length : cluster);
		return metadata.includes("838102", "hex") && !metadata.includes("838101", "hex") ? "audio/webm" : null;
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
	return detectSupportedImageMimeType(await readMediaHeader(filePath, IMAGE_TYPE_SNIFF_BYTES));
}

export async function detectSupportedMediaMimeTypeFromFile(filePath: string): Promise<string | null> {
	return detectSupportedMediaMimeType(await readMediaHeader(filePath, MEDIA_HEADER_BYTES), filePath);
}

async function readMediaHeader(filePath: string, length: number): Promise<Buffer> {
	const fileHandle = await open(filePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(length);
		const { bytesRead } = await fileHandle.read(buffer, 0, length, 0);
		return buffer.subarray(0, bytesRead);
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
