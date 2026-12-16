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
	const commonDirStat = statSync(commonDirPath, { throwIfNoEntry: false });
	if (commonDirStat) {
		if (!commonDirStat.isFile()) return undefined;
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

/** Track the files Git could consult, without interpreting their object IDs or packed ref formats. */
function readHeadStamp({ headPath, commonGitDir }: GitPaths): HeadStamp | undefined {
	const gitDir = dirname(headPath);
	const dirs = gitDir === commonGitDir ? [gitDir] : [gitDir, commonGitDir];
	const stamp: HeadStamp = [];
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

	recordFile(join(commonGitDir, "config"));
	recordFile(join(commonGitDir, "packed-refs"));
	for (const dir of dirs) recordText(join(dir, "reftable", "tables.list"));

	let text = recordText(headPath);
	if (text === undefined) return undefined;
	const seen = new Set<string>();
	while (text?.startsWith("ref:")) {
		const ref = text.slice(4).trimStart();
		if (!ref.startsWith("refs/") || ref.includes("..") || ref.includes("\\") || seen.has(ref)) return undefined;
		seen.add(ref);
		text = undefined;
		// Git decides which namespace is shared. Track both candidates rather than guessing.
		for (const dir of dirs) {
			const candidate = recordText(join(dir, ref));
			if (candidate?.startsWith("ref:")) {
				if (text !== undefined && text !== candidate) return undefined;
				text = candidate;
			}
		}
	}
	return stamp;
}

/** Ask Git once per checkout state; share the in-flight query with concurrent source checks. */
export function createGitHeadReader() {
	const heads = new Map<string, { stamp: HeadStamp; head: Promise<string | undefined> }>();
	return (dir: string): Promise<string | undefined> => {
		let stamp: HeadStamp | undefined;
		try {
			if (!process.env.GIT_DIR && !process.env.GIT_COMMON_DIR) {
				const paths = readGitPaths(dir);
				if (paths) stamp = readHeadStamp(paths);
			}
		} catch {
			// An unreadable or unsupported layout still gets Git's answer, without caching.
		}
		const cached = heads.get(dir);
		if (
			stamp &&
			cached &&
			stamp.length === cached.stamp.length &&
			stamp.every((value, i) => value === cached.stamp[i])
		)
			return cached.head;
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
