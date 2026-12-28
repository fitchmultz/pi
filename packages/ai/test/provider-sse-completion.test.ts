import { describe, expect, it, vi } from "vitest";
import { stream as anthropic } from "../src/api/anthropic-messages.ts";
import { stream as google } from "../src/api/google-interactions.ts";
import { stream as openai } from "../src/api/openai-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { FetchFunction } from "../src/types.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const apiKey = "sk-test";
const usage = { input_tokens: 7, output_tokens: 2 };
const providers = [
	{
		name: "OpenAI",
		send: (fetch: FetchFunction) => openai(getBuiltinModel("openai", "gpt-6.3-astra"), context, { apiKey, fetch }),
		events: [
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_1",
					content: [{ type: "output_text", text: "ok", annotations: [] }],
				},
			},
			{ type: "response.completed", response: { status: "completed", usage } },
		],
	},
	{
		name: "Anthropic",
		send: (fetch: FetchFunction) =>
			anthropic(getBuiltinModel("anthropic", "claude-opus-4-6"), context, { apiKey, fetch }),
		events: [
			{ type: "message_start", message: { id: "msg_1", usage } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
			{ type: "message_stop" },
		],
	},
	{
		name: "Google",
		send: (fetch: FetchFunction) =>
			google({ ...getBuiltinModel("google", "gemini-4-neon"), api: "google-interactions" }, context, {
				apiKey,
				fetch,
			}),
		events: [
			{ event_type: "step.start", index: 0, step: { type: "model_output" } },
			{ event_type: "step.delta", index: 0, delta: { type: "text", text: "ok" } },
			{ event_type: "step.stop", index: 0 },
			{
				event_type: "interaction.completed",
				interaction: {
					id: "int_1",
					status: "completed",
					usage: { total_input_tokens: 7, total_output_tokens: 2 },
				},
			},
		],
	},
];

describe.each(providers)("PIF-367: $name HTTP stream completion", ({ name, send, events }) => {
	async function runEnding(ending: "open" | "disconnect" | "premature") {
		const frames = (ending === "premature" ? events.slice(0, -1) : events).map((event) => {
			const eventName = "type" in event && typeof event.type === "string" ? event.type : "";
			const header = name === "Anthropic" ? `event: ${eventName}\n` : "";
			return `${header}data: ${JSON.stringify(event)}\n\n`;
		});
		const cancel = vi.fn<() => void>();
		const body = new ReadableStream<Uint8Array>(
			{
				start(controller) {
					controller.enqueue(new TextEncoder().encode(frames.join("")));
				},
				pull(controller) {
					if (ending !== "open") {
						controller.error(new Error("read ECONNRESET"));
					}
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		const result = await send(
			async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		).result();
		return { result, cancel };
	}

	it("respects the terminal event: open", async () => {
		const { result, cancel } = await runEnding("open");
		expect(result, result.errorMessage).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 7, output: 2 },
		});
		expect(cancel).toHaveBeenCalledOnce();
	}, 2000);

	it("respects the terminal event: disconnect", async () => {
		const { result } = await runEnding("disconnect");
		expect(result, result.errorMessage).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 7, output: 2 },
		});
	}, 2000);

	it("respects the terminal event: premature", async () => {
		const { result } = await runEnding("premature");
		expect(result.stopReason).toBe("error");
		expect(isRetryableAssistantError(result)).toBe(true);
	}, 2000);
});
