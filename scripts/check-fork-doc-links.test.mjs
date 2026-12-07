import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const remarkCli = path.join(repoRoot, "node_modules/remark-cli/cli.js");
const remarkValidateLinks = path.join(repoRoot, "node_modules/remark-validate-links/index.js");

const FORK_OWNED_DOCS = [
	"AGENTS.md",
	"CONTRIBUTING.md",
	"FORK.md",
	"README.md",
	".pi/prompts/cl.md",
	".pi/prompts/deslop.md",
	".pi/prompts/wr.md",
	".pi/skills/add-llm-provider.md",
	".pi/skills/release.md",
	"docs/compression.md",
	"docs/performance.md",
	"packages/coding-agent/docs/background-command.md",
	"packages/coding-agent/docs/restart.md",
	"packages/coding-agent/docs/working-session.md",
	"packages/coding-agent/docs/models-configuration.md",
];

test("fork-owned documentation links and anchors resolve cleanly", () => {
	assert.doesNotThrow(() =>
		execFileSync(
			process.execPath,
			[
				remarkCli,
				"--no-color",
				"--no-config",
				"--no-ignore",
				"--no-stdout",
				"--frail",
				"--quiet",
				"--use",
				`${remarkValidateLinks}=repository:false`,
				...FORK_OWNED_DOCS,
			],
			{ cwd: repoRoot, encoding: "utf8", stdio: "pipe" },
		),
	);
});
