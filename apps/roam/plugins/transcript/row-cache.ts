// The rows' identity cache (the performance rule): an unchanged row stays the same object, so its memoized component
// skips. Keys not seen in a pass are dropped at its end, so the cache holds what the transcript holds.

/** Rows by key, each with the inputs it was built from. */
export class RowCache<R> {
	#rows = new Map<string, { readonly inputs: readonly unknown[]; readonly row: R }>();
	#seen = new Map<string, { readonly inputs: readonly unknown[]; readonly row: R }>();
	#version = 0;

	/** A new version of mutable row-building state, never reused even if a suffix is replayed. */
	nextVersion(): number {
		return ++this.#version;
	}

	/** The row of `key` built from `inputs`: the kept one when every input is the same, else `build()`'s. */
	row(key: string, inputs: readonly unknown[], build: () => R, same?: (row: R) => boolean): R {
		const kept = this.#rows.get(key) ?? this.#seen.get(key);
		const sameInputs =
			kept !== undefined &&
			kept.inputs.length === inputs.length &&
			kept.inputs.every((input, i) => input === inputs[i]);
		const row = sameInputs || (kept !== undefined && same?.(kept.row) === true) ? kept!.row : build();
		this.#seen.set(key, sameInputs ? kept! : { inputs, row });
		return row;
	}

	/** Ends a pass. A suffix rebuild only replaces the previous rows of that suffix. */
	sweep(replaced?: readonly { readonly key: string }[]): void {
		if (replaced === undefined) this.#rows = this.#seen;
		else {
			for (const row of replaced) if (!this.#seen.has(row.key)) this.#rows.delete(row.key);
			for (const [key, entry] of this.#seen) this.#rows.set(key, entry);
		}
		this.#seen = new Map();
	}
}
