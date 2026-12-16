import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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
	return new Promise((resolve) => {
		execFile("git", ["rev-parse", "HEAD"], { cwd: dir }, (error, stdout) =>
			resolve(error ? undefined : stdout.trim()),
		);
	});
}

function readOptional(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8").trimEnd();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

function readFilesHead({ commonGitDir, headPath }: GitPaths, config: string): string | undefined {
	const gitDir = dirname(headPath);
	let value = readFileSync(headPath, "utf8").trim();
	const seen = new Set<string>();
	while (value.startsWith("ref:")) {
		const ref = value.slice(4).trimStart();
		if (!ref.startsWith("refs/") || ref.includes("..") || ref.includes("\\") || seen.has(ref)) {
			throw new Error("Unsupported symbolic reference");
		}
		seen.add(ref);
		// gitrepository-layout: only these ref namespaces are local to a linked worktree.
		const dir = /^refs\/(?:bisect|worktree|rewritten)\//.test(ref) ? gitDir : commonGitDir;
		const loose = readOptional(join(dir, ref));
		if (loose !== undefined) {
			value = loose;
			continue;
		}
		const packed = readOptional(join(commonGitDir, "packed-refs"));
		const line = packed?.split("\n").find((line) => line.endsWith(` ${ref}`));
		if (!line) return undefined; // Unborn branch.
		value = line.slice(0, line.indexOf(" "));
	}
	const length = /^\s*objectformat\s*=\s*sha256\b/im.test(config) ? 64 : 40;
	if (value.length !== length || !/^[0-9a-f]+$/i.test(value)) throw new Error("Unsupported object ID");
	return value.toLowerCase();
}

/** Read ordinary refs directly. Only reftable needs a cached Git query per table generation. */
export function createGitHeadReader() {
	const tables = new Map<string, { stamp: string; head: Promise<string | undefined> }>();
	return async (dir: string): Promise<string | undefined> => {
		if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR) return queryGitHead(dir);
		try {
			let root = resolve(dir);
			while (!existsSync(join(root, ".git"))) {
				const parent = dirname(root);
				if (parent === root) return undefined;
				root = parent;
			}
			const paths = readGitPaths(root);
			if (!paths) return queryGitHead(dir);
			const { commonGitDir, headPath } = paths;
			const config = readFileSync(join(commonGitDir, "config"), "utf8");
			const storage = /^\s*refstorage\s*=\s*(\S+)/im.exec(config)?.[1]?.toLowerCase();
			if (!storage || storage === "files") return readFilesHead(paths, config);
			if (storage !== "reftable") return queryGitHead(dir);

			const gitDir = dirname(headPath);
			const shared = readFileSync(join(commonGitDir, "reftable", "tables.list"), "utf8");
			const local = gitDir === commonGitDir ? "" : readOptional(join(gitDir, "reftable", "tables.list"));
			const stamp = `${commonGitDir}\0${shared}\0${local}`;
			const cached = tables.get(headPath);
			if (cached?.stamp === stamp) return cached.head;
			const head = queryGitHead(dir);
			tables.set(headPath, { stamp, head });
			if (!(await head) && tables.get(headPath)?.head === head) tables.delete(headPath);
			return head;
		} catch {
			return queryGitHead(dir);
		}
	};
}
