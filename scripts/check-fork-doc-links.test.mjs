import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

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

const gfmSlug = (heading) =>
	heading
		.trim()
		.replace(/`/g, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N} _-]/gu, "")
		.replaceAll(" ", "-");

function collectAnchors(filePath, cache) {
	const cached = cache.get(filePath);
	if (cached) return cached;
	const anchors = new Set();
	const counts = new Map();
	let fenced = false;
	for (const line of readFileSync(filePath, "utf8").split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			fenced = !fenced;
			continue;
		}
		if (fenced) continue;
		const heading = /^#{1,6}\s+(.+)$/.exec(line);
		if (heading) {
			const base = gfmSlug(heading[1]);
			if (base) {
				let slug = base;
				while (anchors.has(slug)) {
					const next = (counts.get(base) ?? 0) + 1;
					counts.set(base, next);
					slug = `${base}-${next}`;
				}
				anchors.add(slug);
			}
		}
		for (const [, id] of line.matchAll(/<a\s+id=["']([^"']+)["']\s*>/g)) {
			anchors.add(id);
		}
	}
	cache.set(filePath, anchors);
	return anchors;
}

function validateMarkdownLinks(root, relativeFiles) {
	const cache = new Map();
	const errors = [];
	for (const relFile of relativeFiles) {
		const absFile = path.join(root, relFile);
		if (!existsSync(absFile)) {
			errors.push(`${relFile}: documented file does not exist`);
			continue;
		}
		let fenced = false;
		const lines = readFileSync(absFile, "utf8").split("\n");
		lines.forEach((line, index) => {
			if (/^\s*(```|~~~)/.test(line)) {
				fenced = !fenced;
				return;
			}
			if (fenced) return;
			// Replace inline code spans outside link labels/targets with placeholders of equal non-bracket text.
			const scrubbed = line.replace(/(?<!\[)`[^`]+`(?!\])/g, "CODE");
			for (const [, , rawTarget] of scrubbed.matchAll(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
				if (/^(?:https?:|mailto:)/.test(rawTarget)) continue;
				const [pathPart, anchor] = rawTarget.split("#");
				const targetAbs = pathPart ? path.resolve(path.dirname(absFile), pathPart) : absFile;
				if (!existsSync(targetAbs)) {
					errors.push(`${relFile}:${index + 1}: broken relative path ${rawTarget}`);
					continue;
				}
				if (anchor && targetAbs.endsWith(".md")) {
					const anchors = collectAnchors(targetAbs, cache);
					if (!anchors.has(anchor)) {
						errors.push(`${relFile}:${index + 1}: missing anchor #${anchor} in ${pathPart || relFile}`);
					}
				}
			}
		});
	}
	return errors;
}

test("validateMarkdownLinks accepts valid GFM/HTML anchors and reports missing files or headings", (t) => {
	const temp = mkdtempSync(path.join(tmpdir(), "pi-doc-links-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	mkdirSync(path.join(temp, "docs"), { recursive: true });
	writeFileSync(
		path.join(temp, "docs/target.md"),
		[
			"# Target Guide",
			"",
			'<a id="explicit-id"></a>',
			"",
			"## Sub `Section` / Two",
			"## Example",
			"## Example",
			"## Example",
			"",
		].join("\n"),
	);
	writeFileSync(
		path.join(temp, "README.md"),
		[
			"# Root",
			"See [ok](docs/target.md#sub-section--two) and [id](docs/target.md#explicit-id).",
			"Duplicates [first](docs/target.md#example), [second](docs/target.md#example-1), and [third](docs/target.md#example-2).",
			"Ignore `[fake](docs/missing.md)` inside inline code and fenced blocks:",
			"```md",
			"[fenced](docs/missing.md)",
			"```",
			"Broken [anchor](docs/target.md#gone), [dup](docs/target.md#example-99), and [file](docs/nope.md).",
		].join("\n"),
	);
	const errors = validateMarkdownLinks(temp, ["README.md"]);
	assert.deepEqual(errors, [
		"README.md:8: missing anchor #gone in docs/target.md",
		"README.md:8: missing anchor #example-99 in docs/target.md",
		"README.md:8: broken relative path docs/nope.md",
	]);
});

test("fork-owned documentation links and anchors resolve cleanly", () => {
	const errors = validateMarkdownLinks(repoRoot, FORK_OWNED_DOCS);
	assert.deepEqual(errors, [], `Broken fork documentation links:\n${errors.join("\n")}`);
});
