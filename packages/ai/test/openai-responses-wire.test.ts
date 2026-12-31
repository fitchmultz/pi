import { expect, it, vi } from "vitest";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import { streamSimple as openai } from "../src/api/openai-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { AudioContent, Message, SimpleStreamOptions } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { projectGatewayMessages, transformMessages } from "../src/utils/transform-messages.ts";
import {
	codexApiKey as apiKey,
	codexModel,
	model,
	parseRequestInput,
	reply,
	streamForRoute,
	user,
} from "./openai-responses-fixtures.ts";

it("PIF-409: sends inline files in user order without exposing local references", async () => {
	const pdf = { type: "document", filename: "/private/report.pdf", mimeType: "application/pdf" } as const;
	const transcript = normalizeContext({
		messages: [
			{
				...user,
				content: [
					{ ...pdf, data: "JVBERg==" },
					{ type: "text", text: "Compare" },
					{ ...pdf, source: { kind: "file", path: pdf.filename, size: 4, mtimeMs: 1 } },
				],
			},
		],
	});
	const requests: Record<string, unknown>[][] = [];
	const result = await openai(model, transcript, {
		apiKey: "sk-test",
		transport: "sse",
		fetch: async (_, init) => {
			requests.push(parseRequestInput(init?.body));
			return reply();
		},
	}).result();
	expect(result.stopReason, result.errorMessage).toBe("stop");
	expect(requests[0]).toEqual([
		{
			role: "user",
			content: [
				{ type: "input_file", filename: "report.pdf", file_data: "data:application/pdf;base64,JVBERg==" },
				{ type: "input_text", text: "Compare" },
				{ type: "input_text", text: "(document omitted: model requires inline document data)" },
			],
		},
	]);
});

it.each(["openai", "codex"])("PIF-405: sends recordings in place on %s and omits unplayable history", async (route) => {
	const transcript = normalizeContext({
		messages: [
			{
				...user,
				content: [
					{ type: "audio", mimeType: "audio/flac", data: "RkxBQw==" },
					{ type: "audio", mimeType: "audio/pcm", data: "UENN" },
				],
			},
			{
				...user,
				content: [
					{ type: "audio", mimeType: "audio/x-m4a", data: "YQ==" },
					{ type: "text", text: "Compare these clips" },
					{ type: "audio", mimeType: "audio/mp3", data: "Yg==" },
					{ type: "audio", mimeType: "audio/webm; codecs=opus", data: "Yw==" },
				],
			},
		],
	});
	const requests: Record<string, unknown>[][] = [];
	const options: SimpleStreamOptions = {
		apiKey: route === "codex" ? apiKey : "sk-test",
		transport: "sse",
		fetch: async (_, init) => {
			requests.push(parseRequestInput(init?.body));
			return reply();
		},
	};
	const stream = route === "codex" ? codex(codexModel, transcript, options) : openai(model, transcript, options);
	const result = await stream.result();
	expect(result.stopReason, result.errorMessage).toBe("stop");
	const omittedAudio: unknown = expect.stringContaining("audio omitted");
	expect(requests[0].filter((item) => item.role === "user")).toEqual([
		{
			role: "user",
			content: [
				{ type: "input_text", text: omittedAudio },
				{ type: "input_text", text: omittedAudio },
			],
		},
		{
			role: "user",
			content: [
				{ type: "input_audio", audio_url: "data:audio/mp4;base64,YQ==" },
				{ type: "input_text", text: "Compare these clips" },
				{ type: "input_audio", audio_url: "data:audio/mpeg;base64,Yg==" },
				{ type: "input_audio", audio_url: "data:audio/webm;base64,Yw==" },
			],
		},
	]);
});

it("bounds each inline recording by its complete 50 MiB Responses data URL, including the canonical prefix", () => {
	const limit = 50 * 1024 * 1024;
	const prefix = "data:audio/wav;base64,";
	const data = "A".repeat(4 * Math.floor((limit - prefix.length) / 4));
	const fitting = { type: "audio", mimeType: "audio/x-wav", data, durationSec: 705 } as const;
	const oversized = { ...fitting, data: `${data}AAAA` };
	const messages: Message[] = [{ ...user, content: [fitting, oversized] }];
	const [projected] = transformMessages(messages, model);
	if (typeof projected.content === "string") {
		throw new Error("Expected audio blocks");
	}
	expect(projected.content.map((part) => part.type)).toEqual(["audio", "text"]);
	const sizeLimitText: unknown = expect.stringContaining("50 MiB");
	expect(projected.content[1]).toMatchObject({ text: sizeLimitText });
	expect(messages[0].content).toEqual([fitting, oversized]);
});

it.each(["openai", "azure", "codex"] as const)(
	"PIF-470: fits measured user and tool recordings newest first within the decoded audio limit on %s",
	async (route) => {
		// Duration metadata models hydrated 24 kHz mono PCM16; the wire stubs stay tiny.
		const clip = (data: string, samples: number): AudioContent => ({
			type: "audio",
			mimeType: "audio/m4a",
			data,
			durationSec: samples / 24_000,
		});
		// These counts sum to exactly 64 MiB of PCM. Dividing then multiplying the
		// first count by 24,000 rounds slightly above the integer in JavaScript.
		const fitting = clip("YQ==", 16_000_010);
		const crossing = clip("Yg==", 16_000_010.25); // One extra 96 kHz source sample.
		const olderToolClip = clip("Yw==", 17_554_422);
		const newestToolClip = clip("ZA==", 17_554_422);
		const unsupported = { ...clip("ZQ==", 24_000_000), mimeType: "audio/flac" };
		const unmeasured: AudioContent = { type: "audio", mimeType: "audio/m4a", data: "Zg==" };
		const gemini = getBuiltinModel("google", "gemini-4-neon");
		const messages: Message[] = [
			{ ...user, content: [fitting, { type: "text", text: "Compare with the read result" }, crossing] },
			{
				...fauxAssistantMessage(fauxToolCall("read", { path: "clips.m4a" }, { id: "call_read" }), {
					stopReason: "toolUse",
					timestamp: 2,
				}),
				api: gemini.api,
				provider: gemini.provider,
				model: gemini.id,
			},
			{
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				isError: false,
				timestamp: 3,
				content: [
					olderToolClip,
					{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
					{ type: "text", text: "Latest recording" },
					newestToolClip,
					unsupported,
					unmeasured,
				],
			},
		];
		const original = structuredClone(messages);
		const requests: Record<string, unknown>[][] = [];
		const result = await streamForRoute(route, normalizeContext({ messages }), {
			apiKey: route === "codex" ? apiKey : "sk-test",
			transport: "sse",
			fetch: async (_, init) => {
				requests.push(parseRequestInput(init?.body));
				return reply();
			},
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");

		const combinedLimit: unknown = expect.stringContaining("combined audio input limit");
		const unsupportedFormat: unknown = expect.stringContaining("Responses requires WAV, MP3, M4A, WebM or Ogg");
		expect(requests[0].find((item) => item.role === "user")?.content).toEqual([
			{ type: "input_audio", audio_url: "data:audio/mp4;base64,YQ==" },
			{ type: "input_text", text: "Compare with the read result" },
			{ type: "input_text", text: combinedLimit },
		]);
		expect(requests[0].find((item) => item.type === "function_call_output")).toEqual({
			type: "function_call_output",
			call_id: "call_read",
			output: [
				{ type: "input_text", text: combinedLimit },
				{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,aW1hZ2U=" },
				{ type: "input_text", text: "Latest recording" },
				{ type: "input_audio", audio_url: "data:audio/mp4;base64,ZA==" },
				{ type: "input_text", text: unsupportedFormat },
				{ type: "input_audio", audio_url: "data:audio/mp4;base64,Zg==" },
			],
		});
		const gateway = projectGatewayMessages(messages, model);
		expect(gateway[0].content[2]).toEqual({ type: "text", text: combinedLimit });
		expect(gateway[2].content[3]).toEqual({ type: "audio", mimeType: "audio/mp4", data: "ZA==" });
		expect(messages).toEqual(original);
		const backOnGemini = transformMessages(messages, gemini);
		expect(backOnGemini[0].content).toEqual(original[0].content);
		expect(backOnGemini[2].content).toEqual(original[2].content);
	},
);

it("cancels the unread Responses body when an onResponse hook rejects", async () => {
	const cancel = vi.fn<() => void>();
	const result = await openai(model, normalizeContext({ messages: [user] }), {
		apiKey: "sk-test",
		transport: "sse",
		fetch: async () => new Response(new ReadableStream({ cancel })),
		onResponse: async () => {
			throw new Error("hook rejected");
		},
	}).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("hook rejected");
	expect(cancel).toHaveBeenCalledOnce();
});
