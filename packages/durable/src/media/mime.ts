// Identify attachments from bounded byte ranges, including remote ZIP containers.
import { mp4Brand, mp4Tracks, oggTracks, readEbmlDocType, webmTracks } from "@earendil-works/pi-ai/utils/media-tracks";
import { type MediaByteReader, type MediaKind, readMediaRange } from "./contract.ts";

const OFFICE = {
	word: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xl: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	ppt: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const DOCUMENTS = [
	"application/pdf",
	"application/zip",
	"application/epub+zip",
	"application/vnd.oasis.opendocument.text",
	"application/vnd.oasis.opendocument.spreadsheet",
	"application/vnd.oasis.opendocument.presentation",
	...Object.values(OFFICE),
];
const MIME = new Map<string, MediaKind>();
for (const type of ["png", "jpeg", "gif", "webp", "bmp"]) {
	MIME.set(`image/${type}`, "image");
}
for (const type of ["wav", "mpeg", "ogg", "flac", "mp4", "webm", "aac", "aiff"]) {
	MIME.set(`audio/${type}`, "audio");
}
for (const type of ["mp4", "webm", "quicktime", "3gpp", "x-m4v", "x-matroska"]) {
	MIME.set(`video/${type}`, "video");
}
for (const type of DOCUMENTS) {
	MIME.set(type, "document");
}

const ALIASES = new Map([
	["image/jpg", "image/jpeg"],
	["audio/wave", "audio/wav"],
	["audio/vnd.wave", "audio/wav"],
	["audio/x-wav", "audio/wav"],
	["audio/mp3", "audio/mpeg"],
	["audio/x-mp3", "audio/mpeg"],
	["audio/x-flac", "audio/flac"],
	["audio/m4a", "audio/mp4"],
	["audio/x-m4a", "audio/mp4"],
	["application/ogg", "audio/ogg"],
	["video/mov", "video/quicktime"],
	["video/m4v", "video/mp4"],
	["video/x-m4v", "video/mp4"],
	["application/x-zip-compressed", "application/zip"],
]);

export function documentFilename(path: string): string {
	const name = path.split(/[/\\]/).at(-1);
	return name === undefined || name === "" ? "document" : name;
}

export function normalizeMediaMime(mimeType: string): string {
	const base = mimeType.split(";", 1)[0].trim().toLowerCase();
	return ALIASES.get(base) ?? base;
}

export function supportedMediaKind(mimeType: string): MediaKind | undefined {
	return MIME.get(mimeType);
}

export function assertSupportedMedia(mimeType: string): MediaKind {
	const kind = supportedMediaKind(mimeType);
	if (kind === undefined) {
		throw new TypeError(`Unsupported media type: ${mimeType}`);
	}
	return kind;
}

function matches(declared: string, detected: string | undefined): boolean {
	if (declared === "" || declared === "application/octet-stream" || declared === detected) {
		return true;
	}
	if (detected === undefined) {
		return !MIME.has(declared);
	}
	if (declared === "application/zip") {
		return DOCUMENTS.includes(detected) && detected !== "application/pdf";
	}
	return false;
}
/** Declarations cannot override contrary bytes. A genuine non-media file is left for the caller. */
export async function detectMediaMime(
	reader: MediaByteReader,
	declaredMimeType?: string,
	filename?: string,
): Promise<string | undefined> {
	const declared = normalizeMediaMime(declaredMimeType ?? "");
	const bytes = await readMediaRange(reader, 0, 512);
	const detected = await sniff(reader, bytes);
	if (!matches(declared, detected)) {
		throw new TypeError(`${filename ?? "Media"}: declared ${declared}, detected ${detected ?? "unknown format"}`);
	}
	return detected;
}

const ascii = new TextDecoder("latin1");

/**
 * Best-effort PDF metadata without loading the file. The root page tree node has Count but no Parent
 * (ISO 32000-1 §7.7.3.2). Don't count individual pages, outlines, or subtrees. A compressed or out-of-range
 * dictionary leaves the count unknown.
 */
export async function documentMetadata(reader: MediaByteReader, mimeType: string): Promise<{ pageCount?: number }> {
	if (mimeType !== "application/pdf") {
		return {};
	}
	const range = 64 * 1024;
	const offsets = reader.size <= range * 2 ? [0] : [reader.size - range, 0];
	for (const offset of offsets) {
		const bytes = await readMediaRange(reader, offset, offsets.length === 1 ? reader.size : range);
		const text = ascii.decode(bytes);
		const pageCount = rootPageCount(text);
		if (pageCount !== undefined) {
			return { pageCount };
		}
	}
	return {};
}

function rootPageCount(text: string): number | undefined {
	let depth = 0;
	let pages = false;
	let parent = false;
	let count: number | undefined;
	let result: number | undefined;
	// Only keys in the outer dictionary belong to the node, not those in e.g. its inline Resources.
	const tokens = /\bobj\s*<<|<<|>>|\/Type\s*\/Pages\b|\/Parent\b|\/Count\s+(\d+)\b(?!\s+\d+\s+R\b)/g;
	for (const [token, value] of text.matchAll(tokens)) {
		if (token.startsWith("obj")) {
			depth = 1;
			pages = false;
			parent = false;
			count = undefined;
			continue;
		}
		if (depth === 0) {
			continue;
		}
		if (token === "<<") {
			depth++;
		} else if (token === ">>") {
			depth--;
			if (depth === 0 && pages && !parent && Number.isSafeInteger(count)) {
				result = count;
			}
		} else if (depth === 1) {
			if (token === "/Parent") {
				parent = true;
			} else if (token.startsWith("/Count")) {
				count = Number(value);
			} else {
				pages = true;
			}
		}
	}
	return result;
}

async function sniff(reader: MediaByteReader, bytes: Uint8Array): Promise<string | undefined> {
	const header = ascii.decode(bytes);
	const image = imageMime(bytes, header);
	if (image !== undefined) {
		return image;
	}
	if (header.startsWith("ID3") || bytes[0] === 255) {
		return audioFrame(reader, bytes);
	}
	if (header.startsWith("OggS")) {
		return (await oggTracks(reader)) === "audio" ? "audio/ogg" : undefined;
	}
	if (header.startsWith("fLaC")) {
		return "audio/flac";
	}

	if (header.startsWith("%PDF-")) {
		return "application/pdf";
	}
	if (header.startsWith("PK\x03\x04") || header.startsWith("PK\x05\x06")) {
		return zipMime(reader);
	}
	return containerMime(reader, bytes, header);
}

function imageMime(bytes: Uint8Array, header: string): string | undefined {
	if (bytes[0] === 137 && header.startsWith("PNG\r\n\x1a\n", 1)) {
		return "image/png";
	}
	if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
		return "image/jpeg";
	}
	if (/^GIF8[79]a/.test(header)) {
		return "image/gif";
	}
	if (
		header.startsWith("BM") &&
		bytes.length >= 26 &&
		view(bytes).getUint32(6) === 0 &&
		view(bytes).getUint32(14, true) >= 12
	) {
		return "image/bmp";
	}

	return undefined;
}
async function audioFrame(reader: MediaByteReader, bytes: Uint8Array): Promise<string | undefined> {
	let offset = 0;
	if (bytes[0] !== 255) {
		if (bytes.length < 10 || bytes[3] < 2 || bytes[3] > 4 || bytes[4] === 255) {
			return undefined;
		}
		for (const byte of bytes.subarray(6, 10)) {
			if (byte >= 128) {
				return undefined;
			}
			offset = offset * 128 + byte;
		}
		offset += 10 + (bytes[3] === 4 && (bytes[5] & 16) !== 0 ? 10 : 0);
	}
	if (offset + 4 > reader.size) {
		return undefined;
	}
	const frame = offset === 0 ? bytes : await readMediaRange(reader, offset, 16);
	return frameMime(frame, reader.size - offset);
}

function frameMime(bytes: Uint8Array, available: number): string | undefined {
	if (bytes[0] !== 255) {
		return undefined;
	}
	const flags = bytes[1];
	const rates = bytes[2];
	if ((flags & 0xf6) === 0xf0 && ((rates >> 2) & 15) <= 12 && bytes.length >= 7) {
		const size = ((bytes[3] & 3) << 11) | (bytes[4] << 3) | (bytes[5] >> 5);
		return size >= 7 && size <= available ? "audio/aac" : undefined;
	}
	if ((flags & 0xe6) !== 0xe2 || (flags & 0x18) === 8 || rates >= 0xf0 || (rates & 12) === 12) {
		return undefined;
	}
	return mp3FrameLength(flags, rates) <= available ? "audio/mpeg" : undefined;
}

function mp3FrameLength(flags: number, rates: number): number {
	const version = (flags >> 3) & 3;
	const bitrates =
		version === 3
			? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
			: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
	const hz = [44100, 48000, 32000][(rates >> 2) & 3] / [4, 0, 2, 1][version];
	return Math.floor(((version === 3 ? 144000 : 72000) * bitrates[rates >> 4]) / hz) + ((rates >> 1) & 1);
}

async function containerMime(reader: MediaByteReader, bytes: Uint8Array, header: string): Promise<string | undefined> {
	if (header.startsWith("RIFF")) {
		if (header.startsWith("WEBP", 8)) {
			return "image/webp";
		}
		if (header.startsWith("WAVE", 8)) {
			return "audio/wav";
		}
	}
	if (header.startsWith("FORM") && /^AIF[FC]/.test(header.slice(8))) {
		return "audio/aiff";
	}

	return videoMime(reader, bytes, header);
}
async function videoMime(reader: MediaByteReader, bytes: Uint8Array, header: string): Promise<string | undefined> {
	if (header.startsWith("ftyp", 4) && bytes.length >= 16 && view(bytes).getUint32(0) >= 16) {
		const brand = header.slice(8, 12);
		if (brand === "qt  ") {
			return "video/quicktime";
		}
		if (brand.startsWith("3gp")) {
			return "video/3gpp";
		}
		const kind = mp4Brand(brand);
		if (kind === "image") {
			return undefined;
		}
		const tracks = await mp4Tracks(reader);
		if (tracks !== undefined) {
			return `${tracks}/mp4`;
		}
		if (kind === undefined) {
			return undefined;
		}
		return brand === "M4A " ? "audio/mp4" : "video/mp4";
	}
	if (bytes[0] === 26 && bytes[1] === 69 && bytes[2] === 223 && bytes[3] === 163) {
		return ebmlMime(reader);
	}

	return undefined;
}

async function ebmlMime(reader: MediaByteReader): Promise<string | undefined> {
	const type = await readEbmlDocType(reader);
	if (type === null || type === "pending") {
		return undefined;
	}
	const tracks = await webmTracks(reader);
	if (tracks === "video") {
		return type === "webm" ? "video/webm" : "video/x-matroska";
	}
	return type === "webm" && tracks === "audio" ? "audio/webm" : undefined;
}
function view(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// APPNOTE §4.3.16: a 22-byte end record follows the directory, then up to 65535 comment bytes.
async function zipMime(reader: MediaByteReader): Promise<string> {
	const tailOffset = Math.max(0, reader.size - 65557);
	const tail = view(await readMediaRange(reader, tailOffset, reader.size - tailOffset));
	for (let end = tail.byteLength - 22; end >= 0; end--) {
		if (tail.getUint32(end, true) !== 0x06054b50 || end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength) {
			continue;
		}
		const at = tail.getUint32(end + 16, true);
		const limit = at + tail.getUint32(end + 12, true);
		if (limit > tailOffset + end) {
			break;
		}
		return directoryMime(reader, at, limit, tail.getUint16(end + 10, true));
	}
	return "application/zip";
}
const ZIP_DIRECTORY_WINDOW = 64 * 1024;

async function directoryMime(reader: MediaByteReader, offset: number, limit: number, count: number): Promise<string> {
	let at = offset;
	let hasTypes = false;
	let office: string | undefined;
	let windowStart = 0;
	let window: Uint8Array = new Uint8Array(0);
	const readWindow = async (pos: number, len: number): Promise<Uint8Array> => {
		if (len === 0) {
			return new Uint8Array(0);
		}
		if (pos < windowStart || pos + len > windowStart + window.length) {
			const toRead = Math.min(Math.max(ZIP_DIRECTORY_WINDOW, len), limit - pos);
			window = await readMediaRange(reader, pos, toRead);
			windowStart = pos;
		}
		const start = pos - windowStart;
		return window.subarray(start, start + len);
	};
	for (let i = 0; i < count && at + 46 <= limit; i++) {
		const record = view(await readWindow(at, 46));
		if (record.getUint32(0, true) !== 0x02014b50) {
			break;
		}
		const length = record.getUint16(28, true);
		if (at + 46 + length > limit) {
			break;
		}
		const name = ascii.decode(await readWindow(at + 46, Math.min(64, length)));
		if (name === "[Content_Types].xml") {
			hasTypes = true;
		}
		if (name.startsWith("word/")) {
			office = OFFICE.word;
		}
		if (name.startsWith("xl/")) {
			office = OFFICE.xl;
		}
		if (name.startsWith("ppt/")) {
			office = OFFICE.ppt;
		}
		if (hasTypes && office !== undefined) {
			return office;
		}
		if (name === "META-INF/container.xml") {
			return "application/epub+zip";
		}
		if (name === "mimetype" && record.getUint16(10, true) === 0) {
			return zipMarker(reader, record);
		}
		at += 46 + length + record.getUint16(30, true) + record.getUint16(32, true);
	}
	return "application/zip";
}
async function zipMarker(reader: MediaByteReader, record: DataView): Promise<string> {
	const offset = record.getUint32(42, true);
	const local = view(await readMediaRange(reader, offset, 30));
	if (local.byteLength !== 30 || local.getUint32(0, true) !== 0x04034b50) {
		return "application/zip";
	}
	const start = offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
	const mime = ascii.decode(await readMediaRange(reader, start, Math.min(128, record.getUint32(20, true))));
	return DOCUMENTS.includes(mime) && mime !== "application/pdf" ? mime : "application/zip";
}
