#!/usr/bin/env node

// Scope the workspace matrix, never the build, install or changelog checks.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { verifiedBaseline } from "./ci-reuse.mjs";

const help = `Usage:
  node scripts/ci-scope.mjs --event pull_request|push|workflow_dispatch [--base SHA --head SHA]

Compare immutable Git commits (the merge base on pull_request; every change
since verified main CI on push), print JSON, and write the scope and platform
matrices to GITHUB_OUTPUT. Manual dispatch, unknown paths, workspace configuration
and missing comparisons run all suites.`;

const ZERO_SHA = "0".repeat(40);
const SHA_PATTERN = /^[a-f0-9]{40}$/;

const ROOT_DOC_FILES = new Set([
	"AGENTS.md", "AGENTS.override.md", "CONTRIBUTING.md", "FORK.md", "LICENSE", "README.md", "SECURITY.md",
]);

const git = (...args) =>
	execFileSync("git", args, {
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 64 * 1024 * 1024,
	});

const isWorkspaceConfig = (path) => /(^|\/)(package(-lock)?\.json|tsconfig[^/]*\.json)$/.test(path);

const isDocsOnlyPath = (path) =>
	!isWorkspaceConfig(path) &&
	(ROOT_DOC_FILES.has(path) ||
		(path.startsWith("docs/") && path.endsWith(".md")) ||
		path.startsWith(".pi/notes/") ||
		/^packages\/(?!coding-agent\/)[^/]+\/README\.md$/.test(path) ||
		/^packages\/[^/]+\/(CHANGELOG|FORK_CHANGELOG|containerization)\.md$/.test(path) ||
		/^packages\/(?!coding-agent\/|chord\/)[^/]+\/docs\/.+\.md$/.test(path) ||
		/^packages\/[^/]+\/THIRD_PARTY_NOTICES\//.test(path) ||
		path === "packages/tui/native/darwin/README.md" ||
		/^packages\/chord\/src\/.+\/README\.md$/.test(path));

const allSuites = ["coding-agent", "other", "durable", "chord", "roam"];

function selectSuites(files) {
	// Pi Roam has its own Linux page suite. The workspace dependency test checks its
	// shared inputs along with the CLI's private and transitive consumers.
	const suites = new Set();
	for (const path of files) {
		if (isDocsOnlyPath(path)) continue;
		if (path.startsWith("apps/roam/")) {
			suites.add("roam");
			continue;
		}
		const pkg = /^packages\/([^/]+)\//.exec(path)?.[1];
		if (isWorkspaceConfig(path) || !["coding-agent", "evals", "agent", "tui", "mcp", "ai", "codemode"].includes(pkg)) {
			return allSuites;
		}
		suites.add("coding-agent");
		if (pkg !== "coding-agent" && pkg !== "evals") suites.add("other");
		if (pkg === "ai" || pkg === "codemode") suites.add("durable");
		if (pkg === "ai" || pkg === "codemode" || pkg === "mcp") suites.add("roam");
	}
	return allSuites.filter((suite) => suites.has(suite));
}

const ROAM_SHARDS = 4;

function testMatrix(suites) {
	const lane = (name, node, os) => ({
		name, node, os,
		label: `test (${name} / Node ${node}${os === "macos-latest" ? ", macos" : ""})`,
	});
	return {
		include: suites.flatMap((name) => {
			if (name === "roam") {
				return Array.from({ length: ROAM_SHARDS }, (_, index) => {
					const shard = `${index + 1}/${ROAM_SHARDS}`;
					return {
						name, node: "26", os: "ubuntu-latest", shard, roamChecks: index === 0,
						label: `test (roam / Node 26, ${shard})`,
					};
				});
			}
			return [
				...(name === "coding-agent" || name === "other" ? [lane(name, "24", "ubuntu-latest")] : []),
				lane(name, "26", "ubuntu-latest"),
				lane(name, "26", "macos-latest"),
			];
		}),
	};
}

function assertShaFormat(label, sha) {
	if (!SHA_PATTERN.test(sha ?? "")) {
		throw new Error(`${label} must be a 40-character lowercase hex commit SHA`);
	}
}

function hasCommit(sha) {
	return spawnSync("git", ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { timeout: 30_000 }).status === 0;
}

function pushPaths(base, head) {
	const repo = process.env.GITHUB_REPOSITORY;
	if (!repo) return [];
	try {
		const [checkout, ...parents] = git("rev-list", "--first-parent", "HEAD").trim().split("\n");
		const previous = parents.indexOf(base);
		if (checkout !== head || previous === -1) return [];
		const baseline = verifiedBaseline(repo, parents.slice(previous));
		if (!baseline) return [];
		// Include merges, deletions and changes later reverted. An endpoint diff
		// can turn a skipped code change followed by a revert into a docs-only run.
		const paths = git(
			"log", "--first-parent", "--diff-merges=first-parent", "--no-renames",
			"--format=", "--name-only", "-z", `${baseline}..${head}`, "--",
		);
		if (process.env.GITHUB_STEP_SUMMARY) {
			appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Cumulative changes since verified main CI at ${baseline}.\n`);
		}
		return [...new Set(paths.split("\0").filter(Boolean))];
	} catch {
		// Missing history or API proof must select every lane. Never log API output.
		return [];
	}
}

function changedPaths({ event, base, head }) {
	if (event === "workflow_dispatch") return [];
	if (event !== "pull_request" && event !== "push") {
		throw new Error("Event must be pull_request, push, or workflow_dispatch");
	}
	assertShaFormat("head", head);
	if (!hasCommit(head)) throw new Error(`head commit ${head} is not in local history`);
	assertShaFormat("base", base);
	if (base === ZERO_SHA || !hasCommit(base)) return [];

	if (event === "push") return pushPaths(base, head);
	const mergeBase = spawnSync("git", ["merge-base", base, head], { encoding: "utf8", timeout: 30_000 });
	if (mergeBase.status !== 0) return [];

	// Keep deletions and both sides of renames, even for filenames containing newlines.
	return git("diff", "--name-only", "-z", "--no-renames", mergeBase.stdout.trim(), head, "--").split("\0").filter(Boolean);
}

try {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			event: { type: "string" },
			base: { type: "string" },
			head: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.log(help);
	} else {
		if (positionals.length > 0) {
			throw new Error(`Unexpected positional arguments: ${positionals.join(" ")}; use --help for usage`);
		}
		const files = changedPaths(values);
		const suites = files.length ? selectSuites(files) : allSuites;
		const docsOnly = suites.length === 0;
		const matrix = testMatrix(suites);
		if (process.env.GITHUB_OUTPUT) {
			const platform = (os) => matrix.include.filter((lane) => lane.os === os);
			const mac = platform("macos-latest");
			const runtime = suites.some((name) => name !== "roam");
			const required = matrix.include.map((lane) => lane.label);
			if (runtime) required.push("mcp-conformance");
			appendFileSync(process.env.GITHUB_OUTPUT, [
				`docs-only=${docsOnly}`,
				`runtime=${runtime}`,
				`required-jobs=${JSON.stringify(required)}`,
				`linux-matrix=${JSON.stringify({ include: platform("ubuntu-latest") })}`,
				`mac-matrix=${JSON.stringify({ include: mac })}`,
				`mac-suites=${mac.map((lane) => lane.name).join(",")}`,
			].join("\n") + "\n");
		}
		if (process.env.GITHUB_STEP_SUMMARY) {
			appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Test suites: ${docsOnly ? "docs only" : suites.join(", ")}\n`);
		}
		console.log(JSON.stringify({ docsOnly, matrix, files }, null, 2));
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
