// The text naming a model among its provider's models: its name, plus its provider-local id when another of that
// provider has the same name. Shared by the picker's choices, selected labels, Home, Change model, and @model suggestions.

import type { ModelInfo, ProviderId, ProviderRows } from "./contract.ts";

/** The names more than one model of `models` has. */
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

/** `info`'s label among its provider's models, with its id when `repeated` holds its name. */
export function modelLabelOf(info: ModelInfo, repeated: ReadonlySet<string>): string {
	return repeated.has(info.name) ? `${info.name} (${info.model})` : info.name;
}

/** `info`'s label among `rows` for its provider `provider`: its name, or its name and id when names collide there. */
export function modelLabelIn(rows: readonly ProviderRows[] | undefined, provider: ProviderId, info: ModelInfo): string {
	const row = rows?.find((each) => each.provider === provider);
	return row === undefined ? info.name : modelLabelOf(info, repeatedModelNames(row.models));
}
