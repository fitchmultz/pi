/**
 * A script's result as the model reads it, copied from the coding agent's code mode: a "Script completed/failed"
 * header with the wall time, the script's text items (`==> text N/M <==` when there are several), its `console` lines
 * in one `<console_output>` block, the returned value, and on failure the error with the calls already made. Text past
 * the token budget is cut to its start and end, with the complete text and missing middle in temp files; inline images
 * are saved too, with their path next to them, while deferred media attachments resolve from host-issued opaque handles
 * without embedding raw base64.
 */
import type { AudioContent, DocumentOptions, ImageContent, TextContent, VideoOptions } from "@earendil-works/pi-ai";
import type { CodemodeOutputItem, CodemodeResult } from "@earendil-works/pi-codemode/portable";
import { errorMessage } from "../errors.ts";
import { isStoredMedia, mediaPlaceholder, type PersistedContent, type StoredMedia } from "../media/content.ts";
import {
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobRef,
	type MediaBlobStore,
	type MediaKind,
	mediaReader,
} from "../media/contract.ts";
import { assertSupportedMedia, detectMediaMime } from "../media/mime.ts";
import { detectSupportedImageMimeType } from "../tools/image.ts";
import { fromBase64, type ImageProcessor, toBase64 } from "../tools/image-processor.ts";
import type { JsonObject } from "../types.ts";

/** Writes a file of the result under a fixed name; its path, or why it could not be written. */
export type OutputFile = (
	name: string,
	data: string | Uint8Array,
) => Promise<{ readonly kind: "saved"; readonly path: string } | { readonly kind: "failed"; readonly error: string }>;

/** Opaque host-issued attachment handle scoped to one code mode run. */
export type CodemodeAttachmentHandle = string;

/** Script-visible handle descriptor for deferred media attachments. */
export type CodemodeAttachment = {
	readonly type: "video" | "document" | "audio";
	readonly handle: CodemodeAttachmentHandle;
	readonly mimeType: string;
	readonly size?: number;
	readonly filename?: string;
	readonly note?: string;
};

/** Persisted attachment metadata stored in `CodemodeRunDoc.attachments` (blob reference only, never raw base64). */
export type CodemodeAttachmentRecord = {
	readonly blobRef: MediaBlobRef;
	readonly sha256: string;
	readonly kind: MediaKind;
	readonly mimeType: string;
	readonly size: number;
	readonly filename?: string;
	readonly durationSec?: number;
	readonly pageCount?: number;
	readonly options?: JsonObject;
};

/** Attachment summary recorded on `CodemodeToolDetails` for UI cards without raw base64 or internal blob refs. */
export type CodemodeAttachmentSummary = {
	readonly handle: CodemodeAttachmentHandle;
	readonly type: MediaKind;
	readonly mimeType: string;
	readonly size?: number;
	readonly filename?: string;
};

/** Outcome of resolving one host-issued attachment handle. */
export type ResolvedCodemodeAttachment =
	| {
			readonly kind: "resolved";
			readonly media: StoredMedia;
			readonly summary: CodemodeAttachmentSummary;
	  }
	| { readonly kind: "missing_handle" }
	| { readonly kind: "missing_blob"; readonly ref: MediaBlobRef; readonly reason: "missing" | "corrupt" };

/** Resolves an opaque host-issued attachment handle to its deferred media block or a deterministic failure state. */
export type CodemodeAttachmentResolver = (
	handle: CodemodeAttachmentHandle,
	expectedKind: MediaKind,
) => Promise<ResolvedCodemodeAttachment>;

/** The tool's output limits, which the Harness enforces by cutting without a spill file: results stay inside them. */
type Limits = { readonly maxBytes: number; readonly maxLines: number };
/** Lines of the result besides the script's text: the header, markers, notes. */
const LINE_MARGIN = 100;

/** Default token budget for script output. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 6000;
/** Characters per token when estimating. */
const CHARS_PER_TOKEN = 4;

/** File extensions of the image types `image()` accepts. */
const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

/** Internal output item union extending sandbox output with handle-backed attachments from script return values. */
type OutputItem = CodemodeOutputItem | { readonly type: MediaKind; readonly handle: CodemodeAttachmentHandle };

function capitalize(kind: MediaKind): string {
	return `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
}

function isMediaKind(value: unknown): value is MediaKind {
	return value === "image" || value === "audio" || value === "video" || value === "document";
}

/** Like the script's `text()`: strings as is, other values as compact JSON. */
function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value) ?? String(value);
}

/**
 * Append the script's return value as output items without `JSON.stringify`-ing large media payloads. Host-issued
 * handles project to deferred attachments, and inline images and audio follow the regular media path.
 */
async function appendReturnValue(
	output: OutputItem[],
	value: unknown,
	images: ImageProcessor | undefined,
): Promise<void> {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		const block = value as Record<string, unknown>;
		const type = block.type;
		const note = typeof block.note === "string" && block.note !== "" ? block.note : undefined;
		if (isMediaKind(type) && typeof block.handle === "string") {
			if (note !== undefined) output.push({ type: "text", text: note });
			const extra: Record<string, unknown> = {};
			for (const [key, field] of Object.entries(block)) {
				if (
					key === "type" ||
					key === "handle" ||
					key === "mimeType" ||
					key === "size" ||
					key === "filename" ||
					key === "durationSec" ||
					key === "pageCount" ||
					key === "options" ||
					key === "note"
				) {
					continue;
				}
				extra[key] = field;
			}
			if (Object.keys(extra).length > 0) output.push({ type: "text", text: valueText(extra) });
			output.push({ type, handle: block.handle });
			return;
		}
		if (type === "video" && (typeof block.data === "string" || block.source !== undefined)) {
			output.push({ type: "text", text: "[Video unavailable]" });
			return;
		}
		if (type === "document" && (typeof block.data === "string" || block.source !== undefined)) {
			output.push({ type: "text", text: "[Document unavailable]" });
			return;
		}
		if ((type === "audio" || type === "image") && typeof block.data === "string") {
			if (note !== undefined) output.push({ type: "text", text: note });
			if (type === "image") {
				output.push(
					await prepareCodemodeImageField(
						{ data: block.data, mimeType: typeof block.mimeType === "string" ? block.mimeType : "" },
						images,
					),
				);
			} else {
				const { durationSec } = block;
				output.push({
					type: "audio",
					data: block.data,
					mimeType: typeof block.mimeType === "string" ? block.mimeType : "",
					...(typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
						? { durationSec }
						: {}),
				});
			}
			return;
		}
	}
	output.push({ type: "text", text: valueText(value) });
}

/** Decode an image field with the configured processor, or validate its portable header without one. */
export async function prepareCodemodeImageField(
	{ data, mimeType }: { data: string; mimeType: string },
	processor?: ImageProcessor,
): Promise<CodemodeOutputItem> {
	const stripped = data.replace(/\s+/g, "");
	let bytes: Uint8Array;
	try {
		bytes = fromBase64(stripped);
	} catch {
		return {
			type: "text",
			text: "[Image omitted: could not decode image.data (0 bytes); the settled value retains it.]",
		};
	}
	if (bytes.length === 0) {
		return {
			type: "text",
			text: "[Image omitted: could not decode image.data (0 bytes); the settled value retains it.]",
		};
	}
	if (processor !== undefined) {
		const decoded = await processor.prepare(bytes, mimeType, {
			maxWidth: 0xffffffff,
			maxHeight: 0xffffffff,
			maxBytes: Number.POSITIVE_INFINITY,
		});
		if (decoded !== undefined && (decoded.data === data || toBase64(bytes) === stripped)) {
			return { type: "image", data: decoded.data, mimeType: decoded.mimeType };
		}
		return {
			type: "text",
			text: `[Image omitted: could not decode image.data (${bytes.length} bytes); the settled value retains it.]`,
		};
	}
	const detected = detectSupportedImageMimeType(bytes);
	if (detected !== undefined && IMAGE_EXTENSIONS[detected] !== undefined) {
		return { type: "image", data: stripped, mimeType: detected };
	}
	return {
		type: "text",
		text: `[Image omitted: could not decode image.data (${bytes.length} bytes); the settled value retains it.]`,
	};
}

function recordToStoredMedia(record: CodemodeAttachmentRecord): StoredMedia {
	switch (record.kind) {
		case "video":
			return {
				type: "video",
				...(record.filename === undefined ? {} : { filename: record.filename }),
				blobRef: record.blobRef,
				sha256: record.sha256,
				size: record.size,
				mimeType: record.mimeType,
				...(record.durationSec === undefined ? {} : { durationSec: record.durationSec }),
				...(record.options === undefined ? {} : { options: record.options as unknown as VideoOptions }),
			};
		case "document":
			return {
				type: "document",
				filename: record.filename ?? "document",
				blobRef: record.blobRef,
				sha256: record.sha256,
				size: record.size,
				mimeType: record.mimeType,
				...(record.pageCount === undefined ? {} : { pageCount: record.pageCount }),
				...(record.options === undefined ? {} : { options: record.options as unknown as DocumentOptions }),
			};
		case "audio":
			return {
				type: "audio",
				...(record.filename === undefined ? {} : { filename: record.filename }),
				blobRef: record.blobRef,
				sha256: record.sha256,
				size: record.size,
				mimeType: record.mimeType,
				...(record.durationSec === undefined ? {} : { durationSec: record.durationSec }),
			};
		case "image":
			return {
				type: "image",
				blobRef: record.blobRef,
				sha256: record.sha256,
				size: record.size,
				mimeType: record.mimeType,
			};
	}
}

/** Build the default attachment resolver from a run's `attachments` map and optional `MediaBlobStore`. */
export function createAttachmentResolver(
	attachments: Readonly<Record<CodemodeAttachmentHandle, CodemodeAttachmentRecord>> | undefined,
	blobs: MediaBlobStore | undefined,
): CodemodeAttachmentResolver {
	return async (handle, expectedKind) => {
		const record = attachments === undefined || !Object.hasOwn(attachments, handle) ? undefined : attachments[handle];
		if (record === undefined || record.kind !== expectedKind) {
			return { kind: "missing_handle" };
		}
		if (blobs !== undefined) {
			const state = await blobs.verify(record.blobRef);
			if (state.kind !== "present") {
				return { kind: "missing_blob", ref: record.blobRef, reason: state.kind };
			}
		}
		return {
			kind: "resolved",
			media: recordToStoredMedia(record),
			summary: {
				handle,
				type: record.kind,
				mimeType: record.mimeType,
				size: record.size,
				...(record.filename === undefined ? {} : { filename: record.filename }),
			},
		};
	};
}

/** Validate inline audio base64 and sniffed MIME; externalize payloads above `MEDIA_INLINE_MAX_BYTES`. */
async function formatInlineAudio(
	{ data, mimeType: declaredMimeType, durationSec }: AudioContent,
	blobs: MediaBlobStore | undefined,
): Promise<PersistedContent> {
	const base64 = data.replace(/\s+/g, "");
	if (
		!declaredMimeType.toLowerCase().startsWith("audio/") ||
		base64.length === 0 ||
		base64.length % 4 !== 0 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
	) {
		return { type: "text", text: "[Audio omitted: expected base64 data and an audio MIME type.]" };
	}
	let bytes: Uint8Array;
	try {
		bytes = fromBase64(base64);
	} catch (error) {
		return { type: "text", text: `[Audio omitted: invalid base64 (${errorMessage(error)})]` };
	}
	let detected: string | undefined;
	try {
		detected = await detectMediaMime(mediaReader(bytes), declaredMimeType);
	} catch (error) {
		return { type: "text", text: `[Audio omitted: ${errorMessage(error)}]` };
	}
	if (detected === undefined || assertSupportedMedia(detected) !== "audio") {
		return { type: "text", text: `[Audio omitted: unsupported audio format (${declaredMimeType})]` };
	}
	const duration = durationSec === undefined ? {} : { durationSec };
	if (bytes.byteLength > MEDIA_INLINE_MAX_BYTES) {
		if (blobs === undefined) {
			return { type: "text", text: "[Audio omitted: exceeds inline size limit without a media blob store.]" };
		}
		const descriptor = await blobs.put(bytes, { mimeType: detected });
		return {
			type: "audio",
			blobRef: descriptor.ref,
			sha256: descriptor.sha256,
			size: descriptor.size,
			mimeType: descriptor.mimeType,
			...duration,
		};
	}
	return { type: "audio", data: base64, mimeType: detected, ...duration };
}

/**
 * Lay out the script's output so the model can tell items apart: with more than one text item, each starts with a
 * `==> text N/M <==` line; `console` lines follow all other output in one `<console_output>` block; opaque attachment
 * handles resolve through `resolveAttachment`.
 */
async function formatItems(
	output: readonly OutputItem[],
	resolveAttachment: CodemodeAttachmentResolver,
	blobs: MediaBlobStore | undefined,
): Promise<{ items: PersistedContent[]; attachments: CodemodeAttachmentSummary[] }> {
	const total = output.filter((item) => item.type === "text" && !item.console).length;
	const items: PersistedContent[] = [];
	const consoleLines: string[] = [];
	const seenHandles = new Set<string>();
	const attachments: CodemodeAttachmentSummary[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "text") {
			if (item.console) {
				consoleLines.push(item.text);
			} else {
				index++;
				items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
			}
			continue;
		}
		if ("handle" in item) {
			const kind = item.type === "imageHandle" ? "image" : item.type === "audioHandle" ? "audio" : item.type;
			const resolved = await resolveAttachment(item.handle, kind);
			switch (resolved.kind) {
				case "resolved":
					items.push(resolved.media);
					if (!seenHandles.has(resolved.summary.handle)) {
						seenHandles.add(resolved.summary.handle);
						attachments.push(resolved.summary);
					}
					break;
				case "missing_handle":
					items.push({
						type: "text",
						text: `[${capitalize(kind)} unavailable: missing attachment ${item.handle}]`,
					});
					break;
				case "missing_blob":
					items.push(mediaPlaceholder(kind, resolved.ref, resolved.reason));
					break;
			}
			continue;
		}
		if (item.type === "audio") {
			items.push(await formatInlineAudio(item, blobs));
			continue;
		}
		items.push(item);
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return { items, attachments };
}

/**
 * Join adjacent text items into one, each part starting on its own line. The separator check looks at the last
 * non-empty part, not the joined text: reading the end of a growing concatenation makes V8 copy it on every item, which
 * is quadratic.
 */
function joinAdjacentText(items: readonly PersistedContent[]): PersistedContent[] {
	const joined: PersistedContent[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

/**
 * Apply the token budget: when the combined text exceeds it, the text items become one item that keeps the start and
 * end of the text, and media follow it. Save both the complete text and just the part the model has not seen.
 */
async function truncate(
	items: readonly PersistedContent[],
	maxTokens: number,
	limits: Limits,
	write: OutputFile,
): Promise<{ items: PersistedContent[]; fullOutputPath?: string; omittedOutputPath?: string }> {
	const texts = items.filter((item): item is TextContent => item.type === "text").map((item) => item.text);
	const combined = texts.join("\n");
	// Within the limits too: a UTF-16 unit is at most 3 UTF-8 bytes, and the rest of the result is a few short lines.
	const budget = Math.min(maxTokens * CHARS_PER_TOKEN, Math.floor(limits.maxBytes / 4));
	const lineBudget = Math.floor((limits.maxLines - LINE_MARGIN) / 2);
	const lines = combined.split("\n").length;
	if (texts.length === 0 || (combined.length <= budget && lines <= 2 * lineBudget)) return { items: [...items] };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const head = combined.slice(0, headChars).split("\n").slice(0, lineBudget).join("\n");
	const tail = tailChars > 0 ? combined.slice(-tailChars).split("\n").slice(-lineBudget).join("\n") : "";
	const omitted = combined.slice(head.length, tail.length > 0 ? combined.length - tail.length : combined.length);
	let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${lines}\n\n${head}…${Math.ceil(omitted.length / CHARS_PER_TOKEN)} tokens truncated…${tail}`;
	const [spilled, recovery] = await Promise.all([write("output.txt", combined), write("omitted.txt", omitted)]);
	text +=
		recovery.kind === "saved"
			? `\n\n[Omitted output: ${recovery.path} (read this to recover only the missing middle; use offset/limit to page)]`
			: `\n\n[Could not save the omitted output: ${recovery.error}]`;
	text +=
		spilled.kind === "saved"
			? `\n\n[Full output: ${spilled.path} (read with offset/limit)]`
			: `\n\n[Could not save the full output: ${spilled.error}]`;
	return {
		items: [{ type: "text", text }, ...items.filter((item) => item.type !== "text")],
		...(spilled.kind === "saved" ? { fullOutputPath: spilled.path } : {}),
		...(recovery.kind === "saved" ? { omittedOutputPath: recovery.path } : {}),
	};
}

/**
 * Save each inline image to a file and put a text item with its path before it; an image shown twice is saved once.
 * Deferred blob-backed attachments are never re-encoded or duplicated as base64.
 */
async function saveImages(items: readonly PersistedContent[], write: OutputFile): Promise<PersistedContent[]> {
	const labels = new Map<string, Promise<string>>();
	const label = async ({ data, mimeType }: ImageContent, index: number): Promise<string> => {
		const bytes = fromBase64(data);
		const kind = `${mimeType}, ${bytes.length} bytes`;
		// A failed write must not discard the result of a script whose calls already ran: it becomes part of the label.
		const saved = await write(`image-${index}${IMAGE_EXTENSIONS[mimeType] ?? ".bin"}`, bytes);
		return saved.kind === "saved"
			? `[Image saved to ${saved.path} (${kind})]`
			: `[Image (${kind}) could not be saved: ${saved.error}]`;
	};
	const result = await Promise.all(
		items.map(async (item): Promise<PersistedContent[]> => {
			if (item.type !== "image" || isStoredMedia(item)) return [item];
			let pending = labels.get(item.data);
			if (pending === undefined) {
				pending = label(item, labels.size + 1);
				labels.set(item.data, pending);
			}
			return [{ type: "text", text: await pending }, item];
		}),
	);
	return result.flat();
}

function formatError(
	result: Extract<CodemodeResult, { ok: false }>,
	calls: readonly { name: string; status: string }[],
) {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	const summary =
		calls.length === 0
			? "No tool calls were made."
			: `Tool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(", ")}`;
	return `${head}\n\n${summary}`;
}

/** The script result's content, resolved attachment summaries, and, when cut, the paths of complete and omitted text. */
export async function formatResult(
	result: CodemodeResult,
	options: {
		/** Images `models.generateImages()` returned; when the script showed none, the result says so. */
		readonly generatedImages: number;
		readonly wallMs: number;
		readonly maxOutputTokens: number;
		readonly calls: readonly { name: string; status: string }[];
		readonly limits: Limits;
		readonly write: OutputFile;
		readonly attachments?: Readonly<Record<CodemodeAttachmentHandle, CodemodeAttachmentRecord>>;
		readonly blobs?: MediaBlobStore;
		readonly resolveAttachment?: CodemodeAttachmentResolver;
		readonly images?: ImageProcessor;
	},
): Promise<{
	content: PersistedContent[];
	fullOutputPath?: string;
	omittedOutputPath?: string;
	attachments?: CodemodeAttachmentSummary[];
}> {
	const output: OutputItem[] = [...result.output];
	if (result.ok && result.value !== undefined) await appendReturnValue(output, result.value, options.images);
	const resolver = options.resolveAttachment ?? createAttachmentResolver(options.attachments, options.blobs);
	const { items, attachments } = await formatItems(output, resolver, options.blobs);
	if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatError(result, options.calls)}` });
	const generated = options.generatedImages;
	if (generated > 0 && !items.some((item) => item.type === "image")) {
		items.push({
			type: "text",
			text: `Note: models.generateImages() returned ${generated} image${generated === 1 ? "" : "s"} that the script did not show. Show each image block of result.output with image(block).`,
		});
	}
	const { items: truncated, ...paths } = await truncate(
		joinAdjacentText(items),
		options.maxOutputTokens,
		options.limits,
		options.write,
	);
	// After truncation, which joins the text items and moves media after them, so each path stays next to its image.
	const content = joinAdjacentText(await saveImages(truncated, options.write));
	const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${(options.wallMs / 1000).toFixed(1)} seconds\nOutput:\n`;
	return {
		content: [{ type: "text", text: header }, ...content],
		...paths,
		...(attachments.length > 0 ? { attachments } : {}),
	};
}
