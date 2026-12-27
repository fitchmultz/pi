import { execFile } from "node:child_process";
import { type BigIntStats, lstatSync, readFileSync, type Stats, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type GitPaths = {
	repoDir: string;
	commonGitDir: string;
	headPath: string;
};

/** Resolve the metadata at this exact checkout, including relative submodule and worktree gitfiles. */
export function readGitPaths(repoDir: string, stat = statSync(join(repoDir, ".git"))): GitPaths | undefined {
	let gitDir = join(repoDir, ".git");
	if (stat.isFile()) {
		const file = readFileSync(gitDir, "utf8").trimEnd();
		if (!file.startsWith("gitdir: ") || file.length === 8) {
			return undefined;
		}
		gitDir = resolve(repoDir, file.slice(8));
	} else if (!stat.isDirectory()) {
		return undefined;
	}
	const commonDirPath = join(gitDir, "commondir");
	let commonGitDir = gitDir;
	const commonDirStat = statSync(commonDirPath, { throwIfNoEntry: false });
	if (commonDirStat) {
		if (!commonDirStat.isFile()) {
			return undefined;
		}
		const path = readFileSync(commonDirPath, "utf8").trimEnd();
		if (path === "") {
			return undefined;
		}
		commonGitDir = resolve(gitDir, path);
	}
	return { repoDir, commonGitDir, headPath: join(gitDir, "HEAD") };
}

function queryGitHead(dir: string): Promise<string | undefined> {
	return new Promise((complete, reject) => {
		execFile("git", ["rev-parse", "HEAD"], { cwd: dir }, (error, stdout) => {
			if (!error) {
				complete(stdout.trim());
			}
			// rev-parse echoes an unresolved HEAD before exiting 128, including on an unborn branch.
			else if (error.code === 128 && stdout.trim() === "HEAD") {
				complete(undefined);
			} else {
				reject(new Error(error.message, { cause: error }));
			}
		});
	});
}

type HeadStamp = (string | bigint | undefined)[];
type HeadState = { stamp: HeadStamp; oid?: string; packedRef?: string };

function metadataStat(path: string): BigIntStats | undefined {
	try {
		return lstatSync(path, { throwIfNoEntry: false, bigint: true });
	} catch (error) {
		// Reftable uses a regular file for refs/heads, so refs/heads/.invalid cannot exist.
		if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOTDIR") {
			throw error;
		}
	}
}

/** Track loose refs by content, larger files by revision. Leave unusual layouts to Git. */
function readHeadStamp({ repoDir, headPath, commonGitDir }: GitPaths): HeadState | undefined {
	const gitDir = dirname(headPath);
	const dirs = gitDir === commonGitDir ? [gitDir] : [gitDir, commonGitDir];
	if (
		!lstatSync(join(commonGitDir, "objects")).isDirectory() ||
		!lstatSync(join(commonGitDir, "refs")).isDirectory() ||
		dirs.some((dir) => dir !== join(repoDir, ".git") && !lstatSync(dir).isDirectory())
	) {
		return;
	}
	const stamp: HeadStamp = [];
	function recordFile(path: string): boolean {
		const stat = metadataStat(path);
		if (stat && !stat.isFile()) {
			throw new Error(`Unsupported Git metadata: ${path}`);
		}
		stamp.push(path, stat?.ino, stat?.mtimeNs, stat?.ctimeNs, stat?.size);
		return stat !== undefined;
	}
	function recordText(path: string): string | undefined {
		if (!recordFile(path)) {
			return undefined;
		}
		const text = readFileSync(path, "utf8").trimEnd();
		stamp.push(text);
		return text;
	}

	recordFile(join(gitDir, "commondir"));
	recordFile(join(commonGitDir, "config"));
	const packed = recordFile(join(commonGitDir, "packed-refs"));
	let reftable = false;
	for (const dir of dirs) {
		if (recordText(join(dir, "reftable", "tables.list")) !== undefined) {
			reftable = true;
		}
	}

	const usePackedRefs = packed && !reftable;

	function followRefs(): HeadState | undefined {
		let text = recordText(headPath);
		if (text === undefined) {
			return undefined;
		}
		const seen = new Set<string>();
		while (text.startsWith("ref:")) {
			const ref = text.slice(4).trimStart();
			if (reftable && ref === "refs/heads/.invalid") {
				return { stamp };
			}
			if (!validRef(ref, seen)) {
				return undefined;
			}
			seen.add(ref);
			// https://git-scm.com/docs/gitglossary#def_per_worktree_ref
			const perWorktree = /^refs\/(?:bisect|rewritten|worktree)\//.test(ref);
			text = recordText(join(perWorktree ? gitDir : commonGitDir, ref));
			if (text === undefined) {
				return { stamp, packedRef: usePackedRefs ? ref : undefined };
			}
		}
		return { stamp, oid: reftable ? undefined : text };
	}

	return followRefs();
}

function validRef(ref: string, seen: Set<string>): boolean {
	// Git's SYMREF_MAXDEPTH counts HEAD and the terminal ref (refs/refs-internal.h).
	return !(
		seen.size >= 4 ||
		seen.has(ref) ||
		!ref.startsWith("refs/") ||
		/\/\.|\/\/|\.\.|\.lock(?:\/|$)|[./]$|@\{|[\p{Cc}\s~^:?*[\]\\]/u.test(ref)
	);
}

function gitObjectFormat(commonGitDir: string): string | undefined {
	// Check format on a cache miss only. Unknown extensions can change how refs are read.
	const config = readFileSync(join(commonGitDir, "config"), "utf8");
	let format = "sha1";
	let extensions = false;
	for (const raw of config.split("\n")) {
		const line = raw.trim().toLowerCase();
		if (/^(?:[#;]|$)/.test(line)) {
			continue;
		}
		if (line.startsWith("[")) {
			if (/^\[\s*include/.test(line)) {
				return;
			}
			extensions = /^\[\s*extensions\s*\]/.test(line);
		} else if (extensions) {
			if (/^objectformat\s*=\s*sha256$/.test(line)) {
				format = "sha256";
			} else if (!/^refstorage\s*=\s*files$/.test(line)) {
				return;
			}
		} else if (/^repositoryformatversion\b/.test(line) && !/^repositoryformatversion\s*=\s*[01]$/.test(line)) {
			return;
		}
	}
	return format;
}

function readPackedOid(commonGitDir: string, packedRef: string): string | undefined {
	const packed = readFileSync(join(commonGitDir, "packed-refs"), "utf8");
	for (const line of packed.split("\n")) {
		if (line.startsWith("#") || line.startsWith("^")) {
			continue;
		}
		const separator = line.indexOf(" ");
		if (separator > 0 && line.slice(separator + 1) === packedRef) {
			return line.slice(0, separator);
		}
	}
}

function readHeadOid({ commonGitDir }: GitPaths, { oid: loose, packedRef }: HeadState): string | undefined {
	if ((loose ?? "") === "" && packedRef === undefined) {
		return;
	}
	const format = gitObjectFormat(commonGitDir);
	if (format === undefined) {
		return;
	}
	const oid = packedRef === undefined ? loose : readPackedOid(commonGitDir, packedRef);
	if (oid?.length === (format === "sha256" ? 64 : 40) && /^[\da-f]+$/i.test(oid)) {
		return oid.toLowerCase();
	}
}

function sameStamp(stamp: HeadStamp, previous: HeadStamp): boolean {
	return stamp.length === previous.length && stamp.every((value, i) => value === previous[i]);
}

function checkoutHead(dir: string, git: Stats): { paths: GitPaths; state: HeadState } | undefined {
	if (git.isSymbolicLink() || process.env.GIT_DIR !== undefined || process.env.GIT_COMMON_DIR !== undefined) {
		return;
	}
	const paths = readGitPaths(dir, git);
	const state = paths && readHeadStamp(paths);
	if (paths && state) {
		return { paths, state };
	}
}

/** Share the answer, including an in-flight fallback Git query, until checkout state changes. */
export function createGitHeadReader() {
	const heads = new Map<string, { stamp: HeadStamp; head: Promise<string | undefined> }>();
	return (dir: string): Promise<string | undefined> => {
		let stamp: HeadStamp | undefined;
		let oid: string | undefined;
		try {
			// One lstat establishes ownership and handles ordinary .git directories.
			// A package nested inside another checkout must not inherit its parent's HEAD.
			const git = lstatSync(join(dir, ".git"), { throwIfNoEntry: false });
			if (!git) {
				return Promise.resolve(undefined);
			}
			const checkout = checkoutHead(dir, git);
			if (checkout) {
				const { paths, state } = checkout;
				stamp = state.stamp;
				const cached = heads.get(dir);
				if (cached && sameStamp(stamp, cached.stamp)) {
					return cached.head;
				}
				oid = readHeadOid(paths, state);
			}
		} catch {
			// An unreadable or unsupported layout still gets Git's answer, without caching.
			stamp = undefined;
		}
		const head =
			oid !== undefined
				? Promise.resolve(oid)
				: queryGitHead(dir).catch((): undefined => {
						// An execution error is not a cached answer (and a newer query may already own this entry).
						if (heads.get(dir)?.head === head) {
							heads.delete(dir);
						}
					});
		if (stamp) {
			heads.set(dir, { stamp, head });
		} else {
			heads.delete(dir);
		}
		return head;
	};
}
