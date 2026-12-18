import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import {
	type Api,
	isChatGPTSignIn,
	type Model,
	ModelsError,
	type StreamOptions,
	type TranscriptContext,
	type VideoContent,
} from "@earendil-works/pi-ai";
import {
	googleFilesBaseUrl,
	googleVideoRequestLimit,
	googleVideoUnsupportedReason,
} from "@earendil-works/pi-ai/utils/google-video";
import { downgradeUnsupportedMedia } from "@earendil-works/pi-ai/utils/transform-messages";
import { inlineVideoUnsupportedReason } from "@earendil-works/pi-ai/utils/video";
import { matchesVideoFile } from "../../utils/video-file.ts";
import { measureInlineRequestBytes } from "../request-image-budget.ts";
import { settleRuntimeCleanup } from "../runtime-cleanup.ts";
import { base64EncodedByteLength, MAX_V8_STRING_LENGTH } from "../session-archive.ts";
import { ClientVideoRuntime } from "./client.ts";
import { GoogleVideoFiles } from "./google-files.ts";
import { prepareVideos } from "./prepare.ts";

/** Local video references stay in history. Only this request gets bytes, a Files URI or a client ID. */
export class VideoRuntime {
	readonly client = new ClientVideoRuntime();
	private readonly files = new GoogleVideoFiles();

	async prepare(model: Model<Api>, context: TranscriptContext, options: StreamOptions): Promise<TranscriptContext> {
		if (!model.input.includes("video")) {
			return { ...context, messages: downgradeUnsupportedMedia(context.messages, model) };
		}
		if (model.api === "openai-responses") {
			if (isChatGPTSignIn(model, options.apiKey)) {
				return prepareVideos(context, () => "Sign in with ChatGPT does not support video");
			}
			const prepared = await this.client.prepare(model, context, options.signal);
			const { onPayload, signal } = options;
			// Fit native video_read outputs against the final payload, including changes from extensions.
			options.onPayload = async (payload, target) => {
				const replacement = await onPayload?.(payload, target);
				return this.client.apply(replacement === undefined ? payload : replacement, model, signal);
			};
			return prepared;
		}

		const google =
			model.api === "google-interactions" || model.api === "google-generative-ai" || model.api === "google-vertex";
		const canUpload = googleFilesBaseUrl(model) !== undefined;
		const limit = canUpload ? googleVideoRequestLimit(model) : model.inputLimits?.maxRequestBytes;
		let remaining = Math.min(MAX_V8_STRING_LENGTH, limit ?? Infinity);
		let inlineBytes: number | undefined;
		return prepareVideos(context, async (video) => {
			const unsupported = google
				? googleVideoUnsupportedReason(model, video)
				: inlineVideoUnsupportedReason(video, model);
			if (unsupported) return unsupported;
			if (canUpload) {
				inlineBytes ??= measureInlineRequestBytes(downgradeUnsupportedMedia(context.messages, model));
			}
			const result = await this.materialize(video, model, options, remaining, inlineBytes);
			if (typeof result !== "string" && result.data !== undefined) remaining -= result.data.length;
			return result;
		});
	}

	private async materialize(
		video: VideoContent,
		model: Model<Api>,
		options: StreamOptions,
		remaining: number,
		inlineBytes?: number,
	): Promise<VideoContent | string> {
		const { source } = video;
		if (source && source.kind !== "file") return video;
		options.signal?.throwIfAborted();
		let handle: FileHandle | undefined;
		try {
			if (source) {
				handle = await open(source.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
				if (!matchesVideoFile(source, await handle.stat())) return "local video file changed";
			}
			if (inlineBytes !== undefined) {
				const upload = await this.files.prepare(video, model, options, inlineBytes);
				if (upload !== undefined) return upload;
			}
			const size = source ? base64EncodedByteLength(source.size) : video.data.length;
			if (size > remaining) return "exceeds inline request size limit";
			if (!source || !handle) return video;
			const data = await handle.readFile({ encoding: "base64", signal: options.signal });
			if (!matchesVideoFile(source, await handle.stat())) return "local video file changed";
			return { type: "video", mimeType: video.mimeType, data, ...(video.options && { options: video.options }) };
		} catch (error) {
			options.signal?.throwIfAborted();
			if (error instanceof ModelsError) throw error;
			return "local video file is missing or unreadable";
		} finally {
			await handle?.close();
		}
	}

	dispose(): Promise<void> {
		return settleRuntimeCleanup(this.client.dispose(), this.files.dispose());
	}
}
