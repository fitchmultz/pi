import { describe, expect, it } from "vitest";
import type { Api, DocumentAttachment, Model } from "../src/types.ts";
import {
	bedrockDocumentFormat,
	DOCUMENT_MIME_TYPES,
	documentByteLength,
	documentByteLimit,
	documentFilename,
	documentOmission,
	documentRequestLimits,
	documentUnsupportedReason,
} from "../src/utils/document.ts";

const gemini: Model<Api> = {
	api: "google-interactions",
	provider: "google",
	id: "gemini-helium",
	name: "Gemini Helium",
	baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
	input: ["text", "document"],
	reasoning: true,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1048576,
	maxTokens: 65536,
};
const vertex = { ...gemini, api: "google-vertex", provider: "google-vertex" };
const openai = { ...gemini, api: "openai-responses", provider: "openai", id: "gpt-6.3-astra" };
const bedrock = {
	...gemini,
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	id: "us.amazon.nova-pro-v1:0",
};

function local(format: keyof typeof DOCUMENT_MIME_TYPES, size = 42) {
	return {
		type: "document",
		filename: `report.${format}`,
		mimeType: DOCUMENT_MIME_TYPES[format],
		source: { kind: "file", path: `/private/report.${format}`, size, mtimeMs: 1 },
	} satisfies DocumentAttachment;
}

function supported(model: Model<Api>): string[] {
	return Object.entries(DOCUMENT_MIME_TYPES)
		.filter(
			([filename, mimeType]) =>
				documentUnsupportedReason(model, { type: "document", filename, mimeType, data: "YQ==" }) === undefined,
		)
		.map(([format]) => format);
}

describe("native document formats", () => {
	it("uses the model capability first and keeps portable attachments for custom and gateway APIs", () => {
		expect(supported({ ...gemini, input: ["text"] })).toEqual([]);
		for (const api of ["pi-messages", "faux"]) {
			expect(supported({ ...gemini, api })).toEqual(Object.keys(DOCUMENT_MIME_TYPES));
		}
		for (const mimeType of ["text/plain", "text/csv", "application/json", "application/octet-stream"]) {
			expect(documentUnsupportedReason(gemini, { ...local("pdf"), mimeType })).toContain("format");
		}
	});

	it("distinguishes OpenAI Responses from PDF-only routes even when they share the same adapter", () => {
		const office = ["pdf", "doc", "docx", "odt", "ppt", "pptx", "xls", "xlsx", "rtf"];
		expect(supported(openai)).toEqual(office);
		expect(supported({ ...openai, provider: "cloudflare-ai-gateway" })).toEqual(office);
		for (const provider of ["meta", "opencode", "opencode-go", "github-copilot"]) {
			expect(supported({ ...openai, provider })).toEqual(["pdf"]);
		}
		for (const api of ["openai-completions", "azure-openai-responses", "anthropic-messages"]) {
			expect(supported({ ...openai, api })).toEqual(["pdf"]);
		}
		expect(supported({ ...openai, api: "openai-codex-responses" })).toEqual([]);
		expect(supported({ ...openai, api: "mistral-conversations" })).toEqual([
			"pdf",
			"doc",
			"docx",
			"odt",
			"ppt",
			"pptx",
			"xlsx",
		]);
	});

	it("matches Office and page support to the selected Gemini endpoint", () => {
		const office = ["pdf", "doc", "docx", "dotx", "odt", "ppt", "pptx", "odp", "xls", "xlsx", "ods"];
		const page = { ...local("pptx"), options: { startPage: 2, endPage: 2 } };
		for (const id of ["gemini-helium", "gemini-4-helium", "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]) {
			expect(supported({ ...vertex, id })).toEqual(office);
			expect(documentUnsupportedReason({ ...vertex, id }, page)).toBeUndefined();
		}
		for (const id of ["gemini-3.5-flash", "gemini-4-argon"]) {
			const studio = { ...gemini, api: "google-generative-ai", id };
			expect(supported(studio)).toEqual(office);
			expect(documentUnsupportedReason(studio, page)).toBeUndefined();
			expect(supported({ ...vertex, id })).toEqual(["pdf"]);
			expect(documentUnsupportedReason({ ...vertex, id }, { ...local("pdf"), options: page.options })).toContain(
				"page",
			);
		}
		expect(documentUnsupportedReason({ ...gemini, id: "gemini-2.5-pro" }, page)).toContain("Gemini 3");
		expect(documentUnsupportedReason(openai, page)).toContain("page");
		expect(documentUnsupportedReason(gemini, { ...local("ods"), options: page.options })).toContain("spreadsheet");
	});

	it("keeps full files starting at page 1 even where page selections are unavailable", () => {
		const full = { ...local("pdf"), options: { startPage: 1 } };
		expect(documentUnsupportedReason(openai, full)).toBeUndefined();
		expect(documentUnsupportedReason({ ...vertex, id: "gemini-4-argon" }, full)).toBeUndefined();
		expect(documentUnsupportedReason(gemini, { ...local("xlsx"), options: full.options })).toBeUndefined();
		expect(documentUnsupportedReason(openai, { ...full, options: { startPage: 1, endPage: 1 } })).toContain("page");
	});

	it("accepts open-ended ranges but never widens invalid page selections", () => {
		for (const options of [{ startPage: 1 }, { endPage: 1 }, { startPage: 1, endPage: 1 }]) {
			expect(documentUnsupportedReason(gemini, { ...local("pdf"), options })).toBeUndefined();
		}
		for (const options of [{ startPage: 0 }, { endPage: -1 }, { startPage: 1.5 }, { startPage: 3, endPage: 2 }]) {
			expect(documentUnsupportedReason(gemini, { ...local("pdf"), options })).toContain("invalid");
		}
	});

	it("keeps local paths and document URIs out of omission messages", () => {
		const remote = {
			...local("pdf"),
			source: { kind: "uri", uri: "gs://private/report.pdf" },
		} satisfies DocumentAttachment;
		expect(documentByteLength(remote)).toBeUndefined();
		expect(documentUnsupportedReason(vertex, remote)).toBeUndefined();
		expect(
			documentUnsupportedReason(gemini, { ...remote, source: { kind: "uri", uri: "file:///private/report.pdf" } }),
		).toContain("remote");
		const reason = documentUnsupportedReason(openai, remote);
		expect(reason).toContain("inline");
		expect(documentOmission("toolResult", reason).text).not.toContain("private");
		expect(documentFilename("C:\\private\\report.pdf")).toBe("report.pdf");
		expect(documentFilename("/private/report.pdf")).toBe("report.pdf");
	});
});

describe("native file limits", () => {
	it("measures raw bytes including base64 padding and large file metadata", () => {
		for (const data of ["YQ==", "YWI=", "YWJj", "YWJjZA"]) {
			expect(documentByteLength({ type: "document", filename: "r.pdf", mimeType: "application/pdf", data })).toBe(
				Buffer.from(data, "base64").length,
			);
		}
		expect(documentByteLength(local("pdf", 2 ** 33))).toBe(2 ** 33);
		expect(documentRequestLimits(openai)).toEqual({ maxBytes: 50_000_000 });
	});

	it("exposes the last allowed raw byte for streaming and rejects the next byte in projection", () => {
		for (const [model, limit, reason] of [
			[openai, 49_999_999, "under 50 MB"],
			[{ ...openai, api: "openai-completions" }, 49_999_999, "under 50 MB"],
			[{ ...openai, api: "azure-openai-responses" }, 49_999_999, "under 50 MB"],
			[{ ...openai, provider: "meta" }, 50_000_000, "50 MB"],
			[{ ...openai, api: "mistral-conversations" }, 50_000_000, "50 MB"],
			[{ ...gemini, inputLimits: { maxRequestBytes: 32_000_000 } }, 50 * 1024 * 1024, "50 MB"],
			[{ ...gemini, api: "google-generative-ai" }, 50 * 1024 * 1024, "50 MB"],
			[vertex, 256_000_000, "256 MB"],
			[{ ...vertex, id: "gemini-3.1-pro-preview-customtools" }, 50 * 1024 * 1024, "50 MiB"],
			[{ ...bedrock, id: "anthropic.claude-3-5-sonnet" }, 4.5 * 1024 * 1024, "4.5 MB"],
		] as const) {
			expect(documentByteLimit(model, DOCUMENT_MIME_TYPES.pdf)).toBe(limit);
			expect(documentUnsupportedReason(model, local("pdf", limit))).toBeUndefined();
			expect(documentUnsupportedReason(model, local("pdf", limit + 1))).toContain(reason);
		}
	});

	it("does not infer a per-file limit from the request budget or an unresolved Office container", () => {
		expect(documentByteLimit({ ...openai, api: "anthropic-messages" }, DOCUMENT_MIME_TYPES.pdf)).toBe(Infinity);
		expect(documentByteLimit(gemini, "application/zip")).toBe(50 * 1024 * 1024);
		expect(documentByteLimit(bedrock, "application/zip")).toBe(Infinity);
		expect(documentByteLimit(bedrock, DOCUMENT_MIME_TYPES.docx)).toBe(Infinity);
		expect(documentByteLimit(bedrock, DOCUMENT_MIME_TYPES.xlsx)).toBe(4.5 * 1024 * 1024);
		expect(documentByteLimit({ ...bedrock, id: "us.anthropic.claude-opus-4-8" }, DOCUMENT_MIME_TYPES.pdf)).toBe(
			Infinity,
		);
	});

	it("applies the full Gemini file limit even to a single selected page", () => {
		const page = { ...local("docx", 50 * 1024 * 1024 + 1), options: { endPage: 1 } };
		expect(documentUnsupportedReason(gemini, page)).toContain("50 MB");
		expect(documentUnsupportedReason(vertex, page)).toBeUndefined();
		expect(documentUnsupportedReason(vertex, local("pdf", 256_000_001))).toContain("256 MB");
	});

	it("respects Converse format and size exceptions per model", () => {
		const claude = { ...bedrock, id: "us.anthropic.claude-opus-4-8" };
		expect(documentRequestLimits(bedrock)).toEqual({ maxCount: 5 });
		expect(supported(bedrock)).toEqual(["pdf", "doc", "docx", "xls", "xlsx"]);
		expect(supported(claude)).toEqual(["pdf"]);
		expect(bedrockDocumentFormat(DOCUMENT_MIME_TYPES.xlsx)).toBe("xlsx");
		expect(bedrockDocumentFormat(DOCUMENT_MIME_TYPES.pptx)).toBeUndefined();
		expect(documentUnsupportedReason(claude, local("pdf", 6_000_000))).toBeUndefined();
		expect(
			documentUnsupportedReason({ ...claude, id: "anthropic.claude-3-5-sonnet" }, local("pdf", 6_000_000)),
		).toContain("4.5 MB");
		expect(documentUnsupportedReason(bedrock, local("docx", 6_000_000))).toBeUndefined();
		expect(documentUnsupportedReason(bedrock, local("xls", 6_000_000))).toContain("4.5 MB");
	});
});
