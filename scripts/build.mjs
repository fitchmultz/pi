#!/usr/bin/env node

import { readFileSync, realpathSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runScript } from "./run-script.mjs";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	strict: true,
	options: {
		offline: { type: "boolean", default: false },
		help: { type: "boolean", short: "h", default: false },
	},
});
if (values.help) {
	console.log(`Usage: node scripts/build.mjs [--offline] [package...]

Build runtime packages and their local dependencies in topological order, with up to six builds at once (two on Android).
--offline  Use already hydrated model data; do not refresh the catalog.
-h, --help Show this help.

Examples: npm run build
          npm run build:offline
          node scripts/build.mjs chord durable
Exit codes: 0 success, 1 invalid options, otherwise the failed build's exit code.`);
	process.exit(0);
}

const root = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
// Start both prerequisites of AI and Chord first. Durable and the CLI wait on both branches.
const packages = new Map([
	"schema", "telemetry", "ai", "chord", "codemode", "durable", "agent", "tui", "mcp",
	"coding-agent", "env",
].map((name) => [name, JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"))]));
const byPackageName = new Map([...packages].map(([dir, pkg]) => [pkg.name, dir]));
const selectedDirs = new Set();
if (positionals.length === 0) {
	for (const dir of packages.keys()) selectedDirs.add(dir);
} else {
	const queue = [...positionals];
	while (queue.length > 0) {
		const target = queue.shift();
		if (!packages.has(target)) {
			console.error(`Unknown package: ${target}`);
			process.exit(1);
		}
		if (selectedDirs.has(target)) continue;
		selectedDirs.add(target);
		for (const dep of Object.keys(packages.get(target).dependencies ?? {})) {
			const depDir = byPackageName.get(dep);
			if (depDir) queue.push(depDir);
		}
	}
}

const localNames = new Set([...selectedDirs].map((dir) => packages.get(dir).name));
// Leave room for compiler workers. Android builds share a tighter memory budget.
const concurrency = process.platform === "android" ? 2 : Math.min(6, Math.max(2, Math.floor(availableParallelism() / 2)));
const pending = new Map([...packages].filter(([dir]) => selectedDirs.has(dir)));
const finished = new Set();
const running = new Map();
while (pending.size > 0 || running.size > 0) {
	for (const [name, pkg] of pending) {
		if (running.size >= concurrency) break;
		if (Object.keys(pkg.dependencies ?? {}).some((dependency) => localNames.has(dependency) && !finished.has(dependency))) {
			continue;
		}
		pending.delete(name);
		const cwd = join(root, "packages", name);
		const script = name === "ai" && values.offline ? "build:offline" : "build";
		running.set(name, runScript(cwd, pkg.scripts[script]).then((code) => ({ name, code })));
	}
	if (running.size === 0) throw new Error("Cannot resolve runtime build dependencies");
	const { name, code } = await Promise.race(running.values());
	running.delete(name);
	if (code !== 0) {
		// Stop admitting work and join every started build before returning failure.
		await Promise.all(running.values());
		process.exitCode = code;
		break;
	}
	finished.add(packages.get(name).name);
}
