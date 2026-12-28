// Ranged container inspection shared by local and remote attachment ingestion.
export type MediaTrackReader = { size: number; read: (offset: number, length: number) => Promise<Uint8Array> };
type Tracks = "audio" | "video" | undefined;
type Track = Tracks | "other";
const AUXILIARY = new Set(["text", "sbtl", "subt", "clcp", "meta", "tmcd", "hint", "mdir"]);
const ascii = new TextDecoder("latin1");

async function bytesAt(reader: MediaTrackReader, at: number, length: number): Promise<Uint8Array> {
	const bytes = new Uint8Array(length);
	for (let pos = 0; pos < length; ) {
		const part = await reader.read(at + pos, length - pos);
		if (part.length === 0) {
			throw new Error("Unexpected end of media");
		}
		bytes.set(part, pos);
		pos += part.length;
	}
	return bytes;
}

/** ISO BMFF brands shared by the local and remote readers. https://mp4ra.org/registered-types/brands */
export function mp4Brand(brand: string): "image" | "m4v" | "mp4" | undefined {
	if (/^(?:avif|avis|heic|heif|heix|hevc|hevx|mif1|msf1)$/.test(brand)) {
		return "image";
	}
	if (/^M4V[ HP]$/.test(brand)) {
		return "m4v";
	}
	return /^(?:M4A |isom|iso[2-9]|mp4[12]|avc1|dash)$/.test(brand) ? "mp4" : undefined;
}

/** ISO BMFF: skip mdat by length and inspect every track in the movie box. */
export async function mp4Tracks(reader: MediaTrackReader): Promise<Tracks> {
	const track = await tracks(reader, 0, reader.size, ["moov", "trak", "mdia", "hdlr"], "mp4");
	return track === "other" ? undefined : track;
}

type Element = { id: string | number; start: number; end: number };

async function box(reader: MediaTrackReader, at: number, end: number): Promise<Element | undefined> {
	if (at + 8 > end) {
		return undefined;
	}
	const bytes = await bytesAt(reader, at, 8);
	const type = ascii.decode(bytes.subarray(4));
	let size = new DataView(bytes.buffer).getUint32(0);
	let start = at + 8;
	if (size === 1) {
		if (start + 8 > end) {
			return undefined;
		}
		size = Number(new DataView((await bytesAt(reader, start, 8)).buffer).getBigUint64(0));
		start += 8;
	} else if (size === 0) {
		size = end - at;
	}
	if (size < start - at || size > end - at) {
		return undefined;
	}

	return { id: type, start, end: at + size };
}

const TRACK_CONTAINERS = new Set<string | number>(["moov", 0x1654ae6b]);
// Only descend through the structural path to a track. Reject truncated or unknown tracks as audio evidence.
async function tracks(
	reader: MediaTrackReader,
	begin: number,
	end: number,
	path: readonly (string | number)[],
	format: "mp4" | "webm",
): Promise<Track> {
	let detected: Track;
	let unknown = false;
	const parse = format === "mp4" ? box : element;
	for (let at = begin; at < end; ) {
		const item = await parse(reader, at, end);
		if (!item) {
			return undefined;
		}
		at = item.end;
		let track: Track;
		if (path.length === 0) {
			track = await webmEntry(reader, item);
			if (track === undefined) {
				continue;
			}
		} else if (item.id !== path[0]) {
			continue;
		} else if (format === "mp4" && path.length === 1) {
			track = await handler(reader, item);
		} else {
			track = await tracks(reader, item.start, item.end, path.slice(1), format);
		}
		if (track === "video") {
			return track;
		}
		if (track === undefined) {
			unknown = true;
		} else if (track === "audio" || detected === undefined) {
			detected = track;
		}
		if (TRACK_CONTAINERS.has(item.id)) {
			break;
		}
	}
	return unknown ? undefined : detected;
}

async function handler(reader: MediaTrackReader, item: Element): Promise<Track> {
	if (item.start + 12 > item.end) {
		return undefined;
	}
	const name = ascii.decode(await bytesAt(reader, item.start + 8, 4));
	if (name === "vide") {
		return "video";
	}
	if (AUXILIARY.has(name)) {
		return "other";
	}
	return name === "soun" ? "audio" : undefined;
}

// RFC 8794 §4: element IDs keep the width bit, sizes strip it. All-one sizes denote unknown length.
async function element(reader: MediaTrackReader, at: number, end: number): Promise<Element | undefined> {
	const bytes = await bytesAt(reader, at, Math.min(12, end - at, reader.size - at));
	const width = Math.clz32(bytes[0]) - 23;
	if (width > 4 || width >= bytes.length) {
		return undefined;
	}
	let id = 0;
	for (let i = 0; i < width; i++) {
		id = id * 256 + bytes[i];
	}
	const sizeWidth = Math.clz32(bytes[width]) - 23;
	if (sizeWidth > 8 || width + sizeWidth > bytes.length) {
		return undefined;
	}
	const mask = 255 >> sizeWidth;
	let size = bytes[width] & mask;
	let unknown = size === mask;
	for (let i = 1; i < sizeWidth; i++) {
		const byte = bytes[width + i];
		size = size * 256 + byte;
		unknown = unknown && byte === 255;
	}
	const start = at + width + sizeWidth;
	if (unknown) {
		return id === 0x18538067 ? { id, start, end } : undefined;
	}
	if (size > end - start) {
		return undefined;
	}
	return { id, start, end: start + size };
}

/** Read the EBML Header's DocType, skipping Void and metadata by size. A streaming prefix can end inside the header. */
export async function readEbmlDocType(reader: MediaTrackReader): Promise<"webm" | "matroska" | "pending" | null> {
	if (reader.size < 5) {
		return null;
	}
	const header = await element(reader, 0, Number.MAX_SAFE_INTEGER);
	if (header?.id !== 0x1a45dfa3) {
		return null;
	}
	if (header.end > reader.size) {
		return "pending";
	}
	for (let at = header.start; at < header.end; ) {
		const field = await element(reader, at, header.end);
		if (!field) {
			return null;
		}
		at = field.end;
		if (field.id !== 0x4282) {
			continue;
		}
		const length = field.end - field.start;
		if (length > 64) {
			return null;
		}
		const docType = ascii.decode(await bytesAt(reader, field.start, length)).replace(/\0+$/, "");
		return docType === "webm" || docType === "matroska" ? docType : null;
	}
	return null;
}

/** Inspect Segment/Tracks/TrackEntry, skipping SeekHead, Info, padding, and payloads by VINT length. */
export async function webmTracks(reader: MediaTrackReader): Promise<Tracks> {
	const track = await tracks(reader, 0, reader.size, [0x18538067, 0x1654ae6b, 0xae], "webm");
	return track === "other" ? undefined : track;
}

async function webmEntry(reader: MediaTrackReader, { id, start, end }: Element): Promise<Tracks> {
	if (id === 0x83 && end - start <= 8) {
		let value = 0;
		for (const byte of await bytesAt(reader, start, end - start)) {
			value = value * 256 + byte;
		}
		if (value === 1) {
			return "video";
		}
		if (value === 2) {
			return "audio";
		}
	}
	if (id === 0x86 && end - start >= 2) {
		const codec = ascii.decode(await bytesAt(reader, start, 2));
		if (codec === "V_") {
			return "video";
		}
		if (codec === "A_") {
			return "audio";
		}
	}
	return undefined;
}

function oggCodec(prefix: Uint8Array): Tracks {
	const codec = ascii.decode(prefix);
	if ((prefix[0] === 128 && codec.startsWith("theora", 1)) || codec.startsWith("BBCD") || codec.startsWith("OVP80")) {
		return "video";
	}
	if (codec.startsWith("\x01vorbis") || codec === "OpusHead" || codec.startsWith("\x7fFLAC") || codec === "Speex   ") {
		return "audio";
	}
	return undefined;
}

/** All Ogg BOS pages precede data pages. An audio BOS may be followed by Theora. */
export async function oggTracks(reader: MediaTrackReader): Promise<Tracks> {
	let audio = false;
	let unknown = false;
	for (let at = 0; at < reader.size; ) {
		if (at + 27 > reader.size) {
			return undefined;
		}
		const header = await bytesAt(reader, at, 27);
		if (ascii.decode(header.subarray(0, 4)) !== "OggS" || header[4] !== 0) {
			return undefined;
		}
		if ((header[5] & 2) === 0) {
			break;
		}
		const count = header[26];
		at += 27;
		if (count === 0 || at + count > reader.size) {
			return undefined;
		}
		const lengths = await bytesAt(reader, at, count);
		at += count;
		const size = lengths.reduce((sum, length) => sum + length, 0);
		if (at + size > reader.size) {
			return undefined;
		}
		const prefix = await bytesAt(reader, at, Math.min(8, lengths[0]));
		const codec = oggCodec(prefix);
		if (codec === "video") {
			return codec;
		}
		if (codec === "audio") {
			audio = true;
		} else {
			unknown = true;
		}
		at += size;
	}
	return audio && !unknown ? "audio" : undefined;
}
