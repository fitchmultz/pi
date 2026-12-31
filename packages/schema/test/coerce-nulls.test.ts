// Pass 1 optional-null dropping, union branch null dropping, and dropped-null repair across $ref and sibling constraints.

import { describe, expect, it } from "vitest";
import { formats } from "../src/formats/index.ts";
import { arr, compile, int, type JsonSchema, map, nullable, num, obj, opt, str, tuple } from "../src/index.ts";

function coerce(schema: JsonSchema, value: unknown): unknown {
	return compile(schema, { formats, coerce: true }).coerce(value);
}

function conditional(condition: JsonSchema, whenTrue: JsonSchema, whenFalse: JsonSchema): Record<string, JsonSchema> {
	const entries: Array<readonly [string, JsonSchema]> = [
		["if", condition],
		["then", whenTrue],
		["else", whenFalse],
	];
	return Object.fromEntries(entries);
}

interface RepairCase {
	readonly name: string;
	readonly schema: JsonSchema;
	readonly input: unknown;
	readonly expected: unknown;
}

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

	it("keeps a null whose property is a $ref allowing null and drops one whose target rejects null", () => {
		const nullableRef = {
			type: "object",
			properties: { value: { $ref: "#/$defs/value" } },
			$defs: { value: { anyOf: [{ type: "number" }, { type: "null" }] } },
		};
		expect(coerce(nullableRef, { value: null })).toEqual({ value: null });

		const nestedRef = {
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
		expect(
			compile(nestedRef, { coerce: true }).parse({ label: null, filter: { label: null, keepNull: null } }),
		).toEqual({
			ok: true,
			value: { filter: { keepNull: null } },
		});
	});

	it("walks array and tuple items for optional nulls", () => {
		const item = obj({ a: str(), b: opt(int()) });
		expect(coerce(arr(item), [{ a: "x", b: null }])).toEqual([{ a: "x" }]);
		expect(coerce(tuple([obj({ n: opt(int()) })]), [{ n: null }])).toEqual([{}]);
	});

	it("drops optional nulls inside declared, pattern, and additional properties while keeping null keys there", () => {
		const item = obj({ n: opt(int({ minimum: 1 })) });
		const schemas: readonly JsonSchema[] = [
			obj({ entry: item }),
			map(item),
			{ type: "object", patternProperties: { "^entry$": item }, additionalProperties: false },
		];
		for (const schema of schemas) {
			const input = { entry: { n: null } };
			expect(compile(schema, { coerce: true }).parse(input)).toEqual({ ok: true, value: { entry: {} } });
			expect(input).toEqual({ entry: { n: null } });
		}
		const additionalNullable = { type: "object", additionalProperties: { type: ["integer", "null"] } };
		expect(compile(additionalNullable, { coerce: true }).parse({ n: null })).toEqual({
			ok: true,
			value: { n: null },
		});
	});

	it.each(["anyOf", "oneOf"] as const)(
		"drops optional nulls in a %s branch instead of converting them, keeping a nullable branch's",
		(keyword) => {
			const root = (valueSchema: JsonSchema): JsonSchema => ({
				type: "object",
				properties: { value: valueSchema },
				required: ["value"],
			});
			const union = root({ [keyword]: [obj({ value: opt(str()) }), { type: "null" }] });
			expect(coerce(union, { value: { value: null } })).toEqual({ value: {} });
			expect(coerce(union, { value: null })).toEqual({ value: null });
			const nullableBranch = root({ [keyword]: [obj({ value: opt(nullable(str())) }), { type: "null" }] });
			expect(coerce(nullableBranch, { value: { value: null } })).toEqual({ value: { value: null } });
		},
	);

	it("keeps a branch null when dropping it would fail the enclosing oneOf or combined union", () => {
		const oneOfOnly = {
			oneOf: [
				{ type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
				{ type: "object", properties: { b: { type: "number" } }, additionalProperties: false },
			],
		};
		expect(compile(oneOfOnly, { coerce: true }).parse({ a: null, b: "5" })).toEqual({
			ok: true,
			value: { a: "null", b: 5 },
		});

		const guarded = {
			anyOf: [{ type: "object", properties: { a: { type: "string" }, b: { type: "number" } } }],
			...oneOfOnly,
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

	it("drops branch nulls when sibling properties or enclosing allOf also need conversion", () => {
		const sibling = {
			type: "object",
			oneOf: [
				{ type: "object", properties: { a: { type: "string" } } },
				{ type: "object", properties: { b: { type: "boolean" } }, required: ["b"] },
			],
			properties: { c: { type: "integer" } },
			required: ["c"],
		};
		expect(compile(sibling, { coerce: true }).parse({ a: null, c: "2" })).toEqual({ ok: true, value: { c: 2 } });

		const enclosingAllOf = {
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
		expect(compile(enclosingAllOf, { coerce: true }).parse({ a: null, c: "2" })).toEqual({
			ok: true,
			value: { c: 2 },
		});
	});

	it.each(["oneOf", "anyOf"] as const)(
		"drops optional nulls on a later %s branch and accepts whole-schema conversions across branches",
		(keyword) => {
			const laterBranch = compile(
				{
					[keyword]: [
						{ type: "object", properties: { b: { type: "boolean" } }, required: ["b"] },
						{ type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
					],
				},
				{ coerce: true },
			);
			expect(laterBranch.parse({ a: null, x: 1 }), keyword).toEqual({ ok: true, value: { x: 1 } });

			const crossBranch = compile(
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
			expect(crossBranch.parse({ a: "5", c: null }), keyword).toEqual({ ok: true, value: { a: "5" } });
		},
	);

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

describe("dropped-null repair across $ref and sibling constraints", () => {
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

	const repairCases: readonly RepairCase[] = [
		{
			name: "root $ref with sibling oneOf",
			schema: {
				$ref: "#/$defs/T",
				oneOf: [
					{ properties: { x: { type: "string" } }, required: ["x"] },
					{ properties: { z: { type: "string" } }, required: ["z"] },
				],
				$defs: { T: { type: "object", properties: { x: { type: "string" }, opt: { type: "string" } } } },
			},
			input: { x: null, opt: null },
			expected: { x: "null" },
		},
		{
			name: "root $ref with sibling allOf",
			schema: {
				$ref: "#/$defs/T",
				allOf: [{ required: ["x"] }],
				$defs: { T: { type: "object", properties: { x: { type: "string" }, opt: { type: "string" } } } },
			},
			input: { x: null, opt: null },
			expected: { x: "null" },
		},
		{
			name: "root $ref with sibling minProperties",
			schema: {
				$ref: "#/$defs/T",
				minProperties: 1,
				$defs: { T: { type: "object", properties: { x: { type: "string" } } } },
			},
			input: { x: null },
			expected: { x: "null" },
		},
		{
			name: "root $ref with sibling dependentRequired",
			schema: {
				$ref: "#/$defs/T",
				dependentRequired: { y: ["x"] },
				$defs: { T: { type: "object", properties: { x: { type: "string" }, y: { type: "number" } } } },
			},
			input: { x: null, y: 1 },
			expected: { x: "null", y: 1 },
		},
		{
			name: "target-level oneOf inside $defs.T",
			schema: {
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
			input: { x: null, opt: null },
			expected: { x: "null" },
		},
		{
			name: "target-level minProperties inside $defs.T",
			schema: {
				$ref: "#/$defs/T",
				description: "tool input",
				$defs: { T: { type: "object", properties: { x: { type: "string" } }, minProperties: 1 } },
			},
			input: { x: null },
			expected: { x: "null" },
		},
		{
			name: "target-level dependentRequired inside $defs.T",
			schema: {
				$ref: "#/$defs/T",
				$defs: {
					T: {
						type: "object",
						properties: { x: { type: "string" }, y: { type: "number" }, opt: { type: "string" } },
						dependentRequired: { y: ["x"] },
					},
				},
			},
			input: { x: null, opt: null, y: 1 },
			expected: { x: "null", y: 1 },
		},
		{
			name: "ancestor dependentSchemas reaching into child $ref",
			schema: {
				type: "object",
				properties: { a: { $ref: "#/$defs/A" }, b: { type: "number" } },
				dependentSchemas: { b: { properties: { a: { required: ["x"] } } } },
				$defs: { A: { type: "object", properties: { x: { type: "string" }, opt: { type: "string" } } } },
			},
			input: { a: { x: null, opt: null }, b: 1 },
			expected: { a: { x: "null" }, b: 1 },
		},
		{
			name: "chained allOf + dependentRequired inside $ref target with outer enum-failing null",
			schema: {
				type: "object",
				properties: { a: { $ref: "#/$defs/T" }, note: { type: "string", enum: ["ok"] } },
				$defs: {
					T: {
						type: "object",
						properties: { x: { type: "string" }, y: { type: "string" }, opt: { type: "string" } },
						allOf: [{ required: ["x"] }],
						dependentRequired: { x: ["y"] },
					},
				},
			},
			input: { a: { x: null, y: null, opt: null }, note: null },
			expected: { a: { x: "null", y: "null" } },
		},
		{
			name: "chained minProperties + dependentSchemas inside $ref target with outer enum-failing null",
			schema: {
				type: "object",
				properties: { a: { $ref: "#/$defs/T" }, note: { type: "string", enum: ["ok"] } },
				$defs: {
					T: {
						type: "object",
						properties: { x: { type: "string" }, y: { type: "string" } },
						minProperties: 1,
						dependentSchemas: { x: { required: ["y"] } },
					},
				},
			},
			input: { a: { x: null, y: null }, note: null },
			expected: { a: { x: "null", y: "null" } },
		},
		{
			name: "dropped if-condition key inside $ref target with outer dropped null",
			schema: {
				type: "object",
				properties: { a: { $ref: "#/$defs/T" }, note: { type: "string", enum: ["ok"] } },
				$defs: {
					T: {
						type: "object",
						properties: { cond: { type: "string" }, x: { type: "string" } },
						...conditional({ required: ["cond"] }, { required: ["x"] }, { required: ["z"] }),
					},
				},
			},
			input: { a: { cond: null, x: null }, note: null },
			expected: { a: { cond: "null", x: "null" } },
		},
		{
			name: "non-monotonic uniqueItems inside $ref target with outer dropped null",
			schema: {
				type: "object",
				properties: { mode: { type: "string" }, tools: { $ref: "#/$defs/Tools" } },
				dependentRequired: { mode: ["fallback"] },
				$defs: {
					Tools: {
						type: "array",
						items: { type: "object", properties: { name: { type: "string" } } },
						uniqueItems: true,
					},
				},
			},
			input: { mode: null, tools: [{}, { name: null }] },
			expected: { tools: [{}, { name: "null" }] },
		},
		{
			name: "root union blaming poisoned enum-invalid branch while another branch succeeds",
			schema: {
				type: "object",
				properties: { x: { type: "string", enum: ["ok"] }, a: { $ref: "#/$defs/T" } },
				anyOf: [
					{ allOf: [{ required: ["x"] }], properties: { a: { required: ["cond"] } } },
					{ properties: { a: { required: ["z"] } }, required: ["a"] },
				],
				$defs: { T: { type: "object", properties: { cond: { type: "string" }, z: { type: "string" } } } },
			},
			input: { x: null, a: { z: null } },
			expected: { a: { z: "null" } },
		},
		{
			name: "ancestor if over $ref-dropped null with outer enum-failing null",
			schema: {
				type: "object",
				properties: { a: { $ref: "#/$defs/T" }, note: { type: "string", enum: ["ok"] } },
				...conditional(
					{ properties: { a: { required: ["cond"] } }, required: ["a"] },
					{ required: ["x"] },
					{ required: ["z"] },
				),
				$defs: { T: { type: "object", properties: { cond: { type: "string" } } } },
			},
			input: { a: { cond: null }, x: "1", note: null },
			expected: { a: { cond: "null" }, x: "1" },
		},
		{
			name: "ancestor uniqueItems over $ref-dropped null with outer enum-failing null",
			schema: {
				type: "object",
				properties: {
					mode: { type: "string", enum: ["ok"] },
					tools: { type: "array", items: { $ref: "#/$defs/T" }, uniqueItems: true },
				},
				$defs: { T: { type: "object", properties: { name: { type: "string" } } } },
			},
			input: { mode: null, tools: [{}, { name: null }] },
			expected: { tools: [{}, { name: "null" }] },
		},
		{
			name: "ancestor not over $ref-dropped null with outer enum-failing null",
			schema: {
				type: "object",
				properties: { mode: { type: "string", enum: ["ok"] }, a: { $ref: "#/$defs/T" } },
				not: { properties: { a: { maxProperties: 0 } }, required: ["a"] },
				$defs: { T: { type: "object", properties: { cond: { type: "string" } } } },
			},
			input: { mode: null, a: { cond: null } },
			expected: { a: { cond: "null" } },
		},
		{
			name: "bare $ref property needed by sibling anyOf",
			schema: {
				type: "object",
				properties: { p: { $ref: "#/$defs/S" } },
				anyOf: [{ required: ["p"] }],
				$defs: { S: { type: "string" } },
			},
			input: { p: null },
			expected: { p: "null" },
		},
		{
			name: "bare $ref property needed by sibling if",
			schema: {
				type: "object",
				properties: { p: { $ref: "#/$defs/S" }, note: { type: "string", enum: ["ok"] } },
				...conditional({ required: ["p"] }, {}, { required: ["missing"] }),
				$defs: { S: { type: "string" } },
			},
			input: { p: null, note: null },
			expected: { p: "null" },
		},
		{
			name: "escaped JSON Pointer segments (~1, ~0, /) round-trip through repairDroppedNulls",
			schema: {
				type: "object",
				properties: { "a/b~1": { $ref: "#/$defs/S" }, "q~0": { $ref: "#/$defs/S" } },
				anyOf: [{ required: ["a/b~1"] }],
				$defs: { S: { type: "string" } },
			},
			input: { "a/b~1": null, "q~0": null },
			expected: { "a/b~1": "null" },
		},
	];

	it.each(repairCases)("preserves required null-to-string conversion for $name", ({ schema, input, expected }) => {
		expect(compile(schema, { coerce: true }).parse(input)).toEqual({ ok: true, value: expected });
	});

	it.each(["anyOf", "oneOf"] as const)("skips poisoned enum-invalid branch inside $ref target %s union", (keyword) => {
		const validator = compile(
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
		expect(validator.parse({ a: { x: null, z: null } }), keyword).toEqual({
			ok: true,
			value: { a: { z: "null" } },
		});
	});

	it("restores a bare $ref property only when its dependentRequired trigger is present", () => {
		const validator = compile(
			{
				type: "object",
				properties: { p: { $ref: "#/$defs/S" }, q: { type: "number" } },
				dependentRequired: { q: ["p"] },
				$defs: { S: { type: "string" } },
			},
			{ coerce: true },
		);
		expect(validator.parse({ p: null, q: 1 })).toEqual({ ok: true, value: { p: "null", q: 1 } });
		expect(validator.parse({ p: null })).toEqual({ ok: true, value: {} });
	});

	it("repairs ancestor dependencies and root $ref unions in draft 7", () => {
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
	});

	it("scales linearly on wide objects with 2000 optional null keys and 1 sibling-required key", () => {
		const wideProps: Record<string, JsonSchema> = {};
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
		const cpu0 = process.cpuUsage();
		expect(wideValidator.parse(wideInput)).toEqual({ ok: true, value: { z: "null" } });
		const cpu = process.cpuUsage(cpu0);
		expect((cpu.user + cpu.system) / 1000).toBeLessThan(100);
	});
});
