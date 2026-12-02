import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readFileSync, statSync } from "fs";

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
	return new Promise((resolve) => {
		execFile("git", ["rev-parse", "HEAD"], { cwd: dir }, (error, stdout) => {
			resolve(error ? undefined : stdout.trim() || undefined);
		});
	});
}

async function readOptionalFile(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function objectId(value: string): string | undefined {
	return /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(value) ? value.toLowerCase() : undefined;
}

async function readFilesHead(head: string, gitDir: string, commonDir: string): Promise<string | undefined> {
	if (!head.startsWith("ref: ")) return objectId(head);
	const ref = head.slice(5);
	// Leave unusual or invalid refnames to Git rather than interpreting them as filesystem paths.
	if (!/^refs\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(ref) || /\.\.|\.lock(?:\/|$)|\.$/.test(ref)) return undefined;
	const privateRef = /^refs\/(?:bisect|rewritten|worktree)\//.test(ref);
	const loose = await readOptionalFile(join(privateRef ? gitDir : commonDir, ref));
	if (loose !== undefined) return objectId(loose.trimEnd());
	const packed = await readOptionalFile(join(commonDir, "packed-refs"));
	let match: string | undefined;
	for (const line of packed?.split("\n") ?? []) {
		if (line.startsWith("#") || line.startsWith("^") || !line.endsWith(` ${ref}`)) continue;
		if (match) return undefined;
		match = objectId(line.slice(0, -ref.length - 1));
		if (!match) return undefined;
	}
	return match;
}

/** Cache only Git's reftable answers. Each list names the immutable tables that Git will read. */
export function createGitHeadReader() {
	const reftableHeads = new Map<string, { head: string; common: string; worktree?: string; commit: string }>();
	return async (dir: string): Promise<string | undefined> => {
		try {
			const paths = readGitPaths(dir);
			if (!paths || process.env.GIT_DIR || process.env.GIT_COMMON_DIR) return queryGitHead(dir);
			const { headPath, commonGitDir } = paths;
			const gitDir = dirname(headPath);
			const [headFile, config, common, worktree] = await Promise.all([
				readFile(headPath, "utf8"),
				readFile(join(commonGitDir, "config"), "utf8"),
				readOptionalFile(join(commonGitDir, "reftable", "tables.list")),
				gitDir === commonGitDir ? undefined : readOptionalFile(join(gitDir, "reftable", "tables.list")),
			]);
			const head = headFile.trimEnd();
			const storage = /^\s*refStorage\s*=\s*"?([^"\s;#]+)/im.exec(config)?.[1]?.toLowerCase();
			const usesReftable = head === "ref: refs/heads/.invalid" || storage === "reftable";
			if (usesReftable && common !== undefined) {
				const cached = reftableHeads.get(gitDir);
				if (cached && cached.head === head && cached.common === common && cached.worktree === worktree)
					return cached.commit;
				const commit = await queryGitHead(dir);
				if (commit) reftableHeads.set(gitDir, { head, common, worktree, commit });
				return commit;
			}
			if ((!storage || storage === "files") && !usesReftable && common === undefined && worktree === undefined) {
				const commit = await readFilesHead(head, gitDir, commonGitDir);
				if (commit) return commit;
			}
		} catch {
			// Missing or unreadable metadata: use the same authoritative query as an unsupported layout.
		}
		return queryGitHead(dir);
	};
}
