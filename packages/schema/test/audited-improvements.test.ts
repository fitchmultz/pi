import { afterEach, describe, expect, it, vi } from "vitest";
import { newAnnotations, scopedAnnotating } from "../src/annotations.ts";
import * as checks from "../src/checks.ts";
import { Coercer } from "../src/coerce.ts";
import { Compiler } from "../src/compiler.ts";
import { Explainer } from "../src/explain.ts";
import { formats } from "../src/formats/index.ts";
import { Resolver } from "../src/resolver.ts";
import * as shared from "../src/shared.ts";
import { compile, Validator } from "../src/validator.ts";

afterEach(() => vi.restoreAllMocks());

describe("validation and errors", () => {
	it("restores both dynamic scope stacks when a check throws (IMP-026)", () => {
		const failure = new Error("format failed");
		const scope = ["https://example.test/outer"];
		const throwCheck = () => {
			throw failure;
		};
		const uri = "https://example.test/inner";
		expect(() => checks.scopedCheck(scope, uri, throwCheck)("text")).toThrow(failure);
		expect(scope).toEqual(["https://example.test/outer"]);
		expect(() => scopedAnnotating(scope, uri, throwCheck)("text", newAnnotations())).toThrow(failure);
		expect(scope).toEqual(["https://example.test/outer"]);
	});

	it("does not let a thrown format change a later dynamic reference (IMP-026)", () => {
		const throwing = "https://example.test/throwing";
		const fallback = "https://example.test/fallback";
		const validator = compile(
			{ properties: { before: { $ref: throwing }, after: { $dynamicRef: `${fallback}#value` } } },
			{
				schemas: {
					[throwing]: {
						$dynamicAnchor: "value",
						type: "string",
						format: "explodes",
						unevaluatedProperties: false,
					},
					[fallback]: { $dynamicAnchor: "value", const: "accepted" },
				},
				formats: {
					explodes: () => {
						throw new Error("format failed");
					},
				},
			},
		);
		expect(() => validator.check({ before: "text" })).toThrow("format failed");
		expect(validator.check({ after: "accepted" })).toBe(true);
		expect(validator.check({ after: "rejected" })).toBe(false);
	});

	it("compiles the stripped unevaluated check only once per schema (IMP-027)", () => {
		const schema = {
			$id: "nested/base",
			properties: { known: { type: "number" } },
			prefixItems: [{ type: "number" }],
			unevaluatedProperties: false,
			unevaluatedItems: false,
		};
		const compiler = new Compiler(schema, {}, false);
		const explainer = new Explainer(compiler, schema);
		const annotating = vi.spyOn(compiler, "annotating");
		expect(explainer.errors({ known: 1, extra: 2 })).toEqual([
			{ path: "/extra", keyword: "unevaluatedProperties", message: "unknown field" },
		]);
		expect(explainer.errors([1, 2])).toEqual([
			{ path: "/1", keyword: "unevaluatedItems", message: "unexpected item" },
		]);
		expect(new Explainer(compiler, schema).errors([1, 2])).toEqual([
			{ path: "/1", keyword: "unevaluatedItems", message: "unexpected item" },
		]);
		expect(annotating).toHaveBeenCalledTimes(1);
	});

	it("formats bigint constants, enums, and union tags without losing precision (IMP-029)", () => {
		const large = 9007199254740993n;
		expect(compile({ const: large }).errors(0)[0]?.message).toBe("expected 9007199254740993n");
		expect(compile({ const: { values: [large, { nested: -2n }, "line\nbreak"] } }).errors({})[0]?.message).toBe(
			'expected {"values":[9007199254740993n,{"nested":-2n},"line\\nbreak"]}',
		);
		expect(compile({ enum: [large, { nested: -2n }, "text"] }).errors(false)[0]?.message).toBe(
			'expected one of [9007199254740993n,{"nested":-2n},"text"]',
		);
		const tag = (value: bigint) => ({
			type: "object",
			required: ["kind"],
			properties: { kind: { const: value } },
		});
		expect(compile({ anyOf: [tag(1n), tag(2n)] }).errors({ kind: 3n })).toEqual([
			{ path: "/kind", keyword: "anyOf", message: "expected one of [1n,2n]" },
		]);
		const values = [large, ...Array.from({ length: 20 }, (_, i) => i)];
		expect(compile({ enum: values }).errors(false)[0]?.message).toBe(
			`expected one of [9007199254740993n,${values.slice(1, 20).join(",")}, ... and 1 more]`,
		);
	});

	it("distinguishes bigint literals from strings with the same spelling (IMP-029)", () => {
		expect(compile({ const: 1n }).errors("1n")[0]?.message).toBe("expected 1n");
		expect(compile({ enum: [1n, "1n"] }).errors(false)[0]?.message).toBe('expected one of [1n,"1n"]');
		expect(compile({ const: [{ "1n": 1n }, "1n"] }).errors(false)[0]?.message).toBe('expected [{"1n":1n},"1n"]');
	});

	it("retains JSON.stringify formatting without bigint literals (IMP-029)", () => {
		const values = ["line\nbreak", '"quote"', { "line\nbreak": [null, true, -0, 1e30], omitted: undefined }];
		expect(compile({ enum: values }).errors(false)[0]?.message).toBe(`expected one of ${JSON.stringify(values)}`);
	});

	it("only flags undefined required fields rejected by the checker (IMP-030)", () => {
		const validator = compile({
			required: ["undeclared", "declared"],
			properties: { declared: { type: "string" } },
			minProperties: 3,
		});
		expect(validator.check({ undeclared: undefined, declared: "text", extra: true })).toBe(true);
		expect(validator.errors({ undeclared: undefined, declared: undefined })).toEqual([
			{ path: "/declared", keyword: "required", message: "missing" },
			{ path: "", keyword: "minProperties", message: "expected at least 3 properties" },
		]);
		expect(validator.errors({ declared: "text", extra: true })[0]?.path).toBe("/undeclared");
	});

	it("counts Unicode code points only for length errors (IMP-034)", () => {
		const count = vi.spyOn(checks, "codePoints");
		expect(compile({ pattern: "^ok$" }).errors("😀")[0]?.keyword).toBe("pattern");
		expect(count).not.toHaveBeenCalled();
		expect(compile({ minLength: 2 }).errors("😀")[0]?.keyword).toBe("minLength");
		expect(count).toHaveBeenCalledWith("😀");
	});

	it("enumerates keys and looks up each pattern once while walking an object (IMP-035)", () => {
		const pattern = "^numeric_";
		const schema = { patternProperties: { [pattern]: { type: "number" } }, maxProperties: 1 };
		const explainer = new Explainer(new Compiler(schema, {}, false), schema);
		const regex = vi.spyOn(shared, "sharedRegex");
		const ownKeys = vi.fn<typeof Reflect.ownKeys>(Reflect.ownKeys);
		const value = new Proxy({ numeric_a: "a", numeric_b: "b" }, { ownKeys });
		expect(explainer.errors(value).map(({ path, keyword }) => [path, keyword])).toEqual([
			["/numeric_a", "type"],
			["/numeric_b", "type"],
			["", "maxProperties"],
		]);
		// One enumeration in the compiled check, one in the error walk.
		expect(ownKeys).toHaveBeenCalledTimes(2);
		expect(regex).toHaveBeenCalledExactlyOnceWith(pattern);
	});

	it("runs the fast check once per validate call (IMP-036)", () => {
		const check = vi.fn<(value: unknown) => boolean>((value) => typeof value === "number");
		const validator = new Validator({ type: "number" }, {}, check);
		expect(validator.validate("text")).toEqual({
			ok: false,
			errors: [{ path: "", keyword: "type", message: "expected number, got string" }],
		});
		expect(check).toHaveBeenCalledExactlyOnceWith("text");
		check.mockClear();
		expect(validator.validate(1)).toEqual({ ok: true, value: 1 });
		expect(check).toHaveBeenCalledExactlyOnceWith(1);
	});

	it("evaluates dependentRequired and dependencies independently on shared keys (W2-S25-01)", () => {
		const arrayShared = {
			dependentRequired: { a: ["b"] },
			dependencies: { a: ["c"] },
		};
		const v2020 = compile(arrayShared);
		expect(v2020.check({ a: 1 })).toBe(false);
		expect(v2020.errors({ a: 1 })).toEqual([
			{ path: "/b", keyword: "dependentRequired", message: "required when a is present" },
			{ path: "/c", keyword: "dependentRequired", message: "required when a is present" },
		]);
		expect(v2020.check({ a: 1, c: 1 })).toBe(false);
		expect(v2020.errors({ a: 1, c: 1 })).toEqual([
			{ path: "/b", keyword: "dependentRequired", message: "required when a is present" },
		]);

		const schemaShared = {
			dependentRequired: { a: ["b"] },
			dependencies: { a: { properties: { c: { type: "number" } }, required: ["c"] } },
		};
		const vSchema = compile(schemaShared);
		expect(vSchema.errors({ a: 1 })).toEqual([
			{ path: "/b", keyword: "dependentRequired", message: "required when a is present" },
			{ path: "/c", keyword: "required", message: "missing" },
		]);

		const vDraft7 = compile(arrayShared, { draft: "7" });
		expect(vDraft7.check({ a: 1, c: 1 })).toBe(true);
		expect(vDraft7.errors({ a: 1 })).toEqual([
			{ path: "/c", keyword: "dependentRequired", message: "required when a is present" },
		]);
	});

	it("handles huge finite numbers and zero/non-finite divisors in isMultiple without throwing (W2-S25-03)", () => {
		expect(checks.isMultiple(1e308, 0.1)).toBe(true);
		expect(checks.isMultiple(1.5e308, 0.3)).toBe(true);
		expect(checks.isMultiple(1e308, 0.3)).toBe(false);
		expect(checks.isMultiple(1e308, 0.123456789)).toBe(false);
		expect(checks.isMultiple(1e-323, 1e308)).toBe(false);
		expect(compile({ multipleOf: 0.1 }).check(1e308)).toBe(true);
		expect(compile({ multipleOf: 0.3 }).check(1e308)).toBe(false);
		for (const [v, d] of [
			[0, 0],
			[1, 0],
			[Number.NaN, 1],
			[1, Number.NaN],
			[Number.POSITIVE_INFINITY, 1],
			[1, Number.POSITIVE_INFINITY],
			[0, Number.POSITIVE_INFINITY],
			[Number.NEGATIVE_INFINITY, 0.5],
		] as const) {
			expect(checks.isMultiple(v, d)).toBe(false);
		}
	});

	it("ignores inherited prototype keys across object checks and matches errors() (W2-S25-04)", () => {
		const withProto = (
			proto: Record<string, unknown>,
			own: Record<string, unknown> = {},
		): Record<string, unknown> => {
			Object.setPrototypeOf(own, proto);
			return own;
		};
		const closed = compile({
			type: "object",
			required: ["a"],
			properties: { a: { type: "string" } },
			additionalProperties: false,
		});
		const inheritedRequired = withProto({ a: "ok" });
		expect(closed.check(inheritedRequired)).toBe(false);
		expect(closed.errors(inheritedRequired)).toEqual([{ path: "/a", keyword: "required", message: "missing" }]);
		const inheritedExtra = withProto({ extra: 1 }, { a: "ok" });
		expect(closed.check(inheritedExtra)).toBe(true);
		expect(closed.errors(inheritedExtra)).toEqual([]);

		const open = compile({
			type: "object",
			required: ["a"],
			properties: { a: { type: "string" }, bad: { type: "string" } },
			patternProperties: { "^p_": { type: "number" } },
		});
		expect(open.check(inheritedRequired)).toBe(false);
		expect(open.errors(inheritedRequired)).toEqual([{ path: "/a", keyword: "required", message: "missing" }]);
		const inheritedBad = withProto({ bad: 123, p_bad: "nope" }, { a: "ok" });
		expect(open.check(inheritedBad)).toBe(true);
		expect(open.errors(inheritedBad)).toEqual([]);

		const namesAndCount = compile({
			type: "object",
			propertyNames: { pattern: "^[a-z]+$" },
			minProperties: 1,
			maxProperties: 1,
		});
		expect(namesAndCount.check(withProto({ ok: 1 }))).toBe(false);
		const withOwnAndProto = withProto({ BAD_PROTO: 1 }, { ok: 1 });
		expect(namesAndCount.check(withOwnAndProto)).toBe(true);
		expect(namesAndCount.errors(withOwnAndProto)).toEqual([]);

		const tagged = compile({
			anyOf: [
				{ type: "object", required: ["kind"], properties: { kind: { const: "a" } } },
				{ type: "object", required: ["kind"], properties: { kind: { const: "b" } } },
			],
		});
		const inheritedTag = withProto({ kind: "a" });
		expect(tagged.check(inheritedTag)).toBe(false);
		expect(tagged.errors(inheritedTag)).toEqual([
			{ path: "/kind", keyword: "anyOf", message: 'expected one of ["a","b"]' },
		]);
	});

	it("rejects U+007F DEL in iri format to match iri-reference and RFC 3987 (W2-S25-07)", () => {
		const validator = compile({ type: "string", format: "iri" }, { formats });
		expect(validator.check("http://example.com/café")).toBe(true);
		expect(validator.check("http://example.com/\x7f")).toBe(false);
		expect(formats["iri-reference"]("http://example.com/\x7f")).toBe(false);
	});
});

describe("reference resolution", () => {
	it("reuses exact base/ref results and tracks rejected refs separately from false schemas (IMP-031)", () => {
		const first = "https://example.test/first";
		const second = "https://example.test/second";
		const resolver = new Resolver(true, {
			unresolvedRefs: "reject",
			schemas: { [first]: { $defs: { value: false } }, [second]: { $defs: { value: true } } },
		});
		const ref = "#/$defs/value";
		resolver.resolve(ref, second);
		const a = resolver.resolve(ref, first);
		const b = resolver.resolve(ref, second);
		const missing = resolver.resolve("#missing", first);
		expect(a.node).toBe(false);
		expect(b.node).toBe(true);
		expect(resolver.resolve(ref, first)).toBe(a);
		expect(resolver.resolve(ref, second)).toBe(b);
		expect(resolver.resolve("#missing", first)).toBe(missing);
		expect(resolver.isUnresolved(ref, first)).toBe(false);
		expect(resolver.isUnresolved("#missing", first)).toBe(true);
	});

	it("resolves a previously missing reference once a registered document indexes it (IMP-031)", () => {
		const catalog = "https://example.test/catalog";
		const item = "https://example.test/item";
		const resolver = new Resolver(true, {
			unresolvedRefs: "reject",
			schemas: { [catalog]: { $defs: { item: { $id: item, $defs: { value: false } } } } },
		});
		const ref = `${item}#/$defs/value`;
		const rejected = resolver.resolve(ref, resolver.rootBase);
		expect(resolver.isUnresolved(ref, resolver.rootBase)).toBe(true);
		resolver.resolve(catalog, resolver.rootBase);
		expect(resolver.isUnresolved(ref, resolver.rootBase)).toBe(false);
		const resolved = resolver.resolve(ref, resolver.rootBase);
		expect(resolved).toEqual({ node: false, base: item });
		expect(resolved).not.toBe(rejected);
	});

	it("rebuilds enclosing and annotating checks when a later $ref loads a resource bundle (W2-S25-02)", () => {
		const catalog = "https://example.test/catalog";
		const item = "https://example.test/item";
		const schemas = {
			[catalog]: {
				type: "object",
				properties: { tag: { type: "number" } },
				$defs: {
					item: {
						$id: item,
						$defs: {
							value: { type: "string" },
							prop: { properties: { name: { type: "string" } } },
						},
					},
				},
			},
		};
		const plain = compile(
			{
				type: "object",
				properties: {
					first: { $ref: `${item}#/$defs/value` },
					second: { $ref: catalog },
				},
			},
			{ unresolvedRefs: "reject", schemas },
		);
		expect(plain.check({ first: "ok", second: { tag: 1 } })).toBe(true);
		expect(plain.check({ first: 123, second: { tag: 1 } })).toBe(false);
		expect(plain.errors({ first: 123, second: { tag: 1 } })).toEqual([
			{ path: "/first", keyword: "type", message: "expected string, got integer" },
		]);

		const unevaluatedSchema = {
			allOf: [{ $ref: `${item}#/$defs/prop` }, { $ref: catalog }],
			unevaluatedProperties: false,
		};
		const unevaluated = compile(unevaluatedSchema, { unresolvedRefs: "reject", schemas });
		expect(unevaluated.check({ name: "ok", tag: 1 })).toBe(true);
		expect(unevaluated.check({ name: "ok", tag: 1, extra: true })).toBe(false);
		expect(unevaluated.errors({ name: "ok", tag: 1, extra: true })).toEqual([
			{ path: "/extra", keyword: "unevaluatedProperties", message: "unknown field" },
		]);

		const compiler = new Compiler(unevaluatedSchema, { unresolvedRefs: "reject", schemas }, false);
		const before = compiler.annotatingWithoutUnevaluated(
			{ $ref: `${item}#/$defs/prop`, unevaluatedProperties: false },
			compiler.r.rootBase,
		);
		expect(before({ name: "ok" }, newAnnotations())).toBe(false);
		compiler.r.resolve(catalog, compiler.r.rootBase);
		const after = compiler.annotatingWithoutUnevaluated(
			{ $ref: `${item}#/$defs/prop`, unevaluatedProperties: false },
			compiler.r.rootBase,
		);
		expect(after({ name: "ok" }, newAnnotations())).toBe(true);
	});
});

describe("coercion passes", () => {
	it("converts the reference target before its siblings in draft 2020-12 (IMP-028)", () => {
		const schema = {
			$ref: "#/definitions/target",
			definitions: { target: { properties: { count: { type: "integer" } } } },
			anyOf: [
				{ properties: { count: { const: 3 }, ids: { type: "array", items: { type: "integer" } } } },
				{ type: "boolean" },
			],
		};
		const input = { count: "3.5", ids: "4.5" };
		expect(compile(schema, { coerce: true }).parse(input)).toEqual({ ok: true, value: { count: 3, ids: [4] } });
		expect(compile(schema, { coerce: true, draft: "7" }).coerce(input)).toEqual({ count: 3, ids: "4.5" });
	});

	it("converts siblings of boolean and chained refs, but not unresolved refs (IMP-028)", () => {
		const schema = {
			$ref: "#/$defs/linked",
			$defs: { linked: { $ref: "#/$defs/base", const: 42 }, base: true },
		};
		expect(compile(schema, { coerce: true }).parse("42")).toEqual({ ok: true, value: 42 });
		const rejected = { $ref: "#/$defs/false", $defs: { false: false }, const: 42 };
		expect(compile(rejected, { coerce: true }).coerce("42")).toBe(42);
		const missing = { $ref: "#/$defs/missing", const: 42 };
		expect(compile(missing, { coerce: true, unresolvedRefs: "reject" }).coerce("42")).toBe("42");
	});

	it("cuts a reference cycle through an allOf sibling before converting members (IMP-028)", () => {
		const schema = {
			$ref: "#/$defs/base",
			$defs: { base: { items: { type: "integer" } } },
			allOf: [{ $ref: "#" }],
			properties: { count: { const: 42 } },
		};
		const coercer = new Coercer(new Compiler(schema, {}, false), schema);
		expect(coercer.convertOnly({ count: "42" })).toEqual([{ count: "42" }]);
		const object = { ...schema, $defs: { base: true } };
		expect(new Coercer(new Compiler(object, {}, false), object).convertOnly({ count: "42" })).toEqual({ count: 42 });
	});

	it("reuses declared and pattern metadata across all passes and calls (IMP-032)", () => {
		const propertyKeys = vi.fn<typeof Reflect.ownKeys>(Reflect.ownKeys);
		const patternKeys = vi.fn<typeof Reflect.ownKeys>(Reflect.ownKeys);
		const schema = {
			properties: new Proxy(
				{
					extra: { type: "string" },
					count: { type: "integer" },
					inherited: { type: ["integer", "null"] },
				},
				{ ownKeys: propertyKeys },
			),
			patternProperties: new Proxy({ "^n_": { type: ["integer", "null"] } }, { ownKeys: patternKeys }),
			additionalProperties: { type: "boolean" },
		};
		const compiler = new Compiler(schema, {}, false);
		compiler.root();
		propertyKeys.mockClear();
		patternKeys.mockClear();
		const coercer = new Coercer(compiler, schema);
		expect(coercer.coerce(null)).toBe(null);
		expect(propertyKeys).not.toHaveBeenCalled();
		expect(patternKeys).not.toHaveBeenCalled();
		const value = { count: "3.5", n_value: "5", flag: "true", extra: null };
		expect(coercer.coerce(value)).toEqual({ count: 3, n_value: 5, flag: true });
		expect(coercer.coerce({ count: "4.5", n_value: "6", flag: "false" })).toEqual({
			count: 4,
			n_value: 6,
			flag: false,
		});
		const inherited = {};
		Object.setPrototypeOf(inherited, { inherited: "7" });
		expect(coercer.coerce(inherited)).toEqual({ inherited: 7 });
		expect(propertyKeys).toHaveBeenCalledTimes(1);
		expect(patternKeys).toHaveBeenCalledTimes(1);
	});

	it("skips the object key walk without member keywords (IMP-032)", () => {
		const schema = { type: "object" };
		const coercer = new Coercer(new Compiler(schema, {}, false), schema);
		const ownKeys = vi.fn<typeof Reflect.ownKeys>(Reflect.ownKeys);
		const value = new Proxy({ untouched: true }, { ownKeys });
		expect(coercer.convertOnly(value)).toBe(value);
		expect(ownKeys).not.toHaveBeenCalled();
	});

	it.each([null, undefined, "text", 1, 42n, true, new Uint8Array([1])])(
		"skips pass 1 traversing references for %s (IMP-033)",
		(value) => {
			const schema = { $ref: "#/$defs/base", $defs: { base: true } };
			const compiler = new Compiler(schema, {}, false);
			const resolve = vi.spyOn(compiler.r, "resolve");
			expect(new Coercer(compiler, schema).coerce(value)).toBe(value);
			expect(resolve).toHaveBeenCalledTimes(2);
		},
	);

	it("ignores prefixItems during draft-7 coercion and handles non-array prefixItems safely (W2-S25-05)", () => {
		const schema = {
			type: "array",
			prefixItems: [{ type: "integer" }],
			items: { type: "string" },
		};
		expect(compile(schema, { draft: "7", coerce: true }).parse([1, 2])).toEqual({ ok: true, value: ["1", "2"] });
		expect(compile(schema, { coerce: true }).parse(["1", 2])).toEqual({ ok: true, value: [1, "2"] });

		const singletonSchema = {
			type: "array",
			prefixItems: [{ type: "integer" }],
			items: { type: "object", properties: { name: { type: "string" } } },
		};
		expect(compile(singletonSchema, { draft: "7", coerce: true }).parse({ name: null })).toEqual({
			ok: true,
			value: [{}],
		});
		expect(compile(singletonSchema, { coerce: true }).coerce({ name: null })).toEqual({ name: null });

		const prefixOnly = { prefixItems: [{ type: "integer" }] };
		expect(compile(prefixOnly, { draft: "7", coerce: true }).coerce(["42"])).toEqual(["42"]);
		expect(compile(prefixOnly, { draft: "7", coerce: true }).coerce("42")).toBe("42");

		const nonArrayPrefix = { prefixItems: { type: "integer" } };
		expect(compile(nonArrayPrefix, { coerce: true }).coerce("42")).toBe("42");
	});
});
