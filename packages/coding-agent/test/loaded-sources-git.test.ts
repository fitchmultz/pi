import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { describeLoadedSource, forgetLoadedSources } from "../src/core/loaded-sources.ts";

let root: string;
let repo: string;
let trace: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-loaded-sources-"));
	repo = join(root, "repo");
	trace = join(root, "git.trace");
	vi.stubEnv("GIT_TRACE2_EVENT", trace);
});

afterEach(() => {
	vi.unstubAllEnvs();
	forgetLoadedSources();
	rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", ...args], {
		cwd,
		env: { ...process.env, GIT_TRACE2_EVENT: "0" },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function init(...args: string[]): void {
	git(root, "init", "-b", "main", ...args, repo);
	git(repo, "commit", "--allow-empty", "-m", "first");
}

function expectGitCalls(count: number): void {
	const lines = existsSync(trace) ? readFileSync(trace, "utf8").match(/"event":"start"/g) : [];
	expect(lines ?? []).toHaveLength(count);
}

async function expectCurrentHead(path: string): Promise<void> {
	expect(await describeLoadedSource({ kind: "package", path })).toEqual({ commit: git(path, "rev-parse", "HEAD") });
}

it("reads loose and packed branch refs, preferring a newer loose ref", async () => {
	init();
	await expectCurrentHead(repo);
	git(repo, "pack-refs", "--all");
	await expectCurrentHead(repo);
	git(repo, "commit", "--allow-empty", "-m", "second");
	await expectCurrentHead(repo);
	const nested = join(repo, "nested");
	mkdirSync(nested);
	expect(await describeLoadedSource({ kind: "package", path: nested })).toEqual({});
	expectGitCalls(0);
});

it.each(["sha1", "sha256"])("reads a detached %s HEAD", async (format) => {
	init(`--object-format=${format}`);
	git(repo, "switch", "--detach");
	await expectCurrentHead(repo);
	expectGitCalls(0);
});

it("reads linked worktree branches and worktree-private refs from their respective directories", async () => {
	init();
	const linked = join(root, "linked");
	git(repo, "worktree", "add", "-b", "linked", linked);
	git(linked, "commit", "--allow-empty", "-m", "second");
	await expectCurrentHead(linked);
	git(linked, "update-ref", "refs/worktree/current", "HEAD^");
	git(linked, "symbolic-ref", "HEAD", "refs/worktree/current");
	await expectCurrentHead(linked);
	expectGitCalls(0);
});

it("resolves a submodule's relative gitfile", async () => {
	init();
	const parent = join(root, "parent");
	git(root, "init", parent);
	git(parent, "-c", "protocol.file.allow=always", "submodule", "add", repo, "module");
	expect(readFileSync(join(parent, "module", ".git"), "utf8")).toMatch(/^gitdir: \.\./);
	await expectCurrentHead(join(parent, "module"));
	expectGitCalls(0);
});

it("lets Git resolve an indirect symbolic ref and an unborn branch", async () => {
	init();
	git(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
	git(repo, "symbolic-ref", "HEAD", "refs/heads/alias");
	await expectCurrentHead(repo);
	git(repo, "symbolic-ref", "HEAD", "refs/heads/unborn");
	expect(await describeLoadedSource({ kind: "package", path: repo })).toEqual({});
	expectGitCalls(2);
});

it("leaves an unsupported ref storage format to Git, even with a readable loose branch", async () => {
	init();
	git(repo, "config", "core.repositoryFormatVersion", "1");
	git(repo, "config", "extensions.refStorage", "unknown");
	expect(() => git(repo, "rev-parse", "HEAD")).toThrow();
	expect(await describeLoadedSource({ kind: "package", path: repo })).toEqual({});
	expectGitCalls(1);
});

it("reuses Git's reftable HEAD until the common or worktree table list changes", async ({ skip }) => {
	const help = spawnSync("git", ["init", "-h"], { encoding: "utf8", env: { ...process.env, GIT_TRACE2_EVENT: "0" } });
	if (!`${help.stdout}${help.stderr}`.includes("--ref-format")) skip("Git does not support reftable");
	init("--ref-format=reftable");
	expect(readFileSync(join(repo, ".git", "HEAD"), "utf8").trim()).toBe("ref: refs/heads/.invalid");
	await expectCurrentHead(repo);
	await expectCurrentHead(repo);
	expectGitCalls(1);
	const linked = join(root, "linked");
	git(repo, "worktree", "add", "-b", "linked", linked);
	git(repo, "commit", "--allow-empty", "-m", "second");
	await expectCurrentHead(linked);
	await expectCurrentHead(linked);
	expectGitCalls(2);
	git(repo, "update-ref", "refs/heads/linked", "HEAD");
	await expectCurrentHead(linked);
	expectGitCalls(3);
	git(linked, "switch", "--detach", "HEAD^");
	await expectCurrentHead(linked);
	await expectCurrentHead(linked);
	expectGitCalls(4);
});
