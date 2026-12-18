import type { ResponseInput } from "openai/resources/responses/responses.js";
import { describe, expect, it, vi } from "vitest";
import { streamSimple as azure } from "../src/api/azure-openai-responses.ts";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import { streamSimple as openai } from "../src/api/openai-responses.ts";
import { getCacheWarmingRequestOptions, isCacheWarmingReplayable } from "../src/cache-warming.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Message, SimpleStreamOptions } from "../src/types.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { transformMessages } from "../src/utils/transform-messages.ts";

const model = getBuiltinModel("openai", "gpt-6.3-astra");
const codexModel = { ...getBuiltinModel("openai-codex", "gpt-6.3-astra"), baseUrl: "https://example.test" };
const account = { "https://api.openai.com/auth": { chatgpt_account_id: "test" } };
const apiKey = `test.${Buffer.from(JSON.stringify(account)).toString("base64url")}.test`;
const user = { role: "user", content: "hello", timestamp: 1 } as const;
const context = normalizeContext({ messages: [user] });

function reply(events: object[] = [], transformations: object[] = []) {
	const terminal = {
		type: "response.completed",
		response: { id: "resp_1", status: "completed", input_transformations: transformations },
	};
	return new Response([...events, terminal].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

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
	const requests: ResponseInput[] = [];
	const result = await openai(model, transcript, {
		apiKey: "sk-test",
		transport: "sse",
		fetch: async (_, init) => {
			requests.push(JSON.parse(String(init?.body)).input);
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
	const requests: ResponseInput[] = [];
	const options: SimpleStreamOptions = {
		apiKey: route === "codex" ? apiKey : "sk-test",
		transport: "sse",
		fetch: async (_, init) => {
			requests.push(JSON.parse(String(init?.body)).input);
			return reply();
		},
	};
	const stream = route === "codex" ? codex(codexModel, transcript, options) : openai(model, transcript, options);
	const result = await stream.result();
	expect(result.stopReason, result.errorMessage).toBe("stop");
	expect(requests[0].filter((item) => "role" in item && item.role === "user")).toEqual([
		{
			role: "user",
			content: [
				{ type: "input_text", text: expect.stringContaining("audio omitted") },
				{ type: "input_text", text: expect.stringContaining("audio omitted") },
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
	const fitting = { type: "audio", mimeType: "audio/x-wav", data } as const;
	const oversized = { ...fitting, data: `${data}AAAA` };
	const messages: Message[] = [{ ...user, content: [fitting, oversized] }];
	const [projected] = transformMessages(messages, model);
	if (typeof projected.content === "string") throw new Error("Expected audio blocks");
	expect(projected.content.map((part) => part.type)).toEqual(["audio", "text"]);
	expect(projected.content[1]).toMatchObject({ text: expect.stringContaining("50 MiB") });
	expect(messages[0].content).toEqual([fitting, oversized]);
});

describe("PIF-366: cache warming needs a capped, reproducible prompt", () => {
	it.each([
		{ apiKey: "sk-key", persistent: false, eligible: true },
		{ apiKey: "chatgpt-sign-in", persistent: false, eligible: false },
		{ apiKey: "sk-key", persistent: true, eligible: false },
	])("checks the native $apiKey request with persistent=$persistent", async ({ apiKey, persistent, eligible }) => {
		const requests: Record<string, unknown>[] = [];
		const options: SimpleStreamOptions = {
			apiKey,
			persistent,
			reasoning: "high",
			fetch: async (_, init) => {
				requests.push(JSON.parse(String(init?.body)));
				return reply();
			},
		};
		const warm = getCacheWarmingRequestOptions(options, new AbortController().signal);
		for (const request of [options, warm]) {
			expect((await openai(model, context, request).result()).stopReason).toBe("stop");
		}
		const [original, replay] = requests;
		if (persistent) {
			expect(original.tools).toContainEqual({ type: "clock" });
			expect(replay.tools).toBeUndefined();
			expect(replay.reasoning).not.toEqual(original.reasoning);
		} else if (!eligible) {
			expect(replay).not.toHaveProperty("max_output_tokens");
		} else {
			expect(replay).toEqual({ ...original, max_output_tokens: 16 });
		}
		expect(isCacheWarmingReplayable(model, options)).toBe(eligible);
	});

	it("excludes Codex routes that omit max_output_tokens", async () => {
		const uncapped = { ...codexModel, compat: { ...codexModel.compat, supportsMaxOutputTokens: false } };
		const requests: object[] = [];
		const options: SimpleStreamOptions = {
			apiKey,
			transport: "sse",
			fetch: async (_, init) => {
				requests.push(JSON.parse(String(init?.body)));
				return reply();
			},
		};
		const warm = getCacheWarmingRequestOptions(options, new AbortController().signal);
		expect((await codex(uncapped, context, warm).result()).stopReason).toBe("stop");
		expect(requests[0]).not.toHaveProperty("max_output_tokens");
		expect(isCacheWarmingReplayable(uncapped, options)).toBe(false);
	});
});

describe("PIF-368: Codex HTTP retries", () => {
	it.each([
		[403, "forbidden"],
		[413, "payload_too_large"],
		[429, "usage_limit_reached"],
		[429, "usage_not_included"],
	] as const)("stops at the first %i %s", async (status, code) => {
		const fetch = vi.fn(async () =>
			Response.json(
				{ error: { code, message: "Rejected" } },
				{
					status,
					headers: { "retry-after": "0" },
				},
			),
		);
		const result = await codex(codexModel, context, { apiKey, transport: "sse", fetch, maxRetries: 1 }).result();
		expect(result.stopReason).toBe("error");
		expect(isRetryableAssistantError(result)).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each([0, 1])("recovers from transient throttling with %i provider retries", async (maxRetries) => {
		const fetch = vi
			.fn(async () => reply())
			.mockResolvedValueOnce(
				Response.json(
					{
						error: { code: "rate_limit_exceeded", message: "Please slow down" },
					},
					{ status: 429, headers: { "retry-after": "0" } },
				),
			);
		const result = await retryAssistantCall(
			() => codex(codexModel, context, { apiKey, transport: "sse", fetch, maxRetries }).result(),
			{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
			undefined,
		);
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});

it.each(["openai", "azure", "codex"])("PIF-370: evicts only the rejected post-hook prefix on %s", async (route) => {
	const messages: Message[] = [user];
	const sent: ResponseInput[] = [];
	const options: SimpleStreamOptions = {
		apiKey: route === "codex" ? apiKey : "sk-test",
		transport: "sse",
		fetch: async (_, init) => {
			sent.push(JSON.parse(String(init?.body)).input);
			if (sent.length === 1)
				return reply([
					{
						type: "response.output_item.done",
						output_index: 0,
						item: { type: "reasoning", id: "rs_dead", summary: [], encrypted_content: "opaque" },
					},
				]);
			if (sent.length === 2)
				return reply([], [{ type: "reasoning", id: "rs_dead", action: "removed", reason: "prefix_mismatch" }]);
			return reply();
		},
	};
	const turn = async () => {
		const transcript = normalizeContext({ messages });
		const stream =
			route === "codex"
				? codex(codexModel, transcript, options)
				: route === "azure"
					? azure(
							{
								...model,
								api: "azure-openai-responses",
								provider: "azure",
								baseUrl: "https://example.openai.azure.com",
							},
							transcript,
							options,
						)
					: openai(model, transcript, options);
		const output = await stream.result();
		expect(output.stopReason, output.errorMessage).toBe("stop");
		messages.push(output, user);
	};
	await turn();
	options.onPayload = (payload) => {
		const body = payload as { input: ResponseInput };
		return Object.freeze({ ...body, input: Object.freeze([{ role: "developer", content: "edit" }, ...body.input]) });
	};
	await turn();
	await turn();
	await turn();
	delete options.onPayload;
	await turn();
	expect(sent.map((input) => input.flatMap((item) => (item.type === "reasoning" ? [item.id] : [])))).toEqual([
		[],
		["rs_dead"],
		[],
		[],
		["rs_dead"],
	]);
});
