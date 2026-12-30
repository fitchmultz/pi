import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./release-notes.mjs", import.meta.url));

await test("extract rewrites real release-note destinations and preserves literal examples", (t) => {
	const temp = mkdtempSync(join(tmpdir(), "pi-release-notes-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const changelog = join(temp, "CHANGELOG.md");
	const input = [
		'[Read `link` \\[escape\\]](<docs/guide(v2).md#setup> "Title with )")',
		"[![Diagram](img/overview.svg)](docs/overview.md)",
		"`[example](literal.md)` and <https://example.com>",
		"",
		"~~~md",
		"[example](literal.md)",
		"~~~",
	];
	writeFileSync(changelog, `## [1.2.3]\n\n${input.join("\n")}\n`);
	const output = execFileSync(process.execPath, [script, "extract", "--version", "1.2.3", "--changelog", changelog], {
		encoding: "utf8",
	});
	const base = "https://github.com/earendil-works/pi/blob/v1.2.3/packages/coding-agent";
	assert.equal(
		output,
		[
			`[Read \`link\` \\[escape\\]](<${base}/docs/guide(v2).md#setup> "Title with )")`,
			`[![Diagram](${base}/img/overview.svg)](${base}/docs/overview.md)`,
			...input.slice(2),
			"",
		].join("\n"),
	);
});
