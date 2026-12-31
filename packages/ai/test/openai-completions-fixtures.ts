import { isRecord } from "../src/api/json-request.ts";
import { streamSimple } from "../src/compat.ts";
import type { AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "../src/types.ts";

export const localCompletionsModel: Model<"openai-completions"> = {
	id: "local-model",
	name: "Local Model",
	api: "openai-completions",
	provider: "local-vllm",
	baseUrl: "http://localhost:8000/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8192,
};

export const openAICompletionsModel: Model<"openai-completions"> = {
	...localCompletionsModel,
	id: "gpt-4o-mini",
	name: "GPT-4o mini",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
};

export const userContext: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };

export function completionFetch(chunks: readonly (object | null)[]): typeof fetch {
	const frames = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return async () => new Response(`${frames}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

export async function captureRequest(
	run: (fetch: typeof globalThis.fetch) => AssistantMessageEventStream,
): Promise<Record<string, unknown>> {
	const respond = completionFetch([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
	let payload: unknown;
	const response = await run((input, init) => {
		if (typeof init?.body !== "string") {
			throw new Error("Expected a JSON completions request");
		}
		payload = JSON.parse(init.body);
		return respond(input, init);
	}).result();
	if (response.stopReason !== "stop" || !isRecord(payload)) {
		throw new Error(`Expected a completed Chat Completions request: ${response.errorMessage ?? response.stopReason}`);
	}
	return payload;
}

export function captureSimpleRequest(
	model: Model<"openai-completions">,
	options: SimpleStreamOptions = {},
	context: Context = userContext,
): Promise<Record<string, unknown>> {
	return captureRequest((fetch) => streamSimple(model, context, { ...options, apiKey: "test", fetch }));
}
