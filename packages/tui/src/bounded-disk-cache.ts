// Bounded, private, atomic-write disk cache under `${XDG_CACHE_HOME:-~/.cache}/pi/<subdir>`.
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface BoundedDiskCacheOptions {
	/** Subdirectory under `${XDG_CACHE_HOME:-~/.cache}/pi/`. */
	subdir: string;
	/** File extension including the dot, e.g. `".kimg"` or `".png"`. */
	extension: string;
	/** Maximum age in ms before a cache file is considered expired. */
	maxAgeMs: number;
	/** Maximum age in ms before a `.tmp` file is considered stale. */
	tempMaxAgeMs: number;
	/** Minimum interval in ms between prune sweeps. */
	pruneIntervalMs: number;
	/** Number of writes between forced prune sweeps. */
	writesPerPrune: number;
	/** Maximum number of non-temporary files before eviction. */
	maxFiles: number;
	/** Maximum total bytes of non-temporary files before eviction. */
	maxBytes: number;
	/** Optional lazy LRU: bump `mtime` on read when file is older than this threshold (ms). */
	mtimeTouchThresholdMs?: number;
	/** Called for each file evicted during pruning (receives the base name and directory). */
	onEvict?: (name: string, directory: string) => void;
}

/** Bounded, private, atomic-write disk cache with serialized writes and throttled LRU pruning. */
export class BoundedDiskCache {
	private readonly subdir: string;
	private readonly extension: string;
	private readonly maxAgeMs: number;
	private readonly tempMaxAgeMs: number;
	private readonly pruneIntervalMs: number;
	private readonly writesPerPrune: number;
	private readonly maxFiles: number;
	private readonly maxBytes: number;
	private readonly mtimeTouchThresholdMs: number | undefined;
	private readonly onEvict: ((name: string, directory: string) => void) | undefined;
	private pendingWrites: Promise<void>;
	private writeSequence: number;
	private nextPrune: number;
	private writesSincePrune: number;

	constructor(options: BoundedDiskCacheOptions) {
		this.subdir = options.subdir;
		this.extension = options.extension;
		this.maxAgeMs = options.maxAgeMs;
		this.tempMaxAgeMs = options.tempMaxAgeMs;
		this.pruneIntervalMs = options.pruneIntervalMs;
		this.writesPerPrune = options.writesPerPrune;
		this.maxFiles = options.maxFiles;
		this.maxBytes = options.maxBytes;
		this.mtimeTouchThresholdMs = options.mtimeTouchThresholdMs;
		this.onEvict = options.onEvict;
		this.pendingWrites = Promise.resolve();
		this.writeSequence = 0;
		this.nextPrune = 0;
		this.writesSincePrune = 0;
	}

	/** Resolved cache directory path, computed dynamically from the current `XDG_CACHE_HOME`. */
	directory(): string {
		return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi", this.subdir);
	}

	/** Read `${key}${extension}` from the cache, optionally bumping mtime for LRU. Returns `null` on miss/error. */
	async read(key: string): Promise<Buffer | null> {
		const dir = this.directory();
		const path = join(dir, `${key}${this.extension}`);
		try {
			const bytes = await readFile(path);
			if (this.mtimeTouchThresholdMs !== undefined) {
				const st = await stat(path).catch(() => undefined);
				if (st && Date.now() - st.mtimeMs > this.mtimeTouchThresholdMs) {
					const now = new Date();
					void utimes(path, now, now).catch(() => {});
				}
			}
			return bytes;
		} catch {
			return null;
		}
	}

	/**
	 * Atomic-rename write with serialized chain and throttled mtime-based pruning.
	 * Returns `true` on success, `false` on failure. Never throws.
	 */
	write(key: string, data: Uint8Array | readonly Uint8Array[]): Promise<boolean> {
		const dir = this.directory();
		let resolveResult!: (ok: boolean) => void;
		const result = new Promise<boolean>((resolve) => {
			resolveResult = resolve;
		});
		this.pendingWrites = this.pendingWrites
			.then(async () => {
				const temp = join(dir, `${key}.${process.pid}.${++this.writeSequence}.tmp`);
				try {
					await mkdir(dir, { recursive: true, mode: 0o700 });
					await writeFile(temp, data, { mode: 0o600, flag: "wx" });
					await rename(temp, join(dir, `${key}${this.extension}`));
				} catch {
					await unlink(temp).catch(() => {});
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
			})
			.catch(() => {
				resolveResult(false);
			});
		return result;
	}

	/** Wait for all pending writes to settle. */
	flush(): Promise<void> {
		return this.pendingWrites;
	}

	private async prune(directory: string, now: number): Promise<void> {
		const ext = this.extension;
		const images: { name: string; mtimeMs: number; size: number }[] = [];
		let totalBytes = 0;
		for (const file of await readdir(directory, { withFileTypes: true })) {
			const temporary = file.name.endsWith(".tmp");
			if (!file.isFile() || (!temporary && !file.name.endsWith(ext))) continue;
			const path = join(directory, file.name);
			const entry = await stat(path).catch(() => undefined);
			if (!entry) continue;
			if (now - entry.mtimeMs > (temporary ? this.tempMaxAgeMs : this.maxAgeMs)) {
				await this.unlinkFile(directory, file.name);
			} else if (!temporary) {
				images.push({ name: file.name, mtimeMs: entry.mtimeMs, size: entry.size });
				totalBytes += entry.size;
			}
		}
		if (images.length <= this.maxFiles && totalBytes <= this.maxBytes) return;
		images.sort((a, b) => a.mtimeMs - b.mtimeMs);
		let count = images.length;
		for (const { name, size } of images) {
			if (count <= this.maxFiles && totalBytes <= this.maxBytes) break;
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
