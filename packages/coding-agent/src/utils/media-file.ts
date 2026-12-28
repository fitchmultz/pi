import { constants, type Stats } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import type { DocumentSource, VideoSource } from "@earendil-works/pi-ai";

export type MediaFile = Extract<DocumentSource | VideoSource, { kind: "file" }>;

/** Remember the target of a symlink, not a name that can point elsewhere on replay. */
export async function mediaFileSource(path: string, stats?: Stats): Promise<MediaFile> {
	const canonical = await realpath(path);
	const info = stats ?? (await stat(canonical));
	if (!info.isFile() || info.size === 0) {
		throw new Error("Expected a non-empty, regular file.");
	}
	return { kind: "file", path: canonical, size: info.size, mtimeMs: info.mtimeMs };
}

export function matchesMediaFile(file: MediaFile, stats: Stats): boolean {
	return stats.isFile() && stats.size === file.size && stats.mtimeMs === file.mtimeMs;
}

/** Do not follow a replacement symlink or block opening a FIFO on replay. */
export function openMediaFile(file: MediaFile): Promise<FileHandle> {
	return open(file.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
}
