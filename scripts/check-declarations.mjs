// Verify coverage against the actual compiler program, including module augmentations and their targets.
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { termuxCompiler } from "./termux-compiler.ts";

const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
const command = termuxCompiler ?? process.execPath;
const args = termuxCompiler === undefined ? [tsc] : [];
// Roam and the Chord gallery each declare a default export for *?url in independent browser builds.
const projects = ["tsconfig.declarations.json", "tsconfig.declarations.roam.json"];
const declarations = execFileSync(
	"git",
	["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.d.ts", "*.d.mts", "*.d.cts"],
	{ encoding: "utf8" },
)
	.split("\0")
	.filter(Boolean);
if (declarations.length === 0) {
	throw new Error("No declarations found");
}
const required = [
	...declarations,
	"packages/coding-agent/src/core/keybindings.ts",
	"packages/coding-agent/src/core/messages.ts",
	"packages/tui/src/index.ts",
	"packages/agent/src/index.ts",
];
const included = new Set();
for (const project of projects) {
	const listed = execFileSync(command, [...args, "-p", project, "--listFilesOnly"], {
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	for (const file of listed.split(/\r?\n/)) {
		if (file !== "") {
			included.add(resolve(file));
		}
	}
}
const missing = required.filter((file) => !included.has(resolve(file)));
if (missing.length !== 0) {
	throw new Error(`Missing from declaration projects:\n${missing.join("\n")}`);
}

for (const project of projects) {
	const result = spawnSync(command, [...args, "-p", project, "--noEmit"], { stdio: "inherit" });
	if (result.error) {
		throw result.error;
	}
	if (result.status !== 0) {
		process.exitCode = result.status ?? 1;
	}
}
