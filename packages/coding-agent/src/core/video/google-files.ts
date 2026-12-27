import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { type Api, type Model, ModelsError, type StreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import type { GoogleInteractionsThreadAnchor } from "@earendil-works/pi-ai/api/google-interactions-thread";
import { isRecord } from "@earendil-works/pi-ai/api/json-request";
import {
	googleFilesBaseUrl,
	googleVideoOptions,
	googleVideoRequestLimit,
} from "@earendil-works/pi-ai/utils/google-video";
import { providerHeadersToRecord, removedProviderHeaderNames } from "@earendil-works/pi-ai/utils/headers";
import { videoWireMimeType } from "@earendil-works/pi-ai/utils/video";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { type MediaFile, matchesMediaFile, openMediaFile } from "../../utils/media-file.ts";
import { base64EncodedByteLength } from "../session-archive.ts";
import type { FileMedia } from "./prepare.ts";

type UploadSource = MediaFile | string;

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
export class GoogleFiles {
	private readonly cache = new Map<string, Resource>();
	private readonly pending = new Map<string, Upload>();
	private readonly cleanup = new Set<Resource>();
	private readonly awaitingSave = new WeakMap<GoogleInteractionsThreadAnchor, Resource[]>();
	private readonly lifetime = new AbortController();

	/** A successful POST alone is not a saved conversation. Match only the files on its final payload. */
	onStored(thread: GoogleInteractionsThreadAnchor, uris: ReadonlySet<string>): void {
		const files: Resource[] = [];
		for (const resource of this.cache.values()) {
			if (!uris.has(`${GOOGLE}/v1beta/${resource.name}`)) {
				continue;
			}
			thread.filesExpireAt = Math.min(thread.filesExpireAt ?? Infinity, resource.expires);
			if (this.cleanup.has(resource)) {
				files.push(resource);
			}
		}
		if (files.length > 0) {
			this.awaitingSave.set(thread, files);
		}
	}

	/** Saved branches can outlive this runtime. Google expires their uploads instead. */
	retain(thread: GoogleInteractionsThreadAnchor): void {
		const files = this.awaitingSave.get(thread);
		if (!files) {
			return;
		}
		this.awaitingSave.delete(thread);
		for (const file of files) {
			this.cleanup.delete(file);
		}
	}

	/** Stop reusing the denied File without changing ownership of any outstanding cleanup. */
	invalidate(name: string, chained: boolean, context: TranscriptContext): boolean {
		const { referenced, hasOriginal } = scanContextForGoogleFile(context, name);
		if (referenced) {
			return false;
		}
		for (const [key, resource] of this.cache) {
			if (resource.name === name) {
				return this.cache.delete(key);
			}
		}
		// On resume the previous worker's URI is only on Google's side of the chain.
		return chained && hasOriginal;
	}

	/** Return a request-only URI, an omission reason, or undefined to leave inline handling to the caller. */
	async prepare(
		part: FileMedia,
		model: Model<Api>,
		options?: StreamOptions,
		inlineBytes?: number,
	): Promise<FileMedia | string | undefined> {
		const base = googleFilesBaseUrl(model);
		if (base === undefined || base === "" || (part.source && part.source.kind !== "file")) {
			return undefined;
		}
		const source = part.data ?? part.source;
		if (!shouldUploadToGoogleFiles(part, source, model, inlineBytes)) {
			return undefined;
		}

		const signal = options?.signal;
		signal?.throwIfAborted();
		this.lifetime.signal.throwIfAborted();
		try {
			return await this.uploadPreparedPart(part, source, model, options, base);
		} catch (error) {
			return handleGoogleFilesPrepareError(error, signal, this.lifetime.signal);
		}
	}

	private async uploadPreparedPart(
		part: FileMedia,
		source: UploadSource,
		model: Model<Api>,
		options: StreamOptions | undefined,
		base: string,
	): Promise<FileMedia | string> {
		const headers = buildGoogleFilesHeaders(model, options, base);
		if (!headers) {
			return "Gemini Files API requires authentication";
		}
		const route = { base, headers, fetch: options?.fetch ?? globalThis.fetch };
		const mime = part.type === "video" ? videoWireMimeType(part.mimeType, model.api) : part.mimeType;
		const key = createHash("sha256")
			.update(JSON.stringify([base, [...headers], mime, part.source]))
			.update(part.data ?? "")
			.digest("hex");
		const uri = await this.getUri(key, source, mime, route, options?.signal);
		const { data: _data, source: _source, ...metadata } = part;
		return { ...metadata, source: { kind: "uri", uri } };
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
			if (cached.expires > Date.now()) {
				return `${GOOGLE}/v1beta/${cached.name}`;
			}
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
			if (--upload.waiters === 0 && signal?.aborted === true) {
				upload.controller.abort();
				await upload.promise.catch(() => undefined);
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
		const initial = await sendFile(route.fetch, url, source, size, signal);
		const name = initial.name;
		if (typeof name !== "string" || !/^files\/[a-z0-9-]+$/.test(name)) {
			throw new FilesError("Gemini Files API returned an invalid file name");
		}
		// https://ai.google.dev/gemini-api/docs/file-input-methods: Files expire after 48 hours.
		const resource = { route, name, expires: Date.now() + 48 * 60 * 60 * 1000 };
		this.cleanup.add(resource);
		try {
			const { uri, expiration } = await waitForActiveFile(route, name, initial, mime, signal);
			if (typeof expiration === "string") {
				const expires = Date.parse(expiration);
				if (Number.isFinite(expires)) {
					resource.expires = expires;
				}
			}
			this.cache.set(key, resource);
			return uri;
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
			if (response.ok || response.status === 404) {
				this.cleanup.delete(resource);
			}
		} catch {
			// Retry failed cleanup on dispose. Google expires any remaining files automatically.
		}
	}

	async dispose(): Promise<void> {
		this.lifetime.abort();
		const uploads = [...this.pending.values()];
		for (const upload of uploads) {
			upload.controller.abort();
		}
		await Promise.allSettled(uploads.map((upload) => upload.promise));
		this.cache.clear();
		await Promise.allSettled([...this.cleanup].map((resource) => this.remove(resource)));
		this.cleanup.clear();
	}
}

function classifyGoogleFilePart(
	part: Exclude<TranscriptContext["messages"][number]["content"], string>[number],
	targetUri: string,
): "referenced" | "original" | "none" {
	if (typeof part === "string" || (part.type !== "video" && part.type !== "document")) {
		return "none";
	}
	if (part.source?.kind === "uri" && part.source.uri === targetUri) {
		return "referenced";
	}
	if (part.data !== undefined || part.source.kind === "file") {
		return "original";
	}
	return "none";
}

function scanMessageForGoogleFile(
	message: TranscriptContext["messages"][number],
	targetUri: string,
): { referenced: boolean; hasOriginal: boolean } {
	if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") {
		return { referenced: false, hasOriginal: false };
	}
	let hasOriginal = false;
	for (const part of message.content) {
		const status = classifyGoogleFilePart(part, targetUri);
		if (status === "referenced") {
			return { referenced: true, hasOriginal };
		}
		if (status === "original") {
			hasOriginal = true;
		}
	}
	return { referenced: false, hasOriginal };
}

function scanContextForGoogleFile(
	context: TranscriptContext,
	name: string,
): { referenced: boolean; hasOriginal: boolean } {
	const targetUri = `${GOOGLE}/v1beta/${name}`;
	let hasOriginal = false;
	for (const message of context.messages) {
		const scanned = scanMessageForGoogleFile(message, targetUri);
		if (scanned.referenced) {
			return { referenced: true, hasOriginal };
		}
		if (scanned.hasOriginal) {
			hasOriginal = true;
		}
	}
	return { referenced: false, hasOriginal };
}

function shouldUploadToGoogleFiles(
	part: FileMedia,
	source: UploadSource,
	model: Model<Api>,
	inlineBytes: number | undefined,
): boolean {
	const bytes = inlineBytes ?? (typeof source === "string" ? source.length : base64EncodedByteLength(source.size));
	const processing = part.type === "video" ? googleVideoOptions(model, part.options).processing : undefined;
	return processing === "auto" || processing === "agentic" || bytes > googleVideoRequestLimit(model);
}

function hasHeaderValue(headers: Headers, name: string): boolean {
	const value = headers.get(name);
	return value !== null && value !== "";
}

function shouldSetGoogleApiKey(model: Model<Api>, options: StreamOptions | undefined, headers: Headers): boolean {
	if (options?.apiKey === undefined || options.apiKey === "") {
		return false;
	}
	if (headers.has("x-goog-api-key") || headers.has("authorization")) {
		return false;
	}
	return !removedProviderHeaderNames(model.headers, options.headers).has("x-goog-api-key");
}

function hasGoogleAuthHeader(headers: Headers, base: string): boolean {
	return (
		hasHeaderValue(headers, "x-goog-api-key") ||
		hasHeaderValue(headers, "authorization") ||
		(base !== GOOGLE && hasHeaderValue(headers, "cf-aig-authorization"))
	);
}

function buildGoogleFilesHeaders(
	model: Model<Api>,
	options: StreamOptions | undefined,
	base: string,
): Headers | undefined {
	const headers = new Headers(providerHeadersToRecord(model.headers, options?.headers));
	if (shouldSetGoogleApiKey(model, options, headers) && options?.apiKey !== undefined) {
		headers.set("x-goog-api-key", options.apiKey);
	}
	return hasGoogleAuthHeader(headers, base) ? headers : undefined;
}

function handleGoogleFilesPrepareError(
	error: unknown,
	signal: AbortSignal | undefined,
	lifetimeSignal: AbortSignal,
): string {
	signal?.throwIfAborted();
	lifetimeSignal.throwIfAborted();
	if (!(error instanceof FilesError)) {
		return "Gemini Files API upload failed";
	}
	if (error.code === "auth") {
		throw error;
	}
	return error.message;
}

async function waitForActiveFile(
	route: Route,
	name: string,
	initial: Record<string, unknown>,
	mime: string,
	signal: AbortSignal,
): Promise<{ uri: string; expiration: unknown }> {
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
	const kind = mime.startsWith("video/") ? "video" : "document";
	if (metadata.state === "FAILED") {
		throw new FilesError(`Gemini Files API failed to process the ${kind}`);
	}
	if (metadata.state !== "ACTIVE" || metadata.uri !== `${GOOGLE}/v1beta/${name}`) {
		throw new FilesError(`Gemini Files API did not return an active ${kind}`);
	}
	return { uri: metadata.uri, expiration: metadata.expirationTime ?? initial.expirationTime };
}

async function checkResponse(response: Response, operation: string): Promise<void> {
	if (response.ok) {
		return;
	}
	await response.body?.cancel();
	throw new FilesError(`Gemini Files API ${operation} failed (HTTP ${response.status})`, response.status);
}

async function fileMetadata(response: Response, operation: string): Promise<Record<string, unknown>> {
	await checkResponse(response, operation);
	const body: unknown = await response.json();
	if (!isRecord(body)) {
		throw new FilesError("Gemini Files API returned invalid metadata");
	}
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
	if (url?.origin !== GOOGLE || url.username !== "" || url.password !== "") {
		throw new FilesError("Gemini Files API returned an invalid upload URL");
	}
	return url;
}

async function sendFile(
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
	if (typeof source === "string") {
		return send(Buffer.from(source, "base64"));
	}
	// The first caller can cancel while another waits, so the shared upload owns its own handle.
	const handle = await openMediaFile(source);
	let pendingRead: Promise<{ bytesRead: number }> | undefined;
	try {
		if (!matchesMediaFile(source, await handle.stat())) {
			throw new FilesError("File changed before Gemini Files API upload");
		}
		const chunkSize = 64 * 1024;
		let offset = 0;
		const cancellation = new AbortController();
		const isCancelled = (): boolean => cancellation.signal.aborted;
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (isCancelled()) {
					return;
				}
				const remaining = size - offset;
				if (remaining <= 0) {
					controller.close();
					return;
				}
				const buffer = new Uint8Array(Math.min(chunkSize, remaining));
				const reading = handle.read(buffer, 0, buffer.byteLength, offset);
				pendingRead = reading;
				try {
					const { bytesRead } = await reading;
					if (isCancelled()) {
						return;
					}
					if (bytesRead === 0) {
						controller.close();
						return;
					}
					offset += bytesRead;
					controller.enqueue(bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead));
				} catch (error) {
					if (!isCancelled()) {
						throw error;
					}
				} finally {
					if (pendingRead === reading) {
						pendingRead = undefined;
					}
				}
			},
			cancel() {
				cancellation.abort();
			},
		});
		return await send(body);
	} finally {
		await pendingRead?.catch(() => undefined);
		await handle.close();
	}
}
