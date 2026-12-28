import { expect, it } from "vitest";
import type { Message } from "../src/types.ts";
import { measureInlineRequestBytes, roughWireUpperBoundBytes } from "../src/utils/request-media-budget.ts";

it("bounds image dimensions and recording names even when many attachments share one envelope", () => {
	const image = {
		type: "image",
		mimeType: "image/png",
		data: "AAAA",
		width: 1280,
		height: 720,
		resolution: "high",
	} as const;
	const audio = {
		type: "audio",
		mimeType: "audio/wav",
		data: "AAAA",
		durationSec: 1,
		filename: "録音 01.wav",
	} as const;
	for (const part of [image, audio]) {
		const messages: Message[] = [{ role: "user", timestamp: 0, content: Array.from({ length: 12 }, () => part) }];
		expect(roughWireUpperBoundBytes(messages)).toBeGreaterThanOrEqual(measureInlineRequestBytes(messages));
	}
});
