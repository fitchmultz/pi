import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { type Api, type Model, ModelsError, type StreamOptions, type VideoContent } from "@earendil-works/pi-ai";
import { isRecord } from "@earendil-works/pi-ai/api/json-request";
import {
	googleFilesBaseUrl,
	googleVideoOptions,
	googleVideoRequestLimit,
} from "@earendil-works/pi-ai/utils/google-video";
import { providerHeadersToRecord, removedProviderHeaderNames } from "@earendil-works/pi-ai/utils/headers";
import { videoWireMimeType } from "@earendil-works/pi-ai/utils/video";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { matchesVideoFile, type VideoFile } from "../../utils/video-file.ts";
import { base64EncodedByteLength } from "../session-archive.ts";

type UploadSource = VideoFile | string;

interface Route {
	base: string;
	headers: Headers;
	fetch: typeof globalThis.fetch;
}

interface Resource {
	route: Route;
	name: string;
	expires: number;
}

interface Upload {
	controller: AbortController;
	promise: Promise<string>;
	waiters: number;
}

const GOOGLE = "https://generativelanguage.googleapis.com";

/** Only messages created here may reach the model. Fetch errors and response bodies can contain credentials. */
class FilesError extends ModelsError {
	constructor(message: string, status?: number) {
		super(status === 401 || status === 403 ? "auth" : "stream", message);
	}
}

/** Runtime-owned Google Files references. Neither signed upload URLs nor credentials enter the transcript. */
export class GoogleVideoFiles {
	private readonly cache = new Map<string, Resource>();
	private readonly pending = new Map<string, Upload>();
	private readonly cleanup = new Set<Resource>();
	private readonly lifetime = new AbortController();

	/** Return a request-only URI, an omission reason, or undefined to leave inline handling to the caller. */
	async prepare(
		video: VideoContent,
		model: Model<Api>,
		options?: StreamOptions,
		inlineBytes?: number,
	): Promise<VideoContent | string | undefined> {
		const base = googleFilesBaseUrl(model);
		if (!base || (video.source && video.source.kind !== "file")) return undefined;
		const source = video.data ?? video.source;
		const bytes = inlineBytes ?? (typeof source === "string" ? source.length : base64EncodedByteLength(source.size));
		const { processing } = googleVideoOptions(model, video.options);
		if (processing !== "auto" && processing !== "agentic" && bytes <= googleVideoRequestLimit(model))
			return undefined;

		const signal = options?.signal;
		signal?.throwIfAborted();
		this.lifetime.signal.throwIfAborted();
		try {
			const headers = new Headers(providerHeadersToRecord(model.headers, options?.headers));
			if (
				options?.apiKey &&
				!headers.has("x-goog-api-key") &&
				!headers.has("authorization") &&
				!removedProviderHeaderNames(model.headers, options.headers).has("x-goog-api-key")
			) {
				headers.set("x-goog-api-key", options.apiKey);
			}
			if (
				!headers.get("x-goog-api-key") &&
				!headers.get("authorization") &&
				!(base !== GOOGLE && headers.get("cf-aig-authorization"))
			) {
				return "Gemini Files API requires authentication";
			}
			const route = { base, headers, fetch: options?.fetch ?? globalThis.fetch };
			const mime = videoWireMimeType(video.mimeType, model.api);
			const key = createHash("sha256")
				.update(JSON.stringify([base, [...headers], mime, video.source]))
				.update(video.data ?? "")
				.digest("hex");
			const uri = await this.getUri(key, source, mime, route, signal);
			return {
				type: "video",
				mimeType: video.mimeType,
				source: { kind: "uri", uri },
				...(video.options && { options: video.options }),
			};
		} catch (error) {
			signal?.throwIfAborted();
			this.lifetime.signal.throwIfAborted();
			if (!(error instanceof FilesError)) return "Gemini Files API upload failed";
			if (error.code === "auth") throw error;
			return error.message;
		}
	}

	private async getUri(
		key: string,
		source: UploadSource,
		mime: string,
		route: Route,
		signal?: AbortSignal,
	): Promise<string> {
		const cached = this.cache.get(key);
		if (cached) {
			if (cached.expires > Date.now()) return `${GOOGLE}/v1beta/${cached.name}`;
			this.cache.delete(key);
			this.cleanup.delete(cached);
		}
		let upload = this.pending.get(key);
		if (!upload) {
			const controller = new AbortController();
			const promise = this.upload(key, source, mime, route, controller.signal).finally(() =>
				this.pending.delete(key),
			);
			upload = { controller, promise, waiters: 0 };
			this.pending.set(key, upload);
		}
		upload.waiters++;
		try {
			return await raceWithAbortSignal(upload.promise, signal);
		} finally {
			if (--upload.waiters === 0 && signal?.aborted) {
				upload.controller.abort();
				await upload.promise.catch(() => {});
			}
		}
	}

	private async upload(
		key: string,
		source: UploadSource,
		mime: string,
		route: Route,
		signal: AbortSignal,
	): Promise<string> {
		const size = typeof source === "string" ? Buffer.byteLength(source, "base64") : source.size;
		const url = await startUpload(route, size, mime, signal);
		const initial = await sendVideo(route.fetch, url, source, size, signal);
		const name = initial.name;
		if (typeof name !== "string" || !/^files\/[a-z0-9-]+$/.test(name))
			throw new FilesError("Gemini Files API returned an invalid file name");
		// https://ai.google.dev/gemini-api/docs/file-input-methods: Files expire after 48 hours.
		const resource = { route, name, expires: Date.now() + 48 * 60 * 60 * 1000 };
		this.cleanup.add(resource);
		try {
			let metadata = initial;
			let wait = 250;
			while (metadata.state === "PROCESSING") {
				await delay(wait, undefined, { signal });
				wait = Math.min(wait * 2, 5000);
				const response = await route.fetch(`${route.base}/v1beta/${name}`, {
					headers: route.headers,
					redirect: "error",
					signal,
				});
				metadata = await fileMetadata(response, "status poll");
			}
			signal.throwIfAborted();
			if (metadata.state === "FAILED") throw new FilesError("Gemini Files API failed to process the video");
			if (metadata.state !== "ACTIVE" || metadata.uri !== `${GOOGLE}/v1beta/${name}`) {
				throw new FilesError("Gemini Files API did not return an active video");
			}
			const expiration = metadata.expirationTime ?? initial.expirationTime;
			if (typeof expiration === "string") resource.expires = Date.parse(expiration);
			this.cache.set(key, resource);
			return metadata.uri;
		} catch (error) {
			await this.remove(resource);
			throw error;
		}
	}

	private async remove(resource: Resource): Promise<void> {
		const { route, name } = resource;
		try {
			const response = await route.fetch(`${route.base}/v1beta/${name}`, {
				method: "DELETE",
				headers: route.headers,
				redirect: "error",
				signal: AbortSignal.timeout(5000),
			});
			await response.body?.cancel();
			if (response.ok || response.status === 404) this.cleanup.delete(resource);
		} catch {
			// Retry failed cleanup on dispose. Google expires any remaining files automatically.
		}
	}

	async dispose(): Promise<void> {
		this.lifetime.abort();
		const uploads = [...this.pending.values()];
		for (const upload of uploads) upload.controller.abort();
		await Promise.allSettled(uploads.map((upload) => upload.promise));
		this.cache.clear();
		await Promise.allSettled([...this.cleanup].map((resource) => this.remove(resource)));
		this.cleanup.clear();
	}
}

async function checkResponse(response: Response, operation: string): Promise<void> {
	if (response.ok) return;
	await response.body?.cancel();
	throw new FilesError(`Gemini Files API ${operation} failed (HTTP ${response.status})`, response.status);
}

async function fileMetadata(response: Response, operation: string): Promise<Record<string, unknown>> {
	await checkResponse(response, operation);
	const body: unknown = await response.json();
	if (!isRecord(body)) throw new FilesError("Gemini Files API returned invalid metadata");
	return isRecord(body.file) ? body.file : body;
}

// The SDK rewrites the upload host to the gateway but drops its path. Start and poll via
// the selected route; send only bytes to the signed Google URL. https://ai.google.dev/api/files
async function startUpload(route: Route, size: number, mime: string, signal: AbortSignal): Promise<URL> {
	const headers = new Headers(route.headers);
	headers.set("x-goog-upload-protocol", "resumable");
	headers.set("x-goog-upload-command", "start");
	headers.set("x-goog-upload-header-content-length", String(size));
	headers.set("x-goog-upload-header-content-type", mime);
	headers.set("content-type", "application/json");
	const response = await route.fetch(`${route.base}/upload/v1beta/files`, {
		method: "POST",
		headers,
		body: '{"file":{}}',
		redirect: "error",
		signal,
	});
	await checkResponse(response, "upload start");
	await response.body?.cancel();
	const url = URL.parse(response.headers.get("x-goog-upload-url") ?? "");
	if (url?.origin !== GOOGLE || url.username || url.password)
		throw new FilesError("Gemini Files API returned an invalid upload URL");
	return url;
}

async function sendVideo(
	fetch: typeof globalThis.fetch,
	url: URL,
	source: UploadSource,
	size: number,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const send = async (body: RequestInit["body"]) => {
		const init: RequestInit & { duplex: "half" } = {
			method: "POST",
			headers: {
				"content-length": String(size),
				"x-goog-upload-offset": "0",
				"x-goog-upload-command": "upload, finalize",
			},
			body,
			redirect: "error",
			duplex: "half",
			signal,
		};
		return fileMetadata(await fetch(url, init), "upload");
	};
	if (typeof source === "string") return send(Buffer.from(source, "base64"));
	// The first caller can cancel while another waits, so the shared upload owns its own handle.
	const handle = await open(source.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		if (!matchesVideoFile(source, await handle.stat())) {
			throw new FilesError("Video changed before Gemini Files API upload");
		}
		// Node and DOM declare different pipeThrough signatures for the same Web Streams implementation.
		return await send(handle.readableWebStream() as unknown as ReadableStream<Uint8Array>);
	} finally {
		await handle.close();
	}
}
