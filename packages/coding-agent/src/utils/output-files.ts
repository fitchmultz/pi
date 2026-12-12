/**
 * Output files: files pi writes so the model can use output it was not shown in full, such as the
 * full text of truncated tool output, binary MCP resources, and images shown by codemode scripts.
 * Every output file is created here, so where they are stored can change in one place. Today they
 * go to the OS temp directory.
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Output can carry private data, so only the user may read the files. */
const OUTPUT_FILE_MODE = 0o600;

/** A new, unused path: `<dir>/<prefix>-<random hex><extension>`. `extension` includes the dot. */
function createOutputFilePath(prefix: string, extension: string): string {
	return join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}${extension}`);
}

/** Write `data` to a new output file and return its path. */
export async function writeOutputFile(prefix: string, extension: string, data: string | Uint8Array): Promise<string> {
	const path = createOutputFilePath(prefix, extension);
	// Only remove a partial file if our exclusive open succeeded.
	const file = await open(path, "wx", OUTPUT_FILE_MODE);
	try {
		await file.writeFile(data).finally(() => file.close());
	} catch (error) {
		await rm(path, { force: true }).catch(() => {});
		throw error;
	}
	return path;
}

/** Where streamed output ended up: a complete file, or why it could not be saved. */
export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

/**
 * An output file written while output streams in. Open and write failures (full disk, quota, unwritable
 * temp dir) never throw: they arrive later as stream events, and an unhandled one would crash the
 * process. The first failure drops the file instead, and `close()` reports why.
 */
export interface OutputFileStream {
	/** `saved` while writing has not failed; the file is complete only once `close()` resolves. */
	readonly result: OutputFileResult;
	/**
	 * Queue a chunk for writing. Returns a promise that resolves when Node consumes the chunk or the
	 * file fails, or `undefined` once the file is no longer writable. Never rejects.
	 */
	write(data: string | Uint8Array): Promise<void> | undefined;
	/** Flush and close the file. Never rejects. */
	close(): Promise<OutputFileResult>;
}

/** Open a new output file for streamed output. */
export function createOutputFileStream(prefix: string, extension: string): OutputFileStream {
	const path = createOutputFilePath(prefix, extension);
	const stream: WriteStream = createWriteStream(path, { mode: OUTPUT_FILE_MODE, flags: "wx" });
	let result: OutputFileResult = { kind: "saved", path };
	let opened = false;
	let removed: Promise<void> | undefined;
	const pendingWrites = new Set<() => void>();
	stream.once("open", () => {
		opened = true;
	});
	stream.on("error", (cause) => {
		if (result.kind === "saved") result = { kind: "failed", error: cause.message };
		// A partial file would pass for the full output. A failed open (`wx` found a file) leaves
		// the path alone: whatever is there is not ours.
		if (opened) removed ??= rm(path, { force: true }).catch(() => {});
	});
	// `close`, not `finish`: closing the descriptor can still fail (delayed ENOSPC or EDQUOT on quota,
	// NFS or FUSE file systems), and that error comes after `finish`. It always comes before `close`.
	const closed = new Promise<void>((resolve) =>
		stream.once("close", () => {
			for (const settle of pendingWrites) settle();
			pendingWrites.clear();
			resolve();
		}),
	);
	return {
		get result() {
			return result;
		},
		write(data) {
			// Not after a failure, and not after `close()`: a write after `end()` would fail the file.
			if (result.kind !== "saved" || !stream.writable) return undefined;
			// ponytail: Push-only custom producers can still queue spill bytes; bounding them requires honoring write completion.
			return new Promise<void>((resolve) => {
				const settle = () => {
					pendingWrites.delete(settle);
					resolve();
				};
				pendingWrites.add(settle);
				stream.write(data, settle);
			});
		},
		async close() {
			// A stream destroyed by an error is already closing; `end()` would do nothing.
			if (!stream.destroyed) stream.end();
			await closed;
			await removed;
			return result;
		},
	};
}
