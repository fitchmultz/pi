// Coercion: turns a loosely typed value (a model's tool call arguments, form input, query strings) into the value a
// schema most likely meant, before it is checked. Only validators compiled with `{ coerce: true }` have it, and they
// build it on their first coerce() or parse(); the check path never runs it.
//
// Three passes, in this order:
// 1. Optional nulls: a `null` in an optional property whose schema rejects null is dropped, as if omitted, also in the
//    branches of a union that does not accept the value as it is.
// 2. Conversion rules ported from TypeBox 1.3.27's Value.Convert (MIT), keyed on JSON Schema structure (`$ref`, `const`,
//    `enum`, `anyOf`/`oneOf`, `allOf`, `type`, `items`/`prefixItems`, `properties`/`patternProperties`) instead of
//    TypeBox's kind marks: `null` becomes "null" for a string, `"3.5"` becomes 3 for an integer, a single value becomes
//    a one-item array, and a union takes the first branch whose conversion passes.
// 3. Primitive coercion by `type` (also type arrays), as in Ajv's `coerceTypes`: what pass 2 left, for example a type
//    array `["integer", "null"]`, or `""` for `null`.
// A value that cannot be coerced is left as it is; the check then reports it.
//
// Every pass is copy-on-write: an object or array is copied only when one of its members changes, so an unchanged
// value comes back as the same reference and the input is never modified. All passes walk the same keywords for
// members: `properties`, then `patternProperties`, then `additionalProperties` for keys neither names; tuple items by
// `prefixItems` (or a draft-7 `items` array), the rest by `items`. Draft 7's `additionalItems` is not coerced.

import { isObject } from "./checks.ts";
import type { Compiler } from "./compiler.ts";
import { Explainer } from "./explain.ts";
import { formatJsonPointer, parseJsonPointer } from "./pointer.ts";
import { isSchemaObject } from "./resolver.ts";
import { sharedRegex } from "./shared.ts";
import type { SchemaObject, ValidationError } from "./types.ts";

interface PassState {
	readonly entered: unknown[];
	cuts: number;
	memo: Map<object, Map<unknown, unknown>> | undefined;
}

interface ObjectMeta {
	readonly properties: SchemaObject | undefined;
	readonly propertyEntries: readonly (readonly [string, unknown])[];
	readonly patterns: readonly (readonly [RegExp, unknown])[];
	readonly required: ReadonlySet<unknown>;
	readonly additional: SchemaObject | undefined;
}

function newPassState(): PassState {
	return { entered: [], cuts: 0, memo: undefined };
}

function resetPassState(state: PassState): void {
	state.entered.length = 0;
	state.cuts = 0;
	state.memo = undefined;
}

/** Coerces values for one compiled schema. */
export class Coercer {
	private readonly c: Compiler;
	private readonly schema: unknown;
	private readonly objectMetas = new WeakMap<SchemaObject, ObjectMeta>();
	/**
	 * Re-entry stacks and `$ref` target memos per pass: each pass can enter a node again with the same value through a
	 * `$ref` (and pass 2 by wrapping a single value into an array), and recursive unions would otherwise walk the same
	 * children exponentially in the depth. Separate state per pass keeps pass 1's `dropBranchNulls` probes from colliding
	 * with active pass 1 `$ref` frames.
	 */
	private readonly dropState = newPassState();
	private readonly convertState = newPassState();
	private readonly coerceState = newPassState();

	constructor(compiler: Compiler, schema: unknown) {
		this.c = compiler;
		this.schema = schema;
	}

	/** `value` coerced: a copy along the changed paths only, or `value` itself when nothing changes. */
	coerce(value: unknown): unknown {
		const base = this.c.r.rootBase;
		try {
			const withoutNulls = this.dropOptionalNulls(value, this.schema, base);
			const result = this.coerceTypes(this.convert(this.schema, base, withoutNulls), this.schema, base);
			// Only the original input still has every dropped property a sibling or ancestor may require.
			const reconciled = this.repairDroppedNulls(this.schema, base, value, withoutNulls, result);
			if (reconciled !== withoutNulls) {
				resetPassState(this.convertState);
				resetPassState(this.coerceState);
				return this.coerceTypes(this.convert(this.schema, base, reconciled), this.schema, base);
			}
			return result;
		} finally {
			resetPassState(this.dropState);
			resetPassState(this.convertState);
			resetPassState(this.coerceState);
		}
	}

	/** Pass 2 alone, as TypeBox's `Value.Convert` (the TypeBox conformance tests run it). */
	convertOnly(value: unknown): unknown {
		try {
			return this.convert(this.schema, this.c.r.rootBase, value);
		} finally {
			resetPassState(this.convertState);
		}
	}

	/** `node` converted for `value` at a re-entry point: unchanged when that pair is already being converted. */
	private reenter(state: PassState, node: object, value: unknown, memoize: boolean, run: () => unknown): unknown {
		const entered = state.entered;
		for (let i = 0; i < entered.length; i += 2) {
			if (entered[i] === node && Object.is(entered[i + 1], value)) {
				state.cuts++;
				return value;
			}
		}
		const memo = memoize ? state.memo?.get(node) : undefined;
		if (memo?.has(value)) return memo.get(value);
		const cuts = state.cuts;
		entered.push(node, value);
		let result: unknown;
		try {
			result = run();
		} finally {
			entered.length -= 2;
		}
		if (memoize && state.cuts === cuts) {
			state.memo ??= new Map();
			let values = state.memo.get(node);
			if (values === undefined) {
				values = new Map();
				state.memo.set(node, values);
			}
			values.set(value, result);
		}
		return result;
	}

	/** Resolved target of `$ref`, or undefined when it cannot be resolved (including `unresolvedRefs: "reject"`). */
	private resolveRef(ref: string, base: string): { node: unknown; base: string } | undefined {
		try {
			const target = this.c.r.resolve(ref, base);
			return target.node === false && this.c.r.isUnresolved(ref, base) ? undefined : target;
		} catch {
			return undefined;
		}
	}

	private isUnresolvedTarget(node: unknown, base: string): boolean {
		if (!this.c.r.hasUnresolvedRefs()) return false;
		const seen = new Set<object>();
		let cur = node;
		let b = base;
		while (isSchemaObject(cur) && !seen.has(cur)) {
			seen.add(cur);
			b = this.baseOf(cur, b);
			if (typeof cur.$ref !== "string") return false;
			if (this.c.r.isUnresolved(cur.$ref, b)) return true;
			cur = this.resolveRef(cur.$ref, b)?.node;
		}
		return false;
	}

	/** Whether `value` passes the schema `node`; undefined when `node` cannot be compiled. */
	private passes(node: unknown, base: string, value: unknown): boolean | undefined {
		try {
			return this.c.check(node, this.baseOf(node, base))(value);
		} catch {
			return undefined;
		}
	}

	private baseOf(node: unknown, base: string): string {
		return isSchemaObject(node) ? this.c.r.baseFor(node, base) : base;
	}

	/** Member metadata is built only when a pass visits an object value at this node. */
	private objectMeta(node: SchemaObject): ObjectMeta {
		let meta = this.objectMetas.get(node);
		if (meta !== undefined) return meta;
		const properties = isSchemaObject(node.properties) ? node.properties : undefined;
		const patterns = isSchemaObject(node.patternProperties)
			? Object.entries(node.patternProperties).map(([pattern, schema]) => [sharedRegex(pattern), schema] as const)
			: [];
		meta = {
			properties,
			propertyEntries: properties === undefined ? [] : Object.entries(properties),
			patterns,
			required: new Set(Array.isArray(node.required) ? node.required : []),
			additional: isSchemaObject(node.additionalProperties) ? node.additionalProperties : undefined,
		};
		this.objectMetas.set(node, meta);
		return meta;
	}

	// ---------------------------------------------------------------------------------------------------------------
	// Pass 1: optional nulls
	// ---------------------------------------------------------------------------------------------------------------

	private dropOptionalNulls(value: unknown, schema: unknown, base: string): unknown {
		if (!Array.isArray(value) && !isObject(value)) return value;
		if (!isSchemaObject(schema)) return value;
		const b = this.baseOf(schema, base);
		if (this.c.draft === "7" && typeof schema.$ref === "string") {
			return this.dropRefNulls(value, schema.$ref, b);
		}
		if (Array.isArray(schema.allOf)) {
			for (const member of schema.allOf) value = this.dropOptionalNulls(value, member, b);
		}
		const draft = this.c.draft;
		if (Array.isArray(value)) {
			if (schema.items !== undefined || (draft !== "7" && Array.isArray(schema.prefixItems))) {
				value = mapItems(value, (item, i) => {
					const itemSchema = itemSchemaAt(schema, i, draft);
					return itemSchema === undefined ? item : this.dropOptionalNulls(item, itemSchema, b);
				});
			}
		} else if (isSchemaObject(schema.items) && isObject(value) && wrapsSingleton(schema, draft)) {
			// Pass 2 will visit this same object as item zero. Keep its shape here so unions still
			// select their own conversion. Repair drops locally before wrapping shifts error paths by /0.
			const item = schema.items;
			return this.reenter(this.dropState, item, value, false, () => {
				const candidate = this.dropOptionalNulls(value, item, b);
				return this.repairDroppedNulls(item, b, value, candidate);
			});
		} else if (isObject(value)) {
			value = this.dropPropertyNulls(value, schema, b);
		}
		if (
			typeof value === "object" &&
			value !== null &&
			(Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) &&
			this.passes(schema, b, value) !== true
		) {
			if (Array.isArray(schema.anyOf)) value = this.dropBranchNulls(schema, value, schema.anyOf, b);
			if (
				Array.isArray(schema.oneOf) &&
				typeof value === "object" &&
				value !== null &&
				this.passes(schema, b, value) !== true
			) {
				value = this.dropBranchNulls(schema, value, schema.oneOf, b);
			}
		}
		if (typeof schema.$ref === "string") {
			value = this.dropRefNulls(value, schema.$ref, b);
		}
		return value;
	}

	/**
	 * Keeps `dropped` when `schema` accepts its converted value; otherwise searches `Explainer` error paths (across all
	 * union branches, retracting any key whose restored form fails its own schema) over dropped nulls, then falls back
	 * to the original input and prunes nulls that fail.
	 */
	private repairDroppedNulls(
		schema: unknown,
		base: string,
		orig: unknown,
		dropped: unknown,
		preconverted?: unknown,
	): unknown {
		if (orig === dropped || !isSchemaObject(schema)) return dropped;
		const evaluate = (candidate: unknown): { ok: boolean; converted: unknown } => {
			resetPassState(this.convertState);
			resetPassState(this.coerceState);
			const converted = this.coerceTypes(this.convert(schema, base, candidate), schema, base);
			return { ok: this.passes(schema, base, converted) === true, converted };
		};
		const first =
			preconverted !== undefined
				? { ok: this.passes(schema, base, preconverted) === true, converted: preconverted }
				: evaluate(dropped);
		if (first.ok) return dropped;
		let explainer: Explainer | undefined;
		try {
			explainer = new Explainer(this.c, schema, base);
		} catch {
			return evaluate(orig).ok ? orig : dropped;
		}
		const maxEvals = 32;
		let evals = 0;
		const seen = new Set<string>([""]);
		const queue: Array<{ candidate: unknown; converted: unknown; keys: readonly string[] }> = [
			{ candidate: dropped, converted: first.converted, keys: [] },
		];
		const tryCandidate = (
			candidate: unknown,
			keys: readonly string[],
			addedPaths: readonly string[],
		): { hit?: unknown; poisoned: boolean } => {
			const sig = keys.slice().sort().join("\0");
			if (seen.has(sig) || evals >= maxEvals) return { poisoned: false };
			seen.add(sig);
			evals++;
			const ev = evaluate(candidate);
			if (ev.ok) return { hit: candidate, poisoned: false };
			const nextErrors = explainer.errors(ev.converted);
			const poisoned = addedPaths.some((added) =>
				nextErrors.some(
					(e) =>
						(e.path === added || e.path.startsWith(`${added}/`)) &&
						e.keyword !== "required" &&
						e.keyword !== "minProperties" &&
						e.keyword !== "dependentRequired",
				),
			);
			if (!poisoned && queue.length < maxEvals) {
				queue.push({ candidate, converted: ev.converted, keys });
			}
			return { poisoned };
		};
		while (queue.length > 0 && evals < maxEvals) {
			const current = queue.shift()!;
			const primary = explainer.errors(current.converted);
			if (primary.length > 1) {
				const restoredPaths: string[] = [];
				const bulk = restoreMissingFromErrors(orig, current.candidate, primary, restoredPaths);
				if (bulk !== current.candidate) {
					const { hit } = tryCandidate(bulk, [...current.keys, ...restoredPaths], restoredPaths);
					if (hit !== undefined) return hit;
				}
			}
			const allErrors = explainer.errors(current.converted, { allUnionBranches: true });
			for (const err of allErrors) {
				if (err.keyword === "minProperties") {
					for (const single of restoreEachMissingProperty(orig, current.candidate, err.path)) {
						const { hit, poisoned } = tryCandidate(
							single.candidate,
							[...current.keys, single.path],
							[single.path],
						);
						if (hit !== undefined) return hit;
						if (!poisoned || evals >= maxEvals) break;
					}
				} else {
					const restoredPaths: string[] = [];
					const single = restoreMissingFromErrors(orig, current.candidate, [err], restoredPaths);
					if (single === current.candidate) continue;
					const { hit } = tryCandidate(single, [...current.keys, ...restoredPaths], restoredPaths);
					if (hit !== undefined) return hit;
				}
				if (evals >= maxEvals) break;
			}
		}
		const origEval = evaluate(orig);
		if (origEval.ok) return orig;
		let pruned = orig;
		let prunedEval = origEval;
		for (let round = 0; round < 8; round++) {
			const nextPruned = pruneFailingDroppedNulls(
				pruned,
				dropped,
				explainer.errors(prunedEval.converted, { allUnionBranches: true }),
			);
			if (nextPruned === pruned) break;
			pruned = nextPruned;
			prunedEval = evaluate(pruned);
			if (prunedEval.ok) return pruned;
		}
		return dropped;
	}

	private dropRefNulls(value: unknown, ref: string, base: string): unknown {
		const target = this.resolveRef(ref, base);
		if (target === undefined || !isSchemaObject(target.node)) return value;
		const { node, base: targetBase } = target;
		return this.reenter(this.dropState, node, value, true, () => this.dropOptionalNulls(value, node, targetBase));
	}

	private dropPropertyNulls(
		value: Record<string, unknown>,
		schema: SchemaObject,
		base: string,
	): Record<string, unknown> {
		const { properties, propertyEntries, patterns, additional, required } = this.objectMeta(schema);
		let out: Record<string, unknown> | undefined;
		const set = (key: string, next: unknown) => {
			if (next === (out ?? value)[key]) return;
			out ??= { ...value };
			out[key] = next;
		};
		for (const [key, property] of propertyEntries) {
			if (!Object.hasOwn(value, key)) continue;
			if (
				value[key] === null &&
				!required.has(key) &&
				this.passes(property, base, null) === false &&
				!this.isUnresolvedTarget(property, base)
			) {
				out ??= { ...value };
				delete out[key];
				continue;
			}
			set(key, this.dropOptionalNulls(value[key], property, base));
		}
		// Values of pattern and additional properties are walked for their own optional nulls; the keys themselves
		// are not optional properties, so they stay.
		if (patterns.length > 0 || additional !== undefined) {
			for (const key of Object.keys(value)) {
				let matched = properties !== undefined && Object.hasOwn(properties, key);
				for (const [pattern, item] of patterns) {
					if (!pattern.test(key)) continue;
					matched = true;
					set(key, this.dropOptionalNulls((out ?? value)[key], item, base));
				}
				if (!matched && additional !== undefined) set(key, this.dropOptionalNulls(value[key], additional, base));
			}
		}
		return out ?? value;
	}

	/**
	 * `value` with the optional nulls of the first branch that drops at least one null and whose resulting value the
	 * enclosing schema (including sibling properties, `allOf`, and any combined union) accepts after whole-schema
	 * conversion, so pass 2 does not turn them into values (`"null"` for a string) and `oneOf` or sibling constraints
	 * are never broken. The caller skips a schema that accepts `value` as it is, so a nullable branch's nulls stay.
	 */
	private dropBranchNulls(schema: SchemaObject, value: object, branches: readonly unknown[], base: string): unknown {
		for (const branch of branches) {
			const candidate = this.dropOptionalNulls(value, branch, base);
			if (candidate === value) continue;
			const converted = this.coerceTypes(this.convert(schema, base, candidate), schema, base);
			if (this.passes(schema, base, converted) === true) return candidate;
			const repaired = this.repairDroppedNulls(schema, base, value, candidate, converted);
			if (repaired !== value && repaired !== candidate) {
				const repairedConverted = this.coerceTypes(this.convert(schema, base, repaired), schema, base);
				if (this.passes(schema, base, repairedConverted) === true) return repaired;
			}
		}
		return value;
	}

	// ---------------------------------------------------------------------------------------------------------------
	// Pass 2: TypeBox's conversion rules
	// ---------------------------------------------------------------------------------------------------------------

	private convert(node: unknown, base: string, value: unknown, entry?: "target" | "singleton"): unknown {
		if (!isSchemaObject(node)) return value;
		if (entry !== undefined || (this.c.draft !== "7" && typeof node.$ref === "string")) {
			return this.reenter(this.convertState, node, value, entry === "target", () =>
				this.convertAt(node, base, value),
			);
		}
		return this.convertAt(node, base, value);
	}

	private convertAt(node: SchemaObject, base: string, value: unknown): unknown {
		const b = this.baseOf(node, base);
		if (typeof node.$ref !== "string") return this.convertNode(node, b, value);
		const target = this.resolveRef(node.$ref, b);
		if (target === undefined) return value;
		const next = this.convert(target.node, target.base, value, "target");
		if (this.c.draft === "7") return next;
		if (Object.is(next, value)) return this.convertNode(node, b, next);
		// In-place siblings may refer back to this node with the converted value.
		return this.reenter(this.convertState, node, next, false, () => this.convertNode(node, b, next));
	}

	/** One schema node's conversion: its first keyword among `const`, `enum`, the unions, `allOf` and `type`. */
	private convertNode(node: SchemaObject, b: string, value: unknown): unknown {
		if (Object.hasOwn(node, "const")) return convertLiteral(node.const, value);
		if (Array.isArray(node.enum)) return this.convertEnum(node, node.enum, b, value);
		// A union or intersection node may also declare members (plain JSON Schema; TypeBox's never do): they convert
		// after the branches.
		if (Array.isArray(node.anyOf)) return this.convertUnion(node, node.anyOf, b, value);
		if (Array.isArray(node.oneOf)) return this.convertUnion(node, node.oneOf, b, value);
		if (Array.isArray(node.allOf)) {
			let next = value;
			for (const member of node.allOf) next = this.convert(member, b, next);
			return this.convertMembers(node, b, next);
		}
		switch (node.type) {
			case "string":
				return orValue(tryString(value), value);
			case "number":
				return orValue(tryNumber(value), value);
			case "integer": {
				const result = tryNumber(value);
				return result === undefined ? value : Math.trunc(result.value);
			}
			case "boolean":
				return orValue(tryBoolean(value), value);
			case "null":
				return orValue(tryNull(value), value);
			case "bigint":
				return orValue(tryBigInt(value), value);
			case "undefined":
				return orValue(tryUndefined(value), value);
			case "array":
				return this.convertArray(node, b, value);
			case "object":
				return this.convertObject(node, b, value);
			case undefined:
				if (
					node.properties !== undefined ||
					node.patternProperties !== undefined ||
					isSchemaObject(node.additionalProperties)
				) {
					return this.convertObject(node, b, value);
				}
				if (node.items !== undefined || (this.c.draft !== "7" && Array.isArray(node.prefixItems)))
					return this.convertArray(node, b, value);
				return value;
			default:
				return value;
		}
	}

	/** An enum is a union of its values: a member stays, else the first value the input converts to. */
	private convertEnum(node: SchemaObject, values: readonly unknown[], base: string, value: unknown): unknown {
		if (values.some((member) => member === value)) return value;
		for (const member of values) {
			const candidate = convertLiteral(member, value);
			if (candidate !== value && this.passes(node, base, candidate) === true) return candidate;
		}
		return value;
	}

	/**
	 * A value one branch accepts stays; else the first branch's conversion that the whole union accepts. Branches are
	 * converted in order and only until one is accepted, so a later recursive branch is not entered needlessly. A node
	 * that also declares members (plain JSON Schema; TypeBox's never do) converts them into each candidate before it is
	 * checked, so a branch is not discarded for a sibling property that is converted after it.
	 */
	private convertUnion(node: SchemaObject, branches: readonly unknown[], base: string, value: unknown): unknown {
		if (branches.some((branch) => this.passes(branch, base, value) === true))
			return this.convertMembers(node, base, value);
		for (const branch of branches) {
			const candidate = this.convertMembers(node, base, this.convert(branch, base, value));
			if (this.passes(node, base, candidate) === true) return candidate;
		}
		return this.convertMembers(node, base, value);
	}

	/** The object members of a union or intersection node, when it declares any. */
	private convertMembers(node: SchemaObject, base: string, value: unknown): unknown {
		const declares =
			node.properties !== undefined ||
			node.patternProperties !== undefined ||
			node.additionalProperties !== undefined;
		return declares ? this.convertObject(node, base, value) : value;
	}

	private convertArray(node: SchemaObject, base: string, value: unknown): unknown {
		const prefix = Array.isArray(node.items)
			? node.items
			: this.c.draft !== "7" && Array.isArray(node.prefixItems)
				? node.prefixItems
				: undefined;
		if (prefix !== undefined) {
			// A tuple converts its items and never wraps a single value.
			if (!Array.isArray(value)) return value;
			const rest = Array.isArray(node.items) ? undefined : node.items;
			return mapItems(value, (item, i) => {
				const schema = i < prefix.length ? prefix[i] : rest;
				return schema === undefined ? item : this.convert(schema, base, item);
			});
		}
		if (Array.isArray(value)) {
			return node.items === undefined ? value : mapItems(value, (item) => this.convert(node.items, base, item));
		}
		// The wrapped single value is converted by the item schema with the same value: a re-entry point.
		return [this.convert(node.items, base, value, "singleton")];
	}

	private convertObject(node: SchemaObject, base: string, value: unknown): unknown {
		if (!isObject(value)) return value;
		const { properties, patterns, additional } = this.objectMeta(node);
		if (properties === undefined && patterns.length === 0 && additional === undefined) return value;
		let out: Record<string, unknown> | undefined;
		for (const key of Object.keys(value)) {
			// An undefined property counts as absent.
			if (value[key] === undefined) continue;
			let next: unknown = value[key];
			let matched = false;
			if (properties !== undefined && Object.hasOwn(properties, key)) {
				matched = true;
				next = this.convert(properties[key], base, next);
			}
			for (const [pattern, schema] of patterns) {
				if (!pattern.test(key)) continue;
				matched = true;
				next = this.convert(schema, base, next);
			}
			if (!matched && additional !== undefined) next = this.convert(additional, base, next);
			if (next !== value[key]) {
				out ??= { ...value };
				out[key] = next;
			}
		}
		return out ?? value;
	}

	// ---------------------------------------------------------------------------------------------------------------
	// Pass 3: primitive coercion by type
	// ---------------------------------------------------------------------------------------------------------------

	private coerceTypes(value: unknown, schema: unknown, base: string): unknown {
		if (!isSchemaObject(schema)) return value;
		const b = this.baseOf(schema, base);
		if (this.c.draft === "7" && typeof schema.$ref === "string") return this.coerceRefTypes(value, schema.$ref, b);
		let next = value;
		if (typeof schema.$ref === "string") next = this.coerceRefTypes(next, schema.$ref, b);
		if (Array.isArray(schema.allOf)) for (const member of schema.allOf) next = this.coerceTypes(next, member, b);
		if (Array.isArray(schema.anyOf)) next = this.coerceUnion(next, schema.anyOf, b);
		if (Array.isArray(schema.oneOf)) next = this.coerceUnion(next, schema.oneOf, b);
		const types = typesOf(schema);
		const matchesUnionMember = types.length > 1 && types.some((type) => matchesType(next, type));
		if (types.length > 0 && !matchesUnionMember) {
			for (const type of types) {
				const candidate = coercePrimitive(next, type);
				if (candidate !== next) {
					next = candidate;
					break;
				}
			}
		}
		if ((types.length === 0 || types.includes("object")) && isObject(next)) {
			next = this.coerceProperties(next, schema, b);
		}
		if ((types.length === 0 || types.includes("array")) && Array.isArray(next)) {
			next = this.coerceItems(next, schema, b);
		}
		return next;
	}

	private coerceRefTypes(value: unknown, ref: string, base: string): unknown {
		const target = this.resolveRef(ref, base);
		if (target === undefined || !isSchemaObject(target.node)) return value;
		const { node, base: targetBase } = target;
		return this.reenter(this.coerceState, node, value, true, () => this.coerceTypes(value, node, targetBase));
	}

	private coerceUnion(value: unknown, branches: readonly unknown[], base: string): unknown {
		for (const branch of branches) if (this.passes(branch, base, value) === true) return value;
		for (const branch of branches) {
			const coerced = this.coerceTypes(value, branch, base);
			if (this.passes(branch, base, coerced) === true) return coerced;
		}
		return value;
	}

	private coerceProperties(
		value: Record<string, unknown>,
		schema: SchemaObject,
		base: string,
	): Record<string, unknown> {
		const { properties, propertyEntries, patterns, additional } = this.objectMeta(schema);
		if (properties === undefined && patterns.length === 0 && additional === undefined) return value;
		let out: Record<string, unknown> | undefined;
		const set = (key: string, next: unknown) => {
			if (next === (out ?? value)[key]) return;
			out ??= { ...value };
			out[key] = next;
		};
		for (const [key, property] of propertyEntries) {
			if (key in value) set(key, this.coerceTypes(value[key], property, base));
		}
		for (const key of Object.keys(value)) {
			let matched = properties !== undefined && Object.hasOwn(properties, key);
			for (const [pattern, item] of patterns) {
				if (!pattern.test(key)) continue;
				matched = true;
				set(key, this.coerceTypes((out ?? value)[key], item, base));
			}
			if (!matched && additional !== undefined) set(key, this.coerceTypes(value[key], additional, base));
		}
		return out ?? value;
	}

	private coerceItems(value: unknown[], schema: SchemaObject, base: string): unknown[] {
		const draft = this.c.draft;
		if (schema.items === undefined && (draft === "7" || !Array.isArray(schema.prefixItems))) return value;
		return mapItems(value, (item, i) => {
			const itemSchema = itemSchemaAt(schema, i, draft);
			return isSchemaObject(itemSchema) ? this.coerceTypes(item, itemSchema, base) : item;
		});
	}
}

/**
 * The schema of an array's item at `index`: a tuple's (`prefixItems` outside draft 7, or a draft-7 `items` array) for
 * its prefix, `items` after `prefixItems`, or `items` for every item. Undefined when nothing applies.
 */
function itemSchemaAt(schema: SchemaObject, index: number, draft: "2020-12" | "7"): unknown {
	if (Array.isArray(schema.items)) return schema.items[index];
	if (draft !== "7" && Array.isArray(schema.prefixItems) && index < schema.prefixItems.length) {
		return schema.prefixItems[index];
	}
	return schema.items;
}

/** Only homogeneous arrays wrap a singleton; unions and intersections delegate conversion to their members. */
function wrapsSingleton(schema: SchemaObject, draft: "2020-12" | "7"): boolean {
	return (
		(schema.type === "array" ||
			(schema.type === undefined &&
				schema.properties === undefined &&
				schema.patternProperties === undefined &&
				!isSchemaObject(schema.additionalProperties))) &&
		!(draft !== "7" && Array.isArray(schema.prefixItems)) &&
		!Array.isArray(schema.anyOf) &&
		!Array.isArray(schema.oneOf) &&
		!Array.isArray(schema.allOf) &&
		!Array.isArray(schema.enum) &&
		!Object.hasOwn(schema, "const") &&
		typeof schema.$ref !== "string"
	);
}

/** `items` mapped by `map`; the same array when every item maps to itself. */
function mapItems(items: unknown[], map: (item: unknown, index: number) => unknown): unknown[] {
	let out: unknown[] | undefined;
	for (let i = 0; i < items.length; i++) {
		const next = map(items[i], i);
		if (next === items[i]) continue;
		out ??= items.slice();
		out[i] = next;
	}
	return out ?? items;
}

// -------------------------------------------------------------------------------------------------------------------
// TypeBox's conversions of one value (value/convert/try in TypeBox 1.3.27): a result, or undefined when there is none
// -------------------------------------------------------------------------------------------------------------------

type Converted<T> = { readonly value: T } | undefined;

function orValue(result: Converted<unknown>, value: unknown): unknown {
	return result === undefined ? value : result.value;
}

/** A literal (`const`, an enum value) taken from a value of another type that converts to exactly it. */
function convertLiteral(literal: unknown, value: unknown): unknown {
	if (literal === value) return value;
	const result =
		typeof literal === "string"
			? tryString(value)
			: typeof literal === "number"
				? tryNumber(value)
				: typeof literal === "boolean"
					? tryBoolean(value)
					: typeof literal === "bigint"
						? tryBigInt(value)
						: undefined;
	return result !== undefined && result.value === literal ? result.value : value;
}

function tryString(value: unknown): Converted<string> {
	if (typeof value === "bigint" || typeof value === "boolean" || isFiniteNumber(value))
		return { value: String(value) };
	if (value === null) return { value: "null" };
	if (typeof value === "string") return { value };
	if (value === undefined) return { value: "" };
	return undefined;
}

const MAX_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function tryNumber(value: unknown): Converted<number> {
	if (typeof value === "bigint")
		return value <= MAX_BIGINT && value >= MIN_BIGINT ? { value: Number(value) } : undefined;
	if (typeof value === "boolean") return { value: value ? 1 : 0 };
	if (isFiniteNumber(value)) return { value };
	if (value === null || value === undefined) return { value: 0 };
	if (typeof value !== "string") return undefined;
	const coerced = +value;
	if (Number.isFinite(coerced)) return { value: coerced };
	const lowercase = value.toLowerCase();
	if (lowercase === "false") return { value: 0 };
	if (lowercase === "true") return { value: 1 };
	const big = bigIntOfString(value);
	return big !== undefined && big <= MAX_BIGINT && big >= MIN_BIGINT ? { value: Number(big) } : undefined;
}

/** TypeBox's TryBigInt of a string: `12n`, `12.5` (truncated) or `12`; true and false are not reached from tryNumber. */
function bigIntOfString(value: string): bigint | undefined {
	if (/^-?(0|[1-9]\d*)n$/.test(value)) return BigInt(value.slice(0, -1));
	if (/^-?(0|[1-9]\d*)\.\d+$/.test(value)) return BigInt(value.split(".")[0]);
	if (/^-?(0|[1-9]\d*)$/.test(value)) return BigInt(value);
	return undefined;
}

/** TypeBox's TryBigInt: booleans to 1n/0n, numbers truncated, null and undefined to 0n, bigint-like strings. */
function tryBigInt(value: unknown): Converted<bigint> {
	if (typeof value === "bigint") return { value };
	if (typeof value === "boolean") return { value: value ? 1n : 0n };
	if (isFiniteNumber(value)) return { value: BigInt(Math.trunc(value)) };
	if (value === null || value === undefined) return { value: 0n };
	if (typeof value !== "string") return undefined;
	const big = bigIntOfString(value);
	if (big !== undefined) return { value: big };
	const lowercase = value.toLowerCase();
	return lowercase === "false" ? { value: 0n } : lowercase === "true" ? { value: 1n } : undefined;
}

/** TypeBox's TryUndefined: 0n, false, 0, null, `"undefined"`, `"null"`, `""` and `"0"` to undefined. */
function tryUndefined(value: unknown): Converted<undefined> {
	if (value === undefined || value === null || value === 0n || value === false || value === 0)
		return { value: undefined };
	if (typeof value !== "string") return undefined;
	const lowercase = value.toLowerCase();
	return lowercase === "undefined" || lowercase === "null" || value === "" || value === "0"
		? { value: undefined }
		: undefined;
}

function tryBoolean(value: unknown): Converted<boolean> {
	if (typeof value === "bigint") return value === 0n ? { value: false } : value === 1n ? { value: true } : undefined;
	if (typeof value === "boolean") return { value };
	if (isFiniteNumber(value)) return value === 0 ? { value: false } : value === 1 ? { value: true } : undefined;
	if (value === null || value === undefined) return { value: false };
	if (typeof value !== "string") return undefined;
	const lowercase = value.toLowerCase();
	if (lowercase === "false" || value === "0") return { value: false };
	if (lowercase === "true" || value === "1") return { value: true };
	return undefined;
}

function tryNull(value: unknown): Converted<null> {
	if (typeof value === "bigint") return value === 0n ? { value: null } : undefined;
	if (typeof value === "boolean") return value === false ? { value: null } : undefined;
	if (isFiniteNumber(value)) return value === 0 ? { value: null } : undefined;
	if (value === null || value === undefined) return { value: null };
	if (typeof value !== "string") return undefined;
	const lowercase = value.toLowerCase();
	return lowercase === "undefined" || lowercase === "null" || value === "" || value === "0"
		? { value: null }
		: undefined;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

// -------------------------------------------------------------------------------------------------------------------
// Primitive coercion by type (pass 3)
// -------------------------------------------------------------------------------------------------------------------

function typesOf(schema: SchemaObject): string[] {
	if (typeof schema.type === "string") return [schema.type];
	if (Array.isArray(schema.type)) return schema.type.filter((type): type is string => typeof type === "string");
	return [];
}

function matchesType(value: unknown, type: string): boolean {
	switch (type) {
		case "number":
			return Number.isFinite(value);
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "string":
			return typeof value === "string";
		case "null":
			return value === null;
		case "bigint":
			return typeof value === "bigint";
		case "undefined":
			return value === undefined;
		case "array":
			return Array.isArray(value);
		case "object":
			return isObject(value);
		default:
			return false;
	}
}

function coercePrimitive(value: unknown, type: string): unknown {
	switch (type) {
		case "number":
		case "integer": {
			if (value === null) return 0;
			if (typeof value === "string" && value.trim() !== "") {
				const parsed = Number(value);
				if (type === "number" ? Number.isFinite(parsed) : Number.isInteger(parsed)) return parsed;
			}
			if (typeof value === "boolean") return value ? 1 : 0;
			return value;
		}
		case "boolean":
			if (value === null) return false;
			if (value === "true" || value === 1) return true;
			if (value === "false" || value === 0) return false;
			return value;
		case "string":
			if (value === null) return "";
			if (typeof value === "number" || typeof value === "boolean") return String(value);
			return value;
		case "null":
			return value === "" || value === 0 || value === false ? null : value;
		default:
			return value;
	}
}

function restoreAtPointer(
	orig: unknown,
	cur: unknown,
	segments: readonly string[],
	atContainer: boolean,
	prefix: readonly string[],
	restoredPaths?: string[],
): unknown {
	if (segments.length === 0) {
		if (!atContainer || orig === cur) return cur;
		// uniqueItems points at the array, not at the dropped fields that made two items identical.
		if (Array.isArray(orig) && Array.isArray(cur)) {
			restoredPaths?.push(formatJsonPointer(prefix));
			return orig;
		}
		if (isObject(orig) && isObject(cur)) {
			for (const key of Object.keys(orig)) {
				if (!Object.hasOwn(cur, key)) {
					restoredPaths?.push(formatJsonPointer([...prefix, key]));
					return { ...cur, [key]: orig[key] };
				}
			}
		}
		return cur;
	}
	const [head, ...rest] = segments as [string, ...string[]];
	if (rest.length === 0 && !atContainer) {
		if (isObject(orig) && isObject(cur) && Object.hasOwn(orig, head) && !Object.hasOwn(cur, head)) {
			restoredPaths?.push(formatJsonPointer([...prefix, head]));
			return { ...cur, [head]: orig[head] };
		}
		return cur;
	}
	if (isObject(orig) && isObject(cur) && Object.hasOwn(orig, head) && Object.hasOwn(cur, head)) {
		const updated = restoreAtPointer(orig[head], cur[head], rest, atContainer, [...prefix, head], restoredPaths);
		return updated === cur[head] ? cur : { ...cur, [head]: updated };
	}
	if (Array.isArray(orig) && Array.isArray(cur)) {
		const idx = Number(head);
		if (Number.isInteger(idx) && idx >= 0 && idx < orig.length && idx < cur.length) {
			const updated = restoreAtPointer(orig[idx], cur[idx], rest, atContainer, [...prefix, head], restoredPaths);
			if (updated !== cur[idx]) {
				const copy = cur.slice();
				copy[idx] = updated;
				return copy;
			}
		}
	}
	return cur;
}

function restoreMissingFromErrors(
	orig: unknown,
	cur: unknown,
	errors: readonly ValidationError[],
	restoredPaths?: string[],
): unknown {
	let next = cur;
	for (const err of errors) {
		const segments = parseJsonPointer(err.path);
		const atContainer = err.keyword === "minProperties" || err.keyword === "uniqueItems";
		next = restoreAtPointer(orig, next, segments, atContainer, [], restoredPaths);
	}
	return next;
}

function restoreEachMissingProperty(
	orig: unknown,
	cur: unknown,
	pointer: string,
): Array<{ candidate: unknown; path: string }> {
	const segments = parseJsonPointer(pointer);
	let origNode: unknown = orig;
	let curNode: unknown = cur;
	for (const seg of segments) {
		if (isObject(origNode) && isObject(curNode) && Object.hasOwn(origNode, seg) && Object.hasOwn(curNode, seg)) {
			origNode = origNode[seg];
			curNode = curNode[seg];
		} else if (Array.isArray(origNode) && Array.isArray(curNode)) {
			const idx = Number(seg);
			if (!Number.isInteger(idx) || idx < 0 || idx >= origNode.length || idx >= curNode.length) return [];
			origNode = origNode[idx];
			curNode = curNode[idx];
		} else {
			return [];
		}
	}
	if (!isObject(origNode) || !isObject(curNode) || origNode === curNode) return [];
	const results: Array<{ candidate: unknown; path: string }> = [];
	for (const key of Object.keys(origNode)) {
		if (Object.hasOwn(curNode, key)) continue;
		const restoredPaths: string[] = [];
		const candidate = restoreAtPointer(orig, cur, [...segments, key], false, [], restoredPaths);
		if (candidate !== cur && restoredPaths.length > 0) {
			results.push({ candidate, path: restoredPaths[0] });
		}
	}
	return results;
}

function deleteDroppedAtPointer(cur: unknown, dropped: unknown, segments: readonly string[]): unknown {
	if (segments.length === 0) return cur;
	const [head, ...rest] = segments as [string, ...string[]];
	if (isObject(cur) && isObject(dropped) && Object.hasOwn(cur, head)) {
		if (!Object.hasOwn(dropped, head)) {
			const copy = { ...cur };
			delete copy[head];
			return copy;
		}
		if (rest.length > 0) {
			const updated = deleteDroppedAtPointer(cur[head], dropped[head], rest);
			return updated === cur[head] ? cur : { ...cur, [head]: updated };
		}
	}
	if (Array.isArray(cur) && Array.isArray(dropped) && rest.length > 0) {
		const idx = Number(head);
		if (Number.isInteger(idx) && idx >= 0 && idx < cur.length && idx < dropped.length) {
			const updated = deleteDroppedAtPointer(cur[idx], dropped[idx], rest);
			if (updated !== cur[idx]) {
				const copy = cur.slice();
				copy[idx] = updated;
				return copy;
			}
		}
	}
	return cur;
}

function pruneFailingDroppedNulls(cur: unknown, dropped: unknown, errors: readonly ValidationError[]): unknown {
	let next = cur;
	for (const err of errors) {
		if (err.keyword === "required" || err.keyword === "minProperties" || err.keyword === "dependentRequired") {
			continue;
		}
		const segments = parseJsonPointer(err.path);
		if (segments.length > 0) {
			next = deleteDroppedAtPointer(next, dropped, segments);
		}
	}
	return next;
}
