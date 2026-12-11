import type { JsonObject, ToolCall } from "./types.ts";

// These native client tools are not yet in the SDK's Responses item unions.
export const OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES = ["video_metadata_call", "video_read_call"] as const;
export type VideoCallName = (typeof OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES)[number];
export type VideoCallItem = JsonObject & {
	type: VideoCallName;
	id?: string;
	call_id: string;
	execution: "client" | "server";
};

export function isVideoCallName(name: string): name is VideoCallName {
	return name === OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES[0] || name === OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES[1];
}

/** Recover a native call only when its recorded wire item matches the tool call. */
export function getRecordedVideoCall(toolCall: ToolCall): VideoCallItem | undefined {
	if (!isVideoCallName(toolCall.name) || !toolCall.thoughtSignature) return undefined;
	const [callId, itemId] = toolCall.id.split("|");
	const raw = parseVideoJsonObject(toolCall.thoughtSignature);
	if (raw?.type === toolCall.name && raw.execution === "client" && raw.call_id === callId && raw.id === itemId) {
		return raw as VideoCallItem;
	}
	return undefined;
}

export function parseVideoJsonObject(text: string): JsonObject | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
	} catch {
		return undefined;
	}
}

export function parseVideoReadMedia(text: string): JsonObject | undefined {
	const payload = parseVideoJsonObject(text);
	return payload && (Object.hasOwn(payload, "frames") || Object.hasOwn(payload, "audio")) ? payload : undefined;
}
