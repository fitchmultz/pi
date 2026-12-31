import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const validator = fileURLToPath(new URL("./check-waivers.mjs", import.meta.url));
const repo = fileURLToPath(new URL("../", import.meta.url));

/** @param {string[]} args */
function validate(args) {
	const result = spawnSync(process.execPath, [validator, "--root", repo, "--probe", ...args], { encoding: "utf8" });
	if (result.error) {
		throw result.error;
	}
	return result;
}

await test("probes the checked-in standards record and its Git-tracked waiver scopes", () => {
	const result = validate([]);
	assert.equal(result.status, 0, result.stderr);
});

await test("distinguishes active, stale, broken, expired, and orphaned waivers", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-waiver-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "record.json");
	const fixture = {
		standards: [
			{ slug: "agent-baseline", version: "v1.9", url: "https://fitchhub.com/standards/agent-baseline/v1.9.md" },
		],
		waivers: [],
	};
	const waiver = {
		id: "probe-fixture",
		rule: "example/rule",
		scope: ".",
		approvedBy: "test",
		approvedAt: "2026-12-30",
		reason: "Probe lifecycle fixture",
		compensatingCheck: "Unit test",
		removalCommand: "exit 1",
	};
	writeFileSync(file, JSON.stringify({ ...fixture, $schema: "https:example.com" }));
	assert.match(validate(["--file", file]).stderr, /record\.\$schema: must be a valid https/);
	/** @type {readonly [Partial<typeof waiver & { expiresOn: string, decidedBy: string, decisionRef: string, program: string }>, RegExp | undefined][]} */
	const cases = [
		[{ rule: "agent-baseline/workflow-pin", scope: ".github/workflows/ci.yml" }, undefined],
		[{ rule: "agent-baseline/workflow-pin", scope: ".github/workflows" }, /requires an exact/],
		[{ rule: "agent-baseline/workflow-pin", scope: ".github/workflows/absent.yml" }, /not a Git-tracked workflow/],
		[{ decidedBy: "delegate" }, /decisionRef: required/],
		[{ decidedBy: "delegate", decisionRef: "test", program: "fixture" }, undefined],
		[{ removalCommand: "exit 1" }, undefined],
		[{ removalCommand: "exit 0" }, /stale: removalCommand exited 0/],
		[{ removalCommand: "exit 2" }, /broken removalCommand exited 2/],
		[{ expiresOn: "2027-01-01" }, /expired on 2027-01-01/],
		[{ scope: "test-orphan-waiver-target" }, /matches zero tracked files/],
	];
	for (const [override, expected] of cases) {
		writeFileSync(file, JSON.stringify({ ...fixture, waivers: [{ ...waiver, ...override }] }));
		const result = validate(["--file", file, "--today", "2027-01-02"]);
		if (expected === undefined) {
			assert.equal(result.status, 0, result.stderr);
		} else {
			assert.equal(result.status, 1, result.stderr);
			assert.match(result.stderr, expected);
		}
	}
});
