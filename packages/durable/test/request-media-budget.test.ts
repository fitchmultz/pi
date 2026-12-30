// Request-only media projection: counts, conversion, size limits, and continuation recovery.
import {
	type Api,
	fauxAssistantMessage,
	fauxProvider,
	type ImageContent,
	type InputContent,
	type Message,
	type Model,
} from "@earendil-works/pi-ai";
import { shortHash } from "@earendil-works/pi-ai/utils/hash";
import { describe, expect, it, vi } from "vitest";
import {
	canonicalMediaContext,
	HOOK_MEDIA_INLINE_MAX_BYTES,
	materializeHookMessages,
	measureInlineRequestBytes,
	prepareGenerationRequest,
} from "../src/harness/request-media-budget.ts";
import type { PersistedMessage, StoredMedia } from "../src/media/content.ts";
import { MemoryStorage } from "../src/storage/memory.ts";
import type { ImageProcessor } from "../src/tools/image-processor.ts";

function model(inputLimits: Model<Api>["inputLimits"] = {}): Model<Api> {
	return { ...fauxProvider().getModel(), input: ["text", "image", "video", "document"], inputLimits };
}
function image(char: string, size = 32): ImageContent {
	return { type: "image", mimeType: "image/png", data: char.repeat(size) };
}
function user(...content: InputContent[]): Message {
	return { role: "user", content, timestamp: 0 };
}
function request(limits: Model<Api>["inputLimits"], messages: readonly PersistedMessage[], images?: ImageProcessor) {
	return prepareGenerationRequest(model(limits), messages, { blobs: new MemoryStorage().media, images });
}
const omitted = { type: "text", text: "[Image omitted: exceeds model request size limit.]" };

describe("generation request media budget", () => {
	it("omits oldest per message first, then oldest remaining per request, leaving history and tool metadata intact", async () => {
		const last = image("D");
		const messages: Message[] = [
			user(image("A"), image("B"), image("C")),
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "t",
				isError: false,
				timestamp: 0,
				content: [last],
				details: { local: "x".repeat(100_000) },
			},
		];
		const saved = structuredClone(messages);
		const { context, canonicalContext } = await request(
			{ images: { maxPerMessage: 2, maxPerRequest: 2 }, maxRequestBytes: 1000 },
			messages,
		);
		expect(context.messages[0]?.content).toEqual([
			{ type: "text", text: "[Image omitted: exceeds model per-message image limit.]" },
			{ type: "text", text: "[Image omitted: exceeds model per-request image limit.]" },
			image("C"),
		]);
		expect(context.messages[1]?.content).toEqual([last]);
		expect(canonicalContext.messages).toEqual(saved);
		expect(messages).toEqual(saved);
	});
	it("respects inclusive image limits, converts unsupported WebP, and caches only across compatible transforms", async () => {
		const webp = { ...image("A"), mimeType: "image/webp" };
		const calls: string[] = [];
		const images: ImageProcessor = {
			async prepare(_bytes, mime, limits) {
				calls.push(mime);
				return limits.outputMimeType === "image/png" ? image("B", 20) : undefined;
			},
		};
		const messages = [user(webp, image("C", 20), image("D", 24))];
		const limits = { images: { supportsWebp: false, maxBase64Bytes: 20 } };
		const first = await request(limits, messages, images);
		expect(first.context.messages[0]?.content).toEqual([
			image("B", 20),
			image("C", 20),
			{ type: "text", text: "[Image omitted: exceeds model per-image limit.]" },
		]);
		expect(
			(await request(limits, [...messages, user({ type: "text", text: "again" })], images)).context.messages[0],
		).toEqual(first.context.messages[0]);
		expect(calls.filter((mime) => mime === "image/webp")).toHaveLength(1);
		expect((await request(limits, messages)).context.messages[0]?.content).toContainEqual({
			type: "text",
			text: "[Image omitted: could not convert WebP image for this model.]",
		});
	});
	it("uses the active count's dimension cap and preserves coordinate mapping", async () => {
		const large = { ...image("B", 12), width: 800, height: 400 };
		const limits = { images: { manyImagesThreshold: 1, manyImagesMaxDimension: 400 } };
		const caps: number[] = [];
		const images: ImageProcessor = {
			async prepare(_bytes, _mime, options) {
				caps.push(options.maxWidth);
				return {
					...image("A", 8),
					resized: { from: { width: 800, height: 400 }, to: { width: 400, height: 200 } },
				};
			},
		};
		const single = await request(limits, [user(large)], images);
		expect(single.context).toBe(single.canonicalContext);
		const multiple = await request(limits, [user(large, image("C", 8))], images);
		expect(caps).toEqual([400]);
		expect(multiple.context.messages[0]?.content).toEqual([
			image("A", 8),
			{
				type: "text",
				text: "[Image: original 800x400, displayed at 400x200. Multiply x coordinates by 800/400 and y coordinates by 400/200 to map to original image.]",
			},
			image("C", 8),
		]);
	});
	it("sizes UTF-8 and JSON escapes exactly, fitting at equality without resizing", async () => {
		const text = { type: "text", text: '🙂漢字"\\\n'.repeat(4) } as const;
		const content = [text, image("A", 512)];
		const exact = new TextEncoder().encode(JSON.stringify([{ role: "user", content }])).length;
		const messages = [user(...content)];
		expect(measureInlineRequestBytes(messages)).toBe(exact);
		expect((await request({ maxRequestBytes: exact }, messages)).context.messages).toEqual(messages);
		expect((await request({ maxRequestBytes: exact - 1 }, messages)).context.messages[0]?.content).toEqual([
			text,
			omitted,
		]);
	});
	it("tries gentle then stable halving tiers and leaves later images untouched once the request fits", async () => {
		const messages = [user(image("A", 1200), image("B", 100))];
		const caps: number[] = [];
		const images: ImageProcessor = {
			async prepare(_bytes, _mime, limits) {
				caps.push(limits.maxBytes);
				return limits.maxBytes === 255 ? image("C", 220) : undefined;
			},
		};
		const options = { maxRequestBytes: 600, images: { resize: { maxBytes: 1024 } } };
		const first = await request(options, messages, images);
		expect(first.context.messages[0]?.content).toEqual([image("C", 220), image("B", 100)]);
		expect(caps).toEqual([1023, 99, 511, 255]);
		expect(
			(await request(options, [...messages, user({ type: "text", text: "next" })], images)).context.messages[0],
		).toEqual(first.context.messages[0]);
	});
	it("tries the current resize tier when the previous result lands exactly on its exclusive cap", async () => {
		const images: ImageProcessor = {
			async prepare(_bytes, _mime, { maxBytes }) {
				if (maxBytes === 1023) {
					return image("B", 512);
				}
				return maxBytes === 511 ? image("C", 400) : undefined;
			},
		};
		const fitted = await request(
			{ maxRequestBytes: 560, images: { resize: { maxBytes: 1024 } } },
			[user(image("A", 1200))],
			images,
		);
		expect(fitted.context.messages[0]?.content).toEqual([image("C", 400)]);
	});
	it("omits every media block even when the remaining text alone exceeds the budget", async () => {
		const text = { type: "text", text: "x".repeat(1000) } as const;
		const prepared = await request({ maxRequestBytes: 500 }, [
			user(
				text,
				image("B", 400),
				{ type: "video", mimeType: "video/mp4", data: "B".repeat(400) },
				{ type: "document", filename: "notes.pdf", mimeType: "application/pdf", data: "C".repeat(400) },
			),
		]);
		expect(prepared.context.messages[0]?.content).toEqual([
			text,
			omitted,
			{ type: "text", text: "[Video omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
		]);
	});
	it("keeps the newest fixed media that fit before resizing or dropping images", async () => {
		const old = {
			type: "document",
			filename: "notes.pdf",
			mimeType: "application/pdf",
			data: "A".repeat(500),
		} as const;
		const latest = { type: "video", mimeType: "video/mp4", data: "B".repeat(500) } as const;
		const messages = [user(old, image("C", 500), latest)];
		const fitted = await request({ maxRequestBytes: 850 }, messages);
		expect(fitted.context.messages[0]?.content).toEqual([
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
			omitted,
			latest,
		]);
	});
	it("reads only survivors of modality, count, and byte limits, including text-only hook projections", async () => {
		const blobs = new MemoryStorage().media;
		const bytes = `%PDF-1.7\n${"x".repeat(1000)}`;
		const mimeType = "application/pdf";
		const { ref, size, sha256 } = await blobs.put(new TextEncoder().encode(bytes), { mimeType });
		const missing = "a".repeat(64);
		const messages: PersistedMessage[] = [
			{
				role: "user",
				timestamp: 1,
				content: [
					{ type: "image", mimeType: "image/png", sha256: missing, blobRef: `sha256-${missing}`, size: 1000 },
					image("A"),
					{ type: "document", filename: "large.pdf", mimeType, sha256, blobRef: ref, size },
					{ type: "audio", mimeType: "audio/wav", sha256: missing, blobRef: `sha256-${missing}`, size: 1000 },
				],
			},
		];
		const read = vi.spyOn(blobs, "read");
		const verify = vi.spyOn(blobs, "verify");
		const result = await prepareGenerationRequest(
			model({ images: { maxPerRequest: 1 }, maxRequestBytes: 500 }),
			messages,
			{ blobs },
		);
		expect(result.context.messages[0]?.content).toEqual([
			{ type: "text", text: "[Image omitted: exceeds model per-request image limit.]" },
			image("A"),
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
			{ type: "text", text: "(audio omitted: model does not support audio)" },
		]);
		const hook = await materializeHookMessages({ ...model(), input: ["text"] }, messages, blobs, new WeakMap());
		expect(hook[0]?.content).not.toContainEqual(expect.objectContaining({ type: "image" }));
		expect(read).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
		const supported = await prepareGenerationRequest({ ...model(), input: ["text", "document"] }, messages, {
			blobs,
		});
		expect(read).toHaveBeenCalledExactlyOnceWith(ref);
		expect(supported.context.messages[0]?.content).toContainEqual({
			type: "document",
			filename: "large.pdf",
			mimeType,
			data: btoa(bytes),
		});
	});
	it("keeps the canonical identity of an oversized audio omission as new blob attachments arrive", async () => {
		const target = { ...model(), api: "openai-responses", input: ["text", "image", "audio"] } satisfies Model<Api>;
		const sha256 = "a".repeat(64);
		const audio: PersistedMessage = {
			role: "user",
			timestamp: 0,
			content: [
				{ type: "audio", mimeType: "audio/wav", sha256, blobRef: `sha256-${sha256}`, size: 50 * 1024 * 1024 },
			],
		};
		const next = "b".repeat(64);
		const imageMessage: PersistedMessage = {
			role: "user",
			timestamp: 1,
			content: [{ type: "image", mimeType: "image/png", sha256: next, blobRef: `sha256-${next}`, size: 40000 }],
		};
		const options = { blobs: new MemoryStorage().media };
		const first = await prepareGenerationRequest(target, [audio], options);
		const second = await prepareGenerationRequest(target, [audio, imageMessage], options);
		expect(first.context.messages[0]?.content).toEqual([
			{ type: "text", text: "(audio omitted: Responses inline audio exceeds 50 MiB)" },
		]);
		expect(first.canonicalContext.messages[0]).toEqual(second.canonicalContext.messages[0]);
		expect(first.canonicalContext.messages[0]).not.toEqual(first.context.messages[0]);
	});
	it.each(["missing", "corrupt"])("keeps an older image when a newer stored image is %s", async (reason) => {
		const blobs = new MemoryStorage().media;
		const bytes = new Uint8Array(1024);
		bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
		const mimeType = "image/png";
		const { ref, size, sha256 } = await blobs.put(bytes, { mimeType });
		if (reason === "missing") {
			await blobs.gc({ olderThanMs: 0 });
		}
		const older = image("A", 512);
		const placeholder = { type: "text", text: `[Image unavailable: ${reason} blob ${ref}]` } as const;
		const maxRequestBytes = measureInlineRequestBytes([user(older, placeholder)]);
		const messages: PersistedMessage[] = [
			{
				role: "user",
				timestamp: 0,
				content: [
					older,
					{ type: "image", mimeType, blobRef: ref, sha256, size: reason === "corrupt" ? size + 1 : size },
				],
			},
		];
		const { context } = await prepareGenerationRequest(model({ maxRequestBytes }), messages, { blobs });
		expect(context.messages[0]?.content).toEqual([older, placeholder]);
	});
	it("verifies each stored blob once per pass while materializing only images that survive the request budget", async () => {
		const blobs = new MemoryStorage().media;
		const bytes = new Uint8Array(512 * 1024);
		bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
		const mimeType = "image/png";
		const stored = await blobs.put(bytes, { mimeType });
		const count = 30;
		const messages: PersistedMessage[] = [
			{
				role: "user",
				timestamp: 0,
				content: Array.from({ length: count }, () => ({
					type: "image" as const,
					mimeType,
					blobRef: stored.ref,
					sha256: stored.sha256,
					size: stored.size,
				})),
			},
		];
		const read = vi.spyOn(blobs, "read");
		const verify = vi.spyOn(blobs, "verify");
		const { context } = await prepareGenerationRequest(model({ maxRequestBytes: 2 * 1024 * 1024 }), messages, {
			blobs,
		});
		const content = context.messages[0]?.content;
		const kept = Array.isArray(content) ? content.filter((part) => part.type === "image") : [];
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.length).toBeLessThan(count);
		expect(verify.mock.calls.filter(([ref]) => ref === stored.ref)).toHaveLength(1);
		expect(read.mock.calls.filter(([ref]) => ref === stored.ref)).toHaveLength(kept.length);
	});
	it("checks every image's metadata against one cached blob verification", async () => {
		const blobs = new MemoryStorage().media;
		const bytes = new Uint8Array(1024);
		bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
		const mimeType = "image/png";
		const stored = await blobs.put(bytes, { mimeType });
		const verify = vi.spyOn(blobs, "verify");
		const messages: PersistedMessage[] = [
			{
				role: "user",
				timestamp: 0,
				content: [
					{ type: "image", mimeType, blobRef: stored.ref, sha256: stored.sha256, size: stored.size },
					{ type: "image", mimeType, blobRef: stored.ref, sha256: stored.sha256, size: stored.size + 1 },
				],
			},
		];
		const { context } = await prepareGenerationRequest(model({ maxRequestBytes: 1 }), messages, { blobs });
		expect(verify.mock.calls.filter(([ref]) => ref === stored.ref)).toHaveLength(1);
		expect(context.messages[0]?.content).toEqual([
			omitted,
			{ type: "text", text: `[Image unavailable: corrupt blob ${stored.ref}]` },
		]);
	});
	it("downgrades unsupported media and reports missing blobs without aborting other input", async () => {
		const sha256 = "a".repeat(64);
		const message: PersistedMessage = {
			role: "user",
			timestamp: 0,
			content: [
				{ type: "audio", mimeType: "audio/wav", data: "AAAA" },
				{ type: "image", mimeType: "image/png", blobRef: `sha256-${sha256}`, sha256, size: 100 },
			],
		};
		const fitted = await request({}, [message]);
		expect(fitted.context.messages[0]?.content).toEqual([
			{ type: "text", text: "(audio omitted: model does not support audio)" },
			{ type: "text", text: `[Image unavailable: missing blob sha256-${sha256}]` },
		]);
	});
	function interactionsThread() {
		const google = {
			...model({ images: { maxPerRequest: 1 } }),
			api: "google-interactions",
			provider: "google",
			id: "gemini-3-flash",
		};
		const assistant = fauxAssistantMessage("ok", { responseId: "saved" });
		assistant.api = google.api;
		assistant.provider = google.provider;
		assistant.model = google.id;
		assistant.rawStopReason = "completed";
		assistant.googleInteractionsReplay = {
			contentHash: shortHash(JSON.stringify(assistant.content)),
			steps: [],
			thread: { prefixHash: "hash", prefixCount: 1 },
		};
		return { google, assistant };
	}
	it("materializes historical attachments instead of continuation markers when continuation is disabled", async () => {
		const { google, assistant } = interactionsThread();
		const blobs = new MemoryStorage().media;
		const bytes = new TextEncoder().encode("%PDF-1.7\n%%EOF\n");
		const mimeType = "application/pdf";
		const { ref, size, sha256 } = await blobs.put(bytes, { mimeType });
		const messages: PersistedMessage[] = [
			{
				role: "user",
				timestamp: 0,
				content: [{ type: "document", filename: "notes.pdf", mimeType, blobRef: ref, size, sha256 }],
			},
			assistant,
			user({ type: "text", text: "Summarize the document" }),
		];
		const continued = await prepareGenerationRequest(google, messages, { blobs });
		expect(continued.context.messages[0]).toEqual(continued.canonicalContext.messages[0]);
		const fresh = await prepareGenerationRequest(google, messages, { blobs, disableContinuation: true });
		expect(fresh.context.messages[0]?.content).toEqual([
			{ type: "document", filename: "notes.pdf", mimeType, data: Buffer.from(bytes).toString("base64") },
		]);
		expect(fresh.context).toBe(await fresh.prepareFullContext());
	});
	it("fits only the delta until Interactions rejects an anchor, then refits the entire original transcript once", async () => {
		const { google, assistant } = interactionsThread();
		const messages = [user(image("A")), assistant, user(image("B"))];
		const prepared = await prepareGenerationRequest(google, messages, { blobs: new MemoryStorage().media });
		expect(prepared.context.messages).toEqual(messages);
		const full = await prepared.prepareFullContext();
		expect(full.messages[0]?.content).toEqual([
			{ type: "text", text: "[Image omitted: exceeds model per-request image limit.]" },
		]);
		expect(full.messages[2]).toEqual(messages[2]);
		expect(prepared.canonicalContext.messages).toEqual(messages);
		expect(await prepared.prepareFullContext()).toBe(full);
	});

	it("canonicalMediaContext replaces StoredMedia synchronously with text digests without reading blobs", () => {
		const sha = "a".repeat(64);
		const ref = `sha256-${sha}` as const;
		const messages: PersistedMessage[] = [
			{
				role: "user",
				timestamp: 0,
				content: [
					{ type: "text", text: "look" },
					{ type: "image", mimeType: "image/png", blobRef: ref, sha256: sha, size: 123 },
					{
						type: "document",
						filename: "doc.pdf",
						mimeType: "application/pdf",
						blobRef: ref,
						sha256: sha,
						size: 456,
					},
				],
			},
			fauxAssistantMessage("noted"),
		];
		const result = canonicalMediaContext(messages);
		expect(result.messages).toHaveLength(2);
		const first = result.messages[0];
		if (first.role !== "user" || typeof first.content === "string") {
			throw new Error("Expected user message with content array");
		}
		expect(first.content[0]).toEqual({ type: "text", text: "look" });
		const imgPart = first.content[1];
		const docPart = first.content[2];
		if (imgPart.type !== "text" || docPart.type !== "text") {
			throw new Error("Expected text digest placeholders");
		}
		expect(imgPart.text).toMatch(/^\[Image [0-9a-f]+\]$/);
		expect(docPart.text).toMatch(/^\[Document [0-9a-f]+\]$/);
	});

	it("keeps >1 MiB video/document/audio deferred without calling blobs.read, while materializing real base64 for small media and images", async () => {
		const blobs = new MemoryStorage().media;
		const smallPdfBytes = new TextEncoder().encode("%PDF-1.7\n% small\n%%EOF\n");
		const smallPdf = await blobs.put(smallPdfBytes, { mimeType: "application/pdf" });
		const smallAudioBytes = new Uint8Array(64);
		smallAudioBytes.set(new TextEncoder().encode("RIFF1234WAVE"));
		const smallAudio = await blobs.put(smallAudioBytes, { mimeType: "audio/wav" });
		const bigSize = HOOK_MEDIA_INLINE_MAX_BYTES + 1;
		const bigImageBytes = new Uint8Array(bigSize);
		bigImageBytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
		const bigImage = await blobs.put(bigImageBytes, { mimeType: "image/png" });
		const bigVideoSha = "1".repeat(64);
		const bigDocSha = "2".repeat(64);
		const bigAudioSha = "3".repeat(64);
		const storedSmallPdf = {
			type: "document" as const,
			filename: "small.pdf",
			mimeType: "application/pdf",
			blobRef: smallPdf.ref,
			sha256: smallPdf.sha256,
			size: smallPdf.size,
		};
		const storedSmallAudio = {
			type: "audio" as const,
			mimeType: "audio/wav",
			durationSec: 2,
			blobRef: smallAudio.ref,
			sha256: smallAudio.sha256,
			size: smallAudio.size,
		};
		const storedBigVideo = {
			type: "video" as const,
			filename: "big.mov",
			mimeType: "video/quicktime",
			blobRef: `sha256-${bigVideoSha}` as const,
			sha256: bigVideoSha,
			size: bigSize,
		};
		const storedBigDoc = {
			type: "document" as const,
			filename: "big.pdf",
			mimeType: "application/pdf",
			blobRef: `sha256-${bigDocSha}` as const,
			sha256: bigDocSha,
			size: bigSize,
		};
		const storedBigImage = {
			type: "image" as const,
			mimeType: "image/png",
			blobRef: bigImage.ref,
			sha256: bigImage.sha256,
			size: bigImage.size,
		};
		const storedBigAudio = {
			type: "audio" as const,
			mimeType: "audio/wav",
			durationSec: 600,
			blobRef: `sha256-${bigAudioSha}` as const,
			sha256: bigAudioSha,
			size: bigSize,
		};
		const messages: PersistedMessage[] = [
			{
				role: "user",
				timestamp: 1,
				content: [storedSmallPdf, storedSmallAudio, storedBigVideo, storedBigDoc, storedBigImage, storedBigAudio],
			},
		];
		const read = vi.spyOn(blobs, "read");
		const files = new WeakMap<object, StoredMedia>();
		const hook = await materializeHookMessages(
			{ ...model(), input: ["text", "image", "audio", "video", "document"] },
			messages,
			blobs,
			files,
		);
		expect(read.mock.calls.map(([ref]) => ref)).toEqual([smallPdf.ref, smallAudio.ref, bigImage.ref]);
		expect(read).not.toHaveBeenCalledWith(storedBigVideo.blobRef);
		expect(read).not.toHaveBeenCalledWith(storedBigDoc.blobRef);
		expect(read).not.toHaveBeenCalledWith(storedBigAudio.blobRef);
		const content = hook[0]?.content;
		if (!Array.isArray(content)) {
			throw new Error("Expected array content");
		}
		expect(content).toEqual([
			{
				type: "document",
				filename: "small.pdf",
				mimeType: "application/pdf",
				data: Buffer.from(smallPdfBytes).toString("base64"),
			},
			{
				type: "audio",
				mimeType: "audio/wav",
				durationSec: 2,
				data: Buffer.from(smallAudioBytes).toString("base64"),
			},
			{
				type: "video",
				filename: "big.mov",
				mimeType: "video/quicktime",
				source: { kind: "file", path: storedBigVideo.blobRef, size: bigSize, mtimeMs: 0 },
			},
			{
				type: "document",
				filename: "big.pdf",
				mimeType: "application/pdf",
				source: { kind: "file", path: storedBigDoc.blobRef, size: bigSize, mtimeMs: 0 },
			},
			{
				type: "image",
				mimeType: "image/png",
				data: Buffer.from(bigImageBytes).toString("base64"),
			},
			storedBigAudio,
		]);
		expect("data" in content[5]).toBe(false);
		expect(files.get(content[0])).toEqual(storedSmallPdf);
		expect(files.get(content[1])).toEqual(storedSmallAudio);
		expect(files.get(content[2])).toEqual(storedBigVideo);
		expect(files.get(content[3])).toEqual(storedBigDoc);
		expect(files.get(content[4])).toEqual(storedBigImage);
		expect(files.get(content[5])).toEqual(storedBigAudio);
	});
});
