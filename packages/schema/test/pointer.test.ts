// RFC 6901 JSON Pointer helpers: segment escaping/unescaping order, empty pointers, and round-tripping.

import { describe, expect, it } from "vitest";
import {
	appendPointer,
	escapePointerSegment,
	formatJsonPointer,
	parseJsonPointer,
	unescapePointerSegment,
} from "../src/pointer.ts";

describe("pointer", () => {
	it("escapes ~ before / and unescapes ~1 before ~0", () => {
		expect(escapePointerSegment("~1")).toBe("~01");
		expect(escapePointerSegment("a/b~c")).toBe("a~1b~0c");
		expect(unescapePointerSegment("~01")).toBe("~1");
		expect(unescapePointerSegment("a~1b~0c")).toBe("a/b~c");
	});

	it("parses and formats empty, root-empty-key, and non-pointer strings", () => {
		expect(parseJsonPointer("")).toEqual([]);
		expect(parseJsonPointer("relative")).toEqual([]);
		expect(parseJsonPointer("/")).toEqual([""]);
		expect(parseJsonPointer("/a~1b/~01/0")).toEqual(["a/b", "~1", "0"]);

		expect(formatJsonPointer([])).toBe("");
		expect(formatJsonPointer([""])).toBe("/");
		expect(formatJsonPointer(["a/b", "~1", "0"])).toBe("/a~1b/~01/0");

		expect(appendPointer("", "~1")).toBe("/~01");
		expect(appendPointer("/items", 2)).toBe("/items/2");
	});
});
