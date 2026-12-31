// Narrows fixture lookups and test process IDs without assuming they exist.

import assert from "node:assert/strict";

export function defined<T>(value: T, label = "test fixture"): NonNullable<T> {
	assert.ok(value !== undefined && value !== null, `expected ${label} to exist`);
	return value;
}
