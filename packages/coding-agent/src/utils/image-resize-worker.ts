import { parentPort, workerData } from "node:worker_threads";
import { type DisplayImageRequest, encodeDisplayImage } from "./display-image-codecs.ts";
import type { ImageResizeOptions } from "./image-resize.ts";
import {
	type ConvertPngWorkerResponse,
	convertImageBytesToPngInProcess,
	type EncodeLosslessWebpWorkerResponse,
	encodeLosslessWebpInProcess,
	IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE,
	IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE,
	IMAGE_RESIZE_WORKER_RESPONSE_TYPE,
	type ResizeImageWorkerResponse,
	resizeImageInProcess,
} from "./image-resize-core.ts";
import { loadPhoton } from "./photon.ts";

type ImageWorkerRequest =
	| {
			op?: "resize";
			inputBytes: Uint8Array;
			mimeType: string;
			options?: ImageResizeOptions;
	  }
	| {
			op: "convert-png";
			inputBytes: Uint8Array;
	  }
	| {
			op: "encode-webp-lossless";
			inputBytes: Uint8Array;
	  };

function isImageWorkerRequest(value: unknown): value is ImageWorkerRequest {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	if (record.op === "convert-png" || record.op === "encode-webp-lossless") {
		return record.inputBytes instanceof Uint8Array;
	}
	if (record.op !== undefined && record.op !== "resize") return false;
	return record.inputBytes instanceof Uint8Array && typeof record.mimeType === "string";
}

const port = parentPort;
if (!port) {
	throw new Error("image resize worker requires parentPort");
}

if (workerData === "display-images") {
	port.on("message", async ({ id, request }: { id: number; request: DisplayImageRequest }) => {
		const result = await encodeDisplayImage(request);
		port.postMessage({ type: "display-image-result", id, result });
	});
} else {
	port.on("message", (message: unknown) => {
		void (async () => {
			const op =
				message !== null && typeof message === "object" ? (message as Record<string, unknown>).op : undefined;
			try {
				if (!isImageWorkerRequest(message)) {
					throw new Error("Invalid image resize worker request");
				}
				if (message.op === "convert-png") {
					const result = await convertImageBytesToPngInProcess(message.inputBytes);
					const response: ConvertPngWorkerResponse = { type: IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE, result };
					if (result && result.byteOffset === 0 && result.byteLength === result.buffer.byteLength) {
						port.postMessage(response, [result.buffer]);
					} else {
						port.postMessage(response);
					}
					return;
				}
				if (message.op === "encode-webp-lossless") {
					const result = await encodeLosslessWebpInProcess(message.inputBytes);
					const response: EncodeLosslessWebpWorkerResponse = {
						type: IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE,
						result,
					};
					if (result && result.byteOffset === 0 && result.byteLength === result.buffer.byteLength) {
						port.postMessage(response, [result.buffer]);
					} else {
						port.postMessage(response);
					}
					return;
				}
				const result = await resizeImageInProcess(message.inputBytes, message.mimeType, message.options);
				const response: ResizeImageWorkerResponse = { type: IMAGE_RESIZE_WORKER_RESPONSE_TYPE, result };
				// Photon exports no public allocator API, and WASM linear memory grows monotonically (so small current
				// dimensions cannot detect prior-request growth). Retain at most 32 MiB (~two default RGBA frames).
				const photon = (await loadPhoton()) as { __wasm?: { memory: { buffer: ArrayBuffer } } } | null;
				const heap = photon?.__wasm?.memory.buffer.byteLength;
				port.postMessage({ ...response, reusable: heap !== undefined && heap <= 32 * 1024 * 1024 });
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error);
				const response: ResizeImageWorkerResponse | ConvertPngWorkerResponse | EncodeLosslessWebpWorkerResponse =
					op === "convert-png"
						? { type: IMAGE_CONVERT_PNG_WORKER_RESPONSE_TYPE, error: errorMessage }
						: op === "encode-webp-lossless"
							? { type: IMAGE_ENCODE_WEBP_LOSSLESS_WORKER_RESPONSE_TYPE, error: errorMessage }
							: { type: IMAGE_RESIZE_WORKER_RESPONSE_TYPE, error: errorMessage };
				port.postMessage(response);
			}
		})();
	});
}
