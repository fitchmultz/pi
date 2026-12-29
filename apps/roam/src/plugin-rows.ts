// The last judged discovery's rows as server code looks them up (target §21, "Plugins"): by manifest name, by Chord
// name and root, the plugins requiring a name, where a plugin's files are, and what a by-name action may take.
//
// A by-name action (a switch, Check again) moves no name to another folder: it takes the folder holding the name now
// only when every kind runs that name there, or nowhere, and runs nothing else under the Chord names it would rebuild.
// Anything else (a renamed or replaced folder, the Pi's own copy appearing over a shared one that runs, or going) is
// refused `moved`; two folders claiming the name `ambiguous`; a name only a shadowed copy holds `shadowed`. A full
// Apply delivers each of those.

import type {
	AppliedChange,
	ApplyWhy,
	PluginMarks,
	PluginName,
	PluginOrigin,
	PluginPath,
	PluginRow,
	ProblemRow,
} from "@earendil-works/pi-roam/v1";
import type { OwedState } from "@earendil-works/pi-roam/v1/server";
import type { AppliedFolder, AppliedIdentity } from "./applied-plugins.ts";
import type { PluginLocation } from "./plugin-files.ts";
import { reservedName } from "./plugin-manifest.ts";
import type { FolderVerdict, SelectionSnapshot } from "./plugin-selection.ts";

/** An unreadable plugin folder (`manifest === null` and no `PluginSelection` claim): its root, dir, and origin. */
export type UnclaimedPluginFolder = {
	readonly root: string;
	readonly dir: string;
	readonly origin: PluginOrigin;
};

/**
 * The folders' claimed plugin names from `PluginSelection` (including refused manifests' readable names and last-seen
 * folder claims), plus any plugin folders with neither a readable manifest nor a claim.
 */
export type PluginClaims = {
	readonly names: ReadonlySet<PluginName>;
	readonly unclaimed: readonly UnclaimedPluginFolder[];
};

/**
 * Atomic, complete discovery snapshot from a real `PluginSelection.judge(...)` pass (`null` when no real discovery
 * pass has completed, such as `idlePluginsView` or before initial sync). Every field comes from the same pass.
 */
export type PluginDiscoverySnapshot = {
	readonly rows: readonly PluginRow[];
	readonly problems: readonly ProblemRow[];
	readonly claims: PluginClaims;
	readonly ownFoldersSearched: boolean;
	readonly rootOrigins: ReadonlyMap<string, PluginOrigin | "per_plugin">;
};

/** What a by-name action takes, with its capture (`winner` and the other `claimants`), or why it is refused. */
export type NameScope =
	| {
			readonly kind: "scope";
			/** The folder holding the name in the fresh snapshot: what the action targets. */
			readonly winner: AppliedFolder;
			/** The other folders claiming the name now (a shadowed copy); none recorded elsewhere. */
			readonly claimants: readonly AppliedFolder[];
	  }
	| {
			readonly kind: "refused";
			readonly why: "ambiguous" | "moved" | "shadowed";
			readonly plugins: readonly PluginPath[];
	  };

/** The last judged discovery's rows and their lookups, with the applied identity they were made with. */
export type PluginRows = {
	readonly all: readonly PluginRow[];
	/** The chosen row holding `name`, never a shadowed or refused one. */
	byName(name: PluginName): PluginRow | undefined;
	/** The row of `plugin` under `root`; without `root`, the one that isn't shadowed (a Chord name's winner). */
	byPath(plugin: PluginPath, root?: string): PluginRow | undefined;
	/** The chosen plugins whose `requires` names `name`, by name. */
	neededBy(name: PluginName): readonly PluginName[];
	/** Where `plugin`'s files are (as `byPath` finds its row), for the shared reader. */
	location(plugin: PluginPath, root?: string): PluginLocation | undefined;
	/** The folders each host kind runs. */
	applied(): AppliedIdentity;
	/** What a by-name action takes, with its capture, or why it is refused (the file's head). */
	scopeOf(name: PluginName): NameScope;
	/** The capture of one folder (Check again on a folder without a name), or `undefined` when it isn't listed. */
	folderScope(plugin: PluginPath, root: string): NameScope | undefined;
	/** Atomic discovery snapshot for absence evaluation (`null` until a real `PluginSelection.judge` pass runs). */
	readonly discovery: PluginDiscoverySnapshot | null;
};

/** `snapshot`'s rows with their lookups, `applied` the identity they answer by-name actions with. */
export function pluginRows(snapshot: SelectionSnapshot, applied: AppliedIdentity): PluginRows {
	const index = indexOf(snapshot);
	return {
		all: snapshot.rows,
		byName: (name) => index.byName.get(name),
		byPath: (plugin, root) => index.rows[at(index, plugin, root) ?? -1],
		neededBy: (name) => index.neededBy.get(name) ?? [],
		location: (plugin, root) => {
			const found = at(index, plugin, root);
			return found === undefined ? undefined : snapshot.locations.get(snapshot.verdicts[found]!.candidate.plugin);
		},
		applied: () => applied,
		scopeOf: (name) => scopeOf(index, applied, name),
		folderScope: (plugin, root) => {
			const found = at(index, plugin, root);
			return found === undefined ? undefined : folderScope(index, applied, found);
		},
		discovery: index.discovery,
	};
}

/** A snapshot's lookups, made once per snapshot. */
type Index = {
	readonly rows: readonly PluginRow[];
	readonly verdicts: readonly FolderVerdict[];
	readonly byName: ReadonlyMap<PluginName, PluginRow>;
	/** Each Chord name's rows, by position. */
	readonly byPath: ReadonlyMap<string, readonly number[]>;
	/** Each claimed name's folders, by position. */
	readonly claims: ReadonlyMap<PluginName, readonly number[]>;
	readonly neededBy: ReadonlyMap<PluginName, readonly PluginName[]>;
	readonly discovery: PluginDiscoverySnapshot | null;
};

/** The lookups of each snapshot: a snapshot's own, gone with it. */
const INDEXES = new WeakMap<SelectionSnapshot, Index>();

/** `snapshot`'s lookups, made at its first use. */
function indexOf(snapshot: SelectionSnapshot): Index {
	const known = INDEXES.get(snapshot);
	if (known !== undefined) return known;
	const byName = new Map<PluginName, PluginRow>();
	const byPath = new Map<string, number[]>();
	const claims = new Map<PluginName, number[]>();
	const neededBy = new Map<PluginName, PluginName[]>();
	const claimedNames = new Set<PluginName>();
	const unclaimed: UnclaimedPluginFolder[] = [];
	snapshot.rows.forEach((row, position) => {
		const verdict = snapshot.verdicts[position]!;
		const { claim } = verdict;
		if (row.verdict.kind === "chosen" && row.manifest !== null) {
			byName.set(row.manifest.name, row);
			for (const required of row.manifest.requires) {
				const dependents = neededBy.get(required);
				if (dependents === undefined) neededBy.set(required, [row.manifest.name]);
				else dependents.push(row.manifest.name);
			}
		}
		const rows = byPath.get(row.plugin);
		if (rows === undefined) byPath.set(row.plugin, [position]);
		else rows.push(position);
		if (claim !== undefined) {
			claimedNames.add(claim);
			const folders = claims.get(claim);
			if (folders === undefined) claims.set(claim, [position]);
			else folders.push(position);
		} else if (row.manifest !== null) {
			if (row.origin === "earendil" || !reservedName(row.manifest.name)) claimedNames.add(row.manifest.name);
		} else if (verdict.candidate.plugin.layout !== "file") {
			unclaimed.push({ root: row.root, dir: row.dir, origin: row.origin });
		}
	});
	for (const dependents of neededBy.values()) dependents.sort();
	const problems: ProblemRow[] = snapshot.discovery.problems.map(({ path, root, error }) => ({ path, root, error }));
	const discovery: PluginDiscoverySnapshot | null =
		snapshot.completeness === undefined
			? null
			: {
					rows: snapshot.rows,
					problems,
					claims: { names: claimedNames, unclaimed },
					ownFoldersSearched: snapshot.completeness.ownFoldersSearched,
					rootOrigins: snapshot.completeness.rootOrigins,
				};
	const index: Index = {
		rows: snapshot.rows,
		verdicts: snapshot.verdicts,
		byName,
		byPath,
		claims,
		neededBy,
		discovery,
	};
	INDEXES.set(snapshot, index);
	return index;
}

/** The position of `plugin`'s row under `root`, or without `root` of the one that isn't shadowed. */
function at(index: Index, plugin: PluginPath, root: string | undefined): number | undefined {
	const positions = index.byPath.get(plugin);
	if (positions === undefined) return undefined;
	if (root !== undefined) return positions.find((position) => index.rows[position]!.root === root);
	return positions.find((position) => index.rows[position]!.verdict.kind !== "shadowed") ?? positions[0];
}

/** What a by-name action on `name` takes, or why it is refused (the file's head). */
function scopeOf(index: Index, applied: AppliedIdentity, name: PluginName): NameScope {
	const holders = index.claims.get(name) ?? [];
	const contenders = holders.filter((position) => index.rows[position]!.verdict.kind !== "shadowed");
	// The chosen holder first; else the one folder holding it, refused.
	const chosen = contenders.find((position) => index.rows[position]!.verdict.kind === "chosen");
	const held = chosen ?? (contenders.length === 1 ? contenders[0] : undefined);
	const winner = held === undefined ? undefined : folderAt(index, held);
	const claimants = holders.filter((position) => position !== held).map((position) => folderAt(index, position));
	// By name: no kind may run the name at a folder other than the winner, nor run it with no winner now.
	const elsewhere = recordedOf(applied, (folder) => folder.name === name && !sameFolder(folder, winner));
	if (elsewhere.length > 0) return refused("moved", [...holders.map((p) => index.rows[p]!.plugin), ...elsewhere]);
	// By Chord path: no Chord name the scope rebuilds may run another folder, or another plugin, now; nor may its winner
	// run under another Chord name.
	const taken = winner === undefined ? claimants : [winner, ...claimants];
	const moved = taken.flatMap((folder) => movedAt(applied, folder, name));
	if (held !== undefined) moved.push(...carriedAt(index, applied, held));
	if (moved.length > 0) return refused("moved", moved);
	if (held === undefined && contenders.length > 1)
		return refused(
			"ambiguous",
			contenders.map((position) => index.rows[position]!.plugin),
		);
	if (winner === undefined)
		return holders.length > 0
			? refused(
					"shadowed",
					holders.map((p) => index.rows[p]!.plugin),
				)
			: refused("moved", []);
	return { kind: "scope", winner, claimants };
}

/** What Check again on the folder at `position` takes alone, or why it is refused. */
function folderScope(index: Index, applied: AppliedIdentity, position: number): NameScope {
	const folder = folderAt(index, position);
	if (index.rows[position]!.verdict.kind === "shadowed") return refused("shadowed", [folder.plugin]);
	// Named now: no kind may run that name at another folder.
	if (folder.name !== null) {
		const elsewhere = recordedOf(applied, (each) => each.name === folder.name && !sameFolder(each, folder));
		if (elsewhere.length > 0) return refused("moved", [folder.plugin, ...elsewhere]);
	}
	const moved = [...movedAt(applied, folder, folder.name), ...carriedAt(index, applied, position)];
	if (moved.length > 0) return refused("moved", moved);
	return { kind: "scope", winner: folder, claimants: [] };
}

/** The folder of the row at `position`, with the name it claims. */
function folderAt(index: Index, position: number): AppliedFolder {
	const row = index.rows[position]!;
	return { plugin: row.plugin, root: row.root, dir: row.dir, name: index.verdicts[position]!.claim ?? null };
}

/** The Chord names of the folders some kind runs that `matches`. */
function recordedOf(applied: AppliedIdentity, matches: (folder: AppliedFolder) => boolean): PluginPath[] {
	const found = new Set<PluginPath>();
	for (const folders of Object.values(applied.kinds))
		for (const folder of folders) if (matches(folder)) found.add(folder.plugin);
	return [...found];
}

/**
 * The Chord name of `folder` when some kind runs another folder under it, or a folder serving another name than
 * `name` (a folder that served none conflicts with no name).
 */
function movedAt(applied: AppliedIdentity, folder: AppliedFolder, name: PluginName | null): PluginPath[] {
	return recordedOf(
		applied,
		(each) =>
			each.plugin === folder.plugin &&
			(!sameFolder(each, folder) || (each.name !== null && name !== null && each.name !== name)),
	);
}

/**
 * The Chord names some kind runs the folder at `position` under, other than its own now (its root's link renamed): a
 * build of the new name would leave the old one running. A single-file plugin's folder is its whole root, shared by
 * every other single file there: it tells no plugin apart and is left out.
 */
function carriedAt(index: Index, applied: AppliedIdentity, position: number): PluginPath[] {
	const { plugin } = index.verdicts[position]!.candidate;
	if (plugin.layout === "file") return [];
	const folder = folderAt(index, position);
	return recordedOf(
		applied,
		(each) => each.plugin !== folder.plugin && each.root === folder.root && each.dir === folder.dir,
	);
}

/** Whether `a` and `b` are one folder as Chord runs it: the same Chord name, root and real path. */
export function sameFolder(a: AppliedFolder, b: AppliedFolder | undefined): boolean {
	// The Chord name too: a folder found under another name (its root's link renamed) is another plugin to Chord, whose
	// scoped build of the new name leaves the old one running.
	return b !== undefined && a.plugin === b.plugin && a.root === b.root && a.dir === b.dir;
}

/** A refused scope. */
function refused(why: "ambiguous" | "moved" | "shadowed", plugins: readonly PluginPath[]): NameScope {
	return { kind: "refused", why, plugins: [...new Set(plugins)] };
}

/**
 * The changes an Apply would take over every row, or what a rollout took (`built`: the folders it built or removed).
 * Records attribute reasons to actual folders. A source with no folders taken is listed on its own.
 */
export function applyChangesOf(
	rows: readonly PluginRow[],
	marks: Pick<PluginMarks, "dirty" | "install" | "restart">,
	owed: OwedState,
	built?: ReadonlySet<PluginPath>,
): AppliedChange[] {
	const byPlugin = new Map<PluginPath, PluginName>();
	const byName = new Map<PluginName, PluginPath>();
	for (const row of rows) {
		if (row.verdict.kind !== "chosen" || row.manifest === null) continue;
		byPlugin.set(row.plugin, row.manifest.name);
		byName.set(row.manifest.name, row.plugin);
	}
	const changes = new Map<string, AppliedChange>();
	const folder = (plugin: PluginPath, why: ApplyWhy) => {
		if (built !== undefined && !built.has(plugin)) return;
		const change = changes.get(plugin);
		if (change === undefined)
			changes.set(plugin, { kind: "plugin", plugin, name: byPlugin.get(plugin) ?? null, why: [why] });
		else if (change.kind === "plugin" && !change.why.includes(why)) change.why.push(why);
	};
	for (const plugin of marks.dirty) folder(plugin, "files");
	const restart = new Set(marks.restart);
	for (const plugin of marks.install) if (!restart.has(plugin)) folder(plugin, "install");
	for (const [key, on] of Object.entries(owed.plugins)) {
		// The owed state's keys are declared plugin names.
		const name = key as PluginName;
		const plugin = byName.get(name);
		if (plugin !== undefined) folder(plugin, on);
		else if (built === undefined) changes.set(`name:${name}`, { kind: "named", name, why: [on] });
	}
	if (owed.repositories.length === 0) return [...changes.values()];
	// A repository's plugins are named `<repository>` or `<repository>/…`.
	const byRepository = new Map<string, Set<PluginPath>>();
	for (const plugin of built ?? rows.map((row) => row.plugin)) {
		const repository = plugin.split("/", 1)[0]!;
		const under = byRepository.get(repository);
		if (under === undefined) byRepository.set(repository, new Set([plugin]));
		else under.add(plugin);
	}
	for (const { repository, source, why } of owed.repositories) {
		const under = byRepository.get(repository);
		if (under === undefined) changes.set(`repository:${repository}`, { kind: "repository", repository, source, why });
		else for (const plugin of under) folder(plugin, why);
	}
	return [...changes.values()];
}
