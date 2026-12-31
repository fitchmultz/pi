import { expect, it, vi } from "vitest";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import type { Message, SimpleStreamOptions } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { asRecord, asRecordArray } from "./json-body-helpers.ts";
import {
	codexApiKey as apiKey,
	codexModel,
	parseRequestInput,
	reply,
	sseResponse,
	streamForRoute,
	user,
} from "./openai-responses-fixtures.ts";

it.each(["openai", "azure", "codex"] as const)(
	"PIF-370: evicts only the rejected post-hook prefix on %s",
	async (route) => {
		const messages: Message[] = [user];
		const sent: Record<string, unknown>[][] = [];
		const options: SimpleStreamOptions = {
			apiKey: route === "codex" ? apiKey : "sk-test",
			transport: "sse",
			fetch: async (_, init) => {
				sent.push(parseRequestInput(init?.body));
				if (sent.length === 1) {
					return reply([
						{
							type: "response.output_item.done",
							output_index: 0,
							item: { type: "reasoning", id: "rs_dead", summary: [], encrypted_content: "opaque" },
						},
					]);
				}
				if (sent.length === 2) {
					return reply([], [{ type: "reasoning", id: "rs_dead", action: "removed", reason: "prefix_mismatch" }]);
				}
				return reply();
			},
		};
		const turn = async () => {
			const transcript = normalizeContext({ messages });
			const stream = streamForRoute(route, transcript, options);
			const output = await stream.result();
			expect(output.stopReason, output.errorMessage).toBe("stop");
			messages.push(output, user);
		};
		await turn();
		options.onPayload = (payload) => {
			const body = asRecord(payload, "payload");
			const input = asRecordArray(body.input, "payload input");
			return Object.freeze({ ...body, input: Object.freeze([{ role: "developer", content: "edit" }, ...input]) });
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
	},
);

it("PIF-470: does not replay rejected reasoning under the same trimmed audio prefix", async () => {
	const reasoning = { type: "reasoning", id: "rs_audio", summary: [], encrypted_content: "opaque" };
	const removal = { type: "reasoning", id: reasoning.id, action: "removed", reason: "prefix_mismatch" };
	const rejectAudio = () =>
		sseResponse([
			{
				type: "error",
				error: { code: "audio_too_large", message: "The combined audio input is too large." },
			},
		]);
	const responses = [
		reply([{ type: "response.output_item.done", output_index: 0, item: reasoning }]),
		rejectAudio(),
		reply([], [removal]),
		rejectAudio(),
		reply(),
	];
	const messages: Message[] = [{ ...user, content: [{ type: "audio", mimeType: "audio/m4a", data: "YQ==" }] }];
	const sent: Record<string, unknown>[][] = [];
	const onPayload = vi.fn<(payload: unknown) => undefined>();
	const turn = async () => {
		onPayload.mockClear();
		const result = await codex(codexModel, normalizeContext({ messages }), {
			apiKey,
			transport: "sse",
			onPayload,
			fetch: async (_, init) => {
				sent.push(parseRequestInput(init?.body));
				return responses.shift() ?? reply();
			},
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(onPayload).toHaveBeenCalledOnce();
		return result;
	};
	const seed = await turn();
	messages.push(seed, { ...user, timestamp: 2, content: [{ type: "audio", mimeType: "audio/m4a", data: "Yg==" }] });
	const rejected = await turn();
	const recordedHash: unknown = expect.any(String);
	expect(rejected.diagnostics).toMatchObject([
		{
			type: "openai_input_transformations",
			details: { transformations: [removal], prefixHashes: { [reasoning.id]: recordedHash } },
		},
	]);
	messages.push(rejected, { ...user, content: "Compare again", timestamp: 3 });
	await turn();

	expect(sent.map((input) => asRecordArray(input.find((item) => item.role === "user")?.content)[0].type)).toEqual([
		"input_audio",
		"input_audio",
		"input_text",
		"input_audio",
		"input_text",
	]);
	expect(sent.map((input) => input.flatMap((item) => (item.type === "reasoning" ? [item.id] : [])))).toEqual([
		[],
		[reasoning.id],
		[reasoning.id],
		[reasoning.id],
		[],
	]);
});
