// How a file's bytes reach a machine. Small files go in one PUT; larger ones use retryable chunks on the same route.
// Both use XMLHttpRequest for upload progress. The Files pane owns its name check and Replace prompts.

import { type Context, reportError, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { FilesAccess } from "./machine-files.ts";
import { CHUNK_SIZE, CHUNK_THRESHOLD, COMPLETE_PARAM, MAX_CHUNK_BYTES, OFFSET_PARAM, UPLOAD_PARAM } from "./own.ts";

/** Where a file goes: the machine's files as the person holds them, the folder and the name it lands as. */
export type SendTarget = {
	readonly files: FilesAccess;
	readonly folder: string;
	readonly name: string;
};

/**
 * The route's status for a file that landed; any other is a refusal (403) or a failure (0: no answer came: the network
 * failed, the request was aborted by anything but the caller's signal, or it couldn't be sent).
 */
export const LANDED = 200;

/**
 * Sends `file` to `target`, calling `onProgress` with the bytes sent so far, its call in `ctx`; resolves the route's
 * status once it answered (`LANDED`, or why not). Rejects with the call's own error when its address can't be had, and
 * with the signal's reason once `signal` aborts it (also before anything was sent): an aborted send never lands.
 */
export async function sendFile(
	file: File,
	target: SendTarget,
	onProgress: (sent: number) => void,
	signal: AbortSignal,
	ctx: Context,
): Promise<number> {
	const { url } = await target.files.upload(
		{ folder: target.folder, name: target.name },
		withAbortSignal(signal, ctx),
	);
	return await putFile(url, file, onProgress, signal);
}

/**
 * Sends `file` to upload address `url` (one a `Files` call answered), calling `onProgress` with the bytes sent so
 * far; resolves the route's status once it answered (`LANDED`, 403 refused, 0 no answer: see `LANDED`). Rejects only
 * with the signal's reason, once `signal` aborts it (also before anything was sent): every other end is a status, so a
 * caller waiting on it (a composer's attachment) always settles.
 */
export async function putFile(
	url: string,
	file: File,
	onProgress: (sent: number) => void,
	signal: AbortSignal,
): Promise<number> {
	signal.throwIfAborted();
	if (file.size <= CHUNK_THRESHOLD) return (await xhr("PUT", url, file, signal, onProgress)).status;
	try {
		return await chunked(url, file, onProgress, signal);
	} catch (error) {
		signal.throwIfAborted();
		throw error;
	}
}

type Reply = { readonly status: number; readonly text: string };
const RETRYABLE = new Set([0, 408, 429, 500, 502, 503, 504, 520, 522, 524]);
const RETRIES = 3;
// Retry a stalled chunk while the server still has its upload session.
const CHUNK_IDLE_MS = 60_000;

/** Sends chunks in order, using the server's committed offset when a previous request's answer was lost. */
async function chunked(
	url: string,
	file: File,
	onProgress: (sent: number) => void,
	signal: AbortSignal,
): Promise<number> {
	// Authentication takes the single-use address before the start handler runs.
	const started = await xhr("POST", url, JSON.stringify({ size: file.size }), signal);
	if (started.status !== LANDED) return started.status;
	const start = object(started.text);
	if (start === undefined) return 0;
	const id = start.uploadId;
	if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) return 0;
	const continuation = typeof start.url === "string" ? start.url : url;
	const upload = `${continuation}${continuation.includes("?") ? "&" : "?"}${UPLOAD_PARAM}=${id}`;
	const chunkSize = Math.min(
		positiveInteger(start.chunkSize) ?? CHUNK_SIZE,
		positiveInteger(start.maxChunkBytes) ?? MAX_CHUNK_BYTES,
	);
	let offset = 0;
	let highWater = 0;
	let conflicts = 0;
	let state: "uploading" | "completing" | "landed" = "uploading";
	const progress = (sent: number) => {
		const high = Math.max(highWater, sent);
		if (high === highWater) return;
		highWater = high;
		onProgress(highWater);
	};
	try {
		for (;;) {
			signal.throwIfAborted();
			const completing = offset === file.size;
			const chunk = completing ? undefined : file.slice(offset, offset + chunkSize);
			const reply = await retry(async () => {
				if (chunk !== undefined) {
					return await xhr(
						"PUT",
						`${upload}&${OFFSET_PARAM}=${offset}`,
						chunk,
						signal,
						(loaded) => progress(offset + Math.min(loaded, chunk.size)),
						CHUNK_IDLE_MS,
					);
				}
				const uncertain = state === "completing";
				state = "completing";
				const result = await xhr("POST", `${upload}&${COMPLETE_PARAM}=1`, null, signal);
				if (result.status === LANDED) state = "landed";
				else if (!uncertain && !RETRYABLE.has(result.status)) state = "uploading";
				return result;
			}, signal);
			if (completing && reply.status === LANDED) return LANDED;
			if (reply.status !== LANDED && reply.status !== 409) return reply.status;
			const next = object(reply.text)?.offset;
			if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 0 || next > file.size)
				return reply.status === LANDED ? 0 : reply.status;
			if (reply.status === 409) {
				if (completing && next < file.size) state = "uploading";
				if (next === offset || ++conflicts > RETRIES) return 409;
			} else {
				if (next <= offset) return 0;
				conflicts = 0;
			}
			offset = next;
			progress(offset);
		}
	} finally {
		// A lost completion reply can mean the file is already being renamed.
		if (state === "uploading") void fetch(upload, { method: "DELETE", keepalive: true }).catch(() => {});
	}
}

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function object(text: string): Readonly<Record<string, unknown>> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Readonly<Record<string, unknown>>)
			: undefined;
	} catch {
		return undefined;
	}
}

function waitDelay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function retry(send: () => Promise<Reply>, signal: AbortSignal): Promise<Reply> {
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		const response = await send();
		if (!RETRYABLE.has(response.status) || attempt === RETRIES) return response;
		await waitDelay(200 * 2 ** attempt * (0.5 + Math.random()), signal);
	}
}

function xhr(
	method: "PUT" | "POST",
	url: string,
	body: Blob | string | null,
	signal: AbortSignal,
	onProgress?: (sent: number) => void,
	idleMs?: number,
): Promise<Reply> {
	return new Promise<Reply>((answer, fail) => {
		const request = new XMLHttpRequest();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		let settled = false;
		const done = () => {
			if (settled) return false;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			request.upload.onprogress = null;
			return true;
		};
		const resolve = (status: number) => {
			if (!done()) return;
			answer(timedOut || status === 0 ? { status: 0, text: "" } : { status, text: request.responseText });
		};
		const reject = (reason: unknown) => {
			if (timedOut) resolve(0);
			else if (done()) fail(reason);
		};
		const abort = () => {
			request.abort();
			reject(signal.reason);
		};
		const watch = () => {
			if (idleMs === undefined) return;
			clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = true;
				request.abort();
				// Some aborts dispatch `onabort` synchronously; others have no event to settle the request.
				resolve(0);
			}, idleMs);
		};
		let bytes = 0;
		if (onProgress !== undefined)
			request.upload.onprogress = ({ loaded }) => {
				if (loaded > bytes) {
					bytes = loaded;
					watch();
				}
				onProgress(loaded);
			};
		request.onload = () => resolve(request.status);
		request.onerror = () => resolve(0);
		request.ontimeout = () => resolve(0);
		// Aborted by the browser, not by the caller: no answer came.
		request.onabort = () => (signal.aborted ? reject(signal.reason) : resolve(0));
		signal.addEventListener("abort", abort, { once: true });
		try {
			request.open(method, url);
			if (typeof body === "string") request.setRequestHeader("content-type", "application/json");
			watch();
			request.send(body);
		} catch (error) {
			// A request that couldn't be sent has no answer either; why is a bug's, for the log.
			reportError("files: an upload could not be sent", error);
			resolve(0);
		}
	});
}
