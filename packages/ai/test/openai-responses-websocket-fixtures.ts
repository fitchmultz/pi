import { onTestFinished, vi } from "vitest";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { Model } from "../src/types.ts";
import { FakeWebSocketHarness } from "./responses-websocket.ts";

export function createOpenAIModel(overrides: Partial<Model<"openai-responses">> = {}): Model<"openai-responses"> {
	return {
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2, output: 15, cacheRead: 0.1, cacheWrite: 2.5 },
		contextWindow: 272000,
		maxTokens: 128000,
		compat: {
			supportsMidConvoSystemMessages: true,
			supportsMidConvoEffort: true,
			supportsExplicitPromptCacheMode: true,
		},
		...overrides,
	};
}

export function createSseReplyResponse(responseId: string, text: string): Response {
	const item = {
		type: "message",
		id: "msg_sse_1",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	const events = [
		{ type: "response.created", sequence_number: 0, response: { id: responseId } },
		{ type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...item, content: [] } },
		{ type: "response.output_text.delta", sequence_number: 2, output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", sequence_number: 3, output_index: 0, item },
		{
			type: "response.completed",
			sequence_number: 4,
			response: {
				id: responseId,
				status: "completed",
				output: [item],
				usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
			},
		},
	];
	const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export const gatewayModel = createOpenAIModel({
	id: "gpt-6.3-astra",
	provider: "cloudflare-ai-gateway",
	baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/gw/openai",
});
export const gatewayHeaders = { "cf-aig-authorization": "Bearer gateway-token", Authorization: null };

export function installResponsesWebSocketHarness(): FakeWebSocketHarness {
	const harness = new FakeWebSocketHarness();
	harness.install();
	vi.stubGlobal("fetch", () => Promise.reject(new Error("Unexpected HTTP request in WebSocket test")));
	vi.stubEnv("OPENAI_CUSTOM_HEADERS", undefined);
	onTestFinished(() => {
		cleanupSessionResources();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});
	return harness;
}
