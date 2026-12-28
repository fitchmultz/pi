import { execFileSync, spawnSync } from "node:child_process";
import type * as fs from "node:fs";
import { mkdtempSync, rmSync, watchFile } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";

vi.mock("fs", async (importOriginal) => {
	const original = await importOriginal<typeof fs>();
	return { ...original, watchFile: vi.fn<typeof fs.watchFile>(original.watchFile) };
});

it("detects reftable branch switches in the main checkout and linked worktree without polling", async ({ skip }) => {
	const help = spawnSync("git", ["init", "-h"], { encoding: "utf8" });
	if (!`${help.stdout}${help.stderr}`.includes("--ref-format")) {
		skip("Git does not support reftable");
	}
	expect(vi.isMockFunction(watchFile)).toBe(true);

	const root = mkdtempSync(join(tmpdir(), "footer-reftable-"));
	const repo = join(root, "repo");
	const worktree = join(root, "worktree");
	const providers: FooterDataProvider[] = [];
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
	try {
		git(root, "init", "--ref-format=reftable", "-b", "main", repo);
		git(repo, "-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", "commit", "--allow-empty", "-m", "Init");
		git(repo, "branch", "main-other");
		git(repo, "branch", "linked-other");
		git(repo, "worktree", "add", "-b", "linked", worktree);

		for (const [cwd, branch, otherBranch] of [
			[repo, "main", "main-other"],
			[worktree, "linked", "linked-other"],
		]) {
			const provider = new FooterDataProvider(cwd);
			providers.push(provider);
			expect(provider.getGitBranch()).toBe(branch);
			const changes: Array<string | null> = [];
			provider.onBranchChange(() => changes.push(provider.getGitBranch()));

			// The startup reconciliation may catch the first switch. The second must be noticed
			// by a watcher, even after Git has already atomically replaced tables.list once.
			git(cwd, "switch", otherBranch);
			await vi.waitFor(() => expect(changes).toEqual([otherBranch]), { timeout: 4000 });
			git(cwd, "switch", branch);
			await vi.waitFor(() => expect(changes).toEqual([otherBranch, branch]), { timeout: 4000 });
		}
		expect(watchFile).not.toHaveBeenCalled();
	} finally {
		for (const provider of providers) {
			provider.dispose();
		}
		rmSync(root, { recursive: true, force: true });
	}
}, 20_000);
