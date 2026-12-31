import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const remarkCli = path.join(repoRoot, "node_modules/remark-cli/cli.js");
const remarkHtmlAnchors = path.join(repoRoot, "scripts/remark-html-anchors.mjs");
const remarkValidateLinks = path.join(repoRoot, "node_modules/remark-validate-links/index.js");

const FORK_OWNED_DOCS = [
	"AGENTS.md",
	"AGENTS.override.md",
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

/**
 * @param {string} cwd
 * @param {readonly string[]} files
 */
function validateDocLinks(cwd, files) {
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
			remarkHtmlAnchors,
			"--use",
			`${remarkValidateLinks}=repository:false`,
			...files,
		],
		{ cwd, encoding: "utf8", stdio: "pipe" },
	);
}

await test("HTML anchor integration exposes explicit IDs without matching data-id or shifting duplicate heading slugs", (t) => {
	const temp = mkdtempSync(path.join(tmpdir(), "pi-doc-links-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	writeFileSync(
		path.join(temp, "target.md"),
		[
			"# Target",
			"",
			'<a id="custom"></a>',
			'<a name="legacy"></a>',
			'<a id="example-1"></a>',
			'<a data-id="ghost" data-name="phantom"></a>',
			'<!-- <a id="commented"></a> -->',
			"",
			"## Example",
			"",
			"## Example",
			"",
		].join("\n"),
	);
	writeFileSync(
		path.join(temp, "valid.md"),
		"See [custom](target.md#custom), [legacy](target.md#legacy), [first](target.md#example), and [second](target.md#example-1).\n",
	);
	validateDocLinks(temp, ["valid.md"]);

	for (const id of ["example-2", "commented", "ghost"]) {
		const file = `invalid-${id}.md`;
		writeFileSync(path.join(temp, file), `[${id}](target.md#${id})\n`);
		assert.throws(() => validateDocLinks(temp, [file]), /missing-heading-in-file/, id);
	}
});

await test("fork-owned documentation links and anchors resolve cleanly", () => {
	validateDocLinks(repoRoot, FORK_OWNED_DOCS);
});
