import type { Api, Model, TextContent, VideoContent } from "../types.ts";
import { videoOmission } from "../utils/transform-messages.ts";
import { inlineVideoUnsupportedReason } from "../utils/video.ts";

/** Do not forward local references or silently send an entire video instead of a requested clip. */
export function inlineVideo(
	video: VideoContent,
	role: "user" | "toolResult",
	model: Model<Api>,
): Extract<VideoContent, { data: string }> | TextContent {
	const reason = inlineVideoUnsupportedReason(video, model);
	if (reason !== undefined && reason !== "") {
		return videoOmission(role, reason);
	}
	return video.data === undefined ? videoOmission(role, "model requires inline video data") : video;
}
