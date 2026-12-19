import { describe, expect, it } from "vitest";
import { convertMessages } from "../src/api/google-shared.ts";
import type { Context, InputContent, Model, UserMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

function makeModel<TApi extends "google-generative-ai" | "google-vertex">(
	api: TApi,
	provider: Model<TApi>["provider"],
	id: string,
): Model<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.com",
		reasoning: true,
		input: ["text", "image", "audio"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

function makeContext(
	model: { api: string; provider: string; id: string },
	media: InputContent[] = [{ type: "image", data: "abc", mimeType: "image/png" }],
	prompt: UserMessage["content"] = "read the files",
): Context {
	const now = Date.now();
	return {
		messages: [
			{ role: "user", content: prompt, timestamp: now },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call_a", name: "read", arguments: { path: "a.txt" } },
					{ type: "toolCall", id: "call_img", name: "read", arguments: { path: "image.png" } },
					{ type: "toolCall", id: "call_b", name: "read", arguments: { path: "b.txt" } },
				],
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
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_a",
				toolName: "read",
				content: [{ type: "text", text: "alpha text" }],
				isError: false,
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_img",
				toolName: "read",
				content: media,
				isError: false,
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_b",
				toolName: "read",
				content: [{ type: "text", text: "beta text" }],
				isError: false,
				timestamp: now,
			},
		],
	};
}

describe("google-shared media routing", () => {
	it.each([
		{ api: "google-generative-ai", provider: "google", m4a: "audio/m4a", aac: "audio/aac" },
		{ api: "google-vertex", provider: "google-vertex", m4a: "audio/mp4", aac: "audio/x-aac" },
	] as const)("sends user audio and nested Gemini 4 tool media on $api", ({ api, provider, m4a, aac }) => {
		const model = makeModel(api, provider, "gemini-4-hydrogen");
		const context = makeContext(
			model,
			[
				{ type: "audio", data: "YWFj", mimeType: "Audio/X-AAC" },
				{ type: "image", data: "abc", mimeType: "image/png" },
				{ type: "audio", data: "b3B1cw==", mimeType: "audio/webm; codecs=opus" },
			],
			[
				{ type: "audio", data: "bTRh", mimeType: "audio/mp4" },
				{ type: "text", text: "compare" },
				{ type: "audio", data: "bXAz", mimeType: "audio/mp3" },
				{ type: "audio", data: "cmF3", mimeType: "application/octet-stream" },
			],
		);
		const contents = convertMessages(model, normalizeContext(context));
		expect(contents[0].parts).toEqual([
			{ inlineData: { data: "bTRh", mimeType: m4a } },
			{ text: "compare" },
			{ inlineData: { data: "bXAz", mimeType: "audio/mpeg" } },
			{ text: "(audio omitted: Gemini requires a specific audio MIME type)" },
		]);
		expect(contents[2].parts?.[1]?.functionResponse?.parts).toEqual([
			{ inlineData: { data: "YWFj", mimeType: aac } },
			{ inlineData: { data: "abc", mimeType: "image/png" } },
			{ inlineData: { data: "b3B1cw==", mimeType: "audio/webm" } },
		]);
	});

	it("sends audio-only tool output in a separate turn for Gemini 2.5", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-2.5-flash");
		const context = makeContext(model, [{ type: "audio", data: "d2F2", mimeType: "audio/wav" }]);
		const contents = convertMessages(model, normalizeContext(context));
		expect(contents[2].parts?.[1]?.functionResponse?.parts).toBeUndefined();
		expect(contents[3]).toEqual({
			role: "user",
			parts: [{ text: "Tool result audio:" }, { inlineData: { data: "d2F2", mimeType: "audio/wav" } }],
		});
	});

	it("keeps separate synthetic image turn for Gemini 2.x Google API models", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-2.5-flash");
		const contents = convertMessages(model, normalizeContext(makeContext(model)));

		expect(contents).toHaveLength(4);
		expect(contents[2].parts?.map((part) => part.functionResponse?.response)).toEqual([
			{ output: "alpha text" },
			{ output: "(see attached image)" },
			{ output: "beta text" },
		]);
		expect(contents[3].parts?.[0]?.text).toBe("Tool result image:");
		expect(contents[3].parts?.[1]?.inlineData).toBeTruthy();
	});

	it("nests image tool results for Gemini 3 Google API models", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-3-pro-preview");
		const contents = convertMessages(model, normalizeContext(makeContext(model)));

		expect(contents).toHaveLength(3);
		const toolResultTurn = contents[2];
		expect(toolResultTurn.parts).toHaveLength(3);
		const imageResponse = toolResultTurn.parts?.[1]?.functionResponse;
		expect(imageResponse).toBeTruthy();
		expect(imageResponse?.parts).toHaveLength(1);
		expect(imageResponse?.parts?.[0]?.inlineData).toBeTruthy();
	});

	// https://github.com/earendil-works/pi/issues/12321
	it("nests image tool results for prefixed Gemini 3+ IDs", () => {
		const model = makeModel("google-generative-ai", "google", "randomprefix-gemini-4-argon");
		const contents = convertMessages(model, normalizeContext(makeContext(model)));

		expect(contents).toHaveLength(3);
		expect(contents[2].parts?.[1]?.functionResponse?.parts?.[0]?.inlineData).toBeTruthy();
	});

	// https://github.com/earendil-works/pi/issues/8720
	it("treats whitespace-only tool result text as no text", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-3-pro-preview");
		const context = makeContext(model);
		for (const message of context.messages) {
			if (message.role !== "toolResult") continue;
			if (message.toolCallId === "call_a") message.content = [{ type: "text", text: "\r\n" }];
			if (message.toolCallId === "call_img") message.content.unshift({ type: "text", text: " \n" });
		}
		const contents = convertMessages(model, normalizeContext(context));

		const responses = contents[2].parts?.map((part) => part.functionResponse?.response);
		expect(responses?.[0]).toEqual({ output: "" });
		expect(responses?.[1]).toEqual({ output: "(see attached image)" });
		expect(responses?.[2]).toEqual({ output: "beta text" });
	});
});
