import type { MediaBlobDescriptor, MediaBlobRef } from "../../media/contract.ts";
import { CorruptMediaError } from "../../media/store.ts";

const textDecoder = new TextDecoder("utf-8", { fatal: true });

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

export const serializeDescriptor = (descriptor: MediaBlobDescriptor): string =>
	JSON.stringify({
		sha256: descriptor.sha256,
		size: descriptor.size,
		mimeType: descriptor.mimeType,
		...(descriptor.filename === undefined ? {} : { filename: descriptor.filename }),
		createdAt: descriptor.createdAt,
	});

const parseDescriptorFields = (
	parsed: Record<string, unknown>,
	ref: MediaBlobRef,
): { readonly size: number; readonly mimeType: string; readonly createdAt: number; readonly filename?: string } => {
	const { size, mimeType, createdAt, filename } = parsed;
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
		throw new CorruptMediaError(ref);
	}
	if (typeof mimeType !== "string" || mimeType.length === 0) {
		throw new CorruptMediaError(ref);
	}
	if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) {
		throw new CorruptMediaError(ref);
	}
	if (filename !== undefined && typeof filename !== "string") {
		throw new CorruptMediaError(ref);
	}
	return { size, mimeType, createdAt, ...(filename === undefined ? {} : { filename }) };
};

export const parseDescriptorJson = (raw: Uint8Array, ref: MediaBlobRef, sha256: string): MediaBlobDescriptor => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(textDecoder.decode(raw)) as unknown;
	} catch {
		throw new CorruptMediaError(ref);
	}
	if (!isObject(parsed) || parsed.sha256 !== sha256 || (parsed.ref !== undefined && parsed.ref !== ref)) {
		throw new CorruptMediaError(ref);
	}
	const fields = parseDescriptorFields(parsed, ref);
	return { ref, sha256, ...fields };
};
