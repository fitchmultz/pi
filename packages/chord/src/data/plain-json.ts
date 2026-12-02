// Plain JSON compared without text (AGENTS.md: never compare values by serializing them): whether a value read from
// plugin code is equal to one read before. Values are plain data, immutable by convention (the owner's rules of the
// hot-path pass: plain objects and arrays, data properties only, nothing a JSON text cannot hold).

/**
 * Whether `value` is the plain JSON `kept` is (a value read before), as their canonical JSON texts were the same: object keys in any order,
 * `-0` as `0`, a field that is missing other than one that is `undefined`. `skip` names a key of the outer objects left
 * out of both. Allocates nothing up to `RECURSION_LIMIT` and counts nothing: its caller counts the walk.
 */
export function sameJson(kept: unknown, value: unknown, skip?: string): boolean {
	return sameNested(kept, value, skip, 0);
}

/** Depth past which `sameNested` switches to an explicit stack so deep values never overflow V8's call stack. */
const RECURSION_LIMIT = 64;

function sameNested(kept: unknown, value: unknown, skip: string | undefined, depth: number): boolean {
	if (kept === value) return true;
	if (typeof kept !== "object" || kept === null || typeof value !== "object" || value === null) return false;
	if (depth >= RECURSION_LIMIT) return sameIterative(kept, value);
	if (Array.isArray(kept)) {
		if (!Array.isArray(value) || kept.length !== value.length) return false;
		// Indexed: a for-of allocates an iterator per list.
		for (let index = 0; index < kept.length; index++) {
			if (!sameNested(kept[index], value[index], undefined, depth + 1)) return false;
		}
		return true;
	}
	if (Array.isArray(value)) return false;
	const left = kept as { readonly [key: string]: unknown };
	const right = value as { readonly [key: string]: unknown };
	let keys = 0;
	// for-in: `Object.keys` allocates its list. Own keys only: a `__proto__` key is a key.
	for (const key in right) {
		if (key === skip) continue;
		if (!Object.hasOwn(left, key) || !sameNested(left[key], right[key], undefined, depth + 1)) return false;
		keys++;
	}
	for (const key in left) if (key !== skip) keys--;
	return keys === 0;
}

function sameIterative(kept: unknown, value: unknown): boolean {
	// Flat pair stack (left, right) avoids per-node tuple allocations on deep walks.
	const stack: unknown[] = [kept, value];
	while (stack.length > 0) {
		const rightValue = stack.pop();
		const leftValue = stack.pop();
		if (leftValue === rightValue) continue;
		if (
			typeof leftValue !== "object" ||
			leftValue === null ||
			typeof rightValue !== "object" ||
			rightValue === null
		) {
			return false;
		}
		if (Array.isArray(leftValue)) {
			if (!Array.isArray(rightValue) || leftValue.length !== rightValue.length) return false;
			for (let index = 0; index < leftValue.length; index++) {
				if (leftValue[index] !== rightValue[index]) stack.push(leftValue[index], rightValue[index]);
			}
			continue;
		}
		if (Array.isArray(rightValue)) return false;
		const left = leftValue as { readonly [key: string]: unknown };
		const right = rightValue as { readonly [key: string]: unknown };
		let keys = 0;
		for (const key in right) {
			if (!Object.hasOwn(left, key)) return false;
			if (left[key] !== right[key]) stack.push(left[key], right[key]);
			keys++;
		}
		for (const _key in left) keys--;
		if (keys !== 0) return false;
	}
	return true;
}
