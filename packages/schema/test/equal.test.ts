// equal(): JSON equality, a drop-in for TypeBox's Value.Equal.

import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { equal } from "../src/index.ts";

describe("equal", () => {
	it("compares JSON values structurally, as TypeBox's Value.Equal does", () => {
		const cases: [unknown, unknown][] = [
			[1, 1],
			["a", "b"],
			[null, null],
			[null, undefined],
			[
				{ a: 1, b: [1, { c: 2 }] },
				{ b: [1, { c: 2 }], a: 1 },
			],
			[{ a: 1 }, { a: 1, b: 2 }],
			[
				[1, 2],
				[2, 1],
			],
			[[1], { 0: 1 }],
			[{}, []],
			[{ a: undefined }, {}],
		];
		for (const [a, b] of cases) expect(equal(a, b)).toBe(Value.Equal(a, b));
	});

	it("compares Uint8Array and typed views byte-for-byte without equating them to plain objects or arrays", () => {
		expect(equal(new Uint8Array(0), {})).toBe(false);
		expect(equal(new Uint8Array(0), [])).toBe(false);
		expect(equal(new Uint8Array([1]), { 0: 1 })).toBe(false);
		expect(equal(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
		expect(equal(new Uint8Array([1, 2]), Buffer.from([1, 2]))).toBe(true);
		expect(equal(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
		expect(equal(new Int8Array([1, 2]), new Uint8Array([1, 2]))).toBe(false);
		expect(equal(new Int8Array([1, -1]), new Int8Array([1, -1]))).toBe(true);
		expect(equal(new Int8Array(0), {})).toBe(false);
	});
});
