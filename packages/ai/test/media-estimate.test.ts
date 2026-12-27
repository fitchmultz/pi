import { describe, expect, it } from "vitest";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { AudioContent, DocumentAttachment, ImageContent, VideoContent } from "../src/types.ts";
import { estimateContextTokens, estimateInputContentChars, estimateMediaTokens } from "../src/utils/estimate.ts";

const google = getBuiltinModel("google", "gemini-4-carbon");
const audio: AudioContent = { type: "audio", mimeType: "audio/wav", data: "", durationSec: 60 };
const image: ImageContent = { type: "image", mimeType: "image/png", data: "", width: 281, height: 280 };
const pdf: DocumentAttachment = {
	type: "document",
	filename: "file.pdf",
	mimeType: "application/pdf",
	data: "",
	pageCount: 10,
};
const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "", durationSec: 60 };

describe("media context estimates", () => {
	it.each(["gemini-3.8-flash", "gemini-4-carbon", "gemini-pro-latest"])(
		"uses %s request defaults and selected layers",
		(id) => {
			const model = { ...google, id };
			const options = { startSec: 15.5, endSec: 38.5, fps: 24 };
			expect(estimateMediaTokens({ ...video, options }, model)).toBe(23 * (24 * 280 + 25));
			const frames: VideoContent = { ...video, options: { ...options, resolution: "high", layers: ["frames"] } };
			expect(estimateContextTokens([{ role: "user", content: [frames], timestamp: 1 }], model).tokens).toBe(
				23 * 24 * 280,
			);
			expect(estimateMediaTokens({ ...video, options: { ...options, resolution: "low" } }, model)).toBe(
				23 * (24 * 70 + 25),
			);
			expect(estimateMediaTokens({ ...video, options: { ...options, layers: ["audio"] } }, model)).toBe(23 * 25);
			expect(estimateMediaTokens({ ...video, options: { processing: "static" } }, model)).toBe(60 * (280 + 25));
			expect(estimateMediaTokens(video, model)).toBe(60 * (280 + 25));
			for (const processing of ["auto", "agentic"] as const) {
				expect(estimateMediaTokens({ ...video, options: { processing } }, model)).toBe(18_300);
				expect(estimateMediaTokens({ ...video, durationSec: 3600, options: { processing } }, model)).toBe(
					3600 * (280 + 25),
				);
			}
			expect(estimateMediaTokens(audio, model)).toBe(1500);
			expect(estimateMediaTokens(image, model)).toBe(1120);
			expect(estimateMediaTokens({ ...image, resolution: "medium" }, model)).toBe(560);
			expect(estimateMediaTokens({ ...image, resolution: "low" }, model)).toBe(280);
			expect(estimateMediaTokens(pdf, model)).toBe(5600);
			expect(
				estimateMediaTokens({ ...pdf, resolution: "high", options: { startPage: 8, endPage: 12 } }, model),
			).toBe(3360);
		},
	);

	it("keeps Gemini 2 rates and model-free estimates distinct", () => {
		const model = { ...google, id: "gemini-2.5-pro" };
		expect(estimateMediaTokens(video, model)).toBe(60 * (258 + 32));
		expect(estimateMediaTokens({ ...video, options: { resolution: "low" } }, model)).toBe(60 * (66 + 32));
		expect(estimateMediaTokens(image, model)).toBe(258);
		expect(estimateMediaTokens(audio, model)).toBe(1920);
		expect(estimateInputContentChars([video])).toBe(4800);
	});

	it("keeps unknown recording lengths and page counts bounded until a provider receipt arrives", () => {
		const source = { kind: "uri" as const, uri: "https://example.org/media" };
		expect(estimateMediaTokens({ type: "video", source, mimeType: "video/mp4", options: { fps: 24 } }, google)).toBe(
			1200,
		);
		expect(
			estimateMediaTokens({ type: "document", source, mimeType: "application/pdf", filename: "file.pdf" }, google),
		).toBe(1200);
	});

	it("uses context units rather than billing multipliers for OpenAI and Claude", () => {
		const openai = getBuiltinModel("openai", "gpt-6.3-astra");
		const claude = getBuiltinModel("anthropic", "claude-sonnet-5-5");
		expect(estimateMediaTokens(audio, openai)).toBe(600);
		expect(estimateMediaTokens(image, openai)).toBe(9 * 9);
		expect(estimateMediaTokens({ ...image, width: 4096, height: 4096 }, openai)).toBe(1536);
		expect(estimateMediaTokens(image, claude)).toBe(11 * 10);
		expect(estimateMediaTokens(pdf, claude)).toBe(16_000);
	});
});
