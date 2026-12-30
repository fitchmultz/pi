// Incremental TypeScript builds for the large runtime workspaces.
import { spawnSync } from "node:child_process";
import { createHash, hash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const info = join("../../.artifacts/tsc", `${basename(process.cwd())}.tsbuildinfo`);
const stamp = `${info}.sha256`;

// tsc trusts its build info even after a partial clean or an intervening build
// from another branch. Only reuse it with the exact outputs it describes.
function fingerprint() {
	const digest = createHash("sha256").update(readFileSync(info));
	// JS and declarations both have maps; the catalog, assets and bundle are
	// produced separately on every build and aren't part of incremental emit.
	const files = new Set(readdirSync("dist", { recursive: true, encoding: "utf8" }));
	for (const map of [...files].filter((path) => path.endsWith(".map")).sort()) {
		const output = map.slice(0, -4);
		digest
			.update(map)
			.update("\0")
			.update(hash("sha256", readFileSync(join("dist", map))));
		if (files.has(output)) {
			digest.update(hash("sha256", readFileSync(join("dist", output))));
		}
	}
	return digest.digest("hex");
}

if (existsSync(info) && (!existsSync("dist") || !existsSync(stamp) || readFileSync(stamp, "utf8") !== fingerprint())) {
	rmSync(info);
}
rmSync(stamp, { force: true });
const result = spawnSync("tsc", ["-p", "tsconfig.build.json", "--incremental", "--tsBuildInfoFile", info], {
	stdio: "inherit",
});
if (result.error) {
	throw result.error;
}
if (result.status !== 0) {
	process.exit(result.status ?? 1);
}
writeFileSync(stamp, fingerprint());
