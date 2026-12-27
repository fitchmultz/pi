import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

// CI fetches the synced release (v1.12.0). Shallow local checkouts may lack even the tag.
const upstream = "145f6b3a1f9239e82e587ad60a17290227ae1b55";

/** @param {string[]} args */
function paths(...args) {
	return execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
}

/** @returns {void} */
export function ensureUpstreamBase() {
	if (spawnSync("git", ["cat-file", "-e", `${upstream}^{commit}`], { stdio: "ignore" }).status !== 0) {
		execFileSync(
			"git",
			[
				"fetch",
				"--no-tags",
				"--no-write-fetch-head",
				"--depth=1",
				"https://github.com/earendil-works/pi.git",
				upstream,
			],
			{ stdio: "inherit" },
		);
	}
}

/** @returns {string[]} */
export function getForkSources() {
	if (spawnSync("git", ["cat-file", "-e", `${upstream}^{commit}`], { stdio: "ignore" }).status !== 0) {
		throw new Error(
			`Missing upstream ownership baseline ${upstream}. Run npm run check or: git fetch --no-tags --depth=1 https://github.com/earendil-works/pi.git ${upstream}`,
		);
	}
	const original = new Set(paths("ls-tree", "-r", "--name-only", "-z", upstream));
	if (original.size === 0) {
		throw new Error("Empty upstream file list");
	}
	const files = paths("ls-files", "-z", "--cached", "--others", "--exclude-standard").filter(
		(file) => /\.[cm]?[jt]sx?$/.test(file) && !original.has(file) && existsSync(file),
	);
	if (files.length === 0) {
		throw new Error("No fork-added JavaScript or TypeScript files found");
	}
	return files;
}
