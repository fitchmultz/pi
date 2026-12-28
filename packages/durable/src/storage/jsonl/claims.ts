import type { Context } from "@earendil-works/chord/context";
import type { FileError, FileSystem } from "../../env/index.ts";
import { seqFromNumber } from "../../ids.ts";
import { isMediaBlobRef, type MediaBlobRef } from "../../media/contract.ts";
import type { Seq, StorageWrite } from "../../types.ts";

export const CLAIMS_FILE = "claims.jsonl";
// Amortize rewriting small logs. Larger logs compact only when there are at least two lines per live owner.
const CLAIMS_COMPACT_MIN_LINES = 64;
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export type JsonlMediaClaimWrite = Extract<StorageWrite, { readonly type: "media.claim" | "media.release" }>;

export type ConfirmedMediaClaimOp = {
	readonly seq: Seq;
	readonly write: JsonlMediaClaimWrite;
};

type ClaimLogRecord =
	| {
			readonly format: number;
			readonly type: "watermark";
			readonly seq: Seq;
	  }
	| {
			readonly format: number;
			readonly type: "claim";
			readonly seq?: Seq;
			readonly owner: string;
			readonly refs: readonly MediaBlobRef[];
	  }
	| {
			readonly format: number;
			readonly type: "release";
			readonly seq?: Seq;
			readonly owner: string;
	  };

export type JsonlClaimsLogOptions = {
	readonly fs: FileSystem;
	readonly blobsDir: string;
	readonly claimsPath: string;
	readonly formatVersion: number;
	readonly fsync: boolean;
	readonly readOnly: boolean;
	readonly ensureBlobsDir: (context: Context) => Promise<void>;
	readonly joinBlobs: (name: string, context: Context) => Promise<string>;
	readonly flushMain: (context: Context) => Promise<void>;
	readonly createCorruptionError: (message: string, cause?: Error) => Error;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const errorFromFile = (action: string, error: FileError): Error =>
	new Error(`JSONL media ${action} failed: ${error.message}`, { cause: error });

const jsonClaimLine = (record: ClaimLogRecord): string => `${JSON.stringify(record)}\n`;

export const sha256FromRef = (ref: string): string | undefined =>
	isMediaBlobRef(ref) ? ref.slice("sha256-".length) : undefined;

export const assertValidRefs = (refs: readonly string[]): void => {
	for (const ref of refs) {
		if (sha256FromRef(ref) === undefined) {
			throw new RangeError(`Invalid media blob ref: ${ref}`);
		}
	}
};

/** Serialized claims log (`blobs/claims.jsonl`) with torn-tail repair, commit staging, and compaction. */
export class JsonlClaimsLog {
	private readonly fs: FileSystem;
	private readonly blobsDir: string;
	private readonly claimsPath: string;
	private readonly formatVersion: number;
	private readonly fsync: boolean;
	private readonly readOnly: boolean;
	private readonly ensureBlobsDir: (context: Context) => Promise<void>;
	private readonly joinBlobs: (name: string, context: Context) => Promise<string>;
	private readonly flushMain: (context: Context) => Promise<void>;
	private readonly createCorruptionError: (message: string, cause?: Error) => Error;

	private durableClaimsFile = false;
	private claimsNeedsRepair = false;
	private lastConfirmedSeq = 0;
	private readonly pendingCommitLines: string[] = [];
	private readonly pendingCommitRefs = new Map<MediaBlobRef, number>();
	private readonly owners = new Map<string, Set<MediaBlobRef>>();
	private readonly refCounts = new Map<MediaBlobRef, number>();
	private claimsLogLines = 0;
	private queue: Promise<void> = Promise.resolve();

	constructor(options: JsonlClaimsLogOptions) {
		this.fs = options.fs;
		this.blobsDir = options.blobsDir;
		this.claimsPath = options.claimsPath;
		this.formatVersion = options.formatVersion;
		this.fsync = options.fsync;
		this.readOnly = options.readOnly;
		this.ensureBlobsDir = options.ensureBlobsDir;
		this.joinBlobs = options.joinBlobs;
		this.flushMain = options.flushMain;
		this.createCorruptionError = options.createCorruptionError;
	}

	markClaimsFileDurable(): void {
		this.durableClaimsFile = true;
	}

	async flushLocked(context: Context, operation: "append" | "gc"): Promise<void> {
		const flushed = await this.fs.flushFile(this.claimsPath, context);
		if (!flushed.ok) {
			// An unclaimed upload can expire before the first claim creates this log.
			if (operation === "gc" && flushed.error.code === "not_found") {
				return;
			}
			throw errorFromFile(`flush of ${CLAIMS_FILE}`, flushed.error);
		}
		if (!this.durableClaimsFile) {
			const flushedDir = await this.fs.flushDir(this.blobsDir, context);
			if (!flushedDir.ok) {
				throw errorFromFile("flush of blobs directory", flushedDir.error);
			}
			this.durableClaimsFile = true;
		}
	}

	withLock<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.queue.then(operation, operation);
		this.queue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	drain(): Promise<void> {
		return this.queue;
	}

	count(ref: MediaBlobRef): number {
		if (sha256FromRef(ref) === undefined) {
			return 0;
		}
		return this.refCounts.get(ref) ?? 0;
	}

	hasPendingClaim(ref: MediaBlobRef): boolean {
		return (this.pendingCommitRefs.get(ref) ?? 0) > 0;
	}

	/** Follow ownership in write order across a commit group, before its writes become visible. */
	async commitFilter(): Promise<(write: StorageWrite) => boolean> {
		await this.drain();
		const pending = new Map<string, boolean>();
		return (write) => {
			if (write.type === "media.claim") {
				if (write.refs.length === 0) {
					return false;
				}
				pending.set(write.owner, true);
			} else if (write.type === "media.release") {
				if (!(pending.get(write.owner) ?? this.owners.has(write.owner))) {
					return false;
				}
				pending.set(write.owner, false);
			}
			return true;
		};
	}

	async claimDirect(refs: readonly MediaBlobRef[], owner: string, context: Context): Promise<void> {
		const existing = this.owners.get(owner);
		const added: MediaBlobRef[] = [];
		const seen = new Set<MediaBlobRef>();
		for (const ref of refs) {
			if (seen.has(ref) || existing?.has(ref) === true) {
				continue;
			}
			seen.add(ref);
			added.push(ref);
		}
		if (added.length === 0) {
			return;
		}
		await this.appendDirectLocked(
			jsonClaimLine({ format: this.formatVersion, type: "claim", owner, refs: added }),
			context,
		);
		this.applyClaimMemory(owner, added);
		this.claimsLogLines += 1;
		if (this.shouldCompact()) {
			await this.compactLocked(context).catch(() => undefined);
		}
	}

	async releaseDirect(owner: string, context: Context): Promise<void> {
		if (!this.owners.has(owner)) {
			return;
		}
		await this.appendDirectLocked(jsonClaimLine({ format: this.formatVersion, type: "release", owner }), context);
		this.applyReleaseMemory(owner);
		this.claimsLogLines += 1;
		if (this.shouldCompact()) {
			await this.compactLocked(context).catch(() => undefined);
		}
	}

	encodeCommitted(
		seq: Seq,
		writes: readonly StorageWrite[],
	): { readonly lines: string; readonly ops: readonly ConfirmedMediaClaimOp[]; readonly lineCount: number } {
		const ops: ConfirmedMediaClaimOp[] = [];
		const lines: string[] = [];
		for (const write of writes) {
			if (write.type === "media.claim") {
				assertValidRefs(write.refs);
				if (write.refs.length === 0) {
					continue;
				}
				ops.push({ seq, write });
				lines.push(
					jsonClaimLine({
						format: this.formatVersion,
						type: "claim",
						seq,
						owner: write.owner,
						refs: write.refs,
					}),
				);
			} else if (write.type === "media.release") {
				ops.push({ seq, write });
				lines.push(jsonClaimLine({ format: this.formatVersion, type: "release", seq, owner: write.owner }));
			}
		}
		return { lines: lines.join(""), ops, lineCount: lines.length };
	}

	stagePendingRefs(ops: readonly ConfirmedMediaClaimOp[]): void {
		for (const entry of ops) {
			if (entry.write.type === "media.claim") {
				for (const ref of entry.write.refs) {
					this.pendingCommitRefs.set(ref, (this.pendingCommitRefs.get(ref) ?? 0) + 1);
				}
			}
		}
	}

	appendCommitted(lines: string, context: Context): Promise<void> {
		if (lines.length === 0) {
			return Promise.resolve();
		}
		return this.withLock(async () => {
			await this.appendLocked(lines, context);
			this.pendingCommitLines.push(lines);
		});
	}

	applyCommitted(ops: readonly ConfirmedMediaClaimOp[], lineCount: number): Promise<void> {
		return this.withLock(async () => {
			this.applyConfirmedOps(ops);
			this.claimsLogLines += lineCount;
			this.pendingCommitLines.length = 0;
			this.pendingCommitRefs.clear();
		});
	}

	discardPendingCommitted(): void {
		this.pendingCommitLines.length = 0;
		this.pendingCommitRefs.clear();
	}

	applyConfirmedOps(ops: readonly ConfirmedMediaClaimOp[]): void {
		for (const entry of ops) {
			this.applyWrite(entry.write);
			if (entry.seq > this.lastConfirmedSeq) {
				this.lastConfirmedSeq = entry.seq;
			}
		}
	}

	private applyWrite(op: JsonlMediaClaimWrite): void {
		if (op.type === "media.claim") {
			this.applyClaimMemory(op.owner, op.refs);
		} else {
			this.applyReleaseMemory(op.owner);
		}
	}

	shouldCompact(): boolean {
		return (
			!this.readOnly &&
			this.pendingCommitLines.length === 0 &&
			this.claimsLogLines >= CLAIMS_COMPACT_MIN_LINES &&
			this.claimsLogLines >= this.owners.size * 2
		);
	}

	async compact(context: Context): Promise<void> {
		if (this.readOnly) {
			return;
		}
		await this.withLock(async () => {
			if (this.shouldCompact()) {
				await this.compactLocked(context);
			}
		}).catch(() => undefined);
	}

	async seedRecovered(context: Context): Promise<void> {
		if (this.readOnly) {
			return;
		}
		await this.compactLocked(context);
	}

	async replayAndReconcile(
		confirmedSeqs: ReadonlySet<Seq>,
		confirmedOps: readonly ConfirmedMediaClaimOp[],
		context: Context,
	): Promise<void> {
		const read = await this.fs.readBinaryFile(this.claimsPath, context);
		if (!read.ok) {
			if (read.error.code === "not_found") {
				this.applyConfirmedOps(confirmedOps);
				if (!this.readOnly && confirmedOps.length > 0) {
					await this.compactLocked(context);
				}
				return;
			}
			throw errorFromFile(`read of ${CLAIMS_FILE}`, read.error);
		}
		const bytes = read.value;
		const completeSize = await this.trimTail(bytes, context);
		const { totalLines, hasUnconfirmed, watermarkSeq, seenCountsBySeq } = this.replayBytes(
			bytes,
			completeSize,
			confirmedSeqs,
		);
		const reconciled = this.reconcileMissingConfirmedOps(confirmedOps, watermarkSeq, seenCountsBySeq);
		this.claimsLogLines = totalLines;
		if (!this.readOnly && (hasUnconfirmed || reconciled || this.shouldCompact())) {
			await this.compactLocked(context);
		}
	}

	private reconcileMissingConfirmedOps(
		confirmedOps: readonly ConfirmedMediaClaimOp[],
		watermarkSeq: number,
		seenCountsBySeq: ReadonlyMap<Seq, number>,
	): boolean {
		const opsBySeq = new Map<Seq, JsonlMediaClaimWrite[]>();
		for (const entry of confirmedOps) {
			if (entry.write.type === "media.claim" && entry.write.refs.length === 0) {
				continue;
			}
			let list = opsBySeq.get(entry.seq);
			if (list === undefined) {
				list = [];
				opsBySeq.set(entry.seq, list);
			}
			list.push(entry.write);
		}
		let reconciled = false;
		for (const [seq, writes] of opsBySeq) {
			if (seq <= watermarkSeq) {
				continue;
			}
			const seenCount = seenCountsBySeq.get(seq) ?? 0;
			if (seenCount < writes.length) {
				for (const missingWrite of writes.slice(seenCount)) {
					this.applyWrite(missingWrite);
				}
				if (seq > this.lastConfirmedSeq) {
					this.lastConfirmedSeq = seq;
				}
				reconciled = true;
			}
		}
		return reconciled;
	}

	private async trimTail(bytes: Uint8Array, context: Context): Promise<number> {
		if (bytes.length === 0 || bytes[bytes.length - 1] === 0x0a) {
			return bytes.length;
		}
		const completeSize = bytes.lastIndexOf(0x0a) + 1;
		if (!this.readOnly) {
			const truncated = await this.fs.truncateFile(this.claimsPath, completeSize, context);
			if (!truncated.ok) {
				throw errorFromFile(`torn-line truncation of ${CLAIMS_FILE}`, truncated.error);
			}
		}
		return completeSize;
	}

	private replayBytes(
		bytes: Uint8Array,
		completeSize: number,
		confirmedSeqs: ReadonlySet<Seq>,
	): {
		readonly totalLines: number;
		readonly hasUnconfirmed: boolean;
		readonly watermarkSeq: number;
		readonly seenCountsBySeq: ReadonlyMap<Seq, number>;
	} {
		let start = 0;
		let lineNumber = 1;
		let totalLines = 0;
		let hasUnconfirmed = false;
		let watermarkSeq = 0;
		const seenCountsBySeq = new Map<Seq, number>();
		for (let end = 0; end < completeSize; end++) {
			if (bytes[end] !== 0x0a) {
				continue;
			}
			const text = this.decodeLine(bytes.subarray(start, end), lineNumber);
			const record = this.parseRecord(text, lineNumber);
			totalLines += 1;
			if (record.type === "watermark") {
				watermarkSeq = Math.max(watermarkSeq, record.seq);
				this.lastConfirmedSeq = Math.max(this.lastConfirmedSeq, record.seq);
			} else if (record.seq !== undefined && !confirmedSeqs.has(record.seq)) {
				hasUnconfirmed = true;
			} else {
				if (record.seq !== undefined) {
					seenCountsBySeq.set(record.seq, (seenCountsBySeq.get(record.seq) ?? 0) + 1);
					this.lastConfirmedSeq = Math.max(this.lastConfirmedSeq, record.seq);
				}
				if (record.type === "claim") {
					this.applyClaimMemory(record.owner, record.refs);
				} else {
					this.applyReleaseMemory(record.owner);
				}
			}
			start = end + 1;
			lineNumber += 1;
		}
		return { totalLines, hasUnconfirmed, watermarkSeq, seenCountsBySeq };
	}

	private decodeLine(slice: Uint8Array, lineNumber: number): string {
		try {
			return textDecoder.decode(slice);
		} catch (error) {
			throw this.createCorruptionError(
				`Invalid UTF-8 in complete ${CLAIMS_FILE} line ${lineNumber}`,
				error instanceof Error ? error : undefined,
			);
		}
	}

	private parseSeq(rawSeq: unknown, description: string): Seq | undefined {
		if (rawSeq === undefined) {
			return undefined;
		}
		if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq) || rawSeq < 1) {
			throw this.createCorruptionError(`Invalid claim sequence in ${description}`);
		}
		return seqFromNumber(rawSeq);
	}

	private parseRefs(rawRefs: unknown, description: string): MediaBlobRef[] {
		if (!Array.isArray(rawRefs)) {
			throw this.createCorruptionError(`Invalid claim refs in ${description}`);
		}
		const refs: MediaBlobRef[] = [];
		for (const item of rawRefs) {
			if (typeof item !== "string" || !isMediaBlobRef(item)) {
				throw this.createCorruptionError(`Invalid claim refs in ${description}`);
			}
			refs.push(item);
		}
		return refs;
	}

	private parseRecord(text: string, line: number): ClaimLogRecord {
		const description = `${CLAIMS_FILE} line ${line}`;
		let value: unknown;
		try {
			value = JSON.parse(text) as unknown;
		} catch (error) {
			throw this.createCorruptionError(
				`Malformed complete ${description}`,
				error instanceof Error ? error : undefined,
			);
		}
		if (!isObject(value) || value.format !== this.formatVersion) {
			throw this.createCorruptionError(`Invalid claim record in ${description}`);
		}
		const seq = this.parseSeq(value.seq, description);
		if (value.type === "watermark") {
			if (seq === undefined) {
				throw this.createCorruptionError(`Missing watermark sequence in ${description}`);
			}
			return { format: this.formatVersion, type: "watermark", seq };
		}
		if (typeof value.owner !== "string") {
			throw this.createCorruptionError(`Invalid claim record in ${description}`);
		}
		if (value.type === "claim") {
			const refs = this.parseRefs(value.refs, description);
			return {
				format: this.formatVersion,
				type: "claim",
				...(seq === undefined ? {} : { seq }),
				owner: value.owner,
				refs,
			};
		}
		if (value.type === "release") {
			return {
				format: this.formatVersion,
				type: "release",
				...(seq === undefined ? {} : { seq }),
				owner: value.owner,
			};
		}
		throw this.createCorruptionError(`Unknown claim record type in ${description}`);
	}

	private applyClaimMemory(owner: string, refs: readonly MediaBlobRef[]): void {
		if (refs.length === 0) {
			return;
		}
		let owned = this.owners.get(owner);
		if (owned === undefined) {
			owned = new Set();
			this.owners.set(owner, owned);
		}
		for (const ref of refs) {
			if (owned.has(ref)) {
				continue;
			}
			owned.add(ref);
			this.refCounts.set(ref, (this.refCounts.get(ref) ?? 0) + 1);
		}
	}

	private applyReleaseMemory(owner: string): void {
		const owned = this.owners.get(owner);
		if (owned === undefined) {
			return;
		}
		this.owners.delete(owner);
		for (const ref of owned) {
			const remaining = (this.refCounts.get(ref) ?? 0) - 1;
			if (remaining <= 0) {
				this.refCounts.delete(ref);
			} else {
				this.refCounts.set(ref, remaining);
			}
		}
	}

	private async appendDirectLocked(lines: string, context: Context): Promise<void> {
		await this.ensureBlobsDir(context);
		if (this.claimsNeedsRepair) {
			await this.compactLocked(context);
			this.claimsNeedsRepair = false;
		}
		const info = await this.fs.fileInfo(this.claimsPath, context);
		let preSize: number | undefined;
		if (info.ok) {
			preSize = info.value.size;
		} else if (info.error.code === "not_found") {
			preSize = 0;
		}
		try {
			await this.appendLocked(lines, context);
		} catch (error) {
			await this.repairAfterFailedAppend(preSize, context);
			throw error;
		}
	}

	private async repairAfterFailedAppend(preSize: number | undefined, context: Context): Promise<void> {
		let repaired = false;
		if (preSize !== undefined) {
			const truncated = await this.fs.truncateFile(this.claimsPath, preSize, context);
			repaired = truncated.ok || truncated.error.code === "not_found";
		}
		if (!repaired) {
			try {
				await this.compactLocked(context);
			} catch {
				this.claimsNeedsRepair = true;
			}
		}
	}

	private async appendLocked(lines: string, context: Context): Promise<void> {
		await this.ensureBlobsDir(context);
		if (this.claimsNeedsRepair) {
			await this.compactLocked(context);
			this.claimsNeedsRepair = false;
		}
		const appended = await this.fs.appendFile(this.claimsPath, lines, context);
		if (!appended.ok) {
			throw errorFromFile(`append to ${CLAIMS_FILE}`, appended.error);
		}
		if (this.fsync) {
			await this.flushLocked(context, "append");
		}
	}

	private async compactLocked(context: Context): Promise<void> {
		await this.ensureBlobsDir(context);
		if (this.lastConfirmedSeq > 0) {
			// Ensure main.jsonl is durable before replacing claims.jsonl with a snapshot/watermark.
			await this.flushMain(context);
		}
		const lines: string[] = [];
		if (this.lastConfirmedSeq > 0) {
			lines.push(
				jsonClaimLine({ format: this.formatVersion, type: "watermark", seq: seqFromNumber(this.lastConfirmedSeq) }),
			);
		}
		const sortedOwners = [...this.owners.entries()].sort(([a], [b]) => a.localeCompare(b));
		for (const [owner, owned] of sortedOwners) {
			const refs = [...owned].sort();
			if (refs.length === 0) {
				continue;
			}
			lines.push(jsonClaimLine({ format: this.formatVersion, type: "claim", owner, refs }));
		}
		// Preserve any commit-bound lines appended before their main.jsonl markers finished publishing.
		const pendingText = this.pendingCommitLines.join("");
		const pendingLineCount = pendingText.length === 0 ? 0 : pendingText.split("\n").length - 1;
		const content = lines.join("") + pendingText;
		const tempPath = await this.joinBlobs(`.tmp-claims-${crypto.randomUUID()}.jsonl`, context);
		let wroteTemp = false;
		try {
			const written = await this.fs.writeFile(tempPath, content, context);
			if (!written.ok) {
				throw errorFromFile(`write of compacted ${CLAIMS_FILE}`, written.error);
			}
			wroteTemp = true;
			const flushed = await this.fs.flushFile(tempPath, context);
			if (!flushed.ok) {
				throw errorFromFile(`flush of compacted ${CLAIMS_FILE}`, flushed.error);
			}
			const renamed = await this.fs.renameFile(tempPath, this.claimsPath, context);
			if (!renamed.ok) {
				throw errorFromFile(`rename of compacted ${CLAIMS_FILE}`, renamed.error);
			}
			wroteTemp = false;
			if (this.fsync) {
				const flushedDir = await this.fs.flushDir(this.blobsDir, context);
				if (!flushedDir.ok) {
					throw errorFromFile("flush of blobs directory", flushedDir.error);
				}
				this.durableClaimsFile = true;
			} else {
				this.durableClaimsFile = false;
			}
			this.claimsLogLines = lines.length + pendingLineCount;
		} catch (error) {
			if (wroteTemp) {
				await this.fs.remove(tempPath, { force: true }, context).catch(() => undefined);
			}
			throw error;
		}
	}
}
