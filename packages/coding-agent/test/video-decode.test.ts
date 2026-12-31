import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	clientVideoId,
	metadataParameters,
	probeClientVideo,
	readClientVideo,
	readParameters,
	tileMessageBytes,
} from "../src/core/video/decode.ts";

const budget = 1024 * 1024;
const interval: Static<typeof readParameters> = {
	video_id: "video_inline",
	start_seconds: 0.25,
	end_seconds: 0.75,
	modalities: ["frames", "audio"],
};

it("accepts native read options and rejects paths and invalid pixel coordinates", () => {
	expect(Value.Check(metadataParameters, { video_id: interval.video_id })).toBe(true);
	expect(Value.Check(metadataParameters, { video_id: interval.video_id, path: "secret.mp4" })).toBe(false);
	const crop = { x: 0, y: 0, width: 20, height: 10 };
	expect(Value.Check(readParameters, { ...interval, compression: 0.05, frames: { fps: 120, crop } })).toBe(true);
	expect(Value.Check(readParameters, { ...interval, frames: { crop: { ...crop, x: -1 } } })).toBe(false);
	expect(Value.Check(readParameters, { ...interval, modalities: [] })).toBe(false);
});

function versionProbeInstalled(program: string) {
	const result = spawnSync(program, ["-version"], { timeout: 30_000, killSignal: "SIGKILL" });
	const code =
		result.error !== undefined && "code" in result.error && typeof result.error.code === "string"
			? result.error.code
			: undefined;
	if (code === "ENOENT") {
		return false;
	}
	if (code === "ETIMEDOUT" || result.signal !== null) {
		throw result.error ?? new Error(`${program} -version timed out or was terminated`);
	}
	if (result.error !== undefined) {
		throw result.error;
	}
	return result.status === 0;
}
const installed = ["ffmpeg", "ffprobe"].every(versionProbeInstalled);
function ffmpeg(args: string[], input?: Buffer) {
	return execFileSync("ffmpeg", ["-v", "error", "-nostdin", ...args], {
		input,
		timeout: 30_000,
		killSignal: "SIGKILL",
	});
}

function unpack(url: string) {
	return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
}

describe.runIf(installed)("local Astra decoding", () => {
	let folder: string;
	beforeAll(() => {
		folder = mkdtempSync(join(tmpdir(), "pi-video-"));
	});
	afterAll(() => rmSync(folder, { recursive: true, force: true }));

	async function delayedSoundtrack(name: string) {
		const path = join(folder, name);
		// Picture spans [0, 5), while the uncompressed tone spans [2, 8).
		ffmpeg([
			"-f",
			"lavfi",
			"-i",
			"color=blue:s=80x48:r=2:d=5",
			"-itsoffset",
			"2",
			"-f",
			"lavfi",
			"-i",
			"sine=f=440:r=24000:d=6",
			"-c:v",
			"mpeg4",
			"-c:a",
			"pcm_s16le",
			path,
		]);
		return probeClientVideo(path, undefined);
	}

	it("keeps delayed audio aligned with the frames, including after a seek", async () => {
		const source = await delayedSoundtrack("late.mov");
		for (const start_seconds of [0, 1.5]) {
			const read = await readClientVideo(
				source,
				{ ...interval, video_id: source.videoId, start_seconds, end_seconds: 4 },
				budget,
				undefined,
			);
			assert(read?.output.audio);
			expect(read.output.audio.start_seconds).toBe(start_seconds);
			expect(read.output.frames?.[0].timestamp_seconds).toBe(start_seconds);
			const pcm = unpack(read.output.audio.audio_url).subarray(44);
			const onset = (2 - start_seconds) * 24000 * 4;
			expect(pcm.subarray(0, onset).some(Boolean)).toBe(false);
			expect(pcm.subarray(onset, onset + 96).some(Boolean)).toBe(true);
			expect(pcm.length).toBe((4 - start_seconds) * 24000 * 4);
		}
	});

	it("reads narration past the picture without sending an empty frames array", async () => {
		const source = await delayedSoundtrack("narration.mov");
		expect(source.metadata.duration_seconds).toBe(8);
		for (const modalities of [["audio"], ["frames", "audio"]] as const) {
			const read = await readClientVideo(
				source,
				{ video_id: source.videoId, start_seconds: 5.5, end_seconds: 9, modalities: [...modalities] },
				budget,
				undefined,
			);
			assert(read?.output.audio);
			expect(read.output).not.toHaveProperty("frames");
			expect(read.output.audio.start_seconds).toBe(5.5);
			const pcm = unpack(read.output.audio.audio_url).subarray(44);
			expect(pcm.length).toBe(2.5 * 24000 * 4);
			expect(pcm.subarray(-96).some(Boolean)).toBe(true);
		}
	});

	it("reads the requested interval, crops before resizing, and pads only after the audio cutoff", async () => {
		const path = join(folder, "test clip.mp4");
		ffmpeg([
			"-f",
			"lavfi",
			"-i",
			"color=red:s=160x96:r=8:d=1,drawbox=x=80:y=0:w=80:h=96:color=blue:t=fill",
			"-f",
			"lavfi",
			"-i",
			"sine=f=440:d=1",
			"-c:v",
			"mpeg4",
			"-c:a",
			"aac",
			path,
		]);
		const source = await probeClientVideo(path, undefined, undefined, interval.video_id);
		expect(source.videoId).toBe(interval.video_id);
		expect(source.metadata).toEqual({ duration_seconds: 1, width: 160, height: 96, source_fps: 8, has_audio: true });
		const frames = { fps: 4, crop: { x: 80, y: 0, width: 80, height: 96 }, size: { width: 40, height: 30 } };
		const read = await readClientVideo(source, { ...interval, frames, compression: 0.05 }, budget, undefined);
		assert(read?.output.audio && read.output.frames);
		expect(read.output.frames.map((f) => f.timestamp_seconds)).toEqual([0.25, 0.5]);
		const png = unpack(read.output.frames[0].image_url);
		expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([40, 30]);
		const rgb = ffmpeg(["-i", "pipe:0", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], png);
		expect(rgb[0]).toBeLessThan(30);
		expect(rgb[2]).toBeGreaterThan(200);
		expect(read.output.audio.start_seconds).toBe(0.25);
		const wav = unpack(read.output.audio.audio_url);
		expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
		expect(wav.readUInt16LE(22)).toBe(2);
		expect(wav.readUInt32LE(24)).toBe(24_000);
		expect(wav.readUInt16LE(34)).toBe(16);
		const pcmBytes = (interval.end_seconds - interval.start_seconds) * 24_000 * 2 * 2;
		expect(wav.readUInt32LE(40)).toBe(pcmBytes);
		expect(wav.length).toBe(44 + pcmBytes);
		expect(read.bytes).toBe(Buffer.byteLength(JSON.stringify(read.output)));
		const short = await readClientVideo(
			source,
			{ ...interval, end_seconds: 0.251, modalities: ["audio"] },
			budget,
			undefined,
		);
		assert(short?.output.audio);
		expect(short.output).not.toHaveProperty("frames");
		const pcm = unpack(short.output.audio.audio_url).subarray(44);
		expect(pcm.length).toBe(1200); // The minimum 12.5 ms of stereo 24 kHz PCM16.
		expect(pcm.subarray(0, 96).some(Boolean)).toBe(true);
		expect(pcm.subarray(96).some(Boolean)).toBe(false);
		await expect(readClientVideo(source, interval, 4096, undefined)).rejects.toThrow(/shorter interval/);
		await expect(
			readClientVideo(source, { ...interval, frames: { crop: { ...frames.crop, x: 81 } } }, budget, undefined),
		).rejects.toThrow(/outside the source/);
		writeFileSync(path, "changed");
		await expect(readClientVideo(source, interval, budget, undefined)).rejects.toThrow(/video changed/);
		await expect(probeClientVideo(source, undefined)).rejects.toThrow(/video changed/);
		await expect(probeClientVideo(path, undefined)).rejects.toThrow(
			/^Could not decode the local video\. Check the file or export it again\.$/,
		);
	});

	it.each([
		{ size: "1920x1080", fps: 30, seconds: 5 },
		{ size: "3840x2160", fps: 60, seconds: 1 },
	])("budgets the selected 1 fps output of $size at $fps fps", async ({ size, fps, seconds }) => {
		const path = join(folder, `${size}.mp4`);
		ffmpeg(["-f", "lavfi", "-i", `color=blue:s=${size}:r=${fps}:d=${seconds + 1}`, "-c:v", "mpeg4", path]);
		const source = await probeClientVideo(path, undefined);
		const read = await readClientVideo(
			source,
			{
				video_id: source.videoId,
				start_seconds: 0,
				end_seconds: seconds,
				modalities: ["frames"],
				frames: { fps: 1, size: { width: 768, height: 432 } },
			},
			32 * budget,
			undefined,
		);
		assert(read?.output.frames);
		expect(read.output.frames.map((frame) => frame.timestamp_seconds)).toEqual(
			Array.from({ length: seconds }, (_, i) => i),
		);
		const png = unpack(read.output.frames[0].image_url);
		expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([768, 432]);
	});

	it("accepts 16,384 selected frames and rejects an extra frame instead of silently truncating", async () => {
		const path = join(folder, "many.mp4");
		ffmpeg(["-f", "lavfi", "-i", "color=blue:s=16x16:r=128:d=129", "-c:v", "mpeg4", path]);
		const source = await probeClientVideo(path, undefined);
		async function count(end_seconds: number) {
			const read = await readClientVideo(
				source,
				{ video_id: source.videoId, start_seconds: 0, end_seconds, modalities: ["frames"] },
				32 * budget,
				undefined,
			);
			return read?.output.frames?.length;
		}
		expect(await count(128)).toBe(16_384);
		await expect(count(128 + 1 / 128)).rejects.toThrow(/shorter interval/);
	});

	it("keeps real VFR timestamps across seeks and lets an explicit FPS override automatic sampling without duplicating frames", async () => {
		const path = join(folder, "variable.mkv");
		ffmpeg([
			"-f",
			"lavfi",
			"-i",
			"color=blue:s=80x48:r=120:d=1",
			"-vf",
			"select='lt(n,60)+not(mod(n,3))'",
			"-fps_mode",
			"passthrough",
			"-c:v",
			"mpeg4",
			path,
		]);
		const source = await probeClientVideo(path, undefined, 120);
		expect(source.videoId).toBe(clientVideoId(source, 120));
		expect(source.videoId).not.toBe(clientVideoId(source, 60));
		const params = { ...interval, video_id: source.videoId, frames: { fps: 2 }, start_seconds: 0, end_seconds: 2 };
		const full = await readClientVideo(source, params, budget, undefined);
		assert(full?.output.frames);
		expect(full.output.audio).toBeUndefined();
		const times = Array.from({ length: 120 }, (_, i) => i)
			.filter((i) => i < 60 || i % 3 === 0)
			.map((i) => Math.round((i * 1000) / 120) / 1000);
		expect(full.output.frames.map((frame) => frame.timestamp_seconds)).toEqual(times);
		const seek = await readClientVideo(
			source,
			{ ...params, start_seconds: 0.009, end_seconds: 0.9 },
			budget,
			undefined,
		);
		expect(seek?.output.frames?.map((frame) => frame.timestamp_seconds)).toEqual(
			times.filter((t) => t >= 0.009 && t < 0.9),
		);
		expect(await readClientVideo(source, { ...params, modalities: ["audio"] }, budget, undefined)).toBeUndefined();
	});

	it("aligns a sub-millisecond audio start and a delayed video track across seeks", async () => {
		const path = join(folder, "offset.mov");
		ffmpeg([
			"-f",
			"lavfi",
			"-i",
			"color=blue:s=80x48:r=120:d=1",
			"-f",
			"lavfi",
			"-i",
			"anullsrc=r=48000:d=1",
			"-vf",
			"setpts=PTS+3",
			"-af",
			"asetpts=PTS+19",
			"-c:v",
			"mpeg4",
			"-c:a",
			"pcm_s16le",
			"-video_track_timescale",
			"1000",
			"-movie_timescale",
			"48000",
			path,
		]);
		const source = await probeClientVideo(path, undefined, 120);
		// The timeline starts at the first audio sample (396 µs), not at video PTS 25 ms.
		const times = Array.from({ length: 120 }, (_, i) => (24604 + Math.round((i * 1000) / 120) * 1000) / 1e6);
		for (const [start_seconds, end_seconds] of [
			[0, 2],
			[0.0262, 0.7262],
			[0.0242, 0.03261],
		]) {
			const read = await readClientVideo(
				source,
				{ video_id: source.videoId, start_seconds, end_seconds, modalities: ["frames"] },
				budget,
				undefined,
			);
			expect(read?.output.frames?.map((frame) => frame.timestamp_seconds)).toEqual(
				times.filter((t) => t >= start_seconds && t < end_seconds),
			);
		}
	});

	it("preserves every 16-bit pixel across an odd tile seam when a native frame exceeds the wire budget", async () => {
		const path = join(folder, "tiles.mkv");
		ffmpeg([
			"-f",
			"lavfi",
			"-i",
			"testsrc2=s=324x162:r=1:d=1,noise=alls=40:allf=u,format=yuv420p10le,crop=323:161:0:0:exact=1",
			"-c:v",
			"ffv1",
			path,
		]);
		const source = await probeClientVideo(path, undefined);
		const next = { x: 161, y: 0, width: 162, height: 161 };
		async function region(limit: number, crop?: typeof next) {
			const read = await readClientVideo(
				source,
				{ video_id: source.videoId, start_seconds: 0, end_seconds: 1, modalities: ["frames"], frames: { crop } },
				limit,
				undefined,
			);
			assert(read?.output.frames);
			expect(read.bytes + tileMessageBytes(read.tileNotice)).toBeLessThanOrEqual(limit);
			const png = unpack(read.output.frames[0].image_url);
			expect(png[24]).toBe(16);
			const pixels = ffmpeg(["-i", "pipe:0", "-pix_fmt", "rgb48be", "-f", "rawvideo", "pipe:1"], png);
			return { ...read, pixels };
		}
		const full = await region(budget);
		const limit = Math.floor(full.bytes * 0.8);
		const left = await region(limit);
		expect(left.tileNotice).toContain(JSON.stringify(next));
		const right = await region(limit, next);
		expect(right.tileNotice).toBeUndefined();
		const stitched: Buffer[] = [];
		for (let row = 0; row < 161; row++) {
			stitched.push(
				left.pixels.subarray(row * 161 * 6, (row + 1) * 161 * 6),
				right.pixels.subarray(row * 162 * 6, (row + 1) * 162 * 6),
			);
		}
		expect(Buffer.concat(stitched).equals(full.pixels)).toBe(true);
	});
});
