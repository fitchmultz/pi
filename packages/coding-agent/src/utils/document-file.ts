import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { extname } from "node:path";
import type { DocumentAttachment } from "@earendil-works/pi-ai";
import { DOCUMENT_MIME_TYPES, documentFilename } from "@earendil-works/pi-ai/utils/document";
import { mediaFileSource } from "./media-file.ts";

/** Keep the path in the replayable source, never in the name sent to a provider. */
export async function localDocument(path: string, mimeType: string, stats: Stats): Promise<DocumentAttachment> {
	return { type: "document", filename: documentFilename(path), mimeType, source: await mediaFileSource(path, stats) };
}

/** Inspect package names only. A local file stays on disk; a remote read already has all the bytes. */
export async function zipDocumentMimeType(
	path: string,
	header: Buffer,
	handle?: FileHandle,
	size = header.length,
): Promise<string> {
	const ext = extname(path).slice(1).toLowerCase();
	if (ext === "odt" || ext === "odp" || ext === "ods") {
		// OpenDocument §3.3: the first member stores its media type uncompressed with no extra field.
		const mime = DOCUMENT_MIME_TYPES[ext];
		if (
			header.toString("latin1", 30, 38 + mime.length) === `mimetype${mime}` &&
			header.readUInt16LE(8) === 0 &&
			header.readUInt16LE(26) === 8 &&
			header.readUInt16LE(28) === 0
		)
			return mime;
	}
	if (ext === "docx" || ext === "dotx" || ext === "xlsx" || ext === "pptx") {
		const main = ext === "xlsx" ? "xl/workbook.xml" : ext === "pptx" ? "ppt/presentation.xml" : "word/document.xml";
		if (await hasOfficeParts(header, size, handle, main)) return DOCUMENT_MIME_TYPES[ext];
	}
	throw new Error("This ZIP file is not a supported Office document.");
}

// https://pkware.cachefly.net/webdocs/APPNOTE/APPNOTE-6.3.10.TXT §4.3.12, §4.3.16.
// Entries can follow large embedded media in any order.
// Read the end record (including a possible 16-bit comment) and only the central headers.
async function hasOfficeParts(
	header: Buffer,
	size: number,
	handle: FileHandle | undefined,
	main: string,
): Promise<boolean> {
	const names = ["[Content_Types].xml", "_rels/.rels", main];
	const maxNameLength = Math.max(...names.map((name) => name.length));
	const required = new Set(names);
	let window = header;
	let start = 0;
	const load = async (position: number) => {
		if (!handle) return;
		const bytes = Buffer.allocUnsafe(Math.min(size - position, 65535 + 46));
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, position);
		window = bytes.subarray(0, bytesRead);
		start = position;
	};
	if (header.length < size) await load(Math.max(0, size - 65535 - 22));
	const end = window.lastIndexOf("PK\x05\x06", window.length - 22);
	if (end < 0 || end + 22 > window.length || start + end + 22 + window.readUInt16LE(end + 20) !== size) return false;
	const directoryEnd = start + end;
	let position = window.readUInt32LE(end + 16);
	if (position + window.readUInt32LE(end + 12) !== directoryEnd) return false;
	while (position + 46 <= directoryEnd) {
		// Only the fixed header and a matching name need to fit; skip extras and comments by length.
		if (position < start || Math.min(position + 46 + maxNameLength, directoryEnd) > start + window.length)
			await load(position);
		const offset = position - start;
		if (offset + 46 > window.length || window.readUInt32LE(offset) !== 0x02014b50) return false;
		const length = window.readUInt16LE(offset + 28);
		if (length <= maxNameLength) required.delete(window.toString("latin1", offset + 46, offset + 46 + length));
		position += 46 + length + window.readUInt16LE(offset + 30) + window.readUInt16LE(offset + 32);
		if (required.size === 0) return position <= directoryEnd;
	}
	return false;
}
