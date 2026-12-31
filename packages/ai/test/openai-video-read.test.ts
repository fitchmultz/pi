import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import {
	convertResponsesMessages,
	OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
	prepareResponsesPrompt,
	OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES as responsesVideoToolNames,
} from "../src/api/openai-responses-shared.ts";
import { transformMessages } from "../src/api/transform-messages.ts";
import { OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES } from "../src/index.ts";
import type { AssistantMessage, Model, Tool, ToolResultMessage, VideoContent } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { downgradeUnsupportedMedia } from "../src/utils/transform-messages.ts";

const model = {
	id: "gpt-6.3-astra",
	name: "GPT-6.3 Astra",
	api: "openai-responses",
	provider: "cloudflare-ai-gateway",
	baseUrl: "https://gateway.ai.cloudflare.com/v1/test/test/openai",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
} satisfies Model<"openai-responses">;
const xaiModel: Model<"openai-responses"> = {
	...model,
	provider: "xai",
	id: "grok-4",
	baseUrl: "https://api.x.ai/v1",
};

const metadataArguments = { video_id: "probe" };
const readArguments = {
	video_id: "probe",
	start_seconds: 0,
	end_seconds: 1,
	modalities: ["frames", "audio"],
	frames: { fps: 4, size: { width: 768, height: 432 } },
	compression: 0.05,
};
const metadataCall = {
	type: "video_metadata_call",
	id: "vmc_1",
	call_id: "call_1",
	execution: "client",
	...metadataArguments,
};
const readCall = {
	type: "video_read_call",
	id: "vrc_2",
	call_id: "call_2",
	execution: "client",
	status: "completed",
	...readArguments,
};
const functionCall = {
	type: "function_call",
	name: "lookup",
	id: "fc_3",
	call_id: "call_3",
	status: "completed",
	arguments: '{"query":"video"}',
};
const ordinaryReadCall = { ...functionCall, name: "video_read_call" };
const metadata = { duration_seconds: 1, width: 768, height: 432, source_fps: 24, has_audio: true };
const video = {
	frames: [{ timestamp_seconds: 0, image_url: "data:image/png;base64,aW1hZ2U=" }],
	audio: { start_seconds: 0, audio_url: "data:audio/wav;base64,YXVkaW8=" },
};
const omittedVideo = "[Video slice omitted: native video_read media is only replayed to the model that read it]";
const videoModel: Model<"openai-responses"> = { ...model, input: ["text", "image", "video"] };
const attachment = {
	type: "video",
	mimeType: "video/mp4",
	source: { kind: "client", videoId: "probe" },
} satisfies VideoContent;
const reference = { type: "input_video_reference", execution: "client", video_id: "probe" };
const declaration = { type: "video_read", execution: "client" };

function mixedVideoResults() {
	return [
		result("video_metadata_call", "call_1|vmc_1", JSON.stringify(metadata)),
		result("different_result_name", "call_2|vrc_2", JSON.stringify(video)),
		result("video_read_call", "call_3|fc_3", "ordinary result"),
	];
}

function streamCalls(
	items: readonly object[],
	added: readonly object[] = items,
	target: Model<"openai-responses"> = model,
) {
	const events = [
		...added.map((item, output_index) => ({ type: "response.output_item.added", output_index, item })),
		...items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
		{ type: "response.completed", response: { id: "resp_video", status: "completed", output: items } },
	];
	const body = events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`);
	return streamOpenAIResponses(
		target,
		normalizeContext({ messages: [{ role: "user", content: "Watch", timestamp: 0 }] }),
		{
			apiKey: "test",
			transport: "sse",
			fetch: async () => new Response(body.join(""), { headers: { "content-type": "text/event-stream" } }),
		},
	);
}

function result(toolName: string, toolCallId: string, text: string, isError = false): ToolResultMessage {
	return { role: "toolResult", toolName, toolCallId, content: [{ type: "text", text }], isError, timestamp: 2 };
}

function replay(assistant: AssistantMessage, results: ToolResultMessage[], target: Model<"openai-responses"> = model) {
	return convertResponsesMessages(
		target,
		normalizeContext({ messages: [assistant, ...results] }),
		OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
	);
}

describe("OpenAI Responses native video tools", () => {
	it("introduces each selector once and keeps video_read out of additional_tools and function outputs", async () => {
		const assistant = await streamCalls([functionCall]).result();
		const lookup = result("lookup", "call_3|fc_3", "Second clip");
		lookup.content.push({ ...attachment, source: { kind: "client", videoId: "second" } }, attachment);
		const prompt = prepareResponsesPrompt(
			videoModel,
			normalizeContext({
				tools: [{ name: "lookup", description: "get clip", parameters: Type.Object({}) }],
				messages: [
					{ role: "user", content: [attachment, { type: "text", text: "Compare" }], timestamp: 1 },
					assistant,
					lookup,
				],
			}),
			OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
			{ toolSupport: "changes" },
		);
		const secondClipText: unknown = expect.stringContaining("Second clip");
		expect(prompt.requestTools).toEqual([declaration]);
		expect(prompt.input).toMatchObject([
			{ type: "additional_tools", tools: [{ type: "function", name: "lookup" }] },
			{ role: "user", content: [reference, { type: "input_text", text: "Compare" }] },
			functionCall,
			{ type: "function_call_output", output: secondClipText },
			{ role: "user", content: [{ ...reference, video_id: "second" }] },
		]);
	});

	it("keeps parallel tool outputs contiguous before follow-up video references", async () => {
		const notesCall = {
			...functionCall,
			name: "read",
			id: "fc_4",
			call_id: "call_4",
			arguments: '{"path":"notes.txt"}',
		};
		const assistant = await streamCalls([functionCall, notesCall]).result();
		const clip = result("lookup", "call_3|fc_3", "Clip ready");
		clip.content.push(attachment);
		const notes = result("read", "call_4|fc_4", "Notes text");

		const clipReadyText: unknown = expect.stringContaining("Clip ready");
		expect(replay(assistant, [clip, notes], videoModel)).toMatchObject([
			functionCall,
			notesCall,
			{ type: "function_call_output", call_id: "call_3", output: clipReadyText },
			{ type: "function_call_output", call_id: "call_4", output: "Notes text" },
			{ role: "user", content: [reference] },
		]);

		const secondClip = result("read", "call_4|fc_4", "Second clip");
		secondClip.content.push({ ...attachment, source: { kind: "client", videoId: "second" } });
		const secondClipText: unknown = expect.stringContaining("Second clip");
		expect(
			convertResponsesMessages(
				videoModel,
				normalizeContext({
					messages: [assistant, clip, secondClip, { role: "user", content: "Compare both", timestamp: 3 }],
				}),
				OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
			),
		).toMatchObject([
			functionCall,
			notesCall,
			{ type: "function_call_output", call_id: "call_3", output: clipReadyText },
			{ type: "function_call_output", call_id: "call_4", output: secondClipText },
			{ role: "user", content: [reference, { ...reference, video_id: "second" }] },
			{ role: "user", content: [{ type: "input_text", text: "Compare both" }] },
		]);
	});

	it("does not send unprepared video bytes, paths or foreign URIs as images", () => {
		const clips: VideoContent[] = [
			{ type: "video", mimeType: "video/mp4", data: "PRIVATE_BYTES" },
			{ ...attachment, source: { kind: "file", path: "/PRIVATE_PATH", size: 1, mtimeMs: 0 } },
			{ ...attachment, source: { kind: "uri", uri: "https://example.org/PRIVATE_URI" } },
		];
		const prompt = prepareResponsesPrompt(
			videoModel,
			normalizeContext({ messages: [{ role: "user", content: clips, timestamp: 1 }] }),
			OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
		);
		const videoOmittedText: unknown = expect.stringContaining("video omitted");
		expect(prompt.requestTools).toEqual([]);
		expect(prompt.input).toEqual([
			{
				role: "user",
				content: clips.map(() => ({ type: "input_text", text: videoOmittedText })),
			},
		]);
	});

	it("counts UTF-8 bytes for client selectors and omits invalid ones in tool results", async () => {
		const assistant = await streamCalls([functionCall]).result();
		const lookup = result("lookup", "call_3|fc_3", "Clips:");
		const videoId = "é".repeat(32);
		for (const id of ["", `${videoId}a`, videoId]) {
			lookup.content.push({ ...attachment, source: { kind: "client", videoId: id } });
		}
		const toolVideoOmittedText: unknown = expect.stringContaining("tool video omitted");
		expect(replay(assistant, [lookup], videoModel)).toMatchObject([
			functionCall,
			{ type: "function_call_output", output: toolVideoOmittedText },
			{ role: "user", content: [{ ...reference, video_id: videoId }] },
		]);
	});

	it("drops orphaned or failed metadata pairs but keeps valid reads and unrelated functions", async () => {
		const assistant = await streamCalls([metadataCall, readCall, functionCall]).result();
		const results = mixedVideoResults();
		results[0] = result("video_metadata_call", "call_1|vmc_1", "Unavailable", true);
		const prepare = async (target: Model<"openai-responses">, clips: VideoContent[]) => {
			const prompt = prepareResponsesPrompt(
				target,
				normalizeContext({ messages: [{ role: "user", content: clips, timestamp: 1 }, assistant, ...results] }),
				OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
			);
			return prompt.finalizePayload({ input: prompt.input, tools: prompt.requestTools }, undefined);
		};
		const ordinary = { type: "function_call_output", call_id: "call_3", output: "ordinary result" };
		expect(await prepare(videoModel, [])).toEqual({ input: [functionCall, ordinary], tools: [] });
		expect(await prepare(model, [attachment])).toMatchObject({
			input: [{ role: "user", content: [{ type: "input_text" }] }, functionCall, ordinary],
			tools: [],
		});
		expect(await prepare(videoModel, [attachment])).toMatchObject({
			input: [
				{ role: "user", content: [reference] },
				readCall,
				functionCall,
				{ type: "video_read_call_output", output: video },
				ordinary,
			],
			tools: [declaration],
		});
	});

	it("emits client calls from SSE and replays complete wire items and structured outputs in a mixed turn", async () => {
		const finalReadCall = { ...readCall, provider_extra: { preserved: true } };
		const stream = streamCalls(
			[metadataCall, functionCall, finalReadCall],
			[metadataCall, functionCall, { ...readCall, compression: undefined }],
		);
		const events = [];
		for await (const event of stream) {
			if (event.type.startsWith("toolcall_")) {
				events.push(event.type);
			}
		}
		const assistant = await stream.result();

		expect(assistant.stopReason, assistant.errorMessage).toBe("toolUse");
		expect(events.filter((type) => type === "toolcall_start")).toHaveLength(3);
		expect(events.filter((type) => type === "toolcall_end")).toHaveLength(3);
		expect(assistant.content).toEqual([
			{
				type: "toolCall",
				id: "call_1|vmc_1",
				name: "video_metadata_call",
				arguments: metadataArguments,
				thoughtSignature: JSON.stringify(metadataCall),
			},
			{ type: "toolCall", id: "call_3|fc_3", name: "lookup", arguments: { query: "video" } },
			{
				type: "toolCall",
				id: "call_2|vrc_2",
				name: "video_read_call",
				arguments: readArguments,
				thoughtSignature: JSON.stringify(finalReadCall),
			},
		]);
		expect(
			replay(assistant, [
				result("video_metadata_call", "call_1|vmc_1", JSON.stringify(metadata)),
				result("lookup", "call_3|fc_3", "found"),
				result("video_read_call", "call_2|vrc_2", JSON.stringify(video)),
			]),
		).toEqual([
			metadataCall,
			functionCall,
			finalReadCall,
			{ type: "video_metadata_call_output", execution: "client", call_id: "call_1", output: metadata },
			{ type: "function_call_output", call_id: "call_3", output: "found" },
			{ type: "video_read_call_output", execution: "client", status: "completed", call_id: "call_2", output: video },
		]);
	});

	it("restores implicit client execution before streaming and replaying video reads", async () => {
		const { execution: _execution, ...implicit } = readCall;
		const assistant = await streamCalls(
			[implicit, functionCall],
			[{ ...implicit, status: "in_progress" }, functionCall],
		).result();
		expect(assistant.content).toMatchObject([
			{ type: "toolCall", name: "video_read_call", arguments: readArguments },
			{ type: "toolCall", name: "lookup" },
		]);
		const items = replay(assistant, [
			result("video_read_call", "call_2|vrc_2", JSON.stringify(video)),
			result("lookup", "call_3|fc_3", "found"),
		]);
		expect(items[0]).toEqual(readCall);
		expect(items[2]).toMatchObject({ type: "video_read_call_output", execution: "client", output: video });
	});

	const { execution: _implicitExec, ...implicitReadCall } = readCall;
	const { frames: _optFrames, compression: _optCompression, ...minimalReadCall } = readCall;
	const { id: _optId, ...idlessMetadataCall } = metadataCall;

	it.each<[string, readonly object[]]>([
		[
			"server-executed calls",
			[
				{ ...metadataCall, execution: "server" },
				{ ...readCall, execution: "server" },
			],
		],
		["hosted file_id calls without explicit execution", [{ ...implicitReadCall, file_id: "file-1" }]],
	])("does not surface %s as client tool calls", async (_label, items) => {
		const output = await streamCalls(items).result();
		expect(output.stopReason, output.errorMessage).toBe("stop");
		expect(output.content).toEqual([]);
	});

	it.each<[string, object, readonly object[] | undefined, string, string, Record<string, unknown>]>([
		[
			"standalone read call without optional arguments",
			minimalReadCall,
			undefined,
			"call_2|vrc_2",
			"video_read_call",
			{ video_id: "probe", start_seconds: 0, end_seconds: 1, modalities: ["frames", "audio"] },
		],
		[
			"metadata call without item ID first seen on output_item.done",
			idlessMetadataCall,
			[],
			"call_1",
			"video_metadata_call",
			metadataArguments,
		],
	])("normalizes a %s into a client tool call", async (_label, call, added, id, name, args) => {
		const output = await streamCalls([call], added).result();
		expect(output.stopReason, output.errorMessage).toBe("toolUse");
		expect(output.content).toEqual([
			{ type: "toolCall", id, name, arguments: args, thoughtSignature: JSON.stringify(call) },
		]);
	});

	it("pairs native results by call ID and leaves error output as text even when it is JSON", async () => {
		const output = await streamCalls([metadataCall, readCall]).result();
		expect(
			replay(output, [
				result("different_result_name", "call_1|vmc_1", JSON.stringify(metadata), true),
				result("video_read_call", "call_2|vrc_2", JSON.stringify(video), true),
			]),
		).toEqual([
			metadataCall,
			readCall,
			{
				type: "video_metadata_call_output",
				execution: "client",
				call_id: "call_1",
				output: JSON.stringify(metadata),
			},
			{
				type: "video_read_call_output",
				execution: "client",
				status: "completed",
				call_id: "call_2",
				output: JSON.stringify(video),
			},
		]);
	});

	it.each([
		["{broken", "{broken", "[]", "[]"],
		["null", "null", '{"not_frames_or_audio":true}', '{"not_frames_or_audio":true}'],
		["unavailable", "unavailable", JSON.stringify({ audio: video.audio }), { audio: video.audio }],
	])(
		"preserves non-object metadata text and only structures read outputs with frames or audio (%s)",
		async (metaText, metaOutput, readText, readOutput) => {
			const output = await streamCalls([metadataCall, readCall]).result();
			expect(
				replay(output, [
					result("video_metadata_call", "call_1|vmc_1", metaText),
					result("video_read_call", "call_2|vrc_2", readText),
				]).slice(2),
			).toEqual([
				{ type: "video_metadata_call_output", execution: "client", call_id: "call_1", output: metaOutput },
				{
					type: "video_read_call_output",
					execution: "client",
					status: "completed",
					call_id: "call_2",
					output: readOutput,
				},
			]);
		},
	);

	const fcIdMatcher: unknown = expect.stringMatching(/^fc_\w+$/);
	it.each([
		{ target: { ...model, id: "gpt-5.4" }, expectedId: undefined },
		{ target: { ...model, provider: "openai" }, expectedId: fcIdMatcher },
	] satisfies Array<{ target: Model<"openai-responses">; expectedId: unknown }>)(
		"normalizes calls and outputs together on foreign replay ($target.provider/$target.id)",
		async ({ target, expectedId }) => {
			const output = await streamCalls([metadataCall, readCall, ordinaryReadCall]).result();
			const items = replay(output, mixedVideoResults(), target);
			expect(items).toMatchObject([
				{
					type: "function_call",
					call_id: "call_1",
					name: "video_metadata_call",
					arguments: JSON.stringify(metadataArguments),
				},
				{
					type: "function_call",
					call_id: "call_2",
					name: "video_read_call",
					arguments: JSON.stringify(readArguments),
				},
				{ type: "function_call", call_id: "call_3", name: "video_read_call", arguments: functionCall.arguments },
				{ type: "function_call_output", call_id: "call_1", output: JSON.stringify(metadata) },
				{ type: "function_call_output", call_id: "call_2", output: omittedVideo },
				{ type: "function_call_output", call_id: "call_3", output: "ordinary result" },
			]);
			for (const item of items.slice(0, 2)) {
				const id = "id" in item ? item.id : undefined;
				expect(id).toEqual(expectedId);
			}
		},
	);

	it.each([
		{ ...model, api: "anthropic-messages", provider: "anthropic", id: "claude-sonnet-4-6" },
		{ ...model, api: "google-generative-ai", provider: "google", id: "gemini-4-neon" },
		{ ...model, api: "google-interactions", provider: "google", id: "gemini-4-neon" },
	] satisfies Model<"anthropic-messages" | "google-generative-ai" | "google-interactions">[])(
		"omits only native media when transforming history for $api",
		async (target) => {
			const assistant = await streamCalls([metadataCall, readCall, ordinaryReadCall]).result();
			const results = mixedVideoResults();
			const diagnostics = { error: "partial slice", message: "Decoding stopped early" };
			const diagnosticText = { type: "text", text: "  Returned partial media.\n" } as const;
			const failed = result("video_read_call", "call_2|vrc_2", JSON.stringify({ ...video, ...diagnostics }), true);
			failed.content.push(diagnosticText);
			const [, , replayedError] = transformMessages([assistant, results[0], failed, results[2]], target, (id) =>
				id.replace("|", "_"),
			);
			expect(replayedError).toEqual({
				...failed,
				toolCallId: "call_2_vrc_2",
				content: [
					{ type: "text", text: JSON.stringify(diagnostics) },
					{ type: "text", text: omittedVideo },
					diagnosticText,
				],
			});
			const replayed = transformMessages([assistant, ...results], target, (id) => id.replace("|", "_"));
			expect(replayed.slice(1)).toEqual([
				result("video_metadata_call", "call_1_vmc_1", JSON.stringify(metadata)),
				result("different_result_name", "call_2_vrc_2", omittedVideo),
				result("video_read_call", "call_3_fc_3", "ordinary result"),
			]);
			for (const [text, isError] of [
				["Tool video_read_call not found", true],
				["Video unavailable", false],
			] as const) {
				const readResult = result("video_read_call", "call_2|vrc_2", text, isError);
				const replayedCase = transformMessages([assistant, results[0], readResult, results[2]], target, (id) =>
					id.replace("|", "_"),
				);
				expect(replayedCase[2]).toEqual({ ...readResult, toolCallId: "call_2_vrc_2" });
			}
			expect(replay(assistant, results)[4]).toMatchObject({ type: "video_read_call_output", output: video });
		},
	);

	it("redacts native video JSON split across text blocks when switching models", async () => {
		const assistant = await streamCalls([readCall]).result();
		const diagnostics = { message: "Partial slice" };
		const split = result("video_read_call", "call_2|vrc_2", `{"frames":${JSON.stringify(video.frames)},`);
		split.content.push(
			{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
			{ type: "text", text: `"audio":${JSON.stringify(video.audio)},` },
			{ type: "text", text: `"message":${JSON.stringify(diagnostics.message)}}` },
		);

		expect(replay(assistant, [split])[1]).toMatchObject({
			type: "video_read_call_output",
			output: { ...video, ...diagnostics },
		});
		expect(replay(assistant, [split], { ...model, id: "gpt-5.4", input: ["text"] })[1]).toEqual({
			type: "function_call_output",
			call_id: "call_2",
			output: `${JSON.stringify(diagnostics)}\n${omittedVideo}\n(tool image omitted: model does not support images)`,
		});

		const audio = { type: "audio", mimeType: "audio/wav", data: "UklGRg==" } as const;
		split.content.push(audio);
		const target: Model<"openai-responses"> = { ...model, provider: "other", input: ["text", "audio"] };
		const budgeted = downgradeUnsupportedMedia([assistant, split], target);
		expect(transformMessages(budgeted, target)[1].content).toEqual([
			{ type: "text", text: JSON.stringify(diagnostics) },
			{ type: "text", text: omittedVideo },
			{ type: "text", text: "(tool image omitted: model does not support images)" },
			audio,
		]);
	});

	it("keeps ordinary xAI tool declarations with native video names", () => {
		const makeTool = (name: string): Tool => ({ name, description: name, parameters: Type.Object({}) });
		expect(OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES).toEqual(["video_metadata_call", "video_read_call"]);
		expect(responsesVideoToolNames).toBe(OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES);
		const grammar: Tool = {
			...makeTool("query"),
			parameters: Type.Object({ input: Type.String() }),
			constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /[a-z]+/" } },
		};
		expect(
			prepareResponsesPrompt(
				xaiModel,
				normalizeContext({
					messages: [],
					tools: [...OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES.map(makeTool), makeTool("lookup"), grammar],
				}),
				OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
				{ toolOptions: { supportsOpenAIGrammarTools: true } },
			).requestTools,
		).toMatchObject([
			{ type: "function", name: "video_metadata_call" },
			{ type: "function", name: "video_read_call" },
			{ type: "function", name: "lookup" },
			{ type: "custom", name: "query", format: { type: "grammar", syntax: "lark" } },
		]);
	});

	it.each([xaiModel, model])("replays ordinary functions with native video names on $provider/$id", async (target) => {
		const calls = OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES.map((name, index) => ({
			type: functionCall.type,
			status: functionCall.status,
			arguments: functionCall.arguments,
			name,
			id: `fc_${index}`,
			call_id: `call_${index}`,
		}));
		const assistant = await streamCalls(calls, calls, target).result();
		expect(assistant.stopReason, assistant.errorMessage).toBe("toolUse");
		expect(
			replay(
				assistant,
				calls.map((call) => result(call.name, `${call.call_id}|${call.id}`, "ordinary result")),
				target,
			),
		).toEqual([
			...calls,
			...calls.map((call) => ({
				type: "function_call_output",
				call_id: call.call_id,
				output: "ordinary result",
			})),
		]);
	});
});
