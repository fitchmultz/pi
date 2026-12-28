// The keeper of models.json (`ModelsKeeper`, the things layer's `keepThingsFrom`): one kept model provider per entry
// of `providers`, keyed by its name in the file. An entry named as a pi-ai built-in provider is a provider of that
// built-in kind (`anthropic`), any other a compatible endpoint (`ollama`). Each entry is checked whole (`checkConfig`,
// from a file, at its layer); one that fails is that entry's refusal, value-free, never a rejection of the pass. The
// file is the one copy of a kept provider's configuration: a keep writes nothing of it; its `update` only settles the
// credential's destination (`settleKept`: a stored credential signed in for another route than the entry gives is
// cleared, fenced by the generation). Kept makes run as the machine's owner. The declarations go to `KeptDeclarations`,
// so device policy judges kept makes as people's.

import {
	type ConfigLayer,
	type Context,
	contribute,
	type FacetHost,
	type JsonValue,
	type PiRoamPrincipal,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	type ConfigGeneration,
	KeptDeclarations,
	type KeptState,
	keepThingsFrom,
	keptEntry,
	keyedThingId,
	type LayerEntry,
	type LayerValue,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { type CheckKind, checkConfig } from "./check-config.ts";
import { ModelProviderTypes } from "./contract.server.ts";
import {
	BUILT_IN_PROVIDERS,
	builtInModelProviders,
	CompatibleKind,
	type ProviderId,
	type ProviderTypeId,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { ModelsFile } from "./models-file.ts";
import type { FileProviderValue, ModelsFileValue } from "./models-file-schema.ts";
import { ModelProviderStore, ModelsKeeper } from "./own.server.ts";
import { providersPlugin } from "./plugin.ts";
import { apisOf } from "./provider-apis.ts";
import { routeOf } from "./provider-config.ts";

/** Serves `ModelsKeeper` on `host`, and contributes its declarations to `KeptDeclarations`. */
export function serveModelsKeeper(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(ModelsKeeper, (_params, self) => {
		const things = self.get(Things, {});
		const store = self.get(ModelProviderStore, {});
		const types = self.registry(ModelProviderTypes);
		const preparedByLayer = new Map<ConfigLayer, Map<string, string>>();
		const previousByThing = new Map<ThingId, string>();
		let piId: WorkspaceId | undefined;
		let kept: KeptState | undefined;
		const piOf = async (context: Context): Promise<WorkspaceId> => {
			piId ??= await things.pi({}, context);
			return piId;
		};
		const snapshotSettledNames = () => {
			if (kept === undefined || piId === undefined) return;
			const settled = new Set(kept.settled.value);
			for (const declaration of kept.declarations.value) {
				const thing = keyedThingId(piId, { kind: "keyed", thingKind: declaration.kind, key: declaration.key });
				if (!settled.has(thing) || previousByThing.has(thing)) continue;
				const name = preparedByLayer.get(declaration.layer)?.get(`${declaration.kind}\0${declaration.key}`);
				if (name !== undefined) previousByThing.set(thing, name);
			}
		};
		/**
		 * Settles the credential's destination and updates the thing's display name for `entry` when it was not
		 * manually renamed, fenced by `generation`.
		 */
		const update: EntryUpdate =
			(entry, { defaultName, desiredName }) =>
			async (thing: ThingId, generation: ConfigGeneration, context: Context) => {
				// A kept thing of a model provider kind: a model provider.
				const provider = thing as ProviderId;
				await store.settleKept({ provider, generation, route: routeOf(entry) }, context);
				const currentName = await things.nameOf({ thing }, context);
				if (currentName !== null) {
					const storedName = await store.keptName({ provider, generation }, context);
					const previousName = storedName ?? previousByThing.get(thing) ?? null;
					if (shouldRenameKeptProvider(currentName, defaultName, previousName, desiredName)) {
						await things.rename({ thing, name: desiredName }, context);
						await store.setKeptName({ provider, generation, name: desiredName }, context);
						previousByThing.set(thing, desiredName);
					} else if (currentName === desiredName && storedName === null && !previousByThing.has(thing)) {
						await store.setKeptName({ provider, generation, name: desiredName }, context);
						previousByThing.set(thing, desiredName);
					}
				}
			};
		/** The check kind of a built-in kind's entry: its pi-ai provider's APIs (loaded); `undefined`: it can't load. */
		const builtInCheck = async (providerType: string): Promise<CheckKind | undefined> => {
			// Named by a built-in kind: a pi-ai provider's id.
			const type = types.value.get(providerType as ProviderTypeId)?.value;
			if (type === undefined) return undefined;
			try {
				return { kind: "built-in", providerType, apis: apisOf(await type.load()) };
			} catch {
				return undefined;
			}
		};
		kept = keepThingsFrom(self, ModelsFile, {
			keeper: providersPlugin.name,
			reporter: providersPlugin.id("keeper"),
			// Its kinds' registration is part of the pass's wake.
			kinds: [...builtInModelProviders().map((Kind) => Kind.name), CompatibleKind.name],
			// The preparation reads nothing but the file (and the providers it loads, never refused for long).
			dependencies: [],
			// A built-in kind's making needs a person: the machine's owner makes the kept ones.
			by: async (_ctx, context) => ({ kind: "person", person: await things.owner({}, context) }),
			pointer: pointerOf,
			rawEntries: rawEntriesOf,
			entries: async (read, _ctx, context) => {
				await piOf(context);
				snapshotSettledNames();
				const entries = await layerEntries(read, builtInCheck, update);
				const names = new Map<string, string>();
				for (const item of entries.values()) {
					if (item.kind === "entry") {
						names.set(`${item.entry.thingKind}\0${item.entry.key}`, item.entry.name);
					}
				}
				preparedByLayer.set(read.layer, names);
				return entries;
			},
		});
		self.on(kept.settled, async ({ value }, ctx) => {
			const pi = await piOf(ctx);
			const settled = new Set(value);
			for (const declaration of kept.declarations.value) {
				const thing = keyedThingId(pi, { kind: "keyed", thingKind: declaration.kind, key: declaration.key });
				if (!settled.has(thing)) continue;
				const name = preparedByLayer.get(declaration.layer)?.get(`${declaration.kind}\0${declaration.key}`);
				if (name === undefined) continue;
				const currentName = await things.nameOf({ thing }, ctx);
				if (currentName !== name) continue;
				if (!previousByThing.has(thing)) previousByThing.set(thing, name);
				await store.recordInitialKeptName({ provider: thing as ProviderId, name }, ctx);
			}
		});
		return kept;
	});
	// Policy judges kept makes by the keeper's declarations.
	contribute(host, providersPlugin.id("kept-declarations"), (self) =>
		self.contribute(KeptDeclarations, self.get(ModelsKeeper, {}).declarations),
	);
}

/** A layer's raw entries: the `providers` record itself, by file key, found by own keys only. */
export function rawEntriesOf({ value }: LayerValue<ModelsFileValue, ModelsFileValue>): Record<string, JsonValue> {
	// A JSON record: the reader parsed the file (`map(unknown())` in the root's schema).
	return value.providers as Record<string, JsonValue>;
}

/** The default and configured display names of a kept provider entry. */
export type KeptProviderNames = {
	readonly defaultName: string;
	readonly desiredName: string;
};

/**
 * Whether an existing kept provider named `currentName` should be renamed to `desiredName` when `models.json`
 * updates: rename only while it still carries either its default key/provider name or the last file-managed name,
 * preserving intentional manual renames.
 */
export function shouldRenameKeptProvider(
	currentName: string,
	defaultName: string,
	previousKeptName: string | null,
	desiredName: string,
): boolean {
	if (currentName === desiredName) return false;
	return currentName === defaultName || (previousKeptName !== null && currentName === previousKeptName);
}

/** What a kept entry's `update` does for its checked entry: settles its credential's destination and display name. */
export type EntryUpdate = (
	entry: FileProviderValue,
	names: KeptProviderNames,
) => (thing: ThingId, generation: ConfigGeneration, context: Context) => Promise<void>;

/**
 * Layer `read`'s entries by file key, each as `entryOf` keeps it (a built-in kind's checked with `builtInCheck`); never
 * rejects for one entry.
 */
export async function layerEntries(
	read: LayerValue<ModelsFileValue, ModelsFileValue>,
	builtInCheck: (providerType: string) => Promise<CheckKind | undefined>,
	update: EntryUpdate,
): Promise<Map<string, LayerEntry>> {
	const entries = new Map<string, LayerEntry>();
	for (const [key, raw] of Object.entries(rawEntriesOf(read))) {
		entries.set(key, await entryOf(read, key, raw, builtInCheck, update));
	}
	return entries;
}

/**
 * Entry `raw` named `key` of layer `read` as the keeper keeps it: a provider of the built-in kind named `key`, else a
 * compatible endpoint, once its configuration passes the one check; else why not (refused), or waiting while its
 * built-in provider can't be loaded.
 */
async function entryOf(
	read: LayerValue<ModelsFileValue, ModelsFileValue>,
	key: string,
	raw: JsonValue,
	builtInCheck: (providerType: string) => Promise<CheckKind | undefined>,
	update: EntryUpdate,
): Promise<LayerEntry> {
	// The built-in provider named `key` (its place in the list is its kind's): one walk of the list.
	const at = BUILT_IN_PROVIDERS.findIndex(({ providerType }) => providerType === key);
	const BuiltIn = at < 0 ? undefined : builtInModelProviders()[at];
	const kind = BuiltIn === undefined ? ({ kind: "compatible" } as const) : await builtInCheck(key);
	if (kind === undefined)
		return { kind: "waiting", reason: messages.in(undefined).render(messages.message("keeperWaiting")) };
	const checked = checkConfig(kind, raw, { kind: "file", layer: read.layer, key });
	if (checked.kind === "refused") {
		return { kind: "refused", reason: messages.in(undefined).render(checked.reason) };
	}
	const note = checked.ignored.map((ignored) => messages.in(undefined).render(ignored)).join("; ");
	const defaultName = BuiltIn === undefined ? key : BUILT_IN_PROVIDERS[at]!.name;
	const desiredName = checked.config.name ?? defaultName;
	const common = {
		key,
		name: desiredName,
		input: {},
		prepared: {},
		layer: read.layer,
		update: update(checked.config, { defaultName, desiredName }),
	};
	const entry = BuiltIn === undefined ? keptEntry(CompatibleKind, common) : keptEntry(BuiltIn, common);
	return note === "" ? { kind: "entry", entry } : { kind: "entry", entry, note };
}

/** Where entry `key` is in a layer's value: its JSON pointer, escaped. */
export function pointerOf(key: string): string {
	return `/providers/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}
