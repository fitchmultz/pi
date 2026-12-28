// Bounded, private, atomic-write disk cache under `${XDG_CACHE_HOME:-~/.cache}/pi/<subdir>`.
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_DISK_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;
export const DEFAULT_DISK_CACHE_TEMP_MAX_AGE_MS = 5 * 60_000;
export const DEFAULT_DISK_CACHE_PRUNE_INTERVAL_MS = 60_000;
export const DEFAULT_DISK_CACHE_WRITES_PER_PRUNE = 16;
export const DEFAULT_DISK_CACHE_MAX_FILES = 128;
export const DEFAULT_DISK_CACHE_MAX_BYTES = 128 * 1024 * 1024;

function isSafeCacheKey(key: string): boolean {
	return (
		key.length > 0 &&
		key !== "." &&
		key !== ".." &&
		!key.includes("/") &&
		!key.includes("\\") &&
		!key.includes("\0") &&
		!key.includes("..")
	);
}

export interface BoundedDiskCacheOptions {
	/** Subdirectory under `${XDG_CACHE_HOME:-~/.cache}/pi/`. */
	subdir: string;
	/** File extension including the dot, e.g. `".kimg"` or `".png"`. */
	extension: string;
	/** Maximum age in ms before a cache file is considered expired. */
	maxAgeMs?: number;
	/** Maximum age in ms before a `.tmp` file is considered stale. */
	tempMaxAgeMs?: number;
	/** Minimum interval in ms between prune sweeps. */
	pruneIntervalMs?: number;
	/** Number of writes between forced prune sweeps. */
	writesPerPrune?: number;
	/** Maximum number of non-temporary files before eviction. */
	maxFiles?: number;
	/** Maximum total bytes of non-temporary files before eviction. */
	maxBytes?: number;
	/** Called for each file evicted during pruning (receives the base name and directory). */
	onEvict?: (name: string, directory: string) => void;
}

/** Bounded, private, atomic-write disk cache with serialized writes and throttled oldest-first pruning. */
export class BoundedDiskCache {
	private readonly subdir: string;
	private readonly extension: string;
	private readonly maxAgeMs: number;
	private readonly tempMaxAgeMs: number;
	private readonly pruneIntervalMs: number;
	private readonly writesPerPrune: number;
	private readonly maxFiles: number;
	private readonly maxBytes: number;
	private readonly onEvict: ((name: string, directory: string) => void) | undefined;
	private pendingWrites: Promise<void>;
	private writeSequence: number;
	private nextPrune: number;
	private writesSincePrune: number;

	constructor(options: BoundedDiskCacheOptions) {
		this.subdir = options.subdir;
		this.extension = options.extension;
		this.maxAgeMs = options.maxAgeMs ?? DEFAULT_DISK_CACHE_MAX_AGE_MS;
		this.tempMaxAgeMs = options.tempMaxAgeMs ?? DEFAULT_DISK_CACHE_TEMP_MAX_AGE_MS;
		this.pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_DISK_CACHE_PRUNE_INTERVAL_MS;
		this.writesPerPrune = options.writesPerPrune ?? DEFAULT_DISK_CACHE_WRITES_PER_PRUNE;
		this.maxFiles = options.maxFiles ?? DEFAULT_DISK_CACHE_MAX_FILES;
		this.maxBytes = options.maxBytes ?? DEFAULT_DISK_CACHE_MAX_BYTES;
		this.onEvict = options.onEvict;
		this.pendingWrites = Promise.resolve();
		this.writeSequence = 0;
		this.nextPrune = 0;
		this.writesSincePrune = 0;
	}

	/** Resolved cache directory path, computed dynamically from the current `XDG_CACHE_HOME`. */
	directory(): string {
		const cacheHome = process.env.XDG_CACHE_HOME;
		return join(
			cacheHome !== undefined && cacheHome !== "" ? cacheHome : join(homedir(), ".cache"),
			"pi",
			this.subdir,
		);
	}

	/** Read `${key}${extension}` from the cache. Returns `null` on miss/error. */
	async read(key: string): Promise<Buffer | null> {
		if (!isSafeCacheKey(key)) {
			return null;
		}
		const dir = this.directory();
		const path = join(dir, `${key}${this.extension}`);
		try {
			return await readFile(path);
		} catch {
			return null;
		}
	}

	private async executeWrite(
		dir: string,
		key: string,
		data: Uint8Array | readonly Uint8Array[],
		resolveResult: (ok: boolean) => void,
	): Promise<void> {
		const temp = join(dir, `${key}.${process.pid}.${++this.writeSequence}.tmp`);
		try {
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await writeFile(temp, data, { mode: 0o600, flag: "wx" });
			await rename(temp, join(dir, `${key}${this.extension}`));
		} catch {
			await unlink(temp).catch(() => undefined);
			resolveResult(false);
			return;
		}
		resolveResult(true);
		const now = Date.now();
		if (++this.writesSincePrune >= this.writesPerPrune || now >= this.nextPrune) {
			this.writesSincePrune = 0;
			this.nextPrune = now + this.pruneIntervalMs;
			await this.prune(dir, now);
		}
	}

	/**
	 * Atomic-rename write with serialized chain and throttled mtime-based pruning.
	 * Returns `true` on success, `false` on failure. Never throws.
	 */
	write(key: string, data: Uint8Array | readonly Uint8Array[]): Promise<boolean> {
		if (!isSafeCacheKey(key)) {
			return Promise.resolve(false);
		}
		const dir = this.directory();
		let resolveResult!: (ok: boolean) => void;
		const result = new Promise<boolean>((resolve) => {
			resolveResult = resolve;
		});
		this.pendingWrites = this.pendingWrites
			.then(() => this.executeWrite(dir, key, data, resolveResult))
			.catch(() => {
				resolveResult(false);
			});
		return result;
	}

	/** Wait for all pending writes to settle. */
	flush(): Promise<void> {
		return this.pendingWrites;
	}

	private async collectLiveImages(
		directory: string,
		now: number,
	): Promise<{ images: { name: string; mtimeMs: number; size: number }[]; totalBytes: number }> {
		const ext = this.extension;
		const images: { name: string; mtimeMs: number; size: number }[] = [];
		let totalBytes = 0;
		for (const file of await readdir(directory, { withFileTypes: true })) {
			const temporary = file.name.endsWith(".tmp");
			if (!file.isFile() || (!temporary && !file.name.endsWith(ext))) {
				continue;
			}
			const entry = await stat(join(directory, file.name)).catch(() => undefined);
			if (!entry) {
				continue;
			}
			if (now - entry.mtimeMs > (temporary ? this.tempMaxAgeMs : this.maxAgeMs)) {
				await this.unlinkFile(directory, file.name);
			} else if (!temporary) {
				images.push({ name: file.name, mtimeMs: entry.mtimeMs, size: entry.size });
				totalBytes += entry.size;
			}
		}
		return { images, totalBytes };
	}

	private async prune(directory: string, now: number): Promise<void> {
		const { images, totalBytes: initialBytes } = await this.collectLiveImages(directory, now);
		if (images.length <= this.maxFiles && initialBytes <= this.maxBytes) {
			return;
		}
		images.sort((a, b) => a.mtimeMs - b.mtimeMs);
		let count = images.length;
		let totalBytes = initialBytes;
		for (const { name, size } of images) {
			if (count <= this.maxFiles && totalBytes <= this.maxBytes) {
				break;
			}
			if (await this.unlinkFile(directory, name)) {
				count--;
				totalBytes -= size;
			}
		}
	}

	private async unlinkFile(directory: string, name: string): Promise<boolean> {
		try {
			await unlink(join(directory, name));
			this.onEvict?.(name, directory);
			return true;
		} catch {
			return false;
		}
	}
}
