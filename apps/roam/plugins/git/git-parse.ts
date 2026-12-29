// What git prints, read: `log` records, `diff --name-status -z` and `diff --numstat -z` merged into changed files.
// Pure text in, values out, so each form is tested on its own.

import { epochOf } from "@earendil-works/pi-roam/v1";
import type { ChangedFile, CommitResult, FileStatus, Revision, WorkingFile } from "@earendil-works/pi-roam/v1/vcs";

/** The `log --format` that `logRevisions` reads: hash, short hash, author, author time, subject, a record end. */
export const LOG_FORMAT = "--format=%H%x00%h%x00%an%x00%at%x00%s%x1e";

/** The commits `git log` printed with `LOG_FORMAT`, in its order (newest first). */
export function logRevisions(stdout: string): Revision[] {
	const revisions: Revision[] = [];
	for (const record of stdout.split("\x1e")) {
		const fields = record.replace(/^\n/, "").split("\0");
		if (fields.length < 5) continue;
		const [revision, short, author, at, title] = fields as [string, string, string, string, string];
		revisions.push({
			revision,
			kind: "commit",
			short: short.slice(0, 40),
			title: title.slice(0, 500),
			author: author.slice(0, 200),
			at: epochOf(Number(at) * 1000),
		});
	}
	return revisions;
}

/** A path's change as `--name-status` says it: its status, its path, its path before (a rename or copy). */
type NameStatus = { readonly status: FileStatus; readonly path: string; readonly previous?: string };

/** The changes `git diff --name-status -z` printed. */
export function nameStatus(stdout: string): NameStatus[] {
	const parts = stdout.split("\0");
	const found: NameStatus[] = [];
	for (let at = 0; at < parts.length; ) {
		const code = parts[at++] ?? "";
		if (code === "") continue;
		const letter = code[0];
		if (letter === "R" || letter === "C") {
			const previous = parts[at++] ?? "";
			const path = parts[at++] ?? "";
			found.push({ status: letter === "R" ? "renamed" : "copied", path, previous });
			continue;
		}
		const path = parts[at++] ?? "";
		found.push({ status: STATUS_OF[letter ?? ""] ?? "modified", path });
	}
	return found;
}

/** The statuses by `--name-status` / `--porcelain=v1` letter. */
const STATUS_OF: Readonly<Record<string, FileStatus>> = {
	A: "added",
	M: "modified",
	D: "deleted",
	R: "renamed",
	C: "copied",
	T: "typechange",
	U: "modified",
};

/** A path's line counts as `--numstat` says them: `undefined` counts for a binary file. */
type NumStat = { readonly additions: number | undefined; readonly deletions: number | undefined };

/** The counts `git diff --numstat -z` printed, by path (after a rename). */
export function numStats(stdout: string): Map<string, NumStat> {
	const parts = stdout.split("\0");
	const found = new Map<string, NumStat>();
	for (let at = 0; at < parts.length; ) {
		const head = parts[at++] ?? "";
		if (head === "") continue;
		const [added = "", deleted = "", inline = ""] = head.split("\t");
		// A rename's record ends its head at the tab and names both paths after it.
		let path = inline;
		if (inline === "") {
			at++;
			path = parts[at++] ?? "";
		}
		found.set(path, {
			additions: added === "-" ? undefined : Number(added),
			deletions: deleted === "-" ? undefined : Number(deleted),
		});
	}
	return found;
}

/** The changed files of `statuses` with their counts from `counts`, in path order. */
export function changedFiles(statuses: readonly NameStatus[], counts: ReadonlyMap<string, NumStat>): ChangedFile[] {
	return statuses
		.map(({ status, path, previous }): ChangedFile => {
			const count = counts.get(path);
			const binary = count !== undefined && count.additions === undefined;
			const file: ChangedFile = {
				path,
				status,
				additions: count?.additions ?? 0,
				deletions: count?.deletions ?? 0,
				binary,
			};
			return previous === undefined ? file : { ...file, previous };
		})
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Porcelain v1 XY pairs representing unmerged merge-conflict entries (must never be treated as staged). */
const UNMERGED_PAIRS: ReadonlySet<string> = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/**
 * Separates `git status --porcelain=v1 -z` output into staged (index vs HEAD) and unstaged (worktree vs index, plus
 * untracked) file lists, each sorted by path. Unmerged conflict pairs are never classified as staged, and any
 * unterminated trailing fragment or truncated rename/copy record missing its NUL-terminated source path is discarded.
 */
export function porcelainStatus(stdout: string): { readonly staged: WorkingFile[]; readonly unstaged: WorkingFile[] } {
	const end = stdout.lastIndexOf("\0");
	if (end === -1) return { staged: [], unstaged: [] };
	const parts = stdout.slice(0, end).split("\0");
	const staged: WorkingFile[] = [];
	const unstaged: WorkingFile[] = [];
	for (let at = 0; at < parts.length; ) {
		const record = parts[at++] ?? "";
		if (record.length < 4) continue;
		const x = record[0] ?? " ";
		const y = record[1] ?? " ";
		const xy = `${x}${y}`;
		const path = record.slice(3);
		if (path === "") continue;
		if (xy === "??" || xy === " A") {
			unstaged.push({ path, status: "added", untracked: true });
			continue;
		}
		if (xy === "!!") continue;
		if (UNMERGED_PAIRS.has(xy)) {
			unstaged.push({ path, status: xy === "DD" ? "deleted" : "modified", untracked: false, conflicted: true });
			continue;
		}
		const hasPrevious = x === "R" || x === "C" || y === "R" || y === "C";
		if (hasPrevious && at >= parts.length) break;
		const previous = hasPrevious ? (parts[at++] ?? "") : "";
		if (x !== " " && x !== "?") {
			const status = STATUS_OF[x] ?? "modified";
			staged.push(
				previous !== "" && (x === "R" || x === "C")
					? { path, previous, status, untracked: false }
					: { path, status, untracked: false },
			);
		}
		if (y !== " " && y !== "?") {
			const status = STATUS_OF[y] ?? "modified";
			unstaged.push(
				previous !== "" && (y === "R" || y === "C")
					? { path, previous, status, untracked: false }
					: { path, status, untracked: false },
			);
		}
	}
	const byPath = (a: WorkingFile, b: WorkingFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	staged.sort(byPath);
	unstaged.sort(byPath);
	return { staged, unstaged };
}

/** Parses `git ls-files --stage -z` or `git ls-files -u -z` output into tracked and submodule (`160000`) path sets. */
export function stageEntries(stdout: string): {
	readonly tracked: ReadonlySet<string>;
	readonly submodules: ReadonlySet<string>;
} {
	const tracked = new Set<string>();
	const submodules = new Set<string>();
	for (const record of stdout.split("\0")) {
		const tab = record.indexOf("\t");
		if (tab === -1) continue;
		const path = record.slice(tab + 1);
		if (path === "") continue;
		tracked.add(path);
		if (record.startsWith("160000 ")) submodules.add(path);
	}
	return { tracked, submodules };
}

/**
 * Separates `git status --porcelain=v2 -z` output into staged (index vs HEAD) and unstaged (worktree vs index, plus
 * untracked) file lists in a single pass, including submodule (`160000`/`S...`) and dirty-only submodule detection.
 * Unmerged conflict entries (`u`) are never classified as staged, intent-to-add (`1 .A`) is marked untracked, and any
 * unterminated trailing fragment or truncated rename/copy record missing its NUL-terminated source path is discarded.
 */
export function porcelainStatusV2(stdout: string): {
	readonly staged: WorkingFile[];
	readonly unstaged: WorkingFile[];
} {
	const end = stdout.lastIndexOf("\0");
	if (end === -1) return { staged: [], unstaged: [] };
	const parts = stdout.slice(0, end).split("\0");
	const staged: WorkingFile[] = [];
	const unstaged: WorkingFile[] = [];
	for (let at = 0; at < parts.length; ) {
		const record = parts[at++] ?? "";
		if (record === "") continue;
		const kind = record[0];
		if (kind === "#" || kind === "!") continue;
		if (kind === "?") {
			const path = record.slice(2);
			if (path !== "") unstaged.push({ path, status: "added", untracked: true });
			continue;
		}
		if (kind === "u") {
			const fields = record.split(" ");
			const xy = fields[1] ?? "";
			const path = fields.slice(10).join(" ");
			if (path !== "") {
				unstaged.push({ path, status: xy === "DD" ? "deleted" : "modified", untracked: false, conflicted: true });
			}
			continue;
		}
		if (kind !== "1" && kind !== "2") continue;
		if (kind === "2" && at >= parts.length) break;
		const previous = kind === "2" ? (parts[at++] ?? "") : "";
		const fields = record.split(" ");
		const xy = fields[1] ?? "..";
		const sub = fields[2] ?? "N...";
		const indexMode = fields[4] ?? "";
		const path = fields.slice(kind === "2" ? 9 : 8).join(" ");
		if (path === "") continue;
		if (kind === "1" && xy === ".A") {
			unstaged.push({ path, status: "added", untracked: true });
			continue;
		}
		const x = xy[0] ?? ".";
		const y = xy[1] ?? ".";
		if (x !== ".") {
			const status = STATUS_OF[x] ?? "modified";
			staged.push(
				previous !== "" && (x === "R" || x === "C")
					? { path, previous, status, untracked: false }
					: { path, status, untracked: false },
			);
		}
		if (y !== ".") {
			const status = STATUS_OF[y] ?? "modified";
			const isSubmodule = indexMode === "160000" || sub.startsWith("S");
			const isDirtyOnly = isSubmodule && sub.length === 4 && sub[1] === "." && (sub[2] === "M" || sub[3] === "U");
			const entry: WorkingFile = {
				path,
				...(previous !== "" && (y === "R" || y === "C") ? { previous } : {}),
				status,
				untracked: false,
				...(isSubmodule ? { submodule: true } : {}),
				...(isDirtyOnly ? { submoduleDirtyOnly: true } : {}),
			};
			unstaged.push(entry);
		}
	}
	const byPath = (a: WorkingFile, b: WorkingFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	staged.sort(byPath);
	unstaged.sort(byPath);
	return { staged, unstaged };
}

/**
 * Parses `git check-attr -z filter -- ...` output (`<path>\0<attr>\0<value>\0` triplets) and returns the set of paths
 * with an active `filter` attribute (neither `"unspecified"` nor `"unset"`).
 */
export function filteredPaths(stdout: string): ReadonlySet<string> {
	const result = new Set<string>();
	const end = stdout.lastIndexOf("\0");
	if (end === -1) return result;
	const parts = stdout.slice(0, end).split("\0");
	for (let at = 0; at + 2 < parts.length; at += 3) {
		const path = parts[at] ?? "";
		const value = parts[at + 2] ?? "";
		if (path !== "" && value !== "unspecified" && value !== "unset") result.add(path);
	}
	return result;
}

/**
 * Extracts the created commit's short hash from `git commit` stdout (under `LC_ALL=C`), e.g.
 * `[main abc1234] Subject`, `[main (root-commit) abc1234] Subject`, `[feat]1 abc1234] Subject`, or
 * `[detached HEAD abc1234] Subject`, scanning from the bottom so pre-commit hook lines cannot shadow Git's summary.
 */
export function committedShortId(stdout: string): string | undefined {
	const lines = stdout.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const match = /^\[.+?\s([0-9a-f]{4,64})\](?:\s|$)/.exec(lines[i] ?? "");
		if (match?.[1] !== undefined) return match[1];
	}
	return undefined;
}

/** Parses `git log -1 --format=%H%x00%h%x00%s HEAD` into a `CommitResult`. */
export function commitResult(stdout: string): CommitResult {
	const [revision = "", short = "", subject = ""] = stdout.replace(/\r?\n$/, "").split("\0");
	return {
		revision,
		short: short.slice(0, 40),
		subject: subject.slice(0, 500),
	};
}
