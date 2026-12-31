import { describe, expect, it } from "vitest";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { chatGPTSignInModel, createModels, hasApi } from "../src/models.ts";
import { openaiProvider } from "../src/providers/openai.ts";
import type { AudioContent, Model, TranscriptContext, VideoContent } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { asRecord, asRecordArray, parseJsonObject } from "./json-body-helpers.ts";
import { reply } from "./openai-responses-fixtures.ts";

const model: Model<"openai-responses"> = {
	id: "gpt-5-mini",
	name: "GPT-5 Mini",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

const context = normalizeContext({
	systemPrompt: "",
	messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
	tools: [],
});

async function capturePayload(
	apiKey: string,
	requestModel: Model<"openai-responses"> = model,
	requestContext: TranscriptContext = context,
): Promise<Record<string, unknown>> {
	let payload: Record<string, unknown> | undefined;
	let wireBody: Record<string, unknown> | undefined;
	const response = await streamOpenAIResponses(requestModel, requestContext, {
		apiKey,
		maxTokens: 1000,
		temperature: 0.5,
		cacheRetention: "long",
		maxRetries: 0,
		onPayload: (params) => {
			payload = asRecord(params, "payload");
		},
		fetch: async (_, init) => {
			wireBody = parseJsonObject(init?.body);
			return reply();
		},
	}).result();
	expect(response.stopReason, response.errorMessage).toBe("stop");
	if (!payload) throw new Error("Request payload was not captured");
	expect(wireBody).toEqual(payload);
	return payload;
}

describe("OpenAI Responses with Sign in with ChatGPT", () => {
	it("omits request fields that token sharing rejects", async () => {
		const payload = await capturePayload("chatgpt-access-token");

		expect(payload).not.toHaveProperty("max_output_tokens");
		expect(payload).not.toHaveProperty("temperature");
		expect(payload.prompt_cache_retention).toBeUndefined();
	});

	it("omits prompt_cache_options on models with explicit prompt cache mode", async () => {
		const explicitCacheModel = { ...model, compat: { supportsExplicitPromptCacheMode: true } };

		const signInPayload = await capturePayload("chatgpt-access-token", explicitCacheModel);
		const apiKeyPayload = await capturePayload("sk-proj-test", explicitCacheModel);

		expect(signInPayload.prompt_cache_options).toBeUndefined();
		expect(apiKeyPayload.prompt_cache_options).toEqual({ ttl: "12h" });
	});

	it.each([
		{ name: "OpenAI API keys", apiKey: "sk-proj-test", requestModel: model },
		{
			name: "other OpenAI-compatible endpoints",
			apiKey: "gateway-key",
			requestModel: { ...model, baseUrl: "https://gateway.example.com/v1" },
		},
	])("keeps those fields for $name", async ({ apiKey, requestModel }) => {
		const payload = await capturePayload(apiKey, requestModel);

		expect(payload.max_output_tokens).toBe(1000);
		expect(payload.temperature).toBe(0.5);
		expect(payload.prompt_cache_retention).toBe("24h");
	});

	it("PIF-465: omits audio and video on SIWC even for unfiltered getModel() while keeping API-key media intact", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openai", async () => ({
			type: "oauth",
			access: "chatgpt-access-token",
			refresh: "r",
			expires: Date.now() + 10 * 60_000,
		}));
		const models = createModels({ credentials });
		models.setProvider(openaiProvider());
		const unfiltered = models.getModel("openai", "gpt-6.3-astra");
		const cached = (await models.getAvailable("openai")).find((entry) => entry.id === "gpt-6.3-astra");
		if (!unfiltered || !hasApi(unfiltered, "openai-responses") || !cached || !hasApi(cached, "openai-responses")) {
			throw new Error("Expected openai/gpt-6.3-astra");
		}
		expect(unfiltered.input).toContain("audio");
		expect(unfiltered.input).toContain("video");
		expect(cached.input).toEqual(["text", "image", "document"]);

		const userAudio: AudioContent = { type: "audio", mimeType: "audio/mp4", data: "YQ==" };
		const toolAudio: AudioContent = { type: "audio", mimeType: "audio/mp4", data: "Yg==" };
		const video: VideoContent = { type: "video", mimeType: "video/mp4", source: { kind: "client", videoId: "clip" } };
		const mediaContext = normalizeContext({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Check" },
						userAudio,
						video,
						{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
						{ type: "document", filename: "doc.pdf", mimeType: "application/pdf", data: "JVBERg==" },
					],
					timestamp: 0,
				},
				{
					role: "assistant",
					api: "openai-responses",
					provider: "openai",
					model: "gpt-6.3-astra",
					content: [{ type: "toolCall", id: "call_read|fc_read", name: "read", arguments: { path: "clip.m4a" } }],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: "call_read|fc_read",
					toolName: "read",
					content: [{ type: "text", text: "Read audio" }, toolAudio],
					isError: false,
					timestamp: 2,
				},
			],
		});

		const signInPayload = await capturePayload("chatgpt-access-token", unfiltered, mediaContext);
		expect(signInPayload.tools).toBeUndefined();
		expect(signInPayload.input).toMatchObject([
			{
				role: "user",
				content: [
					{ type: "input_text", text: "Check" },
					{ type: "input_text", text: "(audio omitted: model does not support audio)" },
					{ type: "input_text", text: "(video omitted: model does not support video)" },
					{ type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
					{ type: "input_file", filename: "doc.pdf", file_data: "data:application/pdf;base64,JVBERg==" },
				],
			},
			{ type: "function_call", call_id: "call_read" },
			{
				type: "function_call_output",
				call_id: "call_read",
				output: "Read audio\n(tool audio omitted: model does not support audio)",
			},
		]);

		const expectedApiKeyInput = [
			{
				role: "user",
				content: [
					{ type: "input_text", text: "Check" },
					{ type: "input_audio", audio_url: "data:audio/mp4;base64,YQ==" },
					{ type: "input_video_reference", execution: "client", video_id: "clip" },
					{ type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
					{ type: "input_file", filename: "doc.pdf", file_data: "data:application/pdf;base64,JVBERg==" },
				],
			},
			{ type: "function_call", call_id: "call_read" },
			{
				type: "function_call_output",
				call_id: "call_read",
				output: [
					{ type: "input_text", text: "Read audio" },
					{ type: "input_audio", audio_url: "data:audio/mp4;base64,Yg==" },
				],
			},
		];

		for (const target of [unfiltered, cached]) {
			const apiKeyPayload = await capturePayload("sk-proj-test", target, mediaContext);
			expect(apiKeyPayload.tools).toEqual([{ type: "video_read", execution: "client" }]);
			expect(apiKeyPayload.input).toMatchObject(expectedApiKeyInput);
		}

		// Explicit per-request key and switched stored API-key credential both restore OAuth-narrowed cached models.
		const captureViaModels = async (apiKey?: string) => {
			let body: Record<string, unknown> | undefined;
			const response = await models.completeSimple(cached, mediaContext, {
				...(apiKey ? { apiKey } : {}),
				maxRetries: 0,
				fetch: async (_, init) => {
					body = parseJsonObject(init?.body);
					return reply();
				},
			});
			expect(response.stopReason, response.errorMessage).toBe("stop");
			return body;
		};
		expect((await captureViaModels("sk-proj-test"))?.input).toMatchObject(expectedApiKeyInput);
		await credentials.modify("openai", async () => ({ type: "api_key", key: "sk-proj-test" }));
		expect((await captureViaModels())?.input).toMatchObject(expectedApiKeyInput);

		// Never override genuinely text-only models, caller overrides, or in-place input mutations.
		const spliced = chatGPTSignInModel(unfiltered);
		spliced.input.splice(1);
		const restrictedModels: Model<"openai-responses">[] = [model, { ...cached, input: ["text"] }, spliced];
		for (const restricted of restrictedModels) {
			const restrictedPayload = await capturePayload("sk-proj-test", restricted, mediaContext);
			expect(restrictedPayload.tools).toBeUndefined();
			const [userItem, , toolOutput] = asRecordArray(restrictedPayload.input, "request input");
			expect(asRecordArray(userItem.content).map((part) => part.type)).toEqual(Array(5).fill("input_text"));
			expect(toolOutput.output).toBe("Read audio\n(tool audio omitted: model does not support audio)");
		}

		expect(mediaContext.messages[0].content).toContainEqual(userAudio);
		expect(mediaContext.messages[0].content).toContainEqual(video);
		expect(mediaContext.messages[2].content).toContainEqual(toolAudio);
	});
});
