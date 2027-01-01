import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const LAB_SCRIPT = join(PACKAGE_ROOT, "lab", "lab.ts");
const LAB_RESULTS = join(PACKAGE_ROOT, "lab", "results");

interface RunLogEntry {
	readonly cwd: string;
	readonly seed: string;
	readonly dirtyExisted: boolean;
}

function parseRunLogLine(line: string): RunLogEntry {
	const parsed: unknown = JSON.parse(line);
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!("cwd" in parsed) ||
		!("seed" in parsed) ||
		!("dirtyExisted" in parsed) ||
		typeof parsed.cwd !== "string" ||
		typeof parsed.seed !== "string" ||
		typeof parsed.dirtyExisted !== "boolean"
	) {
		throw new TypeError(`Unexpected run log entry: ${line}`);
	}
	return { cwd: parsed.cwd, seed: parsed.seed, dirtyExisted: parsed.dirtyExisted };
}

async function removeResults(tag: string): Promise<void> {
	if (!existsSync(LAB_RESULTS)) {
		return;
	}
	for (const name of await readdir(LAB_RESULTS)) {
		if (name.endsWith(`-${tag}`)) {
			await rm(join(LAB_RESULTS, name), { recursive: true, force: true });
		}
	}
}

describe("codemode-lab run (W2-S25-20)", () => {
	it.each([
		{ name: "a complete response split across writes", answer: "ok", exitCode: 0 },
		{ name: "no response from a failed process", answer: null, exitCode: 1 },
	])("records $name and cleans up each parallel workspace", async ({ answer, exitCode }) => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "pi-eval-lab-test-"));
		const tag = `labtest-${randomUUID().slice(0, 8)}`;
		const logPath = join(fixtureRoot, "runs.log");
		const scenarioPath = join(fixtureRoot, "scenario.ts");
		const piRoot = join(fixtureRoot, "pi-root");
		const piTestScript = join(piRoot, "pi-test.sh");
		const slowOpen = join(fixtureRoot, "slow-open.cjs");
		const events =
			answer === null
				? ""
				: `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }] } })}\n`;
		const diagnostic = "fixture stderr\n";

		try {
			// Reproduce the disk-open lag that let the child close before the result file existed.
			// Delay only the lab process's async callback opens, without replacing the real files.
			await writeFile(
				slowOpen,
				String.raw`const fs = require("node:fs");
const open = fs.open;
fs.open = (path, ...args) => {
	if (typeof path === "string" && /run-\d+\.(?:jsonl|err)$/.test(path)) {
		setTimeout(() => open(path, ...args), 1000);
	} else {
		open(path, ...args);
	}
};
`,
			);
			await writeFile(
				scenarioPath,
				[
					"export default {",
					'  description: "isolation test",',
					'  prompt: "check workspace",',
					'  files: { "nested/seed.txt": "fresh" },',
					'  check: (answer: string) => (answer.trim() === "ok" ? true : "unexpected: " + answer),',
					"};",
					"",
				].join("\n"),
			);
			await chmod(fixtureRoot, 0o755);
			await mkdir(piRoot, { recursive: true });
			await writeFile(
				piTestScript,
				[
					`#!${process.execPath}`,
					'const { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } = require("node:fs");',
					"const cwd = process.cwd();",
					'const seed = existsSync("nested/seed.txt") ? readFileSync("nested/seed.txt", "utf8") : "missing";',
					'const dirtyExisted = existsSync("dirty.txt");',
					'writeFileSync("dirty.txt", "mutated");',
					'writeFileSync("nested/seed.txt", "mutated");',
					`appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cwd, seed, dirtyExisted }) + "\\n");`,
					...(events.length > 0
						? [
								`writeSync(1, ${JSON.stringify(events.slice(0, 20))});`,
								`writeSync(1, ${JSON.stringify(events.slice(20))});`,
							]
						: []),
					`writeSync(2, ${JSON.stringify(diagnostic)});`,
					`process.exitCode = ${exitCode};`,
					"",
				].join("\n"),
				{ mode: 0o755 },
			);

			const { stdout } = await execFileAsync(process.execPath, [
				"--require",
				slowOpen,
				LAB_SCRIPT,
				"run",
				scenarioPath,
				"--model",
				"test/fake",
				"--reps",
				"2",
				"--parallel",
				"2",
				"--tag",
				tag,
				"--pi-root",
				piRoot,
			]);

			const [, resultDir] = stdout.split("\n");
			const records = (await readFile(join(resultDir, "runs.jsonl"), "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as unknown);
			const verdict =
				answer === null
					? { ok: false, requests: 0, answer: "", why: "no model response (see the .err file)" }
					: { ok: true, requests: 1, answer };
			expect(records).toEqual([
				expect.objectContaining({ run: 1, ...verdict }),
				expect.objectContaining({ run: 2, ...verdict }),
			]);
			for (const index of [1, 2]) {
				expect(await readFile(join(resultDir, `run-${index}.jsonl`), "utf8")).toBe(events);
				expect(await readFile(join(resultDir, `run-${index}.err`), "utf8")).toBe(diagnostic);
			}

			const entries = (await readFile(logPath, "utf8")).trim().split("\n").map(parseRunLogLine);
			expect(entries).toHaveLength(2);
			expect(entries[0]?.cwd).not.toBe(entries[1]?.cwd);
			for (const entry of entries) {
				expect(basename(entry.cwd)).toMatch(/^codemode-lab-/);
				expect(entry.seed).toBe("fresh");
				expect(entry.dirtyExisted).toBe(false);
				expect(existsSync(entry.cwd)).toBe(false);
			}
		} finally {
			await rm(fixtureRoot, { recursive: true, force: true });
			await removeResults(tag);
		}
	});

	it("cleans up the per-run workspace when spawning pi fails", async () => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "pi-eval-lab-err-"));
		const isolatedTmp = join(fixtureRoot, "tmp");
		const missingPiRoot = join(fixtureRoot, "missing-pi-root");
		const scenarioPath = join(fixtureRoot, "scenario.ts");
		const tag = `laberr-${randomUUID().slice(0, 8)}`;

		try {
			await Promise.all([mkdir(isolatedTmp, { recursive: true }), mkdir(missingPiRoot, { recursive: true })]);
			await writeFile(
				scenarioPath,
				[
					"export default {",
					'  description: "spawn error test",',
					'  prompt: "check cleanup",',
					'  files: { "seed.txt": "fresh" },',
					"  check: () => true,",
					"};",
					"",
				].join("\n"),
			);

			await expect(
				execFileAsync(
					process.execPath,
					[
						LAB_SCRIPT,
						"run",
						scenarioPath,
						"--model",
						"test/fake",
						"--reps",
						"1",
						"--parallel",
						"1",
						"--tag",
						tag,
						"--pi-root",
						missingPiRoot,
					],
					{ env: { ...process.env, TMPDIR: isolatedTmp } },
				),
			).rejects.toThrow(`spawn ${join(missingPiRoot, "pi-test.sh")} ENOENT`);
			expect(await readdir(isolatedTmp)).toEqual([]);
		} finally {
			await rm(fixtureRoot, { recursive: true, force: true });
			await removeResults(tag);
		}
	});
});
