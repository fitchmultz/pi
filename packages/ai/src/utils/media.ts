import type { ResponseInputAudioFormat } from "openai/resources/responses/responses.js";
import type { Api, AudioContent, InputContent, JsonObject, TextContent, ToolCall } from "../types.ts";

/** Explain why the current request cannot include a video without changing the stored attachment. */
export function videoOmission(role: "user" | "toolResult", reason = "model does not support video"): TextContent {
	return { type: "text", text: `(${role === "user" ? "" : "tool "}video omitted: ${reason})` };
}

/** Normalize common recording aliases before applying the target API's format rules. */
function canonicalizeAudioMimeType(mimeType: string): string {
	const type = mimeType.split(";", 1)[0].trim().toLowerCase();
	switch (type) {
		case "audio/wave":
		case "audio/vnd.wave":
		case "audio/x-wav":
			return "audio/wav";
		case "audio/mp3":
		case "audio/mpga":
		case "audio/x-mp3":
			return "audio/mpeg";
		case "audio/m4a":
		case "audio/x-m4a":
			return "audio/mp4";
		case "application/ogg":
			return "audio/ogg";
		case "audio/x-flac":
			return "audio/flac";
		case "audio/x-aiff":
			return "audio/aiff";
		case "audio/x-aac":
			return "audio/aac";
		default:
			return type;
	}
}

// https://developers.openai.com/api/docs/guides/audio-understanding
// The 50 MiB limit includes the entire data URL. Raw PCM also needs a sample rate.
const RESPONSES_AUDIO_URL_BYTES = 50 * 1024 * 1024;

// The same guide caps combined decoded audio at 64 MiB. Codex measures 24 kHz mono PCM16:
// https://github.com/openai/codex/blob/main/codex-rs/utils/audio/src/lib.rs
export const RESPONSES_AUDIO_SAMPLE_RATE = 24_000;
const RESPONSES_AUDIO_REQUEST_SAMPLES = (64 * 1024 * 1024) / 2;

// Native video attaches measured samples to its audio object without changing the wire shape.
// The shared key also works when the decoder and provider load through different bundles.
export const RESPONSES_AUDIO_SAMPLES = Symbol.for("pi.ai.responsesAudioSamples");

function recordingType(mimeType: string): ResponseInputAudioFormat.EncodedAudioFormatParam["type"] | undefined {
	const type = canonicalizeAudioMimeType(mimeType);
	switch (type) {
		case "audio/wav":
		case "audio/mpeg":
		case "audio/mp4":
		case "audio/webm":
		case "audio/ogg":
			return type;
	}
}

export function isResponsesApi(api: Api): boolean {
	return api === "openai-responses" || api === "openai-codex-responses" || api === "azure-openai-responses";
}

export function responsesAudioPrefix(mimeType: string): string {
	return `data:${mimeType};base64,`;
}

function maxBase64Chars(type: string): number {
	return RESPONSES_AUDIO_URL_BYTES - responsesAudioPrefix(type).length;
}

/** Maximum base64 length for an inline Responses recording, with the canonical MIME prefix reserved. */
export function responsesAudioMaxBase64Chars(api: Api, mimeType: string): number | undefined {
	if (!isResponsesApi(api)) {
		return undefined;
	}
	const type = recordingType(mimeType);
	return type === undefined ? undefined : maxBase64Chars(type);
}

function projectOpenAIAudio(api: Api, mimeType: string, base64Length: number): string | TextContent {
	const type = recordingType(mimeType);
	if (api === "openai-completions") {
		return type === "audio/wav" || type === "audio/mpeg"
			? type
			: { type: "text", text: "(audio omitted: Chat Completions requires WAV or MP3)" };
	}
	if (type === undefined) {
		return { type: "text", text: "(audio omitted: Responses requires WAV, MP3, M4A, WebM or Ogg)" };
	}
	if (base64Length > maxBase64Chars(type)) {
		return { type: "text", text: "(audio omitted: Responses inline audio exceeds 50 MiB)" };
	}
	return type;
}

function audioProjector(api: Api) {
	if (api === "openai-completions" || isResponsesApi(api)) {
		return projectOpenAIAudio;
	}
	if (api === "google-vertex" || api === "google-generative-ai" || api === "google-interactions") {
		return projectGoogleAudio;
	}
	return;
}

export function responsesAudioRequestOmissionText(role: "user" | "toolResult"): string {
	return `(${role === "user" ? "" : "tool "}audio omitted: exceeds the combined audio input limit of 64 MiB decoded audio)`;
}

/** Convert measured duration to the number of samples charged by Responses. */
export function responsesAudioSamples(durationSec: number | undefined): number | undefined {
	if (durationSec === undefined || !Number.isFinite(durationSec) || durationSec <= 0) {
		return undefined;
	}
	// Ceil genuine fractions without adding a sample when an exact sample duration rounds up.
	const whole = Math.floor(durationSec * RESPONSES_AUDIO_SAMPLE_RATE);
	return durationSec > whole / RESPONSES_AUDIO_SAMPLE_RATE ? whole + 1 : whole;
}

/** Spend a shared decoded audio allowance, newest first. Unmeasured clips pass through. */
export function responsesAudioRequestBudget() {
	let remaining = RESPONSES_AUDIO_REQUEST_SAMPLES;
	return (samples: number | undefined): boolean => {
		if (samples === undefined) {
			return true;
		}
		if (samples > remaining) {
			return false;
		}
		remaining -= samples;
		return true;
	};
}

/** Fit accepted recordings against one Responses request budget. Call newest first. */
export function responsesAudioRequestProjector() {
	const fits = responsesAudioRequestBudget();
	return (block: AudioContent, role: "user" | "toolResult"): AudioContent | TextContent =>
		fits(responsesAudioSamples(block.durationSec))
			? block
			: { type: "text", text: responsesAudioRequestOmissionText(role) };
}

/** Fit and serialize the same audio blocks without building a data URL just to measure it. */
export function projectAudio(content: InputContent[], api: Api): InputContent[] {
	const project = audioProjector(api);
	if (!project) {
		return content;
	}
	let projected: InputContent[] | undefined;
	for (let index = 0; index < content.length; index++) {
		const block = content[index];
		if (block.type !== "audio") {
			continue;
		}
		const mimeType = project(api, block.mimeType, block.data.length);
		if (mimeType === block.mimeType) {
			continue;
		}
		projected ??= content.slice();
		projected[index] = typeof mimeType === "string" ? { ...block, mimeType } : mimeType;
	}
	return projected ?? content;
}

function projectGoogleAudio(api: Api, mimeType: string): string | TextContent {
	const type = canonicalizeAudioMimeType(mimeType);
	// Both GenerateContent and Interactions reject generic binary input (HTTP 400)
	// but decode additional audio types such as audio/amr beyond the published lists.
	if (type === "application/octet-stream") {
		return { type: "text", text: "(audio omitted: Gemini requires a specific audio MIME type)" };
	}
	// https://docs.cloud.google.com/gemini/platform/models/capabilities/audio-understanding
	if (api === "google-vertex") {
		return type === "audio/aac" ? "audio/x-aac" : type;
	}
	// https://aistudio.google.com/docs/audio
	return type === "audio/mp4" ? "audio/m4a" : type;
}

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
	if (!isVideoCallName(toolCall.name) || toolCall.thoughtSignature === undefined || toolCall.thoughtSignature === "") {
		return undefined;
	}
	const [callId, itemId] = toolCall.id.split("|");
	const raw = parseVideoJsonObject(toolCall.thoughtSignature);
	if (matchesVideoCall(raw, toolCall.name, callId, itemId)) {
		return raw;
	}
	return undefined;
}

function matchesVideoCall(
	raw: JsonObject | undefined,
	name: VideoCallName,
	callId: string,
	itemId: string | undefined,
): raw is VideoCallItem {
	return raw?.type === name && raw.execution === "client" && raw.call_id === callId && raw.id === itemId;
}

function isParsedObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function parseVideoJsonObject(text: string): JsonObject | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return isParsedObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function parseVideoReadMedia(text: string): JsonObject | undefined {
	const payload = parseVideoJsonObject(text);
	return payload && (Object.hasOwn(payload, "frames") || Object.hasOwn(payload, "audio")) ? payload : undefined;
}
