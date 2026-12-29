// The text naming a model among its provider's models: its name, plus its provider-local id when another of that
// provider has the same name. Shared by the picker's choices, selected labels, Home, Change model, and @model suggestions.

import type { ModelInfo } from "./contract.ts";

/** The names more than one model of `models` has, for lists labelling every model in one pass. */
export function repeatedModelNames(models: readonly ModelInfo[]): ReadonlySet<string> {
	const seen = new Set<string>();
	const repeated = new Set<string>();
	for (const info of models) {
		if (seen.has(info.name)) {
			repeated.add(info.name);
		} else {
			seen.add(info.name);
		}
	}
	return repeated;
}

/** `info`'s label, with its id in parentheses when another model shares its name. */
export function modelLabel(info: ModelInfo, repeated: boolean): string {
	return repeated ? `${info.name} (${info.model})` : info.name;
}

/** `info`'s label among its provider's `models`, comparing another id with the same name once. */
export function modelLabelAmong(models: readonly ModelInfo[], info: ModelInfo): string {
	return modelLabel(
		info,
		models.some((other) => other.model !== info.model && other.name === info.name),
	);
}
