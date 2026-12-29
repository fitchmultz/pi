// Git as a version control backend (`VcsBackend`): a repository's stack is its branch's commits since it left the
// default branch, newest first, after the working copy (staged, unstaged and untracked changes together, the entry
// `working`) while it has changes. A range's diff goes from the commit before its oldest end (the repository's empty
// tree before a root commit; `HEAD` before the working copy) to its newest end (the work tree for `working`). A folder
// the range made with many files (generated output, a copied tree) is one entry in place of its files
// (`new-folders.ts`).

import { appendedPath, type Context, epochNow, type FolderPath, invalid, isFullPath } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import { placedFolder } from "@earendil-works/pi-roam/v1/server";
import type { VcsBackend, WorkingTarget, WorkingTreeStatus } from "@earendil-works/pi-roam/v1/server/vcs";
import {
	type ChangedFile,
	type ChangedFiles,
	type CommitResult,
	FILES_MAX,
	type FilePatch,
	PATCH_MAX,
	type Revision,
	STACK_MAX,
	type Stack,
	type VcsRange,
} from "@earendil-works/pi-roam/v1/vcs";
import {
	changedFiles,
	commitResult,
	committedShortId,
	filteredPaths,
	LOG_FORMAT,
	logRevisions,
	nameStatus,
	numStats,
	porcelainStatusV2,
	stageEntries,
} from "./git-parse.ts";
import { Git } from "./git-run.ts";
import { messages } from "./messages.ts";
import { grouped, innermostOf, newFolderCandidates, underAny } from "./new-folders.ts";

/** The working copy's revision id: not a commit, so no hash can be it. */
export const WORKING = "working";

/** The git backend. */
export const GIT_BACKEND: VcsBackend = {
	name: "git",
	priority: 0,
	root: async (env, folder, context) => {
		const out = await new Git(env, folder).run(["rev-parse", "--show-toplevel"], 64 * 1024, context);
		if (out.exitCode !== 0) return undefined;
		const placed = await placedFolder(env, out.stdout.trim(), context);
		return placed.ok ? placed.value : undefined;
	},
	stack: (env, root, context) => stackOf(new Git(env, root), root, context),
	files: (env, root, range, folder, context) => filesOf(env, new Git(env, root), root, range, folder, context),
	patch: (env, root, range, file, full, context) => patchOf(new Git(env, root), range, file, full, context),
	working: (env, root, context) => workingOf(new Git(env, root), context),
	stage: (env, root, target, context) => stageTarget(new Git(env, root), target, context),
	unstage: (env, root, target, context) => unstageTarget(new Git(env, root), target, context),
	discard: (env, root, paths, context) => discardPaths(new Git(env, root), paths, context),
	commit: (env, root, message, context) => commitStaged(new Git(env, root), message, context),
};

/** The candidates for a repository's default branch after `origin/HEAD`, in order. */
const BASE_CANDIDATES = ["origin/main", "origin/master", "main", "master"];

/** Repository `root`'s stack (see the file's head). */
async function stackOf(git: Git, root: FolderPath, context: Context): Promise<Stack> {
	const [branchOut, head, dirty, mergeHead] = await Promise.all([
		git.run(["symbolic-ref", "--quiet", "--short", "HEAD"], 4096, context),
		git.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 4096, context),
		git.run(["status", "--porcelain", "-z", "--untracked-files=normal"], 1, context),
		git.run(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], 4096, context),
	]);
	const branch = branchOut.exitCode === 0 ? branchOut.stdout.trim() : "";
	const working: Revision[] =
		dirty.stdout.length > 0 || mergeHead.exitCode === 0
			? [{ revision: WORKING, kind: "working", short: "", title: "", author: "", at: epochNow() }]
			: [];
	if (head.exitCode !== 0) return { root, backend: "git", branch, base: null, revisions: working, cut: false };
	const base = await baseOf(git, branch, context);
	const span = base === null ? ["HEAD"] : [`${base.revision}..HEAD`];
	const log = await git.must(
		["log", LOG_FORMAT, "-n", String(STACK_MAX + 1), ...span, "--"],
		4 * 1024 * 1024,
		context,
	);
	const commits = logRevisions(log.stdout);
	const cut = commits.length > STACK_MAX;
	return { root, backend: "git", branch, base, revisions: [...working, ...commits.slice(0, STACK_MAX)], cut };
}

/**
 * Where the branch left the default branch: the default branch's name (`origin/HEAD`'s, else the first of
 * `BASE_CANDIDATES` that exists) and the merge base with it; none without one.
 */
async function baseOf(
	git: Git,
	branch: string,
	context: Context,
): Promise<{ readonly name: string; readonly revision: string } | null> {
	const origin = await git.run(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], 4096, context);
	const named = origin.exitCode === 0 ? [origin.stdout.trim()] : [];
	for (const name of [...named, ...BASE_CANDIDATES]) {
		// The branch is no base of itself: on a local `main` alone, its review reaches back through its history.
		if (name === branch) continue;
		const exists = await git.run(["rev-parse", "--verify", "--quiet", `${name}^{commit}`], 4096, context);
		if (exists.exitCode !== 0) continue;
		const merge = await git.run(["merge-base", "HEAD", name], 4096, context);
		if (merge.exitCode !== 0) continue;
		return { name, revision: merge.stdout.trim() };
	}
	return null;
}

/** The ends of a range's diff: the tree before it, and its newest commit (none: the work tree). */
type DiffEnds = { readonly before: string; readonly after: string | undefined };

/** A commit's id as a range names it: hexadecimal, so no argument of git's reads it as an option. */
const COMMIT_ID = /^[0-9a-f]{4,64}$/;

/** The ends of `range`'s diff (see the file's head); refused for an end that names no commit. */
async function endsOf(git: Git, { from, to }: VcsRange, context: Context): Promise<DiffEnds> {
	for (const end of [from, to]) if (end !== WORKING && !COMMIT_ID.test(end)) throw badRevision(end);
	const after = to === WORKING ? undefined : to;
	const before = from === WORKING ? "HEAD" : `${from}^`;
	const found = await git.run(["rev-parse", "--verify", "--quiet", `${before}^{commit}`], 4096, context);
	if (found.exitCode === 0) return { before: found.stdout.trim(), after };
	// The commit before a root commit (or before the working copy of a repository without one): the empty tree.
	if (from !== WORKING) {
		const exists = await git.run(["rev-parse", "--verify", "--quiet", `${from}^{commit}`], 4096, context);
		if (exists.exitCode !== 0) throw badRevision(from);
	}
	const empty = await git.must(["hash-object", "-t", "tree", "/dev/null"], 4096, context);
	return { before: empty.stdout.trim(), after };
}

/**
 * The files `range` changed in repository `root` (`folder`: under it alone), with the untracked ones when it ends at
 * the working copy, a new folder of many files as one entry.
 */
async function filesOf(
	env: ExecutionEnv,
	git: Git,
	root: FolderPath,
	range: VcsRange,
	folder: string | undefined,
	context: Context,
): Promise<ChangedFiles> {
	const { before, after } = await endsOf(git, range, context);
	const ends = after === undefined ? [before] : [before, after];
	const paths = folder === undefined ? [] : [folder];
	const [statuses, counts, untracked] = await Promise.all([
		git.must(
			["diff", "--no-ext-diff", "--no-textconv", "-M", "--name-status", "-z", ...ends, "--", ...paths],
			8 * 1024 * 1024,
			context,
		),
		git.must(
			["diff", "--no-ext-diff", "--no-textconv", "-M", "--numstat", "-z", ...ends, "--", ...paths],
			8 * 1024 * 1024,
			context,
		),
		after === undefined
			? git.must(["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths], 8 * 1024 * 1024, context)
			: undefined,
	]);
	const tracked = changedFiles(nameStatus(statuses.stdout), numStats(counts.stdout));
	const fresh = untracked === undefined ? [] : untracked.stdout.split("\0").filter((path) => path !== "");
	const all = [...tracked, ...fresh.map((path): ChangedFile => ({ ...ADDED, path }))];
	const shown = grouped(all, await newFolders(git, before, all, folder, context));
	const files = await counted(env, root, shown.files, new Set(fresh), context);
	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return {
		files: files.slice(0, FILES_MAX),
		folders: shown.folders.slice(0, FILES_MAX),
		cut: files.length > FILES_MAX || shown.folders.length > FILES_MAX || statuses.cut || counts.cut,
	};
}

/** An untracked file before its lines are counted. */
const ADDED: Omit<ChangedFile, "path"> = { status: "added", additions: 0, deletions: 0, binary: false };

/**
 * The topmost folders under `within` that tree `before` has none of, among those holding at least `NEW_FOLDER_FILES`
 * of `files`, all added (`newFolderCandidates`), with their counts. Asked depth by depth from the top: `ls-tree` given
 * a folder and one inside it answers the inner one alone, and a new folder's inner ones need no asking.
 */
async function newFolders(
	git: Git,
	before: string,
	files: readonly ChangedFile[],
	within: string | undefined,
	context: Context,
): Promise<ReadonlyMap<string, number>> {
	const byDepth = newFolderCandidates(files, within);
	const found = new Map<string, number>();
	for (const candidates of byDepth) {
		const asked = [...candidates.keys()].filter((path) => !underAny(path, found));
		if (asked.length === 0) continue;
		const out = await git.must(
			["ls-tree", "-d", "--name-only", "-z", before, "--", ...asked],
			4 * 1024 * 1024,
			context,
		);
		const existed = new Set(out.stdout.split("\0"));
		for (const path of asked) if (!existed.has(path)) found.set(path, candidates.get(path)!);
	}
	return innermostOf(found, byDepth);
}

/** Untracked files whose lines are counted: past it, an untracked file shows 0 added lines until opened. */
const COUNTED_MAX = 200;

/** The largest untracked file whose lines are counted. */
const COUNTED_BYTES = 1024 * 1024;

/** How many untracked files are read at once: each read is a call to the machine, of up to `COUNTED_BYTES`. */
const COUNTED_AT_ONCE = 8;

/**
 * `files` with the lines of the first `COUNTED_MAX` of them that are `untracked` counted (git counts the tracked
 * ones), read `COUNTED_AT_ONCE` at a time.
 */
async function counted(
	env: ExecutionEnv,
	root: FolderPath,
	files: readonly ChangedFile[],
	untracked: ReadonlySet<string>,
	context: Context,
): Promise<ChangedFile[]> {
	const result = [...files];
	const reads = result.flatMap((file, index) => (untracked.has(file.path) ? [index] : [])).slice(0, COUNTED_MAX);
	let next = 0;
	const reader = async () => {
		for (let at = next++; at < reads.length; at = next++) {
			const index = reads[at]!;
			result[index] = await withLines(env, root, result[index]!, context);
		}
	};
	await Promise.all(Array.from({ length: Math.min(COUNTED_AT_ONCE, reads.length) }, reader));
	return result;
}

/** Untracked file `file` with its lines counted, or as it is when it is no small text file. */
async function withLines(
	env: ExecutionEnv,
	root: FolderPath,
	file: ChangedFile,
	context: Context,
): Promise<ChangedFile> {
	// The root is placed, so it has a system to join by.
	const full = appendedPath(root, file.path)!;
	const info = await env.fileInfo(full, context);
	if (!info.ok || info.value.kind !== "file" || info.value.size > COUNTED_BYTES) return file;
	const text = await env.readTextFile(full, context);
	if (!text.ok) return file;
	if (text.value.includes("\0")) return { ...file, binary: true };
	return { ...file, additions: lineCount(text.value) };
}

/** How many lines `text` has as a diff counts them (a last line without a newline counts). */
function lineCount(text: string): number {
	if (text === "") return 0;
	let count = 0;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
	return text.endsWith("\n") ? count : count + 1;
}

/** As many context lines as any file has: the whole file. */
const WHOLE_FILE = "--unified=1000000000";

/** File `file`'s patch for `range`; an untracked file's against nothing, or the staged index patch when `file.staged`. */
async function patchOf(
	git: Git,
	range: VcsRange,
	file: { readonly path: string; readonly previous: string | undefined; readonly staged?: boolean },
	full: boolean,
	context: Context,
): Promise<FilePatch> {
	const context_ = full ? WHOLE_FILE : "--unified=3";
	const flags = ["--no-color", "--no-ext-diff", "--no-textconv", "-M", context_];
	const paths = file.previous === undefined ? [file.path] : [file.previous, file.path];
	if (file.staged === true) {
		const head = await git.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 4096, context);
		const ref = head.exitCode === 0 ? ["HEAD"] : [];
		let stagedPaths: readonly string[] = paths;
		if (file.previous !== undefined) {
			// If `previous` still exists in the index, it is a copy (not a rename deletion); omit it so its own staged
			// hunks aren't prepended to `file.path`'s preview.
			const prevInIndex = await git.must(["ls-files", "--cached", "-z", "--", file.previous], 4096, context);
			if (prevInIndex.stdout !== "") stagedPaths = [file.path];
		}
		const out = await git.must(
			["diff", "--cached", ...flags, "-C", ...ref, "--", ...stagedPaths],
			PATCH_MAX,
			context,
		);
		return { text: out.cut ? out.stdout.slice(0, out.stdout.lastIndexOf("\n") + 1) : out.stdout, cut: out.cut };
	}
	const { before, after } = await endsOf(git, range, context);
	if (after === undefined) {
		const untracked = await git.must(
			["ls-files", "--others", "--exclude-standard", "-z", "--", file.path],
			64 * 1024,
			context,
		);
		if (untracked.stdout !== "") {
			// `--no-index` exits 1 when the files differ: that is its answer, not a failure.
			const out = await git.run(["diff", "--no-index", ...flags, "--", "/dev/null", file.path], PATCH_MAX, context);
			if (out.exitCode > 1)
				throw invalid("args", `git diff: ${out.stderr}`, { message: messages.message("failed", out.stderr) });
			return { text: out.stdout, cut: out.cut };
		}
	}
	const ends = after === undefined ? [before] : [before, after];
	const out = await git.must(["diff", ...flags, ...ends, "--", ...paths], PATCH_MAX, context);
	return { text: out.cut ? out.stdout.slice(0, out.stdout.lastIndexOf("\n") + 1) : out.stdout, cut: out.cut };
}

/** The refusal of a range end that is no revision of the repository. */
function badRevision(revision: string) {
	return invalid("args", `git: ${revision} is no revision of this repository`, {
		message: messages.message("badRevision"),
	});
}

/** Ensures `paths` is non-empty and every entry is a repository-relative path inside the root. */
function assertRepoPaths(paths: readonly string[]): void {
	if (paths.length === 0)
		throw invalid("args", "git: at least one path is required", { message: messages.message("noPaths") });
	for (const path of paths) {
		// machine-paths: a repository's own `/`-separated path (git's form on every system), never a machine's.
		const parts = path.split("/");
		if (path.includes("\0") || isFullPath(path) || parts.some((part) => part === "" || part === "." || part === ".."))
			throw invalid("args", `git: invalid repository path: ${path}`, {
				message: messages.message("invalidPath", path),
			});
	}
}

/** True when a merge is in progress (`MERGE_HEAD` exists) and no unmerged conflict entries remain. */
async function isMergeReady(git: Git, context: Context): Promise<boolean> {
	const mergeHead = await git.run(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], 4096, context);
	if (mergeHead.exitCode !== 0) return false;
	const unmerged = await git.must(["ls-files", "-u", "-z"], 64 * 1024, context);
	return unmerged.stdout === "";
}

/**
 * Separated staged and unstaged working-tree entries from a single `git status --porcelain=v2 -z` pass
 * (deriving submodule and dirty-only submodule flags directly from v2 metadata without extra Git probes).
 */
async function workingOf(git: Git, context: Context): Promise<WorkingTreeStatus> {
	const [out, mergeHead, unmergedCheck] = await Promise.all([
		git.must(["status", "--porcelain=v2", "-z", "--untracked-files=all"], 8 * 1024 * 1024, context),
		git.run(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], 4096, context),
		git.must(["ls-files", "-u", "-z"], 1, context),
	]);
	const hasConflicts = unmergedCheck.stdout.length > 0;
	const mergeReady = mergeHead.exitCode === 0 && !hasConflicts;
	const { staged, unstaged } = porcelainStatusV2(out.stdout);
	const cappedUnstaged = unstaged.slice(0, FILES_MAX);
	const cut = out.cut || staged.length > FILES_MAX || unstaged.length > FILES_MAX;
	let hasStageable = cappedUnstaged.some((entry) => !entry.conflicted && !entry.submoduleDirtyOnly);
	if (!hasStageable && (unstaged.length > cappedUnstaged.length || out.cut)) {
		hasStageable = await hasAnyStageableUnstaged(git, hasConflicts, context);
	}
	return {
		staged: staged.slice(0, FILES_MAX),
		unstaged: cappedUnstaged,
		cut,
		...(mergeReady ? { mergeReady: true } : {}),
		hasStageable,
		hasConflicts,
	};
}

/** Streams NUL-delimited records from `git <args>`, passing each complete record to `onRecord` (no output cap). */
async function streamNulRecords(
	git: Git,
	args: readonly string[],
	onRecord: (record: string) => void,
	context: Context,
): Promise<void> {
	let tail = "";
	await git.must(args, 0, context, {
		onStdout: (chunk) => {
			const parts = (tail + chunk).split("\0");
			tail = parts.pop() ?? "";
			for (const record of parts) {
				if (record !== "") onRecord(record);
			}
		},
	});
}

/** Streams `git ls-files -u -z` incrementally into a Set of all unmerged conflict paths (no output cap). */
async function unmergedPaths(git: Git, context: Context): Promise<ReadonlySet<string>> {
	const paths = new Set<string>();
	await streamNulRecords(
		git,
		["ls-files", "-u", "-z"],
		(record) => {
			const tab = record.indexOf("\t");
			if (tab === -1) return;
			const path = record.slice(tab + 1);
			if (path !== "") paths.add(path);
		},
		context,
	);
	return paths;
}

/**
 * Builds an O(depth) predicate matching any path that equals a path in `targets` or overlaps one as a
 * directory-prefix ancestor/descendant (e.g. `foo` vs `foo/bar`).
 */
function buildPathOverlapMatcher(targets: ReadonlySet<string>): (path: string) => boolean {
	if (targets.size === 0) return () => false;
	const ancestors = new Set<string>();
	for (const path of targets) {
		for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
			ancestors.add(path.slice(0, slash));
		}
	}
	return (path: string) => {
		if (targets.has(path) || ancestors.has(path)) return true;
		for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
			if (targets.has(path.slice(0, slash))) return true;
		}
		return false;
	};
}

/** Checks across the full repository whether any non-conflicted, non-dirty-only-submodule unstaged change exists. */
async function hasAnyStageableUnstaged(git: Git, hasConflicts: boolean, context: Context): Promise<boolean> {
	if (!hasConflicts) {
		const [modified, untracked] = await Promise.all([
			git.must(["diff-files", "--ignore-submodules=dirty", "--name-only", "-z"], 1, context),
			git.must(["ls-files", "--others", "--exclude-standard", "-z"], 1, context),
		]);
		return modified.stdout.length > 0 || untracked.stdout.length > 0;
	}
	const isConflicted = buildPathOverlapMatcher(await unmergedPaths(git, context));
	let found = false;
	const check = (path: string) => {
		if (!isConflicted(path)) found = true;
	};
	await streamNulRecords(git, ["diff-files", "--ignore-submodules=dirty", "--name-only", "-z"], check, context);
	if (found) return true;
	await streamNulRecords(git, ["ls-files", "--others", "--exclude-standard", "-z"], check, context);
	return found;
}

/**
 * Checks `git check-attr -z filter` in bounded batches and returns the subset of `paths` using a filter driver.
 * When `includeCached` is true, also checks `--cached` (index `.gitattributes`) and returns the union.
 */
async function findFilteredPaths(
	git: Git,
	paths: readonly string[],
	context: Context,
	options?: { readonly includeCached?: boolean },
): Promise<ReadonlySet<string>> {
	const found = new Set<string>();
	if (paths.length === 0) return found;
	const BATCH = 200;
	for (let at = 0; at < paths.length; at += BATCH) {
		const chunk = paths.slice(at, at + BATCH);
		const queries = [
			git.must(["check-attr", "-z", "filter", "--", ...chunk], 8 * 1024 * 1024, context),
			...(options?.includeCached === true
				? [git.must(["check-attr", "--cached", "-z", "filter", "--", ...chunk], 8 * 1024 * 1024, context)]
				: []),
		];
		for (const out of await Promise.all(queries)) {
			for (const path of filteredPaths(out.stdout)) found.add(path);
		}
	}
	return found;
}

/** Formats a clear refusal for paths skipped or rejected because they require a disabled Git filter driver. */
function filteredPathsError(skipped: readonly string[], partial: boolean) {
	if (!partial && skipped.length === 1) {
		const only = skipped[0]!;
		return invalid("args", `git: path requires a filter driver: ${only}`, {
			message: messages.message("filteredPath", only),
		});
	}
	const preview =
		skipped.length <= 3 ? skipped.join(", ") : `${skipped.slice(0, 3).join(", ")} (+${skipped.length - 3})`;
	return invalid("args", `git: skipped paths requiring a filter driver: ${preview}`, {
		message: messages.message("skippedFilteredPaths", preview),
	});
}

/**
 * Stages `target` (selected paths or the entire working tree) into the index. Refuses to stage paths with a Git
 * `filter` attribute (such as Git LFS) while untrusted filter drivers are disabled: single-file requests fail
 * cleanly without staging raw content, while bulk requests stage all eligible ordinary paths first (preserving
 * atomic rename pairs and skipping ancestor paths overlapping filtered children) and report skipped filtered paths.
 */
async function stageTarget(git: Git, target: WorkingTarget, context: Context): Promise<void> {
	switch (target.kind) {
		case "all": {
			const unmerged = await unmergedPaths(git, context);
			const isConflicted = buildPathOverlapMatcher(unmerged);
			const toStage = new Set<string>();
			const collect = (path: string) => {
				if (!isConflicted(path)) toStage.add(path);
			};
			await Promise.all([
				streamNulRecords(git, ["diff-files", "--ignore-submodules=dirty", "--name-only", "-z"], collect, context),
				streamNulRecords(git, ["ls-files", "--others", "--exclude-standard", "-z"], collect, context),
			]);
			const candidates = [...toStage];
			if (candidates.length === 0) return;
			const filtered = await findFilteredPaths(git, candidates, context);
			const blocked = new Set<string>(filtered);
			if (filtered.size > 0) {
				const overlapsFiltered = buildPathOverlapMatcher(filtered);
				await streamTrackedStatus(
					git,
					(_x, y, path, previous) => {
						if (y === "R" && previous !== undefined && (overlapsFiltered(path) || overlapsFiltered(previous))) {
							blocked.add(path);
							blocked.add(previous);
						}
					},
					context,
				);
			}
			const isBlocked = buildPathOverlapMatcher(blocked);
			const eligible = candidates.filter((path) => !isBlocked(path));
			if (eligible.length > 0) {
				await git.mustWrite(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], 64 * 1024, context, {
					stdin: `${eligible.join("\0")}\0`,
				});
			}
			if (filtered.size > 0) throw filteredPathsError([...filtered], eligible.length > 0);
			return;
		}
		case "paths": {
			assertRepoPaths(target.paths);
			const { paths: expanded, pairs } = await withRenamedPeers(git, target.paths, "unstaged", context);
			const toCheck = new Set<string>(expanded);
			const collectDescendant = (path: string) => {
				toCheck.add(path);
			};
			const BATCH = 200;
			for (let at = 0; at < expanded.length; at += BATCH) {
				const chunk = expanded.slice(at, at + BATCH);
				await Promise.all([
					streamNulRecords(
						git,
						["diff-files", "--ignore-submodules=dirty", "--name-only", "-z", "--", ...chunk],
						collectDescendant,
						context,
					),
					streamNulRecords(
						git,
						["ls-files", "--others", "--exclude-standard", "-z", "--", ...chunk],
						collectDescendant,
						context,
					),
				]);
			}
			const filtered = await findFilteredPaths(git, [...toCheck], context);
			const blocked = new Set<string>(filtered);
			if (filtered.size > 0) {
				const overlapsFiltered = buildPathOverlapMatcher(filtered);
				for (const [dst, src] of pairs) {
					if (overlapsFiltered(dst) || overlapsFiltered(src)) {
						blocked.add(dst);
						blocked.add(src);
					}
				}
			}
			const isBlocked = buildPathOverlapMatcher(blocked);
			const eligible = expanded.filter((path) => !isBlocked(path));
			if (eligible.length > 0) {
				for (let at = 0; at < eligible.length; at += BATCH) {
					await git.mustWrite(["add", "--", ...eligible.slice(at, at + BATCH)], 64 * 1024, context);
				}
			}
			if (filtered.size > 0) throw filteredPathsError([...filtered], eligible.length > 0);
			return;
		}
	}
}

/**
 * Unstages `target` from the index, handling unborn branches (no HEAD commit yet), unresolved merge conflicts, and
 * staged renames cleanly. Always uses pathspec-scoped index resets (`HEAD -- ...`) so `MERGE_HEAD` is never cleared.
 * During a merge conflict, `all` streams staged paths, filters out unmerged paths in memory (avoiding argv overflow),
 * and resets the remaining paths in bounded literal-pathspec batches; `paths` rejects unmerged paths outright.
 */
async function unstageTarget(git: Git, target: WorkingTarget, context: Context): Promise<void> {
	const head = await git.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 4096, context);
	const hasHead = head.exitCode === 0;
	switch (target.kind) {
		case "all": {
			const unmerged = await unmergedPaths(git, context);
			if (unmerged.size > 0) {
				const isConflicted = buildPathOverlapMatcher(unmerged);
				const toUnstage = new Set<string>();
				await streamNulRecords(
					git,
					hasHead
						? ["diff-index", "--cached", "--ignore-submodules=none", "--name-only", "-z", "HEAD"]
						: ["ls-files", "--cached", "-z"],
					(path) => {
						if (!isConflicted(path)) toUnstage.add(path);
					},
					context,
				);
				const list = [...toUnstage];
				if (list.length > 0) await unstageLiteralPaths(git, hasHead, list, context);
				return;
			}
			if (hasHead) await git.mustWrite(["reset", "-q", "HEAD", "--", "."], 64 * 1024, context);
			else
				await git.mustWrite(
					["rm", "-r", "--cached", "-f", "-q", "--ignore-unmatch", "--", "."],
					64 * 1024,
					context,
				);
			return;
		}
		case "paths": {
			assertRepoPaths(target.paths);
			const { paths: expanded } = await withRenamedPeers(git, target.paths, "staged", context);
			const unmergedOut = await git.must(["ls-files", "-u", "-z", "--", ...expanded], 64 * 1024, context);
			const [firstUnmerged] = stageEntries(unmergedOut.stdout).tracked;
			if (firstUnmerged !== undefined)
				throw invalid("args", `git: cannot unstage conflicted path: ${firstUnmerged}`, {
					message: messages.message("cannotUnstageConflicted", firstUnmerged),
				});
			await unstageLiteralPaths(git, hasHead, expanded, context);
			return;
		}
	}
}

/** Unstages explicit repository-relative paths in bounded batches using literal pathspecs. */
async function unstageLiteralPaths(
	git: Git,
	hasHead: boolean,
	paths: readonly string[],
	context: Context,
): Promise<void> {
	const BATCH = 200;
	for (let at = 0; at < paths.length; at += BATCH) {
		const chunk = paths.slice(at, at + BATCH);
		if (hasHead) await git.mustWrite(["reset", "-q", "HEAD", "--", ...chunk], 64 * 1024, context);
		else await git.mustWrite(["rm", "--cached", "-f", "-q", "--", ...chunk], 64 * 1024, context);
	}
}

/** Streams `git status --porcelain=v1 -z --untracked-files=no`, emitting parsed `(x, y, path, previous)` records. */
async function streamTrackedStatus(
	git: Git,
	onEntry: (x: string, y: string, path: string, previous: string | undefined) => void,
	context: Context,
): Promise<void> {
	let pending: { readonly x: string; readonly y: string; readonly path: string } | undefined;
	await streamNulRecords(
		git,
		["status", "--porcelain=v1", "-z", "--untracked-files=no"],
		(record) => {
			if (pending !== undefined) {
				onEntry(pending.x, pending.y, pending.path, record);
				pending = undefined;
				return;
			}
			if (record.length < 4) return;
			const x = record[0] ?? " ";
			const y = record[1] ?? " ";
			const path = record.slice(3);
			if (path === "") return;
			if (x === "R" || x === "C" || y === "R" || y === "C") {
				pending = { x, y, path };
				return;
			}
			onEntry(x, y, path, undefined);
		},
		context,
	);
}

/** Expands `paths` with the source (`previous`) path of any rename (never copy) matching a requested path in `side`. */
async function withRenamedPeers(
	git: Git,
	paths: readonly string[],
	side: "staged" | "unstaged",
	context: Context,
): Promise<{ readonly paths: string[]; readonly pairs: readonly (readonly [string, string])[] }> {
	const result = new Set(paths);
	const pairs: (readonly [string, string])[] = [];
	await streamTrackedStatus(
		git,
		(x, y, path, previous) => {
			const isRename = side === "staged" ? x === "R" : y === "R";
			if (isRename && previous !== undefined && (result.has(path) || result.has(previous))) {
				result.add(path);
				result.add(previous);
				pairs.push([path, previous]);
			}
		},
		context,
	);
	return { paths: [...result], pairs };
}

/**
 * Safely discards tracked working-tree changes for `paths` by restoring them from the index.
 * For an unstaged intent-to-add rename (` R dst\0src\0`), restores the tracked source (`git restore --worktree`)
 * before removing the intent-to-add destination (`git rm -f`). Streams repository-wide tracked status on the fly
 * with bounded memory so massive working trees never clip rename pairs. Refuses if any requested path is untracked,
 * standalone intent-to-add (`git add -N`), a submodule gitlink (`160000`), or outside the repository root.
 */
async function discardPaths(git: Git, paths: readonly string[], context: Context): Promise<void> {
	assertRepoPaths(paths);
	const requested = new Set(paths);
	const renameDestinations: string[] = [];
	const renameSourceOf = new Map<string, string>();
	const restoreTargets = new Set<string>();
	const handled = new Set<string>();
	const intentToAddPaths = new Set<string>();
	await streamTrackedStatus(
		git,
		(x, y, path, previous) => {
			if (x === " " && y === "R" && previous !== undefined && (requested.has(path) || requested.has(previous))) {
				renameDestinations.push(path);
				renameSourceOf.set(path, previous);
				restoreTargets.add(previous);
				handled.add(path);
				handled.add(previous);
			} else if (x === " " && y === "A" && requested.has(path)) {
				intentToAddPaths.add(path);
			}
		},
		context,
	);
	for (const path of paths) {
		if (!handled.has(path)) restoreTargets.add(path);
	}
	const toRestore = [...restoreTargets];
	const intentToAdd = toRestore.find((path) => intentToAddPaths.has(path));
	if (intentToAdd !== undefined)
		throw invalid("args", `git: cannot discard untracked path: ${intentToAdd}`, {
			message: messages.message("cannotDiscardUntracked", intentToAdd),
		});
	if (toRestore.length > 0) {
		const stageOut = await git.must(["ls-files", "--stage", "-z", "--", ...toRestore], 8 * 1024 * 1024, context);
		const { tracked, submodules } = stageEntries(stageOut.stdout);
		for (const path of toRestore) {
			if (!tracked.has(path))
				throw invalid("args", `git: cannot discard untracked path: ${path}`, {
					message: messages.message("cannotDiscardUntracked", path),
				});
			if (submodules.has(path))
				throw invalid("args", `git: cannot discard submodule: ${path}`, {
					message: messages.message("cannotDiscardSubmodule", path),
				});
		}
	}
	const filtered = await findFilteredPaths(git, [...toRestore, ...renameDestinations], context, {
		includeCached: true,
	});
	const blocked = new Set<string>(filtered);
	if (filtered.size > 0) {
		const overlapsFiltered = buildPathOverlapMatcher(filtered);
		for (const [dst, src] of renameSourceOf) {
			if (overlapsFiltered(dst) || overlapsFiltered(src)) {
				blocked.add(dst);
				blocked.add(src);
			}
		}
	}
	const isBlocked = buildPathOverlapMatcher(blocked);
	const eligibleRestore = toRestore.filter((path) => !isBlocked(path));
	const eligibleRenameDestinations = renameDestinations.filter((dst) => !isBlocked(dst));
	if (eligibleRestore.length > 0) {
		await git.mustWrite(["restore", "--worktree", "--", ...eligibleRestore], 64 * 1024, context);
	}
	if (eligibleRenameDestinations.length > 0) {
		await git.mustWrite(["rm", "-f", "-q", "--", ...eligibleRenameDestinations], 64 * 1024, context);
	}
	if (filtered.size > 0) throw filteredPathsError([...filtered], eligibleRestore.length > 0);
}

/** Commits staged changes with a non-empty `message` and returns the created commit hash, short hash, and subject. */
async function commitStaged(git: Git, message: string, context: Context): Promise<CommitResult> {
	const trimmed = message.trim();
	if (trimmed === "")
		throw invalid("args", "git: commit message cannot be empty", {
			message: messages.message("emptyCommitMessage"),
		});
	const signing = await git.run(["config", "--type=bool", "--get", "commit.gpgSign"], 4096, context);
	if (signing.exitCode === 0 && signing.stdout.trim() === "true")
		throw invalid("args", "git: commit signing is enabled", {
			message: messages.message("commitSigningUnsupported"),
		});
	if (signing.exitCode !== 0 && signing.exitCode !== 1) {
		const text = signing.stderr.trim() !== "" ? signing.stderr.trim() : signing.stdout.trim();
		const words = text.split("\n")[0] ?? "";
		throw invalid("args", `git config: ${words}`, { message: messages.message("failed", words) });
	}
	const staged = await git.run(["diff", "--cached", "--ignore-submodules=none", "--quiet"], 1, context);
	if (staged.exitCode === 0 && !(await isMergeReady(git, context)))
		throw invalid("args", "git: nothing staged to commit", { message: messages.message("nothingStaged") });
	const created = await git.mustWrite(["commit", "-m", trimmed], 64 * 1024, context);
	const fallback: CommitResult = { subject: (trimmed.split(/\r?\n/, 1)[0] ?? "").slice(0, 500) };
	const ref = committedShortId(created.stdout);
	if (ref === undefined) return fallback;
	try {
		const head = await git.must(["log", "-1", "--format=%H%x00%h%x00%s", ref, "--"], 4096, context);
		return commitResult(head.stdout);
	} catch {
		return fallback;
	}
}
