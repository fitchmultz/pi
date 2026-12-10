import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { type BigIntStats, lstatSync, readFileSync, statSync } from "fs";

export type GitPaths = {
	repoDir: string;
	commonGitDir: string;
	headPath: string;
};

/** Resolve the metadata at this exact checkout, including relative submodule and worktree gitfiles. */
export function readGitPaths(repoDir: string): GitPaths | undefined {
	let gitDir = join(repoDir, ".git");
	const stat = statSync(gitDir);
	if (stat.isFile()) {
		const file = readFileSync(gitDir, "utf8").trimEnd();
		if (!file.startsWith("gitdir: ") || file.length === 8) return undefined;
		gitDir = resolve(repoDir, file.slice(8));
	} else if (!stat.isDirectory()) {
		return undefined;
	}
	const commonDirPath = join(gitDir, "commondir");
	let commonGitDir = gitDir;
	if (statSync(commonDirPath, { throwIfNoEntry: false })) {
		const path = readFileSync(commonDirPath, "utf8").trimEnd();
		if (!path) return undefined;
		commonGitDir = resolve(gitDir, path);
	}
	return { repoDir, commonGitDir, headPath: join(gitDir, "HEAD") };
}

function queryGitHead(dir: string): Promise<string | undefined> {
	return new Promise((resolve, reject) => {
		execFile("git", ["rev-parse", "HEAD"], { cwd: dir }, (error, stdout) => {
			if (!error) resolve(stdout.trim());
			// rev-parse echoes an unresolved HEAD before exiting 128, including on an unborn branch.
			else if (error.code === 128 && stdout.trim() === "HEAD") resolve(undefined);
			else reject(error);
		});
	});
}

type HeadStamp = (string | bigint | undefined)[];
const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function lookupPackedRef(packedRefsPath: string, ref: string): string | undefined {
	let content: string;
	try {
		content = readFileSync(packedRefsPath, "utf8");
	} catch {
		return undefined;
	}
	const suffix = ` ${ref}`;
	for (const line of content.split(/\r?\n/)) {
		if (!line || line[0] === "#" || line[0] === "^") continue;
		if (!line.endsWith(suffix)) continue;
		const oid = line.slice(0, line.length - suffix.length);
		if (GIT_OID_RE.test(oid)) return oid;
	}
	return undefined;
}

function isPerWorktreeRef(ref: string): boolean {
	return ref.startsWith("refs/worktree/") || ref.startsWith("refs/bisect/") || ref.startsWith("refs/rewritten/");
}

/**
 * Check whether `.git/config` uses a repository format version or required `[extensions]`
 * entry that the direct loose/packed ref reader does not implement (for example reftable
 * or an unknown required extension under `repositoryformatversion = 1`).
 */
function hasUnsupportedRepoFormat(configText: string): boolean {
	let section = "";
	let formatVersion = 0;
	const extensions: Array<{ key: string; value: string }> = [];
	for (const rawLine of configText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line[0] === "#" || line[0] === ";") continue;
		if (line[0] === "[") {
			const end = line.indexOf("]");
			if (end === -1) return true;
			const header = line.slice(1, end).trim();
			const space = header.search(/\s/);
			section = (space === -1 ? header : header.slice(0, space)).toLowerCase();
			continue;
		}
		const eq = line.indexOf("=");
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim().toLowerCase();
		const value = line
			.slice(eq + 1)
			.replace(/\s*[#;].*$/, "")
			.trim()
			.toLowerCase();
		if (section === "core" && key === "repositoryformatversion") {
			const parsed = Number.parseInt(value, 10);
			if (!Number.isFinite(parsed) || parsed < 0) return true;
			formatVersion = parsed;
		} else if (section === "extensions") {
			extensions.push({ key, value });
		}
	}
	if (formatVersion === 0) return false;
	if (formatVersion !== 1) return true;
	for (const { key, value } of extensions) {
		if (key === "objectformat") {
			if (value !== "sha1" && value !== "sha256") return true;
			continue;
		}
		if (key === "worktreeconfig" || key === "noop" || key === "preciousobjects") {
			continue;
		}
		return true;
	}
	return false;
}

/**
 * Track the files Git could consult and resolve standard loose/packed refs directly without
 * spawning `git`. Falls back to `git rev-parse HEAD` for reftables, unborn branches, or
 * unusual layouts.
 */
function readHeadStamp({ headPath, commonGitDir }: GitPaths): { stamp: HeadStamp; directHead?: string } | undefined {
	const gitDir = dirname(headPath);
	const dirs = gitDir === commonGitDir ? [gitDir] : [gitDir, commonGitDir];
	const stamp: HeadStamp = [];
	let unsupportedFormat = false;
	function recordFile(path: string): boolean {
		let stat: BigIntStats | undefined;
		try {
			stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
		} catch (error) {
			// Reftable uses a regular file for refs/heads, so refs/heads/.invalid cannot exist.
			if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
		}
		if (stat && !stat.isFile()) throw new Error(`Unsupported Git metadata: ${path}`);
		stamp.push(path, stat?.ino, stat?.mtimeNs, stat?.ctimeNs, stat?.size);
		return stat !== undefined;
	}
	function recordText(path: string): string | undefined {
		if (!recordFile(path)) return undefined;
		const text = readFileSync(path, "utf8").trimEnd();
		stamp.push(text);
		return text;
	}

	const configPath = join(commonGitDir, "config");
	if (recordFile(configPath)) {
		if (hasUnsupportedRepoFormat(readFileSync(configPath, "utf8"))) {
			unsupportedFormat = true;
		}
	}
	const packedRefsPath = join(commonGitDir, "packed-refs");
	const hasPackedRefs = recordFile(packedRefsPath);
	for (const dir of dirs) {
		if (recordText(join(dir, "reftable", "tables.list")) !== undefined) {
			unsupportedFormat = true;
		}
	}

	let text = recordText(headPath);
	if (text === undefined) return undefined;
	let resolvedOid: string | undefined;
	let finalRef: string | undefined;
	let finalRefPerWorktree = false;
	let ambiguous = false;
	if (GIT_OID_RE.test(text)) {
		resolvedOid = text;
	}
	const seen = new Set<string>();
	while (text?.startsWith("ref:")) {
		const ref = text.slice(4).trimStart();
		if (!ref.startsWith("refs/") || ref.includes("..") || ref.includes("\\") || seen.has(ref)) return undefined;
		seen.add(ref);
		finalRef = ref;
		finalRefPerWorktree = isPerWorktreeRef(ref);
		text = undefined;
		resolvedOid = undefined;
		// Track all candidate dirs in stamp, but only consult gitDir directly for per-worktree refs.
		for (const dir of dirs) {
			const candidate = recordText(join(dir, ref));
			if (candidate === undefined) continue;
			if (finalRefPerWorktree && dir !== gitDir) continue;
			if (candidate.startsWith("ref:")) {
				if (text !== undefined && text !== candidate) return undefined;
				text = candidate;
			} else if (GIT_OID_RE.test(candidate)) {
				if (resolvedOid !== undefined && resolvedOid !== candidate) ambiguous = true;
				resolvedOid = candidate;
			} else {
				ambiguous = true;
			}
		}
		if (text !== undefined && resolvedOid !== undefined) ambiguous = true;
	}
	if (
		!unsupportedFormat &&
		!ambiguous &&
		resolvedOid === undefined &&
		finalRef !== undefined &&
		!finalRefPerWorktree &&
		hasPackedRefs
	) {
		resolvedOid = lookupPackedRef(packedRefsPath, finalRef);
	}
	return {
		stamp,
		directHead: !unsupportedFormat && !ambiguous ? resolvedOid : undefined,
	};
}

/** Ask Git once per checkout state; share the in-flight query with concurrent source checks. */
export function createGitHeadReader() {
	const heads = new Map<string, { stamp: HeadStamp; head: Promise<string | undefined> }>();
	return (dir: string): Promise<string | undefined> => {
		let state: { stamp: HeadStamp; directHead?: string } | undefined;
		try {
			if (!process.env.GIT_DIR && !process.env.GIT_COMMON_DIR) {
				const paths = readGitPaths(dir);
				if (paths) state = readHeadStamp(paths);
			}
		} catch {
			// An unreadable or unsupported layout still gets Git's answer, without caching.
		}
		const stamp = state?.stamp;
		const cached = heads.get(dir);
		if (
			stamp &&
			cached &&
			stamp.length === cached.stamp.length &&
			stamp.every((value, i) => value === cached.stamp[i])
		)
			return cached.head;
		if (stamp && state?.directHead !== undefined) {
			const head = Promise.resolve(state.directHead);
			heads.set(dir, { stamp, head });
			return head;
		}
		const head = queryGitHead(dir).catch(() => {
			// An execution error is not a cached answer (and a newer query may already own this entry).
			if (heads.get(dir)?.head === head) heads.delete(dir);
			return undefined;
		});
		if (stamp) heads.set(dir, { stamp, head });
		else heads.delete(dir);
		return head;
	};
}
