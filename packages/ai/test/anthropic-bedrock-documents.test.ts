import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Api, Context, DocumentAttachment, InputContent, Message, Model } from "../src/types.ts";
import { DOCUMENT_MIME_TYPES } from "../src/utils/document.ts";

const direct = getBuiltinModel("anthropic", "claude-sonnet-4-6");
const gateway = getBuiltinModel("cloudflare-ai-gateway", "claude-sonnet-5-5");
const claude = getBuiltinModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0");
const nova = getBuiltinModel("amazon-bedrock", "amazon.nova-lite-v1:0");
const pdf: DocumentAttachment = {
	type: "document",
	filename: "/local/reports/one.pdf",
	mimeType: DOCUMENT_MIME_TYPES.pdf,
	data: "JVBERi0=",
};
const image: InputContent = { type: "image", mimeType: "image/png", data: "AP8=" };
const note: InputContent = { type: "text", text: "Compare" };

async function capture(
	model: Model<Api>,
	user: InputContent[],
	tool?: InputContent[],
	error?: InputContent[],
	replay?: (messages: Message[]) => void,
) {
	const context: Context = { messages: [{ role: "user", content: user, timestamp: 1 }] };
	if (tool) {
		const replies = error ? [error, tool] : [tool];
		context.messages.push({
			role: "assistant",
			content: replies.map((_, i) => ({ type: "toolCall", id: `call-${i}`, name: "read", arguments: {} })),
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		});
		for (const [i, content] of replies.entries()) {
			context.messages.push({
				role: "toolResult",
				toolName: "read",
				toolCallId: `call-${i}`,
				content,
				isError: content === error,
				timestamp: i + 3,
			});
		}
	}
	replay?.(context.messages);
	const original = structuredClone(context);
	let payload: unknown;
	const result = await streamSimple(model, context, {
		apiKey: "test",
		cacheRetention: "short",
		onPayload(body) {
			payload = body;
			throw new Error("captured");
		},
	}).result();
	expect(payload, result.errorMessage).toBeDefined();
	expect(context).toEqual(original);
	return payload;
}

describe("Anthropic Messages documents", () => {
	const block = {
		type: "document",
		title: "one.pdf",
		source: { type: "base64", media_type: "application/pdf", data: pdf.data },
	};
	const cache = { type: "ephemeral" };

	it.each([direct, gateway])("caches a trailing PDF on $provider", async (model) => {
		expect(await capture(model, [note, pdf])).toHaveProperty("messages.0.content", [
			note,
			{ ...block, cache_control: cache },
		]);
	});

	it("nests successful PDFs and moves mixed error attachments after every result in order", async () => {
		const body = await capture(direct, [note], [pdf, note], [note, image, pdf]);
		const compareText: unknown = expect.stringContaining("Compare");
		const callZeroText: unknown = expect.stringContaining("call-0");
		expect(body).toHaveProperty("messages.2.content", [
			{ type: "tool_result", tool_use_id: "call-0", is_error: true, content: compareText },
			{ type: "tool_result", tool_use_id: "call-1", is_error: false, content: [block, note] },
			{ type: "text", text: callZeroText },
			{ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } },
			{ ...block, cache_control: cache },
		]);
	});
});

describe("Converse documents", () => {
	const bytes = Uint8Array.from(Buffer.from(pdf.data, "base64"));

	it("keeps Claude's sibling results together across a system update before bridging to error attachments", async () => {
		const body = await capture(claude, [pdf], [note, pdf], [pdf, image], (messages) => {
			messages.splice(3, 0, { role: "system", content: "Updated prompt", timestamp: 4 });
			messages.push({ role: "user", content: "Continue", timestamp: 6 });
		});
		const documentText: unknown = expect.stringContaining("document");
		const anyString: unknown = expect.any(String);
		const callZeroText: unknown = expect.stringContaining("call-0");
		expect(body).toHaveProperty("messages.0.content", [
			{ document: { name: "Document 1", format: "pdf", source: { bytes } } },
			{ text: documentText },
		]);
		expect(body).toHaveProperty("messages.2.content", [
			{ toolResult: { toolUseId: "call-0", status: "error", content: [{ text: anyString }] } },
			{
				toolResult: {
					toolUseId: "call-1",
					status: "success",
					content: [{ text: "Compare" }, { document: { name: "Document 2", format: "pdf", source: { bytes } } }],
				},
			},
		]);
		expect(body).toHaveProperty("messages.3", { role: "assistant", content: [{ text: "." }] });
		expect(body).toHaveProperty("messages.4.content", [
			{ text: callZeroText },
			{ document: { name: "Document 3", format: "pdf", source: { bytes } } },
			{ image: { format: "png", source: { bytes: Uint8Array.of(0, 255) } } },
			{ text: "Continue" },
			{ cachePoint: { type: "default" } },
		]);
	});

	it.each(["doc", "docx", "xls", "xlsx"] as const)("sends %s bytes to Nova in both positions", async (format) => {
		const doc = { ...pdf, mimeType: DOCUMENT_MIME_TYPES[format], filename: `sample.${format}`, data: "AP8=" };
		const body = await capture(nova, [note, doc], [doc, note]);
		const source = { bytes: Uint8Array.of(0, 255) };
		expect(body).toHaveProperty("messages.0.content.1.document", { format, name: "Document 1", source });
		expect(body).toHaveProperty("messages.2.content.0.toolResult.content", [
			{ document: { format, name: "Document 2", source } },
			{ text: "Compare" },
		]);
	});
});

it.each([direct, claude])("never exposes unresolved references or sends Office data to $api Claude", async (model) => {
	const local: DocumentAttachment = {
		type: "document",
		filename: "one.pdf",
		mimeType: pdf.mimeType,
		source: { kind: "file", path: pdf.filename, size: 5, mtimeMs: 1 },
	};
	const office = { ...pdf, filename: "one.docx", mimeType: DOCUMENT_MIME_TYPES.docx };
	const body = JSON.stringify(await capture(model, [local, note], [office, local]));
	expect(body).toContain("(document omitted:");
	expect(body).toContain("(tool document omitted:");
	expect(body).not.toContain("/local/");
	expect(body).not.toContain(pdf.data);
	expect(body).not.toContain('"bytes"');
});
