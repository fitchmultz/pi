import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import { BoundedDiskCache } from "./bounded-disk-cache.ts";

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

/**
 * Maximum bytes placed inside one `\x1bPtmux;...\x1b\\` DCS passthrough envelope.
 *
 * tmux drops DCS strings at 1 MiB (`INPUT_BUF_DEFAULT_SIZE = 1048576` in tmux/input.c), while
 * each separate passthrough envelope triggers `tty_reset()` and toggles mouse reporting OFF/ON
 * on the outer terminal (causing synchronous main-thread joins in iTerm2 and cursor-shape floods
 * in Ghostty). Packing consecutive 4096-byte Kitty APC chunks into <=768 KiB envelopes keeps
 * every chunk spec-compliant and safely below tmux's 1 MiB limit while reducing a typical image
 * upload from 100+ passthrough envelopes to 1.
 */
export const MAX_TMUX_PASSTHROUGH_BYTES = 768 * 1024;
const TMUX_PASSTHROUGH_PREFIX = "tmux;";

function wrapTmuxPassthrough(rawCommands: readonly string[], maxBytes = MAX_TMUX_PASSTHROUGH_BYTES): string {
	if (rawCommands.length === 0) {
		return "";
	}
	const envelopes: string[] = [];
	let batch = "";
	let batchBytes = TMUX_PASSTHROUGH_PREFIX.length;
	for (const raw of rawCommands) {
		const escaped = raw.replaceAll("\x1b", "\x1b\x1b");
		if (batch.length > 0 && batchBytes + escaped.length > maxBytes) {
			envelopes.push(`\x1bP${TMUX_PASSTHROUGH_PREFIX}${batch}\x1b\\`);
			batch = escaped;
			batchBytes = TMUX_PASSTHROUGH_PREFIX.length + escaped.length;
		} else {
			batch += escaped;
			batchBytes += escaped.length;
		}
	}
	if (batch.length > 0) {
		envelopes.push(`\x1bP${TMUX_PASSTHROUGH_PREFIX}${batch}\x1b\\`);
	}
	return envelopes.join("");
}

function kittyCommand(command: string, tmuxPassthrough: boolean): string {
	const apc = `\x1b_G${command}\x1b\\`;
	return tmuxPassthrough ? wrapTmuxPassthrough([apc]) : apc;
}

/**
 * Kitty sends base64 in chunks of at most 4096 bytes. Repeat `q=` on continuation chunks per the
 * Kitty graphics spec so terminals that evaluate verbosity per chunk (e.g. iTerm2) do not emit
 * `\x1b_Gi=0;OK\x1b\\` on the final `m=0` chunk.
 */
export function encodeKittyChunks(base64: string, controls: string, tmuxPassthrough: boolean): string {
	if (base64.length <= 4096) {
		return kittyCommand(`${controls};${base64}`, tmuxPassthrough);
	}
	const quietMatch = /(?:^|,)(q=[12])(?:,|$)/.exec(controls);
	const continuationPrefix = quietMatch ? `${quietMatch[1]},` : "";
	const chunks: string[] = [];
	for (let i = 0; i < base64.length; i += 4096) {
		const more = i + 4096 < base64.length ? 1 : 0;
		chunks.push(`\x1b_G${i === 0 ? `${controls},` : continuationPrefix}m=${more};${base64.slice(i, i + 4096)}\x1b\\`);
	}
	return tmuxPassthrough ? wrapTmuxPassthrough(chunks) : chunks.join("");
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
	return deleteKittyUnicodeImages([imageId], tmuxPassthrough);
}

export function deleteKittyUnicodeImages(imageIds: Iterable<number>, tmuxPassthrough: boolean): string {
	const commands: string[] = [];
	for (const imageId of imageIds) {
		commands.push(`\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`);
	}
	return tmuxPassthrough ? wrapTmuxPassthrough(commands) : commands.join("");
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
	/** Retained for deferred persistence and re-persistence if kittyDiskCache evicts the .kimg file. */
	cache?: KittyImageCacheInput;
	/** Last dedupKey written for this upload; compared against cachedKittyGrids on visible frames. */
	persistedCacheKey?: string;
}

interface KittyImageCacheInput {
	base64Png: string;
	columns: number;
	rows: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const cachedKittyGrids = new Map<number, string>();

const kittyDiskCache = new BoundedDiskCache({
	subdir: "kitty-images",
	extension: ".kimg",
	onEvict(name, directory) {
		if (!name.endsWith(".kimg")) {
			return;
		}
		const imageId = Number(name.slice(0, -5));
		const cached = cachedKittyGrids.get(imageId);
		if (cached?.startsWith(`${directory}\0`) === true) {
			cachedKittyGrids.delete(imageId);
		}
	},
});

function persistKittyImageCacheEntry(
	imageId: number,
	{ base64Png, columns, rows }: KittyImageCacheInput,
	onFailure?: () => void,
): { dedupKey?: string; flushed: Promise<void> } {
	if (!Number.isInteger(imageId) || imageId < 1 || imageId > 0x7fffffff) {
		return { flushed: kittyDiskCache.flush() };
	}
	const truncatedColumns = Math.trunc(columns);
	const truncatedRows = Math.trunc(rows);
	const cols = Math.max(
		1,
		Math.min(
			KITTY_PLACEHOLDER_LIMIT,
			Number.isFinite(truncatedColumns) && truncatedColumns > 0 ? truncatedColumns : 1,
		),
	);
	const height = Math.max(
		1,
		Math.min(KITTY_PLACEHOLDER_LIMIT, Number.isFinite(truncatedRows) && truncatedRows > 0 ? truncatedRows : 1),
	);
	const png = Buffer.from(base64Png, "base64");
	if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
		return { flushed: kittyDiskCache.flush() };
	}
	const digest = createHash("sha256").update(png).digest("base64url");
	const directory = kittyDiskCache.directory();
	const dedupKey = `${directory}\0${cols}x${height}\0${digest}`;
	if (cachedKittyGrids.get(imageId) === dedupKey) {
		return { dedupKey, flushed: kittyDiskCache.flush() };
	}

	// PocketMux's .kimg file: PMKI, uint16BE columns, uint16BE rows, then the raw PNG.
	const header = Buffer.alloc(8);
	header.write("PMKI");
	header.writeUInt16BE(cols, 4);
	header.writeUInt16BE(height, 6);

	cachedKittyGrids.set(imageId, dedupKey);
	const written = kittyDiskCache.write(String(imageId), [header, png]);
	const flushed = written.then((ok) => {
		if (!ok) {
			if (cachedKittyGrids.get(imageId) === dedupKey) {
				cachedKittyGrids.delete(imageId);
			}
			onFailure?.();
		}
		return kittyDiskCache.flush();
	});
	return { dedupKey, flushed };
}

/** Persist a placeholder image for late-attaching PocketMux clients. Cache failures never affect rendering. */
export function persistKittyImageCache(imageId: number, input: KittyImageCacheInput): Promise<void> {
	return persistKittyImageCacheEntry(imageId, input).flushed;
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
	if (cache) {
		if (persistNow) {
			const { dedupKey } = persistKittyImageCacheEntry(imageId, cache, () => {
				upload.cache = undefined;
			});
			if (dedupKey !== undefined && dedupKey !== "") {
				upload.cache = cache;
				upload.persistedCacheKey = dedupKey;
			}
		} else {
			upload.cache = cache;
		}
	}
	const previous = uploads.get(imageId);
	if (previous) {
		cleanup.unregister(previous);
	} // An older owner may have used the same ID.
	ownedUploads.set(owner, upload);
	const ref = new WeakRef(upload);
	uploads.set(imageId, ref);
	cleanup.register(upload, imageId, ref);
}

// Repeated frames usually have the same visible placeholder rows. Match the visible-width cache's bound.
const placeholderRowIds = new LRUCache<string, readonly number[]>({ max: 512 });

function parseSgrForegroundRgb(params: string, current: number): number {
	let rgb = current;
	const parts = params.split(";");
	for (let i = 0; i < parts.length; i++) {
		const code = Number(parts[i]);
		if (code === 0 || code === 39 || (code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
			rgb = 0;
		}
		if (code !== 38 && code !== 48 && code !== 58) {
			continue;
		}
		if (parts[i + 1] === "2") {
			if (code === 38) {
				rgb = Number(parts[i + 2]) * 65536 + Number(parts[i + 3]) * 256 + Number(parts[i + 4]);
			}
			i += 4;
		} else if (parts[i + 1] === "5") {
			if (code === 38) {
				rgb = 0;
			}
			i += 2;
		}
	}
	return rgb;
}

function getPlaceholderImageIds(line: string): readonly number[] {
	const cached = placeholderRowIds.get(line);
	if (cached) {
		return cached;
	}
	const ids: number[] = [];
	let rgb = 0;
	// Slicing can combine the RGB foreground with other SGR attributes. Read it from the
	// active style, and inspect only the first cell of each identically styled run.
	for (const match of line.matchAll(/\x1b\[([\d;]*)m|(?:\u{10eeee}\p{M}\p{M}(\p{M})?)(?:\u{10eeee}\p{M}{2,3})*/gu)) {
		if (match[0].startsWith("\x1b[")) {
			rgb = parseSgrForegroundRgb(match[1], rgb);
		} else {
			const groups: readonly (string | undefined)[] = match;
			const highByte = groups[2] === undefined ? 0 : DIACRITICS.indexOf(groups[2]);
			if (highByte !== -1) {
				ids.push(rgb + highByte * 0x1000000);
			}
		}
	}
	placeholderRowIds.set(line, ids);
	return ids;
}

function persistUploadIfNeeded(
	id: number,
	cache: KittyImageCacheInput | undefined,
	persistedCacheKey: string | undefined,
	onFailure: () => void,
): { clear: boolean; persistedCacheKey?: string } {
	if (!cache) {
		return { clear: false };
	}
	if (persistedCacheKey !== undefined && persistedCacheKey !== "" && cachedKittyGrids.get(id) === persistedCacheKey) {
		return { clear: false, persistedCacheKey };
	}
	const { dedupKey } = persistKittyImageCacheEntry(id, cache, onFailure);
	if (dedupKey !== undefined && dedupKey !== "") {
		return { clear: false, persistedCacheKey: dedupKey };
	}
	return { clear: true };
}

function uploadVisibleImage(id: number, uploaded: Map<number, CachedKittyImage>, retryIds?: Set<number>): string {
	const upload = uploads.get(id)?.deref();
	if (!upload) {
		return "";
	}
	let payload = "";
	if (retryIds?.delete(id) === true || uploaded.get(id) !== upload.cacheEntry) {
		payload = upload.build();
		upload.cacheEntry.transmissionBytes = payload.length;
	}
	const persisted = persistUploadIfNeeded(id, upload.cache, upload.persistedCacheKey, () => {
		upload.cache = undefined;
	});
	if (persisted.clear) {
		upload.cache = undefined;
	} else if (persisted.persistedCacheKey !== undefined) {
		upload.persistedCacheKey = persisted.persistedCacheKey;
	}
	uploaded.delete(id);
	uploaded.set(id, upload.cacheEntry);
	return payload;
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
		if (!line.includes(PLACEHOLDER)) {
			continue;
		}
		for (const id of getPlaceholderImageIds(line)) {
			if (visible.has(id)) {
				continue;
			}
			visible.add(id);
			sequence += uploadVisibleImage(id, uploaded, retryIds);
		}
	}
	return sequence;
}
