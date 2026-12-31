import { expect, it } from "vitest";
import type { InputContent, Message } from "../src/types.ts";
import { measureInlineRequestBytes, roughWireUpperBoundBytes } from "../src/utils/request-media-budget.ts";

it.each<[string, number, InputContent]>([
	[
		"image dimensions and resolution across one envelope",
		12,
		{ type: "image", mimeType: "image/png", data: "AAAA", width: 1280, height: 720, resolution: "high" },
	],
	[
		"audio duration metadata across one envelope",
		12,
		{ type: "audio", mimeType: "audio/wav", data: "AAAA", durationSec: 1 },
	],
	[
		"multibyte document filenames across one envelope",
		12,
		{ type: "document", mimeType: "application/pdf", data: "AAAA", pageCount: 1, filename: "録音 01.pdf" },
	],
	[
		"multi-part JSON separators for many inline images",
		128,
		{ type: "image", mimeType: "image/png", data: "A".repeat(1024) },
	],
])("roughWireUpperBoundBytes upper-bounds measureInlineRequestBytes for %s", (_name, count, part) => {
	const messages: Message[] = [{ role: "user", timestamp: 0, content: Array.from({ length: count }, () => part) }];
	expect(roughWireUpperBoundBytes(messages)).toBeGreaterThanOrEqual(measureInlineRequestBytes(messages));
});
