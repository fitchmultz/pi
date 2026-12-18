import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { VideoSource } from "@earendil-works/pi-ai";

export type VideoFile = Extract<VideoSource, { kind: "file" }>;

/** Remember the target of a symlink, not a name that can point elsewhere on replay. */
export async function videoFileSource(path: string, stats?: Stats): Promise<VideoFile> {
	const canonical = await realpath(path);
	const info = stats ?? (await stat(canonical));
	if (!info.isFile() || !info.size) throw new Error("Expected a non-empty, regular video file.");
	return { kind: "file", path: canonical, size: info.size, mtimeMs: info.mtimeMs };
}

export function matchesVideoFile(file: VideoFile, stats: Stats): boolean {
	return stats.isFile() && stats.size === file.size && stats.mtimeMs === file.mtimeMs;
}
