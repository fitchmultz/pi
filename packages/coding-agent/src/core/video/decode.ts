/** Decode only the slices requested by native Responses video calls. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { OpenAIClientVideoMedia, OpenAIClientVideoMetadata } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { Guard } from "typebox/guard";
import { type MediaFile, matchesMediaFile, mediaFileSource } from "../../utils/media-file.ts";

export const metadataParameters = Type.Object({ video_id: Type.String() }, { additionalProperties: false });
const dimension = Type.Integer({ minimum: 1 });
export const readParameters = Type.Object(
	{
		video_id: Type.String(),
		start_seconds: Type.Number({ minimum: 0 }),
		end_seconds: Type.Number({ exclusiveMinimum: 0 }),
		modalities: Type.Array(Type.Enum(["frames", "audio"], { type: "string" }), { minItems: 1 }),
		frames: Type.Optional(
			Type.Object(
				{
					fps: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
					size: Type.Optional(
						Type.Object({ width: dimension, height: dimension }, { additionalProperties: false }),
					),
					crop: Type.Optional(
						Type.Object(
							{
								x: Type.Integer({ minimum: 0 }),
								y: Type.Integer({ minimum: 0 }),
								width: dimension,
								height: dimension,
							},
							{ additionalProperties: false },
						),
					),
				},
				{ additionalProperties: false },
			),
		),
		compression: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
	},
	{ additionalProperties: false },
);

export type ClientVideoRead = {
	output: OpenAIClientVideoMedia;
	bytes: number;
	audioBytes: number;
	tileNotice?: string;
};
type Frames = NonNullable<OpenAIClientVideoMedia["frames"]>;

// A video_read_call_output can contain media or text, but not both.
export const tileMessage = (content: string): { role: "user"; content: string } => ({
	role: "user",
	content,
});
export const tileMessageBytes = (notice: string | undefined): number =>
	notice === undefined ? 0 : Buffer.byteLength(JSON.stringify(tileMessage(notice))) + 1;

const exec = promisify(execFile);
const MiB = 1024 * 1024;
// https://developers.openai.com/api/docs/guides/tools-video-understanding
export const clientVideoAudioBudget = 64 * MiB;
const mediaItemLimit = 50 * MiB;
// Keep the existing 30 s recovery deadline: a stalled probe or decode can emit no bytes
// and never hit maxBuffer. Kill it so Astra can retry with a shorter interval.
const decodeTimeoutMs = 30_000;
// DCI 8K frames are at most 8192 pixels wide.
const maxFrameDimension = 8192;
// Bound the total pixels in the selected, cropped and resized output.
const maxSlicePixels = 256 * MiB;
// ResponseVideoMediaInput.frames: https://developers.openai.com/api/reference/resources/responses/methods/create/
const maxReadFrames = 16_384;
const audioRate = 24_000;
const audioChannels = 2;
const pcmBytesPerSecond = audioRate * audioChannels * 2;
const minAudioSamples = audioRate / 80;
const wavHeaderBytes = 44;
const shortSlice =
	"The video slice is too large. Request a shorter interval. For a single frame, read adjacent frames.crop regions in separate turns without frames.size.";
// Do not let a playlist or manifest disguised as a video open other resources.
const demuxerOptions = [
	"-protocol_whitelist",
	"file",
	"-format_whitelist",
	"mov,matroska,webm,mpeg,mpegts,avi,asf,flv",
];

type ReadParameters = Static<typeof readParameters>;
type Crop = NonNullable<NonNullable<ReadParameters["frames"]>["crop"]>;
export type ClientVideoReference = MediaFile & { videoId: string; fpsOverride?: number };
type VideoProbe = {
	metadata: OpenAIClientVideoMetadata;
	containerStart: number;
	videoStart: number;
	videoTick: number;
};
export type ClientVideoSource = ClientVideoReference & VideoProbe;

class FrameOverflow extends Error {
	constructor() {
		super(shortSlice);
	}
}

function decodeError(error: unknown): Error {
	// Child-process errors embed the local path and command.
	if (Guard.IsObjectNotArray(error)) {
		if (error.code === "ENOENT") {
			return new Error("Install ffmpeg and ffprobe on PATH to use native video.");
		}
		if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
			if (Buffer.isBuffer(error.stdout) && oversizedFirstPng(error.stdout)) {
				return new FrameOverflow();
			}
			return new Error(shortSlice);
		}
		if (error.killed === true && error.signal === "SIGKILL") {
			return new Error("Video decoding timed out. Try a shorter interval or smaller frames.");
		}
	}
	return new Error("Could not decode the local video. Check the file or export it again.");
}

async function decode(
	program: "ffprobe" | "ffmpeg",
	args: string[],
	maxBuffer: number,
	signal: AbortSignal | undefined,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
	signal?.throwIfAborted();
	const decoder = exec(program, args, {
		encoding: "buffer",
		maxBuffer,
		timeout: decodeTimeoutMs,
		killSignal: "SIGKILL",
	});
	// execFile's signal option sends SIGTERM and rejects before close, regardless of killSignal.
	const abort =
		signal === undefined
			? undefined
			: addAbortListener(signal, () => {
					decoder.child.kill("SIGKILL");
				});
	try {
		const decoded = await decoder;
		signal?.throwIfAborted();
		return decoded;
	} catch (error) {
		signal?.throwIfAborted();
		throw decodeError(error);
	} finally {
		abort?.[Symbol.dispose]();
	}
}

/** Stable across replays, without sending the source path to the model. */
export function clientVideoId({ path, size, mtimeMs }: MediaFile, fpsOverride?: number): string {
	const digest = createHash("sha256")
		.update(JSON.stringify([path, size, mtimeMs, fpsOverride]))
		.digest("hex")
		.slice(0, 32);
	return `video_${digest}`;
}

function unavailable(): never {
	throw new Error("The local video is unavailable. Attach a readable video file.");
}

export async function assertSameClientVideo(source: MediaFile): Promise<void> {
	const stats = await stat(source.path).catch(unavailable);
	if (!matchesMediaFile(source, stats)) {
		throw new Error("The local video changed. Attach it again.");
	}
}

const positive = (value: unknown): number | undefined => {
	const n = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
	return Number.isFinite(n) && n > 0 ? n : undefined;
};
const rate = (value: unknown): number | undefined => {
	const [num, den] = typeof value === "string" ? value.split("/") : [];
	return positive(Number(num) / Number(den));
};

export async function probeClientVideo(
	path: string | MediaFile,
	signal: AbortSignal | undefined,
	fpsOverride?: number,
	videoId?: string,
): Promise<ClientVideoSource> {
	signal?.throwIfAborted();
	const source = typeof path === "string" ? await mediaFileSource(path).catch(unavailable) : path;
	if (typeof path !== "string") {
		await assertSameClientVideo(source);
	}
	const { stdout } = await decode(
		"ffprobe",
		[
			"-v",
			"error",
			...demuxerOptions,
			"-show_entries",
			"format=duration,start_time:stream=codec_type,width,height,duration,start_time,time_base,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic",
			"-of",
			"json",
			"-i",
			source.path,
		],
		MiB,
		signal,
	);
	let result: unknown;
	try {
		result = JSON.parse(stdout.toString());
	} catch {
		throw new Error("The video decoder returned invalid metadata.");
	}
	const probe = readProbe(result);
	await assertSameClientVideo(source);
	return { ...source, ...probe, videoId: videoId ?? clientVideoId(source, fpsOverride), fpsOverride };
}

const isVideoStream = (stream: Record<string, unknown>): boolean =>
	stream.codec_type === "video" &&
	(!Guard.IsObjectNotArray(stream.disposition) || stream.disposition.attached_pic !== 1);

function extractProbeStreams(result: unknown): {
	video: Record<string, unknown>;
	audio: Record<string, unknown> | undefined;
	format: Record<string, unknown>;
} {
	const streams =
		Guard.IsObjectNotArray(result) && Array.isArray(result.streams)
			? result.streams.filter(Guard.IsObjectNotArray)
			: [];
	const video = streams.find(isVideoStream) ?? {};
	const audio = streams.find((stream) => stream.codec_type === "audio");
	const format = Guard.IsObjectNotArray(result) && Guard.IsObjectNotArray(result.format) ? result.format : {};
	return { video, audio, format };
}

function streamTimeline(
	stream: Record<string, unknown>,
	containerStart: number,
	containerDuration: number | undefined,
): { begin: number; end: number } {
	const offset = Number(stream.start_time) - containerStart;
	const begin = Number.isFinite(offset) ? offset : 0;
	const length = positive(stream.duration);
	return { begin, end: length === undefined ? (containerDuration ?? 0) : begin + length };
}

function readProbe(result: unknown): VideoProbe {
	const { video, audio, format } = extractProbeStreams(result);
	const start = Number(format.start_time);
	const containerStart = Number.isFinite(start) ? start : 0;
	const containerDuration = positive(format.duration);
	// Stream durations exclude leading gaps. Compare the ends of the two tracks we decode
	// on the container timeline, using the container duration only for missing durations.
	const { begin: videoStart, end: videoEnd } = streamTimeline(video, containerStart, containerDuration);
	const duration = audio ? Math.max(videoEnd, streamTimeline(audio, containerStart, containerDuration).end) : videoEnd;
	const width = positive(video.width);
	const height = positive(video.height);
	const fps = rate(video.avg_frame_rate) ?? rate(video.r_frame_rate);
	if (width === undefined || height === undefined || fps === undefined || duration <= 0) {
		throw new Error("The file has no readable video stream with a known duration and frame rate.");
	}
	return {
		containerStart,
		videoStart,
		videoTick: rate(video.time_base) ?? 1e-6,
		metadata: { duration_seconds: duration, width, height, source_fps: fps, has_audio: audio !== undefined },
	};
}

const base64Size = (bytes: number): number => 4 * Math.ceil(bytes / 3);
const mediaPrefixes = { image: "data:image/png;base64,", audio: "data:audio/wav;base64," };

function checkClientVideoMediaSize(
	kind: keyof typeof mediaPrefixes,
	rawBytes: number,
	budget: number,
	firstFrame = false,
): number {
	const bytes = mediaPrefixes[kind].length + base64Size(rawBytes);
	// OpenAI's 50 MiB limit counts PNG bytes before base64, but the entire encoded audio data URL.
	if (bytes > budget || (kind === "image" ? rawBytes > mediaItemLimit : bytes > mediaItemLimit)) {
		throw firstFrame ? new FrameOverflow() : new Error(shortSlice);
	}
	return bytes;
}

const dataUrl = (kind: keyof typeof mediaPrefixes, data: Buffer, budget: number): string => {
	checkClientVideoMediaSize(kind, data.length, budget);
	return mediaPrefixes[kind] + data.toString("base64");
};

// A complete first PNG means a shorter interval, not a smaller rectangle, is needed.
function oversizedFirstPng(data: Buffer): boolean {
	if (data.toString("ascii", 1, 4) !== "PNG") {
		return false;
	}
	return pngEnd(data, 0) === undefined;
}

function pngEnd(data: Buffer, start: number): number | undefined {
	let offset = start + 8; // PNG signature; FFmpeg is the only producer.
	while (offset + 12 <= data.length) {
		const end = offset + 12 + data.readUInt32BE(offset);
		if (end > data.length) {
			break;
		}
		if (data.toString("ascii", offset + 4, offset + 8) === "IEND") {
			return end;
		}
		offset = end;
	}
	return undefined;
}

function* pngFrames(data: Buffer, maxFrames: number): Generator<Buffer> {
	let start = 0;
	let count = 0;
	while (start < data.length) {
		count += 1;
		if (count > maxFrames) {
			throw new Error(shortSlice);
		}
		const offset = pngEnd(data, start);
		if (offset === undefined) {
			throw new Error("The video decoder returned an incomplete frame. Try a shorter interval.");
		}
		yield data.subarray(start, offset);
		start = offset;
	}
}

const wav = (pcm: Buffer): Buffer => {
	const header = Buffer.alloc(wavHeaderBytes);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(audioChannels, 22);
	header.writeUInt32LE(audioRate, 24);
	header.writeUInt32LE(pcmBytesPerSecond, 28);
	header.writeUInt16LE(audioChannels * 2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
};

type FramePlan = { filters: string; maxFrames: number };

function samplingFilter(fps: number, videoStart: number, tick: number): string {
	// The source can round by half a tick. For fractional-microsecond ticks, both
	// ffprobe's video start and FFmpeg's AVTB frame time can round by another 0.5 µs each.
	const tolerance = tick / 2 + (Number.isInteger(tick * 1e6) ? 0 : 1e-6);
	const bucket = (time: string) => `floor((${time}-(${videoStart})+${tolerance})*${Math.min(fps, 1 / tick)}+1e-9)`;
	return `select='isnan(prev_selected_t)+gt(${bucket("t")},${bucket("prev_selected_t")})'`;
}

function timelineFilters(
	{ containerStart, videoStart, videoTick }: VideoProbe,
	start: number,
	duration: number,
	fps: number | undefined,
): string[] {
	// FFmpeg subtracts container start + seek as one offset rounded to video ticks.
	// Undo it after demuxing so audio and video retain the same discontinuity correction.
	const origin = Math.round(containerStart * 1e6);
	const seek = Math.round((containerStart + Number(start.toFixed(6))) * 1e6);
	// Keep interval boundaries in microseconds: audio can start between video ticks.
	const startUs = Math.floor(start * 1e6);
	const endUs = Math.ceil((start + duration) * 1e6);
	const filters = [
		`setpts=PTS+round(${seek}/(1e6*TB))`,
		"settb=AVTB",
		`setpts=PTS-(${origin})`,
		`trim=start_pts=${startUs}:end_pts=${endUs}`,
	];
	if (fps !== undefined) {
		filters.push(samplingFilter(fps, videoStart, videoTick));
	}
	return filters;
}

function framePlan(params: ReadParameters, source: ClientVideoSource, duration: number): FramePlan {
	const { metadata } = source;
	const { crop, size, fps: automaticFps } = params.frames ?? {};
	const fps = source.fpsOverride ?? automaticFps;
	const output = size ?? crop ?? metadata;
	if (Math.max(metadata.width, metadata.height, output.width, output.height) > maxFrameDimension) {
		throw new Error(shortSlice);
	}
	// FFmpeg streams the source frames through select. Only the filtered PNGs are buffered.
	const maxFrames = Math.min(maxReadFrames, Math.floor(maxSlicePixels / (output.width * output.height)));
	const filters = timelineFilters(source, params.start_seconds, duration, fps);
	if (crop !== undefined) {
		if (crop.x + crop.width > metadata.width || crop.y + crop.height > metadata.height) {
			throw new Error("The requested crop is outside the source frame. Use source pixel coordinates.");
		}
		// Convert the whole picture to the PNG encoder's pixel formats first.
		// Cropping subsampled YUV can shift chroma throughout an odd-sized tile.
		filters.push(
			"format=rgb24|rgba|rgb48be|rgba64be|pal8|gray|ya8|gray16be|ya16be|monob",
			`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`,
		);
	}
	if (size !== undefined) {
		filters.push(`scale=${size.width}:${size.height}`);
	}
	return { filters: [...filters, "showinfo=checksum=0"].join(","), maxFrames };
}

type DecodeSlice = FramePlan & {
	input: string[];
	start: number;
	end: number;
	budget: number;
	signal: AbortSignal | undefined;
};

async function readAudio(
	input: string[],
	seconds: number,
	remaining: number,
	signal: AbortSignal | undefined,
): Promise<Buffer> {
	const samples = Math.ceil(seconds * audioRate);
	const estimated = Math.max(minAudioSamples, samples) * audioChannels * 2;
	if (estimated > clientVideoAudioBudget) {
		throw new Error(shortSlice);
	}
	checkClientVideoMediaSize("audio", estimated + wavHeaderBytes, remaining);
	const { stdout } = await decode(
		"ffmpeg",
		[
			"-v",
			"error",
			...input,
			"-map",
			"0:a:0",
			"-vn",
			"-af",
			// Raw PCM drops timestamps. Fill silence from the requested seek point to the first sample.
			`atrim=start=0:end=${seconds.toFixed(9)},aresample=${audioRate}:first_pts=0,atrim=end_sample=${samples},apad=whole_len=${minAudioSamples}`,
			"-ac",
			String(audioChannels),
			"-f",
			"s16le",
			"pipe:1",
		],
		estimated,
		signal,
	);
	return stdout;
}

function encodeFrame(png: Buffer, timestamp_seconds: number, budget: number, first: boolean) {
	const overhead = Buffer.byteLength(JSON.stringify({ timestamp_seconds, image_url: "" })) + 1;
	const bytes = checkClientVideoMediaSize("image", png.length, budget - overhead, first);
	return {
		frame: { timestamp_seconds, image_url: mediaPrefixes.image + png.toString("base64") },
		bytes: bytes + overhead,
	};
}

async function readFrames(slice: DecodeSlice): Promise<Frames> {
	const { input, start, end, filters, signal } = slice;
	let remaining = slice.budget;
	if (remaining < 1024) {
		throw new Error(shortSlice);
	}
	const frames: Frames = [];
	const { stdout, stderr } = await decode(
		"ffmpeg",
		[
			"-v",
			"info",
			...input,
			"-map",
			"0:V:0",
			"-an",
			"-vf",
			filters,
			// Count actual output even for variable-rate bursts. One extra frame signals overflow.
			"-frames:v",
			String(slice.maxFrames + 1),
			"-fps_mode",
			"passthrough",
			"-threads",
			"1",
			"-c:v",
			"png",
			"-compression_level",
			"6",
			"-f",
			"image2pipe",
			"pipe:1",
		],
		Math.floor((remaining * 3) / 4),
		signal,
	);
	const timestamps = stderr.toString().matchAll(/Parsed_showinfo[^\n]*?\bn:\s*\d+\s+pts:\s*(-?\d+)/gu);
	let previous = -1;
	for (const png of pngFrames(stdout, slice.maxFrames)) {
		const pts = timestamps.next().value?.[1];
		if (pts === undefined) {
			throw new Error("The video decoder did not report frame timestamps.");
		}
		const timestamp_seconds = Number(pts) / 1e6;
		if (timestamp_seconds < start || timestamp_seconds >= end || timestamp_seconds <= previous) {
			continue;
		}
		const { frame, bytes } = encodeFrame(png, timestamp_seconds, remaining, frames.length === 0);
		remaining -= bytes;
		frames.push(frame);
		previous = timestamp_seconds;
	}
	return frames;
}

// The conversion before crop lets adjacent tiles meet exactly, even at odd coordinates.
function splitCrop(crop: Crop): [Crop, Crop] {
	const horizontal = crop.width >= crop.height;
	const length = horizontal ? crop.width : crop.height;
	const middle = Math.floor(length / 2);
	if (middle === 0) {
		throw new Error(shortSlice);
	}
	return horizontal
		? [
				{ ...crop, width: middle },
				{ ...crop, x: crop.x + middle, width: length - middle },
			]
		: [
				{ ...crop, height: middle },
				{ ...crop, y: crop.y + middle, height: length - middle },
			];
}

function nativeRegion(source: ClientVideoSource, params: ReadParameters): Crop | undefined {
	const { width, height } = source.metadata;
	const crop = params.frames?.crop ?? { x: 0, y: 0, width, height };
	const size = params.frames?.size;
	return size === undefined || (size.width === crop.width && size.height === crop.height) ? crop : undefined;
}

async function readFrameRegion(
	source: ClientVideoSource,
	params: ReadParameters,
	slice: DecodeSlice,
): Promise<{ frames: Frames; tileNotice?: string }> {
	let crop = nativeRegion(source, params);
	const target =
		params.frames?.crop === undefined ? "the full frame" : `the requested crop ${JSON.stringify(params.frames.crop)}`;
	const pending: Crop[] = [];
	let current = slice;
	let tileNotice: string | undefined;
	for (;;) {
		try {
			const frames = await readFrames(current);
			return { frames, tileNotice };
		} catch (error) {
			if (!(error instanceof FrameOverflow) || crop === undefined) {
				throw error;
			}
			const [first, next] = splitCrop(crop);
			pending.unshift(next);
			crop = first;
			tileNotice = `Partial video read: frames.crop ${JSON.stringify(crop)} of ${source.metadata.width}×${source.metadata.height} is shown. This image can disappear on the next read. Before calling video_read again, record the covered coordinates and your observation in one short assistant text sentence. Remaining frames.crop within ${target}: ${JSON.stringify(pending)}. Read one per turn, same interval and FPS, frames only, no size. Then resume any outstanding crops from earlier reads.`;
			const frames = { ...params.frames, crop };
			delete frames.size;
			current = {
				...slice,
				...framePlan({ ...params, frames }, source, slice.end - slice.start),
				budget: slice.budget - tileMessageBytes(tileNotice),
			};
		}
	}
}

async function readOptionalAudio(
	input: string[],
	start: number,
	seconds: number,
	remaining: number,
	signal: AbortSignal | undefined,
): Promise<{ audio?: OpenAIClientVideoMedia["audio"]; audioBytes: number; remaining: number }> {
	const pcm = await readAudio(input, seconds, remaining, signal);
	if (pcm.length < pcmBytesPerSecond / 80) {
		return { audioBytes: 0, remaining };
	}
	const audio_url = dataUrl("audio", wav(pcm), remaining);
	const audio = { start_seconds: start, audio_url };
	return {
		audio,
		audioBytes: pcm.length,
		remaining: remaining - (Buffer.byteLength(JSON.stringify(audio)) + 10),
	};
}

function buildFfmpegInput(path: string, start: number): string[] {
	return [
		"-nostdin",
		...demuxerOptions,
		"-ss",
		start.toFixed(6),
		"-noautorotate",
		"-max_pixels",
		String(maxFrameDimension ** 2),
		"-i",
		path,
	];
}

function validateVideoRequest(
	source: ClientVideoSource,
	params: ReadParameters,
	budget: number,
): { start: number; end: number } {
	const start = params.start_seconds;
	const end = Math.min(params.end_seconds, source.metadata.duration_seconds);
	if (end <= start) {
		throw new Error("The video interval is empty. Request start_seconds < end_seconds within the video.");
	}
	if (budget < 1024) {
		throw new Error(shortSlice);
	}
	return { start, end };
}

export async function readClientVideo(
	source: ClientVideoSource,
	params: ReadParameters,
	budget: number,
	signal: AbortSignal | undefined,
): Promise<ClientVideoRead | undefined> {
	await assertSameClientVideo(source);
	const { start, end } = validateVideoRequest(source, params, budget);
	const plan = params.modalities.includes("frames") ? framePlan(params, source, end - start) : undefined;
	const input = buildFfmpegInput(source.path, start);
	const output: OpenAIClientVideoMedia = {};
	const audio =
		params.modalities.includes("audio") && source.metadata.has_audio
			? await readOptionalAudio(input, start, end - start, budget - 128, signal)
			: { audioBytes: 0, remaining: budget - 128 };
	if (audio.audio) {
		output.audio = audio.audio;
	}
	let tileNotice: string | undefined;
	if (plan !== undefined) {
		const region = await readFrameRegion(source, params, {
			...plan,
			input,
			start,
			end,
			budget: audio.remaining,
			signal,
		});
		if (region.frames.length > 0) {
			output.frames = region.frames;
		}
		tileNotice = region.tileNotice;
	}
	await assertSameClientVideo(source);
	if (!output.frames && !output.audio) {
		return undefined;
	}
	return {
		output,
		audioBytes: audio.audioBytes,
		bytes: Buffer.byteLength(JSON.stringify(output)),
		tileNotice,
	};
}
