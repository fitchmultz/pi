import { describe, expect, it } from "vitest";
import { stream } from "../src/api/google-interactions.ts";
import { projectTranscript } from "../src/api/google-interactions-steps.ts";
import { convertMessages } from "../src/api/google-shared.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { Model, VideoContent } from "../src/types.ts";
import {
	googleFilesBaseUrl,
	googleVideoRequestLimit,
	googleVideoUnsupportedReason,
} from "../src/utils/google-video.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "google-interactions",
	provider: "google",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	reasoning: true,
	input: ["text", "image", "audio", "video"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1048576,
	maxTokens: 65536,
} satisfies Model<"google-interactions">;
const generate = { ...model, api: "google-generative-ai" } as const;
const vertex = { ...model, api: "google-vertex", provider: "google-vertex" } as const;
const inline = { type: "video", data: "Y2xpcA==", mimeType: "video/quicktime", durationSec: 42 } satisfies VideoContent;
const uri = "https://www.youtube.com/watch?v=9hE5-98ZeCg";
const clip = {
	type: "video",
	mimeType: "video/mp4",
	source: { kind: "uri", uri },
	options: { startSec: 0, endSec: 7.5, fps: 2, layers: ["frames", "transcript"], resolution: "low" },
} satisfies VideoContent;

function context(user: VideoContent, result: VideoContent) {
	return normalizeContext({
		tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }],
		messages: [
			{ role: "user", content: [user, { type: "text", text: "Compare" }], timestamp: 0 },
			fauxAssistantMessage(fauxToolCall("read", {}, { id: "call" }), { stopReason: "toolUse" }),
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "call",
				content: [{ type: "text", text: "Clip" }, result],
				isError: false,
				timestamp: 1,
			},
		],
	});
}

const strict = { supportsStrictMode: true, disablePreferred: false };

describe("Gemini native video", () => {
	it.each(["gemini-helium", "gemini-4-helium"])("routes %s through both Gemini APIs on AI Gateway", (id) => {
		const baseUrl = "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta";
		const transcript = context(clip, inline);
		const { steps } = projectTranscript({ ...model, id, baseUrl }, transcript, strict);
		expect(steps[0]).toHaveProperty("content.0.processing.type", "static");
		expect(steps.at(-1)).toHaveProperty("result.1", {
			type: "video",
			data: inline.data,
			mime_type: "video/mov",
			resolution: "high",
			processing: "auto",
		});
		const contents = convertMessages({ ...generate, id, baseUrl }, transcript);
		expect(contents[0].parts?.[0]).toMatchObject({
			mediaProcessing: "STATIC",
			videoMetadata: { startOffset: "0s", endOffset: "7.5s", fps: 2, contentLayers: ["FRAMES", "TRANSCRIPT"] },
		});
		expect(contents.at(-1)?.parts?.[0]?.functionResponse).toMatchObject({
			id: "call",
			parts: [{ mediaProcessing: "AUTO", mediaResolution: { level: "MEDIA_RESOLUTION_HIGH" } }],
		});
	});

	it("honors explicit static and agentic Helium video on google-generative-ai", () => {
		const target = { ...generate, id: "gemini-helium" };
		const transcript = context(
			{ ...inline, options: { processing: "static" } },
			{ ...inline, options: { processing: "agentic" } },
		);
		const contents = convertMessages(target, transcript);
		expect(contents[0].parts?.[0]?.mediaProcessing).toBe("STATIC");
		expect(contents[2].parts?.[0]?.functionResponse?.parts?.[0]?.mediaProcessing).toBe("AGENTIC");
		const defaults = convertMessages(target, context(inline, clip));
		expect(defaults[0].parts?.[0]?.mediaProcessing).toBe("AUTO");
		expect(defaults.at(-1)?.parts?.at(-1)).toMatchObject({
			functionResponse: { parts: [{ mediaProcessing: "STATIC", videoMetadata: { fps: 2 } }] },
		});
	});

	it("honors explicit static and agentic Helium video on google-vertex", () => {
		const target = { ...vertex, id: "gemini-helium" };
		const transcript = context(
			{ ...inline, options: { processing: "static" } },
			{ ...inline, options: { processing: "agentic" } },
		);
		const contents = convertMessages(target, transcript);
		expect(contents[0].parts?.[0]?.mediaProcessing).toBe("STATIC");
		expect(contents[2].parts?.[0]?.functionResponse?.parts).toBeUndefined();
		expect(contents[3].parts?.[1]?.mediaProcessing).toBe("AGENTIC");
		const defaults = convertMessages(target, context(inline, clip));
		expect(defaults[0].parts?.[0]?.mediaProcessing).toBe("AUTO");
		expect(defaults.at(-1)?.parts?.at(-1)).toMatchObject({
			mediaProcessing: "STATIC",
			videoMetadata: { fps: 2 },
		});
	});

	it.each([401, 403])("reports HTTP %i before start so credentials can be refreshed", async (status) => {
		const events: string[] = [];
		for await (const event of stream(model, context(inline, clip), {
			apiKey: "expired",
			fetch: async () => Response.json({ error: { code: status, message: "Rejected" } }, { status }),
		})) {
			events.push(event.type);
		}
		expect(events).toEqual(["error"]);
	});

	it.each([
		{ name: "auto tool video", user: clip, result: inline, streamArgs: false },
		{
			name: "agentic input",
			user: { ...inline, options: { processing: "agentic" } },
			result: clip,
			streamArgs: false,
		},
		{ name: "static video", user: clip, result: clip, streamArgs: true },
	] as const)(
		"preserves tools and selects compatible argument streaming for $name",
		async ({ user, result, streamArgs }) => {
			let body: unknown;
			const response = stream(model, context(user, result), {
				apiKey: "test-key",
				store: false,
				fetch: async (input, init) => {
					body = await new Request(input, init).json();
					return new Response(
						'data: {"event_type":"interaction.completed","interaction":{"id":"done","status":"completed"}}\n\n',
						{ headers: { "content-type": "text/event-stream" } },
					);
				},
			});
			const events: string[] = [];
			for await (const event of response) {
				events.push(event.type);
			}
			expect(events).toEqual(["start", "done"]);
			expect(body).toHaveProperty("tools.0.name", "read");
			expect(body).toHaveProperty("generation_config.tool_choice", "auto");
			const generationConfig =
				typeof body === "object" &&
				body !== null &&
				"generation_config" in body &&
				typeof body.generation_config === "object" &&
				body.generation_config !== null
					? body.generation_config
					: undefined;
			expect(generationConfig).toBeDefined();
			expect(generationConfig ? Object.hasOwn(generationConfig, "stream_function_call_arguments") : false).toBe(
				streamArgs,
			);
			expect(
				generationConfig && "stream_function_call_arguments" in generationConfig
					? generationConfig.stream_function_call_arguments
					: undefined,
			).toBe(streamArgs ? true : undefined);
		},
	);

	it("selects unversioned Files endpoints and respects a smaller configured request limit", () => {
		const gateway = "https://gateway.ai.cloudflare.com/v1/account/team/google-ai-studio";
		const target = { ...model, baseUrl: `${gateway}/v1beta` };
		expect(googleFilesBaseUrl(target)).toBe(gateway);
		expect(googleFilesBaseUrl(model)).toBe("https://generativelanguage.googleapis.com");
		expect(googleFilesBaseUrl({ ...model, provider: "google-ai-ultra" })).toBeUndefined();
		expect(googleFilesBaseUrl(vertex)).toBeUndefined();
		expect(googleFilesBaseUrl({ ...model, baseUrl: `${gateway}-custom/v1beta` })).toBeUndefined();
		expect(googleVideoRequestLimit(target)).toBe(32 * 1024 * 1024);
		expect(googleVideoRequestLimit({ ...target, inputLimits: { maxRequestBytes: 4096 } })).toBe(4096);
	});

	it("checks the full Vertex attachment before loading a local clip, independently of request size", () => {
		const source = { kind: "file", path: "/sample.mp4", mtimeMs: 1, size: 256_000_000 } as const;
		const video = { ...clip, source };
		expect(googleVideoUnsupportedReason(vertex, video)).toBeUndefined();
		const tooLarge = { ...video, source: { ...source, size: source.size + 1 } };
		expect(googleVideoUnsupportedReason(vertex, tooLarge)).toContain("256 MB");
		expect(googleVideoUnsupportedReason(model, tooLarge)).toBeUndefined();
	});

	it("does not send a local path supplied as a URI in either role", () => {
		const transcript = context(
			{ ...clip, source: { kind: "uri", uri: "/private/video.mp4" } },
			{ ...clip, source: { kind: "uri", uri: "file:///private/video.mp4" } },
		);
		const { steps } = projectTranscript(model, transcript, strict);
		expect(steps[0]).toHaveProperty("content.0.text", expect.stringContaining("(video omitted:"));
		expect(steps.at(-1)).toHaveProperty("result.1.text", expect.stringContaining("(tool video omitted:"));
		expect(JSON.stringify(steps)).not.toContain("/private/");
		expect(JSON.stringify(convertMessages(generate, transcript))).not.toContain("/private/");
	});

	it("sends inline video and a sliced URI in an Interactions function result without changing stored options", () => {
		const transcript = context(inline, clip);
		const { steps } = projectTranscript(model, transcript, strict);
		expect(steps[0]).toEqual({
			type: "user_input",
			content: [
				{ type: "video", data: inline.data, mime_type: "video/mov", resolution: "high", processing: "auto" },
				{ type: "text", text: "Compare" },
			],
		});
		expect(steps.at(-1)).toEqual({
			type: "function_result",
			name: "read",
			call_id: "call",
			result: [
				{ type: "text", text: "Clip" },
				{
					type: "video",
					uri,
					mime_type: "video/mp4",
					resolution: "low",
					processing: {
						type: "static",
						start_offset: "0s",
						end_offset: "7.5s",
						fps: 2,
						content_layers: ["frames", "transcript"],
					},
				},
			],
		});
		expect(inline).not.toHaveProperty("options");
		expect(clip.options).not.toHaveProperty("processing");
	});

	it("sends URI input and inline tool video on Ultra without selecting the Files API default", () => {
		const { steps } = projectTranscript({ ...model, provider: "google-ai-ultra" }, context(clip, inline), strict);
		expect(steps[0]).toHaveProperty("content.0.uri", uri);
		expect(steps.at(-1)).toHaveProperty("result", [
			{ type: "text", text: "Clip" },
			{ type: "video", data: inline.data, mime_type: "video/mov", resolution: "high" },
		]);
	});

	it.each([generate, vertex])("projects clipping and nested agentic video on $api", (target) => {
		const contents = convertMessages(target, context(clip, { ...inline, options: { processing: "agentic" } }));
		expect(contents[0].parts?.[0]).toEqual({
			fileData: { fileUri: uri, mimeType: "video/mp4" },
			mediaResolution: { level: "MEDIA_RESOLUTION_LOW" },
			videoMetadata: { startOffset: "0s", endOffset: "7.5s", fps: 2, contentLayers: ["FRAMES", "TRANSCRIPT"] },
		});
		expect(contents.at(-1)?.parts?.[0]?.functionResponse).toEqual({
			id: "call",
			name: "read",
			response: { output: "Clip" },
			parts: [
				{
					inlineData: {
						data: inline.data,
						mimeType: target.api === "google-vertex" ? "video/quicktime" : "video/mov",
					},
					mediaResolution: { level: "MEDIA_RESOLUTION_HIGH" },
					mediaProcessing: "AGENTIC",
				},
			],
		});
	});

	it("applies auto on Cloudflare GenerateContent for user and tool video, except explicit static", () => {
		const target = {
			...generate,
			id: "models/gemini-3.8-flash",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
		};
		const contents = convertMessages(target, context(inline, { ...clip, options: { processing: "static" } }));
		expect(contents[0].parts?.[0]?.mediaProcessing).toBe("AUTO");
		expect(contents.at(-1)?.parts?.[0]?.functionResponse?.parts).toEqual([
			{ fileData: { fileUri: uri, mimeType: "video/mp4" }, mediaResolution: { level: "MEDIA_RESOLUTION_HIGH" } },
		]);
	});

	it("keeps parallel Vertex responses together before separate video turns", () => {
		const target = { ...vertex, id: "gemini-helium" };
		const calls = ["first", "second"].map((id) => fauxToolCall("read", {}, { id }));
		const transcript = normalizeContext({
			messages: [
				{ role: "user", content: "Compare", timestamp: 0 },
				fauxAssistantMessage(calls, { stopReason: "toolUse" }),
				...calls.map(({ id }) => ({
					role: "toolResult" as const,
					toolCallId: id,
					toolName: "read",
					content: [
						{ type: "text" as const, text: id },
						{ ...inline, data: btoa(id) },
					],
					isError: false,
					timestamp: 1,
				})),
				{ role: "user", content: "Continue", timestamp: 2 },
			],
		});
		const contents = convertMessages(target, transcript);
		expect(contents[2].parts?.map((part) => part.functionResponse?.id)).toEqual(["first", "second"]);
		expect(contents.slice(3, 5).map((turn) => turn.parts?.[1].inlineData?.data)).toEqual(
			calls.map(({ id }) => btoa(id)),
		);
		expect(contents[5].parts).toEqual([{ text: "Continue" }]);
	});

	it("places video after the function response on Vertex models without nested video", () => {
		const contents = convertMessages({ ...vertex, id: "gemini-3-flash-preview" }, context(inline, inline));
		expect(contents[2].parts?.[0]?.functionResponse?.parts).toBeUndefined();
		expect(contents[3].parts?.[1]?.inlineData).toEqual({ data: inline.data, mimeType: "video/quicktime" });
	});

	it("omits unprepared sources and unsupported options by role instead of emitting invalid media", () => {
		const transcript = context(
			{ type: "video", mimeType: "video/mp4", source: { kind: "file", path: "/local/video", size: 1, mtimeMs: 1 } },
			{ ...inline, options: { fps: 30 } },
		);
		const { steps } = projectTranscript(model, transcript, strict);
		expect(steps[0]).toHaveProperty("content.0.text", expect.stringContaining("(video omitted:"));
		expect(steps.at(-1)).toHaveProperty("result.1.text", expect.stringContaining("(tool video omitted:"));
		const contents = convertMessages(generate, transcript);
		expect(contents[0].parts?.[0]?.text).toContain("(video omitted:");
		const response = contents.at(-1)?.parts?.[0]?.functionResponse;
		expect(response?.parts).toBeUndefined();
		expect(response?.response?.output).toContain("(tool video omitted:");
	});

	it("rejects non-finite fps, startSec, and endSec video options", () => {
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(googleVideoUnsupportedReason(model, { ...inline, options: { fps: bad } })).toBe(
				"Gemini requires fps greater than 0 and at most 24",
			);
			expect(googleVideoUnsupportedReason(model, { ...inline, options: { startSec: bad } })).toBe(
				"invalid video interval",
			);
			expect(googleVideoUnsupportedReason(model, { ...inline, options: { endSec: bad } })).toBe(
				"invalid video interval",
			);
		}
	});
});
