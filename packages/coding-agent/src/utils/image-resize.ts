import { Worker } from "node:worker_threads";
import {
	bucketDisplayDimension,
	computeDisplayCacheKey,
	readDisplayPngCache,
	writeDisplayPngCache,
} from "./display-image-cache.ts";
import { type DisplayImageRequest, encodeDisplayImage, encodeDisplayPngWithSharp } from "./display-image-codecs.ts";
import {
	convertImageBytesToPngInProcess,
	encodeLosslessWebpInProcess,
	IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE,
	IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE,
	IMAGE_RESIZE_WORKER_RESPONSE_TYPE,
	type ImageResizeOptions,
	type ResizedImage,
	resizeImageInProcess,
} from "./image-resize-core.ts";

export {
	DEFAULT_IMAGE_RESIZE_MAX_BYTES,
	type ImageResizeOptions,
	type ResizedImage,
} from "./image-resize-core.ts";

type WorkerReply<TResult> = { type: string; result: TResult } | { type: string; error: string };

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

async function runImageWorker<TResult>(
	workerSpecifier: string | URL,
	inputBytes: Uint8Array,
	payload: Record<string, unknown>,
	responseType: string,
): Promise<TResult> {
	const worker = new Worker(workerSpecifier);
	try {
		const inputBytesForWorker = toTransferableBytes(inputBytes);
		return await new Promise<TResult>((resolve, reject) => {
			let settled = false;
			const settle = (result: TResult): void => {
				if (settled) return;
				settled = true;
				resolve(result);
			};
			const fail = (error: Error): void => {
				if (settled) return;
				settled = true;
				reject(error);
			};

			worker.on("message", (message: unknown) => {
				// Ignore messages Node posts on the worker channel itself, such as
				// `{ "watch:require": [...] }` under `node --watch` (nodejs/node#65044).
				if (!isTypedWorkerResponse<TResult>(message, responseType)) return;
				if ("error" in message) fail(new Error(message.error));
				else settle(message.result);
			});
			worker.once("error", fail);
			worker.once("exit", (code) => {
				if (!settled) {
					fail(new Error(`Image resize worker exited with code ${code}`));
				}
			});
			worker.postMessage(
				{
					...payload,
					inputBytes: inputBytesForWorker,
				},
				[inputBytesForWorker.buffer],
			);
		});
	} finally {
		// Await termination so a serial resize never starts a worker while this one is
		// still shutting down; that overlap aborted the process on macOS with Node 24 (#10695).
		await worker.terminate().catch(() => undefined);
	}
}

async function runPhotonTaskWithFallback<TResult>(
	inputBytes: Uint8Array,
	payload: Record<string, unknown>,
	responseType: string,
	fallback: () => Promise<TResult>,
): Promise<TResult> {
	for (const entry of imageWorkerEntries) {
		try {
			return await runImageWorker<TResult>(entry, inputBytes, payload, responseType);
		} catch {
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
): Promise<ResizedImage | null> {
	return runPhotonTaskWithFallback<ResizedImage | null>(
		inputBytes,
		{ op: "resize", mimeType, options },
		IMAGE_RESIZE_WORKER_RESPONSE_TYPE,
		() => resizeImageInProcess(inputBytes, mimeType, options),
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
				if (displayWorker === this) displayWorker = undefined;
				displayWorkerClosing = this.worker.terminate().then(
					() => undefined,
					() => undefined,
				);
			}
		});
		this.worker.once("error", (error) => this.disconnected(error));
		this.worker.once("exit", (code) => this.disconnected(new Error(`Image display worker exited with code ${code}`)));
	}

	encode(request: DisplayImageRequest): Promise<string | null> {
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			this.jobs.set(id, { resolve, reject });
			this.worker.postMessage({ id, request });
		});
	}

	private disconnected(error: Error): void {
		if (displayWorker === this) displayWorker = undefined;
		for (const job of this.jobs.values()) job.reject(error);
		this.jobs.clear();
	}
}

let displayWorker: DisplayWorker | undefined;
let displayWorkerClosing: Promise<void> = Promise.resolve();

/** Try the shared display worker, then the in-process fallback. */
async function dispatchDisplayImage(request: DisplayImageRequest): Promise<string | null> {
	for (const entry of imageWorkerEntries) {
		try {
			if (!displayWorker) {
				await displayWorkerClosing;
				displayWorker ??= new DisplayWorker(entry);
			}
			return await displayWorker.encode(request);
		} catch {
			// The entry may be missing from a compiled executable.
		}
	}
	return encodeDisplayImage(request);
}

/** Share one worker across concurrent image requests and release its WASM heap once the burst drains. */
export async function encodeDisplayImageInWorker(request: DisplayImageRequest): Promise<string | null> {
	// For convert-png, bucket dimensions once, check the persistent disk cache, then encode.
	if (request.op === "convert-png") {
		const bucketW = bucketDisplayDimension(request.maxWidthPx);
		const bucketH = bucketDisplayDimension(request.maxHeightPx);
		const cacheKey = computeDisplayCacheKey(request.base64Data, bucketW, bucketH);
		const cached = await readDisplayPngCache(cacheKey);
		if (cached !== null) return cached;

		// Sharp on its native libvips threadpool — no Worker spawn/teardown, no multi-MB postMessage clone.
		const sharpResult = await encodeDisplayPngWithSharp(request.base64Data, bucketW, bucketH);
		if (sharpResult !== null) {
			void writeDisplayPngCache(cacheKey, sharpResult);
			return sharpResult;
		}
		// Photon worker / in-process fallback with bucketed dimensions so the cached output matches.
		const result = await dispatchDisplayImage({
			...request,
			maxWidthPx: bucketW,
			maxHeightPx: bucketH,
		});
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
