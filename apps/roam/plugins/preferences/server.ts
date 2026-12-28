// Serves the preference registry and the signed-in person's effective value and writes.

import {
	allow,
	checkValue,
	collectedByKey,
	constant,
	defineFacet,
	deny,
	map,
	type Preference,
	unknown,
} from "@earendil-works/pi-roam/v1";
import {
	ConfigFiles,
	configFile,
	defineConfigFile,
	isJsonValue,
	type LayerRead,
} from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "./contract.server.ts";
import { MyPreferences, PreferenceKey } from "./contract.ts";
import { PreferenceStore, serveStore } from "./store.ts";

const PreferencesFile = defineConfigFile({
	name: "preferences.json",
	format: "jsonc",
	schema: map(unknown()),
	display: {},
	reporters: [],
});

export default defineFacet((host, facet) => {
	facet.contribute(ConfigFiles, [PreferencesFile]);
	host.serve(Preferences, {
		compose: (entries, { report }) => {
			const valid = entries.map((entry) => ({
				...entry,
				value: entry.value.filter((declaration) => {
					const { name, version, schema } = declaration;
					// A declaration is plugin policy: its default and migration must match its version.
					try {
						if (
							checkValue(PreferenceKey, name) === undefined &&
							Number.isSafeInteger(version) &&
							version >= 1 &&
							version > 1 === (declaration.migrate !== undefined) &&
							checkValue(schema, declaration.default) === undefined
						)
							return true;
					} catch {
						// A malformed schema must not disable unrelated declarations.
					}
					report({ message: "invalid preference declaration", plugins: [entry.plugin] });
					return false;
				}),
			}));
			return collectedByKey(valid, ({ name }) => name, report);
		},
	});
	serveStore(host);
	host.serve(
		MyPreferences,
		({ key }, _principal, { person }, self) => {
			const store = self.get(PreferenceStore, {});
			const declarations = self.registry(Preferences);
			const defaults = self.follow(configFile(self, PreferencesFile).attach);
			const row = self.liveQuery(store.values.one, { person, key }, { first: 1 });
			return {
				current: self.derive([declarations, row, defaults], ([declared, { rows }, { layers }]) => {
					const preference = declared.get(key)?.value;
					return preference === undefined ? UNREGISTERED : effective(preference, rows[0], layers.pi, layers.admin);
				}),
				set: ({ version, value }, ctx) => store.set({ person, key, version, value }, ctx),
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "person" ? allow({ person: principal.person }) : NOT_PERSON),
		},
	);
});

const NOT_PERSON = deny("preferences: only a person has preferences");

const UNREGISTERED = { version: 0, value: null } as const;

/** Resolves a stored row under the current declaration, without rewriting older rows on read. */
function effective(
	preference: Preference,
	row: { readonly version: number; readonly value: unknown } | undefined,
	...layers: LayerRead<Record<string, unknown>>[]
) {
	const version = preference.version;
	if (row !== undefined && row.version <= preference.version) {
		try {
			const candidate =
				row.version === preference.version ? row.value : preference.migrate?.(row.value, row.version);
			if (isJsonValue(candidate) && checkValue(preference.schema, candidate) === undefined)
				return { version, value: candidate };
		} catch {
			// A plugin's migration can reject its old persisted value. Keep it and show the usable default.
		}
	}
	for (const layer of layers) {
		if (layer.kind === "absent") continue;
		const value = (layer.kind === "read" ? layer.value : layer.held?.value)?.[preference.name];
		if (isJsonValue(value) && checkValue(preference.schema, value) === undefined) return { version, value };
	}
	return { version, value: preference.default };
}
