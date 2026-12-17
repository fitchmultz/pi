import {
	getCapabilities,
	hasImageTranscoder,
	hasSixelEncoder,
	setAsyncImageTranscoder,
	setAsyncSixelEncoder,
} from "@earendil-works/pi-tui/primitives";
import { convertImageBytesToPngInWorker, encodeDisplayImageInWorker } from "./image-resize.ts";

export { loadPngTranscoder, loadSixelEncoder } from "./display-image-codecs.ts";

export async function convertImageBytesToPng(bytes: Uint8Array): Promise<Uint8Array | null> {
	return convertImageBytesToPngInWorker(bytes);
}

/**
 * Convert image to PNG format for terminal display.
 * Kitty graphics protocol requires PNG format (f=100).
 */
export async function convertToPng(
	base64Data: string,
	mimeType: string,
): Promise<{ data: string; mimeType: string } | null> {
	// Already PNG, no conversion needed
	if (mimeType === "image/png") {
		return { data: base64Data, mimeType };
	}

	const bytes = new Uint8Array(Buffer.from(base64Data, "base64"));
	const pngBytes = await convertImageBytesToPng(bytes);
	if (!pngBytes) {
		return null;
	}

	return {
		data: Buffer.from(pngBytes).toString("base64"),
		mimeType: "image/png",
	};
}

/** Register lazy worker-backed codecs without loading Photon or Sixel on the render thread. */
export function ensureImageEncoders(onRegistered: () => void): void {
	const protocol = getCapabilities().images;
	if (protocol === "sixel" && !hasSixelEncoder()) {
		setAsyncSixelEncoder((request) => encodeDisplayImageInWorker({ op: "encode-sixel", ...request }));
	} else if (protocol === "kitty" && !hasImageTranscoder()) {
		setAsyncImageTranscoder((base64Data, mimeType, maxWidthPx, maxHeightPx, contentKey) =>
			encodeDisplayImageInWorker({ op: "convert-png", base64Data, mimeType, maxWidthPx, maxHeightPx, contentKey }),
		);
	} else {
		return;
	}
	queueMicrotask(onRegistered);
}
