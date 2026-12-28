import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { BinaryReader, FileError, FileInfo, FileSystem } from "../../env/index.ts";
import {
	DEFAULT_MEDIA_GC_GRACE_MS,
	type MediaBlobDescriptor,
	type MediaBlobInfo,
	type MediaBlobRef,
	type MediaBlobState,
	type MediaByteReader,
	type MediaRange,
	readMediaRange,
} from "../../media/contract.ts";
import { mediaHash } from "../../media/sha256.ts";
import { ChunkedMediaStore, CorruptMediaError } from "../../media/store.ts";
import type { Seq, StorageWrite } from "../../types.ts";
import { assertValidRefs, CLAIMS_FILE, type ConfirmedMediaClaimOp, JsonlClaimsLog, sha256FromRef } from "./claims.ts";

export type { ConfirmedMediaClaimOp, JsonlMediaClaimWrite } from "./claims.ts";

export const JSONL_MEDIA_CHUNK_BYTES = 256 * 1024;

const BLOB_BIN_PATTERN = /^([0-9a-f]{64})\.bin$/;
const BLOB_META_PATTERN = /^([0-9a-f]{64})\.json$/;
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export type JsonlMediaStoreOptions = {
	readonly fs: FileSystem;
	readonly directory: string;
	readonly blobsDir: string;
	readonly claimsPath: string;
	readonly formatVersion: number;
	readonly fsync: boolean;
	readonly readOnly: boolean;
	readonly assertUsable: () => void;
	readonly waitWriting: () => Promise<void>;
	readonly flushMain: (context: Context) => Promise<void>;
	readonly createReadOnlyError: () => Error;
	readonly createCorruptionError: (message: string, cause?: Error) => Error;
};

type ActiveBlobHandle =
	| { readonly kind: "reader"; readonly reader: BinaryReader; readonly size: number }
	| { readonly kind: "bytes"; readonly bytes: Uint8Array; readonly size: number }
	| { readonly kind: "missing" };

type ActiveBlobScope = {
	count: number;
	descriptorSize: number | undefined;
	opening: Promise<ActiveBlobHandle> | undefined;
	handle: ActiveBlobHandle | undefined;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const errorFromFile = (action: string, error: FileError): Error =>
	new Error(`JSONL media ${action} failed: ${error.message}`, { cause: error });

export class MissingClaimBlobError extends Error {
	constructor(ref: MediaBlobRef) {
		super(`Cannot claim missing media blob ${ref}`);
		this.name = "MissingClaimBlobError";
	}
}

class MissingRenewBlobError extends CorruptMediaError {
	readonly descriptor: MediaBlobDescriptor;

	constructor(descriptor: MediaBlobDescriptor) {
		super(descriptor.ref);
		this.descriptor = descriptor;
	}
}

const serializeDescriptor = (descriptor: MediaBlobDescriptor): string =>
	JSON.stringify({
		sha256: descriptor.sha256,
		size: descriptor.size,
		mimeType: descriptor.mimeType,
		...(descriptor.filename === undefined ? {} : { filename: descriptor.filename }),
		createdAt: descriptor.createdAt,
	});

const parseDescriptorFields = (
	parsed: Record<string, unknown>,
	ref: MediaBlobRef,
): { readonly size: number; readonly mimeType: string; readonly createdAt: number; readonly filename?: string } => {
	const { size, mimeType, createdAt, filename } = parsed;
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
		throw new CorruptMediaError(ref);
	}
	if (typeof mimeType !== "string" || mimeType.length === 0) {
		throw new CorruptMediaError(ref);
	}
	if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) {
		throw new CorruptMediaError(ref);
	}
	if (filename !== undefined && typeof filename !== "string") {
		throw new CorruptMediaError(ref);
	}
	return { size, mimeType, createdAt, ...(filename === undefined ? {} : { filename }) };
};

const parseDescriptorJson = (raw: Uint8Array, ref: MediaBlobRef, sha256: string): MediaBlobDescriptor => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(textDecoder.decode(raw)) as unknown;
	} catch {
		throw new CorruptMediaError(ref);
	}
	if (!isObject(parsed) || parsed.sha256 !== sha256 || (parsed.ref !== undefined && parsed.ref !== ref)) {
		throw new CorruptMediaError(ref);
	}
	const fields = parseDescriptorFields(parsed, ref);
	return { ref, sha256, ...fields };
};

const collectBlobFiles = (
	entries: readonly FileInfo[],
): { readonly metaFiles: Map<string, FileInfo>; readonly binFiles: Map<string, FileInfo> } => {
	const metaFiles = new Map<string, FileInfo>();
	const binFiles = new Map<string, FileInfo>();
	for (const entry of entries) {
		if (entry.kind !== "file") {
			continue;
		}
		const metaMatch = BLOB_META_PATTERN.exec(entry.name);
		if (metaMatch?.[1] !== undefined) {
			metaFiles.set(metaMatch[1], entry);
			continue;
		}
		const binMatch = BLOB_BIN_PATTERN.exec(entry.name);
		if (binMatch?.[1] !== undefined) {
			binFiles.set(binMatch[1], entry);
		}
	}
	return { metaFiles, binFiles };
};

/** Sidecar media blob and claims store for `JsonlStorage`. */
export class JsonlMediaBlobStore extends ChunkedMediaStore {
	protected readonly chunkSize = JSONL_MEDIA_CHUNK_BYTES;

	private readonly fs: FileSystem;
	private readonly directory: string;
	private readonly blobsDir: string;
	private readonly fsync: boolean;
	private readonly readOnly: boolean;
	private readonly assertUsable: () => void;
	private readonly waitWriting: () => Promise<void>;
	private readonly flushMain: (context: Context) => Promise<void>;
	private readonly createReadOnlyError: () => Error;
	private readonly claims: JsonlClaimsLog;

	private blobsDirReady = false;
	private readonly activePublishes = new Set<string>();
	private readonly openScopes = new Map<MediaBlobRef, ActiveBlobScope>();

	constructor(options: JsonlMediaStoreOptions) {
		super();
		this.fs = options.fs;
		this.directory = options.directory;
		this.blobsDir = options.blobsDir;
		this.fsync = options.fsync;
		this.readOnly = options.readOnly;
		this.assertUsable = options.assertUsable;
		this.waitWriting = options.waitWriting;
		this.flushMain = options.flushMain;
		this.createReadOnlyError = options.createReadOnlyError;
		this.claims = new JsonlClaimsLog({
			fs: options.fs,
			blobsDir: options.blobsDir,
			claimsPath: options.claimsPath,
			formatVersion: options.formatVersion,
			fsync: options.fsync,
			readOnly: options.readOnly,
			ensureBlobsDir: (context) => this.ensureBlobsDir(context),
			joinBlobs: (name, context) => this.joinBlobs(name, context),
			flushMain: options.flushMain,
			createCorruptionError: options.createCorruptionError,
		});
	}

	override async putReader(reader: MediaByteReader, size: number, info: MediaBlobInfo): Promise<MediaBlobDescriptor> {
		this.assertUsable();
		if (this.readOnly) {
			throw this.createReadOnlyError();
		}
		try {
			return await super.putReader(reader, size, info);
		} catch (error) {
			if (error instanceof MissingRenewBlobError) {
				await this.republishVerified(reader, size, error.descriptor);
				return error.descriptor;
			}
			throw error;
		}
	}

	private async republishVerified(
		reader: MediaByteReader,
		size: number,
		descriptor: MediaBlobDescriptor,
	): Promise<void> {
		if (size !== descriptor.size || reader.size !== descriptor.size) {
			throw new Error("Media changed while reading");
		}
		await this.publish(descriptor, this.hashVerifiedChunks(reader, descriptor));
	}

	private async *hashVerifiedChunks(
		reader: MediaByteReader,
		descriptor: MediaBlobDescriptor,
	): AsyncIterable<Uint8Array> {
		const hash = mediaHash();
		for (let offset = 0; offset < descriptor.size; offset += this.chunkSize) {
			const bytes = await readMediaRange(reader, offset, this.chunkSize);
			hash.update(bytes);
			yield bytes;
		}
		if (hash.digest() !== descriptor.sha256) {
			throw new Error("Media changed while reading");
		}
	}

	protected override async publish(descriptor: MediaBlobDescriptor, chunks: AsyncIterable<Uint8Array>): Promise<void> {
		this.assertUsable();
		if (this.readOnly) {
			throw this.createReadOnlyError();
		}
		const context = BACKGROUND_CONTEXT;
		await this.ensureBlobsDir(context);
		const token = crypto.randomUUID();
		const tempBinPath = await this.joinBlobs(`.tmp-${token}.bin`, context);
		const finalBinPath = await this.joinBlobs(`${descriptor.sha256}.bin`, context);
		const tempMetaPath = await this.joinBlobs(`.tmp-${token}.json`, context);
		const finalMetaPath = await this.joinBlobs(`${descriptor.sha256}.json`, context);

		const staged = { bin: false, meta: false };
		this.activePublishes.add(descriptor.sha256);
		try {
			await this.writeStagedBlob(tempBinPath, descriptor.ref, chunks, staged, context);
			await this.writeStagedMeta(tempMetaPath, descriptor, staged, context);

			// Serialize the final .bin -> .json rename publication with GC so GC can never delete an in-flight blob.
			await this.claims.withLock(async () => {
				this.openScopes.delete(descriptor.ref);

				const renamed = await this.fs.renameFile(tempBinPath, finalBinPath, context);
				if (!renamed.ok) {
					throw errorFromFile(`rename of blob ${descriptor.ref}`, renamed.error);
				}
				staged.bin = false;

				const flushedDirAfterBin = await this.fs.flushDir(this.blobsDir, context);
				if (!flushedDirAfterBin.ok) {
					throw errorFromFile("flush of blobs directory", flushedDirAfterBin.error);
				}

				const renamedMeta = await this.fs.renameFile(tempMetaPath, finalMetaPath, context);
				if (!renamedMeta.ok) {
					throw errorFromFile(`rename of descriptor ${descriptor.ref}`, renamedMeta.error);
				}
				staged.meta = false;

				const flushedDirAfterMeta = await this.fs.flushDir(this.blobsDir, context);
				if (!flushedDirAfterMeta.ok) {
					throw errorFromFile("flush of blobs directory", flushedDirAfterMeta.error);
				}
			});
		} catch (error) {
			if (staged.bin) {
				await this.fs.remove(tempBinPath, { force: true }, context).catch(() => undefined);
			}
			if (staged.meta) {
				await this.fs.remove(tempMetaPath, { force: true }, context).catch(() => undefined);
			}
			throw error;
		} finally {
			this.activePublishes.delete(descriptor.sha256);
		}
	}

	protected override async renew(descriptor: MediaBlobDescriptor): Promise<void> {
		this.assertUsable();
		if (this.readOnly) {
			throw this.createReadOnlyError();
		}
		const context = BACKGROUND_CONTEXT;
		await this.ensureBlobsDir(context);
		const tempMetaPath = await this.joinBlobs(`.tmp-${crypto.randomUUID()}.json`, context);
		const finalBinPath = await this.joinBlobs(`${descriptor.sha256}.bin`, context);
		const finalMetaPath = await this.joinBlobs(`${descriptor.sha256}.json`, context);
		const staged = { meta: false };
		this.activePublishes.add(descriptor.sha256);
		try {
			await this.writeStagedMeta(tempMetaPath, descriptor, staged, context);
			await this.claims.withLock(async () => {
				const binInfo = await this.fs.fileInfo(finalBinPath, context);
				if (!binInfo.ok) {
					if (binInfo.error.code === "not_found") {
						throw new MissingRenewBlobError(descriptor);
					}
					throw errorFromFile(`stat of blob ${descriptor.ref}`, binInfo.error);
				}
				if (binInfo.value.kind !== "file" || binInfo.value.size !== descriptor.size) {
					throw new MissingRenewBlobError(descriptor);
				}

				const renamedMeta = await this.fs.renameFile(tempMetaPath, finalMetaPath, context);
				if (!renamedMeta.ok) {
					throw errorFromFile(`rename of descriptor ${descriptor.ref}`, renamedMeta.error);
				}
				staged.meta = false;

				const flushedDir = await this.fs.flushDir(this.blobsDir, context);
				if (!flushedDir.ok) {
					throw errorFromFile("flush of blobs directory", flushedDir.error);
				}
			});
		} catch (error) {
			if (staged.meta) {
				await this.fs.remove(tempMetaPath, { force: true }, context).catch(() => undefined);
			}
			throw error;
		} finally {
			this.activePublishes.delete(descriptor.sha256);
		}
	}

	override async stat(ref: MediaBlobRef): Promise<MediaBlobDescriptor | undefined> {
		this.assertUsable();
		const sha256 = sha256FromRef(ref);
		if (sha256 === undefined) {
			return undefined;
		}
		const context = BACKGROUND_CONTEXT;
		const metaPath = await this.joinBlobs(`${sha256}.json`, context);
		const read = await this.fs.readBinaryFile(metaPath, context);
		if (!read.ok) {
			if (read.error.code === "not_found") {
				return undefined;
			}
			throw errorFromFile(`read of descriptor ${ref}`, read.error);
		}
		const descriptor = parseDescriptorJson(read.value, ref, sha256);
		const scope = this.openScopes.get(ref);
		if (scope !== undefined) {
			scope.descriptorSize = descriptor.size;
		}
		return descriptor;
	}

	protected override async chunkCount(ref: MediaBlobRef): Promise<number> {
		this.assertUsable();
		const sha256 = sha256FromRef(ref);
		if (sha256 === undefined) {
			return -1;
		}
		const context = BACKGROUND_CONTEXT;
		const binPath = await this.joinBlobs(`${sha256}.bin`, context);
		const info = await this.fs.fileInfo(binPath, context);
		if (!info.ok) {
			if (info.error.code === "not_found") {
				return -1;
			}
			throw errorFromFile(`stat of blob ${ref}`, info.error);
		}
		if (info.value.kind !== "file") {
			return -1;
		}
		return Math.ceil(info.value.size / this.chunkSize);
	}

	override async read(ref: MediaBlobRef, range?: MediaRange): Promise<Uint8Array | undefined> {
		this.assertUsable();
		const scope = this.acquireScope(ref);
		try {
			return await super.read(ref, range);
		} finally {
			await this.releaseScope(ref, scope);
		}
	}

	override async *readStream(ref: MediaBlobRef, range?: MediaRange): AsyncIterable<Uint8Array> {
		this.assertUsable();
		const scope = this.acquireScope(ref);
		try {
			yield* super.readStream(ref, range);
		} finally {
			await this.releaseScope(ref, scope);
		}
	}

	override async verify(ref: MediaBlobRef): Promise<MediaBlobState> {
		this.assertUsable();
		const scope = this.acquireScope(ref);
		try {
			const state = await super.verify(ref);
			if (state.kind !== "present") {
				return state;
			}
			const sha256 = sha256FromRef(ref);
			if (sha256 === undefined) {
				return { kind: "missing" };
			}
			const exact = await this.hasExactBlobSize(ref, sha256, state.descriptor.size, scope);
			return exact ? state : { kind: "corrupt" };
		} finally {
			await this.releaseScope(ref, scope);
		}
	}

	protected override async chunk(ref: MediaBlobRef, index: number): Promise<Uint8Array | undefined> {
		this.assertUsable();
		const sha256 = sha256FromRef(ref);
		if (sha256 === undefined || !Number.isSafeInteger(index) || index < 0) {
			return undefined;
		}
		const context = BACKGROUND_CONTEXT;
		const offset = index * this.chunkSize;
		const scope = this.openScopes.get(ref);
		if (scope !== undefined) {
			const handle = await this.resolveScopeHandle(scope, ref, sha256, context);
			if (handle.kind !== "missing" && scope.descriptorSize !== undefined && handle.size !== scope.descriptorSize) {
				throw new CorruptMediaError(ref);
			}
			return this.readChunkFromHandle(handle, ref, offset, context);
		}
		const handle = await this.openBlobHandle(ref, sha256, context);
		try {
			return await this.readChunkFromHandle(handle, ref, offset, context);
		} finally {
			if (handle.kind === "reader") {
				await handle.reader.close(context);
			}
		}
	}

	override async claim(refs: readonly MediaBlobRef[], owner: string): Promise<void> {
		this.assertUsable();
		if (this.readOnly) {
			throw this.createReadOnlyError();
		}
		assertValidRefs(refs);
		if (refs.length === 0) {
			return;
		}
		await this.waitWriting();
		await this.claims.withLock(async () => {
			this.assertUsable();
			await this.assertBlobsExistLocked(refs, BACKGROUND_CONTEXT);
			await this.claims.claimDirect(refs, owner, BACKGROUND_CONTEXT);
		});
	}

	override async release(owner: string): Promise<void> {
		this.assertUsable();
		if (this.readOnly) {
			throw this.createReadOnlyError();
		}
		await this.waitWriting();
		await this.claims.withLock(async () => {
			this.assertUsable();
			await this.claims.releaseDirect(owner, BACKGROUND_CONTEXT);
		});
	}

	override async refCount(ref: MediaBlobRef): Promise<number> {
		this.assertUsable();
		await this.waitWriting();
		await this.claims.drain();
		this.assertUsable();
		return this.claims.count(ref);
	}

	override async gc(options?: { olderThanMs?: number }): Promise<number> {
		this.assertUsable();
		if (this.readOnly) {
			return 0;
		}
		const olderThanMs = options?.olderThanMs ?? DEFAULT_MEDIA_GC_GRACE_MS;
		if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
			throw new RangeError("Invalid olderThanMs");
		}
		return this.claims.withLock(() => this.gcLocked(olderThanMs));
	}

	encodeCommittedClaims(
		seq: Seq,
		writes: readonly StorageWrite[],
	): { readonly lines: string; readonly ops: readonly ConfirmedMediaClaimOp[]; readonly lineCount: number } {
		return this.claims.encodeCommitted(seq, writes);
	}

	async stagePendingCommittedClaims(ops: readonly ConfirmedMediaClaimOp[], context: Context): Promise<void> {
		const refs = new Set<MediaBlobRef>();
		for (const entry of ops) {
			if (entry.write.type === "media.claim") {
				for (const ref of entry.write.refs) {
					refs.add(ref);
				}
			}
		}
		if (refs.size === 0) {
			return;
		}
		await this.claims.withLock(async () => {
			await this.assertBlobsExistLocked(refs, context);
			this.claims.stagePendingRefs(ops);
		});
	}

	private async assertBlobsExistLocked(refs: Iterable<MediaBlobRef>, context: Context): Promise<void> {
		const seen = new Set<MediaBlobRef>();
		for (const ref of refs) {
			if (seen.has(ref)) {
				continue;
			}
			seen.add(ref);
			const sha256 = sha256FromRef(ref);
			if (sha256 === undefined) {
				throw new MissingClaimBlobError(ref);
			}
			const metaExists = await this.fs.exists(await this.joinBlobs(`${sha256}.json`, context), context);
			if (!metaExists.ok) {
				throw errorFromFile(`existence check of descriptor ${ref}`, metaExists.error);
			}
			const binExists = await this.fs.exists(await this.joinBlobs(`${sha256}.bin`, context), context);
			if (!binExists.ok) {
				throw errorFromFile(`existence check of blob ${ref}`, binExists.error);
			}
			if (!metaExists.value || !binExists.value) {
				throw new MissingClaimBlobError(ref);
			}
		}
	}

	appendCommittedClaims(lines: string, context: Context): Promise<void> {
		return this.claims.appendCommitted(lines, context);
	}

	applyCommittedClaims(ops: readonly ConfirmedMediaClaimOp[], lineCount: number): Promise<void> {
		return this.claims.applyCommitted(ops, lineCount);
	}

	discardPendingCommittedClaims(): void {
		this.claims.discardPendingCommitted();
	}

	shouldCompactClaims(): boolean {
		return this.claims.shouldCompact();
	}

	compactClaims(context: Context): Promise<void> {
		return this.claims.compact(context);
	}

	async recover(
		confirmedSeqs: ReadonlySet<Seq>,
		confirmedOps: readonly ConfirmedMediaClaimOp[],
		context: Context,
	): Promise<void> {
		const listed = await this.fs.listDir(this.blobsDir, context);
		if (!listed.ok) {
			if (listed.error.code === "not_found") {
				this.claims.applyConfirmedOps(confirmedOps);
				if (!this.readOnly && confirmedOps.length > 0) {
					await this.claims.seedRecovered(context);
				}
				return;
			}
			throw errorFromFile("listing blobs directory", listed.error);
		}

		this.blobsDirReady = true;
		const hasClaimsFile = await this.cleanBlobsDir(listed.value, context);
		if (!hasClaimsFile) {
			this.claims.applyConfirmedOps(confirmedOps);
			if (!this.readOnly && confirmedOps.length > 0) {
				await this.claims.seedRecovered(context);
			}
			return;
		}
		await this.claims.replayAndReconcile(confirmedSeqs, confirmedOps, context);
	}

	private async writeStagedBlob(
		tempBinPath: string,
		ref: MediaBlobRef,
		chunks: AsyncIterable<Uint8Array>,
		staged: { bin: boolean },
		context: Context,
	): Promise<void> {
		for await (const chunk of chunks) {
			const written = staged.bin
				? await this.fs.appendFile(tempBinPath, chunk, context)
				: await this.fs.writeFile(tempBinPath, chunk, context);
			if (!written.ok) {
				throw errorFromFile(`write of temporary blob ${ref}`, written.error);
			}
			staged.bin = true;
		}
		if (!staged.bin) {
			const written = await this.fs.writeFile(tempBinPath, new Uint8Array(), context);
			if (!written.ok) {
				throw errorFromFile(`write of empty temporary blob ${ref}`, written.error);
			}
			staged.bin = true;
		}
		const flushedBin = await this.fs.flushFile(tempBinPath, context);
		if (!flushedBin.ok) {
			throw errorFromFile(`flush of temporary blob ${ref}`, flushedBin.error);
		}
	}

	private async writeStagedMeta(
		tempMetaPath: string,
		descriptor: MediaBlobDescriptor,
		staged: { meta: boolean },
		context: Context,
	): Promise<void> {
		const writtenMeta = await this.fs.writeFile(tempMetaPath, serializeDescriptor(descriptor), context);
		if (!writtenMeta.ok) {
			throw errorFromFile(`write of temporary descriptor ${descriptor.ref}`, writtenMeta.error);
		}
		staged.meta = true;
		const flushedMeta = await this.fs.flushFile(tempMetaPath, context);
		if (!flushedMeta.ok) {
			throw errorFromFile(`flush of temporary descriptor ${descriptor.ref}`, flushedMeta.error);
		}
	}

	private async hasExactBlobSize(
		ref: MediaBlobRef,
		sha256: string,
		expectedSize: number,
		scope: ActiveBlobScope | undefined,
	): Promise<boolean> {
		const handle = scope?.handle;
		if (handle !== undefined) {
			return handle.kind !== "missing" && handle.size === expectedSize;
		}
		const binPath = await this.joinBlobs(`${sha256}.bin`, BACKGROUND_CONTEXT);
		const info = await this.fs.fileInfo(binPath, BACKGROUND_CONTEXT);
		if (!info.ok) {
			if (info.error.code === "not_found") {
				return false;
			}
			throw errorFromFile(`stat of blob ${ref}`, info.error);
		}
		return info.value.kind === "file" && info.value.size === expectedSize;
	}

	private acquireScope(ref: MediaBlobRef): ActiveBlobScope | undefined {
		if (sha256FromRef(ref) === undefined) {
			return undefined;
		}
		let scope = this.openScopes.get(ref);
		if (scope === undefined) {
			scope = { count: 0, descriptorSize: undefined, opening: undefined, handle: undefined };
			this.openScopes.set(ref, scope);
		}
		scope.count += 1;
		return scope;
	}

	private async releaseScope(ref: MediaBlobRef, scope: ActiveBlobScope | undefined): Promise<void> {
		if (scope === undefined) {
			return;
		}
		scope.count -= 1;
		if (scope.count > 0) {
			return;
		}
		if (this.openScopes.get(ref) === scope) {
			this.openScopes.delete(ref);
		}
		let handle = scope.handle;
		if (handle === undefined && scope.opening !== undefined) {
			handle = await scope.opening.catch(() => undefined);
		}
		scope.handle = undefined;
		scope.opening = undefined;
		if (handle?.kind === "reader") {
			await handle.reader.close(BACKGROUND_CONTEXT).catch(() => undefined);
		}
	}

	private async resolveScopeHandle(
		scope: ActiveBlobScope,
		ref: MediaBlobRef,
		sha256: string,
		context: Context,
	): Promise<ActiveBlobHandle> {
		if (scope.handle !== undefined) {
			return scope.handle;
		}
		if (scope.opening === undefined) {
			const opening = this.openBlobHandle(ref, sha256, context).then(
				(handle) => {
					scope.handle = handle;
					return handle;
				},
				(error: unknown) => {
					if (scope.opening === opening) {
						scope.opening = undefined;
					}
					throw error;
				},
			);
			scope.opening = opening;
		}
		return scope.opening;
	}

	private async openBlobHandle(ref: MediaBlobRef, sha256: string, context: Context): Promise<ActiveBlobHandle> {
		const binPath = await this.joinBlobs(`${sha256}.bin`, context);
		if (typeof this.fs.openBinaryReader === "function") {
			const opened = await this.fs.openBinaryReader(binPath, undefined, context);
			if (opened.ok) {
				const reader = opened.value;
				const info = await reader.info(context);
				if (!info.ok) {
					await reader.close(context).catch(() => undefined);
					if (info.error.code === "not_found") {
						return { kind: "missing" };
					}
					throw errorFromFile(`stat of blob ${ref}`, info.error);
				}
				return { kind: "reader", reader, size: info.value.size };
			}
			if (opened.error.code === "not_found") {
				return { kind: "missing" };
			}
			if (opened.error.code !== "not_supported") {
				throw errorFromFile(`open of blob ${ref}`, opened.error);
			}
		}
		const read = await this.fs.readBinaryFile(binPath, context);
		if (!read.ok) {
			if (read.error.code === "not_found") {
				return { kind: "missing" };
			}
			throw errorFromFile(`read of blob ${ref}`, read.error);
		}
		return { kind: "bytes", bytes: read.value, size: read.value.length };
	}

	private async readChunkFromHandle(
		handle: ActiveBlobHandle,
		ref: MediaBlobRef,
		offset: number,
		context: Context,
	): Promise<Uint8Array | undefined> {
		switch (handle.kind) {
			case "missing":
				return undefined;
			case "bytes":
				if (offset >= handle.bytes.length) {
					return undefined;
				}
				return handle.bytes.subarray(offset, Math.min(handle.bytes.length, offset + this.chunkSize));
			case "reader":
				return this.readChunkFromReader(handle.reader, ref, offset, context);
		}
	}

	private async readChunkFromReader(
		reader: BinaryReader,
		ref: MediaBlobRef,
		offset: number,
		context: Context,
	): Promise<Uint8Array | undefined> {
		const first = await reader.read(offset, this.chunkSize, context);
		if (!first.ok) {
			if (first.error.code === "not_found") {
				return undefined;
			}
			throw errorFromFile(`read of blob ${ref}`, first.error);
		}
		if (first.value.length === this.chunkSize) {
			return first.value;
		}
		const parts: Uint8Array[] = first.value.length > 0 ? [first.value] : [];
		let total = first.value.length;
		while (total < this.chunkSize) {
			const next = await reader.read(offset + total, this.chunkSize - total, context);
			if (!next.ok) {
				throw errorFromFile(`read of blob ${ref}`, next.error);
			}
			if (next.value.length === 0) {
				break;
			}
			parts.push(next.value);
			total += next.value.length;
		}
		if (total === 0) {
			return undefined;
		}
		if (parts.length === 1) {
			return parts[0];
		}
		const combined = new Uint8Array(total);
		let at = 0;
		for (const part of parts) {
			combined.set(part, at);
			at += part.length;
		}
		return combined;
	}

	private async gcLocked(olderThanMs: number): Promise<number> {
		this.assertUsable();
		const context = BACKGROUND_CONTEXT;
		const listed = await this.fs.listDir(this.blobsDir, context);
		if (!listed.ok) {
			if (listed.error.code === "not_found") {
				return 0;
			}
			throw errorFromFile("listing blobs directory", listed.error);
		}
		const cutoff = Date.now() - olderThanMs;
		const { metaFiles, binFiles } = collectBlobFiles(listed.value);
		const deleted = await this.sweepPublishedBlobs(metaFiles, binFiles, cutoff, context);
		await this.sweepOrphanBins(metaFiles, binFiles, cutoff, context);
		if (deleted > 0 && this.fsync) {
			const flushed = await this.fs.flushDir(this.blobsDir, context);
			if (!flushed.ok) {
				throw errorFromFile("flush of blobs directory", flushed.error);
			}
		}
		return deleted;
	}

	private async sweepPublishedBlobs(
		metaFiles: ReadonlyMap<string, FileInfo>,
		binFiles: ReadonlyMap<string, FileInfo>,
		cutoff: number,
		context: Context,
	): Promise<number> {
		let deleted = 0;
		let flushedBeforeDelete = false;
		for (const [sha256, metaInfo] of metaFiles) {
			const ref: MediaBlobRef = `sha256-${sha256}`;
			if (this.isBlobProtected(sha256, ref)) {
				continue;
			}
			const createdAt = await this.blobCreatedAt(ref, metaInfo.mtimeMs);
			if (createdAt === undefined || createdAt > cutoff || this.isBlobProtected(sha256, ref)) {
				continue;
			}
			if (!flushedBeforeDelete) {
				// Ensure committed releases in main.jsonl and direct releases in claims.jsonl are durable before unlinking a blob.
				await this.flushMain(context);
				await this.claims.flushLocked(context, "gc");
				flushedBeforeDelete = true;
			}
			const removedMeta = await this.fs.remove(metaInfo.path, { force: true }, context);
			if (!removedMeta.ok) {
				throw errorFromFile(`removal of descriptor ${ref}`, removedMeta.error);
			}
			const binInfo = binFiles.get(sha256);
			if (binInfo !== undefined) {
				const removedBin = await this.fs.remove(binInfo.path, { force: true }, context);
				if (!removedBin.ok) {
					throw errorFromFile(`removal of blob ${ref}`, removedBin.error);
				}
			}
			deleted += 1;
		}
		return deleted;
	}

	private async sweepOrphanBins(
		metaFiles: ReadonlyMap<string, FileInfo>,
		binFiles: ReadonlyMap<string, FileInfo>,
		cutoff: number,
		context: Context,
	): Promise<void> {
		for (const [sha256, binInfo] of binFiles) {
			const ref: MediaBlobRef = `sha256-${sha256}`;
			if (metaFiles.has(sha256) || this.isBlobProtected(sha256, ref)) {
				continue;
			}
			if (binInfo.mtimeMs > cutoff) {
				continue;
			}
			await this.fs.remove(binInfo.path, { force: true }, context);
		}
	}

	private isBlobProtected(sha256: string, ref: MediaBlobRef): boolean {
		return (
			this.activePublishes.has(sha256) ||
			this.isPublishing(ref) ||
			this.claims.count(ref) > 0 ||
			this.claims.hasPendingClaim(ref)
		);
	}

	private async blobCreatedAt(ref: MediaBlobRef, fallbackMtimeMs: number): Promise<number | undefined> {
		try {
			const descriptor = await this.stat(ref);
			return descriptor?.createdAt;
		} catch (error) {
			if (error instanceof CorruptMediaError) {
				return fallbackMtimeMs;
			}
			throw error;
		}
	}

	private async cleanBlobsDir(entries: readonly FileInfo[], context: Context): Promise<boolean> {
		let hasClaimsFile = false;
		for (const info of entries) {
			if (info.kind !== "file") {
				continue;
			}
			if (info.name === CLAIMS_FILE) {
				hasClaimsFile = true;
				continue;
			}
			if (!this.readOnly && info.name.startsWith(".tmp-")) {
				await this.fs.remove(info.path, { force: true }, context);
			}
		}
		if (this.fsync && !this.readOnly) {
			const flushed = await this.fs.flushDir(this.blobsDir, context);
			if (!flushed.ok) {
				throw errorFromFile("flush of blobs directory", flushed.error);
			}
			if (hasClaimsFile) {
				this.claims.markClaimsFileDurable();
			}
		}
		return hasClaimsFile;
	}

	private async ensureBlobsDir(context: Context): Promise<void> {
		if (this.readOnly) {
			throw this.createReadOnlyError();
		}
		if (this.blobsDirReady) {
			return;
		}
		const created = await this.fs.createDir(this.blobsDir, { recursive: true }, context);
		if (!created.ok) {
			throw errorFromFile("creation of blobs directory", created.error);
		}
		const flushedParent = await this.fs.flushDir(this.directory, context);
		if (!flushedParent.ok) {
			throw errorFromFile("flush of storage directory", flushedParent.error);
		}
		this.blobsDirReady = true;
	}

	private async joinBlobs(name: string, context: Context): Promise<string> {
		const joined = await this.fs.joinPath([this.blobsDir, name], context);
		if (!joined.ok) {
			throw errorFromFile("blobs path join", joined.error);
		}
		return joined.value;
	}
}
