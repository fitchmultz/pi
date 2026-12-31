// TypeBox 1.3.27's Value.Convert tests (test/typebox/runtime/value/convert, MIT, (c) Haydn Paterson), ported to the
// conversion pass of pi-schema's coercion. Schemas are still built with TypeBox: its schemas are JSON Schema, and the
// port reads only their JSON structure, never TypeBox's kind marks. Run with vitest.

import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { Coercer } from "../src/coerce.ts";
import { Compiler } from "../src/compiler.ts";
import { formats } from "../src/formats/index.ts";
import { compile } from "../src/index.ts";

/** Pass 2 alone, as TypeBox's Value.Convert(schema, value). */
function convert(schema: object, value: unknown): unknown {
	return new Coercer(new Compiler(schema, { formats }, false), schema).convertOnly(value);
}

describe("Value.Convert.Any and Unknown", () => {
	it("leaves every JSON value and undefined unchanged", () => {
		const values: readonly unknown[] = [null, undefined, "hello", 42, true, { x: 1 }, [1, 2, 3]];
		for (const schema of [Type.Any(), Type.Unknown()]) {
			for (const value of values) expect(convert(schema, value)).toEqual(value);
		}
	});
});

describe("Value.Convert.Array", () => {
	it("converts elements of mixed arrays by item type", () => {
		const mixed = [1, 3.14, "1", "3.14", true, false, "true", "false", "hello"];
		const cases: readonly [object, readonly unknown[]][] = [
			[Type.Array(Type.Number()), [1, 3.14, 1, 3.14, 1, 0, 1, 0, "hello"]],
			[Type.Array(Type.Boolean()), [true, 3.14, true, "3.14", true, false, true, false, "hello"]],
			[Type.Array(Type.String()), ["1", "3.14", "1", "3.14", "true", "false", "true", "false", "hello"]],
		];
		for (const [schema, expected] of cases) expect(convert(schema, mixed)).toEqual(expected);
	});

	// https://github.com/sinclairzx81/typebox/issues/1469
	it("wraps singletons and converts elements for array coercion", () => {
		const numberArray = Type.Array(Type.Number());
		const booleanArray = Type.Array(Type.Boolean());
		const cases: readonly [object, unknown, unknown][] = [
			[numberArray, "1", [1]],
			[numberArray, [], []],
			[numberArray, 42, [42]],
			[numberArray, "42", [42]],
			[numberArray, "hello", ["hello"]],
			[numberArray, [1], [1]],
			[numberArray, { 0: 1, length: 1 }, [{ 0: 1, length: 1 }]],
			[booleanArray, true, [true]],
			[booleanArray, "true", [true]],
			[booleanArray, 0, [false]],
			[Type.Array(Type.Null()), null, [null]],
			[Type.Array(Type.Unknown()), undefined, [undefined]],
			[Type.Array(Type.BigInt()), 1n, [1n]],
			[Type.Array(Type.Object({})), {}, [{}]],
			[Type.Array(Type.Object({ x: Type.Number() })), { x: 1 }, [{ x: 1 }]],
		];
		for (const [schema, input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});

	it("validates nested array, union, and intersection conversions", () => {
		const numberOrString = Type.Union([Type.Number(), Type.String()]);
		const xyIntersect = Type.Intersect([Type.Object({ x: Type.Number() }), Type.Object({ y: Type.Number() })]);
		const cases: readonly [object, unknown, boolean][] = [
			[Type.Array(Type.Array(Type.Number())), [1, 2, 3], true],
			[Type.Array(Type.Array(Type.Number())), 42, true],
			[Type.Array(numberOrString), 1, true],
			[Type.Array(numberOrString), "hello", true],
			[Type.Array(numberOrString), [1, "hello", true, "3.14"], true],
			[Type.Union([Type.Array(Type.Number()), Type.String()]), "1", true],
			[Type.Array(Type.Union([Type.Array(Type.Number()), Type.String()])), 42, true],
			[Type.Array(xyIntersect), { x: 1, y: 2 }, true],
			[
				Type.Array(xyIntersect),
				[
					{ x: "1", y: "2" },
					{ x: "3", y: "4" },
				],
				true,
			],
			[Type.Intersect([Type.Array(Type.Number()), Type.Array(Type.Number())]), 42, true],
			[Type.Intersect([Type.Array(Type.Number()), Type.Object({ x: Type.Number() })]), 42, false],
		];
		for (const [schema, input, expected] of cases) {
			expect(compile(schema, { formats }).check(convert(schema, input))).toBe(expected);
		}
	});
});

describe("Value.Convert.Boolean", () => {
	it("converts boolean-like values and leaves others unchanged", () => {
		const schema = Type.Boolean();
		const cases: readonly [unknown, unknown][] = [
			["1", true],
			["0", false],
			["3.14", "3.14"],
			["true", true],
			["TRUE", true],
			["false", false],
			["hello", "hello"],
			[0, false],
			[1, true],
			[2, 2],
			[1.1, 1.1],
			[3.14, 3.14],
			[0n, false],
			[1n, true],
			[2n, 2n],
			[true, true],
			[false, false],
			[null, false],
			[undefined, false],
			[{}, {}],
			[[], []],
		];
		for (const [input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});

	it("ignores default annotations during conversion", () => {
		const defaultTrue = Type.Boolean({ default: true });
		const defaultFalse = Type.Boolean({ default: false });
		const cases: readonly [object, unknown, unknown][] = [
			[defaultTrue, "0", false],
			[defaultFalse, "1", true],
			[defaultTrue, "2", "2"],
			[defaultTrue, 0, false],
			[defaultFalse, 1, true],
			[defaultTrue, 2, 2],
		];
		for (const [schema, input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.Enum", () => {
	it("converts enum members and leaves non-members unchanged", () => {
		const schema = Type.Object({ x: Type.Enum([1, 2, "hello"]) });
		const cases: readonly [unknown, unknown][] = [
			[{ x: "1" }, { x: 1 }],
			[{ x: "2" }, { x: 2 }],
			[{ x: "hello" }, { x: "hello" }],
			[{ x: "world" }, { x: "world" }],
		];
		for (const [input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.Integer", () => {
	// Includes https://github.com/sinclairzx81/typebox/issues/1147 large timestamps.
	it("truncates numeric and numeric-string inputs to integers", () => {
		const schema = Type.Integer();
		const cases: readonly [unknown, unknown][] = [
			["3.14", 3],
			["42", 42],
			["-0", -0],
			["-100", -100],
			["hello", "hello"],
			[3.14, 3],
			[42, 42],
			[true, 1],
			[false, 0],
			[{}, {}],
			[[], []],
			[1738213389080, 1738213389080],
			[1738213389080.5554, 1738213389080],
			["1738213389080", 1738213389080],
			["1738213389080.555", 1738213389080],
		];
		for (const [input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.Intersect", () => {
	it("converts each member of an intersection in order", () => {
		const xObj = Type.Object({ x: Type.Number() });
		const yObj = Type.Object({ y: Type.Number() });
		const cases: readonly [object, unknown, unknown][] = [
			[Type.Intersect([xObj, yObj]), { x: "1", y: "2" }, { x: 1, y: 2 }],
			[Type.Intersect([Type.Number(), xObj, yObj]), { x: "1", y: "2" }, { x: 1, y: 2 }],
			[Type.Intersect([xObj, yObj, Type.Number()]), { x: "3", y: "4" }, { x: 3, y: 4 }],
			// Differs from TypeBox: allOf converts with each member in turn; TypeBox first merges an intersection into one object and drops the number.
			[Type.Intersect([Type.Number(), xObj, yObj]), "123", 123],
		];
		for (const [schema, input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.Literal", () => {
	it("converts values matching string, number, boolean, and bigint literals", () => {
		const cases: readonly [string | number | boolean | bigint, unknown, unknown][] = [
			["1", 1, "1"],
			["1", 2, 2],
			["true", true, "true"],
			[3.14, "3.14", 3.14],
			[3.14, "3.15", "3.15"],
			[1, true, 1],
			[0, false, 0],
			[2, true, true],
			[true, 3.14, 3.14],
			[true, 1, true],
			[true, "true", true],
			[false, "false", false],
			[true, "1", true],
			[false, "0", false],
			[false, "2", "2"],
			[100n, 100n, 100n],
			[100n, 100, 100n],
			[1n, "true", 1n],
			[0n, "false", 0n],
			[1n, "1", 1n],
			[0n, "0", 0n],
			[100n, "2", "2"],
		];
		for (const [literal, input, expected] of cases) {
			expect(convert(Type.Literal(literal), input)).toEqual(expected);
		}
	});
});

describe("Value.Convert.Never", () => {
	it("leaves values unchanged", () => {
		const schema = Type.Never();
		for (const value of [true, 42, "true"]) expect(convert(schema, value)).toEqual(value);
	});
});

describe("Value.Convert.Null", () => {
	it("converts null-like values and leaves others unchanged", () => {
		const schema = Type.Null();
		const cases: readonly [unknown, unknown][] = [
			["null", null],
			["NULL", null],
			["nil", "nil"],
			["undefined", null],
			["hello", "hello"],
			["", null],
			[null, null],
			[undefined, null],
			[0, null],
			[1, 1],
			[false, null],
			[true, true],
			[0n, null],
			[1n, 1n],
		];
		for (const [input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.Number", () => {
	it("converts numeric values and leaves out-of-range or non-numeric inputs unchanged", () => {
		const schema = Type.Number();
		const huge = 10000000000000000000000000000000000000000000000000000n;
		const cases: readonly [unknown, unknown][] = [
			["3.14", 3.14],
			["42", 42],
			["-0", -0],
			["-100", -100],
			["hello", "hello"],
			["false", 0],
			["true", 1],
			["123", 123],
			["123.456", 123.456],
			["123n", 123],
			["90071992547409910n", "90071992547409910n"],
			[3.14, 3.14],
			[42, 42],
			[true, 1],
			[false, 0],
			[0n, 0],
			[huge, huge],
			[null, 0],
			[undefined, 0],
			[{}, {}],
			[[], []],
		];
		for (const [input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.Object", () => {
	// Includes optional-undefined cases from https://github.com/sinclairzx81/typebox/issues/1336#issuecomment-3312808962.
	it("converts declared, additional, and optional properties", () => {
		const optionalNumber = Type.Object({ x: Type.Optional(Type.Number()) });
		const cases: readonly [object, unknown, unknown][] = [
			[
				Type.Object({ x: Type.Number(), y: Type.Boolean(), z: Type.Boolean() }),
				{ x: "42", y: "true", z: "hello" },
				{ x: 42, y: true, z: "hello" },
			],
			[
				Type.Object({ x: Type.Number(), y: Type.Boolean() }),
				{ x: "42", y: "true", z: "hello" },
				{ x: 42, y: true, z: "hello" },
			],
			[Type.Object({ x: Type.Number() }), {}, {}],
			[
				Type.Object({ x: Type.Number() }, { additionalProperties: Type.Null() }),
				{ x: "1", y: 0 },
				{ x: 1, y: null },
			],
			[optionalNumber, { x: 1 }, { x: 1 }],
			[optionalNumber, { x: "1" }, { x: 1 }],
			[optionalNumber, { x: undefined }, { x: undefined }],
		];
		for (const [schema, input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.Record", () => {
	// Includes https://github.com/sinclairzx81/typebox/issues/930 union orderings.
	it("converts record entries, unions with null, and additionalProperties", () => {
		const nullFirst = Type.Union([Type.Null(), Type.Record(Type.Number(), Type.Any())]);
		const recordFirst = Type.Union([Type.Record(Type.Number(), Type.Any()), Type.Null()]);
		const cases: readonly [object, unknown, unknown][] = [
			[Type.Record(Type.String(), Type.Number()), { x: "42", y: "24", z: "hello" }, { x: 42, y: 24, z: "hello" }],
			[nullFirst, {}, {}],
			[recordFirst, {}, {}],
			[nullFirst, null, null],
			[recordFirst, null, null],
			[nullFirst, "NULL", null],
			[recordFirst, "NULL", null],
			[
				Type.Record(Type.Number(), Type.Number(), { additionalProperties: Type.Null() }),
				{ "0": "1", x: 0 },
				{ "0": 1, x: null },
			],
		];
		for (const [schema, input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.String", () => {
	it("converts scalar values to strings and leaves containers unchanged", () => {
		const schema = Type.String();
		const cases: readonly [unknown, unknown][] = [
			[3.14, "3.14"],
			[3, "3"],
			[42, "42"],
			[true, "true"],
			[false, "false"],
			[12345n, "12345"],
			["hello", "hello"],
			[{}, {}],
			[[], []],
			[null, "null"],
			[undefined, ""],
		];
		for (const [input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.TemplateLiteral", () => {
	// Differs from TypeBox: a template literal is a string with a pattern in JSON Schema; TypeBox converts a finite one as a union of literals.
	it("converts values to strings using string pattern semantics", () => {
		const finite = Type.TemplateLiteral([Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)])]);
		for (const [input, expected] of [
			[1, "1"],
			[2, "2"],
			[3, "3"],
			[4, "4"],
		] as const) {
			expect(convert(finite, input)).toEqual(expected);
		}
		// https://github.com/sinclairzx81/typebox/issues/1510
		const pattern = Type.Object({
			test: Type.TemplateLiteral([
				Type.Number(),
				Type.Union([Type.Literal("a"), Type.Literal("b"), Type.Literal("c")]),
			]),
		});
		expect(convert(pattern, { test: "123b" })).toEqual({ test: "123b" });
	});
});

describe("Value.Convert.Tuple", () => {
	it("converts tuple slots in place without wrapping non-arrays", () => {
		const schema = Type.Tuple([Type.Number(), Type.Number()]);
		const cases: readonly [unknown, unknown][] = [
			[
				["1", "true"],
				[1, 1],
			],
			[["1"], [1]],
			[
				["1", "2", "3"],
				[1, 2, "3"],
			],
			["not an array", "not an array"],
			[42, 42],
			[null, null],
			[
				{ 0: "1", 1: "2" },
				{ 0: "1", 1: "2" },
			],
		];
		for (const [input, expected] of cases) expect(convert(schema, input)).toEqual(expected);
	});
});

describe("Value.Convert.Union", () => {
	it("converts union properties by first matching branch", () => {
		const numberOrNull = Type.Object({ x: Type.Union([Type.Number(), Type.Null()]) });
		expect(convert(numberOrNull, { x: "42" })).toEqual({ x: 42 });
		expect(convert(numberOrNull, { x: "null" })).toEqual({ x: null });
		expect(convert(numberOrNull, { x: "hello" })).toEqual({ x: "hello" });

		const boolOrNumber = Type.Object({ x: Type.Union([Type.Boolean(), Type.Number()]) });
		expect(convert(boolOrNumber, { x: "1" })).toEqual({ x: true });
	});

	// https://github.com/sinclairzx81/typebox/issues/787
	it("converts intersected unions on the first matching branch", () => {
		const schema = Type.Intersect([
			Type.Union([Type.Object({ a: Type.Number() }), Type.Object({ b: Type.Number() })]),
			Type.Object({ c: Type.Number() }),
		]);
		expect(convert(schema, { a: "1", c: "2" })).toEqual({ a: 1, c: 2 });
		expect(convert(schema, { b: "1", c: "2" })).toEqual({ b: 1, c: 2 });
		expect(convert(schema, { a: "1", b: "2", c: "3" })).toEqual({ a: 1, b: "2", c: 3 });
	});

	// https://github.com/sinclairzx81/typebox/issues/1295
	it("guards against array conversion in Object and Record unions", () => {
		const objectUnion = Type.Union([
			Type.Object({ type: Type.Literal("A"), values: Type.Union([Type.String(), Type.Number()]) }),
			Type.Object({ type: Type.Literal("B"), values: Type.String() }),
		]);
		const recordUnion = Type.Union([
			Type.Record(Type.String({ pattern: "^values$" }), Type.Union([Type.String(), Type.Number()])),
			Type.Record(Type.String({ pattern: "^type$" }), Type.Union([Type.String(), Type.Number()])),
		]);
		const input = [{ type: "A", values: 1 }];
		expect(convert(objectUnion, input)).toEqual(input);
		expect(convert(recordUnion, input)).toEqual(input);
	});
});
