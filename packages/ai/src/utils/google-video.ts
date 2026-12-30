import type { Api, Model, VideoContent, VideoOptions } from "../types.ts";
import { isGeminiHeliumModelId } from "./gemini.ts";
import {
	CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES,
	cloudflareGoogleAiStudioBase,
	GOOGLE_MAX_REQUEST_BYTES,
} from "./request-limits.ts";
import { videoByteLength, videoWireMimeType } from "./video.ts";

/** The Files API puts /upload before /v1beta, including on Google AI Studio gateway routes. */
export function googleFilesBaseUrl(model: Model<Api>): string | undefined {
	if (
		model.provider === "google-ai-ultra" ||
		(model.api !== "google-generative-ai" && model.api !== "google-interactions")
	) {
		return undefined;
	}
	return filesEndpoint(model.baseUrl);
}
function filesEndpoint(baseUrl: string): string | undefined {
	const url = URL.parse(baseUrl === "" ? "https://generativelanguage.googleapis.com" : baseUrl);
	if (!url || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
		return undefined;
	}
	if (url.origin === "https://generativelanguage.googleapis.com") {
		return url.origin;
	}
	return url.origin === "https://gateway.ai.cloudflare.com" ? cloudflareGoogleAiStudioBase(url.href) : undefined;
}

/** Bound Gemini Developer API requests by the transport as well as any configured model limit. */
export function googleVideoRequestLimit(model: Model<Api>): number {
	const limit =
		cloudflareGoogleAiStudioBase(model.baseUrl) !== undefined
			? CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES
			: GOOGLE_MAX_REQUEST_BYTES;
	return Math.min(model.inputLimits?.maxRequestBytes ?? Infinity, limit);
}

/** Vertex documents fewer models for nested video than for top-level video processing. */
export function supportsVertexVideoToolResults(modelId: string): boolean {
	// https://docs.cloud.google.com/gemini/platform/models/tools/function-calling#multimodal
	return /gemini-4-(?:neon|carbon|hydrogen)(?:-|$)/.test(modelId);
}

// https://aistudio.google.com/docs/video-understanding#agentic-video-understanding
// The Developer API also accepts agentic on 3.5/3.7 Flash and 4 Argon (verified with inline video).
export function supportsGoogleAgenticVideo(model: Model<Api>): boolean {
	if (isGeminiHeliumModelId(model.id)) {
		return true;
	}
	if (model.api === "google-vertex") {
		return supportsVertexVideoToolResults(model.id);
	}
	return /gemini-(?:4-|3\.[5-8]-flash|pro-latest$)/.test(model.id);
}

export function hasVideoMetadata(options: VideoOptions): boolean {
	return (
		options.startSec !== undefined ||
		options.endSec !== undefined ||
		options.fps !== undefined ||
		Boolean(options.layers)
	);
}

function hasVideoSetting(value: unknown): boolean {
	return typeof value === "string" && value.length > 0;
}

/** Apply defaults per request, never to the replayable attachment. */
export function googleVideoOptions(model: Model<Api>, options: VideoOptions = {}): VideoOptions {
	const helium = isGeminiHeliumModelId(model.id);
	const high = helium || /gemini-(?:[34][.-]|pro-latest$)/.test(model.id);
	const auto =
		!hasVideoSetting(options.processing) &&
		!hasVideoMetadata(options) &&
		(helium || (supportsGoogleAgenticVideo(model) && googleFilesBaseUrl(model) !== undefined));
	return {
		...options,
		...(high && !hasVideoSetting(options.resolution) && { resolution: "high" }),
		...(auto && { processing: "auto" }),
	};
}

/** Check a local recording before upload or an SDK attachment before wire projection. */
export function googleVideoUnsupportedReason(model: Model<Api>, video: VideoContent): string | undefined {
	if (video.source?.kind === "client") {
		return "Gemini cannot read a client video ID";
	}
	if (video.source?.kind === "uri") {
		const url = URL.parse(video.source.uri);
		if (!url || url.host === "" || url.protocol === "file:") {
			return "Gemini requires a remote video URI";
		}
	}
	const mime = videoWireMimeType(video.mimeType, model.api);
	if (!mime.startsWith("video/")) {
		return "expected a video MIME type";
	}
	return vertexVideoIssue(model, video, mime) ?? videoOptionsIssue(model, video.options);
}

function vertexVideoIssue(model: Model<Api>, video: VideoContent, mime: string): string | undefined {
	// https://docs.cloud.google.com/gemini/platform/models/capabilities/video-understanding
	if (model.api === "google-vertex") {
		if (["video/x-matroska", "video/x-msvideo", "video/avi"].includes(mime)) {
			return `Vertex does not support ${mime}`;
		}
		const bytes = videoByteLength(video);
		if (bytes !== undefined && bytes > 256_000_000) {
			return "Vertex accepts up to 256 MB per inline video";
		}
		if (video.options?.layers && !supportsGoogleAgenticVideo(model)) {
			return "model does not support video layers";
		}
	}
	return undefined;
}
function videoOptionsIssue(model: Model<Api>, options: VideoOptions | undefined): string | undefined {
	if (!options) {
		return undefined;
	}
	const { processing } = options;
	const intervalIssue = videoIntervalIssue(options);
	if (intervalIssue !== undefined) {
		return intervalIssue;
	}
	if (hasVideoSetting(options.resolution) && /gemini-2[.-]/.test(model.id)) {
		return "per-video resolution requires Gemini 3+";
	}
	if (processing === "agentic" || processing === "auto") {
		if (hasVideoMetadata(options)) {
			return "clipping, fps and layers require static processing";
		}
		if (!supportsGoogleAgenticVideo(model)) {
			return `model does not support ${processing} video processing`;
		}
	}
	return undefined;
}

function videoIntervalIssue({ startSec, endSec, fps }: VideoOptions): string | undefined {
	if (fps !== undefined && (!Number.isFinite(fps) || fps <= 0 || fps > 24)) {
		return "Gemini requires fps greater than 0 and at most 24";
	}
	if (
		(startSec !== undefined && !Number.isFinite(startSec)) ||
		(endSec !== undefined && !Number.isFinite(endSec)) ||
		(startSec ?? 0) < 0 ||
		(endSec !== undefined && endSec <= (startSec ?? 0))
	) {
		return "invalid video interval";
	}

	return undefined;
}
