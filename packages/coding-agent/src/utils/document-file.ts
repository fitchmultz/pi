import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { extname } from "node:path";
import type { DocumentAttachment } from "@earendil-works/pi-ai";
import { DOCUMENT_MIME_TYPES, documentFilename } from "@earendil-works/pi-ai/utils/document";
import type { Entry, TextWriter as ZipTextWriter } from "@zip.js/zip.js";
import { mediaFileSource } from "./media-file.ts";

const loadZip = () => import("@zip.js/zip.js/lib/zip-core-custom.js");

/** Keep the path in the replayable source, never in the name sent to a provider. */
export async function localDocument(path: string, mimeType: string, stats: Stats): Promise<DocumentAttachment> {
	return { type: "document", filename: documentFilename(path), mimeType, source: await mediaFileSource(path, stats) };
}

/** Inspect package names and the OpenDocument media type without unpacking document contents. */
export async function zipDocumentMimeType(
	path: string,
	header: Buffer,
	handle?: FileHandle,
	size = header.length,
): Promise<string> {
	const { Reader, TextWriter, Uint8ArrayReader, ZipReader } = await loadZip();
	const source =
		handle && header.length < size
			? Object.assign(new Reader(handle), {
					size,
					readUint8Array: (offset: number, length: number) => readRange(handle, size, offset, length),
				})
			: new Uint8ArrayReader(header);
	const zip = new ZipReader(source, { useWebWorkers: false });
	const ext = extname(path).slice(1).toLowerCase();
	try {
		const mime = await officeMime(ext, zip.getEntriesGenerator(), TextWriter);
		if (mime !== undefined) {
			return mime;
		}
	} catch (cause) {
		throw new Error(
			`Could not read the Office ZIP archive: ${cause instanceof Error ? cause.message : String(cause)}`,
			{
				cause,
			},
		);
	} finally {
		await zip.close();
	}
	throw new Error("This ZIP file is not a supported Office document.");
}

async function officeMime(
	ext: string,
	entries: AsyncIterable<Entry>,
	TextWriter: typeof ZipTextWriter,
): Promise<string | undefined> {
	switch (ext) {
		case "docx":
		case "dotx":
		case "xlsx":
		case "pptx":
			return officeXmlMime(ext, entries);
		case "odt":
		case "odp":
		case "ods": {
			const mime = DOCUMENT_MIME_TYPES[ext];
			// Some writers put the stored OpenDocument marker after the content and styles.
			for await (const entry of entries) {
				if (entry.directory || entry.filename !== "mimetype") {
					continue;
				}
				if (
					entry.compressionMethod !== 0 ||
					entry.compressedSize !== mime.length ||
					entry.uncompressedSize !== mime.length
				) {
					return undefined;
				}
				return (await entry.getData(new TextWriter())) === mime ? mime : undefined;
			}
			break;
		}
	}
	return undefined;
}

/** zip.js expects the entire requested range unless it reaches EOF. */
async function readRange(handle: FileHandle, size: number, offset: number, length: number): Promise<Buffer> {
	const bytes = Buffer.allocUnsafe(Math.max(0, Math.min(length, size - offset)));
	let used = 0;
	while (used < bytes.length) {
		const { bytesRead } = await handle.read(bytes, used, bytes.length - used, offset + used);
		if (bytesRead === 0) {
			break;
		}
		used += bytesRead;
	}
	return bytes.subarray(0, used);
}

async function officeXmlMime(
	ext: "docx" | "dotx" | "xlsx" | "pptx",
	entries: AsyncIterable<Entry>,
): Promise<string | undefined> {
	const main = {
		docx: "word/document.xml",
		dotx: "word/document.xml",
		xlsx: "xl/workbook.xml",
		pptx: "ppt/presentation.xml",
	}[ext];
	const required = new Set(["[Content_Types].xml", "_rels/.rels", main]);
	for await (const entry of entries) {
		if (!entry.directory && required.delete(entry.filename) && required.size === 0) {
			return DOCUMENT_MIME_TYPES[ext];
		}
	}
	return undefined;
}
