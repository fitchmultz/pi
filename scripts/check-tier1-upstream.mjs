import { execFileSync, spawnSync } from "node:child_process";
import { requireUpstreamRef } from "./fork-sources.mjs";

// apps/roam-windows includes ci/test/stand-in-dl.py.
const tier1 = [
	"AGENTS.md",
	"apps/roam-windows",
	"apps/roam-mac/scripts/appcast-feed.py",
	"apps/roam-mac/scripts/test/stand-in-dl.py",
	"packages/tui/native/win32",
	"packages/coding-agent/examples/extensions/doom-overlay",
];

const upstream = requireUpstreamRef();
const upstreamPaths = new Set(
	execFileSync("git", ["ls-tree", "-z", "--name-only", upstream, "--", ...tier1], { encoding: "utf8" }).split("\0"),
);
for (const file of tier1) {
	if (!upstreamPaths.has(file)) {
		throw new Error(`Tier 1 path is missing at ${upstream}: ${file}`);
	}
}
const diff = spawnSync("git", ["diff", "--exit-code", upstream, "--", ...tier1], { stdio: "inherit" });
if (diff.error) {
	throw diff.error;
}
const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ...tier1], {
	encoding: "utf8",
})
	.split("\0")
	.filter(Boolean);
for (const file of untracked) {
	console.error(`Untracked file in Tier 1 upstream scope: ${file}`);
}
process.exitCode = diff.status === 0 && untracked.length === 0 ? 0 : 1;
