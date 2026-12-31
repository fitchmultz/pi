import { type DocumentAttachment, type InputContent, normalizeContext, type VideoContent } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	createRequestImageFitCache,
	fitContextImagesToRequestLimit,
	measureInlineRequestBytes,
} from "../src/core/request-image-budget.ts";
import { imagePart, makeModel, makeNoisyPngBase64, toolResultWithImage } from "./request-image-budget-fixtures.ts";

describe("mixed media request budgets", () => {
	const img1 = makeNoisyPngBase64(320, 200, 1);

	const pdf = { type: "document", filename: "résumé.pdf", mimeType: "application/pdf" } as const;
	const file = { kind: "file", path: "/private/report.pdf", size: 3001, mtimeMs: 123 } as const;

	it("sizes local documents as inline data, including page options, and URIs as references", async () => {
		const options = { startPage: 2, endPage: 3 };
		const local: DocumentAttachment = { ...pdf, source: file, options };
		const inline: DocumentAttachment = { ...pdf, data: Buffer.alloc(file.size).toString("base64"), options };
		const uri: DocumentAttachment = { ...pdf, source: { kind: "uri", uri: "https://example.com/report.pdf" } };
		const context = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [uri, local] }],
		});
		const maxRequestBytes = Buffer.byteLength(JSON.stringify([{ role: "user", content: [uri, inline] }]));
		expect(measureInlineRequestBytes(context.messages)).toBe(maxRequestBytes);
		const model = makeModel({ input: ["text", "document"], inputLimits: { maxRequestBytes } });
		expect(await fitContextImagesToRequestLimit(model, context)).toBe(context);
		const smaller = { ...model, inputLimits: { maxRequestBytes: 500 } };
		const fitted = await fitContextImagesToRequestLimit(smaller, context);
		expect(fitted.messages[0].content).toEqual([
			uri,
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
		]);
		expect(context.messages[0].content).toEqual([uri, local]);
	});

	it("keeps the newest documents and recordings in order across user and tool messages", async () => {
		const data = Buffer.alloc(file.size).toString("base64");
		const audio = { type: "audio", mimeType: "audio/wav", data } as const;
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data };
		const old: DocumentAttachment = { ...pdf, data };
		const latest: DocumentAttachment = { ...pdf, source: file };
		const caption = { type: "text", text: "compare" } as const;
		const context = normalizeContext({
			messages: [
				{ role: "user", timestamp: 1, content: [audio, old] },
				{ ...toolResultWithImage("docs", img1), content: [video, caption, latest] },
			],
		});
		const model = makeModel({
			input: ["text", "audio", "video", "document"],
			inputLimits: { maxRequestBytes: 9000 },
		});
		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted.messages[0].content).toEqual([
			{ type: "text", text: "[Audio omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
		]);
		expect(fitted.messages[1]).toBe(context.messages[1]);
		expect(measureInlineRequestBytes(fitted.messages)).toBeLessThanOrEqual(9000);
	});

	it("keeps a reserved document when a newer image cannot shrink enough", async () => {
		const document: DocumentAttachment = { ...pdf, source: file };
		const context = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [document, imagePart(img1)] }],
		});
		const maxRequestBytes = measureInlineRequestBytes([
			{
				role: "user",
				timestamp: 1,
				content: [document, { type: "text", text: "[Image omitted: exceeds model request size limit.]" }],
			},
		]);
		const model = makeModel({ input: ["text", "image", "document"], inputLimits: { maxRequestBytes } });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted.messages[0].content).toEqual([
			document,
			{ type: "text", text: "[Image omitted: exceeds model request size limit.]" },
		]);
	});

	it("omits an unfit local document before resizing a fitting image", async () => {
		const document: DocumentAttachment = { ...pdf, source: { ...file, size: img1.length } };
		const image = imagePart(img1);
		const context = normalizeContext({ messages: [{ role: "user", timestamp: 1, content: [image, document] }] });
		const model = makeModel({
			input: ["text", "image", "document"],
			inputLimits: { maxRequestBytes: img1.length + 500 },
		});
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			image,
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
		]);
		expect(cache.size).toBe(0);
	});

	it("budgets audio bytes oldest first without applying image count or resize limits to audio", async () => {
		const audio = { type: "audio" as const, data: Buffer.alloc(3000).toString("base64"), mimeType: "audio/wav" };
		const model = makeModel({
			input: ["text", "audio"],
			inputLimits: { maxRequestBytes: 5000 },
		});
		const context = normalizeContext({
			messages: [
				{ role: "user", timestamp: 1, content: [audio] },
				{ ...toolResultWithImage("call", img1), content: [audio] },
			],
		});
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			{ type: "text", text: "[Audio omitted: exceeds model request size limit.]" },
		]);
		expect(fitted.messages[1].content).toEqual([audio]);
		expect(context.messages[0].content).toEqual([audio]);
		const mixed = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [audio, imagePart("YWJj"), audio] }],
		});
		const mixedModel = makeModel({
			input: ["text", "image", "audio"],
			inputLimits: { maxRequestBytes: 9000, images: { maxPerMessage: 1, maxPerRequest: 1, maxBase64Bytes: 4 } },
		});
		expect(await fitContextImagesToRequestLimit(mixedModel, mixed, cache)).toBe(mixed);
		expect(cache.size).toBe(0);
	});

	it.each([
		["openai-responses", "audio/flac"],
		["openai-codex-responses", "audio/flac"],
		["azure-openai-responses", "audio/flac"],
		["openai-completions", "audio/mp4"],
	] as const)("keeps a fitting WAV when a later recording cannot be sent via %s", async (api, mimeType) => {
		const model = makeModel({ api, input: ["text", "audio"], inputLimits: { maxRequestBytes: 1000 } });
		const wav = { type: "audio" as const, mimeType: "audio/wav", data: Buffer.alloc(450).toString("base64") };
		const unsupported = { ...wav, mimeType, data: Buffer.alloc(1500).toString("base64") };
		const context = normalizeContext({ messages: [{ role: "user", timestamp: 1, content: [wav, unsupported] }] });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		const fittedContent = fitted.messages[0].content;
		if (!Array.isArray(fittedContent)) {
			throw new Error("Expected array content");
		}
		expect(fittedContent).toHaveLength(2);
		expect(fittedContent[0]).toEqual(wav);
		expect(Object.keys(fittedContent[1]).toSorted()).toEqual(["text", "type"]);
		expect(fittedContent[1].type).toBe("text");
		if (fittedContent[1].type !== "text") {
			throw new Error("Expected text omission block");
		}
		expect(fittedContent[1].text).toContain("audio omitted");
		expect(context.messages[0].content).toEqual([wav, unsupported]);
	});

	it("does not resize an image to make room for an unsupported tool recording", async () => {
		const model = makeModel({
			api: "openai-responses",
			input: ["text", "image", "audio"],
			inputLimits: { maxRequestBytes: img1.length + 1000 },
		});
		const image = imagePart(img1);
		const flac = { type: "audio" as const, mimeType: "audio/flac", data: Buffer.alloc(3000).toString("base64") };
		const context = normalizeContext({
			messages: [{ ...toolResultWithImage("clip", img1), content: [image, flac] }],
		});
		const fitted = await fitContextImagesToRequestLimit(model, context);
		const fittedContent = fitted.messages[0].content;
		if (!Array.isArray(fittedContent)) {
			throw new Error("Expected array content");
		}
		expect(fittedContent).toHaveLength(2);
		expect(fittedContent[0]).toEqual(image);
		expect(Object.keys(fittedContent[1]).toSorted()).toEqual(["text", "type"]);
		expect(fittedContent[1].type).toBe("text");
		if (fittedContent[1].type !== "text") {
			throw new Error("Expected text omission block");
		}
		expect(fittedContent[1].text).toContain("audio omitted");
		expect(await fitContextImagesToRequestLimit(makeModel({ input: ["text", "image", "audio"] }), context)).toBe(
			context,
		);
	});

	it("counts the full omission text when it is larger than a short unsupported clip", async () => {
		const wav = { type: "audio" as const, mimeType: "audio/wav", data: Buffer.alloc(450).toString("base64") };
		const flac = { type: "audio" as const, mimeType: "audio/flac", data: "YQ==" };
		const message = { role: "user" as const, content: [wav, flac] };
		const maxRequestBytes = Buffer.byteLength(JSON.stringify([message])) + 1;
		const model = makeModel({ api: "openai-responses", input: ["text", "audio"], inputLimits: { maxRequestBytes } });
		const context = normalizeContext({ messages: [{ ...message, timestamp: 1 }] });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		const fittedContent = fitted.messages[0].content;
		if (!Array.isArray(fittedContent)) {
			throw new Error("Expected array content");
		}
		expect(fittedContent).toHaveLength(2);
		expect(fittedContent[0]).toEqual({ type: "text", text: "[Audio omitted: exceeds model request size limit.]" });
		expect(Object.keys(fittedContent[1]).toSorted()).toEqual(["text", "type"]);
		expect(fittedContent[1].type).toBe("text");
		if (fittedContent[1].type !== "text") {
			throw new Error("Expected text omission block");
		}
		expect(fittedContent[1].text).toContain("audio omitted");
	});

	it("projects unsupported audio before sizing images and preserves the original for a model switch", async () => {
		const audio = { type: "audio" as const, data: Buffer.alloc(3000).toString("base64"), mimeType: "audio/wav" };
		const image = imagePart("YWJj");
		const context = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [audio, image] }],
		});
		const model = makeModel({ inputLimits: { maxRequestBytes: 500 } });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted.messages[0].content).toEqual([
			{ type: "text", text: "(audio omitted: model does not support audio)" },
			image,
		]);
		expect(context.messages[0].content).toEqual([audio, image]);
	});

	it("measures video files as inline data and prepared references only at their serialized size", async () => {
		const videoFile = {
			type: "video",
			mimeType: "video/mp4",
			source: { kind: "file", path: "/private/clip.mp4", size: 3001, mtimeMs: 123 },
			options: { fps: 2 },
		} satisfies VideoContent;
		const inline: VideoContent = {
			type: "video",
			mimeType: videoFile.mimeType,
			data: Buffer.alloc(videoFile.source.size).toString("base64"),
			options: videoFile.options,
		};
		const uri: VideoContent = {
			type: "video",
			mimeType: videoFile.mimeType,
			source: { kind: "uri", uri: "gs://b/v" },
		};
		const client: VideoContent = {
			type: "video",
			mimeType: videoFile.mimeType,
			source: { kind: "client", videoId: "id" },
		};
		const context = (video: VideoContent) =>
			normalizeContext({
				messages: [
					{ role: "user", timestamp: 1, content: [uri, video] },
					{ ...toolResultWithImage("call", img1, { local: img1 }), content: [client] },
				],
			});
		const prepared = context(uri);
		const bytes = measureInlineRequestBytes(prepared.messages);
		expect(bytes).toBe(
			Buffer.byteLength(
				JSON.stringify([
					{ role: "user", content: [uri, uri] },
					{ role: "toolResult", toolCallId: "call", toolName: "read", isError: false, content: [client] },
				]),
			),
		);
		expect(measureInlineRequestBytes(context(videoFile).messages)).toBe(
			measureInlineRequestBytes(context(inline).messages),
		);
		expect(measureInlineRequestBytes(context(videoFile).messages)).toBeGreaterThan(4000);
		const model = makeModel({ input: ["text", "video"], inputLimits: { maxRequestBytes: 500 } });
		expect(await fitContextImagesToRequestLimit(model, prepared)).toBe(prepared);
		expect((await fitContextImagesToRequestLimit(model, context(inline))).messages[0].content).toEqual([
			uri,
			{ type: "text", text: "[Video omitted: exceeds model request size limit.]" },
		]);
		const unsupported = await fitContextImagesToRequestLimit(makeModel(), prepared);
		expect(unsupported.messages.map((message) => message.content)).toEqual([
			[{ type: "text", text: "(video omitted: model does not support video)" }],
			[{ type: "text", text: "(tool video omitted: model does not support video)" }],
		]);
		expect(prepared.messages.map((message) => message.content)).toEqual([[uri, uri], [client]]);
	});

	it("omits unfit video before resizing images and keeps the original for a model switch", async () => {
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "YWJj".repeat(img1.length) };
		const image = imagePart(img1);
		const context = normalizeContext({ messages: [{ role: "user", timestamp: 1, content: [image, video] }] });
		const model = makeModel({
			input: ["text", "image", "video"],
			inputLimits: { maxRequestBytes: img1.length + 500 },
		});
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			image,
			{ type: "text", text: "[Video omitted: exceeds model request size limit.]" },
		]);
		expect(cache.size).toBe(0);
		expect(context.messages[0].content).toEqual([image, video]);
		expect(
			await fitContextImagesToRequestLimit({ ...model, inputLimits: { maxRequestBytes: 2_000_000 } }, context),
		).toBe(context);
	});

	it.each([1, 2])("preserves a newer image over budget with %i audio attachments", async (count) => {
		const model = makeModel({
			input: ["text", "image", "audio"],
			inputLimits: { maxRequestBytes: img1.length * 2 * count },
		});
		const clips = Array.from({ length: count }, (_, index) => ({
			type: "audio" as const,
			mimeType: "audio/wav",
			data: Buffer.alloc(img1.length * 2, index).toString("base64"),
		}));
		const image = imagePart(img1);
		const context = normalizeContext({
			messages: [
				{ role: "user", timestamp: 1, content: clips },
				{ role: "user", timestamp: 2, content: [image] },
			],
		});
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			{ type: "text", text: "[Audio omitted: exceeds model request size limit.]" },
			...clips.slice(1),
		]);
		expect(fitted.messages[1].content[0]).toBe(image);
		expect(cache.size).toBe(0);
		expect(context.messages[0].content[0]).toMatchObject({ type: "audio" });
	});

	it("omits media without resizing or changing history when text alone already exceeds maxRequestBytes", async () => {
		const model = makeModel({
			input: ["text", "image", "audio", "video", "document"],
			inputLimits: { maxRequestBytes: 5_000 },
		});
		const text = { type: "text", text: "a".repeat(10_000) } as const;
		const content: InputContent[] = [
			text,
			imagePart(img1),
			{ type: "audio", mimeType: "audio/wav", data: "YQ==" },
			{ type: "video", mimeType: "video/mp4", data: "Yg==" },
			{ ...pdf, source: file },
		];
		const context = normalizeContext({
			messages: [{ role: "user", content, timestamp: Date.now() }],
		});

		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			text,
			{ type: "text", text: "[Image omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Audio omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Video omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
		]);
		expect(cache.size).toBe(0);
		expect(context.messages[0].content).toEqual(content);
	});
});
