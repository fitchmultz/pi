import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverChangedPaths, discoverShellScripts, verifyWorkflowPolicy } from "./check-shell-and-workflows.mjs";

const workflow = ".github/workflows/test.yml";

await test("requires lowercase 40-character SHAs for external actions and reusable workflows", () => {
	const sha = "a".repeat(40);
	const failures = verifyWorkflowPolicy(
		`jobs:
  local-workflow:
    uses: ./.github/workflows/local.yml
  external-workflow:
    uses: owner/repo/.github/workflows/test.yml@main
  steps:
    steps:
      - uses: "actions/checkout@${sha}" # pinned
      - uses: actions/setup-node@v6
      - uses: actions/cache@${sha.toUpperCase()}
      - uses: ./.github/actions/local
      - run: |
          echo 'uses: actions/example@main'
      - uses: ./tools/my-action
      - uses: ./tools/../outside
      - uses: ./tools/../outside@${sha}
`,
		workflow,
	);
	assert.deepEqual(failures, [
		`${workflow}: jobs.external-workflow.uses: pin owner/repo/.github/workflows/test.yml@main to a 40-character lowercase commit SHA`,
		`${workflow}: jobs.steps.steps[1].uses: pin actions/setup-node@v6 to a 40-character lowercase commit SHA`,
		`${workflow}: jobs.steps.steps[2].uses: pin actions/cache@${sha.toUpperCase()} to a 40-character lowercase commit SHA`,
		`${workflow}: jobs.steps.steps[6].uses: local path must not contain a .. segment: ./tools/../outside`,
		`${workflow}: jobs.steps.steps[7].uses: local path must not contain a .. segment: ./tools/../outside@${sha}`,
	]);
});

await test("requires digests for job and service containers", () => {
	const digest = `sha256:${"f".repeat(64)}`;
	const failures = verifyWorkflowPolicy(
		`jobs:
  jobs-with-containers:
    container: node:latest
    services:
      postgres: { image: "postgres@${digest}" }
      redis: { image: "redis:7" }
      disabled: { image: "" }
  pinned-container:
    container:
      image: "node@${digest}"
  broken-digest:
    container:
      image: "node@sha256:deadbeef"
`,
		workflow,
	);
	assert.deepEqual(failures, [
		`${workflow}: jobs.jobs-with-containers.container: pin the image to an @sha256 digest`,
		`${workflow}: jobs.jobs-with-containers.services.redis: pin the image to an @sha256 digest`,
		`${workflow}: jobs.broken-digest.container: pin the image to an @sha256 digest`,
	]);
});

await test("rejects cross-OS runner labels in inline, block, and grouped arrays", () => {
	const failures = verifyWorkflowPolicy(
		`jobs:
  flow:
    runs-on: [self-hosted, xcode-27, ubuntu-26.04]
  prefixed:
    runs-on: [self-hosted, home-linux-isolated, macos-26]
  block:
    runs-on:
      - linux-arm64
      - windows-latest
  group:
    runs-on:
      group: custom
      labels: [macos-26, xcode-27, windows-2025]
  all-macos:
    runs-on: [self-hosted, macOS, xcode-27]
  all-linux:
    runs-on: [self-hosted, Linux, home-linux-isolated]
`,
		workflow,
	);
	assert.deepEqual(failures, [
		`${workflow}: jobs.flow.runs-on: mixes runner OS families (macOS, Linux)`,
		`${workflow}: jobs.prefixed.runs-on: mixes runner OS families (Linux, macOS)`,
		`${workflow}: jobs.block.runs-on: mixes runner OS families (Linux, Windows)`,
		`${workflow}: jobs.group.runs-on: mixes runner OS families (macOS, Windows)`,
	]);
});

await test("discovers fork-added and fork-modified shell files from Git, including shebangs", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-shell-discovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	/** @param {string[]} args */
	function git(...args) {
		return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
	}
	/** @param {string} file @param {string} source */
	function write(file, source) {
		writeFileSync(join(dir, file), source);
	}
	git("init", "-q");
	write(".gitignore", "ignored.sh\n");
	write("untouched.sh", "#!/bin/sh\n");
	write("deleted.sh", "#!/bin/sh\n");
	write("edited", "#!/usr/bin/env -S bash -eu\n");
	git("add", "--", ".gitignore", "untouched.sh", "deleted.sh", "edited");
	git(
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.invalid",
		"-c",
		"commit.gpgsign=false",
		"-c",
		"core.hooksPath=/dev/null",
		"commit",
		"-qm",
		"upstream",
	);
	write("edited", "#!/usr/bin/env -S bash -eu\necho edited\n");
	rmSync(join(dir, "deleted.sh"));
	write("staged.sh", "#!/bin/sh\n");
	git("add", "--", "staged.sh");
	mkdirSync(join(dir, ".husky"));
	write(".husky/pre-commit", "npm run check\n");
	write("new file.bash", "echo untracked\n");
	write("ignored.sh", "#!/bin/sh\n");
	write("new-node", "#!/usr/bin/env node\n");
	assert.deepEqual(discoverShellScripts(discoverChangedPaths("HEAD", dir), dir), [
		".husky/pre-commit",
		"edited",
		"new file.bash",
		"staged.sh",
	]);
});
