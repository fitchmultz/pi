// Authoritative permanent-absence check for plugins (`store.ts` and `plugin-info-object.ts`): determines when an
// unregistered plugin is confirmed permanently uninstalled so its fixed orphans may be removed without risking data
// loss during temporary disablement, broken manifests, discovery problems, or suppressed plugin roots.

import type { PluginName, PluginOrigin, PluginRow, ProblemRow } from "@earendil-works/pi-roam/v1";
import type { AppliedIdentity } from "./applied-plugins.ts";
import { excludedNames } from "./excluded-names.ts";
import { reservedName } from "./plugin-manifest.ts";
import type { PluginDiscoverySnapshot } from "./plugin-rows.ts";
import { folderKey } from "./plugin-selection.ts";

/** Snapshot of plugin presence and discovery completeness used to decide permanent absence. */
export type PluginAbsenceState = {
	/** Every plugin name excluded on purpose (off, denied, or locked off). */
	readonly excluded: ReadonlySet<PluginName>;
	/** Every plugin name discovered, claimed by `PluginSelection`, or currently running in `applied()`. */
	readonly present: ReadonlySet<PluginName>;
	/** Whether built-in (`reservedName`) plugins could be obscured by an unclaimed folder or discovery problem. */
	readonly obscureBuiltIn: boolean;
	/** Whether third-party (`!reservedName`) plugins could be obscured by an unclaimed folder, problem, or unsearched own folders. */
	readonly obscureThirdParty: boolean;
};

type Obscured = {
	builtIn: boolean;
	thirdParty: boolean;
};

/**
 * Computes `PluginAbsenceState` atomically from one complete `PluginDiscoverySnapshot` (`null` when no real discovery
 * pass has completed, returning `undefined` so both built-in and third-party plugins stay protected) and `applied`.
 * Optional `rememberedApplied` retains applied-metadata identity for cold-startup unreadable folders while those
 * folders remain in discovery, even if `applied()` later drops them.
 */
export function computePluginAbsence(
	snapshot: PluginDiscoverySnapshot | null,
	applied: AppliedIdentity,
	rememberedApplied?: Map<string, PluginName>,
): PluginAbsenceState | undefined {
	if (snapshot === null) {
		return undefined;
	}
	const excluded = new Set(excludedNames(snapshot.rows));
	const present = new Set<PluginName>(excluded);
	const appliedByFolder = indexAppliedFolders(applied, present);
	const { currentFolders, rootOrigins } = indexDiscoveredRoots(snapshot.rows);
	const obscured: Obscured = { builtIn: false, thirdParty: !snapshot.ownFoldersSearched };

	for (const name of snapshot.claims.names) {
		present.add(name);
	}
	for (const folder of snapshot.claims.unclaimed) {
		markUnclaimed(folder.root, folder.dir, folder.origin, appliedByFolder, rememberedApplied, present, obscured);
	}
	pruneRemembered(rememberedApplied, currentFolders);
	applyDiscoveryProblems(snapshot.problems, snapshot.rootOrigins, rootOrigins, obscured);

	return {
		excluded,
		present,
		obscureBuiltIn: obscured.builtIn,
		obscureThirdParty: obscured.thirdParty,
	};
}

/** Whether `plugin` is confirmed permanently absent under `state` (`false` when discovery state is unknown). */
export function isPluginAbsent(state: PluginAbsenceState | undefined, plugin: PluginName): boolean {
	if (state === undefined) {
		return false;
	}
	if (state.excluded.has(plugin) || state.present.has(plugin)) {
		return false;
	}
	return reservedName(plugin) ? !state.obscureBuiltIn : !state.obscureThirdParty;
}

/** Whether two `PluginAbsenceState` snapshots produce identical exclusion and absence answers. */
export function samePluginAbsenceState(a: PluginAbsenceState | undefined, b: PluginAbsenceState | undefined): boolean {
	if (a === undefined || b === undefined) {
		return a === b;
	}
	return (
		a.obscureBuiltIn === b.obscureBuiltIn &&
		a.obscureThirdParty === b.obscureThirdParty &&
		samePluginSet(a.excluded, b.excluded) &&
		samePluginSet(a.present, b.present)
	);
}

function indexAppliedFolders(applied: AppliedIdentity, present: Set<PluginName>): Map<string, PluginName> {
	const byFolder = new Map<string, PluginName>();
	for (const folders of Object.values(applied.kinds)) {
		for (const folder of folders) {
			if (folder.name !== null) {
				byFolder.set(folderKey(folder.root, folder.dir), folder.name);
				present.add(folder.name);
			}
		}
	}
	return byFolder;
}

function indexDiscoveredRoots(rows: readonly PluginRow[]): {
	readonly currentFolders: Set<string>;
	readonly rootOrigins: Map<string, Set<PluginOrigin>>;
} {
	const currentFolders = new Set<string>();
	const rootOrigins = new Map<string, Set<PluginOrigin>>();
	for (const row of rows) {
		currentFolders.add(folderKey(row.root, row.dir));
		let origins = rootOrigins.get(row.root);
		if (origins === undefined) {
			origins = new Set<PluginOrigin>();
			rootOrigins.set(row.root, origins);
		}
		origins.add(row.origin);
	}
	return { currentFolders, rootOrigins };
}

function markUnclaimed(
	root: string,
	dir: string,
	origin: PluginOrigin,
	appliedByFolder: ReadonlyMap<string, PluginName>,
	rememberedApplied: Map<string, PluginName> | undefined,
	present: Set<PluginName>,
	obscured: Obscured,
): void {
	const key = folderKey(root, dir);
	const identified = appliedByFolder.get(key) ?? rememberedApplied?.get(key);
	if (identified !== undefined) {
		rememberedApplied?.set(key, identified);
		present.add(identified);
		return;
	}
	if (origin === "earendil") {
		obscured.builtIn = true;
	} else {
		obscured.thirdParty = true;
	}
}

function pruneRemembered(
	rememberedApplied: Map<string, PluginName> | undefined,
	currentFolders: ReadonlySet<string>,
): void {
	if (rememberedApplied === undefined) {
		return;
	}
	for (const key of rememberedApplied.keys()) {
		if (!currentFolders.has(key)) {
			rememberedApplied.delete(key);
		}
	}
}

function applyDiscoveryProblems(
	problems: readonly ProblemRow[],
	configuredRootOrigins: ReadonlyMap<string, PluginOrigin | "per_plugin">,
	inferredRootOrigins: ReadonlyMap<string, ReadonlySet<PluginOrigin>>,
	obscured: Obscured,
): void {
	// Discovery problems (such as malformed package.json or unreadable plugin folders) mean that root's plugin set is
	// incomplete: classify from the configured root's origin first (so an empty third-party root only obscures
	// third-party plugins without blocking unrelated built-in orphans), falling back to inferred origins or both.
	for (const problem of problems) {
		const configured = configuredRootOrigins.get(problem.root);
		if (configured !== undefined) {
			if (configured === "earendil") {
				obscured.builtIn = true;
			} else {
				obscured.thirdParty = true;
			}
			continue;
		}
		const origins = inferredRootOrigins.get(problem.root);
		if (origins === undefined || origins.size === 0) {
			obscured.builtIn = true;
			obscured.thirdParty = true;
			continue;
		}
		if (origins.has("earendil")) {
			obscured.builtIn = true;
		}
		if (origins.has("installed") || origins.has("yours")) {
			obscured.thirdParty = true;
		}
	}
}

function samePluginSet(a: ReadonlySet<PluginName>, b: ReadonlySet<PluginName>): boolean {
	if (a.size !== b.size) {
		return false;
	}
	for (const name of a) {
		if (!b.has(name)) {
			return false;
		}
	}
	return true;
}
