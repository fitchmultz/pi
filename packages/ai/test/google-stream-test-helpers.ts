import { type Mock, vi } from "vitest";
import { stream as streamGoogle } from "../src/api/google-generative-ai.ts";
import type { FetchFunction, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { asRecord, getOptionalRecord } from "./json-body-helpers.ts";

export interface GoogleTestModelOverrides {
	id?: string;
	provider?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
}

export function createGoogleTestModel<T extends "google-generative-ai" | "google-vertex">(
	api: T,
	overrides?: GoogleTestModelOverrides,
): Model<T> {
	return {
		id: overrides?.id ?? "gemini-3-flash-preview",
		name: "Synthetic Gemini",
		api,
		provider: overrides?.provider ?? "test-provider",
		baseUrl: overrides?.baseUrl ?? "https://google.invalid/v1",
		reasoning: true,
		input: ["text"],
		// Whole-dollar token rates make the accounting expectations exact.
		cost: { input: 1_000_000, output: 2_000_000, cacheRead: 3_000_000, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
		...(overrides?.headers !== undefined && { headers: overrides.headers }),
	};
}

export const GOOGLE_TEST_CONTEXT: ReturnType<typeof normalizeContext> = normalizeContext({
	messages: [{ role: "user", content: "hello", timestamp: 0 }],
});

export function sseResponse(chunks: readonly unknown[], init?: ResponseInit): Response {
	const headers = new Headers(init?.headers);
	if (!headers.has("content-type")) {
		headers.set("content-type", "text/event-stream");
	}
	return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
		...init,
		headers,
	});
}

export function mockSseFetch(chunks: readonly unknown[]): Mock<FetchFunction> {
	return vi.fn<FetchFunction>(async () => sseResponse(chunks));
}

export async function captureGooglePayload(
	targetModel: Model<"google-generative-ai">,
	transcript: ReturnType<typeof normalizeContext>,
): Promise<{ contents: unknown[] | undefined; config: Record<string, unknown> | undefined }> {
	let captured: { contents: unknown[] | undefined; config: Record<string, unknown> | undefined } | undefined;
	await streamGoogle(targetModel, transcript, {
		apiKey: "test-key",
		onPayload: (payload) => {
			const params = asRecord(payload, "payload");
			captured = {
				contents: Array.isArray(params.contents) ? params.contents : undefined,
				config: getOptionalRecord(params, "config"),
			};
			throw new Error("captured");
		},
	}).result();
	if (!captured) {
		throw new Error("Expected captured payload");
	}
	return captured;
}
