import type { Api, Model, VideoContent } from "../types.ts";

/** The same container has different MIME spellings across video APIs. */
export function videoWireMimeType(mimeType: string, api: Api): string {
	const mime = mimeType.split(";", 1)[0].trim().toLowerCase();
	switch (mime) {
		case "video/quicktime":
		case "video/mov":
			return api === "google-vertex" ? "video/quicktime" : "video/mov";
		case "video/x-msvideo":
			return api === "openai-completions" || api === "google-vertex" ? mime : "video/avi";
		case "video/x-ms-wmv":
			return api === "openai-completions" ? mime : "video/wmv";
		default:
			return mime;
	}
}

/** Raw size of a local or base64 video, without allocating a decoded copy. */
export function videoByteLength(video: VideoContent): number | undefined {
	if (video.source) {
		return video.source.kind === "file" ? video.source.size : undefined;
	}
	const padding = Number(video.data.endsWith("=")) + Number(video.data.endsWith("=="));
	return Math.floor((video.data.length * 3) / 4) - padding;
}

function hasVideoOptions(options: VideoContent["options"]): boolean {
	return options !== undefined && Object.values<unknown>(options).some((value) => value !== undefined);
}

/** Check an inline-only request before reading a local file or sending SDK-supplied bytes. */
export function inlineVideoUnsupportedReason(
	video: VideoContent,
	model: Pick<Model<Api>, "api" | "provider">,
): string | undefined {
	const bytes = videoByteLength(video);
	if (bytes === undefined) {
		return "model requires inline video data";
	}
	if (hasVideoOptions(video.options)) {
		return "model does not support video options";
	}
	// Per-video limits, separate from the encoded request size.
	// https://platform.minimax.io/docs/api-reference/text-anthropic-api
	if (
		model.api === "anthropic-messages" &&
		(model.provider === "minimax" || model.provider === "minimax-cn") &&
		bytes > 50_000_000
	) {
		return "MiniMax accepts up to 50 MB per video; trim or compress the video";
	}
	// https://docs.bigmodel.cn/api-reference/模型-api/对话补全
	if (model.api === "openai-completions" && model.provider === "zai-coding-cn" && bytes > 200_000_000) {
		return "GLM accepts up to 200 MB per video; trim or compress the video";
	}
	return undefined;
}
