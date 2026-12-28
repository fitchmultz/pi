// Google Files transport. Only the validated resource name and URI may cross the request boundary.
import type { Api, Model, ModelAuth, StreamOptions } from "@earendil-works/pi-ai";
import { isRecord } from "@earendil-works/pi-ai/api/json-request";
import { googleFilesBaseUrl } from "@earendil-works/pi-ai/utils/google-video";
import { providerHeadersToRecord, removedProviderHeaderNames } from "@earendil-works/pi-ai/utils/headers";
import { sha256Hex } from "./sha256.ts";

const GOOGLE = "https://generativelanguage.googleapis.com";
// Same bounded chunks as https://github.com/googleapis/js-genai/blob/main/src/cross/_cross_uploader.ts.
// Each body has a known length even on Workers, where fetch ignores an explicit Content-Length.
const CHUNK = 8 * 1024 * 1024;
export const FILE_LIFETIME_MS = 48 * 60 * 60 * 1000; // https://ai.google.dev/api/files

export type GoogleFilesRoute = {
	readonly base: string;
	readonly headers: Headers;
	readonly routeHash: string;
	readonly authScopeHash: string;
	readonly fetch: typeof globalThis.fetch;
};

export type UploadSource = {
	readonly size: number;
	readonly mimeType: string;
	readonly contentSha256: string;
	readonly read: () => AsyncIterable<Uint8Array>;
};

export function digest(value: unknown): string {
	return sha256Hex(new TextEncoder().encode(JSON.stringify(value)));
}

export function googleFilesRoute(
	model: Model<Api>,
	options: StreamOptions,
	auth?: ModelAuth,
): GoogleFilesRoute | undefined {
	const base = googleFilesBaseUrl({ ...model, baseUrl: auth?.baseUrl ?? model.baseUrl });
	if (base === undefined) {
		return undefined;
	}
	const sources = [model.headers, auth?.headers, options.headers];
	const headers = new Headers(providerHeadersToRecord(...sources));
	const key = options.apiKey ?? auth?.apiKey;
	if (
		key !== undefined &&
		key !== "" &&
		!headers.has("x-goog-api-key") &&
		!headers.has("authorization") &&
		!removedProviderHeaderNames(...sources).has("x-goog-api-key")
	) {
		headers.set("x-goog-api-key", key);
	}
	const credentials =
		base === GOOGLE
			? ["x-goog-api-key", "authorization"]
			: ["x-goog-api-key", "authorization", "cf-aig-authorization"];
	if (!credentials.some((name) => (headers.get(name) ?? "") !== "")) {
		return undefined;
	}
	return {
		base,
		headers,
		routeHash: digest(base),
		authScopeHash: digest([...headers]),
		fetch: options.fetch ?? globalThis.fetch,
	};
}

export function fileUri(name: string): string {
	return `${GOOGLE}/v1beta/${name}`;
}

/** Never expose a response body, signed URL, or fetch exception to the transcript. */
export async function uploadGoogleFile(
	route: GoogleFilesRoute,
	source: UploadSource,
	signal: AbortSignal,
	now: () => number,
): Promise<{ name: string; uri: string; expiresAt: number }> {
	const createdAt = now();
	const url = await startUpload(route, source, signal);
	const initial = await sendBytes(route, url, source, signal);
	const name = initial.name;
	if (typeof name !== "string" || !/^files\/[a-z0-9-]+$/.test(name)) {
		throw new Error("Invalid Google file name");
	}
	let metadata = initial;
	try {
		let delay = 250;
		while (metadata.state === "PROCESSING") {
			await pause(delay, signal);
			delay = Math.min(delay * 2, 5000);
			metadata = await fileMetadata(
				await route.fetch(`${route.base}/v1beta/${name}`, { headers: route.headers, redirect: "error", signal }),
			);
		}
		signal.throwIfAborted();
		if (metadata.state !== "ACTIVE" || metadata.uri !== fileUri(name)) {
			throw new Error("Inactive Google file");
		}
		const expiration = metadata.expirationTime ?? initial.expirationTime;
		const expiresAt = Math.min(
			createdAt + FILE_LIFETIME_MS,
			typeof expiration === "string" ? Date.parse(expiration) : Infinity,
		);
		if (!(expiresAt > now())) {
			throw new Error("Expired Google file");
		}
		return { name, uri: metadata.uri, expiresAt };
	} catch (error) {
		// Only an unpublished upload is provably unused by every worker. Never delete a shared active file.
		try {
			const response = await route.fetch(`${route.base}/v1beta/${name}`, {
				method: "DELETE",
				headers: route.headers,
				redirect: "error",
				signal: AbortSignal.timeout(5000),
			});
			await response.body?.cancel();
		} catch {
			/* Google expires abandoned files. */
		}
		throw error;
	}
}

// The browser SDK takes a Blob, not a replayable chunk source. Authenticate only the start request
// (possibly via AI Gateway); stream the chunks to Google's signed URL without forwarding gateway headers.
async function startUpload(route: GoogleFilesRoute, source: UploadSource, signal: AbortSignal): Promise<URL> {
	const headers = new Headers(route.headers);
	headers.set("x-goog-upload-protocol", "resumable");
	headers.set("x-goog-upload-command", "start");
	headers.set("x-goog-upload-header-content-length", String(source.size));
	headers.set("x-goog-upload-header-content-type", source.mimeType);
	headers.set("content-type", "application/json");
	const response = await route.fetch(`${route.base}/upload/v1beta/files`, {
		method: "POST",
		headers,
		body: '{"file":{}}',
		redirect: "error",
		signal,
	});
	await response.body?.cancel();
	const url = URL.parse(response.headers.get("x-goog-upload-url") ?? "");
	if (!response.ok || url?.origin !== GOOGLE || url.username !== "" || url.password !== "") {
		throw new Error("Invalid Google upload session");
	}
	return url;
}

async function sendBytes(
	route: GoogleFilesRoute,
	url: URL,
	source: UploadSource,
	signal: AbortSignal,
): Promise<Record<string, unknown>> {
	let offset = 0;
	let filled = 0;
	let buffer = new Uint8Array(Math.min(CHUNK, source.size));
	const send = async (final: boolean) => {
		signal.throwIfAborted();
		const response = await route.fetch(url, {
			method: "POST",
			redirect: "error",
			signal,
			body: buffer,
			headers: {
				"x-goog-upload-offset": String(offset),
				"x-goog-upload-command": final ? "upload, finalize" : "upload",
			},
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error("Google upload failed");
		}
		return response;
	};
	for await (const bytes of source.read()) {
		signal.throwIfAborted();
		if (offset + filled + bytes.length > source.size) {
			throw new Error("Oversized Google upload");
		}
		let index = 0;
		while (index < bytes.length) {
			const count = Math.min(buffer.length - filled, bytes.length - index);
			buffer.set(bytes.subarray(index, index + count), filled);
			index += count;
			filled += count;
			// Do not finalize until readStream has verified the digest and ended normally.
			if (filled === buffer.length && offset + filled < source.size) {
				await (await send(false)).body?.cancel();
				offset += filled;
				filled = 0;
				buffer = new Uint8Array(Math.min(CHUNK, source.size - offset));
			}
		}
	}
	if (offset + filled !== source.size) {
		throw new Error("Truncated Google upload");
	}
	return fileMetadata(await send(true));
}

async function fileMetadata(response: Response): Promise<Record<string, unknown>> {
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error("Google file metadata unavailable");
	}
	const body: unknown = await response.json();
	if (!isRecord(body)) {
		throw new Error("Invalid Google file metadata");
	}
	return isRecord(body.file) ? body.file : body;
}

export async function pause(ms: number, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	await new Promise<void>((resolve, reject) => {
		const stop = () => {
			clearTimeout(timer);
			reject(new DOMException("Upload interrupted", "AbortError"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", stop);
			resolve();
		}, ms);
		signal.addEventListener("abort", stop, { once: true });
	});
}
