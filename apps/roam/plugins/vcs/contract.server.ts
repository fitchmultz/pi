// The version control plugin's API for backends (`@earendil-works/pi-roam/v1/server/vcs`): what a backend plugin contributes
// to `VcsBackends` so reviews read its repositories. A backend knows one system (git, jj, Sapling) and nothing of
// reviews: it answers a folder's repository, its stack, a range's files and a file's patch, each read anew on the
// machine through its execution environment. It runs the system's own program there, never a shell.

import {
	type Context,
	collect,
	type FacetSelf,
	type FolderPath,
	type Registry,
	type TableItem,
} from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import type { ChangedFiles, CommitResult, FilePatch, Stack, VcsRange, WorkingFile } from "./contract.ts";
import { vcsPlugin } from "./plugin.ts";

/** Target of a `stage` or `unstage` operation: specific repository-relative paths, or the entire working tree. */
export type WorkingTarget = { readonly kind: "all" } | { readonly kind: "paths"; readonly paths: readonly string[] };

/** Separated staged and unstaged working-tree entries returned by a backend's optional `working` method. */
export type WorkingTreeStatus = {
	readonly staged: readonly WorkingFile[];
	readonly unstaged: readonly WorkingFile[];
	readonly cut: boolean;
	readonly mergeReady?: boolean;
	readonly hasStageable?: boolean;
	readonly hasConflicts?: boolean;
};

/**
 * One version control system's backend. `name` keys it (`git`); where several claim a folder (a jj repository colocated
 * with git has a `.git` too) the highest `priority` reads it. Every call reads the machine anew; a refusal is a
 * `ChordError` with a message a person reads (`invalid`), a failure of the system's program its words.
 */
export type VcsBackend = {
	readonly name: string;
	readonly priority: number;
	/** The root of the repository holding placed folder `folder`, placed; none when it is in none of this system's. */
	readonly root: (env: ExecutionEnv, folder: FolderPath, context: Context) => Promise<FolderPath | undefined>;
	/** Repository `root`'s stack: its branch, base and revisions from the working copy back to the base. */
	readonly stack: (env: ExecutionEnv, root: FolderPath, context: Context) => Promise<Stack>;
	/**
	 * The files `range` changed in repository `root` (`folder`: under that folder alone), each folder the range made
	 * with at least `NEW_FOLDER_FILES` files as one entry in place of its files; refused for a range whose ends are no
	 * revisions of its stack.
	 */
	readonly files: (
		env: ExecutionEnv,
		root: FolderPath,
		range: VcsRange,
		folder: string | undefined,
		context: Context,
	) => Promise<ChangedFiles>;
	/**
	 * File `file.path`'s unified diff for `range` in repository `root` (`file.previous`: its path before a rename or
	 * copy; `file.staged`: the staged index diff against HEAD; `full`: the whole file as context), cut at `PATCH_MAX`; an
	 * untracked file's as an added one.
	 */
	readonly patch: (
		env: ExecutionEnv,
		root: FolderPath,
		range: VcsRange,
		file: { readonly path: string; readonly previous: string | undefined; readonly staged?: boolean },
		full: boolean,
		context: Context,
	) => Promise<FilePatch>;
	/** Optional: separated staged and unstaged working-tree changes in repository `root`. */
	readonly working?: (env: ExecutionEnv, root: FolderPath, context: Context) => Promise<WorkingTreeStatus>;
	/** Optional: stages `target` (selected paths or all changes) in repository `root`. */
	readonly stage?: (env: ExecutionEnv, root: FolderPath, target: WorkingTarget, context: Context) => Promise<void>;
	/** Optional: unstages `target` (selected paths or all staged changes) in repository `root`. */
	readonly unstage?: (env: ExecutionEnv, root: FolderPath, target: WorkingTarget, context: Context) => Promise<void>;
	/** Optional: safely discards tracked working-tree edits for `paths` in repository `root`. */
	readonly discard?: (
		env: ExecutionEnv,
		root: FolderPath,
		paths: readonly string[],
		context: Context,
	) => Promise<void>;
	/** Optional: commits staged changes in repository `root` with non-empty `message`. */
	readonly commit?: (env: ExecutionEnv, root: FolderPath, message: string, context: Context) => Promise<CommitResult>;
};

/** Every backend, by name: the first by plugin name keeps a name, a second is reported. */
export const VcsBackends: Registry<
	readonly VcsBackend[],
	ReadonlyMap<string, TableItem<VcsBackend>>
> = vcsPlugin.registry<readonly VcsBackend[], ReadonlyMap<string, TableItem<VcsBackend>>>("backends", { version: 1 });

/** Adds `backend` to the backends reviews read repositories with. */
export function vcsBackend(self: FacetSelf, backend: VcsBackend): void {
	collect(self, VcsBackends, [backend]);
}
