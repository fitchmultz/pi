import { afterEach, describe, expect, it } from "vitest";
import { stream as generate } from "../src/api/google-generative-ai.ts";
import { stream as interact } from "../src/api/google-interactions.ts";
import { projectTranscript } from "../src/api/google-interactions-steps.ts";
import { convertMessages, SKIP_THOUGHT_SIGNATURE_VALIDATOR } from "../src/api/google-shared.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { DocumentAttachment, Message, Model, ToolResultMessage, UserMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"google-generative-ai"> = {
	...getBuiltinModel("google", "gemini-helium"),
	api: "google-generative-ai",
	baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
};
const interactions = { ...model, api: "google-interactions" } as const;
const pdf = {
	type: "document",
	filename: "station.pdf",
	mimeType: "application/pdf",
	source: { kind: "uri", uri: "https://generativelanguage.googleapis.com/v1beta/files/station" },
	options: { startPage: 2, endPage: 3 },
} satisfies DocumentAttachment;
const word = {
	type: "document",
	filename: "dispatch.docx",
	mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	data: "UEsDBA==",
	// An unbounded read from the first page must keep the model's full-document defaults.
	options: { startPage: 1 },
} satisfies DocumentAttachment;
const prompt: UserMessage = { role: "user", content: [pdf, { type: "text", text: "Compare" }, word], timestamp: 0 };
const call = fauxAssistantMessage(fauxToolCall("read", {}, { id: "call" }), { stopReason: "toolUse" });
const result: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "call",
	toolName: "read",
	content: [word, { type: "text", text: "Attached" }, pdf],
	isError: false,
	timestamp: 1,
};

function sse(...events: unknown[]) {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

afterEach(() => cleanupSessionResources());

describe("Gemini document input", () => {
	it("serializes selected pages and full documents through the GenerateContent SDK in both roles", async () => {
		let body: unknown;
		const response = await generate(model, normalizeContext({ messages: [prompt, call, result] }), {
			apiKey: "offline",
			fetch: async (input, init) => {
				body = await new Request(input, init).json();
				return sse({ candidates: [{ finishReason: "STOP" }] });
			},
		}).result();
		expect(response.stopReason, response.errorMessage).toBe("stop");
		const pages = { fileData: { fileUri: pdf.source.uri, mimeType: pdf.mimeType }, documentMetadata: pdf.options };
		const full = { inlineData: { data: word.data, mimeType: word.mimeType } };
		const functionCall = { id: "call", name: "read", args: {} };
		const functionResponse = { id: "call", name: "read", response: { output: "Attached" }, parts: [full, pages] };
		expect(body).toHaveProperty("contents", [
			{ role: "user", parts: [pages, { text: "Compare" }, full] },
			{ role: "model", parts: [{ functionCall, thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR }] },
			{ role: "user", parts: [{ functionResponse }] },
		]);
	});

	it("chains only the document result and replays signed steps when the selected pages change", async () => {
		const bodies: unknown[] = [];
		const signed = { type: "function_call", id: "call", name: "read", arguments: {}, signature: "c2ln" };
		const toolCall = sse(
			{ event_type: "step.start", index: 0, step: signed },
			{ event_type: "step.stop", index: 0 },
			{ event_type: "interaction.completed", interaction: { id: "first", status: "requires_action" } },
		);
		const send = (messages: Message[]) =>
			interact(interactions, normalizeContext({ messages }), {
				apiKey: "offline",
				sessionId: "documents",
				fetch: async (input, init) => {
					bodies.push(await new Request(input, init).json());
					if (bodies.length === 1) {
						return toolCall;
					}
					return sse({ event_type: "interaction.completed", interaction: { id: "next", status: "completed" } });
				},
			}).result();
		const first = await send([prompt]);
		expect(first.stopReason, first.errorMessage).toBe("toolUse");
		const second = await send([prompt, first, result]);
		expect(second.stopReason, second.errorMessage).toBe("stop");
		const pages = {
			type: "document",
			mime_type: pdf.mimeType,
			uri: pdf.source.uri,
			processing: { type: "static", page_options: { start_page: 2, end_page: 3 } },
		};
		const full = { type: "document", mime_type: word.mimeType, data: word.data };
		expect(bodies[0]).toHaveProperty("input", [
			{ type: "user_input", content: [pages, { type: "text", text: "Compare" }, full] },
		]);
		expect(bodies[1]).toHaveProperty("previous_interaction_id", "first");
		expect(bodies[1]).toHaveProperty("input", [
			{
				type: "function_result",
				name: "read",
				call_id: "call",
				result: [full, { type: "text", text: "Attached" }, pages],
			},
		]);
		const changed = { ...pdf, options: { startPage: 4 } };
		const third = await send([
			{ ...prompt, content: [changed, { type: "text", text: "Compare" }, word] },
			first,
			result,
		]);
		expect(third.stopReason, third.errorMessage).toBe("stop");
		expect(bodies[2]).not.toHaveProperty("previous_interaction_id");
		expect(bodies[2]).toHaveProperty("input.0.content.0.processing.page_options", { start_page: 4 });
		expect(bodies[2]).toHaveProperty("input.1", signed);
	});

	it("moves whole tool documents to the adjacent user turn on Gemini 2.5 without widening page selections", () => {
		const target = { ...model, id: "gemini-2.5-flash" };
		const contents = convertMessages(target, normalizeContext({ messages: [prompt, call, result] }));
		expect(contents[0].parts?.[0].text).toContain("omitted");
		expect(contents[2].parts?.[0].functionResponse?.response?.output).toContain("omitted");
		expect(contents[3].parts).toEqual([
			{ text: "Tool result document:" },
			{ inlineData: { data: word.data, mimeType: word.mimeType } },
		]);
	});

	it("keeps unprepared local document references off both wires", () => {
		const local = {
			...pdf,
			source: { kind: "file", path: "/private/station.pdf", size: 50, mtimeMs: 1 },
		} satisfies DocumentAttachment;
		const context = normalizeContext({
			messages: [{ ...prompt, content: [local] }, call, { ...result, content: [local] }],
		});
		const { steps } = projectTranscript(interactions, context, { supportsStrictMode: true, disablePreferred: false });
		const omittedText: unknown = expect.stringContaining("omitted");
		const omitted = { type: "text", text: omittedText };
		expect(steps[0]).toHaveProperty("content", [omitted]);
		expect(steps[2]).toHaveProperty("result", [omitted]);
		const contents = convertMessages(model, context);
		expect(contents[0].parts).toEqual([{ text: omittedText }]);
		expect(contents[2].parts?.[0].functionResponse?.parts).toBeUndefined();
	});
});
