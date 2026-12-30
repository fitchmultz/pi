import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "yaml";
import { requireUpstreamRef } from "./fork-sources.mjs";

const macRoot = "apps/roam-mac";
const shellPath = /\.(?:sh|bash)$/;
const shellShebang =
	/^#![ \t]*(?:(?:[^\s]*\/)?env[ \t]+(?:-S[ \t]+)?)?(?:[^\s]*\/)?(?:sh|bash|dash|ash|ksh|mksh|zsh|fish|busybox[ \t]+ash)(?:\s|$)/;
const parentPathSegment = /(?:^|[/\\])\.\.(?:$|[/\\])/;
const actionCommit = /@[0-9a-f]{40}$/;
const imageDigest = /^\S+@sha256:[0-9a-f]{64}$/;

/**
 * @param {string} upstream
 * @param {string} [cwd]
 */
export function discoverChangedPaths(upstream, cwd = process.cwd()) {
	const options = /** @type {const} */ ({ cwd, encoding: "utf8" });
	const changed = execFileSync(
		"git",
		["diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", upstream, "--"],
		options,
	);
	const untracked = execFileSync("git", ["ls-files", "-z", "--others", "--exclude-standard"], options);
	return [...new Set(`${changed}${untracked}`.split("\0").filter(Boolean))].sort();
}

/**
 * @param {readonly string[]} paths
 * @param {string} [cwd]
 */
export function discoverShellScripts(paths, cwd = process.cwd()) {
	const header = Buffer.alloc(256);
	return paths.filter((file) => {
		const path = join(cwd, file);
		if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) {
			return false;
		}
		if (shellPath.test(file) || file === ".husky/pre-commit") {
			return true;
		}
		const fd = openSync(path, "r");
		try {
			const length = readSync(fd, header);
			return shellShebang.test(header.toString("utf8", 0, length));
		} finally {
			closeSync(fd);
		}
	});
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
	return isMapping(value) ? value : undefined;
}

/** @param {unknown} value @returns {readonly unknown[]} */
function sequence(value) {
	return Array.isArray(value) ? value : [];
}

/** @param {unknown} label */
function osFamily(label) {
	if (typeof label !== "string") {
		return;
	}
	if (/(?:^|[-_])(?:macos|xcode|darwin)(?:$|[-_])/i.test(label)) {
		return "macOS";
	}
	if (/(?:^|[-_])(?:ubuntu|linux)(?:$|[-_])/i.test(label)) {
		return "Linux";
	}
	if (/(?:^|[-_])windows(?:$|[-_])/i.test(label)) {
		return "Windows";
	}
	return;
}

/**
 * Check source-level runner and dependency pins that actionlint does not verify.
 * @param {string} source
 * @param {string} file
 * @returns {string[]}
 */
export function verifyWorkflowPolicy(source, file) {
	/** @type {unknown} */
	const document = parse(source);
	/** @type {string[]} */
	const failures = [];
	/** @param {unknown} uses @param {string} location */
	function checkUses(uses, location) {
		if (typeof uses !== "string") {
			return;
		}
		if (uses.startsWith("./")) {
			if (parentPathSegment.test(uses)) {
				failures.push(`${file}: ${location}: local path must not contain a .. segment: ${uses}`);
			}
		} else if (!actionCommit.test(uses)) {
			failures.push(`${file}: ${location}: pin ${uses} to a 40-character lowercase commit SHA`);
		}
	}
	/** @param {unknown} container @param {string} location */
	function checkImage(container, location) {
		const image = mapping(container)?.["image"] ?? container;
		if (typeof image !== "string" || !imageDigest.test(image)) {
			failures.push(`${file}: ${location}: pin the image to an @sha256 digest`);
		}
	}
	const jobs = mapping(mapping(document)?.["jobs"]) ?? {};
	for (const [name, spec] of Object.entries(jobs)) {
		const job = mapping(spec);
		if (!job) {
			continue;
		}
		const location = `jobs.${name}`;
		checkUses(job["uses"], `${location}.uses`);
		for (const [index, step] of sequence(job["steps"]).entries()) {
			checkUses(mapping(step)?.["uses"], `${location}.steps[${index.toString()}].uses`);
		}
		if (job["container"] !== undefined) {
			checkImage(job["container"], `${location}.container`);
		}
		for (const [service, serviceSpec] of Object.entries(mapping(job["services"]) ?? {})) {
			// GitHub permits an empty service image to disable that service.
			if (mapping(serviceSpec)?.["image"] !== "") {
				checkImage(serviceSpec, `${location}.services.${service}`);
			}
		}
		const runner = job["runs-on"];
		const labels = sequence(mapping(runner)?.["labels"] ?? runner);
		const families = new Set(labels.map(osFamily).filter(Boolean));
		if (families.size > 1) {
			failures.push(`${file}: ${location}.runs-on: mixes runner OS families (${[...families].join(", ")})`);
		}
	}
	return failures;
}

/** @param {string} tool @param {string[]} files @param {string} [cwd] */
function run(tool, files, cwd = process.cwd()) {
	if (files.length === 0) {
		return;
	}
	const result = spawnSync(tool, ["--", ...files], { cwd, stdio: "inherit" });
	if (result.error) {
		throw new Error(`Could not run ${tool}; make sure it is on PATH.`, { cause: result.error });
	}
	if (result.status !== 0) {
		process.exitCode = result.status ?? 1;
	}
}

function main() {
	const shellcheck = spawnSync("sh", ["-c", "command -v shellcheck"], { stdio: "ignore" });
	if (shellcheck.status !== 0) {
		throw new Error("Install shellcheck and make it available on PATH to run ShellCheck and actionlint.", {
			cause: shellcheck.error,
		});
	}
	const paths = discoverChangedPaths(requireUpstreamRef());
	const scripts = discoverShellScripts(paths);
	const macScripts = scripts.filter((file) => file.startsWith(`${macRoot}/`));
	run(
		"shellcheck",
		scripts.filter((file) => !file.startsWith(`${macRoot}/`)),
	);
	run(
		"shellcheck",
		macScripts.map((file) => relative(macRoot, file)),
		macRoot,
	);

	const workflows = paths.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
	for (const file of workflows) {
		try {
			for (const failure of verifyWorkflowPolicy(readFileSync(file, "utf8"), file)) {
				console.error(failure);
				process.exitCode = 1;
			}
		} catch (error) {
			console.error(`${file}: could not check workflow policy`, error);
			process.exitCode = 1;
		}
	}
	run("actionlint", workflows);
}

if (import.meta.main) {
	main();
}
