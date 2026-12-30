#!/usr/bin/env node

import { readFileSync, realpathSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runScript, scriptCommand } from "./run-script.mjs";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	strict: true,
	options: {
		offline: { type: "boolean", default: false },
		unbundled: { type: "boolean", default: false },
		help: { type: "boolean", short: "h", default: false },
	},
});
if (values.help) {
	console.log(`Usage: node scripts/build.mjs [--offline] [package...]

Build runtime packages and their local dependencies in topological order, with up to six builds at once (two on Android).
--offline  Use already hydrated model data; do not refresh the catalog.
--unbundled  Build the coding-agent without its launcher bundle.
-h, --help Show this help.

Examples: npm run build
          npm run build:offline
          node scripts/build.mjs chord durable
Exit codes: 0 success, 1 invalid options, otherwise the failed build's exit code.`);
	process.exit(0);
}

const root = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));

/** @param {string} dir */
function workspace(dir) {
	/** @type {unknown} */
	const manifest = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8"));
	if (
		typeof manifest !== "object" ||
		manifest === null ||
		!("name" in manifest) ||
		typeof manifest.name !== "string"
	) {
		throw new Error(`Missing workspace name: ${dir}`);
	}
	const dependencies =
		"dependencies" in manifest && typeof manifest.dependencies === "object" && manifest.dependencies !== null
			? Object.keys(manifest.dependencies)
			: [];
	return { dir, name: manifest.name, dependencies, manifest };
}

// Start both prerequisites of AI and Chord first. Durable and the CLI wait on both branches.
const packages = [
	"schema",
	"telemetry",
	"ai",
	"chord",
	"codemode",
	"durable",
	"agent",
	"tui",
	"mcp",
	"coding-agent",
	"env",
].map(workspace);
const byDir = new Map(packages.map((pkg) => [pkg.dir, pkg]));
const byPackageName = new Map(packages.map((pkg) => [pkg.name, pkg.dir]));
const selectedDirs = new Set(positionals.length === 0 ? byDir.keys() : positionals);
// Set iteration visits newly discovered dependencies once.
for (const target of selectedDirs) {
	const pkg = byDir.get(target);
	if (!pkg) {
		console.error(`Unknown package: ${target}`);
		process.exit(1);
	}
	for (const dep of pkg.dependencies) {
		const depDir = byPackageName.get(dep);
		if (depDir !== undefined) {
			selectedDirs.add(depDir);
		}
	}
}

const pending = new Set(packages.filter((pkg) => selectedDirs.has(pkg.dir)));
const localNames = new Set([...pending].map((pkg) => pkg.name));
// Leave room for compiler workers. Android builds share a tighter memory budget.
const concurrency =
	process.platform === "android" ? 2 : Math.min(6, Math.max(2, Math.floor(availableParallelism() / 2)));
/** @type {Record<string, string>} */
const scriptOverrides = {
	...(values.offline ? { ai: "build:offline" } : {}),
	...(values.unbundled ? { "coding-agent": "build:unbundled" } : {}),
};
/** @type {Set<string>} */
const finished = new Set();
/** @type {Map<string, Promise<{name: string, code: number}>>} */
const running = new Map();
while (pending.size > 0 || running.size > 0) {
	for (const pkg of pending) {
		if (running.size >= concurrency) {
			break;
		}
		if (pkg.dependencies.some((dependency) => localNames.has(dependency) && !finished.has(dependency))) {
			continue;
		}
		pending.delete(pkg);
		const cwd = join(root, "packages", pkg.dir);
		const script = scriptOverrides[pkg.dir] ?? "build";
		running.set(
			pkg.name,
			runScript(cwd, scriptCommand(pkg.manifest, script)).then((code) => ({ name: pkg.name, code })),
		);
	}
	if (running.size === 0) {
		throw new Error("Cannot resolve runtime build dependencies");
	}
	const { name, code } = await Promise.race(running.values());
	running.delete(name);
	if (code !== 0) {
		// Stop admitting work and join every started build before returning failure.
		await Promise.all(running.values());
		process.exitCode = code;
		break;
	}
	finished.add(name);
}
