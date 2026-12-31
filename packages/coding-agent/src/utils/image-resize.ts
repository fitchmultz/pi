import { Worker } from "node:worker_threads";
import { computeDisplayCacheKey, readDisplayPngCache, writeDisplayPngCache } from "./display-image-cache.ts";
import { type DisplayImageRequest, encodeDisplayImage, encodeDisplayPngWithSharp } from "./display-image-codecs.ts";
import {
	convertImageBytesToPngInProcess,
	encodeLosslessWebpInProcess,
	IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE,
	IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE,
	IMAGE_RESIZE_WORKER_RESPONSE_TYPE,
	DEFAULT_IMAGE_RESIZE_MAX_BYTES as maxBytes,
	resizeImageInProcess,
} from "./image-resize-core.ts";

// Keep Photon's implementation declarations out of the public SDK.
export const DEFAULT_IMAGE_RESIZE_MAX_BYTES = maxBytes;

export interface ImageResizeOptions {
	maxWidth?: number; // Default: 2000
	maxHeight?: number; // Default: 2000
	maxBytes?: number; // Default: 4.5 MiB of base64 payload
	jpegQuality?: number; // Default: 80
}

export interface ResizedImage {
	data: string; // base64
	mimeType: string;
	originalWidth: number;
	originalHeight: number;
	width: number;
	height: number;
	wasResized: boolean;
}

type WorkerReply<TResult> = { type: string; result: TResult; reusable?: boolean } | { type: string; error: string };

function toTransferableBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
	// Transfer detaches the buffer, so transfer a worker-owned copy and leave the
	// caller's bytes intact.
	return new Uint8Array(input);
}

function isTypedWorkerResponse<TResult>(value: unknown, expectedType: string): value is WorkerReply<TResult> {
	return value !== null && typeof value === "object" && "type" in value && value.type === expectedType;
}

// Bun binaries embed the source path; Node runs the sibling source or compiled file.
const imageWorkerEntries: (string | URL)[] = [
	...(process.versions.bun ? ["./src/utils/image-resize-worker.ts"] : []),
	new URL(import.meta.url.endsWith(".ts") ? "./image-resize-worker.ts" : "./image-resize-worker.js", import.meta.url),
];

// Keep one decoder between nearby reads. Concurrent requests still get independent workers.
let idleDecoder: { worker: Worker; timer: NodeJS.Timeout; entry: string | URL } | undefined;
let decoderClosing: Promise<void> = Promise.resolve();

function retireDecoder(): void {
	if (!idleDecoder) return;
	const { worker, timer } = idleDecoder;
	idleDecoder = undefined;
	clearTimeout(timer);
	worker.off("error", retireDecoder);
	worker.off("exit", retireDecoder);
	decoderClosing = worker.terminate().then(
		() => undefined,
		() => undefined,
	);
}

async function runImageWorker<TResult>(
	workerSpecifier: string | URL,
	inputBytes: Uint8Array,
	payload: Record<string, unknown>,
	responseType: string,
	signal?: AbortSignal,
): Promise<TResult> {
	await decoderClosing;
	signal?.throwIfAborted();
	let worker: Worker;
	if (idleDecoder?.entry === workerSpecifier && responseType === IMAGE_RESIZE_WORKER_RESPONSE_TYPE) {
		worker = idleDecoder.worker;
		clearTimeout(idleDecoder.timer);
		idleDecoder = undefined;
		worker.off("error", retireDecoder);
		worker.off("exit", retireDecoder);
		worker.ref();
	} else {
		worker = new Worker(workerSpecifier);
	}
	const reply = Promise.withResolvers<TResult>();
	let reusable = false;
	const onMessage = (message: unknown) => {
		// Ignore messages from Node itself, such as `watch:require` (nodejs/node#65044).
		if (!isTypedWorkerResponse<TResult>(message, responseType)) return;
		if ("error" in message) reply.reject(new Error(message.error));
		else {
			reusable = message.reusable === true;
			reply.resolve(message.result);
		}
	};
	const onExit = (code: number) => reply.reject(new Error(`Image resize worker exited with code ${code}`));
	const onAbort = () => reply.reject(signal?.reason);
	worker.on("message", onMessage);
	worker.once("error", reply.reject);
	worker.once("exit", onExit);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const inputBytesForWorker = toTransferableBytes(inputBytes);
		worker.postMessage({ ...payload, inputBytes: inputBytesForWorker }, [inputBytesForWorker.buffer]);
		return await reply.promise;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		worker.off("message", onMessage);
		worker.off("error", reply.reject);
		worker.off("exit", onExit);
		if (reusable && !signal?.aborted && !idleDecoder) {
			worker.once("error", retireDecoder);
			worker.once("exit", retireDecoder);
			worker.unref();
			// 1 s coalesces intra-turn tool/codemode image batches (1-150 ms gaps) without holding ~25-45 MiB across idle turns.
			idleDecoder = { worker, entry: workerSpecifier, timer: setTimeout(retireDecoder, 1000).unref() };
		} else {
			// Overlapping a prior worker's teardown with a serial launch aborts Node 24 on macOS (#10695).
			await worker.terminate().catch(() => undefined);
		}
	}
}

async function runPhotonTaskWithFallback<TResult>(
	inputBytes: Uint8Array,
	payload: Record<string, unknown>,
	responseType: string,
	fallback: () => Promise<TResult>,
	signal?: AbortSignal,
): Promise<TResult> {
	for (const entry of imageWorkerEntries) {
		try {
			return await runImageWorker<TResult>(entry, inputBytes, payload, responseType, signal);
		} catch {
			signal?.throwIfAborted();
			// Try the next entry point before falling back in-process.
		}
	}
	return fallback();
}

/**
 * Resize an image to fit within the specified max dimensions and encoded file size.
 * Runs Photon in a worker thread so WASM decoding, resizing, and encoding do not
 * block the TUI event loop. If the worker cannot be loaded (for example in some
 * Bun compiled executable layouts), fall back to in-process resizing so image
 * reads still work.
 */
export async function resizeImage(
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
	signal?: AbortSignal,
): Promise<ResizedImage | null> {
	return runPhotonTaskWithFallback<ResizedImage | null>(
		inputBytes,
		{ op: "resize", mimeType, options },
		IMAGE_RESIZE_WORKER_RESPONSE_TYPE,
		() => resizeImageInProcess(inputBytes, mimeType, options),
		signal,
	);
}

/**
 * Decode an image and re-encode it as oriented PNG bytes in a short-lived worker thread,
 * releasing Photon's WASM linear memory on worker exit. Falls back in-process if needed.
 */
export async function convertImageBytesToPngInWorker(inputBytes: Uint8Array): Promise<Uint8Array | null> {
	return runPhotonTaskWithFallback<Uint8Array | null>(
		inputBytes,
		{ op: "convert-png" },
		IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE,
		() => convertImageBytesToPngInProcess(inputBytes),
	);
}

/**
 * Decode an image and re-encode it as oriented lossless WebP (`VP8L`) bytes in a short-lived
 * worker thread, releasing Photon's WASM linear memory on exit. Falls back in-process if needed.
 */
export async function encodeLosslessWebpInWorker(inputBytes: Uint8Array): Promise<Uint8Array | null> {
	return runPhotonTaskWithFallback<Uint8Array | null>(
		inputBytes,
		{ op: "encode-webp-lossless" },
		IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE,
		() => encodeLosslessWebpInProcess(inputBytes),
	);
}

interface DisplayJob {
	resolve: (value: string | null) => void;
	reject: (error: Error) => void;
}

class DisplayWorker {
	private readonly worker: Worker;
	private readonly jobs = new Map<number, DisplayJob>();
	private nextId = 0;

	constructor(entry: string | URL) {
		this.worker = new Worker(entry, { workerData: "display-images" });
		this.worker.on("message", (message: { type?: string; id: number; result: string | null }) => {
			if (message.type !== "display-image-result") return;
			const job = this.jobs.get(message.id);
			if (!job) return;
			this.jobs.delete(message.id);
			job.resolve(message.result);
			if (this.jobs.size === 0) {
				// Release Photon's WASM linear memory once the concurrent burst drains, awaiting termination
				// before a future spawn so overlapping shutdowns cannot hit Node 24 macOS abort (#10695).
				this.close();
			}
		});
		this.worker.once("error", (error) => this.disconnected(error));
		this.worker.once("exit", (code) => this.disconnected(new Error(`Image display worker exited with code ${code}`)));
	}

	encode(request: DisplayImageRequest): Promise<string | null> {
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			if (this.jobs.size === 0) this.worker.ref();
			this.jobs.set(id, { resolve, reject });
			this.worker.postMessage({ id, request });
		});
	}

	private close(): void {
		if (displayWorker !== this) return;
		displayWorker = undefined;
		this.worker.unref();
		const closed = () => {
			displayWorkerClosing = undefined;
		};
		displayWorkerClosing = this.worker.terminate().then(closed, closed);
	}

	private disconnected(error: Error): void {
		this.close();
		for (const job of this.jobs.values()) job.reject(error);
		this.jobs.clear();
	}
}

let displayWorker: DisplayWorker | undefined;
let displayWorkerClosing: Promise<void> | undefined;

/** Try the shared display worker, then the in-process fallback. */
async function dispatchDisplayImage(request: DisplayImageRequest): Promise<string | null> {
	for (const entry of imageWorkerEntries) {
		try {
			while (displayWorkerClosing) await displayWorkerClosing;
			displayWorker ??= new DisplayWorker(entry);
			return await displayWorker.encode(request);
		} catch {
			// The entry may be missing from a compiled executable.
		}
	}
	return encodeDisplayImage(request);
}

/** Share one worker across concurrent image requests and release its WASM heap once the burst drains. */
export async function encodeDisplayImageInWorker(request: DisplayImageRequest): Promise<string | null> {
	if (request.op === "convert-png") {
		// Sharp is fast enough to preserve the exact requested dimensions without disk I/O.
		const sharpResult = await encodeDisplayPngWithSharp(request.base64Data, request.maxWidthPx, request.maxHeightPx);
		if (sharpResult !== null) return sharpResult;

		const cacheKey = computeDisplayCacheKey(
			request.base64Data,
			request.maxWidthPx,
			request.maxHeightPx,
			request.contentKey,
		);
		const cached = await readDisplayPngCache(cacheKey);
		if (cached !== null) return cached;

		// Photon worker / in-process fallback at exact display dimensions, cached on disk across restarts.
		const result = await dispatchDisplayImage(request);
		if (result !== null) void writeDisplayPngCache(cacheKey, result);
		return result;
	}
	// Sixel stays in the Worker so pure-JS quantization stays off the main thread.
	return dispatchDisplayImage(request);
}

/**
 * Format a dimension note for resized images.
 * This helps the model understand the coordinate mapping.
 */
export function formatDimensionNote(result: ResizedImage): string | undefined {
	if (!result.wasResized) {
		return undefined;
	}

	return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply x coordinates by ${result.originalWidth}/${result.width} and y coordinates by ${result.originalHeight}/${result.height} to map to original image.]`;
}
