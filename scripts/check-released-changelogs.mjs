#!/usr/bin/env node

/**
 * Fails when a released section of a published package's CHANGELOG.md differs from the release tag
 * matching the workspace package version that this tree is synced to.
 *
 * A branch that adds an entry under `## [Unreleased]` and is merged after a release lands the entry under the release's
 * heading: the diff anchors on the lines around it, which the release left under `## [x.y.z]`. The synced tag's file
 * holds every released section as released, so one comparison per changelog covers them all.
 * CI runs this after fetching the synced release tag; `npm run check` does not.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getPublicWorkspacePackages } from "./release-packages.mjs";

const RELEASED_HEADING = /^## \[\d+\.\d+\.\d+\]/m;

const publicPackages = getPublicWorkspacePackages();
const versions = [...new Set(publicPackages.map((pkg) => pkg.version).filter(Boolean))];
if (versions.length !== 1) {
	console.error(`Expected one shared public package version, found: ${versions.join(", ") || "none"}.`);
	process.exit(1);
}
const expectedTag = `v${versions[0]}`;
const matchingTags = git(["tag", "--list", expectedTag]).split("\n").filter(Boolean);
const tag = matchingTags[0];
if (!tag) {
	console.error(
		`Release tag ${expectedTag} not found. Fetch it from upstream: git fetch --depth=1 https://github.com/earendil-works/pi.git refs/tags/${expectedTag}:refs/tags/${expectedTag}`,
	);
	process.exit(1);
}

let failed = false;
let checked = 0;
for (const { directory } of publicPackages) {
	const path = join(directory, "CHANGELOG.md").replaceAll("\\", "/");
	if (!existsSync(path)) continue;
	const tagged = gitFileAt(tag, path);
	// A package first published after the tag has no released sections to compare.
	if (tagged === undefined) continue;
	checked++;
	const current = releasedPart(readFileSync(path, "utf8"));
	const released = releasedPart(tagged);
	if (current === released) continue;
	failed = true;
	console.error(`${path}: released sections differ from ${tag}:`);
	for (const line of changedLines(released, current)) console.error(`  ${line}`);
}

if (!checked) throw new Error(`No public package changelogs compared with ${tag}`);
if (failed) {
	console.error("\nReleased sections are fixed. Move new entries to ## [Unreleased] and restore the rest as in the tag.");
	process.exit(1);
}
console.log(`Released changelog sections match ${tag}.`);

function git(args) {
	return execFileSync("git", args, { encoding: "utf8" }).trim();
}

/** `path` as it was at `ref`, or undefined when it did not exist there. */
function gitFileAt(ref, path) {
	// Unlike cat-file -e, ls-tree distinguishes an absent path (empty output) from a broken tag or Git failure.
	if (!git(["ls-tree", "--name-only", ref, "--", path])) return undefined;
	return execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8" });
}

/** The text from the first `## [x.y.z]` heading on: everything below `## [Unreleased]`. */
function releasedPart(text) {
	const match = RELEASED_HEADING.exec(text);
	return match ? text.slice(match.index) : "";
}

/** The lines only one side has, `+` for added and `-` for removed, each with the release heading it is under. */
function changedLines(before, after) {
	const counts = new Map();
	for (const line of before.split("\n")) counts.set(line, (counts.get(line) ?? 0) + 1);
	const added = [];
	let heading = "";
	for (const line of after.split("\n")) {
		if (RELEASED_HEADING.test(line)) heading = line.match(/\[[^\]]+\]/)[0];
		const count = counts.get(line) ?? 0;
		if (count > 0) counts.set(line, count - 1);
		else added.push(`+ ${heading} ${line}`);
	}
	const removed = [...counts].flatMap(([line, count]) => Array.from({ length: count }, () => `- ${line}`));
	return [...added, ...removed];
}
