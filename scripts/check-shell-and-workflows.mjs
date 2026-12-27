import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";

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
];
const upstream = new Set(["pi-roam-tests.yml", "approve-contributor.yml", "remove-labels-on-close.yml"]);
const workflows = readdirSync(".github/workflows")
	.filter((file) => file.endsWith(".yml") && !upstream.has(file))
	.map((file) => `.github/workflows/${file}`);

for (const [tool, files] of Object.entries({ shellcheck: scripts, actionlint: workflows })) {
	if (files.length === 0) {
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
