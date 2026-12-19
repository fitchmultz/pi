// compile(schema, { coerce: true }): coerce() and parse(), the three coercion passes (optional nulls, TypeBox's
// conversion rules, primitive coercion by type), their order where they conflict, and the guarantees around them.
// Ports pi-ai's tool argument coercion tests.

import Type from "typebox";
import { describe, expect, expectTypeOf, it } from "vitest";
import { formats } from "../src/formats/index.ts";
import {
	arr,
	compile,
	int,
	map,
	nullable,
	num,
	obj,
	opt,
	str,
	tuple,
	type ValidationError,
	type Validator,
} from "../src/index.ts";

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
		const original = globalThis.Function;
		globalThis.Function = (() => {
			throw new EvalError("Code generation from strings disallowed for this context");
		}) as unknown as FunctionConstructor;
		try {
			expect(coerce(obj({ count: num() }), { count: "42" })).toEqual({ count: 42 });
		} finally {
			globalThis.Function = original;
		}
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
		expect(coerceValue(Type.BigInt(), "12n")).toBe(12n);
		expect(coerceValue(Type.BigInt(), "12.9")).toBe(12n);
		expect(coerceValue(Type.BigInt(), 3.7)).toBe(3n);
		expect(coerceValue(Type.BigInt(), true)).toBe(1n);
		expect(coerceValue(Type.BigInt(), "x")).toBe("x");
	});

	it("converts to undefined like TypeBox's TryUndefined", () => {
		for (const value of [null, 0, 0n, false, "", "0", "null", "undefined"]) {
			expect(coerceValue(Type.Undefined(), value)).toBeUndefined();
		}
		expect(coerceValue(Type.Undefined(), "x")).toBe("x");
	});
});

describe("pass 1: optional nulls", () => {
	it("drops null in optional non-nullable properties, also nested", () => {
		const schema = obj(
			{
				path: str(),
				offset: opt(num()),
				nullable: opt(nullable(str())),
				metadata: obj({ enabled: opt({ type: "boolean" }) }),
			},
			{ open: true },
		);
		expect(coerce(schema, { path: "file.txt", offset: null, nullable: null, metadata: { enabled: null } })).toEqual({
			path: "file.txt",
			nullable: null,
			metadata: {},
		});
	});

	it("keeps a null whose property is a $ref (the reference may allow it)", () => {
		const schema = {
			type: "object",
			properties: { value: { $ref: "#/$defs/value" } },
			$defs: { value: { anyOf: [{ type: "number" }, { type: "null" }] } },
		};
		expect(coerce(schema, { value: null })).toEqual({ value: null });
	});

	it("drops null on optional $ref properties whose target rejects null, including nested $ref objects", () => {
		const schema = {
			type: "object",
			properties: {
				label: { $ref: "#/$defs/Label" },
				filter: { $ref: "#/$defs/Filter" },
			},
			$defs: {
				Label: { type: "string" },
				Filter: {
					properties: {
						label: { $ref: "#/$defs/Label" },
						keepNull: { $ref: "#/$defs/NullableLabel" },
					},
				},
				NullableLabel: { type: ["string", "null"] },
			},
		};
		expect(compile(schema, { coerce: true }).parse({ label: null, filter: { label: null, keepNull: null } })).toEqual(
			{
				ok: true,
				value: { filter: { keepNull: null } },
			},
		);
	});

	it("walks array items", () => {
		const schema = { type: "array", items: obj({ a: str(), b: opt(int()) }) };
		expect(coerce(schema, [{ a: "x", b: null }])).toEqual([{ a: "x" }]);
	});

	it.each(["anyOf", "oneOf"])(
		"drops them in a %s branch instead of converting them, keeping a nullable branch's",
		(keyword) => {
			const union = { [keyword]: [obj({ value: opt(str()) }), { type: "null" }] };
			expect(coerceValue(union, { value: null })).toEqual({});
			expect(coerceValue(union, null)).toBeNull();
			const nullableBranch = { [keyword]: [obj({ value: opt(nullable(str())) }), { type: "null" }] };
			expect(coerceValue(nullableBranch, { value: null })).toEqual({ value: null });
		},
	);

	it("keeps a branch null when dropping it would fail the enclosing oneOf", () => {
		const schema = {
			oneOf: [
				{ type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
				{ type: "object", properties: { b: { type: "number" } }, additionalProperties: false },
			],
		};
		expect(compile(schema, { coerce: true }).parse({ a: null, b: "5" })).toEqual({
			ok: true,
			value: { a: "null", b: 5 },
		});
	});

	it("respects combined anyOf and oneOf constraints when dropping branch nulls", () => {
		const guarded = {
			anyOf: [{ type: "object", properties: { a: { type: "string" }, b: { type: "number" } } }],
			oneOf: [
				{ type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
				{ type: "object", properties: { b: { type: "number" } }, additionalProperties: false },
			],
		};
		expect(compile(guarded, { coerce: true }).parse({ a: null, b: "5" })).toEqual({
			ok: true,
			value: { a: "null", b: 5 },
		});

		const combined = {
			anyOf: [{ type: "object", properties: { tag: { const: "x" } }, required: ["tag"] }],
			oneOf: [
				{ type: "object", properties: { a: { type: "string" } } },
				{ type: "object", properties: { b: { type: "number" } }, required: ["b"] },
			],
		};
		expect(compile(combined, { coerce: true }).parse({ tag: "x", a: null })).toEqual({
			ok: true,
			value: { tag: "x" },
		});
	});

	it("drops branch nulls when sibling union properties also need conversion", () => {
		const schema = {
			type: "object",
			oneOf: [
				{ type: "object", properties: { a: { type: "string" } } },
				{ type: "object", properties: { b: { type: "boolean" } }, required: ["b"] },
			],
			properties: { c: { type: "integer" } },
			required: ["c"],
		};
		expect(compile(schema, { coerce: true }).parse({ a: null, c: "2" })).toEqual({
			ok: true,
			value: { c: 2 },
		});
	});

	it("drops branch nulls when enclosing allOf requires coerced sibling properties", () => {
		const schema = {
			allOf: [
				{
					type: "object",
					properties: { c: { type: "integer" } },
					required: ["c"],
					additionalProperties: false,
				},
			],
			oneOf: [
				{ type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
				{ type: "object", properties: { b: { type: "boolean" } }, required: ["b"] },
			],
		};
		expect(compile(schema, { coerce: true }).parse({ a: null, c: "2" })).toEqual({
			ok: true,
			value: { c: 2 },
		});
	});

	it("does not let an earlier non-matching union branch prevent a later branch from dropping optional null", () => {
		for (const keyword of ["oneOf", "anyOf"] as const) {
			const validator = compile(
				{
					[keyword]: [
						{ type: "object", properties: { b: { type: "boolean" } }, required: ["b"] },
						{ type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
					],
				},
				{ coerce: true },
			);
			expect(validator.parse({ a: null, x: 1 }), keyword).toEqual({ ok: true, value: { x: 1 } });
		}
	});

	it("probes dropBranchNulls with the real enclosing conversion so viable null drops avoid oneOf conflicts", () => {
		const schema = {
			allOf: [{ type: "object", properties: { c: { type: "integer" } }, required: ["c"] }],
			oneOf: [
				{ type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
				{ type: "object", properties: { a: { type: "integer" } }, required: ["a"] },
				{ type: "object", properties: { a: { type: "string" } } },
			],
		};
		expect(compile(schema, { coerce: true }).parse({ a: null, b: "5", c: "2" })).toEqual({
			ok: true,
			value: { b: "5", c: 2 },
		});
	});

	it("accepts a dropped branch null when another union branch accepts the whole-schema conversion", () => {
		for (const keyword of ["oneOf", "anyOf"] as const) {
			const validator = compile(
				{
					[keyword]: [
						{
							type: "object",
							properties: { a: { type: "string" } },
							required: ["a"],
							additionalProperties: false,
						},
						{ type: "object", properties: { a: { type: "integer" }, c: { type: "object" } } },
					],
				},
				{ coerce: true },
			);
			expect(validator.parse({ a: "5", c: null }), keyword).toEqual({ ok: true, value: { a: "5" } });
		}
	});

	it("clears scratch memo state when pass 1 throws on a reusable validator", () => {
		const schema = {
			type: "object",
			properties: {
				first: { anyOf: [{ $ref: "#/$defs/Item" }, { type: "null" }] },
				second: { type: "string" },
			},
			$defs: {
				Item: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
			},
		};
		const validator = compile(schema, { coerce: true });
		const item = { n: "1" };
		const throwing = {
			first: item,
			get second(): string {
				throw new Error("boom");
			},
		};
		expect(() => validator.parse(throwing)).toThrow("boom");
		item.n = "2";
		expect(validator.parse({ first: item, second: "ok" })).toEqual({
			ok: true,
			value: { first: { n: 2 }, second: "ok" },
		});
	});
});

describe("pass 2: TypeBox's conversion rules on JSON Schema", () => {
	it("converts primitives by type", () => {
		expect(coerceValue({ type: "number" }, "42")).toBe(42);
		expect(coerceValue({ type: "number" }, "")).toBe(0);
		expect(coerceValue({ type: "number" }, "true")).toBe(1);
		expect(coerceValue({ type: "integer" }, "3.5")).toBe(3);
		expect(coerceValue({ type: "integer" }, 1.5)).toBe(1);
		expect(coerceValue({ type: "boolean" }, "1")).toBe(true);
		expect(coerceValue({ type: "boolean" }, "FALSE")).toBe(false);
		expect(coerceValue({ type: "null" }, "null")).toBe(null);
		expect(coerceValue({ type: "string" }, 42)).toBe("42");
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

describe("where the passes conflict, the conversion rules win", () => {
	it("turns null into 'null' for a required string (pass 3 alone would give '')", () => {
		expect(coerceValue({ type: "string" }, null)).toBe("null");
	});

	it("turns '' into 0 for a number (pass 3 leaves an empty string)", () => {
		expect(coerceValue({ type: "number" }, "")).toBe(0);
	});

	it("turns '1' and '0' into booleans (pass 3 takes only 'true', 'false', 1 and 0)", () => {
		expect(coerceValue({ type: "boolean" }, "0")).toBe(false);
	});

	it("truncates '42.1' for an integer (pass 3 rejects it)", () => {
		expect(coerceValue({ type: "integer" }, "42.1")).toBe(42);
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

	it("drop optional nulls inside declared, pattern and additional property values alike", () => {
		const item = obj({ n: opt(int({ minimum: 1 })) });
		const schemas = [
			obj({ entry: item }),
			map(item),
			{ type: "object", patternProperties: { "^entry$": item }, additionalProperties: false },
		];
		for (const schema of schemas) {
			const input = { entry: { n: null } };
			expect(compile(schema, { coerce: true }).parse(input)).toEqual({ ok: true, value: { entry: {} } });
			expect(input).toEqual({ entry: { n: null } });
		}
	});

	it("keep a null under pattern and additional properties: their keys are not optional properties", () => {
		const schema = { type: "object", additionalProperties: { type: ["integer", "null"] } };
		expect(compile(schema, { coerce: true }).parse({ n: null })).toEqual({ ok: true, value: { n: null } });
	});

	it("drop optional nulls in tuple items as in array items", () => {
		const item = obj({ n: opt(int()) });
		expect(compile(arr(item), { coerce: true }).coerce([{ n: null }])).toEqual([{}]);
		expect(compile(tuple([item]), { coerce: true }).coerce([{ n: null }])).toEqual([{}]);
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

	for (const keyword of ["anyOf", "oneOf"]) {
		it(`check ${keyword} candidates after the node's own properties convert`, () => {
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
	}

	it.each([
		{ form: "inline", offset: { type: "integer" } },
		{ form: "$ref", offset: { $ref: "#/$defs/Offset" } },
	])("restores a dropped $form property only when a sibling requires it", ({ offset }) => {
		const schema = {
			type: "object",
			properties: { count: { type: "integer" }, offset, note: { type: "string" } },
			$defs: { Offset: { type: "integer" } },
		};
		const page = compile({ ...schema, dependentRequired: { count: ["offset"] } }, { coerce: true });
		expect(page.parse({ count: 12, offset: null, note: null })).toEqual({
			ok: true,
			value: { count: 12, offset: 0 },
		});
		expect(page.parse({ offset: null, note: null })).toEqual({ ok: true, value: {} });
		const choice = compile(
			{ ...schema, oneOf: [{ required: ["count"] }, { required: ["offset"] }] },
			{ coerce: true },
		);
		expect(choice.parse({ offset: null, note: null })).toEqual({ ok: true, value: { offset: 0 } });
	});

	it("preserves null-to-string conversion on $ref properties needed by sibling union, allOf, minProperties, or dependentRequired constraints", () => {
		const oneOfSibling = compile(
			{
				$ref: "#/$defs/T",
				oneOf: [
					{ properties: { x: { type: "string" } }, required: ["x"] },
					{ properties: { z: { type: "string" } }, required: ["z"] },
				],
				$defs: { T: { type: "object", properties: { x: { type: "string" }, opt: { type: "string" } } } },
			},
			{ coerce: true },
		);
		expect(oneOfSibling.parse({ x: null, opt: null })).toEqual({ ok: true, value: { x: "null" } });

		const allOfSibling = compile(
			{
				$ref: "#/$defs/T",
				allOf: [{ required: ["x"] }],
				$defs: { T: { type: "object", properties: { x: { type: "string" }, opt: { type: "string" } } } },
			},
			{ coerce: true },
		);
		expect(allOfSibling.parse({ x: null, opt: null })).toEqual({ ok: true, value: { x: "null" } });

		const minPropsSibling = compile(
			{
				$ref: "#/$defs/T",
				minProperties: 1,
				$defs: { T: { type: "object", properties: { x: { type: "string" } } } },
			},
			{ coerce: true },
		);
		expect(minPropsSibling.parse({ x: null })).toEqual({ ok: true, value: { x: "null" } });

		const depReqSibling = compile(
			{
				$ref: "#/$defs/T",
				dependentRequired: { y: ["x"] },
				$defs: { T: { type: "object", properties: { x: { type: "string" }, y: { type: "number" } } } },
			},
			{ coerce: true },
		);
		expect(depReqSibling.parse({ x: null, y: 1 })).toEqual({ ok: true, value: { x: "null", y: 1 } });

		// Target-level constraints inside $defs.T (bare $ref wrapper with description)
		const targetOneOf = compile(
			{
				$ref: "#/$defs/T",
				description: "tool input",
				$defs: {
					T: {
						type: "object",
						properties: { x: { type: "string" }, opt: { type: "string" } },
						oneOf: [{ required: ["x"] }, { required: ["z"] }],
					},
				},
			},
			{ coerce: true },
		);
		expect(targetOneOf.parse({ x: null, opt: null })).toEqual({ ok: true, value: { x: "null" } });

		const targetMinProps = compile(
			{
				$ref: "#/$defs/T",
				description: "tool input",
				$defs: { T: { type: "object", properties: { x: { type: "string" } }, minProperties: 1 } },
			},
			{ coerce: true },
		);
		expect(targetMinProps.parse({ x: null })).toEqual({ ok: true, value: { x: "null" } });

		const targetDepReq = compile(
			{
				$ref: "#/$defs/T",
				$defs: {
					T: {
						type: "object",
						properties: { x: { type: "string" }, y: { type: "number" }, opt: { type: "string" } },
						dependentRequired: { y: ["x"] },
					},
				},
			},
			{ coerce: true },
		);
		expect(targetDepReq.parse({ x: null, opt: null, y: 1 })).toEqual({ ok: true, value: { x: "null", y: 1 } });

		// Ancestor-level constraint reaching into a child $ref property
		const ancestorDepSchema = compile(
			{
				type: "object",
				properties: { a: { $ref: "#/$defs/A" }, b: { type: "number" } },
				dependentSchemas: { b: { properties: { a: { required: ["x"] } } } },
				$defs: { A: { type: "object", properties: { x: { type: "string" }, opt: { type: "string" } } } },
			},
			{ coerce: true },
		);
		expect(ancestorDepSchema.parse({ a: { x: null, opt: null }, b: 1 })).toEqual({
			ok: true,
			value: { a: { x: "null" }, b: 1 },
		});

		// Linear scaling on wide objects (N=2000 optional null keys + 1 sibling-required key)
		const wideProps: Record<string, unknown> = {};
		const wideInput: Record<string, unknown> = {};
		for (let i = 0; i < 2000; i++) {
			wideProps[`k${i}`] = { type: "string" };
			wideInput[`k${i}`] = null;
		}
		wideProps.z = { type: "string" };
		wideInput.z = null;
		const wideValidator = compile(
			{
				$ref: "#/$defs/T",
				oneOf: [{ required: ["nope"] }, { required: ["z"] }],
				$defs: { T: { type: "object", properties: wideProps } },
			},
			{ coerce: true },
		);
		wideValidator.parse(wideInput);
		const t0 = performance.now();
		expect(wideValidator.parse(wideInput)).toEqual({ ok: true, value: { z: "null" } });
		expect(performance.now() - t0).toBeLessThan(100);

		// Chained constraints inside $ref target + outer dropped null whose kept form fails validation
		const chainedAllOfDepReq = compile(
			{
				type: "object",
				properties: {
					a: { $ref: "#/$defs/T" },
					note: { type: "string", enum: ["ok"] },
				},
				$defs: {
					T: {
						type: "object",
						properties: { x: { type: "string" }, y: { type: "string" }, opt: { type: "string" } },
						allOf: [{ required: ["x"] }],
						dependentRequired: { x: ["y"] },
					},
				},
			},
			{ coerce: true },
		);
		expect(chainedAllOfDepReq.parse({ a: { x: null, y: null, opt: null }, note: null })).toEqual({
			ok: true,
			value: { a: { x: "null", y: "null" } },
		});

		const chainedMinPropsDepSchema = compile(
			{
				type: "object",
				properties: {
					a: { $ref: "#/$defs/T" },
					note: { type: "string", enum: ["ok"] },
				},
				$defs: {
					T: {
						type: "object",
						properties: { x: { type: "string" }, y: { type: "string" } },
						minProperties: 1,
						dependentSchemas: { x: { required: ["y"] } },
					},
				},
			},
			{ coerce: true },
		);
		expect(chainedMinPropsDepSchema.parse({ a: { x: null, y: null }, note: null })).toEqual({
			ok: true,
			value: { a: { x: "null", y: "null" } },
		});

		// Dropped if-condition key and non-monotonic uniqueItems inside $ref with outer dropped null
		const ifConditionRef = compile(
			{
				type: "object",
				properties: {
					a: { $ref: "#/$defs/T" },
					note: { type: "string", enum: ["ok"] },
				},
				$defs: {
					T: JSON.parse(
						'{"type":"object","properties":{"cond":{"type":"string"},"x":{"type":"string"}},"if":{"required":["cond"]},"then":{"required":["x"]},"else":{"required":["z"]}}',
					),
				},
			},
			{ coerce: true },
		);
		expect(ifConditionRef.parse({ a: { cond: null, x: null }, note: null })).toEqual({
			ok: true,
			value: { a: { cond: "null", x: "null" } },
		});

		const uniqueItemsRef = compile(
			{
				type: "object",
				properties: {
					mode: { type: "string" },
					tools: { $ref: "#/$defs/Tools" },
				},
				dependentRequired: { mode: ["fallback"] },
				$defs: {
					Tools: {
						type: "array",
						items: { type: "object", properties: { name: { type: "string" } } },
						uniqueItems: true,
					},
				},
			},
			{ coerce: true },
		);
		expect(uniqueItemsRef.parse({ mode: null, tools: [{}, { name: null }] })).toEqual({
			ok: true,
			value: { tools: [{}, { name: "null" }] },
		});

		// Union blaming a branch whose dropped null is enum-invalid while another branch succeeds
		const rootUnionPoisonedBranch = compile(
			{
				type: "object",
				properties: {
					x: { type: "string", enum: ["ok"] },
					a: { $ref: "#/$defs/T" },
				},
				anyOf: [
					{ allOf: [{ required: ["x"] }], properties: { a: { required: ["cond"] } } },
					{ properties: { a: { required: ["z"] } }, required: ["a"] },
				],
				$defs: {
					T: { type: "object", properties: { cond: { type: "string" }, z: { type: "string" } } },
				},
			},
			{ coerce: true },
		);
		expect(rootUnionPoisonedBranch.parse({ x: null, a: { z: null } })).toEqual({
			ok: true,
			value: { a: { z: "null" } },
		});

		for (const keyword of ["anyOf", "oneOf"] as const) {
			const targetUnionPoisoned = compile(
				{
					type: "object",
					properties: { a: { $ref: "#/$defs/T" } },
					$defs: {
						T: {
							type: "object",
							properties: { x: { type: "string", enum: ["ok"] }, z: { type: "string" } },
							[keyword]: [{ required: ["x"] }, { required: ["z"] }],
						},
					},
				},
				{ coerce: true },
			);
			expect(targetUnionPoisoned.parse({ a: { x: null, z: null } }), keyword).toEqual({
				ok: true,
				value: { a: { z: "null" } },
			});
		}

		// Ancestor if, uniqueItems, and not over $ref-dropped nulls alongside an outer enum-failing dropped null
		const ancestorIf = compile(
			JSON.parse(
				'{"type":"object","properties":{"a":{"$ref":"#/$defs/T"},"note":{"type":"string","enum":["ok"]}},"if":{"properties":{"a":{"required":["cond"]}},"required":["a"]},"then":{"required":["x"]},"else":{"required":["z"]},"$defs":{"T":{"type":"object","properties":{"cond":{"type":"string"}}}}}',
			),
			{ coerce: true },
		);
		expect(ancestorIf.parse({ a: { cond: null }, x: "1", note: null })).toEqual({
			ok: true,
			value: { a: { cond: "null" }, x: "1" },
		});

		const ancestorUniqueItems = compile(
			{
				type: "object",
				properties: {
					mode: { type: "string", enum: ["ok"] },
					tools: { type: "array", items: { $ref: "#/$defs/T" }, uniqueItems: true },
				},
				$defs: { T: { type: "object", properties: { name: { type: "string" } } } },
			},
			{ coerce: true },
		);
		expect(ancestorUniqueItems.parse({ mode: null, tools: [{}, { name: null }] })).toEqual({
			ok: true,
			value: { tools: [{}, { name: "null" }] },
		});

		const ancestorNot = compile(
			{
				type: "object",
				properties: {
					mode: { type: "string", enum: ["ok"] },
					a: { $ref: "#/$defs/T" },
				},
				not: { properties: { a: { maxProperties: 0 } }, required: ["a"] },
				$defs: { T: { type: "object", properties: { cond: { type: "string" } } } },
			},
			{ coerce: true },
		);
		expect(ancestorNot.parse({ mode: null, a: { cond: null } })).toEqual({
			ok: true,
			value: { a: { cond: "null" } },
		});

		// Whole-property null on a bare $ref-typed property needed by sibling or ancestor constraints
		const bareRefPropDepReq = compile(
			{
				type: "object",
				properties: { p: { $ref: "#/$defs/S" }, q: { type: "number" } },
				dependentRequired: { q: ["p"] },
				$defs: { S: { type: "string" } },
			},
			{ coerce: true },
		);
		expect(bareRefPropDepReq.parse({ p: null, q: 1 })).toEqual({ ok: true, value: { p: "null", q: 1 } });
		expect(bareRefPropDepReq.parse({ p: null })).toEqual({ ok: true, value: {} });

		const bareRefPropUnion = compile(
			{
				type: "object",
				properties: { p: { $ref: "#/$defs/S" } },
				anyOf: [{ required: ["p"] }],
				$defs: { S: { type: "string" } },
			},
			{ coerce: true },
		);
		expect(bareRefPropUnion.parse({ p: null })).toEqual({ ok: true, value: { p: "null" } });

		const bareRefPropIf = compile(
			JSON.parse(
				'{"type":"object","properties":{"p":{"$ref":"#/$defs/S"},"note":{"type":"string","enum":["ok"]}},"if":{"required":["p"]},"then":{},"else":{"required":["missing"]},"$defs":{"S":{"type":"string"}}}',
			),
			{ coerce: true },
		);
		expect(bareRefPropIf.parse({ p: null, note: null })).toEqual({ ok: true, value: { p: "null" } });

		// Draft-7 $ref descent repairs ancestor dependencies and root $ref unions
		const draft7Deps = compile(
			{
				type: "object",
				properties: { a: { $ref: "#/definitions/T" }, b: { type: "number" } },
				dependencies: { b: { properties: { a: { required: ["x"] } } } },
				definitions: { T: { type: "object", properties: { x: { type: "string" }, opt: { type: "string" } } } },
			},
			{ draft: "7", coerce: true },
		);
		expect(draft7Deps.parse({ a: { x: null, opt: null }, b: 1 })).toEqual({
			ok: true,
			value: { a: { x: "null" }, b: 1 },
		});

		const draft7RootRefUnion = compile(
			{
				$ref: "#/definitions/T",
				definitions: {
					T: {
						type: "object",
						properties: { x: { type: "string" }, z: { type: "string" } },
						oneOf: [{ required: ["x"] }, { required: ["z"] }],
					},
				},
			},
			{ draft: "7", coerce: true },
		);
		expect(draft7RootRefUnion.parse({ x: null })).toEqual({ ok: true, value: { x: "null" } });

		// Escaped JSON Pointer segments (~1, ~0, and /) round-trip through Explainer and repairDroppedNulls:
		// optional sibling "q~0" stays dropped only when targeted restore of "/a~1b~01" succeeds without falling back to orig.
		const escapedKeyRef = compile(
			{
				type: "object",
				properties: {
					"a/b~1": { $ref: "#/$defs/S" },
					"q~0": { $ref: "#/$defs/S" },
				},
				anyOf: [{ required: ["a/b~1"] }],
				$defs: { S: { type: "string" } },
			},
			{ coerce: true },
		);
		expect(escapedKeyRef.parse({ "a/b~1": null, "q~0": null })).toEqual({
			ok: true,
			value: { "a/b~1": "null" },
		});
	});
});
