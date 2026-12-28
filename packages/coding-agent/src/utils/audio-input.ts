import { constants } from "node:buffer";
import type { Api, Model } from "@earendil-works/pi-ai";
import { responsesAudioMaxBase64Chars } from "@earendil-works/pi-ai/utils/media";

/** Raw bytes that can fit one base64 string, before the request fitter accounts for other messages. */
export function audioInputByteLimit(mimeType: string, model?: Model<Api>): number {
	let chars = constants.MAX_STRING_LENGTH;
	// Preserve recordings for a later switch when the current model receives only a placeholder.
	if (model?.input.includes("audio") === true) {
		chars = Math.min(
			chars,
			model.inputLimits?.maxRequestBytes ?? Infinity,
			responsesAudioMaxBase64Chars(model.api, mimeType) ?? Infinity,
		);
	}
	return Math.floor(chars / 4) * 3;
}

export function checkAudioInputSize(path: string, bytes: number, limit: number): void {
	if (bytes > limit) {
		throw new Error(
			`Audio file ${path} is too large to attach. Trim the recording to ${limit} bytes or less and try again.`,
		);
	}
}
