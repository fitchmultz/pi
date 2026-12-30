import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { sha256, witness } from "../proof.mjs";

const mode = process.argv[2];
assert.ok(mode === "native" || mode === "fallback");
const root = process.env["PI_PERF_REPO"];
assert.ok(root !== undefined);
const payload = process.env["PI_PERF_ARTIFACT_REPO"] ?? root;
/** @type {unknown} */
const configuration = JSON.parse(readFileSync(join(payload, "biome.json"), "utf8"));
assert.ok(typeof configuration === "object" && configuration !== null);
const plugins = "plugins" in configuration ? (configuration.plugins ?? []) : [];
assert.ok(Array.isArray(plugins));
const configurationFiles = [
	"biome.json",
	...plugins.map(
		/** @param {unknown} path */ (path) => {
			assert.ok(typeof path === "string");
			return normalize(path);
		},
	),
];
function payloadHashes() {
	// Snapshot Git's complete payload inventory, not a second implementation of Biome's file scanner.
	const paths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
		cwd: payload,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	}).split("\0");
	return Object.fromEntries(
		[...new Set([...paths.filter(Boolean), ...configurationFiles])]
			.sort((left, right) => Number(left > right) - Number(left < right))
			.map((path) => [path.replaceAll("\\", "/"), sha256(readFileSync(join(payload, path)))]),
	);
}
const fileHashes = payloadHashes();
const payloadSha256 = sha256(fileHashes);
console.log(JSON.stringify({ biomePayload: { payloadSha256, configurationFiles, fileHashes } }));
const started = performance.now();
const result = spawnSync(
	process.execPath,
	[
		...(mode === "fallback" ? ["--require", fileURLToPath(new URL("./force-android.cjs", import.meta.url))] : []),
		join(root, "scripts/biome-check.mjs"),
	],
	{ cwd: payload, env: process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);
const elapsedMs = performance.now() - started;
/** @param {string | null} output @param {NodeJS.WritableStream} stream */
function forward(output, stream) {
	if (output !== null && output.length > 0) {
		stream.write(output);
	}
}
forward(result.stdout, process.stdout);
forward(result.stderr, process.stderr);
assert.equal(result.status, 0, result.error?.message);
assert.ok(sha256(payloadHashes()) === payloadSha256, "Biome scan payload changed");
witness("biome", { mode, payloadSha256 }, { status: result.status });
console.log(JSON.stringify({ mode, elapsedMs }));
