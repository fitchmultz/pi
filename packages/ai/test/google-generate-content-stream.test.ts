// vitest: isolated (google-auth-library's HTTP client caches its fetch implementation)
import { mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoogleGenAI } from "@google/genai";
import { describe, expect, it, vi } from "vitest";
import { GenerateContentClient } from "../src/api/google-generate-content-stream.ts";
import { stream as vertex } from "../src/api/google-vertex.ts";
import { getModel, normalizeContext } from "../src/compat.ts";

const encoder = new TextEncoder();
const first = {
	responseId: "response-id",
	candidates: [
		{
			content: { parts: [{ text: "résumé", thought: true, thoughtSignature: "YWJj" }] },
			citationMetadata: { citationSources: [{ uri: "https://example.org", startIndex: 0, endIndex: 1 }] },
		},
	],
};
const last = {
	candidates: [
		{
			content: { parts: [{ functionCall: { name: "read", args: { path: "a" } }, thoughtSignature: "ZGVm" }] },
			finishReason: "STOP",
		},
	],
	usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 12 },
};

async function read(Client: typeof GoogleGenAI, chunks: Uint8Array[], vertexai = false) {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
	const client = new Client({
		apiKey: "test",
		vertexai,
		httpOptions: { fetch: async () => new Response(body, { headers: { "x-test": "header" } }) },
	});
	const results = [];
	try {
		const events = await client.models.generateContentStream({
			model: "gemini-2.5-flash",
			contents: "hello",
			config: { automaticContinuation: false },
		});
		for await (const event of events) results.push(event);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		results.push({ name: error.name, message: error.message, status: "status" in error ? error.status : undefined });
	}
	expect(body.locked).toBe(false);
	return results;
}

describe("Google GenerateContent stream", () => {
	it.each([true, false])("keeps SDK conversion and per-frame headers with vertexai=%s", async (vertexai) => {
		const bytes = encoder.encode(
			`: ignored\n\ndata: ${JSON.stringify(first)}\r\n\r\ndata:${JSON.stringify(last)}\r\r`,
		);
		for (const chunks of [[bytes], Array.from(bytes, (byte) => Uint8Array.of(byte))]) {
			const expected = await read(GoogleGenAI, chunks, vertexai);
			expect(expected).toHaveLength(2);
			const events = await read(GenerateContentClient, chunks, vertexai);
			expect(events).toStrictEqual(expected);
			expect(events[0]).toMatchObject({ sdkHttpResponse: { headers: { "x-test": "header" } } });
			expect(events[1]).toMatchObject({ usageMetadata: last.usageMetadata });
		}
	});

	it.each([
		'{"error":{"code":403,"status":"DENIED"}}',
		'{"\\u0065rror":{"code":401}}',
		'data: {"error":{"code":429,"status":"LIMIT"}}\n\n',
		'data: {"error":{"code":200}}\n\n',
		'data: {"broken":\n\n',
		"data: [DONE]\n\n",
		"data: ",
		"event: ignored\ndata: {}\n\n",
		"data: {}\ndata: {}\n\n",
	])("preserves SDK errors and event ordering for %j", async (segment) => {
		const chunks = [encoder.encode(`data:${JSON.stringify(first)}\n\n`), encoder.encode(segment)];
		expect(await read(GenerateContentClient, chunks)).toStrictEqual(await read(GoogleGenAI, chunks));
	});

	it("parses a complete data event once without parsing each network fragment", async () => {
		const json = JSON.stringify(first);
		const parse = vi.spyOn(JSON, "parse");
		try {
			const events = await read(GenerateContentClient, [
				encoder.encode(`data: ${json.slice(0, -1)}`),
				encoder.encode("}\n\n"),
			]);
			expect(events[0]).toMatchObject({ responseId: first.responseId });
			expect(parse.mock.calls.filter(([value]) => value.includes(first.responseId))).toEqual([[json]]);
		} finally {
			parse.mockRestore();
		}
	});

	it("reuses file ADC, refreshes expired tokens and observes a replacement at the same path", async () => {
		const directory = mkdtempSync(join(tmpdir(), "vertex-cache-"));
		let filename = join(directory, "adc.json");
		const rotate = (name: string) => {
			writeFileSync(
				`${filename}.new`,
				JSON.stringify({
					type: "authorized_user",
					client_id: "test",
					client_secret: "fixture",
					refresh_token: name,
				}),
			);
			renameSync(`${filename}.new`, filename);
		};
		let onExchange: (() => void) | undefined;
		const tokens = vi.fn(async (url: URL, init: RequestInit): Promise<Response> => {
			expect(url.hostname).toBe("oauth2.googleapis.com");
			onExchange?.();
			const id = new URLSearchParams(String(init.body)).get("refresh_token");
			return Response.json({
				access_token: `${id}-${tokens.mock.calls.length}`,
				expires_in: 3600,
				token_type: "Bearer",
			});
		});
		vi.stubGlobal("window", { fetch: tokens });
		const model = getModel("google-vertex", "gemini-3-flash-preview");
		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
		const turn = async (expected: string) => {
			const headers: Headers[] = [];
			const result = await vertex(model, context, {
				project: "test-project",
				location: "global",
				env: { GOOGLE_APPLICATION_CREDENTIALS: filename },
				headers: { "x-turn": expected },
				fetch: async (_url, init) => {
					headers.push(new Headers(init?.headers));
					return new Response(`data:${JSON.stringify(last)}\n\n`);
				},
			}).result();
			expect(result.errorMessage).toBeUndefined();
			expect(headers).toHaveLength(1);
			expect(headers[0].get("authorization")).toBe(`Bearer ${expected}`);
			expect(headers[0].get("x-turn")).toBe(expected);
		};
		try {
			rotate("first");
			await turn("first-1");
			await turn("first-1");
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 3600_000);
			await turn("first-2");
			rotate("other");
			await turn("other-3");
			expect(tokens).toHaveBeenCalledTimes(3);

			// Redirect the symlink after Pi reads the credential but before GoogleAuth can
			// reopen it, then restore it during token exchange. Both stats would see A.
			const other = filename;
			filename = join(directory, "next.json");
			rotate("next");
			const next = filename;
			filename = join(directory, "current.json");
			const pointTo = (path: string) => {
				unlinkSync(filename);
				symlinkSync(path, filename);
			};
			symlinkSync(next, filename);
			const read = fs.readFile;
			const files = vi.spyOn(fs, "readFile").mockImplementationOnce(async (file, options) => {
				const bytes = await read(file, options);
				pointTo(other);
				return bytes;
			});
			onExchange = () => pointTo(next);
			try {
				await turn("next-4");
				expect(files).toHaveBeenCalledOnce();
			} finally {
				files.mockRestore();
			}
			onExchange = undefined;
			await turn("next-4");
			pointTo(other);
			await turn("other-5");
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
