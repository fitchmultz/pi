import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import { type BinaryReader, err, FileError, type FileInfo, type FileSystem, type Result } from "../src/env/index.ts";
import { NodeExecutionEnv } from "../src/env/node.ts";
import type { MediaBlobRef, MediaByteReader } from "../src/media/contract.ts";
import { CorruptMediaError } from "../src/media/store.ts";
import { JsonlStorage, type JsonlStorageOptions, JsonlStorageReadOnlyError } from "../src/storage/jsonl/index.ts";
import { JSONL_MEDIA_CHUNK_BYTES } from "../src/storage/jsonl/media.ts";
import { commitWrites } from "../src/testing/commit-writes.ts";
import { ROOT_CONVERSATION_ID } from "../src/types.ts";

const context = BACKGROUND_CONTEXT;
const tempDirectories = new Set<string>();
const openStorages = new Set<JsonlStorage>();

afterEach(async () => {
	for (const storage of openStorages) {
		await storage.close(context);
	}
	openStorages.clear();
	for (const directory of tempDirectories) {
		await rm(directory, { recursive: true, force: true });
	}
	tempDirectories.clear();
});

async function tempDirectory(prefix = "pi-durable-jsonl-media-"): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	tempDirectories.add(directory);
	return directory;
}

async function openStorage(
	directory: string,
	fs: FileSystem = new NodeExecutionEnv({ cwd: directory }),
	options: JsonlStorageOptions = {},
): Promise<JsonlStorage> {
	const storage = await JsonlStorage.open(directory, fs, context, options);
	openStorages.add(storage);
	return storage;
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

/** Deterministic PNG-header byte buffer of exact length >= 32 bytes. */
function makePngBytes(size: number, seed = 1): Uint8Array {
	const bytes = new Uint8Array(size);
	bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
	for (let i = 8; i < size; i++) {
		bytes[i] = (i * 31 + seed * 17) & 0xff;
	}
	return bytes;
}

/** Deterministic PDF-header byte buffer of exact length >= 16 bytes. */
function makePdfBytes(size: number, seed = 7): Uint8Array {
	const bytes = new Uint8Array(size);
	bytes.set(new TextEncoder().encode("%PDF-1.7\n"), 0);
	for (let i = 9; i < size; i++) {
		bytes[i] = 32 + ((i * 13 + seed * 29) % 90);
	}
	return bytes;
}

describe("JsonlStorage media blob sidecars and limits", () => {
	it("keeps empty releases out of the main log and sidecar, including after reopening", async () => {
		const directory = await tempDirectory();
		const storage = await openStorage(directory);
		await commitWrites(storage, [{ type: "media.release", owner: "inbox:1" }], context);
		expect(await readFile(join(directory, "main.jsonl"), "utf8")).not.toContain("media.release");
		expect(await fileExists(join(directory, "blobs"))).toBe(false);
		await storage.close(context);
		await openStorage(directory);
		expect(await fileExists(join(directory, "blobs"))).toBe(false);
	});

	it("retains a release of a claim staged earlier in the same commit group", async () => {
		const directory = await tempDirectory();
		const storage = await openStorage(directory);
		const blob = await storage.media.put(makePdfBytes(256), { mimeType: "application/pdf" });
		const owner = "task:1";
		await storage.commit(
			[[{ type: "media.claim", refs: [blob.ref], owner }], [{ type: "media.release", owner }]],
			() => {},
			context,
		);
		expect(await storage.media.refCount(blob.ref)).toBe(0);
		await storage.close(context);
		expect(await (await openStorage(directory)).media.refCount(blob.ref)).toBe(0);
	});

	it("publishes blobs atomically via temp+flush+rename and cleans up leftover temp files on open", async () => {
		const directory = await tempDirectory();
		const ops: string[] = [];
		class ObservingEnv extends NodeExecutionEnv {
			override async writeFile(
				path: string,
				content: string | Uint8Array,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				ops.push(`write:${basename(path)}`);
				return super.writeFile(path, content, callContext);
			}
			override async flushFile(path: string, callContext: Context): Promise<Result<void, FileError>> {
				ops.push(`flush:${basename(path)}`);
				return super.flushFile(path, callContext);
			}
			override async renameFile(
				sourcePath: string,
				destinationPath: string,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				ops.push(`rename:${basename(sourcePath)}->${basename(destinationPath)}`);
				return super.renameFile(sourcePath, destinationPath, callContext);
			}
			override async flushDir(path: string, callContext: Context): Promise<Result<void, FileError>> {
				ops.push(`flushDir:${basename(path)}`);
				return super.flushDir(path, callContext);
			}
		}

		const env = new ObservingEnv({ cwd: directory });
		const storage = await openStorage(directory, env);
		const bytes = makePngBytes(4096, 11);
		const descriptor = await storage.media.put(bytes, { mimeType: "image/png", filename: "sample.png" });

		expect(descriptor.ref).toBe(`sha256-${descriptor.sha256}`);
		expect(descriptor.size).toBe(bytes.length);
		expect(descriptor.mimeType).toBe("image/png");
		expect(descriptor.filename).toBe("sample.png");

		const binRenameIdx = ops.findIndex((op) => op.endsWith(`->${descriptor.sha256}.bin`));
		const jsonRenameIdx = ops.findIndex((op) => op.endsWith(`->${descriptor.sha256}.json`));
		const dirFlushBetweenIdx = ops.findIndex(
			(op, i) => i > binRenameIdx && i < jsonRenameIdx && op === "flushDir:blobs",
		);
		expect(binRenameIdx).toBeGreaterThan(-1);
		expect(jsonRenameIdx).toBeGreaterThan(binRenameIdx);
		expect(dirFlushBetweenIdx).toBeGreaterThan(binRenameIdx);

		// Sidecar files match spec layout.
		const blobsDir = join(directory, "blobs");
		const storedBin = await readFile(join(blobsDir, `${descriptor.sha256}.bin`));
		expect(new Uint8Array(storedBin)).toEqual(bytes);
		const storedMeta: unknown = JSON.parse(await readFile(join(blobsDir, `${descriptor.sha256}.json`), "utf8"));
		expect(storedMeta).toEqual({
			sha256: descriptor.sha256,
			size: bytes.length,
			mimeType: "image/png",
			filename: "sample.png",
			createdAt: descriptor.createdAt,
		});

		// Idempotent put does not rewrite files.
		ops.length = 0;
		const again = await storage.media.put(bytes, { mimeType: "image/png", filename: "other.png" });
		expect(again).toEqual(descriptor);
		expect(ops).toEqual([]);

		// Leftover torn temp files are cleaned up on next writable open.
		await writeFile(join(blobsDir, ".tmp-crash.bin"), "partial");
		await writeFile(join(blobsDir, ".tmp-crash.json"), "{partial");
		await storage.close(context);
		openStorages.delete(storage);

		const reopened = await openStorage(directory);
		expect(await fileExists(join(blobsDir, ".tmp-crash.bin"))).toBe(false);
		expect(await fileExists(join(blobsDir, ".tmp-crash.json"))).toBe(false);
		expect(await reopened.media.verify(descriptor.ref)).toEqual({ kind: "present", descriptor });
	});

	it("detects missing, truncated, oversized, bit-flipped, and invalid descriptors and self-heals on put", async () => {
		const directory = await tempDirectory();
		const storage = await openStorage(directory);
		const blobsDir = join(directory, "blobs");

		// Path safety on invalid refs.
		const badRef: MediaBlobRef = "sha256-../main.jsonl";
		expect(await storage.media.stat(badRef)).toBeUndefined();
		expect(await storage.media.verify(badRef)).toEqual({ kind: "missing" });
		expect(await storage.media.read(badRef)).toBeUndefined();
		expect(await storage.media.refCount(badRef)).toBe(0);
		await expect(storage.media.claim([badRef], "owner:bad")).rejects.toThrow(RangeError);

		// Exact 1-chunk blob so trailing-byte corruption crosses a chunk boundary.
		const bytes = makePngBytes(JSONL_MEDIA_CHUNK_BYTES, 3);
		const descriptor = await storage.media.put(bytes, { mimeType: "image/png" });
		const binPath = join(blobsDir, `${descriptor.sha256}.bin`);
		const metaPath = join(blobsDir, `${descriptor.sha256}.json`);

		// 1. Oversized .bin (1 trailing byte past exact chunk size) -> corrupt -> healed by put.
		await writeFile(binPath, Buffer.concat([bytes, Buffer.from([0x42])]));
		expect(await storage.media.verify(descriptor.ref)).toEqual({ kind: "corrupt" });
		await expect(storage.media.read(descriptor.ref, { offset: 0, length: 32 })).rejects.toThrow("Corrupt media blob");
		await storage.media.put(bytes, { mimeType: "image/png" });
		expect((await storage.media.verify(descriptor.ref)).kind).toBe("present");

		// 1b. Non-chunk-boundary multi-chunk blob with 1 trailing byte appended (same chunk count!) -> corrupt on both
		// verify() and chunk-0 ranged read().
		const nonBoundaryBytes = makePngBytes(JSONL_MEDIA_CHUNK_BYTES + 100, 4);
		const nonBoundaryDesc = await storage.media.put(nonBoundaryBytes, { mimeType: "image/png" });
		const nonBoundaryBin = join(blobsDir, `${nonBoundaryDesc.sha256}.bin`);
		await writeFile(nonBoundaryBin, Buffer.concat([nonBoundaryBytes, Buffer.from([0x99])]));
		expect(await storage.media.verify(nonBoundaryDesc.ref)).toEqual({ kind: "corrupt" });
		await expect(storage.media.read(nonBoundaryDesc.ref, { offset: 0, length: 64 })).rejects.toThrow(
			"Corrupt media blob",
		);
		await storage.media.put(nonBoundaryBytes, { mimeType: "image/png" });
		expect((await storage.media.verify(nonBoundaryDesc.ref)).kind).toBe("present");

		// 2. Truncated .bin -> corrupt -> healed by put.
		await writeFile(binPath, bytes.subarray(0, 1024));
		expect(await storage.media.verify(descriptor.ref)).toEqual({ kind: "corrupt" });
		await storage.media.put(bytes, { mimeType: "image/png" });
		expect((await storage.media.verify(descriptor.ref)).kind).toBe("present");

		// 3. Bit-flipped .bin -> corrupt -> healed by put.
		const flipped = new Uint8Array(bytes);
		flipped[500] ^= 0xff;
		await writeFile(binPath, flipped);
		expect(await storage.media.verify(descriptor.ref)).toEqual({ kind: "corrupt" });
		await storage.media.put(bytes, { mimeType: "image/png" });
		expect((await storage.media.verify(descriptor.ref)).kind).toBe("present");

		// 4. Corrupt .json descriptor -> corrupt -> healed by put.
		await writeFile(metaPath, "{corrupt json");
		expect(await storage.media.verify(descriptor.ref)).toEqual({ kind: "corrupt" });
		await storage.media.put(bytes, { mimeType: "image/png" });
		expect((await storage.media.verify(descriptor.ref)).kind).toBe("present");

		// 5. Missing .bin with present .json -> corrupt -> healed by put.
		await rm(binPath);
		expect(await storage.media.verify(descriptor.ref)).toEqual({ kind: "corrupt" });
		await storage.media.put(bytes, { mimeType: "image/png" });
		expect((await storage.media.verify(descriptor.ref)).kind).toBe("present");

		// 6. Orphan .bin without .json -> missing -> healed by put.
		await rm(metaPath);
		expect(await storage.media.stat(descriptor.ref)).toBeUndefined();
		expect(await storage.media.verify(descriptor.ref)).toEqual({ kind: "missing" });
		await storage.media.put(bytes, { mimeType: "image/png" });
		expect((await storage.media.verify(descriptor.ref)).kind).toBe("present");
	});

	it("checks only the touched chunk after reopening a damaged multi-chunk file", async () => {
		const directory = await tempDirectory();
		const storage = await openStorage(directory);
		const bytes = makePdfBytes(JSONL_MEDIA_CHUNK_BYTES + 128, 19);
		const { ref, sha256 } = await storage.media.put(bytes, { mimeType: "application/pdf" });
		await storage.close(context);
		openStorages.delete(storage);
		bytes[JSONL_MEDIA_CHUNK_BYTES] ^= 1;
		await writeFile(join(directory, "blobs", `${sha256}.bin`), bytes);
		const reopened = await openStorage(directory);
		expect(await reopened.media.read(ref, { offset: 0, length: 1 })).toEqual(bytes.slice(0, 1));
		await expect(reopened.media.read(ref, { offset: JSONL_MEDIA_CHUNK_BYTES, length: 1 })).rejects.toThrow(
			CorruptMediaError,
		);
		bytes[JSONL_MEDIA_CHUNK_BYTES] ^= 1;
		await reopened.media.put(bytes, { mimeType: "application/pdf" });
		const hashes = join(directory, "blobs", `${sha256}.sha256`);
		await rm(hashes);
		await expect(reopened.media.read(ref, { offset: 0, length: 1 })).rejects.toThrow(CorruptMediaError);
		await reopened.media.put(bytes, { mimeType: "application/pdf" });
		expect((await reopened.media.verify(ref)).kind).toBe("present");
		expect(await reopened.media.gc({ olderThanMs: 0 })).toBe(1);
		expect(await fileExists(hashes)).toBe(false);
	});

	it("uses openBinaryReader for ranged reads without whole-file reads and reads at most once on fallback", async () => {
		const directory = await tempDirectory();
		const largeBytes = makePdfBytes(JSONL_MEDIA_CHUNK_BYTES * 3 + 1234, 19);

		// Part A: FileSystem supporting openBinaryReader.
		let openReaderCalls = 0;
		let readBinaryBinCalls = 0;
		const readOffsets: number[] = [];
		class TrackingReaderEnv extends NodeExecutionEnv {
			override async openBinaryReader(
				path: string,
				options: { noFollow?: boolean } | undefined,
				callContext: Context,
			): Promise<Result<BinaryReader, FileError>> {
				const result = await super.openBinaryReader(path, options, callContext);
				if (result.ok && path.endsWith(".bin")) {
					openReaderCalls++;
					const inner = result.value;
					return {
						ok: true,
						value: {
							info: (ctx) => inner.info(ctx),
							read: (offset, length, ctx) => {
								readOffsets.push(offset);
								return inner.read(offset, length, ctx);
							},
							scanLines: (opts, ctx) => inner.scanLines(opts, ctx),
							close: (ctx) => inner.close(ctx),
						},
					};
				}
				return result;
			}
			override async readBinaryFile(path: string, callContext: Context): Promise<Result<Uint8Array, FileError>> {
				if (path.endsWith(".bin")) {
					readBinaryBinCalls++;
				}
				return super.readBinaryFile(path, callContext);
			}
		}

		const trackedEnv = new TrackingReaderEnv({ cwd: directory });
		const storage = await openStorage(directory, trackedEnv);
		const descriptor = await storage.media.put(largeBytes, { mimeType: "application/pdf", filename: "doc.pdf" });

		// Range read strictly inside chunk 1.
		openReaderCalls = 0;
		readBinaryBinCalls = 0;
		readOffsets.length = 0;
		const offset = JSONL_MEDIA_CHUNK_BYTES + 500;
		const slice = await storage.media.read(descriptor.ref, { offset, length: 4096 });
		expect(slice).toEqual(largeBytes.subarray(offset, offset + 4096));
		expect(openReaderCalls).toBe(1);
		expect(readBinaryBinCalls).toBe(0);
		expect(readOffsets).toEqual([JSONL_MEDIA_CHUNK_BYTES]);

		// EOF clamping and past-EOF read.
		const tail = await storage.media.read(descriptor.ref, { offset: largeBytes.length - 10, length: 100 });
		expect(tail).toEqual(largeBytes.subarray(largeBytes.length - 10));
		expect(await storage.media.read(descriptor.ref, { offset: largeBytes.length + 50, length: 10 })).toEqual(
			new Uint8Array(),
		);
		await expect(storage.media.read(descriptor.ref, { offset: -1, length: 10 })).rejects.toThrow(RangeError);

		// Full verify opens BinaryReader once for all 4 chunks.
		openReaderCalls = 0;
		readBinaryBinCalls = 0;
		expect((await storage.media.verify(descriptor.ref)).kind).toBe("present");
		expect(openReaderCalls).toBe(1);
		expect(readBinaryBinCalls).toBe(0);

		await storage.close(context);
		openStorages.delete(storage);

		// Part B: Fallback FileSystem where openBinaryReader returns not_supported.
		let fallbackBinReads = 0;
		class FallbackEnv extends NodeExecutionEnv {
			override async openBinaryReader(
				path: string,
				_options: { noFollow?: boolean } | undefined,
				_callContext: Context,
			): Promise<Result<BinaryReader, FileError>> {
				return err(new FileError("not_supported", "openBinaryReader not supported", path));
			}
			override async readBinaryFile(path: string, callContext: Context): Promise<Result<Uint8Array, FileError>> {
				if (path.endsWith(".bin")) {
					fallbackBinReads++;
				}
				return super.readBinaryFile(path, callContext);
			}
		}

		const fallbackStorage = await openStorage(directory, new FallbackEnv({ cwd: directory }));
		// Multi-chunk verify (4 chunks) must call readBinaryFile at most ONCE, not N times!
		fallbackBinReads = 0;
		expect((await fallbackStorage.media.verify(descriptor.ref)).kind).toBe("present");
		expect(fallbackBinReads).toBe(1);

		// Full read across 4 chunks also calls readBinaryFile at most ONCE.
		fallbackBinReads = 0;
		const full = await fallbackStorage.media.read(descriptor.ref);
		expect(full).toEqual(largeBytes);
		expect(fallbackBinReads).toBe(1);
	});

	it("persists commit claims atomically before main marker, recovers torn/unconfirmed tails, and compacts claims", async () => {
		const directory = await tempDirectory();
		const envOps: string[] = [];
		let failMainAppend = false;

		class CommitInterceptEnv extends NodeExecutionEnv {
			override async appendFile(
				path: string,
				content: string | Uint8Array,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				envOps.push(`append:${basename(path)}`);
				if (failMainAppend && basename(path) === "main.jsonl") {
					return err(new FileError("unknown", "injected main append failure", path));
				}
				return super.appendFile(path, content, callContext);
			}
		}

		const env = new CommitInterceptEnv({ cwd: directory });
		const storage = await openStorage(directory, env);
		await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);

		const blobA = await storage.media.put(makePngBytes(512, 1), { mimeType: "image/png" });
		const blobB = await storage.media.put(makePngBytes(512, 2), { mimeType: "image/png" });

		// Committed claim appends to claims.jsonl BEFORE main.jsonl.
		envOps.length = 0;
		await commitWrites(storage, [{ type: "media.claim", owner: "entry:10", refs: [blobA.ref] }], context);
		expect(envOps).toEqual(["append:claims.jsonl", "append:main.jsonl"]);
		expect(await storage.media.refCount(blobA.ref)).toBe(1);

		// Crash AFTER claims.jsonl append and BEFORE main.jsonl append: unconfirmed release/claim must NOT take effect.
		failMainAppend = true;
		await expect(
			commitWrites(
				storage,
				[
					{ type: "media.release", owner: "entry:10" },
					{ type: "media.claim", owner: "entry:11", refs: [blobB.ref] },
				],
				context,
			),
		).rejects.toThrow("poisoned");
		await storage.close(context);
		openStorages.delete(storage);

		// Also append a torn line at the end of claims.jsonl to verify torn-tail truncation + unconfirmed seq cleanup.
		const claimsPath = join(directory, "blobs", "claims.jsonl");
		await writeFile(claimsPath, '{"format":1,"type":"claim","owner":"torn', { flag: "a" });

		const reopened = await openStorage(directory);
		expect(await reopened.media.refCount(blobA.ref)).toBe(1);
		expect(await reopened.media.refCount(blobB.ref)).toBe(0);

		// Compaction: churn claim/release ops until compaction fires, preserving all active owners.
		await reopened.media.claim([blobB.ref], "owner:keep");
		await reopened.media.claim([blobA.ref], "owner:keep"); // union per owner
		let peakLines = 0;
		let postCompactLines = 0;
		for (let i = 0; i < 35; i++) {
			await reopened.media.claim([blobB.ref], `churn:${i}`);
			await reopened.media.release(`churn:${i}`);
			const lines = (await readFile(claimsPath, "utf8")).split("\n").filter((line) => line.length > 0);
			if (lines.length > peakLines) {
				peakLines = lines.length;
			}
			if (peakLines >= 60 && lines.length <= 4) {
				postCompactLines = lines.length;
				break;
			}
		}
		expect(peakLines).toBeGreaterThanOrEqual(60);
		expect(postCompactLines).toBeGreaterThanOrEqual(2);
		expect(postCompactLines).toBeLessThanOrEqual(4);

		await reopened.close(context);
		openStorages.delete(reopened);

		const afterCompact = await openStorage(directory);
		expect(await afterCompact.media.refCount(blobA.ref)).toBe(2); // entry:10 + owner:keep
		expect(await afterCompact.media.refCount(blobB.ref)).toBe(1); // owner:keep
	});

	it("repairs torn tail after a failed direct claims.jsonl append so subsequent claims never fuse", async () => {
		const directory = await tempDirectory();
		let failNextClaimShort = false;

		class ShortClaimAppendEnv extends NodeExecutionEnv {
			override async appendFile(
				path: string,
				content: string | Uint8Array,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				if (failNextClaimShort && basename(path) === "claims.jsonl") {
					failNextClaimShort = false;
					const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
					const half = bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 2)));
					await super.appendFile(path, half, callContext);
					return err(new FileError("unknown", "injected short claims append", path));
				}
				return super.appendFile(path, content, callContext);
			}
		}

		const storage = await openStorage(directory, new ShortClaimAppendEnv({ cwd: directory }));
		const blobA = await storage.media.put(makePngBytes(256, 31), { mimeType: "image/png" });
		const blobB = await storage.media.put(makePngBytes(256, 32), { mimeType: "image/png" });

		await storage.media.claim([blobA.ref], "owner:first");

		// Inject a short write on the second claim; it must fail AND roll back the partial line.
		failNextClaimShort = true;
		await expect(storage.media.claim([blobB.ref], "owner:failed")).rejects.toThrow("injected short claims append");
		expect(await storage.media.refCount(blobB.ref)).toBe(0);

		// Immediately issue another claim: must NOT fuse onto the torn tail!
		await storage.media.claim([blobB.ref], "owner:second");
		expect(await storage.media.refCount(blobA.ref)).toBe(1);
		expect(await storage.media.refCount(blobB.ref)).toBe(1);

		await storage.close(context);
		openStorages.delete(storage);

		// Reopen cleanly with zero corruption.
		const reopened = await openStorage(directory);
		expect(await reopened.media.refCount(blobA.ref)).toBe(1);
		expect(await reopened.media.refCount(blobB.ref)).toBe(1);
	});

	it("eliminates GC vs publication race when gc({ olderThanMs: 0 }) runs mid-publish", async () => {
		const directory = await tempDirectory();
		let gcDuringWrite: Promise<number> | undefined;
		let gcBetweenRenames: Promise<number> | undefined;
		const timeline: string[] = [];

		class RaceEnv extends NodeExecutionEnv {
			storage: JsonlStorage | undefined;

			override async listDir(path: string, callContext: Context): Promise<Result<FileInfo[], FileError>> {
				if (basename(path) === "blobs") {
					timeline.push("gc:listDir");
				}
				return super.listDir(path, callContext);
			}
			override async writeFile(
				path: string,
				content: string | Uint8Array,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				const result = await super.writeFile(path, content, callContext);
				// Trigger gc(0) while temp metadata is being written (activePublishes holds sha256).
				if (gcDuringWrite === undefined && basename(path).endsWith(".json") && this.storage !== undefined) {
					timeline.push("trigger:gcDuringWrite");
					gcDuringWrite = this.storage.media.gc({ olderThanMs: 0 });
					await gcDuringWrite;
				}
				return result;
			}
			override async renameFile(
				sourcePath: string,
				destinationPath: string,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				const result = await super.renameFile(sourcePath, destinationPath, callContext);
				if (destinationPath.endsWith(".bin")) {
					timeline.push("rename:bin");
					if (gcBetweenRenames === undefined && this.storage !== undefined) {
						timeline.push("trigger:gcBetweenRenames");
						gcBetweenRenames = this.storage.media.gc({ olderThanMs: 0 });
						await Promise.resolve();
					}
				} else if (destinationPath.endsWith(".json")) {
					timeline.push("rename:json");
				}
				return result;
			}
		}

		const env = new RaceEnv({ cwd: directory });
		const storage = await openStorage(directory, env);
		env.storage = storage;

		const bytes = makePngBytes(1024, 55);
		const descriptor = await storage.media.put(bytes, { mimeType: "image/png" });
		// 1. GC triggered while publish was staging saw activePublishes and deleted nothing.
		expect(await gcDuringWrite).toBe(0);

		// 2. GC triggered between rename(.bin) and rename(.json) was serialized strictly AFTER rename(.json).
		const binIdx = timeline.indexOf("rename:bin");
		const jsonIdx = timeline.indexOf("rename:json");
		const gcListAfterBin = timeline.findIndex((event, i) => i > binIdx && event === "gc:listDir");
		expect(binIdx).toBeGreaterThan(-1);
		expect(jsonIdx).toBeGreaterThan(binIdx);
		expect(gcListAfterBin).toBeGreaterThan(jsonIdx);

		// 3. Because GC ran strictly after publish completed, the unclaimed blob is cleanly deleted (missing, never corrupt).
		expect(await gcBetweenRenames).toBe(1);
		expect(await storage.media.verify(descriptor.ref)).toEqual({ kind: "missing" });

		// 4. Default gc() respects DEFAULT_MEDIA_GC_GRACE_MS (does not sweep fresh unclaimed blobs); explicit {olderThanMs: 0} sweeps.
		const descriptor2 = await storage.media.put(bytes, { mimeType: "image/png" });
		expect(await storage.media.gc()).toBe(0);
		expect((await storage.media.verify(descriptor2.ref)).kind).toBe("present");
		await storage.media.claim([descriptor2.ref], "owner:keep");
		expect(await storage.media.gc({ olderThanMs: 0 })).toBe(0);
		expect(await storage.media.verify(descriptor2.ref)).toEqual({ kind: "present", descriptor: descriptor2 });
		expect(await storage.media.read(descriptor2.ref)).toEqual(bytes);
	});

	it("preserves pending commit claims when a prior commit's compaction runs while a second commit is gated before main.jsonl", async () => {
		const directory = await tempDirectory();
		const mainGate = Promise.withResolvers<undefined>();
		const mainReached = Promise.withResolvers<undefined>();
		let gateNextMain = false;
		let waitCommit2BeforeCompact = false;
		let waitedBeforeCompact = false;

		class GatedMainEnv extends NodeExecutionEnv {
			override async appendFile(
				path: string,
				content: string | Uint8Array,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				if (gateNextMain && basename(path) === "main.jsonl") {
					gateNextMain = false;
					mainReached.resolve(undefined);
					await mainGate.promise;
				}
				return super.appendFile(path, content, callContext);
			}

			override async flushFile(path: string, callContext: Context): Promise<Result<void, FileError>> {
				// Gate Commit 1's post-commit maintenance until Commit 2 has appended claims.jsonl and paused at main.jsonl.
				if (waitCommit2BeforeCompact && basename(path) === "main.jsonl") {
					waitCommit2BeforeCompact = false;
					await mainReached.promise;
					waitedBeforeCompact = true;
				}
				return super.flushFile(path, callContext);
			}
		}

		const storage = await openStorage(directory, new GatedMainEnv({ cwd: directory }), { fsync: true });
		await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);

		const blob = await storage.media.put(makePngBytes(512, 91), { mimeType: "image/png" });
		const committedBlob = await storage.media.put(makePngBytes(512, 92), { mimeType: "image/png" });

		// Bring claimsLogLines to 63 (one line short of compaction threshold 64).
		for (let i = 0; i < 31; i++) {
			await storage.media.claim([blob.ref], `prep:${i}`);
			await storage.media.release(`prep:${i}`);
		}
		await storage.media.claim([blob.ref], "owner:retained");

		// Commit 1 pushes claimsLogLines to 64 (triggering maintainAfterCommit -> flush(main.jsonl) -> compactClaims).
		// Inside Commit 1's synchronous receive callback, start Commit 2 whose main.jsonl append is gated, and gate
		// Commit 1's maintenance until Commit 2 has already appended its claims.jsonl line and paused at main.jsonl.
		let secondCommit: Promise<unknown> | undefined;
		const firstCommit = storage.commit(
			[[{ type: "media.claim", owner: "entry:first", refs: [blob.ref] }]],
			() => {
				waitCommit2BeforeCompact = true;
				gateNextMain = true;
				secondCommit = storage.commit(
					[[{ type: "media.claim", owner: "entry:second", refs: [committedBlob.ref] }]],
					() => {},
					context,
				);
			},
			context,
		);

		// Commit 1 finishes maintenance strictly AFTER Commit 2 paused before main.jsonl, while mainGate is STILL closed.
		await firstCommit;
		expect(waitedBeforeCompact).toBe(true);

		// Commit 2's pending claim line must still be present in claims.jsonl while Commit 2 is still gated.
		const midClaimsText = await readFile(join(directory, "blobs", "claims.jsonl"), "utf8");
		const midClaimsLines = midClaimsText.split("\n").filter((line) => line.length > 0);
		expect(midClaimsLines.length).toBeGreaterThanOrEqual(65);
		expect(midClaimsText).toContain("entry:second");
		expect(midClaimsText).toContain(committedBlob.ref);

		// Concurrent gc({ olderThanMs: 0 }) MUST execute and finish BEFORE mainGate is released, proving
		// pendingCommitRefs protects committedBlob in the window between claims-append and main-marker adoption.
		const deletedDuringPendingCommit = await storage.media.gc({ olderThanMs: 0 });
		expect(deletedDuringPendingCommit).toBe(0);
		expect((await storage.media.verify(committedBlob.ref)).kind).toBe("present");

		// Only now release Commit 2's main.jsonl marker and verify deferred compaction shrank claims.jsonl while keeping entry:second.
		mainGate.resolve(undefined);
		await secondCommit;
		const postClaimsText = await readFile(join(directory, "blobs", "claims.jsonl"), "utf8");
		const postClaimsLines = postClaimsText.split("\n").filter((line) => line.length > 0);
		expect(postClaimsLines.length).toBeLessThan(midClaimsLines.length);
		expect(postClaimsLines.length).toBeLessThanOrEqual(4);
		expect(postClaimsText).toContain("entry:second");
		expect(postClaimsText).toContain(committedBlob.ref);
		expect((await storage.media.verify(committedBlob.ref)).kind).toBe("present");

		expect(await storage.media.refCount(blob.ref)).toBe(2); // owner:retained + entry:first
		expect(await storage.media.refCount(committedBlob.ref)).toBe(1); // entry:second

		await storage.close(context);
		openStorages.delete(storage);

		const reopened = await openStorage(directory);
		expect(await reopened.media.refCount(blob.ref)).toBe(2);
		expect(await reopened.media.refCount(committedBlob.ref)).toBe(1);
	});

	it("enforces readOnly guarantees: creates no blobs dir, skips repairs, runs no GC, and supports cross-store copyTo", async () => {
		const directory = await tempDirectory();
		const writer = await openStorage(directory);
		await commitWrites(writer, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
		await writer.close(context);
		openStorages.delete(writer);

		// No blobs/ exists yet; readOnly open + operations must NOT create blobs/.
		expect(await fileExists(join(directory, "blobs"))).toBe(false);
		const missingRef: MediaBlobRef = `sha256-${"0".repeat(64)}`;
		const emptyViewer = await openStorage(directory, new NodeExecutionEnv({ cwd: directory }), { readOnly: true });
		expect(await emptyViewer.media.stat(missingRef)).toBeUndefined();
		expect(await emptyViewer.media.verify(missingRef)).toEqual({ kind: "missing" });
		expect(await emptyViewer.media.read(missingRef)).toBeUndefined();
		expect(await emptyViewer.media.refCount(missingRef)).toBe(0);
		expect(await emptyViewer.media.gc({ olderThanMs: 0 })).toBe(0);
		await expect(emptyViewer.media.put(makePngBytes(128), { mimeType: "image/png" })).rejects.toBeInstanceOf(
			JsonlStorageReadOnlyError,
		);
		await expect(emptyViewer.media.claim([missingRef], "owner:ro")).rejects.toBeInstanceOf(JsonlStorageReadOnlyError);
		await expect(emptyViewer.media.release("owner:ro")).rejects.toBeInstanceOf(JsonlStorageReadOnlyError);
		expect(await fileExists(join(directory, "blobs"))).toBe(false);
		await emptyViewer.close(context);
		openStorages.delete(emptyViewer);

		// Populate blobs + torn claims.jsonl + leftover temp file, then verify readOnly writes nothing.
		const writer2 = await openStorage(directory);
		const bytes = makePngBytes(2048, 77);
		const descriptor = await writer2.media.put(bytes, { mimeType: "image/png", filename: "ro.png" });
		const unclaimed = await writer2.media.put(makePngBytes(512, 88), { mimeType: "image/png" });
		await writer2.media.claim([descriptor.ref], "owner:valid");
		await writer2.close(context);
		openStorages.delete(writer2);

		const blobsDir = join(directory, "blobs");
		const claimsPath = join(blobsDir, "claims.jsonl");
		await writeFile(claimsPath, '{"format":1,"type":"claim","owner":"torn', { flag: "a" });
		await writeFile(join(blobsDir, ".tmp-keep.bin"), "leftover");
		const claimsBefore = await readFile(claimsPath);

		const viewer = await openStorage(directory, new NodeExecutionEnv({ cwd: directory }), { readOnly: true });
		expect(await viewer.media.verify(descriptor.ref)).toEqual({ kind: "present", descriptor });
		expect(await viewer.media.read(descriptor.ref)).toEqual(bytes);
		expect(await viewer.media.refCount(descriptor.ref)).toBe(1);
		// GC is a no-op on readOnly even for unclaimed blobs.
		expect(await viewer.media.gc({ olderThanMs: 0 })).toBe(0);
		expect((await viewer.media.verify(unclaimed.ref)).kind).toBe("present");
		// No files modified or removed in blobs/.
		expect(await readFile(claimsPath)).toEqual(claimsBefore);
		expect(await readdir(blobsDir)).toContain(".tmp-keep.bin");

		// Cross-store copyTo from readOnly source to writable destination works cleanly.
		const targetDir = await tempDirectory("pi-durable-jsonl-target-");
		const target = await openStorage(targetDir);
		const copied = await viewer.media.copyTo(descriptor.ref, target.media, "fork:target");
		expect(copied.ref).toBe(descriptor.ref);
		expect(await target.media.read(descriptor.ref)).toEqual(bytes);
		expect(await target.media.refCount(descriptor.ref)).toBe(1);
	});

	it("treats post-append compaction on direct claim and release as best-effort maintenance", async () => {
		const directory = await tempDirectory();
		let failCompactWrites = false;
		let compactAttempts = 0;

		class FailingCompactEnv extends NodeExecutionEnv {
			override async writeFile(
				path: string,
				content: string | Uint8Array,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				if (failCompactWrites && basename(path).startsWith(".tmp-claims-")) {
					compactAttempts += 1;
					return err(new FileError("unknown", "injected compaction write failure", path));
				}
				return super.writeFile(path, content, callContext);
			}
		}

		const storage = await openStorage(directory, new FailingCompactEnv({ cwd: directory }));
		const blob = await storage.media.put(makePngBytes(256, 61), { mimeType: "image/png" });

		// Reach 62 lines (just below compaction threshold 64).
		for (let i = 0; i < 31; i++) {
			await storage.media.claim([blob.ref], `prep:${i}`);
			await storage.media.release(`prep:${i}`);
		}
		await storage.media.claim([blob.ref], "owner:trigger-release");

		// Line 64 on direct claim triggers compaction; failure must NOT reject the durable claim.
		failCompactWrites = true;
		await expect(storage.media.claim([blob.ref], "owner:survived-claim")).resolves.toBeUndefined();
		expect(compactAttempts).toBe(1);
		expect(await storage.media.refCount(blob.ref)).toBe(2);

		// Line 65 on direct release also triggers compaction; failure must NOT reject the durable release.
		await expect(storage.media.release("owner:trigger-release")).resolves.toBeUndefined();
		expect(compactAttempts).toBe(2);
		expect(await storage.media.refCount(blob.ref)).toBe(1);

		await storage.close(context);
		openStorages.delete(storage);

		const reopened = await openStorage(directory);
		expect(await reopened.media.refCount(blob.ref)).toBe(1);
	});

	it("flushes main.jsonl before replacing claims.jsonl during compaction so watermark never outruns durable main.jsonl", async () => {
		const directory = await tempDirectory();
		const events: string[] = [];

		class FlushOrderEnv extends NodeExecutionEnv {
			override async flushFile(path: string, callContext: Context): Promise<Result<void, FileError>> {
				events.push(`flush:${basename(path)}`);
				return super.flushFile(path, callContext);
			}
			override async renameFile(
				sourcePath: string,
				destinationPath: string,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				events.push(`rename:${basename(sourcePath)}->${basename(destinationPath)}`);
				return super.renameFile(sourcePath, destinationPath, callContext);
			}
		}

		// Even with fsync: false, compacting a claims log with confirmed commit seqs must flush main.jsonl first.
		const storage = await openStorage(directory, new FlushOrderEnv({ cwd: directory }));
		await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
		const blob = await storage.media.put(makePngBytes(256, 63), { mimeType: "image/png" });
		await commitWrites(storage, [{ type: "media.claim", owner: "entry:1", refs: [blob.ref] }], context);

		events.length = 0;
		for (let i = 0; i < 32; i++) {
			await storage.media.claim([blob.ref], `churn:${i}`);
			await storage.media.release(`churn:${i}`);
		}
		const renameIdx = events.findIndex((event) => event.endsWith("->claims.jsonl"));
		const mainFlushIdx = events.findIndex((event, i) => i < renameIdx && event === "flush:main.jsonl");
		expect(renameIdx).toBeGreaterThan(-1);
		expect(mainFlushIdx).toBeGreaterThan(-1);
	});

	it("seeds recovered main.jsonl claims into claims.jsonl on writable open so later appends never shadow them", async () => {
		const directory = await tempDirectory();
		const writer = await openStorage(directory);
		await commitWrites(writer, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
		const blobA = await writer.media.put(makePngBytes(256, 71), { mimeType: "image/png" });
		const blobB = await writer.media.put(makePngBytes(256, 72), { mimeType: "image/png" });
		await commitWrites(writer, [{ type: "media.claim", owner: "entry:seeded", refs: [blobA.ref] }], context);
		await writer.close(context);
		openStorages.delete(writer);

		// Remove claims.jsonl to force recovery from main.jsonl fallback ops.
		const claimsPath = join(directory, "blobs", "claims.jsonl");
		await rm(claimsPath);
		expect(await fileExists(claimsPath)).toBe(false);

		// Read-only open reconstructs in memory without creating claims.jsonl.
		const ro = await openStorage(directory, new NodeExecutionEnv({ cwd: directory }), { readOnly: true });
		expect(await ro.media.refCount(blobA.ref)).toBe(1);
		expect(await fileExists(claimsPath)).toBe(false);
		await ro.close(context);
		openStorages.delete(ro);

		// Writable open reconstructs from main.jsonl and immediately persists claims.jsonl atomically.
		const recovered = await openStorage(directory);
		expect(await recovered.media.refCount(blobA.ref)).toBe(1);
		expect(await fileExists(claimsPath)).toBe(true);

		// A subsequent direct claim appends after the seeded ownership; neither owner is lost on reopen.
		await recovered.media.claim([blobB.ref], "owner:later");
		await recovered.close(context);
		openStorages.delete(recovered);

		const reopened = await openStorage(directory);
		expect(await reopened.media.refCount(blobA.ref)).toBe(1);
		expect(await reopened.media.refCount(blobB.ref)).toBe(1);
	});

	it("reconciles confirmed main.jsonl claims after a torn trailing claims.jsonl line without resurrecting released owners", async () => {
		const directory = await tempDirectory();
		const writer = await openStorage(directory);
		await commitWrites(writer, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);

		const blobKeep = await writer.media.put(makePngBytes(256, 81), { mimeType: "image/png" });
		const blobReleased = await writer.media.put(makePngBytes(256, 82), { mimeType: "image/png" });
		const blobTorn = await writer.media.put(makePngBytes(256, 83), { mimeType: "image/png" });

		// Seq 2 claims blobReleased; later direct release + compaction must NOT be resurrected.
		await commitWrites(writer, [{ type: "media.claim", owner: "entry:released", refs: [blobReleased.ref] }], context);
		await writer.media.release("entry:released");
		for (let i = 0; i < 32; i++) {
			await writer.media.claim([blobKeep.ref], `compact:${i}`);
			await writer.media.release(`compact:${i}`);
		}

		// Seq 3 claims inbox:1 for blobKeep, then Seq 4 atomically releases inbox:1 and claims entry:4 for blobTorn.
		await commitWrites(writer, [{ type: "media.claim", owner: "inbox:1", refs: [blobKeep.ref] }], context);
		await commitWrites(
			writer,
			[
				{ type: "media.release", owner: "inbox:1" },
				{ type: "media.claim", owner: "entry:4", refs: [blobTorn.ref] },
			],
			context,
		);
		await writer.close(context);
		openStorages.delete(writer);

		// Simulate an unsynced crash where main.jsonl has complete Seq 4, but the final line in claims.jsonl (entry:4) is torn.
		const claimsPath = join(directory, "blobs", "claims.jsonl");
		const fullClaims = await readFile(claimsPath, "utf8");
		const tornClaims = fullClaims.slice(0, fullClaims.length - 12);
		await writeFile(claimsPath, tornClaims);

		// Read-only open reconciles in memory without modifying claims.jsonl.
		const ro = await openStorage(directory, new NodeExecutionEnv({ cwd: directory }), { readOnly: true });
		expect(await ro.media.refCount(blobReleased.ref)).toBe(0);
		expect(await ro.media.refCount(blobKeep.ref)).toBe(0); // inbox:1 was released in Seq 4
		expect(await ro.media.refCount(blobTorn.ref)).toBe(1); // entry:4 reconciled from main.jsonl
		expect(await readFile(claimsPath, "utf8")).toBe(tornClaims);
		await ro.close(context);
		openStorages.delete(ro);

		// Writable open trims the torn line, reconciles entry:4 from main.jsonl, persists repaired claims.jsonl, and protects blobTorn from GC.
		const recovered = await openStorage(directory);
		expect(await recovered.media.refCount(blobReleased.ref)).toBe(0);
		expect(await recovered.media.refCount(blobKeep.ref)).toBe(0);
		expect(await recovered.media.refCount(blobTorn.ref)).toBe(1);
		expect(await recovered.media.gc({ olderThanMs: 0 })).toBe(2); // deletes blobKeep & blobReleased, NEVER blobTorn
		expect((await recovered.media.verify(blobTorn.ref)).kind).toBe("present");
		await recovered.close(context);
		openStorages.delete(recovered);

		// Reopening again after repaired persistence keeps exact ownership.
		const reopened = await openStorage(directory);
		expect(await reopened.media.refCount(blobTorn.ref)).toBe(1);
		expect(await reopened.media.refCount(blobReleased.ref)).toBe(0);
		expect((await reopened.media.verify(blobTorn.ref)).kind).toBe("present");
	});

	it("eliminates GC vs concurrent put dedup-renewal TOCTOU and republishes cleanly if binary vanished before renew", async () => {
		const directory = await tempDirectory();
		const bytes = makePngBytes(1024, 97);

		// Part A: GC pauses while reading a stale blob's descriptor; concurrent put enters publishing/dedup-renewal.
		// GC must recheck protection after awaiting stat and skip unlinking the blob.
		const gcStatEntered = Promise.withResolvers<undefined>();
		const gcStatRelease = Promise.withResolvers<undefined>();
		let pauseNextMetaRead = false;
		let releaseGcOnPutVerify = false;
		let removeBinOnNextRenewMetaWrite = false;
		let targetBinPath = "";

		class DedupRaceEnv extends NodeExecutionEnv {
			override async readBinaryFile(path: string, callContext: Context): Promise<Result<Uint8Array, FileError>> {
				const result = await super.readBinaryFile(path, callContext);
				if (path.endsWith(".json")) {
					if (pauseNextMetaRead) {
						pauseNextMetaRead = false;
						releaseGcOnPutVerify = true;
						gcStatEntered.resolve(undefined);
						await gcStatRelease.promise;
					} else if (releaseGcOnPutVerify) {
						// put() has entered #publishing and started verify(): resume GC now to prove it rechecks protection.
						releaseGcOnPutVerify = false;
						gcStatRelease.resolve(undefined);
					}
				}
				return result;
			}
			override async writeFile(
				path: string,
				content: string | Uint8Array,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				const result = await super.writeFile(path, content, callContext);
				if (
					removeBinOnNextRenewMetaWrite &&
					basename(path).startsWith(".tmp-") &&
					basename(path).endsWith(".json")
				) {
					removeBinOnNextRenewMetaWrite = false;
					await super.remove(targetBinPath, { force: true }, callContext);
				}
				return result;
			}
		}

		const storage = await openStorage(directory, new DedupRaceEnv({ cwd: directory }));
		const initial = await storage.media.put(bytes, { mimeType: "image/png" });
		const blobsDir = join(directory, "blobs");
		const metaPath = join(blobsDir, `${initial.sha256}.json`);
		targetBinPath = join(blobsDir, `${initial.sha256}.bin`);

		// Make descriptor stale so dedup triggers renew() and gc() considers it expired.
		const staleCreatedAt = Date.now() - 10 * 60 * 1000;
		await writeFile(
			metaPath,
			JSON.stringify({
				sha256: initial.sha256,
				size: initial.size,
				mimeType: initial.mimeType,
				createdAt: staleCreatedAt,
			}),
		);

		pauseNextMetaRead = true;
		const gcRun = storage.media.gc({ olderThanMs: 0 });
		await gcStatEntered.promise;

		// Start concurrent dedup put while GC is paused between stat() and remove(); put's verify() releases GC.
		const putRun = storage.media.put(bytes, { mimeType: "image/png" });

		const [deleted, renewed] = await Promise.all([gcRun, putRun]);
		expect(deleted).toBe(0);
		expect(renewed.createdAt).toBeGreaterThan(staleCreatedAt);
		expect(await storage.media.verify(initial.ref)).toEqual({ kind: "present", descriptor: renewed });
		expect(await storage.media.read(initial.ref)).toEqual(bytes);

		// Part B: Simulate binary vanishing right before renew() acquires the lock on a stale dedup put.
		// renew() must refuse to publish a dangling .json, and put() must cleanly republish both .bin and .json.
		await writeFile(
			metaPath,
			JSON.stringify({
				sha256: initial.sha256,
				size: initial.size,
				mimeType: initial.mimeType,
				createdAt: staleCreatedAt,
			}),
		);
		removeBinOnNextRenewMetaWrite = true;
		const republished = await storage.media.put(bytes, { mimeType: "image/png" });
		expect(republished.createdAt).toBeGreaterThan(staleCreatedAt);
		expect(await storage.media.verify(initial.ref)).toEqual({ kind: "present", descriptor: republished });
		expect(await storage.media.read(initial.ref)).toEqual(bytes);

		// Part C: If the binary vanished before renew() AND the mutable source mutated before rewrite,
		// putReader() must reject with "Media changed while reading" instead of publishing mutated bytes.
		await writeFile(
			metaPath,
			JSON.stringify({
				sha256: initial.sha256,
				size: initial.size,
				mimeType: initial.mimeType,
				createdAt: staleCreatedAt,
			}),
		);
		const mutableBytes = new Uint8Array(bytes);
		let readCount = 0;
		const mutableReader: MediaByteReader = {
			size: mutableBytes.length,
			read: async (offset, length) => {
				readCount += 1;
				// After initial hash + MIME sniff (first 2 reads), mutate the source before republishVerified rereads.
				if (readCount >= 3) {
					mutableBytes[mutableBytes.length - 1] ^= 0xff;
				}
				return mutableBytes.subarray(offset, offset + length);
			},
		};
		removeBinOnNextRenewMetaWrite = true;
		await expect(
			storage.media.putReader(mutableReader, mutableBytes.length, { mimeType: "image/png" }),
		).rejects.toThrow("Media changed while reading");
		expect(await fileExists(targetBinPath)).toBe(false);
	});

	it("refuses commit cleanly without poisoning if GC deleted an unowned blob before commit acquired the claims lock", async () => {
		const directory = await tempDirectory();
		const gcEntered = Promise.withResolvers<undefined>();
		const gcRelease = Promise.withResolvers<undefined>();
		let pauseNextRemove = false;
		const gcEvents: string[] = [];

		class GcFirstEnv extends NodeExecutionEnv {
			override async flushFile(path: string, callContext: Context): Promise<Result<void, FileError>> {
				gcEvents.push(`flush:${basename(path)}`);
				return super.flushFile(path, callContext);
			}
			override async remove(
				path: string,
				options: { recursive?: boolean; force?: boolean } | undefined,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				gcEvents.push(`remove:${basename(path)}`);
				if (pauseNextRemove && path.endsWith(".json")) {
					pauseNextRemove = false;
					gcEntered.resolve(undefined);
					await gcRelease.promise;
				}
				return super.remove(path, options, callContext);
			}
		}

		const storage = await openStorage(directory, new GcFirstEnv({ cwd: directory }));
		await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);

		const doomed = await storage.media.put(makePngBytes(512, 101), { mimeType: "image/png" });
		const survivor = await storage.media.put(makePngBytes(512, 102), { mimeType: "image/png" });

		// GC acquires the claims lock first and begins deleting the unowned doomed blob.
		gcEvents.length = 0;
		pauseNextRemove = true;
		const gcRun = storage.media.gc({ olderThanMs: 0 });
		await gcEntered.promise;

		// Both a claiming commit AND a direct claim queued behind GC must wait for GC, see doomed/survivor gone, and reject cleanly.
		const commitRun = commitWrites(
			storage,
			[{ type: "media.claim", owner: "entry:doomed", refs: [doomed.ref] }],
			context,
		);
		const directClaimRun = storage.media.claim([survivor.ref], "owner:survivor");
		gcRelease.resolve(undefined);

		expect(await gcRun).toBe(2);
		const firstRemoveIdx = gcEvents.findIndex((event) => event.startsWith("remove:"));
		const mainFlushBeforeRemoveIdx = gcEvents.findIndex(
			(event, i) => i < firstRemoveIdx && event === "flush:main.jsonl",
		);
		expect(firstRemoveIdx).toBeGreaterThan(-1);
		expect(mainFlushBeforeRemoveIdx).toBeGreaterThan(-1);
		await expect(commitRun).rejects.toThrow(`Cannot claim missing media blob ${doomed.ref}`);
		await expect(directClaimRun).rejects.toThrow(`Cannot claim missing media blob ${survivor.ref}`);

		// Storage is NOT poisoned and remains usable for subsequent puts/commits.
		const fresh = await storage.media.put(makePngBytes(512, 103), { mimeType: "image/png" });
		await commitWrites(storage, [{ type: "media.claim", owner: "entry:fresh", refs: [fresh.ref] }], context);
		expect(await storage.media.refCount(doomed.ref)).toBe(0);
		expect(await storage.media.refCount(survivor.ref)).toBe(0);
		expect(await storage.media.refCount(fresh.ref)).toBe(1);
	});

	it("flushes parent storage directory when creating blobs/ even under default fsync: false", async () => {
		const directory = await tempDirectory();
		const blobsDir = join(directory, "blobs");
		const events: string[] = [];

		class FsyncOrderEnv extends NodeExecutionEnv {
			override async createDir(
				path: string,
				options: { recursive?: boolean } | undefined,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				events.push(`createDir:${path}`);
				return super.createDir(path, options, callContext);
			}
			override async flushDir(path: string, callContext: Context): Promise<Result<void, FileError>> {
				events.push(`flushDir:${path}`);
				return super.flushDir(path, callContext);
			}
			override async renameFile(from: string, to: string, callContext: Context): Promise<Result<void, FileError>> {
				events.push(`rename:${basename(to)}`);
				return super.renameFile(from, to, callContext);
			}
		}

		// Default fsync is false.
		const storage = await openStorage(directory, new FsyncOrderEnv({ cwd: directory }));
		events.length = 0;
		await storage.media.put(makePngBytes(512, 111), { mimeType: "image/png" });

		const createBlobsIdx = events.indexOf(`createDir:${blobsDir}`);
		const flushParentIdx = events.indexOf(`flushDir:${directory}`);
		const firstRenameIdx = events.findIndex((event) => event.startsWith("rename:"));
		expect(createBlobsIdx).toBeGreaterThan(-1);
		expect(flushParentIdx).toBeGreaterThan(createBlobsIdx);
		expect(firstRenameIdx).toBeGreaterThan(flushParentIdx);
	});

	it("flushes blobs/claims.jsonl and blobs/ directory alongside main.jsonl before GC unlinks blobs under fsync: false", async () => {
		const directory = await tempDirectory();
		const blobsDir = join(directory, "blobs");
		const events: string[] = [];

		class GcFlushOrderEnv extends NodeExecutionEnv {
			override async flushFile(path: string, callContext: Context): Promise<Result<void, FileError>> {
				events.push(`flushFile:${basename(path)}`);
				return super.flushFile(path, callContext);
			}
			override async flushDir(path: string, callContext: Context): Promise<Result<void, FileError>> {
				events.push(`flushDir:${path}`);
				return super.flushDir(path, callContext);
			}
			override async remove(
				path: string,
				options: { recursive?: boolean; force?: boolean } | undefined,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				events.push(`remove:${basename(path)}`);
				return super.remove(path, options, callContext);
			}
		}

		// Default fsync is false.
		const storage = await openStorage(directory, new GcFlushOrderEnv({ cwd: directory }));
		await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);

		const blob = await storage.media.put(makePngBytes(512, 112), { mimeType: "image/png" });
		await storage.media.claim([blob.ref], "owner:direct");
		await storage.media.release("owner:direct");

		events.length = 0;
		expect(await storage.media.gc({ olderThanMs: 0 })).toBe(1);

		const firstRemoveIdx = events.findIndex((event) => event.startsWith("remove:"));
		const flushMainIdx = events.indexOf("flushFile:main.jsonl");
		const flushClaimsIdx = events.indexOf("flushFile:claims.jsonl");
		const flushBlobsDirIdx = events.indexOf(`flushDir:${blobsDir}`);

		expect(firstRemoveIdx).toBeGreaterThan(-1);
		expect(flushMainIdx).toBeGreaterThan(-1);
		expect(flushMainIdx).toBeLessThan(firstRemoveIdx);
		expect(flushClaimsIdx).toBeGreaterThan(-1);
		expect(flushClaimsIdx).toBeLessThan(firstRemoveIdx);
		expect(flushBlobsDirIdx).toBeGreaterThan(flushClaimsIdx);
		expect(flushBlobsDirIdx).toBeLessThan(firstRemoveIdx);
	});

	it("coalesces concurrent republishVerified calls on MissingRenewBlobError and preserves activePublishes protection", async () => {
		const directory = await tempDirectory();
		const blobsDir = join(directory, "blobs");
		const bytes = makePngBytes(1024, 121);

		let removeBinOnNextRenewMetaWrite = false;
		let targetBinPath = "";
		let pauseNextRenewWrite = false;
		let pauseNextPublishBinRename = false;
		let binRenamesAfterInitial = 0;
		const renewWriteEntered = Promise.withResolvers<undefined>();
		const renewWriteRelease = Promise.withResolvers<undefined>();
		const publishEntered = Promise.withResolvers<undefined>();
		const publishRelease = Promise.withResolvers<undefined>();

		class CoalesceRepublishEnv extends NodeExecutionEnv {
			storage: JsonlStorage | undefined;

			override async writeFile(
				path: string,
				content: string | Uint8Array,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				const result = await super.writeFile(path, content, callContext);
				if (
					removeBinOnNextRenewMetaWrite &&
					basename(path).startsWith(".tmp-") &&
					basename(path).endsWith(".json")
				) {
					removeBinOnNextRenewMetaWrite = false;
					if (pauseNextRenewWrite) {
						pauseNextRenewWrite = false;
						renewWriteEntered.resolve(undefined);
						await renewWriteRelease.promise;
					}
					await super.remove(targetBinPath, { force: true }, callContext);
				}
				return result;
			}

			override async renameFile(from: string, to: string, callContext: Context): Promise<Result<void, FileError>> {
				if (to === targetBinPath) {
					binRenamesAfterInitial += 1;
					if (pauseNextPublishBinRename) {
						pauseNextPublishBinRename = false;
						publishEntered.resolve(undefined);
						await publishRelease.promise;
					}
				}
				return super.renameFile(from, to, callContext);
			}
		}

		const env = new CoalesceRepublishEnv({ cwd: directory });
		const storage = await openStorage(directory, env);
		env.storage = storage;

		const initial = await storage.media.put(bytes, { mimeType: "image/png" });
		const metaPath = join(blobsDir, `${initial.sha256}.json`);
		targetBinPath = join(blobsDir, `${initial.sha256}.bin`);
		binRenamesAfterInitial = 0;

		const staleCreatedAt = Date.now() - 10 * 60 * 1000;
		await writeFile(
			metaPath,
			JSON.stringify({
				sha256: initial.sha256,
				size: initial.size,
				mimeType: initial.mimeType,
				createdAt: staleCreatedAt,
			}),
		);

		let readerAReads = 0;
		let readerBReads = 0;
		const readerBSniffed = Promise.withResolvers<undefined>();
		const readerA: MediaByteReader = {
			size: bytes.length,
			read: async (offset, length) => {
				readerAReads += 1;
				return bytes.subarray(offset, offset + length);
			},
		};
		const readerB: MediaByteReader = {
			size: bytes.length,
			read: async (offset, length) => {
				readerBReads += 1;
				if (readerBReads === 2) {
					readerBSniffed.resolve(undefined);
				}
				return bytes.subarray(offset, offset + length);
			},
		};

		removeBinOnNextRenewMetaWrite = true;
		pauseNextRenewWrite = true;
		pauseNextPublishBinRename = true;

		const putA = storage.media.putReader(readerA, bytes.length, { mimeType: "image/png" });
		await renewWriteEntered.promise;

		// Joiner B enters putReader while A is in renew(), so B joins #publishing and both catch MissingRenewBlobError.
		const putB = storage.media.putReader(readerB, bytes.length, { mimeType: "image/png" });
		await readerBSniffed.promise;
		await Promise.resolve();
		const readsBBeforeRelease = readerBReads;
		renewWriteRelease.resolve(undefined);

		// Wait until the single coalesced republish reaches bin rename, and verify GC sees it as protected.
		await publishEntered.promise;
		const gcDuringRepublish = storage.media.gc({ olderThanMs: 0 });
		publishRelease.resolve(undefined);

		const [descA, descB] = await Promise.all([putA, putB]);
		expect(descA).toEqual(descB);
		expect(descA.createdAt).toBeGreaterThan(staleCreatedAt);
		// Only one republish occurred; joiner B never re-read its stream.
		expect(binRenamesAfterInitial).toBe(1);
		expect(readerAReads).toBeGreaterThan(2);
		expect(readerBReads).toBe(readsBBeforeRelease);
		// GC queued behind the publish lock runs strictly after publish; wait for it to finish cleanly.
		await gcDuringRepublish;
	});

	it("propagates orphan removal failures and flushes blobsDir under fsync when only orphan files are swept", async () => {
		const directory = await tempDirectory();
		const blobsDir = join(directory, "blobs");
		const flushDirs: string[] = [];
		let failOrphanRemove = false;

		class OrphanGcEnv extends NodeExecutionEnv {
			override async flushDir(path: string, callContext: Context): Promise<Result<void, FileError>> {
				flushDirs.push(path);
				return super.flushDir(path, callContext);
			}
			override async remove(
				path: string,
				options: { recursive?: boolean; force?: boolean } | undefined,
				callContext: Context,
			): Promise<Result<void, FileError>> {
				if (failOrphanRemove && path.endsWith(".bin")) {
					return err(new FileError("unknown", "injected orphan unlink failure", path));
				}
				return super.remove(path, options, callContext);
			}
		}

		const storage = await openStorage(directory, new OrphanGcEnv({ cwd: directory }), { fsync: true });
		// Ensure blobs/ exists by putting and claiming one real blob.
		const kept = await storage.media.put(makePngBytes(256, 131), { mimeType: "image/png" });
		await storage.media.claim([kept.ref], "owner:keep");

		const orphanHex = "a".repeat(64);
		const orphanBin = join(blobsDir, `${orphanHex}.bin`);
		const orphanSha = join(blobsDir, `${orphanHex}.sha256`);
		const past = new Date(Date.now() - 10_000);
		await writeFile(orphanBin, "orphan-bin");
		await writeFile(orphanSha, "orphan-sha");
		await utimes(orphanBin, past, past);
		await utimes(orphanSha, past, past);

		// Part A: Under fsync: true, sweeping only orphan files must flush blobsDir while returning descriptor count 0.
		flushDirs.length = 0;
		expect(await storage.media.gc({ olderThanMs: 0 })).toBe(0);
		expect(await fileExists(orphanBin)).toBe(false);
		expect(await fileExists(orphanSha)).toBe(false);
		expect(flushDirs).toContain(blobsDir);

		// Part B: Failing orphan removal must throw instead of silently swallowing the FileError.
		await writeFile(orphanBin, "orphan-bin-2");
		await utimes(orphanBin, past, past);
		failOrphanRemove = true;
		await expect(storage.media.gc({ olderThanMs: 0 })).rejects.toThrow("injected orphan unlink failure");
		failOrphanRemove = false;
	});
});
