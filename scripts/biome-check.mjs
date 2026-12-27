// Runs `biome check --error-on-warnings` for the biome.json in the current directory.
// Native Biome has no Android (Termux) binary. There, fall back to Biome's
// Node WASM bindings, which check one file at a time.
// With --changed, only the files changed against origin/main (their merge base, uncommitted and untracked files
// included) under the current directory: a run over every file costs ~20 CPU-seconds, a changed file milliseconds.
// Usage: node scripts/biome-check.mjs [--write] [--changed] | --write-staged [patch-file]
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, matchesGlob, resolve } from "node:path";

// Biome's --staged parses quoted Git paths incorrectly and follows staged symlinks.
// Check both modes: core.symlinks=false checks links out as regular files.
function stagedFiles() {
	const changed = (...args) =>
		execFileSync("git", ["diff", "--no-renames", "-z", ...args], { encoding: "utf8" }).split("\0");
	const staged = changed("--cached", "--raw", "--diff-filter=AMT");
	const unstaged = new Set(changed("--name-only"));
	const files = [];
	for (let i = 0; i < staged.length - 1; i += 2) {
		const mode = staged[i].split(" ")[1];
		const path = staged[i + 1];
		if (unstaged.has(path)) {
			console.error("Refusing to format partially staged file:", path);
			process.exit(1);
		}
		if ((mode === "100644" || mode === "100755") && lstatSync(path).isFile()) files.push(path);
	}
	return files;
}

const [mode, patch] = process.argv.slice(2);
const staged = mode === "--write-staged" ? stagedFiles() : undefined;
const write = staged !== undefined || process.argv.includes("--write");

// Capture the fixes before the hook runs the checks, not the working tree at the end.
function saveFixes() {
	if (!staged || !patch) return;
	execFileSync("git", [
		"--literal-pathspecs", "diff", "--binary", "--unified=3", "--no-color", "--no-renames",
		"--default-prefix", "--no-ext-diff", "--no-textconv",
		`--output=${patch}`, "--", ...staged,
	]);
}

// Past this many changed files one run over everything is as cheap, and the command line stays short.
const MAX_CHANGED = 500;
const changed = staged ?? (process.argv.includes("--changed") ? changedFiles() : undefined);
if (changed?.length === 0) process.exit(0);

/**
 * The files changed against origin/main under the current directory, relative to it; undefined (check everything)
 * without an origin/main or past MAX_CHANGED files, where one run over everything is as cheap and the command line
 * stays short.
 */
function changedFiles() {
	const git = (...args) => {
		const result = spawnSync("git", args, { encoding: "utf8" });
		return result.status === 0 ? result.stdout : undefined;
	};
	const base = git("merge-base", "origin/main", "HEAD")?.trim();
	if (base === undefined) return undefined;
	const tracked = git("diff", "-z", "--name-only", "--relative", "--diff-filter=d", base);
	const untracked = git("ls-files", "-z", "--others", "--exclude-standard");
	if (tracked === undefined || untracked === undefined) return undefined;
	const files = new Set((tracked + untracked).split("\0").filter(Boolean));
	return files.size > MAX_CHANGED ? undefined : [...files];
}

// Same platform table as @biomejs/biome/bin/biome.
const hasNativeBinary = ["win32", "darwin", "linux"].includes(process.platform) && ["x64", "arm64"].includes(process.arch);

if (hasNativeBinary) {
	const biomeBin = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
	const paths = changed ? ["--no-errors-on-unmatched", "--files-ignore-unknown=true", ...changed.map((path) => `./${path}`)] : ["."];
	const args = ["check", "--error-on-warnings", ...(write ? ["--write"] : []), ...paths];
	const result = spawnSync(process.execPath, [biomeBin, ...args], { stdio: ["inherit", "pipe", "inherit"] });
	if (result.error) throw result.error;
	// The pinned launcher reports success on signals (biomejs/biome#12251). Even zero files produce a summary.
	if (result.status === 0 && !result.stdout.length) throw new Error("Biome exited without reporting a result");
	if (!changed && result.status === 0 && /\bChecked 0 files\b/.test(result.stdout.toString())) throw new Error("Biome checked no files");
	writeFileSync(1, result.stdout);
	if (result.status === 0) saveFixes();
	process.exit(result.status ?? 1);
}

const { MemoryFileSystem, main, Workspace } = createRequire(import.meta.url)("@biomejs/wasm-nodejs");

// The WASM API has no CLI file scanner. Git supplies tracked and untracked
// files while respecting .gitignore; biome.json supplies the include patterns.
// A negated pattern also excludes everything below a matching directory.
const configuration = JSON.parse(readFileSync("biome.json", "utf8"));
const patterns = configuration.files?.includes ?? ["**"];
const projectFiles = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
	encoding: "utf8",
}).split("\0").filter(Boolean);
const files = (changed ?? projectFiles).filter((path) => {
	let included = false;
	for (const pattern of patterns) {
		if (pattern.startsWith("!")) {
			const glob = pattern.replace(/^!+/, "");
			if (matchesGlob(path, glob) || matchesGlob(path, `${glob}/**`)) included = false;
		} else if (matchesGlob(path, pattern)) {
			included = true;
		}
	}
	return included;
});

// The WASM workspace cannot read the disk. What it needs from the project is
// preloaded into its in-memory file system by absolute path, as the CLI
// addresses files: the GritQL plugins referenced by biome.json, then the
// package manifests.
main();
const fileSystem = new MemoryFileSystem();
const plugins = new Set([
	...(configuration.plugins ?? []),
	...(configuration.overrides ?? []).flatMap((override) => override.plugins ?? []),
]);
for (const plugin of plugins) {
	fileSystem.insert(resolve(plugin), readFileSync(plugin));
}
// Biome enables a rule domain (React, test runners) for a file when the
// nearest package.json declares a matching dependency. The CLI finds those
// manifests by scanning the project on disk; the same scan runs below over
// the in-memory copies. Biome looks a file's manifest up along the ancestors
// of its path, so checked files are opened by absolute path too.
for (const path of projectFiles) {
	if (basename(path) === "package.json") fileSystem.insert(resolve(path), readFileSync(path));
}
const workspace = Workspace.withFileSystem(fileSystem);
const { projectKey } = workspace.openProject({ path: process.cwd(), openUninitialized: true });
workspace.updateSettings({ projectKey, configuration, workspaceDirectory: process.cwd() });
workspace.scanProject({ projectKey, scanKind: "knownFiles", force: false, verbose: false, watch: false });

function withFile(path, content, run) {
	workspace.openFile({ projectKey, path, content: { type: "fromClient", content, version: 0 } });
	try {
		return run();
	} finally {
		workspace.closeFile({ projectKey, path });
	}
}

let failures = 0;
let checked = 0;
try {
	for (const file of files) {
		const path = resolve(file);
		// Features are independent: HTML, for example, can be linted with its formatter disabled.
		const { featuresSupported } = workspace.fileFeatures({ projectKey, path, features: ["lint", "assist", "format"] });
		const format = featuresSupported.format === "supported";
		const categories = ["syntax"];
		if (featuresSupported.lint === "supported") categories.push("lint");
		if (featuresSupported.assist === "supported") categories.push("action");
		if (!format && categories.length === 1) continue;
		const original = readFileSync(path, "utf8");
		const fixed = write && categories.length > 1
			? withFile(
					path,
					original,
					() =>
						workspace.fixFile({
							projectKey,
							path,
							fixFileMode: "safeFixes",
							shouldFormat: false,
							ruleCategories: categories,
						}).code,
				)
			: original;
		const { diagnostics, formatted } = withFile(path, fixed, () => {
			const { diagnostics } = workspace.pullDiagnostics({
				projectKey,
				path,
				categories,
				pullCodeActions: false,
			});
			if (!format) return { diagnostics, formatted: fixed };
			// Like the CLI with formatWithErrors: false, skip formatting files with syntax errors.
			const syntax = workspace.pullDiagnostics({ projectKey, path, categories: ["syntax"], pullCodeActions: false });
			const formatted = syntax.errors === 0 ? workspace.formatFile({ projectKey, path }).code : fixed;
			return { diagnostics, formatted };
		});
		if (write && formatted !== original) writeFileSync(path, formatted);
		for (const diagnostic of diagnostics) {
			if (diagnostic.severity === "hint") continue;
			// Biome's WASM build reports its version as 0.0.0. Keep the real
			// schema URL for editors, but ignore only this spurious mismatch.
			if (
				file === "biome.json" &&
				diagnostic.category === "deserialize" &&
				diagnostic.description === "The configuration schema version does not match the CLI version 0.0.0"
			)
				continue;
			console.error(`${file}: ${diagnostic.severity} ${diagnostic.category ?? ""}: ${diagnostic.description}`);
			failures++;
		}
		if (!write && formatted !== original) {
			console.error(`${file}: formatting differs (run with --write)`);
			failures++;
		}
		checked++;
	}
} finally {
	workspace.free();
}
console.log(`Biome WASM: checked ${checked} files; ${failures} diagnostics.`);
if (!changed && checked === 0) throw new Error("Biome checked no files");
if (failures > 0) process.exitCode = 1;
else saveFixes();
