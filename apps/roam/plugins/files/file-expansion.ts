// The `file` mention type on the session's worker (target §6): a mentioned file or folder read as a tool would read it.
// On the machine the conversation's tools run on it reads through the environment they get now, so a mention reads
// exactly what a tool could. On another machine it reads through the agents' environment there, its block saying so
// (the machine's id is one the agents work on, so it tells them nothing they may not know). Else it is unavailable,
// with its machine and path (the mention's ids) and no content, saying why and what would make it readable.

import { agentTool, type Context, type FacetSelf, parentPath } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	assertSupportedMedia,
	detectMediaMime,
	documentFilename,
	documentMetadata,
	type ExecutionEnv,
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobDescriptor,
	type MediaByteReader,
	type MediaKind,
	readMediaRange,
} from "@earendil-works/pi-roam/v1/worker";
import {
	type Availability,
	type Budget,
	type ExpandAt,
	type Expanded,
	type ExpandedContent,
	type MediaSlot,
	type MentionAttribute,
	type MentionTypeWorker,
	mentionExpander,
} from "@earendil-works/pi-roam/v1/worker/mentions";
import { FileMention, type FileSubject } from "./file-mention.ts";

const READABLE: Availability = { kind: "readable" };
const UNAVAILABLE: Availability = { kind: "unavailable" };

/** Registers the `file` mention type's worker side (`FILE_EXPANDER`). */
export function fileMentionWorker(self: FacetSelf): void {
	mentionExpander(self, FileMention, FILE_EXPANDER);
}

/** What a mention read on another machine says (the model reads it): where it is, and how to use the tools there. */
export const ELSEWHERE =
	"it lives on another machine than where this conversation's tools run; to use your tools on it, move your " +
	`location there with ${agentTool(SessionWorkspace.name, "configure")}`;

/**
 * The `file` mention type's worker side: readable on the conversation's tools' machine, read through their
 * environment, or on another machine the agents work on, read through theirs there (see the file's head).
 */
export const FILE_EXPANDER: MentionTypeWorker<FileSubject> = {
	ids: ({ machine, path }) => [
		["machine", machine],
		["path", path],
	],
	available: async (subject, at, ctx) =>
		(await readerOf(subject, at, ctx)).kind === "unavailable" ? UNAVAILABLE : READABLE,
	expand: async (subject, at, budget, ctx) => {
		const reader = await readerOf(subject, at, ctx);
		if (reader.kind === "unavailable") return reader;
		return expandPath(
			reader.env,
			subject.path,
			reader.kind === "tools" ? NO_NOTE : READ_ELSEWHERE,
			budget,
			{ media: at.media, reserveMedia: at.reserveMedia, touch: at.touch },
			ctx,
		);
	},
};

/**
 * What reads a subject: the conversation's tools' environment on its machine (`tools`), the agents' environment on
 * another machine they work on (`elsewhere`), or nothing, with why (`unavailable`).
 */
type Reader =
	| { readonly kind: "tools" | "elsewhere"; readonly env: ExecutionEnv }
	| { readonly kind: "unavailable"; readonly reason: string };

/** Why a mention is unavailable on a machine the agents may not work on (the model reads it). */
export const NO_WORK = "on a machine this session's agents may not work on; a person can give them Work there";

/** Why a mention is unavailable to a conversation with no machine for its tools, nor the agents' on its machine. */
export const NO_MACHINE = "this conversation has no machine to read it with";

/** What reads `subject` at `at` (see `Reader`): the conversation's tools first, then the agents' at its machine. */
async function readerOf(subject: FileSubject, at: ExpandAt, context: Context): Promise<Reader> {
	const tools = await at.tools(context);
	if (tools?.location.machine === subject.machine) return { kind: "tools", env: tools.env };
	// A checked subject's path is a full path (`FileSubject`), and so is its folder.
	const folder = parentPath(subject.path)!;
	const env = await at.envAt({ machine: subject.machine, folder }, context);
	if (env !== undefined) return { kind: "elsewhere", env };
	return { kind: "unavailable", reason: tools === undefined ? NO_MACHINE : NO_WORK };
}

/**
 * What the model reads of `path` through `env`, within `budget`, in a block with `attributes`: the path resolved on
 * that machine first (a link to a folder is the folder, a link to a file the file), then read by what it is.
 */
type MediaOptions = Pick<ExpandAt, "media" | "reserveMedia" | "touch">;

async function expandPath(
	env: ExecutionEnv,
	path: string,
	attributes: Attributes,
	budget: Budget,
	options: MediaOptions,
	context: Context,
): Promise<Expanded> {
	const real = await env.canonicalPath(path, context);
	if (!real.ok) return failedOf(real.error.code);
	const info = await env.fileInfo(real.value, context);
	if (!info.ok) return failedOf(info.error.code);
	if (info.value.kind === "directory") return folderOf(env, real.value, attributes, context);
	return fileOf(env, real.value, path, budget, attributes, options, context);
}

/** A failure of the machine's (`code`) as the model reads it: a fixed reason. */
function failedOf(code: string): Expanded {
	return { kind: "failed", reason: code === "not_found" ? NOT_FOUND : UNREADABLE };
}

/** The fixed reasons a file mention failed for: the model reads them. */
const NOT_FOUND = "not found on the machine";
const UNREADABLE = "the machine could not read it";

/** A `<mention>` block's attributes after its ids (the machine and the path): `note` when read elsewhere. */
type Attributes = readonly MentionAttribute[];

const NO_NOTE: Attributes = [];
const READ_ELSEWHERE: Attributes = [["note", ELSEWHERE]];

/** How many of a folder's entries the model reads. */
export const FOLDER_NAMES = 200;

/** Folder `path`'s entries, folders first (with a `/`), by name, at most `FOLDER_NAMES`. */
async function folderOf(env: ExecutionEnv, path: string, attributes: Attributes, context: Context): Promise<Expanded> {
	const listed = await env.listDir(path, context);
	if (!listed.ok) return { kind: "failed", reason: UNREADABLE };
	const names = listed.value
		.map(({ name, kind }) => ({ name, folder: kind === "directory" }))
		.sort((a, b) => (a.folder !== b.folder ? (a.folder ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map(({ name, folder }) => (folder ? `${name}/` : name));
	const shown = names.slice(0, FOLDER_NAMES);
	const text = shown.length === 0 ? "(empty folder)" : shown.join("\n");
	const left = names.length - shown.length;
	const content = [{ type: "text" as const, text }];
	if (left === 0) return { kind: "expanded", attributes, content };
	return { kind: "expanded", attributes, content, cut: `${left} more entries; list them with your tools (${path})` };
}

/** The largest image read whole (the harness fits it to the model): 20 MB. */
export const IMAGE_MAX = 20 * 1024 * 1024;

/** Maximum size read inline when no `MediaBlobStore` is available (tests without a store): 20 MB. */
const INLINE_FALLBACK_MAX = 20 * 1024 * 1024;

/** Signals an underlying `ExecutionEnv` binary read failure from inside a `MediaByteReader` callback. */
class ReaderFailedError extends Error {
	readonly code: string;
	constructor(code: string) {
		super(code);
		this.code = code;
	}
}

/**
 * File `real` (resolved; `named` as mentioned, for the model's next read) as the model reads it: sniffed through the
 * shared portable MIME detector for images, audio, video, PDF, and Office/ZIP documents (streamed into Durable's
 * `MediaBlobStore` when externalized), UTF-8 text within budget, or a specific unsupported binary format notice.
 */
async function fileOf(
	env: ExecutionEnv,
	real: string,
	named: string,
	budget: Budget,
	attributes: Attributes,
	options: MediaOptions,
	context: Context,
): Promise<Expanded> {
	const opened = await env.openBinaryReader(real, undefined, context);
	if (!opened.ok) return failedOf(opened.error.code);
	const reader = opened.value;
	let slot: MediaSlot | undefined;
	let result: Expanded;
	try {
		try {
			const info = await reader.info(context);
			if (!info.ok) {
				result = failedOf(info.error.code);
			} else {
				const { size } = info.value;
				const byteReader: MediaByteReader = {
					size,
					read: async (offset, length) => {
						const chunk = await reader.read(offset, length, context);
						if (!chunk.ok) throw new ReaderFailedError(chunk.error.code);
						return chunk.value;
					},
				};
				const filename = documentFilename(named);
				const detected = size === 0 ? undefined : await detectMediaMime(byteReader, undefined, filename);
				if (detected !== undefined) {
					const kind = assertSupportedMedia(detected);
					const mediaResult = await mediaOf(
						{ byteReader, size, kind, mimeType: detected, filename, named, budget, attributes, ...options },
						context,
					);
					slot = mediaResult.slot;
					result = mediaResult.expanded;
				} else {
					const bytes = await readMediaRange(byteReader, 0, Math.min(size, budget.bytes));
					result = textOf(bytes, size, named, budget, attributes);
				}
			}
		} finally {
			await reader.close(context);
		}
		slot?.keep();
		return result;
	} catch (error) {
		slot?.release();
		if (error instanceof ReaderFailedError) return failedOf(error.code);
		throw error;
	}
}

type MediaRequest = MediaOptions & {
	readonly byteReader: MediaByteReader;
	readonly size: number;
	readonly kind: MediaKind;
	readonly mimeType: string;
	readonly filename: string;
	readonly named: string;
	readonly budget: Budget;
	readonly attributes: Attributes;
};

const KIND_LABELS: Readonly<Record<MediaKind, string>> = {
	image: "an image",
	audio: "an audio file",
	video: "a video file",
	document: "a document",
};

/**
 * Supported media file (`kind`, `mimeType`) expanded into an inline or blob-backed content part, respecting the
 * mention's attachment budget and Durable's shared externalization policy. Reserves an input-wide attachment slot
 * before transferring full file bytes or writing a blob.
 */
async function mediaOf(
	request: MediaRequest,
	context: Context,
): Promise<{ readonly expanded: Expanded; readonly slot?: MediaSlot }> {
	const { byteReader, size, kind, mimeType, filename, named, budget, attributes, media, reserveMedia, touch } =
		request;
	const label = KIND_LABELS[kind];
	const overLimit = (): Expanded => ({
		kind: "expanded",
		attributes,
		content: [],
		cut: `${label} (${mimeType}, ${size} bytes) past this message's attachment limit; read it with your read tool (${named})`,
	});
	if ((budget.media ?? budget.images) <= 0 || (kind === "image" && budget.images <= 0)) {
		return { expanded: overLimit() };
	}
	if (kind === "image" && size > IMAGE_MAX) {
		return {
			expanded: {
				kind: "expanded",
				attributes,
				content: [],
				cut: `an image (${mimeType}) of ${size} bytes exceeds the ${IMAGE_MAX}-byte mention limit; read it with your read tool (${named})`,
			},
		};
	}
	const shouldStreamToBlob =
		media !== undefined && (kind === "video" || kind === "document" || size > MEDIA_INLINE_MAX_BYTES);
	if (!shouldStreamToBlob && size > INLINE_FALLBACK_MAX) {
		return {
			expanded: {
				kind: "expanded",
				attributes,
				content: [],
				cut: `${label} (${mimeType}, ${size} bytes) requires media storage; read it with your read tool (${named})`,
			},
		};
	}
	const slot = reserveMedia === undefined ? undefined : await reserveMedia(kind, context);
	if (reserveMedia !== undefined && slot === undefined) {
		return { expanded: overLimit() };
	}
	try {
		const metadata = await documentMetadata(byteReader, mimeType);
		// Signal streaming progress only during post-reservation media ingestion so a mention that stalls right after
		// MIME sniffing is still evicted at headroom.
		const streamReader: MediaByteReader =
			touch === undefined
				? byteReader
				: {
						size: byteReader.size,
						read: async (offset, length) => {
							const chunk = await byteReader.read(offset, length);
							if (chunk.length > 0) touch();
							return chunk;
						},
					};
		if (shouldStreamToBlob) {
			const stored = await media.putReader(streamReader, size, {
				mimeType,
				...(kind !== "image" ? { filename } : {}),
				...(touch === undefined ? {} : { onProgress: touch }),
			});
			return {
				expanded: {
					kind: "expanded",
					attributes,
					content: [{ ...storedMediaPart(kind, filename, stored), ...metadata }],
				},
				slot,
			};
		}
		const bytes = await readMediaRange(streamReader, 0, size);
		return {
			expanded: {
				kind: "expanded",
				attributes,
				content: [{ ...inlineMediaPart(kind, filename, mimeType, bytes.toBase64()), ...metadata }],
			},
			slot,
		};
	} catch (error) {
		slot?.release();
		throw error;
	}
}

function storedMediaPart(kind: MediaKind, filename: string, stored: MediaBlobDescriptor): ExpandedContent {
	const ref = { blobRef: stored.ref, sha256: stored.sha256, size: stored.size, mimeType: stored.mimeType };
	switch (kind) {
		case "image":
			return { type: "image", ...ref };
		case "audio":
			return { type: "audio", filename, ...ref };
		case "video":
			return { type: "video", filename, ...ref };
		case "document":
			return { type: "document", filename, ...ref };
	}
}

function inlineMediaPart(kind: MediaKind, filename: string, mimeType: string, data: string): ExpandedContent {
	switch (kind) {
		case "image":
			return { type: "image", data, mimeType };
		case "audio":
			return { type: "audio", filename, data, mimeType };
		case "video":
			return { type: "video", filename, data, mimeType };
		case "document":
			return { type: "document", filename, data, mimeType };
	}
}

/**
 * Text file `path`'s start, `bytes` of its `size`, within `budget`'s lines: as much as fits, never part of a character,
 * saying where it stopped and how to read on; of a file that is no UTF-8 text (a NUL, an invalid sequence), a specific
 * unsupported binary format notice.
 */
function textOf(bytes: Uint8Array, size: number, path: string, budget: Budget, attributes: Attributes): Expanded {
	const decoded = textIn(bytes, bytes.length < size);
	if (decoded === undefined)
		return { kind: "expanded", attributes, content: [], cut: unsupportedBinaryNotice(bytes, size) };
	const lines = decoded.split("\n");
	const shown = lines.slice(0, budget.lines).join("\n");
	const whole = bytes.length === size && lines.length <= budget.lines;
	const content = shown === "" ? [] : [{ type: "text" as const, text: shown }];
	if (whole) return { kind: "expanded", attributes, content };
	const count = Math.min(lines.length, budget.lines);
	return {
		kind: "expanded",
		attributes,
		content,
		cut: `the file goes on after line ${count}; read the rest with your read tool (${path})`,
	};
}

/** Specific rejection notice for an unsupported binary format, identified from its leading bytes when recognizable. */
function unsupportedBinaryNotice(bytes: Uint8Array, size: number): string {
	const format = unsupportedBinaryFormat(bytes);
	return format === undefined
		? `unsupported binary format (${size} bytes); not attached`
		: `unsupported binary format (${format}, ${size} bytes); not attached`;
}

const LATIN1 = new TextDecoder("latin1");

const BINARY_SIGNATURES: readonly (readonly [readonly number[], string])[] = [
	[[0x7f, 0x45, 0x4c, 0x46], "ELF executable"],
	[[0xfe, 0xed, 0xfa, 0xce], "Mach-O executable"],
	[[0xfe, 0xed, 0xfa, 0xcf], "Mach-O executable"],
	[[0xce, 0xfa, 0xed, 0xfe], "Mach-O executable"],
	[[0xcf, 0xfa, 0xed, 0xfe], "Mach-O executable"],
	[[0x4d, 0x5a], "Windows executable"],
	[[0x00, 0x61, 0x73, 0x6d], "application/wasm"],
	[[0x1f, 0x8b], "application/gzip"],
	[[0x28, 0xb5, 0x2f, 0xfd], "application/zstd"],
	[[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], "application/x-7z-compressed"],
	[[0x00, 0x00, 0x01, 0x00], "image/x-icon"],
];

const FTYP_BRANDS: Readonly<Record<string, string>> = {
	avif: "image/avif",
	avis: "image/avif",
	heic: "image/heic",
	heix: "image/heic",
	heif: "image/heif",
	mif1: "image/heif",
};

function matchesPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
	return bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte);
}

function unsupportedBinaryFormat(bytes: Uint8Array): string | undefined {
	for (const [prefix, label] of BINARY_SIGNATURES) {
		if (matchesPrefix(bytes, prefix)) {
			return label;
		}
	}
	if (bytes.length >= 8 && matchesPrefix(bytes, [0xca, 0xfe, 0xba, 0xbe])) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const nfatArch = view.getUint32(4, false);
		if (nfatArch >= 1 && nfatArch <= 32) {
			return "Mach-O executable";
		}
		if (view.getUint16(6, false) >= 45) {
			return "Java class bytecode";
		}
		return undefined;
	}
	const header = LATIN1.decode(bytes.subarray(0, Math.min(bytes.length, 512)));
	if (header.startsWith("Rar!\x1a\x07")) {
		return "application/vnd.rar";
	}
	if (header.startsWith("SQLite format 3\x00")) {
		return "application/vnd.sqlite3";
	}
	if (header.startsWith("ftyp", 4)) {
		return FTYP_BRANDS[header.slice(8, 12)];
	}
	if (bytes.length >= 262 && header.startsWith("ustar", 257)) {
		return "application/x-tar";
	}
	return undefined;
}

/**
 * `bytes` as UTF-8 text: its last incomplete character dropped when the file goes on (`more`); `undefined` for what is
 * no text (a NUL, or an invalid sequence).
 */
function textIn(bytes: Uint8Array, more: boolean): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		// Streaming leaves a character the read cut in two out instead of failing on it.
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: more });
	} catch {
		return undefined;
	}
}
