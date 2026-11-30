import { createHash } from "node:crypto";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { LRUCache } from "lru-cache";

// Each placeholder cell names its image (foreground color), row, column, and optional high ID byte.
const PLACEHOLDER = "\u{10eeee}";
// https://raw.githubusercontent.com/kovidgoyal/kitty/master/gen/rowcolumn-diacritics.txt
const DIACRITICS = [
	0x305, 0x30d, 0x30e, 0x310, 0x312, 0x33d, 0x33e, 0x33f, 0x346, 0x34a, 0x34b, 0x34c, 0x350, 0x351, 0x352, 0x357,
	0x35b, 0x363, 0x364, 0x365, 0x366, 0x367, 0x368, 0x369, 0x36a, 0x36b, 0x36c, 0x36d, 0x36e, 0x36f, 0x483, 0x484,
	0x485, 0x486, 0x487, 0x592, 0x593, 0x594, 0x595, 0x597, 0x598, 0x599, 0x59c, 0x59d, 0x59e, 0x59f, 0x5a0, 0x5a1,
	0x5a8, 0x5a9, 0x5ab, 0x5ac, 0x5af, 0x5c4, 0x610, 0x611, 0x612, 0x613, 0x614, 0x615, 0x616, 0x617, 0x657, 0x658,
	0x659, 0x65a, 0x65b, 0x65d, 0x65e, 0x6d6, 0x6d7, 0x6d8, 0x6d9, 0x6da, 0x6db, 0x6dc, 0x6df, 0x6e0, 0x6e1, 0x6e2,
	0x6e4, 0x6e7, 0x6e8, 0x6eb, 0x6ec, 0x730, 0x732, 0x733, 0x735, 0x736, 0x73a, 0x73d, 0x73f, 0x740, 0x741, 0x743,
	0x745, 0x747, 0x749, 0x74a, 0x7eb, 0x7ec, 0x7ed, 0x7ee, 0x7ef, 0x7f0, 0x7f1, 0x7f3, 0x816, 0x817, 0x818, 0x819,
	0x81b, 0x81c, 0x81d, 0x81e, 0x81f, 0x820, 0x821, 0x822, 0x823, 0x825, 0x826, 0x827, 0x829, 0x82a, 0x82b, 0x82c,
	0x82d, 0x951, 0x953, 0x954, 0xf82, 0xf83, 0xf86, 0xf87, 0x135d, 0x135e, 0x135f, 0x17dd, 0x193a, 0x1a17, 0x1a75,
	0x1a76, 0x1a77, 0x1a78, 0x1a79, 0x1a7a, 0x1a7b, 0x1a7c, 0x1b6b, 0x1b6d, 0x1b6e, 0x1b6f, 0x1b70, 0x1b71, 0x1b72,
	0x1b73, 0x1cd0, 0x1cd1, 0x1cd2, 0x1cda, 0x1cdb, 0x1ce0, 0x1dc0, 0x1dc1, 0x1dc3, 0x1dc4, 0x1dc5, 0x1dc6, 0x1dc7,
	0x1dc8, 0x1dc9, 0x1dcb, 0x1dcc, 0x1dd1, 0x1dd2, 0x1dd3, 0x1dd4, 0x1dd5, 0x1dd6, 0x1dd7, 0x1dd8, 0x1dd9, 0x1dda,
	0x1ddb, 0x1ddc, 0x1ddd, 0x1dde, 0x1ddf, 0x1de0, 0x1de1, 0x1de2, 0x1de3, 0x1de4, 0x1de5, 0x1de6, 0x1dfe, 0x20d0,
	0x20d1, 0x20d4, 0x20d5, 0x20d6, 0x20d7, 0x20db, 0x20dc, 0x20e1, 0x20e7, 0x20e9, 0x20f0, 0x2cef, 0x2cf0, 0x2cf1,
	0x2de0, 0x2de1, 0x2de2, 0x2de3, 0x2de4, 0x2de5, 0x2de6, 0x2de7, 0x2de8, 0x2de9, 0x2dea, 0x2deb, 0x2dec, 0x2ded,
	0x2dee, 0x2def, 0x2df0, 0x2df1, 0x2df2, 0x2df3, 0x2df4, 0x2df5, 0x2df6, 0x2df7, 0x2df8, 0x2df9, 0x2dfa, 0x2dfb,
	0x2dfc, 0x2dfd, 0x2dfe, 0x2dff, 0xa66f, 0xa67c, 0xa67d, 0xa6f0, 0xa6f1, 0xa8e0, 0xa8e1, 0xa8e2, 0xa8e3, 0xa8e4,
	0xa8e5, 0xa8e6, 0xa8e7, 0xa8e8, 0xa8e9, 0xa8ea, 0xa8eb, 0xa8ec, 0xa8ed, 0xa8ee, 0xa8ef, 0xa8f0, 0xa8f1, 0xaab0,
	0xaab2, 0xaab3, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1, 0xfe20, 0xfe21, 0xfe22, 0xfe23, 0xfe24, 0xfe25, 0xfe26,
	0x10a0f, 0x10a38, 0x1d185, 0x1d186, 0x1d187, 0x1d188, 0x1d189, 0x1d1aa, 0x1d1ab, 0x1d1ac, 0x1d1ad, 0x1d242, 0x1d243,
	0x1d244,
].map((code) => String.fromCodePoint(code));
export const KITTY_PLACEHOLDER_LIMIT = DIACRITICS.length;

function kittyCommand(command: string, tmuxPassthrough: boolean): string {
	const apc = `\x1b_G${command}\x1b\\`;
	return tmuxPassthrough ? `\x1bPtmux;${apc.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : apc;
}

/**
 * Kitty sends base64 in chunks of at most 4096 bytes. Repeat `q=` on continuation chunks per the
 * Kitty graphics spec so terminals that evaluate verbosity per chunk (e.g. iTerm2) do not emit
 * `\x1b_Gi=0;OK\x1b\\` on the final `m=0` chunk.
 */
export function encodeKittyChunks(base64: string, controls: string, tmuxPassthrough: boolean): string {
	if (base64.length <= 4096) return kittyCommand(`${controls};${base64}`, tmuxPassthrough);
	const quietMatch = /(?:^|,)(q=[12])(?:,|$)/.exec(controls);
	const continuationPrefix = quietMatch ? `${quietMatch[1]},` : "";
	const chunks: string[] = [];
	for (let i = 0; i < base64.length; i += 4096) {
		const more = i + 4096 < base64.length ? 1 : 0;
		chunks.push(
			kittyCommand(
				`${i === 0 ? `${controls},` : continuationPrefix}m=${more};${base64.slice(i, i + 4096)}`,
				tmuxPassthrough,
			),
		);
	}
	return chunks.join("");
}

export function encodeKittyUnicodeUpload(
	base64: string,
	imageId: number,
	columns: number,
	rows: number,
	tmuxPassthrough: boolean,
): string {
	const controls = `a=T,U=1,f=100,q=2,c=${Math.min(columns, KITTY_PLACEHOLDER_LIMIT)},r=${Math.min(rows, KITTY_PLACEHOLDER_LIMIT)},i=${imageId}`;
	return encodeKittyChunks(base64, controls, tmuxPassthrough);
}

export function deleteKittyUnicodeImage(imageId: number, tmuxPassthrough: boolean): string {
	return kittyCommand(`a=d,d=I,i=${imageId},q=2`, tmuxPassthrough);
}

export function renderKittyUnicodePlaceholderLines(imageId: number, columns: number, rows: number): string[] {
	const color = `\x1b[38;2;${(imageId >>> 16) & 255};${(imageId >>> 8) & 255};${imageId & 255}m`;
	// Always include the third (MSB) diacritic: iTerm2 3.6.7-3.7.2 treats an omitted high byte as -1.
	const highByte = DIACRITICS[(imageId >>> 24) & 0xff];
	return Array.from({ length: Math.min(rows, KITTY_PLACEHOLDER_LIMIT) }, (_, row) => {
		let line = color;
		for (let col = 0; col < Math.min(columns, KITTY_PLACEHOLDER_LIMIT); col++) {
			line += PLACEHOLDER + DIACRITICS[row] + DIACRITICS[col] + highByte;
		}
		return `${line}\x1b[39m`;
	});
}

/** Remove image cells from copied text after slicing it by visible columns. */
export function stripKittyUnicodePlaceholders(text: string): string {
	return text.includes(PLACEHOLDER) ? text.replace(/\u{10eeee}\p{M}*/gu, "") : text;
}

export interface CachedKittyImage {
	/** Cursor-anchored placements identify the original upload by its generation. */
	transmissionGeneration?: number;
	transmissionBytes: number;
	estimatedDecodedBytes: number;
	deletion: string;
}

interface KittyUnicodeUpload {
	build: () => string;
	cacheEntry: CachedKittyImage;
	/** Stored so prepareKittyUnicodeUploads can persist visible images that deferred during render. */
	cache?: KittyImageCacheInput;
}

interface KittyImageCacheInput {
	base64Png: string;
	columns: number;
	rows: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const KITTY_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;
const KITTY_CACHE_TEMP_MAX_AGE_MS = 5 * 60_000;
const KITTY_CACHE_PRUNE_INTERVAL_MS = 60_000;
const KITTY_CACHE_WRITES_PER_PRUNE = 16;
const KITTY_CACHE_MAX_FILES = 128;
const KITTY_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const cachedKittyGrids = new Map<number, string>();
let pendingKittyCacheWrites = Promise.resolve();
let kittyCacheWriteSequence = 0;
let nextKittyCachePrune = 0;
let writesSinceKittyCachePrune = 0;

/** Persist a placeholder image for late-attaching PocketMux clients. Cache failures never affect rendering. */
export function persistKittyImageCache(
	imageId: number,
	{ base64Png, columns, rows }: KittyImageCacheInput,
): Promise<void> {
	if (!Number.isInteger(imageId) || imageId < 1 || imageId > 0x7fffffff) return Promise.resolve();
	const directory = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi", "kitty-images");
	// Serialize writes so rapid resizes cannot publish an older grid after a newer one.
	pendingKittyCacheWrites = pendingKittyCacheWrites
		.then(async () => {
			const cols = Math.max(1, Math.min(KITTY_PLACEHOLDER_LIMIT, Math.trunc(columns) || 1));
			const height = Math.max(1, Math.min(KITTY_PLACEHOLDER_LIMIT, Math.trunc(rows) || 1));
			const png = Buffer.from(base64Png, "base64");
			if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return;
			const digest = createHash("sha256").update(png).digest("base64url");
			const key = `${directory}\0${cols}x${height}\0${digest}`;
			if (cachedKittyGrids.get(imageId) === key) return;

			// PocketMux's .kimg file: PMKI, uint16BE columns, uint16BE rows, then the raw PNG.
			const header = Buffer.alloc(8);
			header.write("PMKI");
			header.writeUInt16BE(cols, 4);
			header.writeUInt16BE(height, 6);
			const temp = join(directory, `${imageId}.${process.pid}.${++kittyCacheWriteSequence}.tmp`);
			try {
				await mkdir(directory, { recursive: true, mode: 0o700 });
				await writeFile(temp, [header, png], { mode: 0o600, flag: "wx" });
				await rename(temp, join(directory, `${imageId}.kimg`));
			} catch {
				await unlink(temp).catch(() => {});
				return;
			}
			cachedKittyGrids.set(imageId, key);

			const now = Date.now();
			if (++writesSinceKittyCachePrune >= KITTY_CACHE_WRITES_PER_PRUNE || now >= nextKittyCachePrune) {
				writesSinceKittyCachePrune = 0;
				nextKittyCachePrune = now + KITTY_CACHE_PRUNE_INTERVAL_MS;
				await pruneKittyImageCache(directory, now);
			}
		})
		.catch(() => {});
	return pendingKittyCacheWrites;
}

async function pruneKittyImageCache(directory: string, now: number): Promise<void> {
	const images: { name: string; mtimeMs: number; size: number }[] = [];
	let totalBytes = 0;
	for (const file of await readdir(directory, { withFileTypes: true })) {
		const temporary = file.name.endsWith(".tmp");
		if (!file.isFile() || (!temporary && !file.name.endsWith(".kimg"))) continue;
		const path = join(directory, file.name);
		const entry = await stat(path).catch(() => undefined);
		if (!entry) continue;
		if (now - entry.mtimeMs > (temporary ? KITTY_CACHE_TEMP_MAX_AGE_MS : KITTY_CACHE_MAX_AGE_MS)) {
			await unlinkKittyCacheFile(directory, file.name);
		} else if (!temporary) {
			images.push({ name: file.name, mtimeMs: entry.mtimeMs, size: entry.size });
			totalBytes += entry.size;
		}
	}
	if (images.length <= KITTY_CACHE_MAX_FILES && totalBytes <= KITTY_CACHE_MAX_BYTES) return;
	images.sort((a, b) => a.mtimeMs - b.mtimeMs);
	let count = images.length;
	for (const { name, size } of images) {
		if (count <= KITTY_CACHE_MAX_FILES && totalBytes <= KITTY_CACHE_MAX_BYTES) break;
		if (await unlinkKittyCacheFile(directory, name)) {
			count--;
			totalBytes -= size;
		}
	}
}

async function unlinkKittyCacheFile(directory: string, name: string): Promise<boolean> {
	try {
		await unlink(join(directory, name));
		if (name.endsWith(".kimg")) {
			const imageId = Number(name.slice(0, -5));
			if (cachedKittyGrids.get(imageId)?.startsWith(`${directory}\0`)) cachedKittyGrids.delete(imageId);
		}
		return true;
	} catch {
		return false;
	}
}

// The component owns the builder and PNG; terminal caches hold only the small cacheEntry.
const ownedUploads = new WeakMap<object, KittyUnicodeUpload>();
const uploads = new Map<number, WeakRef<KittyUnicodeUpload>>();
const cleanup = new FinalizationRegistry<number>((id) => uploads.delete(id));

export function registerKittyUnicodeImage(
	owner: object,
	imageId: number,
	build: () => string,
	decodedBytes: number,
	tmuxPassthrough: boolean,
	cache?: KittyImageCacheInput,
	persistNow = true,
): void {
	const upload: KittyUnicodeUpload = {
		build,
		cacheEntry: {
			transmissionBytes: 0,
			estimatedDecodedBytes: decodedBytes,
			deletion: deleteKittyUnicodeImage(imageId, tmuxPassthrough),
		},
	};
	// Store cache input so prepareKittyUnicodeUploads can persist on behalf of
	// offscreen images that deferred persistence during render.
	if (cache) upload.cache = cache;
	const previous = uploads.get(imageId);
	if (previous) cleanup.unregister(previous); // An older owner may have used the same ID.
	ownedUploads.set(owner, upload);
	const ref = new WeakRef(upload);
	uploads.set(imageId, ref);
	cleanup.register(upload, imageId, ref);
	if (cache && persistNow) void persistKittyImageCache(imageId, cache);
}

// Repeated frames usually have the same visible placeholder rows. Match the visible-width cache's bound.
const placeholderRowIds = new LRUCache<string, readonly number[]>({ max: 512 });

function getPlaceholderImageIds(line: string): readonly number[] {
	const cached = placeholderRowIds.get(line);
	if (cached) return cached;
	const ids: number[] = [];
	let rgb = 0;
	// Slicing can combine the RGB foreground with other SGR attributes. Read it from the
	// active style, and inspect only the first cell of each identically styled run.
	for (const match of line.matchAll(/\x1b\[([\d;]*)m|(?:\u{10eeee}\p{M}\p{M}(\p{M})?)(?:\u{10eeee}\p{M}{2,3})*/gu)) {
		if (match[1] !== undefined) {
			const parts = match[1].split(";");
			for (let i = 0; i < parts.length; i++) {
				if (parts[i] !== "38" && parts[i] !== "48") continue;
				if (parts[i + 1] === "2") {
					if (parts[i] === "38")
						rgb = Number(parts[i + 2]) * 65536 + Number(parts[i + 3]) * 256 + Number(parts[i + 4]);
					i += 4;
				} else if (parts[i + 1] === "5") i += 2;
			}
		} else {
			ids.push(rgb + (match[2] ? DIACRITICS.indexOf(match[2]) * 0x1000000 : 0));
		}
	}
	placeholderRowIds.set(line, ids);
	return ids;
}

/** Discover visible images after clipping/compositing. Each run carries its ID even without its first row or column. */
export function prepareKittyUnicodeUploads(
	lines: readonly string[],
	uploaded: Map<number, CachedKittyImage>,
	visible: Set<number>,
	retryIds?: Set<number>,
): string {
	let sequence = "";
	for (const line of lines) {
		if (!line.includes(PLACEHOLDER)) continue;
		for (const id of getPlaceholderImageIds(line)) {
			if (visible.has(id)) continue;
			visible.add(id);
			const upload = uploads.get(id)?.deref();
			if (!upload) continue;
			if (retryIds?.delete(id) || uploaded.get(id) !== upload.cacheEntry) {
				const payload = upload.build();
				upload.cacheEntry.transmissionBytes = payload.length;
				sequence += payload;
			}
			// Persist .kimg for visible images whose render deferred persistence.
			// cachedKittyGrids deduplicates cheaply so repeated frames are free.
			if (upload.cache) void persistKittyImageCache(id, upload.cache);
			uploaded.delete(id);
			uploaded.set(id, upload.cacheEntry);
		}
	}
	return sequence;
}
