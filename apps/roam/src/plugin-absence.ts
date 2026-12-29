// Authoritative permanent-absence check for plugins (`store.ts` and `plugin-info-object.ts`): determines when an
// unregistered plugin is confirmed permanently uninstalled so its fixed orphans may be removed without risking data
// loss during temporary disablement, broken manifests, discovery problems, or suppressed plugin roots.

import type { PluginName, PluginOrigin, PluginRow, ProblemRow } from "@earendil-works/pi-roam/v1";
import type { DiscoveryRows } from "@earendil-works/pi-roam/v1/server";
import type { AppliedIdentity } from "./applied-plugins.ts";
import { excludedNames } from "./excluded-names.ts";
import { reservedName } from "./plugin-manifest.ts";
import type { PluginRows } from "./plugin-rows.ts";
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

/** Subset of `PluginRows` read when computing absence (minimal test doubles may omit optional fields). */
export type AbsencePluginRows = Partial<
	Pick<PluginRows, "all" | "applied" | "claims" | "problems" | "ownFoldersSearched" | "rootOrigins">
>;

type Obscured = {
	builtIn: boolean;
	thirdParty: boolean;
};

/**
 * Computes `PluginAbsenceState` atomically from one `PluginRows` snapshot (`all`, `problems`, `claims`, `rootOrigins`,
 * `ownFoldersSearched`, and `applied()`), falling back to `discovery` only for minimal test doubles that omit fields on
 * `rows()`. Optional `rememberedApplied` retains applied-metadata identity for cold-startup unreadable folders while
 * those folders remain in discovery, even if `applied()` later drops them.
 */
export function computePluginAbsence(
	discovery: DiscoveryRows | undefined,
	pluginRows: AbsencePluginRows | undefined,
	rememberedApplied?: Map<string, PluginName>,
): PluginAbsenceState {
	const rows: readonly PluginRow[] = pluginRows?.all ?? discovery?.plugins ?? [];
	const problems: readonly ProblemRow[] = pluginRows?.problems ?? discovery?.problems ?? [];
	const excluded = new Set(excludedNames(rows));
	const present = new Set<PluginName>(excluded);
	const appliedByFolder = indexAppliedFolders(pluginRows?.applied?.(), present);
	const { currentFolders, rootOrigins } = indexDiscoveredRoots(rows);
	// Fail closed for third-party plugins unless this discovery snapshot explicitly confirms owner roots were searched.
	const obscured: Obscured = { builtIn: false, thirdParty: pluginRows?.ownFoldersSearched !== true };

	collectClaimsOrRows(rows, pluginRows?.claims, appliedByFolder, rememberedApplied, present, obscured);
	pruneRemembered(rememberedApplied, currentFolders);
	applyDiscoveryProblems(problems, pluginRows?.rootOrigins, rootOrigins, obscured);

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
export function samePluginAbsenceState(a: PluginAbsenceState | undefined, b: PluginAbsenceState): boolean {
	if (a === undefined) {
		return false;
	}
	return (
		a.obscureBuiltIn === b.obscureBuiltIn &&
		a.obscureThirdParty === b.obscureThirdParty &&
		samePluginSet(a.excluded, b.excluded) &&
		samePluginSet(a.present, b.present)
	);
}

function indexAppliedFolders(applied: AppliedIdentity | undefined, present: Set<PluginName>): Map<string, PluginName> {
	const byFolder = new Map<string, PluginName>();
	if (applied === undefined) {
		return byFolder;
	}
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

function collectClaimsOrRows(
	rows: readonly PluginRow[],
	claims: PluginRows["claims"],
	appliedByFolder: ReadonlyMap<string, PluginName>,
	rememberedApplied: Map<string, PluginName> | undefined,
	present: Set<PluginName>,
	obscured: Obscured,
): void {
	if (claims !== undefined) {
		for (const name of claims.names) {
			present.add(name);
		}
		for (const folder of claims.unclaimed) {
			markUnclaimed(folder.root, folder.dir, folder.origin, appliedByFolder, rememberedApplied, present, obscured);
		}
		return;
	}
	for (const row of rows) {
		if (row.manifest !== null) {
			if (row.origin === "earendil" || !reservedName(row.manifest.name)) {
				present.add(row.manifest.name);
			}
		} else {
			markUnclaimed(row.root, row.dir, row.origin, appliedByFolder, rememberedApplied, present, obscured);
		}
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
	configuredRootOrigins: ReadonlyMap<string, PluginOrigin | "per_plugin"> | undefined,
	inferredRootOrigins: ReadonlyMap<string, ReadonlySet<PluginOrigin>>,
	obscured: Obscured,
): void {
	// Discovery problems (such as malformed package.json or unreadable plugin folders) mean that root's plugin set is
	// incomplete: classify from the configured root's origin first (so an empty third-party root only obscures
	// third-party plugins without blocking unrelated built-in orphans), falling back to inferred origins or both.
	for (const problem of problems) {
		const configured = configuredRootOrigins?.get(problem.root);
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
