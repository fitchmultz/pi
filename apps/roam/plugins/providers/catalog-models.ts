// The models of a catalog that Pi Roam uses (`usableModels`), and how a login's own catalog is stored
// (`AccountCatalog`). One check for every trust boundary a catalog crosses: pi.dev's answer and the saved file, a
// login's catalog from its provider (OpenRouter's per-key list, a Radius gateway's) before it is stored. How many
// models were left out is logged, never which: the rest of the catalog stays usable.

import { arr, num, obj, opt, type Static, str, unknown } from "@earendil-works/pi-roam/v1";
import { type AnyModel, isUsableCatalogModel, type ModelType } from "@earendil-works/pi-roam/v1/server";

/** The model types this pi-ai reads: pi.dev answers the typed catalog for them, the chat-only one without. */
export const CATALOG_MODEL_TYPES: readonly ModelType[] = ["chat", "image", "classifier"];

/**
 * A login's model catalog as Pi Roam stores it (a `json(...)` cell's shape): its models (pi-ai's definitions, checked
 * with `usableModels` before they are stored), when it was last checked (Pi Roam's clock as it saves a check, never
 * pi-ai's time; 0: never, so due at once), the `Last-Modified` of the pi.dev catalog it was built from (OpenRouter's,
 * which follows pi.dev's), and where it came from (Radius: its gateway's origin). Pi Roam's own shape, not pi-ai's
 * `ModelsStoreEntry`: an adapter copies each field by name, so a field pi-ai adds or changes is a type error there or
 * left out on purpose. Declared here and re-exported by the contract file: the plugin's own store imports it, and the
 * contract file imports the store through `piAiFlow`.
 */
export const AccountCatalog = obj({
	models: arr(unknown()),
	checkedAt: num(),
	catalogAt: opt(num()),
	source: opt(str()),
});

/** A login's model catalog as stored (see `AccountCatalog`). */
export type AccountCatalog = Static<typeof AccountCatalog>;

/** `entries`' usable models, in their order (see the file's head); `source` names them in the log. */
export function usableModels(entries: readonly unknown[], source: string): AnyModel[] {
	const models: AnyModel[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		if (!isUsableCatalogModel(entry) || seen.has(entry.id)) continue;
		seen.add(entry.id);
		models.push(entry);
	}
	const dropped = entries.length - models.length;
	if (dropped > 0) console.info(`providers: ${source}: ${dropped} of its models left out (malformed or repeated)`);
	return models;
}
