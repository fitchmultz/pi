import type { Extension, ExtensionFlag } from "./types.ts";

/** Collect committed flag definitions for CLI parsing and session reconciliation. */
export function registeredFlags(extensions: readonly Extension[]): Map<string, ExtensionFlag> {
	const flags = new Map<string, ExtensionFlag>();
	for (const extension of extensions) {
		for (const [name, flag] of extension.flags) {
			if (!flags.has(name)) {
				flags.set(name, flag);
			}
		}
	}
	return flags;
}

export function registeredFlagTypes(extensions: readonly Extension[]): Map<string, ExtensionFlag["type"]> {
	return new Map([...registeredFlags(extensions)].map(([name, flag]) => [name, flag.type]));
}

export function compatibleFlagValues(
	values: Iterable<[string, boolean | string]>,
	types: ReadonlyMap<string, ExtensionFlag["type"]>,
): Array<[string, boolean | string]> {
	return [...values].filter(([name, value]) => types.get(name) === typeof value);
}
