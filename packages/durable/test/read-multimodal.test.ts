import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Api, createModels, fauxProvider, type Model } from "@earendil-works/pi-ai";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExecutionEnv } from "../src/env/index.ts";
import { NodeExecutionEnv } from "../src/env/node.ts";
import { DEFAULT_COMPACTION_POLICY } from "../src/harness/agent.ts";
import { createRegistry } from "../src/harness/registry.ts";
import type { Agent, ToolExecutionApi, ToolExecutionResult } from "../src/harness/types.ts";
import { idFromNumber } from "../src/ids.ts";
import { isStoredMedia, type PersistedContent } from "../src/media/content.ts";
import {
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobRef,
	type MediaBlobStore,
	type MediaByteReader,
} from "../src/media/contract.ts";
import { detectMediaMime } from "../src/media/mime.ts";
import { MemoryStorage } from "../src/storage/memory.ts";
import { DEFAULT_IMAGE_LIMITS, type ImageProcessor } from "../src/tools/image-processor.ts";
import { createReadTool, type ReadToolDetails, type ReadToolInput } from "../src/tools/read.ts";
import type { ConversationId, TaskId } from "../src/types.ts";
import { encode, initPhoton } from "./image-fixtures.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-durable-read-mm-"));
let photon: ImageProcessor;
let piImages: ImageProcessor;

beforeAll(async () => {
	initPhoton();
	photon = await createNodePhotonImages();
	piImages = await createNodePiImages();
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

function asObject(value: JsonValue | undefined): Record<string, JsonValue> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Expected JSON object");
	}
	return value;
}

function onlyPart(result: ToolExecutionResult<ReadToolDetails>): PersistedContent {
	const part = result.output?.[0];
	if (part === undefined) {
		throw new Error("Expected one output part");
	}
	return part;
}

/** Build a valid minimal uncompressed ZIP archive with the given entry names. */
function buildZip(entries: readonly { name: string; content: Uint8Array }[]): Uint8Array {
	const encoder = new TextEncoder();
	const localParts: Uint8Array[] = [];
	const centralParts: Uint8Array[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBytes = encoder.encode(entry.name);
		const data = entry.content;
		const local = new Uint8Array(30 + nameBytes.length + data.length);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true);
		lv.setUint16(8, 0, true);
		lv.setUint32(18, data.length, true);
		lv.setUint32(22, data.length, true);
		lv.setUint16(26, nameBytes.length, true);
		local.set(nameBytes, 30);
		local.set(data, 30 + nameBytes.length);
		localParts.push(local);

		const central = new Uint8Array(46 + nameBytes.length);
		const cv = new DataView(central.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(4, 20, true);
		cv.setUint16(6, 20, true);
		cv.setUint16(10, 0, true);
		cv.setUint32(20, data.length, true);
		cv.setUint32(24, data.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint32(42, offset, true);
		central.set(nameBytes, 46);
		centralParts.push(central);

		offset += local.length;
	}

	const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
	const eocd = new Uint8Array(22);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, centralSize, true);
	ev.setUint32(16, offset, true);

	const total = offset + centralSize + eocd.length;
	const out = new Uint8Array(total);
	let cursor = 0;
	for (const part of localParts) {
		out.set(part, cursor);
		cursor += part.length;
	}
	for (const part of centralParts) {
		out.set(part, cursor);
		cursor += part.length;
	}
	out.set(eocd, cursor);
	return out;
}

/** Build a valid PCM WAV header + silence samples. */
function buildWav(dataBytes: number, sampleRate = 8000): Uint8Array {
	const buf = new Uint8Array(44 + dataBytes);
	const view = new DataView(buf.buffer);
	buf.set(new TextEncoder().encode("RIFF"), 0);
	view.setUint32(4, 36 + dataBytes, true);
	buf.set(new TextEncoder().encode("WAVEfmt "), 8);
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	buf.set(new TextEncoder().encode("data"), 36);
	view.setUint32(40, dataBytes, true);
	return buf;
}

/** Build a valid MP4 ftyp header + dummy payload. */
function buildMp4(payloadBytes = 128): Uint8Array {
	const buf = new Uint8Array(24 + payloadBytes);
	const view = new DataView(buf.buffer);
	view.setUint32(0, 20, false);
	buf.set(new TextEncoder().encode("ftypisom"), 4);
	view.setUint32(12, 0x200, false);
	buf.set(new TextEncoder().encode("isom"), 16);
	buf.set(new TextEncoder().encode("mdat"), 20);
	return buf;
}

/** Build a minimal PDF byte sequence. */
function buildPdf(): Uint8Array {
	return new TextEncoder().encode(`%PDF-1.7
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R >> endobj
4 0 obj << /Type /Page /Parent 2 0 R >> endobj
5 0 obj << /Type /Outlines /Count 9 >> endobj
%%EOF`);
}

/** Build a valid lossless WebP image using Photon. */
async function buildLosslessWebp(width: number, height: number): Promise<Uint8Array> {
	const png = encode(width, height, "png");
	const prepared = await photon.prepare(png, "image/png", {
		...DEFAULT_IMAGE_LIMITS,
		supportsWebp: true,
		preferLosslessWebp: true,
	});
	if (prepared === undefined) {
		throw new Error("Expected lossless WebP output");
	}
	expect(prepared.mimeType).toBe("image/webp");
	return Uint8Array.from(Buffer.from(prepared.data, "base64"));
}

/** Build a large (>32 KiB) lossless WebP image using a high-entropy pixel pattern. */
function buildLargeLosslessWebp(): Uint8Array {
	const width = 200;
	const height = 200;
	const rgba = new Uint8Array(width * height * 4);
	let state = 0x12345678;
	for (let i = 0; i < rgba.length; i += 4) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		rgba[i] = state & 0xff;
		rgba[i + 1] = (state >>> 8) & 0xff;
		rgba[i + 2] = (state >>> 16) & 0xff;
		rgba[i + 3] = 255;
	}
	const img = new PhotonImage(rgba, width, height);
	try {
		const webp = img.get_bytes_webp();
		expect(webp.byteLength).toBeGreaterThan(MEDIA_INLINE_MAX_BYTES);
		return new Uint8Array(webp);
	} finally {
		img.free();
	}
}

/** Wrap NodeExecutionEnv so readBinaryFile/readTextFile throw and openBinaryReader caps each read to `maxReadBytes`. */
function rangedEnv(maxReadBytes?: number): { env: ExecutionEnv; reads: { offset: number; length: number }[] } {
	const base = new NodeExecutionEnv({ cwd: dir });
	const reads: { offset: number; length: number }[] = [];
	const wrapped: ExecutionEnv = {
		os: base.os,
		arch: base.arch,
		get id() {
			return base.id;
		},
		get cwd() {
			return base.cwd;
		},
		set cwd(value: string) {
			base.cwd = value;
		},
		absolutePath: (p, c) => base.absolutePath(p, c),
		joinPath: (parts, c) => base.joinPath(parts, c),
		readTextFile: async () => {
			throw new Error("Whole-file readTextFile must not be called");
		},
		openTextLineReader: (p, c) => base.openTextLineReader(p, c),
		readTextLines: (p, o, c) => base.readTextLines(p, o, c),
		readBinaryFile: async () => {
			throw new Error("Whole-file readBinaryFile must not be called");
		},
		openBinaryReader: async (path, options, ctx) => {
			const opened = await base.openBinaryReader(path, options, ctx);
			if (!opened.ok) {
				return opened;
			}
			const reader = opened.value;
			return {
				ok: true,
				value: {
					info: (c) => reader.info(c),
					scanLines: (o, c) => reader.scanLines(o, c),
					close: (c) => reader.close(c),
					read: async (offset, length, c) => {
						const capped = maxReadBytes === undefined ? length : Math.min(length, maxReadBytes);
						reads.push({ offset, length: capped });
						return reader.read(offset, capped, c);
					},
				},
			};
		},
		writeFile: (p, data, c) => base.writeFile(p, data, c),
		appendFile: (p, data, c) => base.appendFile(p, data, c),
		truncateFile: (p, size, c) => base.truncateFile(p, size, c),
		flushFile: (p, c) => base.flushFile(p, c),
		flushDir: (p, c) => base.flushDir(p, c),
		renameFile: (s, d, c) => base.renameFile(s, d, c),
		fileInfo: (p, c) => base.fileInfo(p, c),
		listDir: (p, c) => base.listDir(p, c),
		openDirReader: (p, c) => base.openDirReader(p, c),
		watch: (t, cb, c) => base.watch(t, cb, c),
		canonicalPath: (p, c) => base.canonicalPath(p, c),
		exists: (p, c) => base.exists(p, c),
		createDir: (p, o, c) => base.createDir(p, o, c),
		remove: (p, o, c) => base.remove(p, o, c),
		createTempDir: (p, c) => base.createTempDir(p, c),
		createTempFile: (o, c) => base.createTempFile(o, c),
		cleanup: (c) => base.cleanup(c),
		exec: (cmd, o, c) => base.exec(cmd, o, c),
	};
	return { env: wrapped, reads };
}

function makeApi(options: {
	env?: ExecutionEnv;
	media?: MediaBlobStore;
	model?: Partial<Model<Api>>;
	caller?: "model" | "tools";
}): ToolExecutionApi<ReadToolDetails> {
	const model: Model<Api> = {
		id: "test-model",
		name: "Test",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com",
		reasoning: false,
		input: ["text", "image", "audio", "video", "document"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		...options.model,
	};
	const registry = createRegistry();
	const agent: Agent = {
		policy: DEFAULT_COMPACTION_POLICY,
		persistence: "standard",
		hostedPersistentModels: [],
		renewPersistentDeadline: false,
		model: { provider: model.provider, modelId: model.id },
		thinkingLevel: "off",
		extensions: [],
		tools: [],
		callable: [],
		deferred: [],
		sections: [],
	};
	const unsupported = (): never => {
		throw new Error("Unused in direct read tool test");
	};
	const faux = fauxProvider({
		models: [
			{
				id: model.id,
				name: model.name,
				reasoning: model.reasoning,
				input: model.input,
				...(model.inputLimits === undefined ? {} : { inputLimits: model.inputLimits }),
			},
		],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	const agentWithProvider: Agent = {
		...agent,
		model: { provider: faux.provider.id, modelId: model.id },
	};
	return {
		taskId: idFromNumber<TaskId>(1),
		policy: agent.policy,
		conversationId: idFromNumber<ConversationId>(1),
		callId: "call-1",
		media: options.media ?? new MemoryStorage().media,
		caller: options.caller ?? "model",
		wake: undefined,
		checkpoint: undefined,
		registry: registry.snapshot(),
		agent: async () => agentWithProvider,
		models,
		env: options.env ?? new NodeExecutionEnv({ cwd: dir }),
		now: () => Date.now(),
		output: () => {},
		outputWindow: undefined,
		retainedOutput: unsupported,
		diagnostic: () => {},
		details: async () => {},
		commit: unsupported,
		memo: unsupported,
		readSignal: unsupported,
		createTask: unsupported,
		getTask: unsupported,
		waitForTask: unsupported,
		conversation: unsupported,
		snapshot: unsupported,
		snapshotAsOf: unsupported,
		watchDoc: unsupported,
		executeTool: unsupported,
	};
}

async function runRead(
	args: ReadToolInput,
	options: {
		images?: ImageProcessor;
		env?: ExecutionEnv;
		media?: MediaBlobStore;
		model?: Partial<Model<Api>>;
		caller?: "model" | "tools";
	} = {},
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const tool = createReadTool(options.images === undefined ? {} : { images: options.images });
	const result = await tool.execute(args, makeApi(options), context);
	if ("kind" in result && result.kind !== undefined) {
		throw new Error("read tool must not park");
	}
	return result;
}

describe("multimodal read tool", () => {
	it("requires exactly one of path or blobRef", async () => {
		await expect(runRead({})).rejects.toThrow("exactly one of path or blobRef");
		await expect(runRead({ path: "a.txt", blobRef: `sha256-${"a".repeat(64)}` })).rejects.toThrow(
			"exactly one of path or blobRef",
		);
	});

	it("detects Office ZIP MIME via ranged reads without whole-file reads, even with a mismatched extension", async () => {
		const payload = new Uint8Array(256 * 1024);
		const docx = buildZip([
			{ name: "word/document.xml", content: payload },
			{ name: "[Content_Types].xml", content: new TextEncoder().encode("<Types/>") },
		]);
		writeFileSync(join(dir, "mystery.bin"), docx);
		const { env, reads } = rangedEnv(4096);
		const storage = new MemoryStorage();

		const result = await runRead({ path: "mystery.bin" }, { env, media: storage.media });
		expect(result.isError).toBeUndefined();
		expect(result.output).toHaveLength(1);
		const part = onlyPart(result);
		expect(part.type).toBe("document");
		expect(isStoredMedia(part)).toBe(true);
		if (!isStoredMedia(part) || part.type !== "document") {
			throw new Error("expected deferred document");
		}
		expect(part.mimeType).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
		expect(part.filename).toBe("mystery.bin");
		expect(part.size).toBe(docx.byteLength);
		expect(reads.length).toBeGreaterThan(1);

		const structured = asObject(result.structuredOutput);
		expect(structured.type).toBe("document");
		expect(structured.kind).toBe("document");
		expect(structured.blobRef).toBe(part.blobRef);
		expect(structured.data).toBeUndefined();

		const stored = await storage.media.read(part.blobRef);
		expect(stored).toEqual(docx);
	});

	it("keeps the decoded document name when reading a file URL", async () => {
		const filename = "résumé #1.pdf";
		const file = join(dir, filename);
		writeFileSync(file, buildPdf());
		const { media } = new MemoryStorage();
		const part = onlyPart(await runRead({ path: pathToFileURL(file).href }, { media }));
		expect(part).toMatchObject({ type: "document", filename });
		if (!isStoredMedia(part)) {
			throw new Error("expected deferred document");
		}
		expect((await media.stat(part.blobRef))?.filename).toBe(filename);
	});

	it("supports PDF page selection and rejects invalid or non-PDF page ranges", async () => {
		const pdf = buildPdf();
		writeFileSync(join(dir, "spec.pdf"), pdf);
		const { env } = rangedEnv(16);
		const storage = new MemoryStorage();

		const ranged = await runRead({ path: "spec.pdf", offset: 2, limit: 3 }, { env, media: storage.media });
		const part = onlyPart(ranged);
		if (!isStoredMedia(part) || part.type !== "document") {
			throw new Error("expected deferred document");
		}
		expect(part.mimeType).toBe("application/pdf");
		expect(part.pageCount).toBe(2);
		expect(asObject(ranged.structuredOutput).pageCount).toBe(2);
		const reopened = await runRead({ blobRef: part.blobRef }, { env, media: storage.media });
		expect(onlyPart(reopened)).toMatchObject({ pageCount: 2 });
		expect(part.options).toEqual({ startPage: 2, endPage: 4 });
		expect(asObject(ranged.structuredOutput).options).toEqual({ startPage: 2, endPage: 4 });

		await expect(runRead({ path: "spec.pdf", offset: 0 }, { env, media: storage.media })).rejects.toThrow(
			"offset must be a positive integer",
		);
		await expect(runRead({ path: "spec.pdf", offset: -2 }, { env, media: storage.media })).rejects.toThrow(
			"offset must be a positive integer",
		);
		await expect(runRead({ path: "spec.pdf", offset: 1.5 }, { env, media: storage.media })).rejects.toThrow(
			"offset must be a positive integer",
		);
		await expect(runRead({ path: "spec.pdf", limit: 0 }, { env, media: storage.media })).rejects.toThrow(
			"limit must be a positive integer",
		);
		await expect(runRead({ path: "spec.pdf", limit: 2.5 }, { env, media: storage.media })).rejects.toThrow(
			"limit must be a positive integer",
		);

		const docx = buildZip([
			{ name: "word/document.xml", content: new Uint8Array([1, 2, 3]) },
			{ name: "[Content_Types].xml", content: new TextEncoder().encode("<Types/>") },
		]);
		writeFileSync(join(dir, "doc.docx"), docx);
		await expect(runRead({ path: "doc.docx", offset: 1, limit: 2 }, { env, media: storage.media })).rejects.toThrow(
			"only supported for PDF documents",
		);
	});

	it("returns inline audio for small WAV on audio models and externalizes large, unsupported, or nested audio", async () => {
		const smallWav = buildWav(8000, 8000);
		writeFileSync(join(dir, "voice.txt"), smallWav);
		const { env } = rangedEnv(1024);
		const storage = new MemoryStorage();

		const inline = await runRead({ path: "voice.txt" }, { env, media: storage.media });
		const inlinePart = onlyPart(inline);
		expect(inlinePart.type).toBe("audio");
		expect(isStoredMedia(inlinePart)).toBe(false);
		if (inlinePart.type !== "audio" || isStoredMedia(inlinePart)) {
			throw new Error("expected inline audio");
		}
		expect(inlinePart.mimeType).toBe("audio/wav");
		expect(inlinePart.filename).toBe("voice.txt");
		expect(inlinePart.durationSec).toBeCloseTo(0.5, 4);
		expect(Buffer.from(inlinePart.data, "base64")).toEqual(Buffer.from(smallWav));
		// Inline audio base64 is never duplicated into structuredOutput.
		expect(asObject(inline.structuredOutput).data).toBeUndefined();

		// Nested caller gets blob-backed audio without duplicating base64 across output and structuredOutput.
		const nested = await runRead({ path: "voice.txt" }, { env, media: storage.media, caller: "tools" });
		const nestedPart = onlyPart(nested);
		expect(isStoredMedia(nestedPart)).toBe(true);
		expect(asObject(nested.structuredOutput).data).toBeUndefined();

		// Non-audio model externalizes small audio and sets audioUnsupportedByModel without leaking sha256 in diagnostics.
		const unsupported = await runRead(
			{ path: "voice.txt" },
			{ env, media: storage.media, model: { input: ["text"] } },
		);
		const unsupportedPart = onlyPart(unsupported);
		expect(isStoredMedia(unsupportedPart)).toBe(true);
		expect(unsupported.details?.audioUnsupportedByModel).toBe("test-model");
		expect(unsupported.diagnostics?.[0]?.message).not.toContain("sha256-");

		// Large audio (>32 KiB) externalizes even on audio-capable models and keeps structuredOutput base64-free.
		const largeWav = buildWav(48 * 1024, 8000);
		writeFileSync(join(dir, "long.wav"), largeWav);
		const external = await runRead({ path: join(dir, "long.wav") }, { env, media: storage.media });
		const externalPart = onlyPart(external);
		expect(isStoredMedia(externalPart)).toBe(true);
		if (!isStoredMedia(externalPart) || externalPart.type !== "audio") {
			throw new Error("expected deferred audio");
		}
		expect(externalPart.size).toBe(largeWav.byteLength);
		expect(externalPart.filename).toBe("long.wav");
		expect(externalPart.durationSec).toBeCloseTo((48 * 1024) / 16000, 4);
		expect(asObject(external.structuredOutput).data).toBeUndefined();
		expect(external.diagnostics?.[0]?.message).not.toContain("sha256-");
	});

	it("always externalizes video, validates video options, and reuses existing blobRef", async () => {
		const mp4 = buildMp4(2048);
		writeFileSync(join(dir, "clip.mp4"), mp4);
		const { env } = rangedEnv(512);
		const storage = new MemoryStorage();

		const res = await runRead(
			{
				path: join(dir, "clip.mp4"),
				video: {
					start: "0:05",
					end: "01:05",
					fps: 2,
					resolution: "high",
					layers: ["frames", "audio", "frames"],
					processing: "static",
				},
			},
			{ env, media: storage.media },
		);
		const part = onlyPart(res);
		if (!isStoredMedia(part) || part.type !== "video") {
			throw new Error("expected deferred video");
		}
		expect(part.mimeType).toBe("video/mp4");
		expect(part.filename).toBe("clip.mp4");
		expect(part.options).toEqual({
			startSec: 5,
			endSec: 65,
			fps: 2,
			resolution: "high",
			layers: ["frames", "audio"],
			processing: "static",
		});
		expect(asObject(res.structuredOutput).data).toBeUndefined();

		const reused = await runRead(
			{ blobRef: part.blobRef, video: { processing: "auto", resolution: "low" } },
			{ env, media: storage.media },
		);
		const reusedPart = onlyPart(reused);
		if (!isStoredMedia(reusedPart) || reusedPart.type !== "video") {
			throw new Error("expected deferred video");
		}
		expect(reusedPart.blobRef).toBe(part.blobRef);
		expect(reusedPart.filename).toBe("clip.mp4");
		expect(reusedPart.options).toEqual({ processing: "auto", resolution: "low" });

		// A second file can share the same stored bytes without sharing the first file's name.
		writeFileSync(join(dir, "copy.mp4"), mp4);
		const copy = await runRead({ path: "copy.mp4" }, { env, media: storage.media });
		expect(onlyPart(copy)).toMatchObject({ blobRef: part.blobRef, filename: "copy.mp4" });
		expect(asObject(copy.structuredOutput).filename).toBe("copy.mp4");

		const missingRef: MediaBlobRef = `sha256-${"0".repeat(64)}`;
		const missing = await runRead({ blobRef: missingRef }, { env, media: storage.media });
		expect(missing.isError).toBe(true);
		expect(missing.diagnostics?.[0]?.code).toBe("missing_blob");

		await expect(
			runRead({ path: "clip.mp4", video: { start: 10, end: 5 } }, { env, media: storage.media }),
		).rejects.toThrow("earlier than video.end");
		await expect(runRead({ path: "clip.mp4", video: { fps: 0 } }, { env, media: storage.media })).rejects.toThrow(
			"positive, finite number",
		);
		await expect(runRead({ path: "clip.mp4", video: { layers: [] } }, { env, media: storage.media })).rejects.toThrow(
			"at least one layer",
		);
		await expect(
			runRead({ path: "clip.mp4", video: { processing: "auto", fps: 2 } }, { env, media: storage.media }),
		).rejects.toThrow("cannot be combined");
		await expect(
			runRead({ path: "clip.mp4", video: { start: "bad-time" } }, { env, media: storage.media }),
		).rejects.toThrow("Invalid video.start");

		writeFileSync(join(dir, "plain.txt"), "hello\nworld\n");
		await expect(runRead({ path: "plain.txt", video: { fps: 1 } }, { env, media: storage.media })).rejects.toThrow(
			"supported video file",
		);
	});

	it("preserves lossless WebP when supported, converts WebP to PNG when unsupported, and honors outputMimeType", async () => {
		const smallWebp = await buildLosslessWebp(16, 12);
		writeFileSync(join(dir, "icon.webp"), smallWebp);

		const kept = await runRead({ path: "icon.webp" }, { images: photon });
		const keptPart = onlyPart(kept);
		expect(keptPart.type).toBe("image");
		if (keptPart.type !== "image" || isStoredMedia(keptPart)) {
			throw new Error("expected inline image");
		}
		expect(keptPart.mimeType).toBe("image/webp");
		expect(Buffer.from(keptPart.data, "base64")).toEqual(Buffer.from(smallWebp));

		for (const processor of [photon, piImages]) {
			const converted = await runRead(
				{ path: "icon.webp" },
				{ images: processor, model: { inputLimits: { images: { supportsWebp: false } } } },
			);
			const convertedPart = onlyPart(converted);
			if (convertedPart.type !== "image" || isStoredMedia(convertedPart)) {
				throw new Error("expected inline image");
			}
			expect(convertedPart.mimeType).toBe("image/png");
			const bytes = Buffer.from(convertedPart.data, "base64");
			expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

			const forced = await processor.prepare(smallWebp, "image/webp", {
				maxWidth: Number.MAX_SAFE_INTEGER,
				maxHeight: Number.MAX_SAFE_INTEGER,
				maxBytes: Number.MAX_SAFE_INTEGER,
				outputMimeType: "image/png",
			});
			expect(forced?.mimeType).toBe("image/png");
			expect(forced?.resized).toBeUndefined();
		}
	});

	it("prepares a large WebP blobRef to PNG on a non-WebP model with a processor configured", async () => {
		const largeWebp = buildLargeLosslessWebp();
		const storage = new MemoryStorage();
		const original = await storage.media.put(largeWebp, { mimeType: "image/webp", filename: "large.webp" });

		const result = await runRead(
			{ blobRef: original.ref },
			{
				images: piImages,
				media: storage.media,
				model: { inputLimits: { images: { supportsWebp: false } } },
			},
		);
		expect(result.isError).toBeUndefined();
		expect(result.output).toHaveLength(1);
		const part = onlyPart(result);
		expect(part.type).toBe("image");
		if (part.type !== "image") {
			throw new Error("expected image");
		}
		expect(part.mimeType).toBe("image/png");
		const convertedBytes = isStoredMedia(part)
			? await storage.media.read(part.blobRef)
			: Uint8Array.from(Buffer.from(part.data, "base64"));
		expect(convertedBytes).toBeDefined();
		expect([...(convertedBytes ?? new Uint8Array()).subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
		expect(isStoredMedia(part) ? part.blobRef : "inline").not.toBe(original.ref);
		expect(result.diagnostics?.[0]?.message).not.toContain("sha256-");
	});

	it("ignores offset and limit on image files for backwards compatibility", async () => {
		const png = encode(8, 6, "png");
		writeFileSync(join(dir, "compat.png"), png);
		const result = await runRead({ path: "compat.png", offset: 1, limit: 100 });
		expect(result.isError).toBeUndefined();
		expect(result.output).toEqual([
			{ type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" },
		]);
	});

	it("externalizes large prepared images to MediaBlobStore and avoids duplicate base64 for nested callers", async () => {
		// Deterministic pseudo-random RGBA pixels produce an incompressible PNG above MEDIA_INLINE_MAX_BYTES (256 KiB).
		const width = 320;
		const height = 320;
		const rgba = new Uint8Array(width * height * 4);
		let state = 0x12345678;
		for (let i = 0; i < rgba.length; i += 4) {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			rgba[i] = state & 0xff;
			rgba[i + 1] = (state >>> 8) & 0xff;
			rgba[i + 2] = (state >>> 16) & 0xff;
			rgba[i + 3] = 255;
		}
		const img = new PhotonImage(rgba, width, height);
		const largePng = img.get_bytes();
		img.free();
		expect(largePng.byteLength).toBeGreaterThan(MEDIA_INLINE_MAX_BYTES);
		writeFileSync(join(dir, "first.png"), largePng);
		writeFileSync(join(dir, "second.png"), largePng);

		const storage = new MemoryStorage();
		const largeResult = await runRead({ path: "first.png" }, { media: storage.media, caller: "tools" });
		const largePart = onlyPart(largeResult);
		expect(isStoredMedia(largePart)).toBe(true);
		if (!isStoredMedia(largePart)) {
			throw new Error("expected deferred image");
		}
		expect(largePart.type).toBe("image");
		expect(largePart.mimeType).toBe("image/png");
		expect(largePart).toMatchObject({ filename: "first.png" });
		const second = await runRead({ path: "second.png" }, { media: storage.media, caller: "tools" });
		expect(onlyPart(second)).toMatchObject({ blobRef: largePart.blobRef, filename: "second.png" });
		expect(asObject(second.structuredOutput).filename).toBe("second.png");
		expect(asObject(largeResult.structuredOutput).blobRef).toBe(largePart.blobRef);
		expect(asObject(largeResult.structuredOutput).data).toBeUndefined();
		expect(await storage.media.read(largePart.blobRef)).toEqual(largePng);

		const { media } = new MemoryStorage();
		const { ref } = await media.put(largePng, { mimeType: "image/png" });
		const unnamed = await runRead({ blobRef: ref }, { media });
		expect(onlyPart(unnamed)).toMatchObject({ type: "image", blobRef: ref });
		expect(onlyPart(unnamed)).not.toHaveProperty("filename");

		// Small inline images in nested/code-mode calls keep structuredOutput.data without duplicating base64 into output.
		const smallWebp = await buildLosslessWebp(16, 16);
		writeFileSync(join(dir, "small.webp"), smallWebp);
		const smallNested = await runRead({ path: "small.webp" }, { media: storage.media, caller: "tools" });
		expect(smallNested.output).toEqual([]);
		const smallStructured = asObject(smallNested.structuredOutput);
		expect(smallStructured.type).toBe("image");
		expect(smallStructured.mimeType).toBe("image/webp");
		expect(typeof smallStructured.data).toBe("string");
	});

	it("preserves existing text read behavior unchanged", async () => {
		writeFileSync(join(dir, "notes.txt"), "line1\nline2\nline3\n");
		const result = await runRead({ path: "notes.txt", offset: 2, limit: 1 });
		expect(result.output).toEqual([{ type: "text", text: "line2" }]);
		expect(result.structuredOutput).toBe("line2");
	});

	it("buffers ZIP central-directory reads in bounded windows instead of 2N sequential reads", async () => {
		const empty = new Uint8Array(0);
		const filler = (count: number) =>
			Array.from({ length: count }, (_, i) => ({
				name: `assets/item-${String(i).padStart(4, "0")}-padding-name.xml`,
				content: empty,
			}));

		// Archive A: 200 entries (central directory < 64 KiB) with DOCX markers at the end.
		const smallDocx = buildZip([
			...filler(198),
			{ name: "[Content_Types].xml", content: empty },
			{ name: "word/document.xml", content: empty },
		]);
		let smallReads = 0;
		const smallReader: MediaByteReader = {
			size: smallDocx.length,
			read: async (offset, length) => {
				smallReads += 1;
				return smallDocx.subarray(offset, offset + length);
			},
		};
		expect(await detectMediaMime(smallReader)).toBe(
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		);
		// Header (1) + EOCD tail (1) + single central-directory window (1) = 3 reads (previously 402).
		expect(smallReads).toBeLessThanOrEqual(3);

		// Archive B: >64 KiB central directory (~1,200 entries * ~86 bytes > 100 KiB) with DOCX markers after the 64 KiB boundary.
		const largeDocx = buildZip([
			...filler(1200),
			{ name: "[Content_Types].xml", content: empty },
			{ name: "word/document.xml", content: empty },
		]);
		let largeReads = 0;
		const largeReader: MediaByteReader = {
			size: largeDocx.length,
			read: async (offset, length) => {
				largeReads += 1;
				return largeDocx.subarray(offset, offset + length);
			},
		};
		expect(await detectMediaMime(largeReader)).toBe(
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		);
		// Header (1) + EOCD tail (1) + 2 central-directory 64 KiB windows = 4 reads (previously >2,400).
		expect(largeReads).toBeLessThanOrEqual(5);
	});

	it("readBlob verifies MIME from blob bytes on a cached chunk reader and rejects sidecar MIME mismatches", async () => {
		const storage = new MemoryStorage();
		const mp4 = buildMp4(256);
		const wav = buildWav(1600, 8000);
		const videoDesc = await storage.media.put(mp4, { mimeType: "video/mp4", filename: "clip.mp4" });
		const wavDesc = await storage.media.put(wav, { mimeType: "audio/wav", filename: "tone.wav" });

		const readSpy = vi.spyOn(storage.media, "read");
		const verifySpy = vi.spyOn(storage.media, "verify");

		// Verified video/mp4 blob: verify() runs once and detectMediaMime shares one 64 KiB cached blobs.read().
		readSpy.mockClear();
		verifySpy.mockClear();
		const videoRes = await runRead({ blobRef: videoDesc.ref }, { media: storage.media });
		expect(videoRes.isError).not.toBe(true);
		expect(verifySpy).toHaveBeenCalledTimes(1);
		expect(readSpy).toHaveBeenCalledTimes(1);

		// Verified inline audio/wav blob: detectMediaMime + WAV header duration + inline body share ONE cached blobs.read().
		readSpy.mockClear();
		verifySpy.mockClear();
		const wavRes = await runRead({ blobRef: wavDesc.ref }, { media: storage.media });
		expect(wavRes.isError).not.toBe(true);
		expect(verifySpy).toHaveBeenCalledTimes(1);
		expect(readSpy).toHaveBeenCalledTimes(1);
		expect(onlyPart(wavRes)).toMatchObject({ type: "audio", mimeType: "audio/wav", durationSec: 0.1 });

		// Tampered sidecar claiming video/mp4 for PNG bytes must be rejected instead of trusted as video/mp4.
		const mismatchStorage = new MemoryStorage();
		const pngBytes = encode(12, 8, "png");
		const pngDesc = await mismatchStorage.media.put(pngBytes, { mimeType: "image/png", filename: "fake.mp4" });
		const origMismatchVerify = mismatchStorage.media.verify.bind(mismatchStorage.media);
		vi.spyOn(mismatchStorage.media, "verify").mockImplementation(async (ref) => {
			const state = await origMismatchVerify(ref);
			return state.kind === "present"
				? { kind: "present", descriptor: { ...state.descriptor, mimeType: "video/mp4" } }
				: state;
		});
		await expect(runRead({ blobRef: pngDesc.ref }, { media: mismatchStorage.media })).rejects.toThrow(
			"declared video/mp4, detected image/png",
		);

		// Non-canonical descriptor MIME (e.g., legacy alias "image/jpg") still canonicalizes via detectMediaMime().
		const aliasStorage = new MemoryStorage();
		const jpegBytes = encode(12, 8, "jpeg");
		const jpegDesc = await aliasStorage.media.put(jpegBytes, { mimeType: "image/jpeg", filename: "legacy.jpg" });
		const origVerify = aliasStorage.media.verify.bind(aliasStorage.media);
		vi.spyOn(aliasStorage.media, "verify").mockImplementation(async (ref) => {
			const state = await origVerify(ref);
			return state.kind === "present"
				? { kind: "present", descriptor: { ...state.descriptor, mimeType: "image/jpg" } }
				: state;
		});
		const aliasRes = await runRead({ blobRef: jpegDesc.ref }, { media: aliasStorage.media });
		expect(aliasRes.isError).not.toBe(true);
		expect(onlyPart(aliasRes)).toMatchObject({ type: "image", mimeType: "image/jpeg" });

		// Unsupported descriptor MIME with non-media bytes falls back to detectMediaMime() and reports unsupported_media.
		const unsupportedStorage = new MemoryStorage();
		const fakeRef: MediaBlobRef = `sha256-${"c".repeat(64)}`;
		const plainText = new TextEncoder().encode("not media");
		vi.spyOn(unsupportedStorage.media, "verify").mockResolvedValue({
			kind: "present",
			descriptor: {
				ref: fakeRef,
				sha256: "c".repeat(64),
				size: plainText.length,
				mimeType: "text/plain",
				createdAt: 0,
			},
		});
		vi.spyOn(unsupportedStorage.media, "read").mockImplementation(async (_ref, range) =>
			range ? plainText.subarray(range.offset, range.offset + range.length) : plainText,
		);
		const badRes = await runRead({ blobRef: fakeRef }, { media: unsupportedStorage.media });
		expect(badRes.isError).toBe(true);
		expect(badRes.diagnostics?.[0]?.code).toBe("unsupported_media");
	});
});
