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

function isGoogleModel(model: Model<Api>): boolean {
	return model.api === "google-interactions" || model.api === "google-generative-ai" || model.api === "google-vertex";
}

interface CandidateContext {
	model: Model<Api>;
	options: StreamOptions;
	google: boolean;
	canUpload: boolean;
}

function boundedModelForLimit(model: Model<Api>, limit: number | undefined): Model<Api> {
	if (limit === undefined || limit >= (model.inputLimits?.maxRequestBytes ?? Infinity)) {
		return model;
	}
	return { ...model, inputLimits: { ...model.inputLimits, maxRequestBytes: limit } };
}

function checkVideoSupport(
	part: FileMedia,
	model: Model<Api>,
	options: StreamOptions,
	google: boolean,
): { reason?: string; clientVideo?: boolean } {
	if (part.type !== "video") {
		return {};
	}
	if (model.api === "openai-responses") {
		return isChatGPTSignIn(model, options.apiKey)
			? { reason: "Sign in with ChatGPT does not support video" }
			: { clientVideo: true };
	}
	const reason = google ? googleVideoUnsupportedReason(model, part) : inlineVideoUnsupportedReason(part, model);
	return reason !== undefined && reason !== "" ? { reason } : {};
}

function groupUploadCandidates(candidates: readonly UploadCandidate[]): { slots: UploadCandidate[]; size: number }[] {
	// Multiple page selections from one file share an upload but keep their own options.
	const files = new Map<FileMedia | string, { slots: UploadCandidate[]; size: number }>();
	for (const slot of candidates) {
		const { part } = slot;
		const key =
			part.source?.kind === "file"
				? `${part.source.path.length}:${part.source.path}\0${part.source.size}\0${part.source.mtimeMs}\0${part.mimeType}`
				: part;
		const file = files.get(key) ?? { slots: [], size: 0 };
		file.slots.push(slot);
		file.size += slotSerializedBytes(part);
		files.set(key, file);
	}
	return [...files.values()].sort((a, b) => b.size - a.size);
}

async function checkLocalSource(part: FileMedia): Promise<string | undefined> {
	if (part.source?.kind !== "file") {
		return undefined;
	}
	// Check before reusing a cached URI, not only when streaming a new upload.
	const stats = await lstat(part.source.path).catch(() => undefined);
	if (!stats) {
		return `local ${part.type} file is missing or unreadable`;
	}
	if (!matchesMediaFile(part.source, stats)) {
		return `local ${part.type} file changed`;
	}
	return undefined;
}

/** File references stay in history. Only the current request gets bytes, a Files URI or a client video ID. */
export class VideoRuntime {
	readonly client = new ClientVideoRuntime();
	readonly files = new GoogleFiles();

	async prepare(
		model: Model<Api>,
		context: TranscriptContext,
		options: StreamOptions,
		cache?: RequestImageFitCache,
	): Promise<TranscriptContext> {
		// Check document routes, options and aggregate raw file limits before touching the filesystem.
		const messages = downgradeUnsupportedMedia(context.messages, model);
		const downgraded = messages !== context.messages ? { ...context, messages } : context;
		const canUpload = googleFilesBaseUrl(model) !== undefined;
		const limit = canUpload ? googleVideoRequestLimit(model) : model.inputLimits?.maxRequestBytes;
		const prepared = await this.prepareCandidates(downgraded, model, options, canUpload);
		let current = prepared.context;
		if (prepared.clientVideo) {
			current = await this.client.prepare(model, current, options.signal);
			this.attachClientPayloadHook(options, model);
		}
		if (prepared.candidates.length > 0 && limit !== undefined) {
			current = await this.fitGoogleFiles(current, prepared.candidates, model, options, limit);
		}
		const fitted = await fitContextImagesToRequestLimit(
			boundedModelForLimit(model, limit),
			current,
			cache,
			options.signal,
		);
		return this.inlineRemainingFiles(fitted, limit, options.signal);
	}

	private attachClientPayloadHook(options: StreamOptions, model: Model<Api>): void {
		const { onPayload, signal } = options;
		// Fit native video_read outputs against the final payload, including changes from extensions.
		const nextOnPayload: StreamOptions["onPayload"] = async (payload, target) => {
			const replacement = await onPayload?.(payload, target);
			return this.client.apply(replacement === undefined ? payload : replacement, model, signal);
		};
		options.onPayload = nextOnPayload;
	}

	private async prepareCandidates(
		context: TranscriptContext,
		model: Model<Api>,
		options: StreamOptions,
		canUpload: boolean,
	): Promise<{ context: TranscriptContext; candidates: UploadCandidate[]; clientVideo: boolean }> {
		const candidateContext: CandidateContext = { model, options, google: isGoogleModel(model), canUpload };
		const candidates: UploadCandidate[] = [];
		const state: { clientVideo: boolean } = { clientVideo: false };
		const prepared = await prepareFileMedia(context, async (part, role) => {
			const result = await this.prepareOneCandidate(part, role, candidateContext);
			if (result.clientVideo === true) {
				state.clientVideo = true;
			}
			if (result.candidate) {
				candidates.push(result.candidate);
			}
			return result.part;
		});
		return { context: prepared, candidates, clientVideo: state.clientVideo };
	}

	private async prepareOneCandidate(
		part: FileMedia,
		role: "user" | "toolResult",
		ctx: CandidateContext,
	): Promise<{ part: FileMedia | string; candidate?: UploadCandidate; clientVideo?: boolean }> {
		const support = checkVideoSupport(part, ctx.model, ctx.options, ctx.google);
		if (support.reason !== undefined) {
			return { part: support.reason };
		}
		if (support.clientVideo === true) {
			return { part, clientVideo: true };
		}
		if (!ctx.canUpload || (part.source && part.source.kind !== "file")) {
			return { part };
		}
		ctx.options.signal?.throwIfAborted();
		const sourceError = await checkLocalSource(part);
		if (sourceError !== undefined) {
			return { part: sourceError };
		}
		const required = await this.files.prepare(part, ctx.model, ctx.options);
		if (required !== undefined) {
			return { part: required };
		}
		return { part, candidate: { part, role } };
	}

	private inlineRemainingFiles(
		fitted: TranscriptContext,
		limit: number | undefined,
		signal: AbortSignal | undefined,
	): Promise<TranscriptContext> {
		let remaining = Math.min(MAX_V8_STRING_LENGTH, limit ?? Infinity);
		return prepareFileMedia(fitted, async (part) => {
			if (part.source && part.source.kind !== "file") {
				return part;
			}
			const size = part.source ? base64EncodedByteLength(part.source.size) : part.data.length;
			if (size > remaining) {
				return "exceeds inline request size limit";
			}
			const result = await readInline(part, signal);
			if (typeof result !== "string") {
				remaining -= size;
			}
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
		if (bytes <= limit) {
			return context;
		}
		const replacements = new Map<FileMedia, FileMedia | string>();
		for (const { slots, size } of groupUploadCandidates(candidates)) {
			if (bytes <= limit) {
				break;
			}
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
	if (part.source?.kind !== "file") {
		return part;
	}
	const { source, ...metadata } = part;
	signal?.throwIfAborted();
	let handle: FileHandle | undefined;
	try {
		handle = await openMediaFile(source);
		if (!matchesMediaFile(source, await handle.stat())) {
			return `local ${part.type} file changed`;
		}
		const data = await handle.readFile({ encoding: "base64", signal });
		if (!matchesMediaFile(source, await handle.stat())) {
			return `local ${part.type} file changed`;
		}
		return { ...metadata, data };
	} catch {
		signal?.throwIfAborted();
		return `local ${part.type} file is missing or unreadable`;
	} finally {
		await handle?.close();
	}
}
