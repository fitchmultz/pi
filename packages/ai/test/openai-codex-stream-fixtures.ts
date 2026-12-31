import { zstdDecompressSync } from "node:zlib";
import { isRecord } from "../src/api/json-request.ts";
import type { Model } from "../src/types.ts";

export function mockToken(accountId = "acc_test", memberId: string | null = "member_test", signature = "bbb"): string {
	const payload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": {
				chatgpt_account_id: accountId,
				chatgpt_account_user_id: memberId ?? undefined,
			},
		}),
		"utf8",
	).toString("base64url");
	return `aaa.${payload}.${signature}`;
}

export function parseRequest(text: string): Record<string, unknown> {
	const value: unknown = JSON.parse(text);
	if (!isRecord(value)) {
		throw new Error("Expected a Codex request object");
	}
	return value;
}

export function decodeCodexRequestBody(body: RequestInit["body"]): Record<string, unknown> {
	if (typeof body === "string") {
		return parseRequest(body);
	}
	if (body instanceof Uint8Array) {
		return parseRequest(zstdDecompressSync(body).toString("utf8"));
	}
	throw new Error("Expected a JSON or zstd Codex request body");
}

export function buildCodexModel(
	id = "gpt-5.1-codex",
	overrides: Partial<Model<"openai-codex-responses">> = {},
): Model<"openai-codex-responses"> {
	return {
		id,
		name: id,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...overrides,
	};
}

export function summarizeInput(body: Record<string, unknown>): string[] {
	const input: unknown = body.input;
	if (!Array.isArray(input)) {
		throw new Error("Expected Codex request input");
	}
	return input.map((item: unknown) => {
		if (!isRecord(item)) {
			throw new Error("Expected a Codex input item");
		}
		if (item.type === "configuration_update" && isRecord(item.reasoning)) {
			return `configuration_update:${String(item.reasoning.effort)}`;
		}
		return String(item.role ?? item.type);
	});
}

export function textEvents(text = "Hello", id = "msg_1"): object[] {
	const item = { type: "message", id, role: "assistant" };
	return [
		{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
		},
	];
}

export function completedTurn(id: string): object {
	return {
		type: "response.completed",
		response: { id, status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } },
	};
}

export function sseFrames(...events: object[]): string {
	return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

export function buildSSEPayload({
	status = "completed",
	includeDone = false,
	endTurn,
}: {
	status?: "completed" | "incomplete";
	includeDone?: boolean;
	endTurn?: boolean;
} = {}): string {
	const payload = sseFrames(...textEvents(), {
		type: status === "incomplete" ? "response.incomplete" : "response.completed",
		response: {
			status,
			end_turn: endTurn,
			incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
			usage: {
				input_tokens: 5,
				output_tokens: 3,
				total_tokens: 8,
				input_tokens_details: { cached_tokens: 0 },
			},
		},
	});
	return includeDone ? `${payload}data: [DONE]\n\n` : payload;
}

export function completedSSE(): Response {
	return new Response(buildSSEPayload(), { headers: { "content-type": "text/event-stream" } });
}

export class CodexTestWebSocket extends EventTarget {
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	readyState: number = CodexTestWebSocket.OPEN;

	constructor() {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}

	emitMessages(events: readonly object[]): void {
		queueMicrotask(() => {
			for (const event of events) {
				this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
			}
		});
	}

	close(_code?: number, _reason?: string): void {
		this.readyState = CodexTestWebSocket.CLOSED;
	}
}
