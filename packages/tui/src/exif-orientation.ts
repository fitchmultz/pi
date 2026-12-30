function detectTiffEndianness(bytes: Uint8Array, tiffStart: number): boolean | undefined {
	if (bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49) {
		return true;
	}
	if (bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d) {
		return false;
	}
	return undefined;
}

function readTiffU16(bytes: Uint8Array, pos: number, littleEndian: boolean): number {
	return littleEndian ? bytes[pos] | (bytes[pos + 1] << 8) : (bytes[pos] << 8) | bytes[pos + 1];
}

function readTiffU32(bytes: Uint8Array, pos: number, littleEndian: boolean): number {
	return littleEndian
		? (bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)) >>> 0
		: ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
}

function readIfdOrientation(
	read: (offset: number, length: number) => Uint8Array,
	ifdStart: number,
	end: number,
	littleEndian: boolean,
): number | undefined {
	const entryCount = readTiffU16(read(ifdStart, 2), 0, littleEndian);
	for (let i = 0; i < entryCount; i++) {
		const entryStart = ifdStart + 2 + i * 12;
		if (entryStart + 12 > end) {
			break;
		}
		const entry = read(entryStart, 12);
		if (readTiffU16(entry, 0, littleEndian) !== 0x0112) {
			continue;
		}
		if (readTiffU16(entry, 2, littleEndian) !== 3 || readTiffU32(entry, 4, littleEndian) !== 1) {
			return undefined;
		}
		const value = readTiffU16(entry, 8, littleEndian);
		return value >= 1 && value <= 8 ? value : undefined;
	}
	return undefined;
}

function parseTiffOrientation(
	read: (offset: number, length: number) => Uint8Array,
	tiffStart: number,
	end: number,
): number | undefined {
	if (end - tiffStart < 8) {
		return undefined;
	}
	const header = read(tiffStart, 8);
	const littleEndian = detectTiffEndianness(header, 0);
	if (littleEndian === undefined || readTiffU16(header, 2, littleEndian) !== 42) {
		return undefined;
	}
	const ifdStart = tiffStart + readTiffU32(header, 4, littleEndian);
	if (ifdStart < tiffStart || ifdStart + 2 > end) {
		return undefined;
	}
	return readIfdOrientation(read, ifdStart, end, littleEndian);
}

function hasExifHeader(bytes: Uint8Array, start: number, end: number): boolean {
	return (
		end - start >= 6 &&
		bytes[start] === 0x45 &&
		bytes[start + 1] === 0x78 &&
		bytes[start + 2] === 0x69 &&
		bytes[start + 3] === 0x66 &&
		bytes[start + 4] === 0x00 &&
		bytes[start + 5] === 0x00
	);
}

export function parseExifOrientation(bytes: Uint8Array, start: number, end: number): number | undefined {
	if (!hasExifHeader(bytes, start, end)) {
		return undefined;
	}
	return parseTiffOrientation((offset, length) => bytes.subarray(offset, offset + length), start + 6, end);
}

export function readWebpExifOrientation(
	size: number,
	read: (offset: number, length: number) => Uint8Array,
): number | undefined {
	let offset = 12;
	while (offset + 8 <= size) {
		const header = read(offset, 8);
		const chunkId = String.fromCharCode(header[0], header[1], header[2], header[3]);
		const chunkSize = readTiffU32(header, 4, true);
		const dataStart = offset + 8;
		const dataEnd = dataStart + chunkSize;
		if (dataEnd > size) {
			return undefined;
		}
		if (chunkId === "EXIF") {
			const prefix = read(dataStart, Math.min(6, chunkSize));
			const tiffStart = hasExifHeader(prefix, 0, prefix.length) ? dataStart + 6 : dataStart;
			return parseTiffOrientation(read, tiffStart, dataEnd);
		}
		// RIFF chunks are padded to an even byte boundary.
		offset = dataEnd + (chunkSize % 2);
	}
	return undefined;
}

export function parseWebpExifOrientation(bytes: Uint8Array): number | undefined {
	return readWebpExifOrientation(bytes.length, (offset, length) => bytes.subarray(offset, offset + length));
}

function hasBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
	if (offset + expected.length > bytes.length) {
		return false;
	}
	for (let i = 0; i < expected.length; i++) {
		if (bytes[offset + i] !== expected[i]) {
			return false;
		}
	}
	return true;
}

function getJpegExifOrientation(bytes: Uint8Array): number {
	let offset = 2;
	while (offset < bytes.length - 1) {
		if (bytes[offset] !== 0xff) {
			return 1;
		}
		const marker = bytes[offset + 1];
		if (marker === 0xff) {
			offset++;
			continue;
		}
		if (offset + 4 > bytes.length) {
			return 1;
		}
		const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
		if (length < 2) {
			return 1;
		}
		const segmentEnd = Math.min(bytes.length, offset + 2 + length);
		const orientation = marker === 0xe1 ? parseExifOrientation(bytes, offset + 4, segmentEnd) : undefined;
		if (orientation !== undefined) {
			return orientation;
		}
		offset += 2 + length;
	}
	return 1;
}

/**
 * Read the EXIF Orientation tag (1–8) from raw JPEG or WebP bytes.
 * Returns 1 when no valid orientation tag is present.
 */
export function getExifOrientation(bytes: Uint8Array): number {
	// JPEG: starts with FF D8
	if (hasBytes(bytes, 0, [0xff, 0xd8])) {
		return getJpegExifOrientation(bytes);
	}
	// WebP: starts with RIFF....WEBP
	if (hasBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && hasBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])) {
		return parseWebpExifOrientation(bytes) ?? 1;
	}
	return 1;
}
