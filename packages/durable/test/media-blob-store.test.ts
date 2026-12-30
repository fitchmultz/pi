import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	detectMediaMime,
	externalizeContent,
	isStoredMedia,
	MemoryStorage,
	materializeContent,
	mediaReader,
	type PersistedContent,
} from "../src/index.ts";
import { CorruptMediaError } from "../src/media/store.ts";
import { toBase64 } from "../src/tools/image-processor.ts";
import { encode, initPhoton } from "./image-fixtures.ts";

const pdf = new TextEncoder().encode("%PDF-1.4\n");

describe("media projection", () => {
	it("reads only the root PDF page count through nested resource dictionaries", async () => {
		const { media } = new MemoryStorage();
		const data = btoa(`%PDF-1.7
2 0 obj
<< /Type /Pages /Resources << /Font << /F1 6 0 R >> /Count 99 >> /Kids [3 0 R 4 0 R] /Count 2 >>
endobj
3 0 obj << /Type /Pages /Parent 2 0 R /Kids [5 0 R] /Count 1 >> endobj
%%EOF`);
		const parts = await externalizeContent(
			[{ type: "document", mimeType: "application/pdf", filename: "report.pdf", data }],
			media,
		);
		expect(parts).toMatchObject([{ type: "document", pageCount: 2 }]);
	});

	it("leaves indirect PDF Count references unknown instead of treating the object number as pages", async () => {
		const { media } = new MemoryStorage();
		const data = btoa(`%PDF-1.7
2 0 obj
<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 123 0 R >>
endobj
123 0 obj
2
endobj
%%EOF`);
		const parts = await externalizeContent(
			[{ type: "document", mimeType: "application/pdf", filename: "indirect.pdf", data }],
			media,
		);
		const [part] = parts;
		if (part.type !== "document") {
			throw new Error("Expected document part");
		}
		expect(part.pageCount).toBeUndefined();
	});

	it("preserves recording filenames on stored parts, descriptors, and small inline audio", async () => {
		const { media } = new MemoryStorage();
		const wav = Buffer.alloc(40_000);
		wav.write("RIFF1234WAVE");
		const video = box("ftyp", Buffer.from("isom"), new Uint8Array(4));
		const parts = await externalizeContent(
			[
				{ type: "audio", mimeType: "audio/wav", filename: "memo.wav", data: toBase64(wav) },
				{ type: "video", mimeType: "video/mp4", filename: "trip.mp4", data: toBase64(video) },
				{ type: "audio", mimeType: "audio/wav", filename: "ping.wav", data: toBase64(wav.subarray(0, 1024)) },
			],
			media,
		);
		const stored = parts.filter(isStoredMedia);
		expect(stored).toHaveLength(2);
		for (const part of stored) {
			if (part.type !== "audio" && part.type !== "video") {
				throw new Error("Expected a recording");
			}
			expect((await media.stat(part.blobRef))?.filename).toBe(part.filename);
		}
		expect(parts).toMatchObject([{ filename: "memo.wav" }, { filename: "trip.mp4" }, { filename: "ping.wav" }]);
	});
	it("renews the grace period on a stale deduplicated object", async () => {
		const { media } = new MemoryStorage();
		const clock = vi.spyOn(Date, "now");
		const info = { mimeType: "application/pdf" };
		const { ref, createdAt } = await media.put(pdf, info);
		clock.mockReturnValue(createdAt + 24 * 60 * 60 * 1000);
		expect((await media.put(pdf, info)).ref).toBe(ref);
		expect(await media.gc()).toBe(0);
		expect(await media.gc({ olderThanMs: 0 })).toBe(1);
	});
	it("leaves declared non-media to the file writer unless the actual bytes contradict it", async () => {
		expect(await detectMediaMime(mediaReader(Buffer.from("plain")), "text/plain")).toBeUndefined();
		expect(await detectMediaMime(mediaReader(Uint8Array.of(31, 139)), "application/gzip")).toBeUndefined();
		await expect(detectMediaMime(mediaReader(pdf), "text/plain")).rejects.toThrow("application/pdf");
	});
	it("does not classify an ordinary ZIP with a word directory as OOXML", async () => {
		const name = Buffer.from("word/notes.txt");
		const local = Buffer.from([80, 75, 3, 4]);
		const record = Buffer.alloc(46);
		record.writeUInt32LE(0x02014b50);
		record.writeUInt16LE(name.length, 28);
		const end = Buffer.alloc(22);
		end.writeUInt32LE(0x06054b50);
		end.writeUInt16LE(1, 10);
		end.writeUInt32LE(record.length + name.length, 12);
		end.writeUInt32LE(local.length, 16);
		expect(await detectMediaMime(mediaReader(Buffer.concat([local, record, name, end])))).toBe("application/zip");
	});
	it("preserves attachment metadata and renders deterministic missing or corrupt references", async () => {
		const { media } = new MemoryStorage();
		const original = {
			type: "document",
			mimeType: "application/pdf",
			filename: "report.pdf",
			pageCount: 7,
			options: { startPage: 4 },
			data: toBase64(pdf),
		} as const;
		const stored = await externalizeContent([original], media);
		const sha256 = createHash("sha256").update(pdf).digest("hex");
		const ref = `sha256-${sha256}` as const;
		expect(stored).toEqual([
			{
				type: "document",
				mimeType: original.mimeType,
				filename: original.filename,
				pageCount: 7,
				options: original.options,
				blobRef: ref,
				sha256,
				size: pdf.length,
			},
		]);
		expect(await materializeContent(stored, media)).toEqual([original]);
		vi.spyOn(media, "read").mockRejectedValueOnce(new CorruptMediaError(ref));
		expect(await materializeContent(stored, media)).toEqual([
			{ type: "text", text: `[Document unavailable: corrupt blob ${ref}]` },
		]);
		await media.gc({ olderThanMs: 0 });
		expect(await materializeContent(stored, media)).toEqual([
			{ type: "text", text: `[Document unavailable: missing blob ${ref}]` },
		]);
	});

	it("keeps provider URIs, rejects local files, and never rewrites a committed part", async () => {
		const { media } = new MemoryStorage();
		const source = { kind: "uri", uri: "https://files.example/video" } as const;
		const parts: PersistedContent[] = [
			{ type: "document", filename: "report.pdf", mimeType: "application/pdf", source },
			{ type: "video", mimeType: "video/mp4", source },
		];
		const stored = await externalizeContent(parts, media);
		expect(stored).toEqual(parts);
		expect(await materializeContent(stored, media)).toEqual(parts);
		await expect(
			externalizeContent(
				[{ type: "video", mimeType: "video/mp4", source: { kind: "file", path: "local", size: 3, mtimeMs: 0 } }],
				media,
			),
		).rejects.toThrow("local media");
	});

	it("ties MIME to immutable chunks even if a remote reader changes bytes between passes", async () => {
		const { media } = new MemoryStorage();
		let read = 0;
		const changing = { size: pdf.length, read: async () => (++read === 1 ? pdf : new Uint8Array(pdf.length)) };
		await expect(media.putReader(changing, pdf.length, { mimeType: "application/pdf" })).rejects.toThrow("changed");
		expect(await media.gc({ olderThanMs: 0 })).toBe(0);
	});

	it("keeps small audio inline, streams larger audio, and returns detached bytes", async () => {
		const { media } = new MemoryStorage();
		const bytes = new Uint8Array(32769);
		bytes.set(new TextEncoder().encode("RIFF1234WAVE"));
		const content = await externalizeContent(
			[32768, 32769].map((size) => ({
				type: "audio",
				mimeType: "audio/wav",
				durationSec: 1,
				data: toBase64(bytes.subarray(0, size)),
			})),
			media,
		);
		expect(content[0]).toHaveProperty("data");
		const large = content.find(isStoredMedia);
		if (!large) {
			throw new Error("Missing external audio");
		}
		expect(large).toMatchObject({ size: 32769, durationSec: 1 });
		const result = await media.read(large.blobRef);
		result?.fill(0);
		bytes.fill(0);
		expect((await media.verify(large.blobRef)).kind).toBe("present");
	});

	it("computes image dimensions from sniffed MIME type when declared MIME is an alias or octet-stream", async () => {
		initPhoton();
		const { media } = new MemoryStorage();
		const jpegBytes = encode(20, 14, "jpeg");
		const pngBytes = encode(18, 10, "png");
		const stored = await externalizeContent(
			[
				{ type: "image", mimeType: "image/jpg", data: toBase64(jpegBytes) },
				{ type: "image", mimeType: "application/octet-stream", data: toBase64(pngBytes) },
			],
			media,
			true,
		);
		expect(stored[0]).toMatchObject({ type: "image", mimeType: "image/jpeg", width: 20, height: 14 });
		expect(stored[1]).toMatchObject({ type: "image", mimeType: "image/png", width: 18, height: 10 });
	});

	it("invokes onProgress across initial publish and dedup verification of an existing multi-chunk blob", async () => {
		const { media } = new MemoryStorage();
		// 600 KiB spans 3 chunks (256 KiB each) in MemoryMediaStore.
		const payload = new Uint8Array(600 * 1024);
		payload.set(pdf);
		let firstTicks = 0;
		const first = await media.putReader(mediaReader(payload), payload.length, {
			mimeType: "application/pdf",
			onProgress: () => {
				firstTicks += 1;
			},
		});
		// 3 Pass-1 chunks + detectMediaMime + pre-publish + 3 Pass-2 chunks + post-publish.
		expect(firstTicks).toBeGreaterThanOrEqual(8);

		// Second upload of identical bytes hits dedup verification without publishing; verify() must still report per-chunk progress.
		let dedupReaderReads = 0;
		let dedupTicks = 0;
		let ticksAfterSourceReads = 0;
		const reader = {
			size: payload.length,
			read: async (offset: number, length: number) => {
				dedupReaderReads += 1;
				return payload.subarray(offset, offset + length);
			},
		};
		const second = await media.putReader(reader, payload.length, {
			mimeType: "application/pdf",
			onProgress: () => {
				dedupTicks += 1;
				// After Pass 1 (3 chunks) + detectMediaMime (1 cached chunk read), further ticks come from verify().
				if (dedupReaderReads >= 3) {
					ticksAfterSourceReads += 1;
				}
			},
		});
		expect(second.ref).toBe(first.ref);
		// Pass 1 (3 chunks) + detectMediaMime (1) + dedup verify (3 chunks) => >= 7 ticks total, >= 3 from verify().
		expect(dedupTicks).toBeGreaterThanOrEqual(7);
		expect(ticksAfterSourceReads).toBeGreaterThanOrEqual(4);
	});
});

function box(name: string, ...parts: Uint8Array[]): Uint8Array {
	const size = parts.reduce((bytes, part) => bytes + part.length, 8);
	const data = new Uint8Array(size);
	new DataView(data.buffer).setUint32(0, size);
	data.set(new TextEncoder().encode(name), 4);
	let at = 8;
	for (const part of parts) {
		data.set(part, at);
		at += part.length;
	}
	return data;
}

function track(kind: string) {
	return box("trak", box("mdia", box("hdlr", new Uint8Array(8), new TextEncoder().encode(kind))));
}

describe("container tracks", () => {
	it.each(["hevc", "hevx", "msf1", "jp2 ", "jxl "])("does not treat %s files as MP4", async (brand) => {
		const header = box("ftyp", Buffer.from(brand), new Uint8Array(4));
		expect(await detectMediaMime(mediaReader(header))).toBeUndefined();
	});
	it("checks M4V and unfamiliar brands for actual tracks", async () => {
		const file = (brand: string, handler: string) =>
			mediaReader(Buffer.concat([box("ftyp", Buffer.from(brand), new Uint8Array(4)), box("moov", track(handler))]));
		expect(await detectMediaMime(file("M4V ", "soun"))).toBe("audio/mp4");
		expect(await detectMediaMime(file("M4V ", "vide"))).toBe("video/mp4");
		expect(await detectMediaMime(file("3gp5", "vide"))).toBe("video/3gpp");
		expect(await detectMediaMime(file("3gp6", "soun"))).toBe("video/3gpp");
		expect(await detectMediaMime(file("test", "vide"))).toBe("video/mp4");
		expect(await detectMediaMime(file("heif", "vide"))).toBeUndefined();
	});
	it("reads a late EBML DocType, skips Void contents, and rejects unrelated EBML", async () => {
		const file = (type: string) => {
			const header = Buffer.concat([
				Buffer.from([0xec, 0x44, 0]),
				Buffer.alloc(1024, "webm"),
				Buffer.from([0x42, 0x82, 0x80 + type.length]),
				Buffer.from(type),
			]);
			return mediaReader(
				Buffer.concat([
					Buffer.from([26, 69, 223, 163, 0x40 | (header.length >> 8), header.length & 255]),
					header,
					Buffer.from([24, 83, 128, 103, 255, 22, 84, 174, 107, 133, 174, 131, 131, 129, 1]),
				]),
			);
		};
		const mkv = file("matroska");
		const ranges = vi.spyOn(mkv, "read");
		expect(await detectMediaMime(mkv)).toBe("video/x-matroska");
		expect(ranges.mock.calls.every(([, length]) => length <= 512)).toBe(true);
		expect(await detectMediaMime(file("other"))).toBeUndefined();
		expect(await detectMediaMime(mediaReader(Buffer.from([26, 69, 223, 163, 128])))).toBeUndefined();
	});
	it("distinguishes timed text from video tracks", async () => {
		const bytes = Buffer.concat([
			box("ftyp", Buffer.from("isom"), new Uint8Array(4)),
			box("moov", track("soun"), track("text"), track("sbtl")),
		]);
		expect(await detectMediaMime(mediaReader(bytes))).toBe("audio/mp4");
	});
	it("seeks past a large ID3 tag to distinguish ADTS from Layer III and reject truncated streams", async () => {
		const tag = Buffer.alloc(1034);
		tag.set([73, 68, 51, 4, 0, 0, 0, 0, 8, 0]);
		const aac = Buffer.from([255, 241, 80, 128, 0, 255, 252]);
		const mp3 = Buffer.alloc(417);
		mp3.set([255, 251, 144, 0]);
		expect(await detectMediaMime(mediaReader(Buffer.concat([tag, aac])))).toBe("audio/aac");
		expect(await detectMediaMime(mediaReader(Buffer.concat([tag, mp3])))).toBe("audio/mpeg");
		expect(await detectMediaMime(mediaReader(tag))).toBeUndefined();
		expect(await detectMediaMime(mediaReader(Buffer.concat([tag, Buffer.alloc(32)])))).toBeUndefined();
	});
	it("skips mdat to locate mixed audio/video tracks, even with an audio brand", async () => {
		for (const brand of ["isom", "M4A ", "M4B "]) {
			const first = box("ftyp", new TextEncoder().encode(brand), new Uint8Array(4));
			const payload = box("mdat", new Uint8Array(1024 * 1024));
			const file = Buffer.concat([first, payload, box("moov", track("soun"), track("vide"))]);
			const reader = mediaReader(file);
			const spy = vi.spyOn(reader, "read");
			await expect(detectMediaMime(reader, "audio/mp4")).rejects.toThrow("video/mp4");
			expect(
				spy.mock.calls.every(([at, size]) => size <= 512 && (at < 32 || at >= first.length + payload.length)),
			).toBe(true);
			expect(await detectMediaMime(mediaReader(Buffer.concat([first, payload, box("moov", track("soun"))])))).toBe(
				"audio/mp4",
			);
		}
	});

	it("reads WebM tracks after padding instead of trusting a declaration", async () => {
		const file = (type: number) =>
			Uint8Array.from([
				26,
				69,
				223,
				163,
				135,
				66,
				130,
				132,
				119,
				101,
				98,
				109,
				24,
				83,
				128,
				103,
				255,
				236,
				68,
				0,
				...new Uint8Array(1024),
				22,
				84,
				174,
				107,
				133,
				174,
				131,
				131,
				129,
				type,
			]);
		await expect(detectMediaMime(mediaReader(file(1)), "audio/webm")).rejects.toThrow("video/webm");
		expect(await detectMediaMime(mediaReader(file(2)))).toBe("audio/webm");
	});

	it("rejects Theora after an audio BOS stream, and avoids text header false positives", async () => {
		function page(codec: string) {
			const data = Buffer.from(codec, "latin1");
			return Buffer.concat([Buffer.from("OggS\x00\x02"), Buffer.alloc(20), Buffer.from([1, data.length]), data]);
		}
		const audio = page("OpusHead");
		expect(await detectMediaMime(mediaReader(audio))).toBe("audio/ogg");
		expect(await detectMediaMime(mediaReader(Buffer.concat([audio, page("\x80theora")])))).toBeUndefined();
		for (const text of ["BM25 search ranking notes", "ID3 metadata", "OggS"]) {
			expect(await detectMediaMime(mediaReader(Buffer.from(text)))).toBeUndefined();
		}
	});
});
