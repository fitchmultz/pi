import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "../src/providers/faux.ts";
import type {
	AudioContent,
	ImageContent,
	InputContent,
	Message,
	ModelInputModality,
	TextContent,
} from "../src/types.ts";
import { estimateMessageTokens } from "../src/utils/estimate.ts";
import { contentText } from "../src/utils/text.ts";
import { downgradeUnsupportedAudio, transformMessages } from "../src/utils/transform-messages.ts";

const audio: AudioContent = { type: "audio", mimeType: "audio/wav", data: "UklGRg==" };
const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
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
		expect(downgradeUnsupportedAudio(transcript, model(["audio"]))).toBe(transcript);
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
