import { streamSimple as azure } from "../src/api/azure-openai-responses.ts";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import { streamSimple as openai } from "../src/api/openai-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { SimpleStreamOptions, TranscriptContext } from "../src/types.ts";
import type { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { asRecordArray, parseJsonObject } from "./json-body-helpers.ts";

export function parseRequestInput(body: RequestInit["body"]): Record<string, unknown>[] {
	return asRecordArray(parseJsonObject(body).input, "request input");
}

export function streamForRoute(
	route: "openai" | "azure" | "codex",
	transcript: TranscriptContext,
	options: SimpleStreamOptions,
): AssistantMessageEventStream {
	if (route === "codex") {
		return codex(codexModel, transcript, options);
	}
	if (route === "azure") {
		return azure(
			{
				...model,
				api: "azure-openai-responses",
				provider: "azure",
				baseUrl: "https://example.openai.azure.com",
			},
			transcript,
			options,
		);
	}
	return openai(model, transcript, options);
}

export const model = getBuiltinModel("openai", "gpt-6.3-astra");
export const codexModel = { ...getBuiltinModel("openai-codex", "gpt-6.3-astra"), baseUrl: "https://example.test" };
const account = { "https://api.openai.com/auth": { chatgpt_account_id: "test" } };
export const codexApiKey = `test.${Buffer.from(JSON.stringify(account)).toString("base64url")}.test`;
export const user = { role: "user", content: "hello", timestamp: 1 } as const;

export function reply(events: object[] = [], transformations: object[] = []): Response {
	const terminal = {
		type: "response.completed",
		response: { id: "resp_1", status: "completed", input_transformations: transformations },
	};
	return sseResponse([...events, terminal]);
}

export function sseResponse(events: readonly object[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}
