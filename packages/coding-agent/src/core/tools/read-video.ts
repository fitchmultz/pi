import { constants } from "node:buffer";
import type { Api, Model, VideoOptions } from "@earendil-works/pi-ai";
import { googleFilesBaseUrl, hasVideoMetadata } from "@earendil-works/pi-ai/utils/google-video";
import { type Static, Type } from "typebox";

const timestamp = Type.Union([Type.Number(), Type.String()], {
	description: "Gemini only. Seconds, MM:SS or HH:MM:SS.",
});

export const readVideoSchema = Type.Object(
	{
		start: Type.Optional(timestamp),
		end: Type.Optional(timestamp),
		fps: Type.Optional(
			Type.Number({ description: "Override frame sampling. Astra: set fps alone. Gemini: up to 24 fps." }),
		),
		resolution: Type.Optional(Type.Enum(["low", "high"], { type: "string", description: "Gemini only." })),
		layers: Type.Optional(
			Type.Array(Type.Enum(["frames", "audio", "transcript"], { type: "string" }), { description: "Gemini only." }),
		),
		processing: Type.Optional(
			Type.Enum(["auto", "static", "agentic"], {
				type: "string",
				description: "Static is Gemini only. Omit start, end, fps and layers with auto or agentic.",
			}),
		),
	},
	{
		additionalProperties: false,
		description: "Omit for normal viewing and transcription. Only set to override video processing.",
	},
);

function timestampSeconds(input: number | string, field: "start" | "end"): number {
	let value: number;
	if (typeof input === "number") {
		value = input;
	} else {
		const text = input.trim();
		if (/^\d+(?:\.\d+)?s?$/i.test(text)) {
			value = Number.parseFloat(text);
		} else if (/^\d+:(?:[0-5]?\d:)?[0-5]?\d(?:\.\d+)?$/.test(text)) {
			value = text.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
		} else {
			throw new Error(`Invalid video.${field}: use seconds, MM:SS or HH:MM:SS.`);
		}
	}
	const micros = Math.round(value * 1_000_000);
	if (!Number.isFinite(micros) || value < 0) {
		throw new Error(`video.${field} must be non-negative and finite.`);
	}
	return micros / 1_000_000;
}

/** Preserve only explicit choices. The active model supplies defaults when it receives the video. */
export function readVideoOptions(input: Static<typeof readVideoSchema>): VideoOptions | undefined {
	const { resolution, processing } = input;
	const options = videoMetadata(input);
	if ((processing === "auto" || processing === "agentic") && hasVideoMetadata(options)) {
		throw new Error(`video.processing '${processing}' cannot be combined with start, end, fps or layers.`);
	}
	if (resolution !== undefined) {
		options.resolution = resolution;
	}
	if (processing !== undefined) {
		options.processing = processing;
	}
	return Object.keys(options).length > 0 ? options : undefined;
}

function videoMetadata({ start, end, fps, layers }: Static<typeof readVideoSchema>): VideoOptions {
	const options: VideoOptions = {};
	if (start !== undefined) {
		options.startSec = timestampSeconds(start, "start");
	}
	if (end !== undefined) {
		options.endSec = timestampSeconds(end, "end");
		if (options.endSec <= (options.startSec ?? 0)) {
			throw new Error("video.start must be earlier than video.end.");
		}
	}
	if (fps !== undefined) {
		if (!Number.isFinite(fps) || fps <= 0) {
			throw new Error("video.fps must be a positive, finite number.");
		}
		options.fps = fps;
	}
	if (layers !== undefined) {
		if (layers.length === 0) {
			throw new Error("video.layers must contain at least one layer.");
		}
		options.layers = [...new Set(layers)];
	}
	return options;
}

/** Custom operations have no local path. Only routes that send the original inline need the request cap. */
export function inlineVideoByteLimit(model: Model<Api> | undefined): number {
	let chars = constants.MAX_STRING_LENGTH;
	if (
		model?.input.includes("video") === true &&
		model.api !== "openai-responses" &&
		(googleFilesBaseUrl(model) ?? "") === ""
	) {
		chars = Math.min(chars, model.inputLimits?.maxRequestBytes ?? chars);
	}
	return Math.floor(chars / 4) * 3;
}
