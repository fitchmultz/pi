import { ApiError, GoogleGenAI, type GoogleGenAIOptions, HttpResponse } from "@google/genai";

/** Keep the SDK's request and response converters, replacing only this client's GenerateContent SSE reader. */
export class GenerateContentClient extends GoogleGenAI {
	constructor(options: GoogleGenAIOptions) {
		super(options);
		this.apiClient.processStreamResponse = readGenerateContent;
	}
}

// Match @google/genai's processStreamResponse, not generic SSE: only the first data: prefix is stripped,
// and a non-empty final segment without a delimiter is an error. The SDK owns candidate conversion,
// including the different citation shapes on Gemini and Vertex.
async function* readGenerateContent(response: Response): AsyncGenerator<HttpResponse> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Response body is empty");
	const decoder = new TextDecoder();
	const fragments: string[] = [];
	let tail = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				if (tail.trim() || fragments.some((part) => part.trim())) {
					throw new Error("Incomplete JSON segment at the end");
				}
				return;
			}
			const chunk = decoder.decode(value, { stream: true });
			// Google can send an unframed error object instead of SSE. Don't try parsing data: or
			// arbitrary split chunks as JSON. The property name itself may have Unicode escapes.
			if (/^\s*\{/.test(chunk) && chunk.trimEnd().endsWith("}") && /"error"|\\u/.test(chunk)) {
				let raw: unknown;
				try {
					raw = JSON.parse(chunk);
				} catch {
					// A fragment, not a standalone error.
				}
				throwStreamError(raw);
			}

			const input = tail + chunk;
			let start = 0;
			for (const match of input.matchAll(/\n\n|\r\r|\r\n\r\n/g)) {
				const end = input.slice(start, match.index);
				const event = (fragments.length ? fragments.join("") + end : end).trim();
				fragments.length = 0;
				start = match.index + match[0].length;
				if (!event.startsWith("data:")) continue;
				const parsed: unknown = JSON.parse(event.slice(5).trim());
				throwStreamError(parsed);
				// The SDK takes headers and calls json() once. Avoid a new Response and UTF-8 round trip.
				// Creating a Response from a string implicitly adds a content type when absent.
				const frame = new HttpResponse(
					response.headers.has("content-type") ? response : new Response("", response),
				);
				frame.json = async () => parsed;
				yield frame;
			}
			// Only the last three characters can participate in a delimiter split across reads.
			const split = Math.max(start, input.length - 3);
			if (split > start) fragments.push(input.slice(start, split));
			tail = input.slice(split);
		}
	} finally {
		reader.releaseLock();
	}
}

function throwStreamError(value: unknown): void {
	if (!value || typeof value !== "object" || !("error" in value)) return;
	const error = value.error;
	if (!error || typeof error !== "object" || !("code" in error)) return;
	const code = error.code;
	if (typeof code !== "number" || code < 400 || code >= 600) return;
	const status = "status" in error ? error.status : undefined;
	let message: string;
	try {
		message = `got status: ${status}. ${JSON.stringify(value)}`;
	} catch {
		// Like the SDK, ignore malformed error envelopes that cannot be formatted.
		return;
	}
	throw new ApiError({ status: code, message });
}
