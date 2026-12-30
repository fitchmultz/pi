// The `file` mention type's worker side (`file-expansion.ts`, ERNDL-710) over a real environment on a folder of the
// case's own (Durable's `NodeExecutionEnv`, as This device's tools read): readable on the conversation's tools'
// machine while they have an environment; on another machine through the agents' environment there (`envAt` at the
// path's folder), its block saying it lives elsewhere and how to move there; on a machine the agents may not work on,
// or with no machine at all, unavailable with no path and no content, saying why; a text file whole, or its start within the budget's bytes and lines,
// never part of a character, saying where it stopped and how to read on; a folder's entries, folders first, at most
// `FOLDER_NAMES`, saying how many more; an image as one image block of its type, told by its bytes (not its name); a
// binary file only by its size; a link resolved first (to a folder: the folder; to a file: the file, its size); a
// conversation that moved read where it was when asked; a path the machine doesn't find fails with a fixed reason.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT, type Ctx, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { LocationInput } from "@earendil-works/pi-roam/v1/harness";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import {
	isStoredMedia,
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobStore,
	type MediaKind,
	MemoryStorage,
	NodeExecutionEnv,
} from "@earendil-works/pi-roam/v1/worker";
import type { SessionObjects } from "@earendil-works/pi-roam/v1/worker/harness";
import type { Budget, ExpandAt, Expanded, MediaSlot } from "@earendil-works/pi-roam/v1/worker/mentions";
import { ELSEWHERE, FILE_EXPANDER, FOLDER_NAMES, NO_MACHINE, NO_WORK } from "../file-expansion.ts";

/** The expander's call scope: only its context is read (the environment's calls). */
const ctx = BACKGROUND_CONTEXT as Ctx<PiRoamPrincipal>;

const MACHINE = ids.thing("m1") as MachineId;
const OTHER = ids.thing("m2") as MachineId;

/** A mention's budget as the plugin gives one read mention. */
const BUDGET: Budget = { bytes: 50 * 1024, lines: 2_000, images: 1 };

/** A 1x1 PNG. */
const PIXEL = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);

let dir: string;

beforeEach(async () => {
	dir = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-file-mention-")));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

/**
 * Where the expander reads: the conversation's tools on `MACHINE` in the case's folder, or none (`tools: false`); the
 * agents' environment on each machine of `work` (each location asked recorded in `asked`).
 */
function at(
	options: {
		readonly tools?: boolean;
		readonly work?: readonly MachineId[];
		readonly media?: MediaBlobStore;
		readonly reserveMedia?: (kind: MediaKind) => Promise<MediaSlot | undefined>;
		readonly touch?: () => void;
	} = {},
): ExpandAt & {
	readonly asked: LocationInput[];
} {
	const { tools = true, work = [MACHINE], media, reserveMedia, touch } = options;
	const asked: LocationInput[] = [];
	return {
		// The file type reads nothing of the session's objects.
		objects: undefined as unknown as ExpandAt["objects"],
		conversation: ROOT_CONVERSATION,
		...(media === undefined ? {} : { media }),
		...(reserveMedia === undefined ? {} : { reserveMedia }),
		...(touch === undefined ? {} : { touch }),
		tools: async () =>
			tools
				? { location: { machine: MACHINE, folder: ids.folder(dir) }, env: new NodeExecutionEnv({ cwd: dir }) }
				: undefined,
		envAt: async (location) => {
			asked.push(location);
			return work.includes(location.machine) ? new NodeExecutionEnv({ cwd: location.folder }) : undefined;
		},
		asked,
	};
}

/** Minimal uncompressed ZIP archive with `entryNames` for portable Office/ZIP central-directory sniffing tests. */
function zipWithEntries(entryNames: readonly string[], body = "<doc/>"): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	const bodyBytes = Buffer.from(body, "utf8");
	for (const entryName of entryNames) {
		const nameBytes = Buffer.from(entryName, "utf8");
		const local = Buffer.alloc(30 + nameBytes.length + bodyBytes.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(nameBytes.length, 26);
		nameBytes.copy(local, 30);
		bodyBytes.copy(local, 30 + nameBytes.length);
		locals.push(local);

		const central = Buffer.alloc(46 + nameBytes.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt32LE(bodyBytes.length, 20);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt32LE(offset, 42);
		nameBytes.copy(central, 46);
		centrals.push(central);
		offset += local.length;
	}
	const centralBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entryNames.length, 10);
	eocd.writeUInt32LE(centralBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, centralBuf, eocd]);
}

/** Minimal WAV buffer of `payloadBytes` trailing zeroes. */
function wavBytes(payloadBytes = 16): Buffer {
	const out = Buffer.alloc(12 + payloadBytes);
	out.write("RIFF", 0, "latin1");
	out.writeUInt32LE(4 + payloadBytes, 4);
	out.write("WAVE", 8, "latin1");
	return out;
}

/** Minimal MP4 ftyp header with brand `brand`. */
function ftypBytes(brand: string): Buffer {
	const out = Buffer.alloc(20);
	out.writeUInt32BE(20, 0);
	out.write("ftyp", 4, "latin1");
	out.write(brand.padEnd(4, " ").slice(0, 4), 8, "latin1");
	out.write(brand.padEnd(4, " ").slice(0, 4), 16, "latin1");
	return out;
}

/** `path`'s expansion on `machine` within `budget`. */
const expand = (path: string, budget = BUDGET, machine = MACHINE) =>
	FILE_EXPANDER.expand({ machine, path }, at(), budget, ctx);

/** An expansion's text blocks. */
const texts = (expanded: Expanded) =>
	expanded.kind === "expanded" ? expanded.content.flatMap((block) => (block.type === "text" ? [block.text] : [])) : [];

describe("who may read a file mention", () => {
	it("is the conversation's tools on its machine; one the agents may not work on, or none, is unavailable with why", async () => {
		await writeFile(join(dir, "a.txt"), "secret words");
		const subject = { machine: MACHINE, path: join(dir, "a.txt") };
		assert.deepEqual(await FILE_EXPANDER.available(subject, at(), ctx), { kind: "readable" });
		assert.deepEqual(
			await FILE_EXPANDER.available({ ...subject, machine: OTHER }, at(), ctx),
			{ kind: "unavailable" },
			"m2's mention unreadable",
		);
		const nowhere = at({ tools: false, work: [] });
		assert.deepEqual(await FILE_EXPANDER.available(subject, nowhere, ctx), { kind: "unavailable" });
		assert.deepEqual(
			await expand(join(dir, "a.txt"), BUDGET, OTHER),
			{ kind: "unavailable", reason: NO_WORK },
			"m2's file stays unread",
		);
		assert.deepEqual(
			await FILE_EXPANDER.expand(subject, nowhere, BUDGET, ctx),
			{ kind: "unavailable", reason: NO_MACHINE },
			"without tools: no machine to read with",
		);
	});
});

describe("a file on another machine", () => {
	it("the agents work on is read through their environment there, its block saying how to move there", async () => {
		await writeFile(join(dir, "a.txt"), "words there");
		const there = at({ work: [MACHINE, OTHER] });
		const subject = { machine: OTHER, path: join(dir, "a.txt") };
		assert.deepEqual(await FILE_EXPANDER.available(subject, there, ctx), { kind: "readable" });
		assert.deepEqual(
			await FILE_EXPANDER.expand(subject, there, BUDGET, ctx),
			{
				kind: "expanded",
				attributes: [["note", ELSEWHERE]],
				content: [{ type: "text", text: "words there" }],
			},
			"the block says it lives elsewhere",
		);
		assert.deepEqual(there.asked.at(-1), { machine: OTHER, folder: dir }, "asked at the path's folder");
		assert.match(ELSEWHERE, /pi__sessions__session__configure/, "names the tool that moves the location");
	});

	it("is read through the agents' environment when the conversation has no tools", async () => {
		await writeFile(join(dir, "a.txt"), "words");
		const subject = { machine: MACHINE, path: join(dir, "a.txt") };
		const expanded = await FILE_EXPANDER.expand(subject, at({ tools: false }), BUDGET, ctx);
		assert.deepEqual(texts(expanded), ["words"]);
		assert.deepEqual(expanded.kind === "expanded" ? expanded.attributes.at(-1) : undefined, ["note", ELSEWHERE]);
	});
});

describe("a text file", () => {
	it("is read whole within the budget, its machine and path its ids", async () => {
		await writeFile(join(dir, "deploy.md"), "# Deploy\nstep one\n");
		const subject = { machine: MACHINE, path: join(dir, "deploy.md") };
		assert.deepEqual(FILE_EXPANDER.ids(subject), [
			["machine", MACHINE],
			["path", join(dir, "deploy.md")],
		]);
		const expanded = await expand(join(dir, "deploy.md"));
		assert.deepEqual(expanded, {
			kind: "expanded",
			attributes: [],
			content: [{ type: "text", text: "# Deploy\nstep one\n" }],
		});
	});

	it("past the budget's lines or bytes, is its start, saying where it stopped and how to read on", async () => {
		await writeFile(join(dir, "long.txt"), Array.from({ length: 10 }, (_, n) => `line ${n + 1}`).join("\n"));
		const byLines = await expand(join(dir, "long.txt"), { ...BUDGET, lines: 3 });
		assert.deepEqual(texts(byLines), ["line 1\nline 2\nline 3"]);
		assert.match(byLines.kind === "expanded" ? (byLines.cut ?? "") : "", /after line 3; read the rest/);
		// "é" is two bytes: a budget of 3 bytes ends before it, never inside it.
		await writeFile(join(dir, "accent.txt"), "abéc");
		const byBytes = await expand(join(dir, "accent.txt"), { ...BUDGET, bytes: 3 });
		assert.deepEqual(texts(byBytes), ["ab"], "never part of a character");
		assert.ok(byBytes.kind === "expanded" && byBytes.cut !== undefined, "says it stopped");
	});

	it("that is an unsupported binary format gives a specific notice", async () => {
		await writeFile(join(dir, "blob.bin"), Buffer.from([1, 2, 0, 3]));
		const unknownBin = await expand(join(dir, "blob.bin"));
		assert.deepEqual(texts(unknownBin), []);
		assert.equal(
			unknownBin.kind === "expanded" ? unknownBin.cut : undefined,
			"unsupported binary format (4 bytes); not attached",
		);

		const cases: readonly [string, Buffer, string][] = [
			["module.wasm", Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), "application/wasm"],
			["archive.gz", Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]), "application/gzip"],
			["data.sqlite", Buffer.from("SQLite format 3\x00\x10\x00", "latin1"), "application/vnd.sqlite3"],
			["photo.heic", ftypBytes("heic"), "image/heic"],
			["app.elf", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), "ELF executable"],
			["universal.macho", Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02]), "Mach-O executable"],
			["Main.class", Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]), "Java class bytecode"],
		];
		for (const [name, payload, expectedFormat] of cases) {
			await writeFile(join(dir, name), payload);
			const expanded = await expand(join(dir, name));
			assert.deepEqual(texts(expanded), [], `${name} has no text blocks`);
			assert.equal(
				expanded.kind === "expanded" ? expanded.cut : undefined,
				`unsupported binary format (${expectedFormat}, ${payload.length} bytes); not attached`,
				`${name} names its unsupported format`,
			);
		}
	});
});

describe("a folder", () => {
	it("is its entries, folders first, by name, at most FOLDER_NAMES, saying how many more", async () => {
		await mkdir(join(dir, "src"));
		await writeFile(join(dir, "b.txt"), "");
		await writeFile(join(dir, "a.txt"), "");
		assert.deepEqual(texts(await expand(dir)), ["src/\na.txt\nb.txt"]);
		const big = join(dir, "big");
		await mkdir(big);
		for (let n = 0; n < FOLDER_NAMES + 5; n++) await writeFile(join(big, `f${String(n).padStart(3, "0")}`), "");
		const expanded = await expand(big);
		assert.equal(texts(expanded)[0]!.split("\n").length, FOLDER_NAMES);
		assert.match(expanded.kind === "expanded" ? (expanded.cut ?? "") : "", /^5 more entries/);
	});
});

describe("an image", () => {
	it("is one image block of its type", async () => {
		await writeFile(join(dir, "shot.png"), PIXEL);
		const expanded = await expand(join(dir, "shot.png"));
		assert.deepEqual(expanded.kind === "expanded" ? expanded.content : undefined, [
			{ type: "image", data: PIXEL.toString("base64"), mimeType: "image/png" },
		]);
		await writeFile(join(dir, "shot"), PIXEL);
		const extensionless = await expand(join(dir, "shot"));
		assert.deepEqual(
			extensionless.kind === "expanded" ? extensionless.content : undefined,
			[{ type: "image", data: PIXEL.toString("base64"), mimeType: "image/png" }],
			"the extensionless PNG read as an image",
		);
	});
});

describe("PDF, Office, audio, and video attachments", () => {
	it("expands PDF and Office documents cleanly with portable MIME sniffing and streams to MediaBlobStore", async () => {
		const media = new MemoryStorage().media;
		const pdf = Buffer.from(
			"%PDF-1.4\n2 0 obj\n<< /Count 2 /Kids [3 0 R 4 0 R] /Type/Pages >>\nendobj\n%%EOF\n",
			"latin1",
		);
		const docx = zipWithEntries(["[Content_Types].xml", "word/document.xml"]);
		const xlsx = zipWithEntries(["[Content_Types].xml", "xl/workbook.xml"]);
		const pptx = zipWithEntries(["[Content_Types].xml", "ppt/presentation.xml"]);
		const docs: readonly [string, Buffer, string][] = [
			["report.pdf", pdf, "application/pdf"],
			["spec.docx", docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
			["sheet.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
			["deck.pptx", pptx, "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
		];
		for (const [name, payload, mimeType] of docs) {
			const filePath = join(dir, name);
			await writeFile(filePath, payload);
			const expanded = await FILE_EXPANDER.expand({ machine: MACHINE, path: filePath }, at({ media }), BUDGET, ctx);
			assert.equal(expanded.kind, "expanded");
			assert.equal(expanded.content.length, 1);
			const [part] = expanded.content;
			assert.ok(part !== undefined && part.type === "document" && isStoredMedia(part));
			assert.equal(part.pageCount, mimeType === "application/pdf" ? 2 : undefined);
			assert.equal(part.filename, name);
			assert.equal(part.mimeType, mimeType);
			assert.equal(part.size, payload.length);
			const stored = await media.read(part.blobRef);
			assert.deepEqual(stored, new Uint8Array(payload));
		}
	});

	it("keeps small audio inline and streams large audio and video into MediaBlobStore", async () => {
		const media = new MemoryStorage().media;
		const smallWav = wavBytes(32);
		const largeWav = wavBytes(MEDIA_INLINE_MAX_BYTES + 1024);
		const mp4 = ftypBytes("isom");
		const phone = ftypBytes("3gp5");
		// EBML Header (DocType webm), then a Segment with a video TrackEntry.
		const webm = Buffer.from("1a45dfa3874282847765626d18538067ff1654ae6b85ae83838101", "hex");
		await writeFile(join(dir, "ping.wav"), smallWav);
		await writeFile(join(dir, "long.wav"), largeWav);
		await writeFile(join(dir, "clip.mp4"), mp4);
		await writeFile(join(dir, "phone.3gp"), phone);
		await writeFile(join(dir, "clip.webm"), webm);

		const inlineAudio = await FILE_EXPANDER.expand(
			{ machine: MACHINE, path: join(dir, "ping.wav") },
			at({ media }),
			BUDGET,
			ctx,
		);
		assert.equal(inlineAudio.kind, "expanded");
		assert.deepEqual(inlineAudio.content, [
			{ type: "audio", filename: "ping.wav", data: smallWav.toString("base64"), mimeType: "audio/wav" },
		]);

		const deferredAudio = await FILE_EXPANDER.expand(
			{ machine: MACHINE, path: join(dir, "long.wav") },
			at({ media }),
			BUDGET,
			ctx,
		);
		assert.equal(deferredAudio.kind, "expanded");
		const [audioPart] = deferredAudio.content;
		assert.ok(audioPart !== undefined && audioPart.type === "audio" && isStoredMedia(audioPart));
		assert.equal(audioPart.filename, "long.wav");
		assert.equal(audioPart.mimeType, "audio/wav");
		assert.equal(audioPart.size, largeWav.length);
		assert.equal((await media.stat(audioPart.blobRef))?.filename, "long.wav");
		assert.deepEqual(await media.read(audioPart.blobRef), new Uint8Array(largeWav));

		for (const [name, payload, mimeType] of [
			["clip.mp4", mp4, "video/mp4"],
			["phone.3gp", phone, "video/3gpp"],
			["clip.webm", webm, "video/webm"],
		] as const) {
			const expanded = await FILE_EXPANDER.expand(
				{ machine: MACHINE, path: join(dir, name) },
				at({ media }),
				BUDGET,
				ctx,
			);
			assert.equal(expanded.kind, "expanded");
			const [videoPart] = expanded.content;
			assert.ok(videoPart !== undefined && videoPart.type === "video" && isStoredMedia(videoPart));
			assert.equal(videoPart.filename, name);
			assert.equal(videoPart.mimeType, mimeType);
			assert.equal((await media.stat(videoPart.blobRef))?.filename, name);
			assert.deepEqual(await media.read(videoPart.blobRef), new Uint8Array(payload));
		}
	});

	it("reserves the attachment budget before calling putReader so the 5th media mention never transfers or stores a blob, and releases slots on failure", async () => {
		const backing = new MemoryStorage().media;
		let putReaderCalls = 0;
		let failNextPut = false;
		const spyMedia: MediaBlobStore = {
			put: (bytes, info) => backing.put(bytes, info),
			putReader: (reader, size, info) => {
				putReaderCalls += 1;
				if (failNextPut) {
					failNextPut = false;
					return Promise.reject(new Error("simulated transfer failure"));
				}
				return backing.putReader(reader, size, info);
			},
			stat: (ref) => backing.stat(ref),
			read: (ref, range) => backing.read(ref, range),
			readStream: (ref, range) => backing.readStream(ref, range),
			verify: (ref) => backing.verify(ref),
			claim: (refs, owner) => backing.claim(refs, owner),
			release: (owner) => backing.release(owner),
			refCount: (ref) => backing.refCount(ref),
			copyTo: (ref, target, owner) => backing.copyTo(ref, target, owner),
			gc: (options) => backing.gc(options),
		};
		let reserved = 0;
		let released = 0;
		const location = at({
			media: spyMedia,
			reserveMedia: async () => {
				if (reserved >= 4) return undefined;
				reserved += 1;
				let settled = false;
				return {
					keep: () => {
						settled = true;
					},
					release: () => {
						if (settled) return;
						settled = true;
						reserved -= 1;
						released += 1;
					},
				};
			},
		});
		// First transfer fails: slot must be released so the next 4 documents still fit.
		const failingPath = join(dir, "doc-fail.pdf");
		await writeFile(failingPath, Buffer.from("%PDF-1.4\n% failing\n%%EOF\n", "latin1"));
		failNextPut = true;
		await assert.rejects(
			FILE_EXPANDER.expand({ machine: MACHINE, path: failingPath }, location, BUDGET, ctx),
			/simulated transfer failure/,
		);
		assert.equal(released, 1, "failed putReader releases its reserved slot");
		assert.equal(reserved, 0, "no slot leaked after failed transfer");

		putReaderCalls = 0;
		const results: Expanded[] = [];
		for (let i = 1; i <= 5; i++) {
			const path = join(dir, `doc-${i}.pdf`);
			await writeFile(path, Buffer.from(`%PDF-1.4\n% doc ${i}\n%%EOF\n`, "latin1"));
			results.push(await FILE_EXPANDER.expand({ machine: MACHINE, path }, location, BUDGET, ctx));
		}
		assert.equal(putReaderCalls, 4, "5th media mention must not invoke putReader");
		for (let i = 0; i < 4; i++) {
			const result = results[i]!;
			assert.equal(result.kind, "expanded");
			assert.equal(result.content.length, 1);
			assert.equal(result.content[0]!.type, "document");
		}
		const fifth = results[4]!;
		assert.equal(fifth.kind, "expanded");
		assert.deepEqual(fifth.content, []);
		assert.match(fifth.cut ?? "", /past this message's attachment limit/);
	});

	it("calls ExpandAt.touch on chunk reads across both passes of media.putReader", async () => {
		const backing = new MemoryStorage().media;
		// 600 KiB spans 3 chunks (256 KiB each in MemoryMediaStore) across both Pass 1 (hash) and Pass 2 (publish).
		const payload = Buffer.concat([ftypBytes("qt  "), Buffer.alloc(600 * 1024, 0x2a)]);
		const filePath = join(dir, "recording.mov");
		await writeFile(filePath, payload);
		let touches = 0;
		let touchesBeforePut = 0;
		const spyMedia: MediaBlobStore = {
			...backing,
			put: (bytes, info) => backing.put(bytes, info),
			putReader: (reader, size, info) => {
				touchesBeforePut = touches;
				return backing.putReader(reader, size, info);
			},
			stat: (ref) => backing.stat(ref),
			read: (ref, range) => backing.read(ref, range),
			readStream: (ref, range) => backing.readStream(ref, range),
			verify: (ref) => backing.verify(ref),
			claim: (refs, owner) => backing.claim(refs, owner),
			release: (owner) => backing.release(owner),
			refCount: (ref) => backing.refCount(ref),
			copyTo: (ref, target, owner) => backing.copyTo(ref, target, owner),
			gc: (options) => backing.gc(options),
		};
		const expanded = await FILE_EXPANDER.expand(
			{ machine: MACHINE, path: filePath },
			at({
				media: spyMedia,
				touch: () => {
					touches += 1;
				},
			}),
			BUDGET,
			ctx,
		);
		assert.equal(expanded.kind, "expanded");
		const [videoPart] = expanded.content;
		assert.ok(videoPart !== undefined && videoPart.type === "video" && isStoredMedia(videoPart));
		assert.equal(videoPart.size, payload.length);
		assert.equal(touchesBeforePut, 0, "pre-reservation MIME sniffing must not invoke touch()");
		const touchesDuringPut = touches - touchesBeforePut;
		assert.ok(touchesDuringPut >= 6, `expected >= 6 touch calls across Pass 1 and Pass 2, got ${touchesDuringPut}`);

		// Re-expanding the identical file hits dedup verify() inside putReader; onProgress must still invoke touch().
		touches = 0;
		touchesBeforePut = 0;
		const dedup = await FILE_EXPANDER.expand(
			{ machine: MACHINE, path: filePath },
			at({
				media: spyMedia,
				touch: () => {
					touches += 1;
				},
			}),
			BUDGET,
			ctx,
		);
		assert.equal(dedup.kind, "expanded");
		assert.equal(touchesBeforePut, 0, "dedup MIME sniffing must not invoke touch()");
		assert.ok(touches >= 6, `expected touch calls during dedup putReader verification, got ${touches}`);
	});
});

// Opus and Astra, ERNDL-710 review: the location was read twice, so a move between the reads read another machine. The
// files' side: the expander reads where the conversation's tools are (`tools`, one read: the mentions plugin's
// `expandAt`), never the location apart.
describe("a conversation that moved", () => {
	it("is read where its tools are: a mention of the machine it left is unavailable", async () => {
		await writeFile(join(dir, "a.txt"), "words");
		const moved: ExpandAt = {
			objects: undefined as unknown as SessionObjects,
			conversation: ROOT_CONVERSATION,
			// The conversation works on the machine it moved to.
			tools: async () => ({
				location: { machine: OTHER, folder: ids.folder(dir) },
				env: new NodeExecutionEnv({ cwd: dir }),
			}),
			// The agents work only there.
			envAt: async (location: LocationInput) =>
				location.machine === OTHER ? new NodeExecutionEnv({ cwd: dir }) : undefined,
		};
		const subject = { machine: MACHINE, path: join(dir, "a.txt") };
		assert.deepEqual(await FILE_EXPANDER.expand(subject, moved, BUDGET, ctx), {
			kind: "unavailable",
			reason: NO_WORK,
		});
	});
});

describe("a path the machine doesn't find", () => {
	it("fails with a fixed reason", async () => {
		assert.deepEqual(await expand(join(dir, "gone.txt")), { kind: "failed", reason: "not found on the machine" });
	});
});
