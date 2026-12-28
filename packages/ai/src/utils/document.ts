import type { Api, DocumentAttachment, DocumentOptions, Model, TextContent } from "../types.ts";
import { getGeminiVersion, isGeminiHeliumModelId } from "./gemini.ts";

/** Native attachments only. Plain text, code, CSV and JSON stay on the text path. */
export const DOCUMENT_MIME_TYPES = {
	pdf: "application/pdf",
	doc: "application/msword",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	dotx: "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
	odt: "application/vnd.oasis.opendocument.text",
	ppt: "application/vnd.ms-powerpoint",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	odp: "application/vnd.oasis.opendocument.presentation",
	xls: "application/vnd.ms-excel",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	ods: "application/vnd.oasis.opendocument.spreadsheet",
	rtf: "application/rtf",
} as const;

type DocumentFormat = keyof typeof DOCUMENT_MIME_TYPES;
const formats = Object.keys(DOCUMENT_MIME_TYPES).filter((key): key is DocumentFormat =>
	Object.hasOwn(DOCUMENT_MIME_TYPES, key),
);

function documentFormat(mimeType: string): DocumentFormat | undefined {
	const mime = mimeType.split(";", 1)[0].trim().toLowerCase();
	return mime === "text/rtf" ? "rtf" : formats.find((key) => DOCUMENT_MIME_TYPES[key] === mime);
}

/** A portable attachment name, regardless of the originating host's path separator. */
export function documentFilename(filename: string): string {
	return filename.slice(Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\")) + 1);
}

/** Raw bytes before base64 transport, without reading the file or decoding a second copy. */
export function documentByteLength(doc: DocumentAttachment): number | undefined {
	if (doc.source) {
		return doc.source.kind === "file" ? doc.source.size : undefined;
	}
	const padding = Number(doc.data.endsWith("=")) + Number(doc.data.endsWith("=="));
	return Math.floor((doc.data.length * 3) / 4) - padding;
}

export function documentOmission(
	role: "user" | "toolResult",
	reason = "model does not support documents",
): TextContent {
	return { type: "text", text: `(${role === "user" ? "" : "tool "}document omitted: ${reason})` };
}

// https://developers.openai.com/api/docs/guides/file-inputs
// https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses#file-input
const OPENAI_DOCUMENT_BYTES = 50_000_000;
// The backend reports the limit in bytes: https://github.com/googleapis/python-genai/issues/308
const GEMINI_DOCUMENT_BYTES = 50 * 1024 * 1024;

function bedrockByteLimit(model: Model<Api>, mimeType: string): number {
	// https://docs.aws.amazon.com/bedrock/latest/userguide/inference-api-restrictions.html
	const format = bedrockDocumentFormat(mimeType);
	// An unresolved Office ZIP could still be an exempt DOCX.
	if (format === undefined) {
		return Infinity;
	}
	if (model.id.includes("amazon.nova") && (format === "pdf" || format === "docx")) {
		return Infinity;
	}
	if (format === "pdf" && Number(/claude-(?:[a-z]+-)?(\d+)/.exec(model.id)?.[1]) >= 4) {
		return Infinity;
	}
	return 4.5 * 1024 * 1024;
}

/** Inclusive raw bytes per file, independent of encoded request and runtime string limits. */
export function documentByteLimit(model: Model<Api>, mimeType: string): number {
	switch (model.api) {
		case "google-vertex":
			return model.id.endsWith("gemini-3.1-pro-preview-customtools") ? GEMINI_DOCUMENT_BYTES : 256_000_000;
		case "google-generative-ai":
		case "google-interactions":
			return GEMINI_DOCUMENT_BYTES;
		case "openai-responses":
		case "openai-completions":
		case "azure-openai-responses":
			// OpenAI requires each file to be strictly under 50 MB; Meta's limit is inclusive.
			// https://dev.meta.ai/docs/file-handling
			return model.provider === "meta" ? 50_000_000 : OPENAI_DOCUMENT_BYTES - 1;
		case "mistral-conversations":
			return 50_000_000;
		case "bedrock-converse-stream":
			return bedrockByteLimit(model, mimeType);
		case "anthropic-messages":
		case "openai-codex-responses":
		case "pi-messages":
			break;
	}
	return Infinity;
}

/** Aggregate native file limits, separate from the encoded request budget. */
export function documentRequestLimits(model: Model<Api>): { maxBytes?: number; maxCount?: number } {
	switch (model.api) {
		case "openai-responses":
		case "openai-completions":
		case "azure-openai-responses":
			return model.provider === "meta" ? {} : { maxBytes: OPENAI_DOCUMENT_BYTES };
		case "bedrock-converse-stream":
			return { maxCount: 5 };
		case "google-vertex":
			return { maxCount: 3000 };
		case "anthropic-messages":
		case "google-generative-ai":
		case "google-interactions":
		case "mistral-conversations":
		case "openai-codex-responses":
		case "pi-messages":
			break;
	}
	return {};
}

/** A full file uses the provider's defaults, including when explicitly starting at page one. */
export function documentPageRange(options: DocumentOptions | undefined): DocumentOptions | undefined {
	return (options?.startPage ?? 1) === 1 && options?.endPage === undefined ? undefined : options;
}

/** Check replayable local references before materialization and inline SDK inputs before projection. */
export function documentUnsupportedReason(model: Model<Api>, doc: DocumentAttachment): string | undefined {
	if (!model.input.includes("document")) {
		return "model does not support documents";
	}
	const format =
		model.api === "bedrock-converse-stream" ? bedrockDocumentFormat(doc.mimeType) : documentFormat(doc.mimeType);
	if (format === undefined) {
		return "unsupported document format";
	}
	const slice = documentPageRange(doc.options);
	const google = ["google-generative-ai", "google-interactions", "google-vertex"].includes(model.api);
	return (
		documentSourceIssue(doc, google) ??
		documentRangeIssue(slice, google, format) ??
		providerDocumentIssue(model, doc, format, slice)
	);
}

function documentSourceIssue(doc: DocumentAttachment, google: boolean): string | undefined {
	if (doc.source?.kind === "uri") {
		if (!google) {
			return "model requires inline document data";
		}
		const url = URL.parse(doc.source.uri);
		if (!url || url.host === "" || !["https:", "http:", "gs:"].includes(url.protocol)) {
			return "Gemini requires a remote document URI";
		}
	}
	return undefined;
}

function documentRangeIssue(
	slice: DocumentOptions | undefined,
	google: boolean,
	format: DocumentFormat,
): string | undefined {
	if (!slice) {
		return undefined;
	}
	if (!google) {
		return "document page ranges require Gemini";
	}
	if (["xls", "xlsx", "ods"].includes(format)) {
		return "spreadsheets do not support page ranges";
	}
	const { startPage: start = 1, endPage } = slice;
	if (
		!Number.isSafeInteger(start) ||
		start < 1 ||
		(endPage !== undefined && (!Number.isSafeInteger(endPage) || endPage < start))
	) {
		return "invalid document page range: use 1-based pages in ascending order";
	}
	return undefined;
}

function providerDocumentIssue(
	model: Model<Api>,
	doc: DocumentAttachment,
	format: DocumentFormat,
	slice: DocumentOptions | undefined,
): string | undefined {
	const pdfOnly = format === "pdf" ? undefined : "model only supports PDF documents";
	// These proxies advertise PDF in models.dev, not their upstream API's Office support.
	if (pdfOnly !== undefined && ["opencode", "opencode-go", "github-copilot"].includes(model.provider)) {
		return pdfOnly;
	}
	const limit = documentByteLimit(model, doc.mimeType);
	const tooLarge = limit !== Infinity && (documentByteLength(doc) ?? 0) > limit;
	switch (model.api) {
		case "google-vertex":
			return vertexDocumentIssue(model, format, slice, tooLarge, limit);
		case "google-generative-ai":
		case "google-interactions":
			return geminiDocumentIssue(model, format, slice, tooLarge);
		case "openai-codex-responses":
			return "Codex does not support documents";
		case "openai-responses":
		case "openai-completions":
		case "azure-openai-responses":
			return openAIDocumentIssue(model, format, tooLarge, pdfOnly);
		case "anthropic-messages":
			// https://platform.claude.com/docs/en/build-with-claude/pdf-support
			return pdfOnly;
		case "mistral-conversations":
			return mistralDocumentIssue(format, tooLarge);
		case "bedrock-converse-stream":
			if (!model.id.includes("amazon.nova") && pdfOnly !== undefined) {
				return pdfOnly;
			}
			return tooLarge ? "Bedrock accepts up to 4.5 MB per document in this format" : undefined;
		case "pi-messages":
			break;
	}
	return undefined;
}

function mistralDocumentIssue(format: DocumentFormat, tooLarge: boolean): string | undefined {
	// https://docs.mistral.ai/resources/known-limitations
	if (["dotx", "odp", "xls", "ods", "rtf"].includes(format)) {
		return `Mistral does not support ${format.toUpperCase()} documents`;
	}
	return tooLarge ? "Mistral accepts up to 50 MB per document" : undefined;
}

function vertexDocumentIssue(
	model: Model<Api>,
	format: DocumentFormat,
	slice: DocumentOptions | undefined,
	tooLarge: boolean,
	limit: number,
): string | undefined {
	// https://docs.cloud.google.com/gemini/platform/models/capabilities/document-understanding
	const office = isGeminiHeliumModelId(model.id) || /gemini-4-(?:neon|carbon|hydrogen)(?:-|$)/.test(model.id);
	if (!office && slice) {
		return "this Vertex model does not support document page ranges";
	}
	if (!office && format !== "pdf") {
		return "model only supports PDF documents";
	}
	if (format === "rtf") {
		return "Gemini does not support RTF documents";
	}
	if (!tooLarge) {
		return undefined;
	}
	return limit === GEMINI_DOCUMENT_BYTES
		? "this Vertex model accepts PDFs up to 50 MiB"
		: "Vertex accepts up to 256 MB per inline document";
}

function geminiDocumentIssue(
	model: Model<Api>,
	format: DocumentFormat,
	slice: DocumentOptions | undefined,
	tooLarge: boolean,
): string | undefined {
	// https://aistudio.google.com/docs/document-processing
	if (format === "rtf") {
		return "Gemini does not support RTF documents";
	}
	if (
		slice &&
		(getGeminiVersion(model.id)?.major ?? 0) < 3 &&
		!/gemini-(?:flash(?:-lite)?|pro)-latest$/.test(model.id)
	) {
		return "document page ranges require Gemini 3 or later";
	}
	return tooLarge ? "Gemini accepts up to 50 MB per document" : undefined;
}

function openAIDocumentIssue(
	model: Model<Api>,
	format: DocumentFormat,
	tooLarge: boolean,
	pdfOnly: string | undefined,
): string | undefined {
	if (model.provider === "meta") {
		return tooLarge ? "Meta accepts up to 50 MB per document" : pdfOnly;
	}
	if (tooLarge) {
		return "OpenAI requires each document to be under 50 MB";
	}
	if (model.api !== "openai-responses") {
		return pdfOnly;
	}
	return format === "dotx" || format === "odp" || format === "ods"
		? `OpenAI Responses does not support ${format.toUpperCase()} documents`
		: undefined;
}

/** The Converse API requires an explicit format, not a filename extension. */
export function bedrockDocumentFormat(mimeType: string): "pdf" | "doc" | "docx" | "xls" | "xlsx" | undefined {
	// https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_DocumentBlock.html
	const format = documentFormat(mimeType);
	if (format === "pdf" || format === "doc" || format === "docx" || format === "xls" || format === "xlsx") {
		return format;
	}
	return undefined;
}
