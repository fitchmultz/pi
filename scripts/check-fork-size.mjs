import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireUpstreamRef } from "./fork-sources.mjs";

/** @param {string[]} args */
function gitPaths(args) {
	return execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
}

const upstream = requireUpstreamRef();
const original = new Set(gitPaths(["ls-tree", "-r", "--name-only", "-z", upstream]));
const added = gitPaths(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"]).filter(
	(file) => !original.has(file),
);
const dir = mkdtempSync(join(tmpdir(), "pi-fork-size-"));
try {
	const list = join(dir, "files");
	writeFileSync(list, added.length === 0 ? "" : `${added.join("\0")}\0`);
	const result = spawnSync(
		"sh",
		["scripts/check-size.sh", "--files-from", list, "--record", ".fitchhub/standards-record.json"],
		{
			stdio: "inherit",
		},
	);
	if (result.error) {
		throw result.error;
	}
	process.exitCode = result.status ?? 1;
} finally {
	rmSync(dir, { recursive: true, force: true });
}
