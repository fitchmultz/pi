import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { promisify } from "node:util";
import type { AudioContent } from "@earendil-works/pi-ai";

const exec = promisify(execFile);
const MEDIA_PROBE_CAPACITY = 64;
const mediaProbeCache = new Map<string, { stats: Stats; value: number }>();

export function statsMatch(old: Stats, stats: Stats): boolean {
	return (
		old.dev === stats.dev &&
		old.ino === stats.ino &&
		old.size === stats.size &&
		old.mtimeMs === stats.mtimeMs &&
		old.ctimeMs === stats.ctimeMs
	);
}

/** Prefer stream timestamps: ffprobe rounds the container duration to six decimal places. */
function audioProbeDuration(stdout: string): number {
	const ticks = Number(/^duration_ts=(\d+)$/m.exec(stdout)?.[1]);
	const timeBase = /^time_base=(\d+)\/(\d+)$/m.exec(stdout);
	if (Number.isSafeInteger(ticks) && timeBase !== null) {
		const duration = (ticks * Number(timeBase[1])) / Number(timeBase[2]);
		if (Number.isFinite(duration) && duration > 0) {
			return duration;
		}
	}
	return Number(/^duration=(.+)$/m.exec(stdout)?.[1]);
}

async function probeMediaValue(path: string, mimeType: string, signal: AbortSignal | undefined): Promise<number> {
	const options = { signal, timeout: 3000, maxBuffer: 64 * 1024 };
	if (mimeType === "application/pdf") {
		const { stdout } = await exec("pdfinfo", [path], options);
		return Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1]);
	}
	const audio = mimeType.startsWith("audio/");
	const { stdout } = await exec(
		"ffprobe",
		[
			"-v",
			"error",
			"-protocol_whitelist",
			"file",
			"-format_whitelist",
			"mov,matroska,webm,mpeg,mpegts,avi,asf,flv,wav,mp3,flac,ogg,aac,aiff",
			...(audio ? ["-select_streams", "a:0"] : []),
			"-show_entries",
			audio ? "stream=duration_ts,time_base:format=duration" : "format=duration",
			"-of",
			audio ? "default=nw=1" : "csv=p=0",
			"-i",
			path,
		],
		options,
	);
	return audio ? audioProbeDuration(stdout) : Number(stdout);
}

/** Optional local metadata only. Missing utilities or an unreadable header must not prevent attachment. */
export async function probeMedia(
	path: string,
	mimeType: string,
	stats: Stats | undefined,
	signal?: AbortSignal,
): Promise<number | undefined> {
	signal?.throwIfAborted();
	const cacheKey = `${mimeType}\0${path}`;
	if (stats !== undefined) {
		const cached = mediaProbeCache.get(cacheKey);
		if (cached) {
			mediaProbeCache.delete(cacheKey);
			if (statsMatch(cached.stats, stats)) {
				mediaProbeCache.set(cacheKey, cached);
				return cached.value;
			}
		}
	}
	try {
		const value = await probeMediaValue(path, mimeType, signal);
		if (!Number.isFinite(value) || value <= 0) {
			return undefined;
		}
		if (stats !== undefined) {
			mediaProbeCache.set(cacheKey, { stats, value });
			if (mediaProbeCache.size > MEDIA_PROBE_CAPACITY) {
				const oldest = mediaProbeCache.keys().next().value;
				if (oldest !== undefined) {
					mediaProbeCache.delete(oldest);
				}
			}
		}
		return value;
	} catch {
		signal?.throwIfAborted();
		// Never cache errors or timeouts so transient failures and newly installed utilities retry.
		return undefined;
	}
}

/** The common PCM WAV layout has all the information in the first 44 bytes, including on remote reads. */
function pcmDuration(buffer: Buffer): number | undefined {
	if (
		buffer.length < 44 ||
		buffer.toString("ascii", 0, 4) !== "RIFF" ||
		buffer.toString("ascii", 8, 16) !== "WAVEfmt " ||
		buffer.readUInt16LE(20) !== 1 ||
		buffer.toString("ascii", 36, 40) !== "data"
	) {
		return undefined;
	}
	const rate = buffer.readUInt32LE(28);
	const length = buffer.readUInt32LE(40);
	return rate > 0 && length > 0 && length <= buffer.length - 44 ? length / rate : undefined;
}

export async function audioAttachment(
	buffer: Buffer,
	mimeType: string,
	localFile?: { path: string; stats: Stats },
	signal?: AbortSignal,
): Promise<AudioContent> {
	const durationSec =
		pcmDuration(buffer) ?? (localFile && (await probeMedia(localFile.path, mimeType, localFile.stats, signal)));
	return {
		type: "audio",
		data: buffer.toString("base64"),
		mimeType,
		...(durationSec === undefined ? {} : { durationSec }),
	};
}
