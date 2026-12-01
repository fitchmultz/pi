import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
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
