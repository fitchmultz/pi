import { type FileHandle, lstat } from "node:fs/promises";
import {
	type Api,
	isChatGPTSignIn,
	type Model,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	googleFilesBaseUrl,
	googleVideoRequestLimit,
	googleVideoUnsupportedReason,
} from "@earendil-works/pi-ai/utils/google-video";
import { downgradeUnsupportedMedia } from "@earendil-works/pi-ai/utils/transform-messages";
import { inlineVideoUnsupportedReason } from "@earendil-works/pi-ai/utils/video";
import { matchesMediaFile, openMediaFile } from "../../utils/media-file.ts";
import {
	fitContextImagesToRequestLimit,
	measureInlineRequestBytes,
	type RequestImageFitCache,
	slotSerializedBytes,
} from "../request-image-budget.ts";
import { settleRuntimeCleanup } from "../runtime-cleanup.ts";
import { base64EncodedByteLength, MAX_V8_STRING_LENGTH } from "../session-archive.ts";
import { ClientVideoRuntime } from "./client.ts";
import { GoogleFiles } from "./google-files.ts";
import { type FileMedia, fileOmission, prepareFileMedia } from "./prepare.ts";

interface UploadCandidate {
	part: FileMedia;
	role: "user" | "toolResult";
}

/** File references stay in history. Only the current request gets bytes, a Files URI or a client video ID. */
export class VideoRuntime {
	readonly client = new ClientVideoRuntime();
	private readonly files = new GoogleFiles();

	async prepare(
		model: Model<Api>,
		context: TranscriptContext,
		options: StreamOptions,
		cache?: RequestImageFitCache,
	): Promise<TranscriptContext> {
		// Check document routes, options and aggregate raw file limits before touching the filesystem.
		const messages = downgradeUnsupportedMedia(context.messages, model);
		if (messages !== context.messages) context = { ...context, messages };
		const google =
			model.api === "google-interactions" || model.api === "google-generative-ai" || model.api === "google-vertex";
		const canUpload = googleFilesBaseUrl(model) !== undefined;
		const limit = canUpload ? googleVideoRequestLimit(model) : model.inputLimits?.maxRequestBytes;
		const candidates: UploadCandidate[] = [];
		let clientVideo = false;
		context = await prepareFileMedia(context, async (part, role) => {
			if (part.type === "video") {
				if (model.api === "openai-responses") {
					if (isChatGPTSignIn(model, options.apiKey)) return "Sign in with ChatGPT does not support video";
					clientVideo = true;
					return part;
				}
				const reason = google
					? googleVideoUnsupportedReason(model, part)
					: inlineVideoUnsupportedReason(part, model);
				if (reason) return reason;
			}
			if (!canUpload || (part.source && part.source.kind !== "file")) return part;
			options.signal?.throwIfAborted();
			if (part.source) {
				// Check before reusing a cached URI, not only when streaming a new upload.
				const stats = await lstat(part.source.path).catch(() => undefined);
				if (!stats) return `local ${part.type} file is missing or unreadable`;
				if (!matchesMediaFile(part.source, stats)) return `local ${part.type} file changed`;
			}
			const required = await this.files.prepare(part, model, options);
			if (required !== undefined) return required;
			candidates.push({ part, role });
			return part;
		});
		if (clientVideo) {
			context = await this.client.prepare(model, context, options.signal);
			const { onPayload, signal } = options;
			// Fit native video_read outputs against the final payload, including changes from extensions.
			options.onPayload = async (payload, target) => {
				const replacement = await onPayload?.(payload, target);
				return this.client.apply(replacement === undefined ? payload : replacement, model, signal);
			};
		}
		if (candidates.length && limit !== undefined) {
			context = await this.fitGoogleFiles(context, candidates, model, options, limit);
		}
		const bounded =
			limit !== undefined && limit < (model.inputLimits?.maxRequestBytes ?? Infinity)
				? { ...model, inputLimits: { ...model.inputLimits, maxRequestBytes: limit } }
				: model;
		const fitted = await fitContextImagesToRequestLimit(bounded, context, cache, options.signal);
		let remaining = Math.min(MAX_V8_STRING_LENGTH, limit ?? Infinity);
		return prepareFileMedia(fitted, async (part) => {
			if (part.source && part.source.kind !== "file") return part;
			const size = part.source ? base64EncodedByteLength(part.source.size) : part.data.length;
			if (size > remaining) return "exceeds inline request size limit";
			const result = await readInline(part, options.signal);
			if (typeof result !== "string") remaining -= size;
			return result;
		});
	}

	private async fitGoogleFiles(
		context: TranscriptContext,
		candidates: UploadCandidate[],
		model: Model<Api>,
		options: StreamOptions,
		limit: number,
	): Promise<TranscriptContext> {
		// Required uploads are already URIs. Move the largest remaining inputs first and stop once the rest fit.
		let bytes = measureInlineRequestBytes(context.messages);
		if (bytes <= limit) return context;
		// Multiple page selections from one file share an upload but keep their own options.
		const files = new Map<FileMedia | string, { slots: UploadCandidate[]; size: number }>();
		for (const slot of candidates) {
			const { part } = slot;
			const key = part.source ? JSON.stringify([part.source, part.mimeType]) : part;
			const file = files.get(key) ?? { slots: [], size: 0 };
			file.slots.push(slot);
			file.size += slotSerializedBytes(part);
			files.set(key, file);
		}
		const replacements = new Map<FileMedia, FileMedia | string>();
		for (const { slots, size } of [...files.values()].sort((a, b) => b.size - a.size)) {
			if (bytes <= limit) break;
			const before = bytes;
			bytes -= size;
			for (const { part, role } of slots) {
				const result = replacements.get(part) ?? (await this.files.prepare(part, model, options, before)) ?? part;
				replacements.set(part, result);
				bytes += slotSerializedBytes(typeof result === "string" ? fileOmission(part, role, result) : result);
			}
		}
		return prepareFileMedia(context, (part) => replacements.get(part) ?? part);
	}

	dispose(): Promise<void> {
		return settleRuntimeCleanup(this.client.dispose(), this.files.dispose());
	}
}

async function readInline(part: FileMedia, signal?: AbortSignal): Promise<FileMedia | string> {
	if (part.source?.kind !== "file") return part;
	const { source, ...metadata } = part;
	signal?.throwIfAborted();
	let handle: FileHandle | undefined;
	try {
		handle = await openMediaFile(source);
		if (!matchesMediaFile(source, await handle.stat())) return `local ${part.type} file changed`;
		const data = await handle.readFile({ encoding: "base64", signal });
		if (!matchesMediaFile(source, await handle.stat())) return `local ${part.type} file changed`;
		return { ...metadata, data };
	} catch {
		signal?.throwIfAborted();
		return `local ${part.type} file is missing or unreadable`;
	} finally {
		await handle?.close();
	}
}
