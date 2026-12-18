import type {
	ChatCompletionContentPartInputAudio,
	ChatCompletionContentPartText,
} from "openai/resources/chat/completions.js";
import type {
	ResponseInputAudioFormat,
	ResponseInputAudioURL,
	ResponseInputText,
} from "openai/resources/responses/responses.js";
import type { AudioContent } from "../types.ts";

// https://developers.openai.com/api/docs/guides/audio-understanding
// Raw PCM needs a sample rate, which an AudioContent block does not carry.
function recordingType(mimeType: string): ResponseInputAudioFormat.EncodedAudioFormatParam["type"] | undefined {
	const type = mimeType.split(";", 1)[0].trim().toLowerCase();
	switch (type) {
		case "audio/wav":
		case "audio/mpeg":
		case "audio/mp4":
		case "audio/webm":
		case "audio/ogg":
			return type;
		case "audio/wave":
		case "audio/vnd.wave":
		case "audio/x-wav":
			return "audio/wav";
		case "audio/mp3":
		case "audio/x-mp3":
			return "audio/mpeg";
		case "audio/m4a":
		case "audio/x-m4a":
			return "audio/mp4";
		case "application/ogg":
			return "audio/ogg";
	}
}

export function responsesAudio(block: AudioContent): ResponseInputAudioURL | ResponseInputText {
	const type = recordingType(block.mimeType);
	return type
		? { type: "input_audio", audio_url: `data:${type};base64,${block.data}` }
		: { type: "input_text", text: "(audio omitted: Responses requires WAV, MP3, M4A, WebM or Ogg)" };
}

export function completionsAudio(
	block: AudioContent,
): ChatCompletionContentPartInputAudio | ChatCompletionContentPartText {
	const type = recordingType(block.mimeType);
	if (type !== "audio/wav" && type !== "audio/mpeg") {
		return { type: "text", text: "(audio omitted: Chat Completions requires WAV or MP3)" };
	}
	return { type: "input_audio", input_audio: { format: type === "audio/wav" ? "wav" : "mp3", data: block.data } };
}
