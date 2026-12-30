import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { requireUpstreamRef } from "./fork-sources.mjs";

const scripts = [
	"test.sh",
	".husky/pre-commit",
	"scripts/ci-apt-get.sh",
	"scripts/ci-mac.sh",
	"scripts/build-binaries.sh",
	"scripts/create-source-archive.sh",
	"scripts/test-suite.sh",
	"packages/tui/native/darwin/build.sh",
	"packages/tui/native/linux/build.sh",
	"apps/roam/test/process-chromium/chromium.sh",
];
const upstreamRef = requireUpstreamRef();
const upstreamWorkflows = new Set(
	execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", upstreamRef, "--", ".github/workflows"], {
		encoding: "utf8",
	})
		.split("\0")
		.filter(Boolean),
);
const workflows = readdirSync(".github/workflows")
	.filter((file) => /\.ya?ml$/.test(file))
	.sort((a, b) => a.localeCompare(b, "en"))
	.map((file) => `.github/workflows/${file}`)
	.filter((file) => {
		if (!statSync(file).isFile()) {
			throw new Error(`Expected a file: ${file}`);
		}
		if (!upstreamWorkflows.has(file)) {
			return true;
		}
		const upstreamContent = execFileSync("git", ["show", `${upstreamRef}:${file}`]);
		return !readFileSync(file).equals(upstreamContent);
	});

for (const [tool, files] of Object.entries({ shellcheck: scripts, actionlint: workflows })) {
	if (files.length === 0) {
		if (tool === "actionlint") {
			continue;
		}
		throw new Error(`No files found for ${tool}`);
	}
	for (const file of files) {
		if (!statSync(file).isFile()) {
			throw new Error(`Expected a file: ${file}`);
		}
	}
	const result = spawnSync(tool, files, { stdio: "inherit" });
	if (result.error) {
		if ("code" in result.error && result.error.code === "ENOENT") {
			throw new Error(`Install ${tool} and make it available on PATH to run this check.`, { cause: result.error });
		}
		throw result.error;
	}
	if (result.status !== 0) {
		process.exitCode = result.status ?? 1;
	}
}
