// compile(schema, { coerce: true }): coerce() and parse(), passes 2 & 3 (TypeBox conversion rules and primitive
// coercion by type), pass conflict priority, recursive schemas, and member keywords.
// Pass 1 optional-null dropping and $ref dropped-null repair live in coerce-nulls.test.ts.

import Type from "typebox";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { formats } from "../src/formats/index.ts";
import { arr, compile, num, obj, opt, str, type ValidationError, type Validator } from "../src/index.ts";

afterEach(() => vi.unstubAllGlobals());

function coerce(schema: object, value: unknown): unknown {
	return compile(schema, { formats, coerce: true }).coerce(value);
}

/** The coerced `value` property of `{ value }` under an object schema with one required property `value`. */
function coerceValue(schema: unknown, value: unknown): unknown {
	const root = { type: "object", properties: { value: schema }, required: ["value"] };
	return (coerce(root, { value }) as { value: unknown }).value;
}

describe("compile options", () => {
	it("adds coerce and parse only with coerce: true", () => {
		const plain = compile(obj({ n: num() }));
		expectTypeOf(plain).toEqualTypeOf<Validator<{ n: number }>>();
		expect("coerce" in plain).toBe(false);
		expect("parse" in plain).toBe(false);
		const coercing = compile(obj({ n: num() }), { coerce: true });
		expectTypeOf(coercing.parse).returns.toEqualTypeOf<
			| { readonly ok: true; readonly value: { n: number } }
			| { readonly ok: false; readonly errors: ValidationError[] }
		>();
		expect(coercing.check({ n: 1 })).toBe(true);
	});
});

describe("coerce", () => {
	it("never modifies the value", () => {
		const value = { count: "42", tags: "a" };
		const schema = obj({ count: num(), tags: arr(str()) });
		expect(coerce(schema, value)).toEqual({ count: 42, tags: ["a"] });
		expect(value).toEqual({ count: "42", tags: "a" });
	});

	it("returns the value itself when nothing changes", () => {
		const value = { a: { b: [1, 2] }, c: "x" };
		const schema = obj({ a: obj({ b: arr(num()) }), c: str() });
		expect(coerce(schema, value)).toBe(value);
	});

	it("copies only the changed paths", () => {
		const unchanged = { b: [1, 2] };
		const value = { a: unchanged, c: { d: "1" } };
		const schema = obj({ a: obj({ b: arr(num()) }), c: obj({ d: num() }) });
		const coerced = coerce(schema, value) as typeof value;
		expect(coerced).toEqual({ a: { b: [1, 2] }, c: { d: 1 } });
		expect(coerced).not.toBe(value);
		expect(coerced.a).toBe(unchanged);
		expect(value.c).toEqual({ d: "1" });
	});

	it("works on frozen schemas", () => {
		const schema = Object.freeze({
			type: "object",
			properties: Object.freeze({ n: Object.freeze({ type: "integer" }) }),
		});
		expect(coerce(schema, { n: "7" })).toEqual({ n: 7 });
	});

	it("still coerces when the Function constructor is unavailable", () => {
		vi.stubGlobal("Function", () => {
			throw new EvalError("Code generation from strings disallowed for this context");
		});
		expect(coerce(obj({ count: num() }), { count: "42" })).toEqual({ count: 42 });
	});

	it("leaves values it cannot coerce for the check to report", () => {
		const validator = compile(obj({ count: num() }), { coerce: true });
		const coerced = validator.coerce({ count: "many" });
		expect(coerced).toEqual({ count: "many" });
		expect(validator.check(coerced)).toBe(false);
	});
});

describe("parse", () => {
	it("returns the coerced value when it is valid", () => {
		const validator = compile(obj({ count: num(), tags: arr(str()) }), { coerce: true });
		const result = validator.parse({ count: "42", tags: "a" });
		expect(result).toEqual({ ok: true, value: { count: 42, tags: ["a"] } });
		if (result.ok) expectTypeOf(result.value).toEqualTypeOf<{ count: number; tags: string[] }>();
	});

	it("returns the errors of the coerced value when it is invalid", () => {
		const validator = compile(obj({ count: num(), name: str() }), { coerce: true });
		expect(validator.parse({ count: "many", name: 7 })).toEqual({
			ok: false,
			errors: [{ path: "/count", keyword: "type", message: "expected number, got string" }],
		});
	});
});

describe("validate", () => {
	it("checks without coercing, with or without the coerce option", () => {
		const schema = obj({ count: num(), tags: arr(str()) });
		const value = { count: 42, tags: ["a"] };
		for (const validator of [compile(schema), compile(schema, { coerce: true })]) {
			const result = validator.validate(value);
			expect(result).toEqual({ ok: true, value });
			if (result.ok) {
				expect(result.value).toBe(value);
				expectTypeOf(result.value).toEqualTypeOf<{ count: number; tags: string[] }>();
			}
			// parse() would turn "42" into 42 and "a" into ["a"]; validate() reports both.
			expect(validator.validate({ count: "42", tags: "a" })).toEqual({
				ok: false,
				errors: [
					{ path: "/count", keyword: "type", message: "expected number, got string" },
					{ path: "/tags", keyword: "type", message: "expected array, got string" },
				],
			});
		}
	});
});

describe("bigint and undefined, as TypeBox's Value.Convert", () => {
	it("converts to a bigint like TypeBox's TryBigInt", () => {
		const schema = Type.Object({ n: Type.BigInt({ minimum: 0n }) });
		expect(compile(schema, { coerce: true }).parse({ n: "42" })).toEqual({ ok: true, value: { n: 42n } });
		for (const [input, expected] of [
			["12n", 12n],
			["12.9", 12n],
			[3.7, 3n],
			[true, 1n],
			["x", "x"],
		] as const) {
			expect(coerceValue(Type.BigInt(), input)).toBe(expected);
		}
	});

	it("converts to undefined like TypeBox's TryUndefined", () => {
		for (const value of [null, 0, 0n, false, "", "0", "null", "undefined"]) {
			expect(coerceValue(Type.Undefined(), value)).toBeUndefined();
		}
		expect(coerceValue(Type.Undefined(), "x")).toBe("x");
	});
});

describe("pass 2: TypeBox's conversion rules on JSON Schema", () => {
	it("converts primitives by type", () => {
		const cases: readonly [object, unknown, unknown][] = [
			[{ type: "number" }, "42", 42],
			[{ type: "number" }, "", 0],
			[{ type: "number" }, "true", 1],
			[{ type: "integer" }, "3.5", 3],
			[{ type: "integer" }, 1.5, 1],
			[{ type: "boolean" }, "1", true],
			[{ type: "boolean" }, "FALSE", false],
			[{ type: "null" }, "null", null],
			[{ type: "string" }, 42, "42"],
		];
		for (const [schema, input, expected] of cases) expect(coerceValue(schema, input)).toBe(expected);
	});

	it("wraps a single value into an array and converts the items", () => {
		expect(coerceValue({ type: "array", items: { type: "number" } }, "1")).toEqual([1]);
		expect(coerceValue({ type: "array", items: { type: "string" } }, null)).toEqual(["null"]);
	});

	it("converts tuple items in place and never wraps for a tuple", () => {
		const tuple = { type: "array", prefixItems: [{ type: "number" }, { type: "boolean" }], items: false };
		expect(coerceValue(tuple, ["1", "true"])).toEqual([1, true]);
		expect(coerceValue(tuple, "1")).toBe("1");
	});

	it("converts const and enum values only when the result is a member", () => {
		expect(coerceValue({ const: 1 }, "1")).toBe(1);
		expect(coerceValue({ const: 1 }, "2")).toBe("2");
		expect(coerceValue({ enum: [1, 2, "hello"] }, "2")).toBe(2);
		expect(coerceValue({ enum: [1, 2, "hello"] }, "world")).toBe("world");
	});

	it("keeps a value one union branch accepts, else takes the first branch whose conversion the union accepts", () => {
		const union = { anyOf: [{ type: "number" }, { type: "null" }] };
		expect(coerceValue(union, null)).toBe(null);
		expect(coerceValue(union, "42")).toBe(42);
		expect(coerceValue(union, "null")).toBe(null);
		expect(coerceValue({ oneOf: [{ type: "boolean" }, { type: "number" }] }, "1")).toBe(true);
	});

	it("converts allOf with each member in turn", () => {
		const schema = { allOf: [obj({ a: num() }, { open: true }), obj({ b: { type: "boolean" } }, { open: true })] };
		expect(coerce(schema, { a: "1", b: "true" })).toEqual({ a: 1, b: true });
	});

	it("follows $ref", () => {
		const schema = {
			type: "object",
			properties: { item: { $ref: "#/$defs/item" } },
			$defs: { item: { type: "object", properties: { id: { type: "integer" } } } },
		};
		expect(coerce(schema, { item: { id: "7" } })).toEqual({ item: { id: 7 } });
	});

	it("follows a relative $ref from the root $id on the first call of a schema with $dynamicRef", () => {
		const schema = {
			$id: "https://example.com/root.json",
			$dynamicAnchor: "node",
			type: "object",
			properties: { count: { $ref: "defs/n.json" }, children: { type: "array", items: { $dynamicRef: "#node" } } },
		};
		const options = { coerce: true, schemas: { "https://example.com/defs/n.json": { type: "integer" } } } as const;
		expect(compile(schema, options).coerce({ count: "2" })).toEqual({ count: 2 });
		const validator = compile(schema, options);
		expect(validator.parse({ count: "2" })).toEqual({ ok: true, value: { count: 2 } });
		expect(validator.parse({ count: "2" })).toEqual({ ok: true, value: { count: 2 } });
	});

	it("converts patternProperties and additionalProperties", () => {
		const schema = {
			type: "object",
			properties: { a: { type: "number" } },
			patternProperties: { "^n_": { type: "number" } },
			additionalProperties: { type: "boolean" },
		};
		expect(coerce(schema, { a: "1", n_x: "2", other: "true" })).toEqual({ a: 1, n_x: 2, other: true });
	});
});

describe("pass 3: primitive coercion by type", () => {
	it("coerces like Ajv's coerceTypes", () => {
		const cases: Array<[unknown, unknown, unknown]> = [
			[{ type: "number" }, true, 1],
			[{ type: "number" }, null, 0],
			[{ type: "integer" }, "42", 42],
			[{ type: "boolean" }, "true", true],
			[{ type: "boolean" }, 0, false],
			[{ type: "string" }, true, "true"],
			[{ type: "null" }, "", null],
			[{ type: "null" }, 0, null],
			[{ type: "null" }, false, null],
		];
		for (const [schema, input, expected] of cases) expect(coerceValue(schema, input)).toEqual(expected);
	});

	it("leaves a value that matches one of a type array's types, else takes the first coercible type", () => {
		expect(coerceValue({ type: ["number", "string"] }, "1")).toBe("1");
		expect(coerceValue({ type: ["boolean", "number"] }, "1")).toBe(1);
		expect(coerceValue({ type: ["integer", "null"] }, "5")).toBe(5);
	});

	it("accepts null for nullable array schemas with items", () => {
		expect(coerceValue({ type: ["array", "null"], items: { type: "string" } }, null)).toBe(null);
	});

	it("coerces nullable unions when the value matches no branch", () => {
		expect(coerceValue({ anyOf: [{ type: "number" }, { type: "null" }] }, "42")).toBe(42);
		expect(coerceValue({ oneOf: [{ type: "number" }, { type: "null" }] }, null)).toBe(null);
	});

	it("resolves $ref and recurses into typeless object and array schemas", () => {
		const filterRef = {
			$defs: {
				Filter: {
					properties: {
						limit: { type: ["integer", "null"] },
						tags: { items: { type: ["integer", "null"] } },
					},
				},
			},
			$ref: "#/$defs/Filter",
		};
		expect(compile(filterRef, { coerce: true }).parse({ limit: "25", tags: ["7", null] })).toEqual({
			ok: true,
			value: { limit: 25, tags: [7, null] },
		});
	});

	it("terminates on cyclic $ref schemas in pass 1 and pass 3", () => {
		const recursiveNode = {
			$defs: {
				Node: {
					properties: {
						label: { type: "string" },
						limit: { type: ["integer", "null"] },
						next: { $ref: "#/$defs/Node" },
					},
				},
			},
			$ref: "#/$defs/Node",
		};
		expect(
			compile(recursiveNode, { coerce: true }).parse({
				label: null,
				limit: "10",
				next: { label: null, limit: "20" },
			}),
		).toEqual({
			ok: true,
			value: { limit: 10, next: { limit: 20 } },
		});

		const selfCycle = {
			$defs: { Loop: { $ref: "#/$defs/Loop" } },
			$ref: "#/$defs/Loop",
		};
		expect(compile(selfCycle, { coerce: true }).coerce({ a: null })).toEqual({ a: null });
	});

	it("leaves values no rule coerces", () => {
		const validator = compile(
			{ type: "object", properties: { value: { type: "integer" } }, required: ["value"] },
			{ coerce: true },
		);
		for (const input of ["abc", "4x", {}, ["1", "2"]]) {
			const coerced = validator.coerce({ value: input });
			expect(validator.check(coerced)).toBe(false);
		}
	});
});

describe("where the passes conflict, pass 1 beats pass 2 and pass 2 beats pass 3", () => {
	it.each([
		["turns null into 'null' for a required string", { type: "string" }, null, "null"],
		["turns '' into 0 for a number", { type: "number" }, "", 0],
		["turns '0' into false for a boolean", { type: "boolean" }, "0", false],
		["truncates '42.1' for an integer", { type: "integer" }, "42.1", 42],
	] as const)("%s", (_label, schema, input, expected) => {
		expect(coerceValue(schema, input)).toBe(expected);
	});

	it("drops an optional null before converting it (pass 2 alone would give 'null')", () => {
		expect(coerce(obj({ name: opt(str()) }), { name: null })).toEqual({});
	});
});

describe("recursive schemas", () => {
	const tree = {
		type: "object",
		properties: { t: { $ref: "#/$defs/Tree" } },
		$defs: { Tree: { anyOf: [{ type: "string" }, { type: "array", items: { $ref: "#/$defs/Tree" } }] } },
	};
	const json = {
		type: "object",
		properties: { data: { $ref: "#/$defs/Json" } },
		required: ["data"],
		$defs: {
			Json: {
				anyOf: [
					{ type: "string" },
					{ type: "number" },
					{ type: "boolean" },
					{ type: "array", items: { $ref: "#/$defs/Json" } },
					{ type: "object", additionalProperties: { $ref: "#/$defs/Json" } },
				],
			},
		},
	};

	it("convert through a recursive union by its first accepting branch", () => {
		const validator = compile(tree, { coerce: true });
		expect(validator.parse({ t: ["a", ["b"]] })).toEqual({ ok: true, value: { t: ["a", ["b"]] } });
		expect(validator.parse({ t: 5 })).toEqual({ ok: true, value: { t: "5" } });
		expect(validator.parse({ t: [5] })).toEqual({ ok: true, value: { t: ["5"] } });
		expect(compile(json, { coerce: true }).parse({ data: { a: [1, null] } })).toEqual({
			ok: true,
			value: { data: { a: [1, "null"] } },
		});
	});

	it("leave a value a recursive schema cannot convert as it is, for the check to report", () => {
		const validator = compile(tree, { coerce: true });
		const result = validator.parse({ t: {} });
		expect(result.ok).toBe(false);
		expect(validator.coerce({ t: { a: 1 } })).toEqual({ t: { a: 1 } });
	});

	it("convert a scalar-or-array schema that refers to itself", () => {
		const schema = {
			type: "object",
			properties: {
				value: { anyOf: [{ type: "number" }, { type: "array", items: { $ref: "#/properties/value" } }] },
			},
			required: ["value"],
		};
		const validator = compile(schema, { coerce: true });
		expect(validator.parse({ value: "42" })).toEqual({ ok: true, value: { value: 42 } });
		expect(validator.parse({ value: ["1", ["2"]] })).toEqual({ ok: true, value: { value: [1, [2]] } });
		expect(validator.parse({ value: {} }).ok).toBe(false);
	});

	it("stop at a schema that cycles through shared JS objects instead of $ref", () => {
		const node: { anyOf: unknown[] } = { anyOf: [{ type: "number" }] };
		node.anyOf.push({ type: "array", items: node });
		const validator = compile(node, { coerce: true });
		expect(validator.parse("42")).toEqual({ ok: true, value: 42 });
		expect(validator.parse(["1", ["2"]])).toEqual({ ok: true, value: [1, [2]] });
		expect(validator.parse({}).ok).toBe(false);
	});

	it("reset the re-entry state between calls and leave the input unchanged", () => {
		const validator = compile(
			{ anyOf: [{ type: "number" }, { type: "array", items: { $ref: "#" } }] },
			{ coerce: true },
		);
		for (let i = 0; i < 20; i++) {
			expect(validator.parse({}).ok).toBe(false);
			expect(validator.parse("42")).toEqual({ ok: true, value: 42 });
			const input = [1, "2", ["3"]];
			expect(validator.parse(input)).toEqual({ ok: true, value: [1, 2, [3]] });
			expect(input).toEqual([1, "2", ["3"]]);
		}
	});

	it("convert and explain a deep value that every branch of a recursive union rejects, in linear time", () => {
		// Each object branch converts and explains every child: without memoizing per call this is 2^depth work.
		const S = {
			anyOf: [
				{ type: "object", additionalProperties: { $ref: "#/$defs/S" }, required: ["a"] },
				{ type: "object", additionalProperties: { $ref: "#/$defs/S" }, required: ["b"] },
			],
		};
		const validator = compile(
			{ type: "object", properties: { s: { $ref: "#/$defs/S" } }, $defs: { S } },
			{ coerce: true },
		);
		let value: unknown = { x: 1 };
		for (let i = 0; i < 40; i++) value = { c: value };
		const result = validator.parse({ s: value });
		expect(result.ok).toBe(false);
		const missing = Array.from({ length: 41 }, (_, i) => ({
			path: `/s${"/c".repeat(i)}/a`,
			keyword: "required",
			message: "missing",
		}));
		const leaf = { path: `/s${"/c".repeat(40)}/x`, keyword: "type", message: "expected object, got integer" };
		expect(result).toEqual({ ok: false, errors: [...missing, leaf] });
	});

	it("convert a TypeBox Cyclic union", () => {
		const Tree = Type.Cyclic({ Tree: Type.Union([Type.String(), Type.Array(Type.Ref("Tree"))]) }, "Tree");
		const validator = compile(Type.Object({ t: Tree }), { coerce: true });
		expect(validator.parse({ t: [5] })).toEqual({ ok: true, value: { t: ["5"] } });
		expect(validator.parse({ t: { a: 1 } }).ok).toBe(false);
	});
});

describe("member keywords across the passes", () => {
	it("keep a pattern-matched property from additionalProperties in every pass", () => {
		const record = Type.Record(Type.String(), Type.Number(), { additionalProperties: Type.String() });
		expect(compile(record, { coerce: true }).parse({ n1: "1" })).toEqual({ ok: true, value: { n1: 1 } });
		const plain = {
			type: "object",
			patternProperties: { "^n_": { type: ["integer", "null"] } },
			additionalProperties: { type: "string" },
		};
		expect(coerce(plain, { n_a: "5", other: 7 })).toEqual({ n_a: 5, other: "7" });
	});

	it("coerce tuple items by type in pass 3", () => {
		const schema = { type: "array", prefixItems: [{ type: ["integer", "null"] }, { type: ["boolean", "null"] }] };
		expect(coerce(schema, ["5", "true"])).toEqual([5, true]);
	});

	it("convert the properties a union node declares besides its branches", () => {
		const schema = {
			type: "object",
			properties: { a: { type: "integer" }, b: { type: "integer" } },
			anyOf: [{ required: ["a"] }, { required: ["b"] }],
		};
		expect(compile(schema, { coerce: true }).parse({ a: "3.5" })).toEqual({ ok: true, value: { a: 3 } });
	});

	it.each(["anyOf", "oneOf"] as const)("check %s candidates after the node's own properties convert", (keyword) => {
		const schema = {
			type: "object",
			[keyword]: [
				{ type: "object", properties: { a: { type: "array", items: { type: "integer" } } }, required: ["a"] },
				{ type: "object", properties: { b: { type: "boolean" } }, required: ["b"] },
			],
			properties: { c: { type: "integer" } },
			required: ["c"],
		};
		const input = { a: "3", c: "2" };
		expect(compile(schema, { coerce: true }).parse(input)).toEqual({ ok: true, value: { a: [3], c: 2 } });
		expect(input).toEqual({ a: "3", c: "2" });
	});
});
