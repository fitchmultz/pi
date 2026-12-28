import assert from "node:assert/strict";
import { it } from "node:test";
import { getExifOrientation, parseExifOrientation } from "../src/exif-orientation.ts";

function exifWithOrientationEntry(type: number, count: number, value = 6): Uint8Array {
	const bytes = new Uint8Array(28);
	const view = new DataView(bytes.buffer);
	bytes.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0);
	bytes.set([0x49, 0x49], 6);
	view.setUint16(8, 42, true);
	view.setUint32(10, 8, true);
	view.setUint16(14, 1, true);
	view.setUint16(16, 0x0112, true);
	view.setUint16(18, type, true);
	view.setUint32(20, count, true);
	view.setUint16(24, value, true);
	return bytes;
}

await it("reads an orientation only from a SHORT entry with count 1", () => {
	assert.equal(parseExifOrientation(exifWithOrientationEntry(3, 1), 0, 28), 6);
	assert.equal(parseExifOrientation(exifWithOrientationEntry(4, 1), 0, 28), undefined);
	assert.equal(parseExifOrientation(exifWithOrientationEntry(3, 2), 0, 28), undefined);
});

await it("ignores a malformed orientation entry in a JPEG", () => {
	const jpeg = (entry: Uint8Array): Uint8Array => {
		const length = 2 + entry.length;
		const bytes = new Uint8Array(4 + length);
		bytes.set([0xff, 0xd8, 0xff, 0xe1], 0);
		bytes[4] = (length >> 8) & 0xff;
		bytes[5] = length & 0xff;
		bytes.set(entry, 6);
		return bytes;
	};
	assert.equal(getExifOrientation(jpeg(exifWithOrientationEntry(3, 1))), 6);
	assert.equal(getExifOrientation(jpeg(exifWithOrientationEntry(4, 1))), 1);
});
