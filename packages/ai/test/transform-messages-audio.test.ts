import { describe, expect, expectTypeOf, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "../src/providers/faux.ts";
import type {
	AudioContent,
	DocumentAttachment,
	ImageContent,
	InputContent,
	JsonInputContent,
	JsonValue,
	Message,
	ModelInputModality,
	TextContent,
	VideoContent,
} from "../src/types.ts";
import { estimateMessageTokens } from "../src/utils/estimate.ts";
import { contentText } from "../src/utils/text.ts";
import {
	downgradeUnsupportedMedia,
	projectGatewayMessages,
	projectTextAndImages,
	transformMessages,
	withoutDocuments,
} from "../src/utils/transform-messages.ts";
import { isVideoContent } from "../src/utils/validation.ts";

const audio: AudioContent = { type: "audio", mimeType: "audio/wav", data: "UklGRg==" };
const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
const video: VideoContent = {
	type: "video",
	mimeType: "video/mp4",
	source: { kind: "file", path: "/clips/scene.mp4", size: 42, mtimeMs: 123 },
	options: { startSec: 1, endSec: 4, resolution: "high" },
};
const text = (value: string): TextContent => ({ type: "text", text: value });
const input: InputContent[] = [text("Listen"), audio, audio, image, text("Again"), audio];
const toolCallTurn = fauxAssistantMessage(fauxToolCall("read", {}, { id: "call" }), { stopReason: "toolUse" });

function makeTranscript(content: InputContent[]): Message[] {
	return [
		{ role: "user", content, timestamp: 0 },
		toolCallTurn,
		{ role: "toolResult", toolCallId: "call", toolName: "read", content, isError: false, timestamp: 1 },
	];
}

const transcript = makeTranscript(input);
const pdf = { type: "document", filename: "map.pdf", mimeType: "application/pdf" } as const;
const inlinePdf: DocumentAttachment = { ...pdf, data: "JVBERg==" };
const filePdf: DocumentAttachment = {
	...pdf,
	source: { kind: "file", path: "/private/map.pdf", size: 4, mtimeMs: 123 },
};
const mixedDocuments = [text("Read"), filePdf, inlinePdf, audio, image, video, text("Again"), filePdf];
const mixedVideos = [text("Watch"), video, video, audio, image, text("Again"), video];

function model(modalities: ModelInputModality[]) {
	return fauxProvider({ models: [{ id: "custom", input: modalities }] }).getModel();
}

describe("document replay", () => {
	const messages = makeTranscript(mixedDocuments);

	it("omits unsupported runs by role without changing replay when switching back", () => {
		const omitted = transformMessages(messages, model(["text", "audio", "image", "video"]));
		for (const index of [0, 2]) {
			const note = text(`(${index === 0 ? "" : "tool "}document omitted: model does not support documents)`);
			expect(omitted[index].content).toEqual([text("Read"), note, audio, image, video, text("Again"), note]);
		}
		const all = model(["text", "audio", "image", "video", "document"]);
		expect(downgradeUnsupportedMedia(messages, all)).toBe(messages);
		expect(transformMessages(messages, all)[2].content).toBe(mixedDocuments);
		expect(withoutDocuments([image, filePdf], "user")).toEqual([
			image,
			text("(document omitted: model does not support documents)"),
		]);
		expect(projectTextAndImages(mixedDocuments, "user").map((block) => block.type)).toEqual([
			"text",
			"text",
			"text",
			"image",
			"text",
			"text",
			"text",
		]);
	});

	it("forwards only portable inline documents through the gateway", () => {
		const target = { ...model(["text", "document"]), api: "pi-messages" as const };
		const content = [
			filePdf,
			{ ...inlinePdf, filename: "C:\\private\\map.pdf" },
			{ ...inlinePdf, options: { startPage: 2 } },
		];
		const projected = projectGatewayMessages([{ role: "user", content, timestamp: 0 }], target);
		const documentOmittedText: unknown = expect.stringContaining("document omitted:");
		expect(projected[0].content).toEqual([
			{ type: "text", text: documentOmittedText },
			inlinePdf,
			{ type: "text", text: documentOmittedText },
		]);
	});

	it("keeps the newest five eligible Bedrock documents in original order across user and tool messages", () => {
		const target = getBuiltinModel("amazon-bedrock", "amazon.nova-pro-v1:0");
		const files = Array.from({ length: 5 }, (_, i) => ({ ...inlinePdf, filename: `${i}.pdf` }));
		const projected = transformMessages(
			[
				{ role: "user", content: files, timestamp: 0 },
				toolCallTurn,
				{
					role: "toolResult",
					toolCallId: "call",
					toolName: "read",
					content: [inlinePdf],
					isError: false,
					timestamp: 1,
				},
			],
			target,
		);
		const documentOmittedText: unknown = expect.stringContaining("document omitted:");
		expect(projected[0].content).toEqual([{ type: "text", text: documentOmittedText }, ...files.slice(1)]);
		expect(projected[2].content).toEqual([inlinePdf]);
	});

	it("budgets OpenAI file bytes newest first without charging rejected slices or displacing smaller files", () => {
		const target = getBuiltinModel("openai", "gpt-6.3-astra");
		const large = { ...filePdf, source: { ...filePdf.source, size: 30_000_000 } };
		const latest = { ...large, filename: "latest.pdf" };
		const content = [inlinePdf, large, text("Compare"), latest, { ...large, options: { endPage: 3 } }];
		const projected = downgradeUnsupportedMedia([{ role: "user", content, timestamp: 0 }], target);
		const documentOmittedText: unknown = expect.stringContaining("document omitted:");
		const omitted = { type: "text", text: documentOmittedText };
		expect(projected[0].content).toEqual([inlinePdf, omitted, text("Compare"), latest, omitted]);
	});
});

describe("video replay", () => {
	const messages = makeTranscript(mixedVideos);

	it("accepts deferred previews and each reference at untyped boundaries without coercion", () => {
		expectTypeOf<JsonInputContent<VideoContent> & { note: string }>().toExtend<JsonValue>();
		expectTypeOf<JsonInputContent[]>().toExtend<JsonValue>();
		const inline = { type: "video", mimeType: "video/mp4", data: "" };
		expect(isVideoContent(inline)).toBe(true);
		expect(isVideoContent(video)).toBe(true);
		expect(isVideoContent({ ...video, source: { kind: "uri", uri: "gs://bucket/clip.mp4" } })).toBe(true);
		expect(isVideoContent({ ...video, source: { kind: "client", videoId: "clip" } })).toBe(true);
		expect(isVideoContent({ ...video, data: "ZnR5cA==" })).toBe(false);
		expect(isVideoContent({ type: "video", mimeType: "video/mp4" })).toBe(false);
		expect(isVideoContent({ ...video, source: { kind: "file", path: "/clips/scene.mp4" } })).toBe(false);
		expect(isVideoContent({ ...video, options: { fps: "2" } })).toBe(false);
		expect(isVideoContent({ ...video, options: { layers: ["captions"] } })).toBe(false);
	});

	it("projects unsupported clips per role and restores the complete attachment after switching back", () => {
		const withoutVideo = transformMessages(messages, model(["text", "image", "audio"]));
		const videoOnly = transformMessages(messages, model(["text", "video"]));
		const all = transformMessages(messages, model(["text", "image", "audio", "video"]));
		for (const index of [0, 2]) {
			const prefix = index === 0 ? "" : "tool ";
			const omitted = text(`(${prefix}video omitted: model does not support video)`);
			expect(withoutVideo[index].content).toEqual([text("Watch"), omitted, audio, image, text("Again"), omitted]);
			expect(videoOnly[index].content).toEqual([
				text("Watch"),
				video,
				video,
				text(`(${prefix}audio omitted: model does not support audio)`),
				text(`(${prefix}image omitted: model does not support images)`),
				text("Again"),
				video,
			]);
			expect(all[index].content).toBe(mixedVideos);
		}
	});
});

describe("audio replay", () => {
	it("preserves each supported modality and the canonical transcript when switching models", () => {
		for (const images of [true, false]) {
			for (const audioInput of [true, false]) {
				const modalities: ModelInputModality[] = ["text"];
				if (images) {
					modalities.push("image");
				}
				if (audioInput) {
					modalities.push("audio");
				}
				const projected = transformMessages(transcript, model(modalities));
				for (const index of [0, 2]) {
					const prefix = index === 0 ? "" : "tool ";
					const omittedAudio = text(`(${prefix}audio omitted: model does not support audio)`);
					expect(projected[index].content).toEqual([
						text("Listen"),
						...(audioInput ? [audio, audio] : [omittedAudio]),
						images ? image : text(`(${prefix}image omitted: model does not support images)`),
						text("Again"),
						audioInput ? audio : omittedAudio,
					]);
				}
			}
		}
		expect(projectGatewayMessages(transcript, model(["audio"]))).toBe(transcript);
		expect(transcript[0].content).toEqual([text("Listen"), audio, audio, image, text("Again"), audio]);
		expect(transcript[2].content).toBe(input);
	});
});

describe("cross-modality wire and token guards", () => {
	const inlineVideo: VideoContent = { type: "video", mimeType: "video/mp4", data: "YWFh".repeat(1000) };

	it.each<
		["audio" | "video", "anthropic-messages" | "bedrock-converse-stream" | "mistral-conversations", Message[], string]
	>([
		["audio", "anthropic-messages", transcript, "content.1.text"],
		["audio", "bedrock-converse-stream", transcript, "toolResult.content.1.text"],
		["audio", "mistral-conversations", transcript, "text"],
		["video", "mistral-conversations", makeTranscript(mixedVideos), "text"],
	])(
		"never labels %s as an image on %s even when a custom model declares it",
		async (modality, api, messages, toolTextPath) => {
			const target = { ...model(["text", "image", modality]), api, provider: "custom" };
			let payload: unknown;
			await streamSimple(
				target,
				{ messages },
				{
					apiKey: "test-key",
					cacheRetention: "none",
					onPayload: (request) => {
						payload = request;
						throw new Error("Captured before dispatch");
					},
				},
			).result();
			const expectedToolText: unknown = expect.stringContaining(
				`(tool ${modality} omitted: model does not support ${modality})`,
			);
			expect(payload).toHaveProperty(
				"messages.0.content.1.text",
				`(${modality} omitted: model does not support ${modality})`,
			);
			expect(payload).toHaveProperty(`messages.2.content.0.${toolTextPath}`, expectedToolText);
		},
	);

	it.each<[string, Message, Message, InputContent[], string]>([
		[
			"documents",
			{ role: "user", content: [filePdf], timestamp: 0 },
			{
				role: "toolResult",
				toolCallId: "call",
				toolName: "read",
				isError: false,
				timestamp: 1,
				content: [{ ...inlinePdf, data: "YWFh".repeat(10_000) }],
			},
			mixedDocuments,
			"Read\nAgain",
		],
		[
			"videos",
			{ role: "user", timestamp: 0, content: [video] },
			{ role: "user", timestamp: 0, content: [inlineVideo] },
			[video, inlineVideo, text("Watch")],
			"Watch",
		],
		[
			"audio",
			{ role: "user", timestamp: 0, content: [audio] },
			{ role: "user", timestamp: 0, content: [{ ...audio, data: audio.data.repeat(1000) }] },
			input,
			"Listen\nAgain",
		],
	])("keeps %s base64 out of extracted text and token estimates", (_label, baseline, largeInline, mixed, expected) => {
		expect(contentText(mixed)).toBe(expected);
		const tokens = estimateMessageTokens(baseline);
		expect(tokens).toBeGreaterThan(0);
		expect(estimateMessageTokens(largeInline)).toBe(tokens);
	});
});
