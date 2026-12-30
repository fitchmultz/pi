import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { jsonChunks, readJsonFileSync } from "../src/utils/streaming-file.ts";

it("detaches ASCII keys and strings without changing Unicode or lone UTF-16 code units", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-json-"));
	try {
		const strings = ["a".repeat(65537), "\u0000\u007f", "café漢字🙂", "x\ud800", "\udfffy"];
		const expected = Object.fromEntries(strings.map((key) => [key, key]));
		const file = join(dir, "strings.json");
		writeFileSync(file, JSON.stringify(expected));
		expect(readJsonFileSync(file)).toStrictEqual(expected);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("serializes nested JSON without imposing an additional call-stack ceiling", () => {
	const expected = `${'{"nested":'.repeat(4096)}null${"}".repeat(4096)}`;
	const value: unknown = JSON.parse(expected);
	expect(Array.from(jsonChunks(value)).join("")).toBe(expected);
});

it("iterates own enumerable keys in JSON.stringify order without calling Object.entries", () => {
	const proto = { inherited: "skip" };
	const obj: unknown = Object.create(proto);
	if (typeof obj !== "object" || obj === null) {
		throw new Error("Expected object");
	}
	Object.defineProperties(obj, {
		b: { value: 1, enumerable: true },
		"2": { value: 2, enumerable: true },
		a: { value: [true, null, "ok"], enumerable: true },
		"0": { value: 4, enumerable: true },
		[Symbol("sym")]: { value: "skip", enumerable: true },
		hidden: { value: "skip", enumerable: false },
	});

	const nullProto: unknown = Object.create(null);
	if (typeof nullProto !== "object" || nullProto === null) {
		throw new Error("Expected null-prototype object");
	}
	Object.defineProperties(nullProto, {
		z: { value: 1, enumerable: true },
		"1": { value: 2, enumerable: true },
	});

	const payload = { obj, nullProto };
	const entriesSpy = vi.spyOn(Object, "entries");
	try {
		const serialized = Array.from(jsonChunks(payload)).join("");
		expect(serialized).toBe(JSON.stringify(payload));
		expect(entriesSpy).not.toHaveBeenCalled();
	} finally {
		entriesSpy.mockRestore();
	}
});
