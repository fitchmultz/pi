import { describe, expect, expectTypeOf, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "../src/providers/faux.ts";
import type {
	AudioContent,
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
import { projectGatewayMessages, transformMessages } from "../src/utils/transform-messages.ts";
import { isVideoContent } from "../src/utils/validation.ts";

const audio: AudioContent = { type: "audio", mimeType: "audio/wav", data: "UklGRg==" };
const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
const video: VideoContent = {
	type: "video",
	mimeType: "video/mp4",
	source: { kind: "file", path: "/clips/scene.mp4", size: 42, mtimeMs: 123 },
	options: { startSec: 1, endSec: 4, resolution: "high" },
};
const text = (text: string): TextContent => ({ type: "text", text });
const input: InputContent[] = [text("Listen"), audio, audio, image, text("Again"), audio];
const transcript: Message[] = [
	{ role: "user", content: input, timestamp: 0 },
	fauxAssistantMessage(fauxToolCall("read", {}, { id: "call" }), { stopReason: "toolUse" }),
	{ role: "toolResult", toolCallId: "call", toolName: "read", content: input, isError: false, timestamp: 1 },
];

function model(input: ModelInputModality[]) {
	return fauxProvider({ models: [{ id: "custom", input }] }).getModel();
}

describe("video replay", () => {
	const mixed = [text("Watch"), video, video, audio, image, text("Again"), video];
	const messages: Message[] = [
		{ role: "user", content: mixed, timestamp: 0 },
		transcript[1],
		{ role: "toolResult", toolCallId: "call", toolName: "read", content: mixed, isError: false, timestamp: 1 },
	];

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
			expect(all[index].content).toBe(mixed);
		}
	});

	it("never sends a video as an image even when a custom Mistral model advertises video", async () => {
		const target = {
			...model(["text", "image", "video"]),
			api: "mistral-conversations" as const,
			provider: "custom",
		};
		let payload: unknown;
		await streamSimple(
			target,
			{ messages },
			{
				apiKey: "test-key",
				onPayload: (request) => {
					payload = request;
					throw new Error("Captured before dispatch");
				},
			},
		).result();
		expect(payload).toHaveProperty("messages.0.content.1.text", "(video omitted: model does not support video)");
		expect(payload).toHaveProperty(
			"messages.2.content.0.text",
			expect.stringContaining("(tool video omitted: model does not support video)"),
		);
	});

	it("budgets both references and inline bytes as attachments, never as text", () => {
		const inline: VideoContent = { type: "video", mimeType: "video/mp4", data: "YWFh".repeat(1000) };
		const tokens = estimateMessageTokens({ role: "user", timestamp: 0, content: [video] });
		expect(tokens).toBeGreaterThan(0);
		expect(estimateMessageTokens({ role: "user", timestamp: 0, content: [inline] })).toBe(tokens);
		expect(contentText([video, inline, text("Watch")])).toBe("Watch");
	});
});

describe("audio replay", () => {
	it("preserves each supported modality and the canonical transcript when switching models", () => {
		for (const images of [true, false]) {
			for (const audioInput of [true, false]) {
				const modalities: ModelInputModality[] = ["text"];
				if (images) modalities.push("image");
				if (audioInput) modalities.push("audio");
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

	it.each([
		["anthropic-messages", "content.1.text"],
		["bedrock-converse-stream", "toolResult.content.1.text"],
		["mistral-conversations", "text"],
	] as const)(
		"never labels audio as an image on %s even when a custom model declares audio",
		async (api, toolTextPath) => {
			const target = { ...model(["text", "image", "audio"]), api, provider: "custom" };
			let payload: unknown;
			await streamSimple(
				target,
				{ messages: transcript },
				{
					apiKey: "test-key",
					cacheRetention: "none",
					onPayload: (request) => {
						payload = request;
						throw new Error("Captured before dispatch");
					},
				},
			).result();
			expect(payload).toHaveProperty("messages.0.content.1.text", "(audio omitted: model does not support audio)");
			expect(payload).toHaveProperty(
				`messages.2.content.0.${toolTextPath}`,
				expect.stringContaining("(tool audio omitted: model does not support audio)"),
			);
		},
	);

	it("keeps base64 out of extracted text and token estimates", () => {
		expect(contentText(input)).toBe("Listen\nAgain");
		const message: Message = { role: "user", timestamp: 0, content: [audio] };
		const tokens = estimateMessageTokens(message);
		expect(tokens).toBeGreaterThan(0);
		expect(estimateMessageTokens({ ...message, content: [{ ...audio, data: audio.data.repeat(1000) }] })).toBe(
			tokens,
		);
	});
});
