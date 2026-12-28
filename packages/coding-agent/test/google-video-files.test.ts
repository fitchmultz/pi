import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type Model, ModelsError, type VideoContent } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleFiles } from "../src/core/video/google-files.ts";

const google = "https://generativelanguage.googleapis.com";
const gateway = "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio";
const model: Model<Api> = getBuiltinModel("google", "gemini-4-neon");
const toUrlString = (input: string | URL | Request): string => (input instanceof Request ? input.url : String(input));
const inline: VideoContent = { type: "video", mimeType: "video/mp4", data: "AQID" };
const tokenUrl = `${google}/upload/v1beta/files?upload_id=secret-token`;
const start = () => new Response(null, { headers: { "x-goog-upload-url": tokenUrl } });
const file = (id: string, state = "ACTIVE") => ({
	name: `files/${id}`,
	uri: `${google}/v1beta/files/${id}`,
	state,
	expirationTime: new Date(Date.now() + 60_000).toISOString(),
});

describe("Google Files", () => {
	let files = new GoogleFiles();

	afterEach(async () => {
		await files.dispose();
		files = new GoogleFiles();
		vi.useRealTimers();
	});

	it("streams a local file to the signed URL without gateway credentials, polling and cleaning up via the gateway", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-gemini-"));
		try {
			const path = join(dir, "clip.mp4");
			writeFileSync(path, Buffer.from([1, 2, 3]));
			const { size, mtimeMs } = statSync(path);
			const video: VideoContent = {
				type: "video",
				mimeType: inline.mimeType,
				source: { kind: "file", path, size, mtimeMs },
			};
			const observed: Request[] = [];
			let uploadBody: BodyInit | null | undefined;
			let uploadBytes: Uint8Array | undefined;
			const fetch: typeof globalThis.fetch = async (url, init) => {
				const request = new Request(url, init);
				observed.push(request);
				if (request.url === tokenUrl) {
					uploadBody = init?.body;
					uploadBytes = new Uint8Array(await request.arrayBuffer());
					return Response.json({ file: file("one", "PROCESSING") });
				}
				return request.method === "POST" ? start() : Response.json(file("one"));
			};
			const routed = { ...model, baseUrl: `${gateway}/v1beta`, headers: { "X-Goog-Api-Key": "stale" } };
			const options = { fetch, headers: { "cf-aig-authorization": "Bearer gateway-key", "x-goog-api-key": null } };
			const result = await files.prepare(video, routed, options);
			expect(uploadBody).toBeInstanceOf(ReadableStream);
			expect(uploadBytes).toEqual(new Uint8Array([1, 2, 3]));
			expect(result).toEqual({
				type: "video",
				mimeType: inline.mimeType,
				source: { kind: "uri", uri: file("one").uri },
			});
			expect(video.source.kind).toBe("file");
			expect(await files.prepare(video, routed, options)).toEqual(result);
			await files.dispose();
			expect(observed.map((r) => [r.method, r.url, r.headers.get("cf-aig-authorization")])).toEqual([
				["POST", `${gateway}/upload/v1beta/files`, "Bearer gateway-key"],
				["POST", tokenUrl, null],
				["GET", `${gateway}/v1beta/files/one`, "Bearer gateway-key"],
				["DELETE", `${gateway}/v1beta/files/one`, "Bearer gateway-key"],
			]);
			expect(observed.every((r) => !r.headers.has("x-goog-api-key"))).toBe(true);
			expect(observed[0].headers.get("x-goog-upload-header-content-length")).toBe("3");
			expect(observed[0].headers.get("x-goog-upload-header-content-type")).toBe("video/mp4");
			expect(await observed[0].text()).not.toContain(path);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("only uploads static input when it exceeds the inline budget, and never starts Files on unrelated routes", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(start())
			.mockResolvedValueOnce(Response.json({ file: file("big") }));
		const video: VideoContent = { ...inline, options: { processing: "static" } };
		const options = { fetch, apiKey: "key" };
		for (const route of [
			{ ...model, api: "google-vertex" },
			{ ...model, provider: "google-ai-ultra" },
			{ ...model, baseUrl: "https://example.org/v1beta" },
		]) {
			expect(await files.prepare(inline, route, options)).toBeUndefined();
		}
		expect(await files.prepare(video, model, options)).toBeUndefined();
		expect(await files.prepare({ ...inline, options: { fps: 2 } }, model, options)).toBeUndefined();
		expect(fetch).not.toHaveBeenCalled();
		expect(await files.prepare(video, model, options, 110 * 1024 * 1024)).toEqual({
			type: "video",
			mimeType: inline.mimeType,
			options: video.options,
			source: { kind: "uri", uri: file("big").uri },
		});
		expect(new Headers(fetch.mock.calls[0][1]?.headers).get("x-goog-api-key")).toBe("key");
		expect(new Headers(fetch.mock.calls[1][1]?.headers).get("x-goog-api-key")).toBeNull();
		expect(new Uint8Array(await new Response(fetch.mock.calls[1][1]?.body).arrayBuffer())).toEqual(
			new Uint8Array([1, 2, 3]),
		);
	});

	it("checks the open file identity again if the file changes during the upload handshake", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-gemini-"));
		try {
			const path = join(dir, "clip.mp4");
			writeFileSync(path, "original");
			const { size, mtimeMs } = statSync(path);
			const fetch = vi.fn<typeof globalThis.fetch>(async () => {
				writeFileSync(path, "replacement");
				return start();
			});
			const result = await files.prepare(
				{ type: "video", mimeType: inline.mimeType, source: { kind: "file", path, size, mtimeMs } },
				model,
				{ fetch, apiKey: "key" },
			);
			expect(result).toMatch(/changed/);
			expect(fetch).toHaveBeenCalledTimes(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("shares work across turns and callers, but never across credentials, source bytes or provider expiry", async () => {
		vi.useFakeTimers();
		let uploads = 0;
		const fetch: typeof globalThis.fetch = async (url, init) => {
			if (init?.method === "DELETE") {
				return new Response(null);
			}
			return toUrlString(url) === tokenUrl ? Response.json({ file: file(String(++uploads)) }) : start();
		};
		const options = { fetch, apiKey: "first" };
		const controller = new AbortController();
		const canceled = files.prepare(inline, model, { ...options, signal: controller.signal });
		const other = files.prepare(inline, model, options);
		controller.abort();
		await expect(canceled).rejects.toMatchObject({ name: "AbortError" });
		expect(await other).toMatchObject({ source: { uri: file("1").uri } });
		expect(await files.prepare(inline, model, options)).toEqual(await other);
		expect(uploads).toBe(1);
		await files.prepare(inline, model, { ...options, apiKey: "second" });
		await files.prepare({ ...inline, data: "AwIB" }, model, options);
		expect(uploads).toBe(3);
		vi.advanceTimersByTime(60_001);
		expect(await files.prepare(inline, model, options)).toMatchObject({ source: { uri: file("4").uri } });
	});

	it("removes failed and aborted uploads without exposing provider bodies or signed URLs", async () => {
		const controller = new AbortController();
		const deleted: string[] = [];
		const processing = Promise.withResolvers<undefined>();
		let uploads = 0;
		const fetch: typeof globalThis.fetch = async (url, init) => {
			if (init?.method === "DELETE") {
				deleted.push(toUrlString(url));
				return new Response(null);
			}
			if (toUrlString(url) !== tokenUrl) {
				return start();
			}
			if (++uploads === 1) {
				return Response.json({ file: { ...file("failed", "FAILED"), error: { message: tokenUrl } } });
			}
			processing.resolve(undefined);
			return Response.json({ file: file("aborted", "PROCESSING") });
		};
		const options = { fetch, apiKey: "secret" };
		expect(await files.prepare(inline, model, options)).toBe("Gemini Files API failed to process the video");
		const pending = files.prepare(inline, model, { ...options, signal: controller.signal });
		await processing.promise;
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		await files.dispose();
		expect(deleted).toEqual([file("failed").uri, file("aborted").uri]);
	});

	it("reports auth status for credential refresh, and never forwards a clip to an unexpected destination", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(new Response("secret-key", { status: 403 }))
			.mockResolvedValueOnce(new Response(null, { headers: { "x-goog-upload-url": "https://example.org/secret" } }))
			.mockRejectedValueOnce(new ModelsError("stream", tokenUrl));
		const options = { fetch, apiKey: "secret-key" };
		await expect(files.prepare(inline, model, options)).rejects.toMatchObject({
			code: "auth",
			message: "Gemini Files API upload start failed (HTTP 403)",
		});
		expect(await files.prepare(inline, model, options)).toMatch(/upload URL/);
		expect(await files.prepare(inline, model, options)).toBe("Gemini Files API upload failed");
		expect(fetch.mock.calls.map(([url]) => toUrlString(url))).toEqual(Array(3).fill(`${google}/upload/v1beta/files`));
	});

	it("preserves the failed poll status after successful cleanup for command credential refresh", async () => {
		const observed: number[] = [];
		const fetch: typeof globalThis.fetch = async (url, init) => {
			if (toUrlString(url) === tokenUrl) {
				return Response.json({ file: file("expired", "PROCESSING") });
			}
			if (init?.method === "POST") {
				return start();
			}
			const status = init?.method === "DELETE" ? 200 : 403;
			observed.push(status);
			return new Response(null, { status });
		};
		await expect(files.prepare(inline, model, { fetch, apiKey: "key" })).rejects.toMatchObject({
			code: "auth",
			message: "Gemini Files API status poll failed (HTTP 403)",
		});
		expect(observed).toEqual([403, 200]);
	});
});
