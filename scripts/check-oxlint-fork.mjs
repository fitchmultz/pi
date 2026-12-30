import { spawnSync } from "node:child_process";
import { accessSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import oxlintPackage from "oxlint/package.json" with { type: "json" };
import { API } from "typescript/sync";
import { getForkSources } from "./fork-sources.mjs";
import { termuxCompiler } from "./termux-compiler.ts";

if (existsSync("oxlint-suppressions.json")) {
	throw new Error("Remove oxlint-suppressions.json; fork lint does not allow bulk suppressions.");
}
const [, major, minor] = /^(\d+)\.(\d+)\.\d+(?:\+.*)?$/.exec(oxlintPackage.version) ?? [];
if (!(Number(major) > 1 || (Number(major) === 1 && Number(minor) >= 100))) {
	throw new Error(`Fork lint requires oxlint >= 1.100.0; found ${oxlintPackage.version}.`);
}

const forkSources = getForkSources();

const api = new API({ cwd: process.cwd(), tsserverPath: termuxCompiler });
try {
	const root = api.parseConfigFile(resolve("tsconfig.json"));
	const scripts = api.parseConfigFile(resolve("scripts/tsconfig.json"));
	const roam = api.parseConfigFile(resolve("apps/roam/tsconfig.json"));
	/** @type {Set<string>} */
	const checked = new Set([...root.fileNames, ...scripts.fileNames, ...roam.fileNames]);
	const missing = forkSources.filter((file) => !checked.has(resolve(file)));
	if (missing.length !== 0) {
		throw new Error(`Add unchecked fork sources to a checked TypeScript project:\n${missing.join("\n")}`);
	}
} finally {
	api.close();
}

const require = createRequire(import.meta.url);
const oxlint = join(dirname(require.resolve("oxlint/package.json")), "bin", "oxlint");
try {
	accessSync(join(dirname(require.resolve("tsrs/package.json")), "bin", "tsrs-lint"));
} catch (cause) {
	throw new Error(
		`Type-aware fork lint requires tsrs-lint, which has no published binary for ${process.platform}/${process.arch}. Run npm run check on Linux, macOS, or CI for full acceptance.`,
		{ cause },
	);
}
const result = spawnSync(
	process.execPath,
	[
		oxlint,
		"-c",
		".oxlintrc.json",
		"--disable-nested-config",
		"--type-aware",
		"--deny-warnings",
		"--report-unused-disable-directives-severity",
		"error",
		"--no-ignore",
		"--",
		...forkSources,
	],
	{ stdio: "inherit" },
);
if (result.error) {
	throw result.error;
}
process.exitCode = result.status ?? 1;
