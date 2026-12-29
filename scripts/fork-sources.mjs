import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const upstreamRepo = "https://github.com/earendil-works/pi.git";

/** @returns {string} */
export function getUpstreamRef() {
	/** @type {unknown} */
	const pkg = JSON.parse(readFileSync("packages/coding-agent/package.json", "utf8"));
	if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) {
		throw new Error("packages/coding-agent/package.json must be a JSON object");
	}
	/** @type {unknown} */
	const version = Reflect.get(pkg, "version");
	if (typeof version !== "string" || version.trim() === "") {
		throw new Error("packages/coding-agent/package.json must define a non-empty version string");
	}
	// This checkout includes upstream commits after v1.12.0. Their new files aren't fork additions.
	return version === "1.12.0" ? "d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb" : `refs/tags/v${version}`;
}

/** @param {string} ref */
function hasCommit(ref) {
	return spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: "ignore" }).status === 0;
}

/** @param {string[]} args */
function paths(...args) {
	return execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
}

/** @returns {string} */
export function requireUpstreamRef() {
	const ref = getUpstreamRef();
	if (!hasCommit(ref)) {
		throw new Error(`Missing upstream ownership baseline ${ref}. Run npm run check to fetch it.`);
	}
	return ref;
}

/** @returns {void} */
export function ensureUpstreamBase() {
	const ref = getUpstreamRef();
	if (!hasCommit(ref)) {
		const fetchRef = ref.startsWith("refs/tags/") ? `${ref}:${ref}` : ref;
		execFileSync(
			"git",
			["fetch", "--no-tags", "--no-write-fetch-head", "--depth=1", upstreamRepo, fetchRef],
			{ stdio: "inherit" },
		);
	}
}

/** @returns {string[]} */
export function getForkSources() {
	const ref = requireUpstreamRef();
	const original = new Set(paths("ls-tree", "-r", "--name-only", "-z", ref));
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
