import { type FileHandle, open } from "node:fs/promises";
import { extname } from "node:path";
import { DOCUMENT_MIME_TYPES } from "@earendil-works/pi-ai/utils/document";
import { type MediaTrackReader, mp4Tracks, oggTracks, webmTracks } from "@earendil-works/pi-ai/utils/media-tracks";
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
export async function detectSupportedMediaMimeType(
	buffer: Uint8Array,
	filePath?: string,
	reader?: MediaTrackReader,
): Promise<string | null> {
	return (
		detectSupportedImageMimeType(buffer.subarray(0, IMAGE_TYPE_SNIFF_BYTES)) ??
		(await detectNonImageMediaMimeType(buffer, filePath, reader))
	);
}

/** Sniff a streaming prefix and report whether an MP4/EBML container still needs EOF track refinement. */
export async function detectStreamPrefixMimeType(
	bytes: Uint8Array,
	filePath?: string,
): Promise<{ mimeType: string | null; pendingContainer: boolean }> {
	const result = await detectRecordingPrefix(bytes, filePath);
	if (result.mimeType !== null || result.pendingContainer) {
		return result;
	}
	return { mimeType: detectDocumentMimeType(bytes, filePath), pendingContainer: false };
}

/** Also used by custom operations that delegate image detection. ZIPs still need a directory check. */
export async function detectNonImageMediaMimeType(
	buffer: Uint8Array,
	filePath?: string,
	reader?: MediaTrackReader,
): Promise<string | null> {
	const recording = await detectRecordingMimeType(buffer, filePath, reader);
	if (recording) return recording;
	return detectDocumentMimeType(buffer, filePath);
}

function detectDocumentMimeType(buffer: Uint8Array, filePath?: string): string | null {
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
async function detectRecordingMimeType(
	bytes: Uint8Array,
	filePath?: string,
	reader?: MediaTrackReader,
): Promise<string | null> {
	const { mimeType, pendingContainer } = await detectRecordingPrefix(bytes, filePath, reader, false);
	return pendingContainer ? null : mimeType;
}

async function detectRecordingPrefix(
	bytes: Uint8Array,
	filePath?: string,
	reader?: MediaTrackReader,
	allowPending = true,
): Promise<{ mimeType: string | null; pendingContainer: boolean }> {
	const resolved = (mimeType: string | null) => ({ mimeType, pendingContainer: false });
	const buffer = bytes.subarray(0, MEDIA_HEADER_BYTES);
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WAVE")) return resolved("audio/wav");
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "AVI ")) return resolved("video/x-msvideo");
	if (startsWithAscii(buffer, 0, "FLV\x01") && buffer[4] & 1) return resolved("video/x-flv");
	if (startsWith(buffer, [0, 0, 1, 0xba]) || startsWith(buffer, [0, 0, 1, 0xb3])) return resolved("video/mpeg");
	if (startsWith(buffer, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) {
		// ASF also carries audio-only WMA. Look for the video stream type GUID.
		const header = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length);
		return resolved(header.includes("c0ef19bc4d5bcf11a8fd00805f5c442b", "hex") ? "video/x-ms-wmv" : null);
	}
	if (
		startsWithAscii(buffer, 0, "FORM") &&
		(startsWithAscii(buffer, 8, "AIFF") || startsWithAscii(buffer, 8, "AIFC"))
	) {
		return resolved("audio/aiff");
	}
	// FLAC's first metadata block is always STREAMINFO (34 bytes).
	if (startsWithAscii(buffer, 0, "fLaC") && (readUint32BE(buffer, 4) & 0x7fffffff) === 34) {
		return resolved("audio/flac");
	}
	// QuickTime predates ftyp. These box names alone are also common in plain text.
	if (buffer[0] === 0 && filePath?.toLowerCase().endsWith(".mov") && hasMovieBox(buffer, 0)) {
		return resolved("video/quicktime");
	}
	if (startsWithAscii(buffer, 4, "ftyp") && readUint32BE(buffer, 0) >= 16) {
		// ISO BMFF also carries still images. Exclude still-image brands before inspecting tracks.
		// https://mp4ra.org/registered-types/brands
		const header = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length);
		const brand = header.toString("latin1", 8, 12);
		if (brand === "qt  ") return resolved("video/quicktime");
		if (brand.startsWith("3gp")) return resolved("video/3gpp");
		if (/^(?:avif|avis|heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return resolved(null);
		const tracks = await mp4Tracks(reader ?? bufferTrackReader(bytes));
		if (tracks === "video") return resolved("video/mp4");
		if (tracks === "audio") return resolved("audio/mp4");
		// Fall back to known MP4 brands, .m4a extension, or following box type when tracks are absent/unknown.
		const m4v = /^M4V[ HP]$/.test(brand);
		const knownMp4Brand = m4v || /^(?:M4A |isom|iso[2-9]|mp4[12]|avc1|dash)$/.test(brand);
		const pending = allowPending && hasPendingMp4Box(buffer);
		if (!knownMp4Brand) return { mimeType: pending ? "video/mp4" : null, pendingContainer: pending };
		if (m4v) return { mimeType: "video/mp4", pendingContainer: pending };
		if (brand === "M4A " || ((brand === "isom" || brand === "mp42") && filePath?.toLowerCase().endsWith(".m4a"))) {
			return { mimeType: "audio/mp4", pendingContainer: pending };
		}
		const fallback =
			hasMovieBox(header, readUint32BE(header, 0)) || /\.(?:mp4|m4v)$/i.test(filePath ?? "") ? "video/mp4" : null;
		return { mimeType: fallback ?? (pending ? "video/mp4" : null), pendingContainer: pending };
	}
	if (startsWithAscii(buffer, 0, "OggS\0")) {
		const tracks = await oggTracks(reader ?? bufferTrackReader(bytes));
		if (tracks === "audio") return resolved("audio/ogg");
		if (tracks === "video") return resolved(null);
		return allowPending ? { mimeType: "audio/ogg", pendingContainer: true } : resolved(null);
	}
	if (startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) {
		// WebM and Matroska share EBML magic. Parse EBML Header DocType and walk Segment/Tracks via ranged reads.
		// https://www.matroska.org/technical/elements.html
		const trackReader = reader ?? bufferTrackReader(bytes);
		const docType = await readEbmlDocType(trackReader);
		if (docType === "pending") {
			return allowPending ? { mimeType: "video/webm", pendingContainer: true } : resolved(null);
		}
		if (!docType) return resolved(null);
		const webm = docType === "webm";
		const tracks = await webmTracks(trackReader);
		if (tracks === "video") return resolved(webm ? "video/webm" : "video/x-matroska");
		if (tracks === "audio") return resolved(webm ? "audio/webm" : null);
		if (allowPending) {
			return { mimeType: webm ? "video/webm" : "video/x-matroska", pendingContainer: true };
		}
		return resolved(null);
	}
	// ID3v2 tags can precede either MP3 or ADTS frames. Skip the syncsafe tag size and inspect the actual frame.
	let offset = 0;
	if (startsWithAscii(buffer, 0, "ID3") && buffer.length >= 10 && buffer[3] >= 2 && buffer[3] <= 4) {
		for (let i = 6; i < 10; i++) {
			if (buffer[i] >= 128) return resolved(null);
			offset = offset * 128 + buffer[i];
		}
		offset += 10;
		// ID3v2.4 excludes the optional footer from the tag size. https://id3.org/id3v2.4.0-structure
		if (buffer[3] === 4 && (buffer[5] & 0x10) !== 0) offset += 10;
	}
	const trackReader = reader ?? bufferTrackReader(bytes);
	const remaining = trackReader.size - offset;
	let frame: Uint8Array;
	if (offset > 0 && offset + 7 > buffer.length) {
		if (offset + 7 > trackReader.size) {
			if (allowPending) return { mimeType: "audio/mpeg", pendingContainer: true };
			if (offset + 4 > trackReader.size) return resolved(null);
			frame = await trackReader.read(offset, remaining);
		} else {
			frame = await trackReader.read(offset, Math.min(8192 + 16, remaining));
		}
	} else {
		frame = buffer.subarray(offset);
	}
	const audioMime = detectSyncAudioFrame(frame, remaining);
	if (audioMime !== null) return resolved(audioMime);
	if (allowPending && offset > 0) {
		const adtsLength = adtsFrameLength(frame);
		const mp3Length = mp3FrameLength(frame);
		if ((adtsLength !== null && adtsLength > remaining) || (mp3Length !== null && mp3Length > remaining)) {
			return { mimeType: "audio/mpeg", pendingContainer: true };
		}
	}
	return resolved(null);
}

/** True when a top-level ISO-BMFF box extends past `buffer`, so `moov` may still arrive later in the stream. */
function hasPendingMp4Box(buffer: Uint8Array): boolean {
	let at = 0;
	while (at + 8 <= buffer.length) {
		let size = readUint32BE(buffer, at);
		let headerSize = 8;
		if (size === 1) {
			if (at + 16 > buffer.length) return true;
			size = readUint32BE(buffer, at + 8) * 0x100000000 + readUint32BE(buffer, at + 12);
			headerSize = 16;
		} else if (size === 0) {
			return false;
		}
		if (size < headerSize) return false;
		if (size > buffer.length - at) return true;
		at += size;
	}
	return true;
}

const MP3_BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_SAMPLE_RATES = [[11025, 12000, 8000], [], [22050, 24000, 16000], [44100, 48000, 32000]];

function adtsFrameLength(bytes: Uint8Array): number | null {
	if (bytes.length < 7 || bytes[0] !== 0xff) return null;
	const flags = bytes[1];
	const rates = bytes[2];
	if ((flags & 0xf6) !== 0xf0 || ((rates >> 2) & 15) > 12) return null;
	const minHeader = (flags & 1) === 0 ? 9 : 7;
	const frameLength = ((bytes[3] & 0x03) << 11) | (bytes[4] << 3) | ((bytes[5] >> 5) & 0x07);
	return frameLength >= minHeader ? frameLength : null;
}

function mp3FrameLength(bytes: Uint8Array): number | null {
	if (bytes.length < 4 || bytes[0] !== 0xff) return null;
	const flags = bytes[1];
	const rates = bytes[2];
	const version = (flags >> 3) & 3;
	if ((flags & 0xe6) !== 0xe2 || version === 1) return null;
	const bitrateIdx = rates >> 4;
	const sampleRateIdx = (rates >> 2) & 3;
	if (bitrateIdx === 15 || sampleRateIdx === 3) return null;
	if (bitrateIdx === 0) return 0;
	const bitrate = (version === 3 ? MP3_BITRATES_V1 : MP3_BITRATES_V2)[bitrateIdx];
	const sampleRate = MP3_SAMPLE_RATES[version][sampleRateIdx];
	const padding = (rates >> 1) & 1;
	return Math.floor(((version === 3 ? 144 : 72) * bitrate * 1000) / sampleRate) + padding;
}

function detectSyncAudioFrame(frame: Uint8Array, remainingSize: number): "audio/aac" | "audio/mpeg" | null {
	const adtsLength = adtsFrameLength(frame);
	if (adtsLength !== null && adtsLength <= remainingSize) {
		return "audio/aac";
	}
	const mp3Length = mp3FrameLength(frame);
	if (mp3Length === 0 || (mp3Length !== null && mp3Length <= remainingSize)) {
		return "audio/mpeg";
	}
	return null;
}

function decodeEbmlVint(
	bytes: Uint8Array,
	offset: number,
	keepMarker: boolean,
): { value: number; width: number } | null {
	const first = bytes[offset];
	if (first === undefined || first === 0) return null;
	const width = Math.clz32(first) - 23;
	const maxWidth = keepMarker ? 4 : 8;
	if (width < 1 || width > maxWidth || offset + width > bytes.length) return null;
	let value = keepMarker ? first : first & (255 >> width);
	for (let i = 1; i < width; i++) {
		value = value * 256 + (bytes[offset + i] ?? 0);
	}
	return { value, width };
}

/** Parse the EBML Header's DocType element via ranged reads, skipping leading Void/metadata elements. */
async function readEbmlDocType(reader: MediaTrackReader): Promise<"webm" | "matroska" | "pending" | null> {
	const head = await reader.read(0, Math.min(12, reader.size));
	if (!startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) return null;
	const size = decodeEbmlVint(head, 4, false);
	if (!size) return null;
	let at = 4 + size.width;
	const headerEnd = at + size.value;
	if (headerEnd > reader.size) return "pending";
	while (at < headerEnd) {
		const entry = await reader.read(at, Math.min(12, headerEnd - at));
		const id = decodeEbmlVint(entry, 0, true);
		if (!id) return null;
		const length = decodeEbmlVint(entry, id.width, false);
		if (!length) return null;
		const start = at + id.width + length.width;
		const end = start + length.value;
		if (end > headerEnd) return null;
		if (id.value === 0x4282) {
			if (length.value > 64) return null;
			const raw = await reader.read(start, length.value);
			const docType = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("latin1").replace(/\0+$/, "");
			if (docType === "webm" || docType === "matroska") return docType;
			return null;
		}
		at = end;
	}
	return null;
}

/** True when `bytes` begins with a container or tagged stream whose tracks/frames must be verified from its bytes. */
export function isTrackContainerHeader(bytes: Uint8Array): boolean {
	const buffer = bytes.subarray(0, MEDIA_HEADER_BYTES);
	return (
		(startsWithAscii(buffer, 4, "ftyp") && readUint32BE(buffer, 0) >= 16) ||
		startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3]) ||
		startsWithAscii(buffer, 0, "OggS\0") ||
		(startsWithAscii(buffer, 0, "ID3") && buffer.length >= 10 && buffer[3] >= 2 && buffer[3] <= 4)
	);
}

function hasMovieBox(buffer: Uint8Array, offset: number): boolean {
	const box = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length).toString("latin1", offset + 4, offset + 8);
	return /^(?:free|wide|moov|mdat|moof)$/.test(box);
}

function bufferTrackReader(bytes: Uint8Array): MediaTrackReader {
	return {
		size: bytes.byteLength,
		async read(offset: number, length: number): Promise<Uint8Array> {
			if (offset < 0 || offset >= bytes.byteLength || length <= 0) return new Uint8Array(0);
			return bytes.subarray(offset, Math.min(bytes.byteLength, offset + length));
		},
	};
}

/** Ranged reader backed by an open FileHandle, serving reads within `prefix` without syscalls. */
export function fileTrackReader(handle: FileHandle, size: number, prefix?: Uint8Array): MediaTrackReader {
	return {
		size,
		async read(offset: number, length: number): Promise<Uint8Array> {
			if (offset < 0 || offset >= size || length <= 0) return new Uint8Array(0);
			const clamped = Math.min(length, size - offset);
			if (prefix && offset + clamped <= prefix.byteLength) {
				return prefix.subarray(offset, offset + clamped);
			}
			const bytes = Buffer.allocUnsafe(clamped);
			let used = 0;
			while (used < clamped) {
				const { bytesRead } = await handle.read(bytes, used, clamped - used, offset + used);
				if (bytesRead === 0) break;
				used += bytesRead;
			}
			return bytes.subarray(0, used);
		},
	};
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
		const stats = await handle.stat();
		const reader = stats.isFile() ? fileTrackReader(handle, stats.size, header) : undefined;
		const mimeType = await detectSupportedMediaMimeType(header, filePath, reader);
		return mimeType === "application/zip" ? zipDocumentMimeType(filePath, header, handle, stats.size) : mimeType;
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
