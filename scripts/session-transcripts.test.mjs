import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

await test(
	"--analyze uses the active project instructions in both passes",
	{ skip: process.platform === "win32" },
	(t) => {
		const home = mkdtempSync(join(tmpdir(), "pi-transcripts-"));
		t.after(() => rmSync(home, { recursive: true, force: true }));
		const project = join(home, "project");
		const agent = join(home, ".pi/agent");
		const sessions = join(agent, "sessions", `--${project.slice(1).replaceAll("/", "-")}--`);
		mkdirSync(project);
		mkdirSync(sessions, { recursive: true });
		writeFileSync(
			join(sessions, "example.jsonl"),
			'{"type":"message","message":{"role":"user","content":"Example"}}\n',
		);
		const globalFile = join(agent, "AGENTS.md");
		const standard = join(project, "AGENTS.md");
		const override = join(project, "AGENTS.override.md");
		writeFileSync(globalFile, "Global rules");
		writeFileSync(standard, "Project rules");
		writeFileSync(override, "Fork rules");

		// Capture each prompt as its own summary so the CLI proceeds to aggregation without a model.
		writeFileSync(
			join(home, "pi"),
			`#!/bin/sh
summary=session-transcripts-000.summary.txt
if [ -f "$summary" ]; then summary=FINAL-SUMMARY.txt; fi
printf '%s\\n' "$@" > "$summary"
`,
			{ mode: 0o755 },
		);

		for (const target of [override, standard]) {
			if (target === standard) {
				rmSync(override);
			}
			const output = join(home, target === override ? "fork" : "plain");
			const script = join(import.meta.dirname, "session-transcripts.ts");
			execFileSync(process.execPath, [script, "--analyze", "--output", output, project], {
				env: { HOME: home, PATH: home },
			});
			for (const file of ["session-transcripts-000.summary.txt", "FINAL-SUMMARY.txt"]) {
				const prompt = readFileSync(join(output, file), "utf8");
				assert.ok(prompt.includes(`${globalFile}\n${target}\n`), `${file} should compare against ${target}`);
				assert.ok(prompt.includes(`Propose project instruction changes for ${target}`));
				if (target === override) {
					assert.ok(!prompt.includes(standard));
				}
			}
		}
	},
);
