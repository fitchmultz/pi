// The git backend against a real repository (`backend.ts`): a branch's stack from where it left `main`, the working
// copy first while it has changes; the files and the patch of all changes, one commit and the uncommitted ones alone
// (an untracked file as added); a range end that is no commit refused; a folder outside any repository.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type FolderPath, isChordError } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import { NEW_FOLDER_FILES } from "@earendil-works/pi-roam/v1/vcs";
import { GIT_BACKEND, WORKING } from "../backend.ts";
import { Git } from "../git-run.ts";

/** Runs git in `cwd` with a fixed author, so the test needs no configuration of the machine's. */
function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Ann",
			GIT_AUTHOR_EMAIL: "ann@example.com",
			GIT_COMMITTER_NAME: "Ann",
			GIT_COMMITTER_EMAIL: "ann@example.com",
			GIT_CONFIG_NOSYSTEM: "1",
		},
	});
}

describe("the git backend", () => {
	let root: FolderPath;
	let outside: string;
	const env = new NodeExecutionEnv({ cwd: "/" });

	before(async () => {
		// Placed as the backend places it: the temporary folder through its links (macOS's /var is /private/var).
		const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-git-")));
		outside = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-not-git-")));
		root = dir as FolderPath;
		git(dir, "init", "-q", "-b", "main");
		await writeFile(join(dir, "a.txt"), "one\ntwo\nthree\n");
		git(dir, "add", "-A");
		git(dir, "commit", "-qm", "Base");
		git(dir, "switch", "-qc", "topic");
		await writeFile(join(dir, "a.txt"), "one\n2\nthree\n");
		git(dir, "commit", "-qam", "Change two");
		await writeFile(join(dir, "b.txt"), "bee\n");
		git(dir, "add", "-A");
		git(dir, "commit", "-qm", "Add b");
		await writeFile(join(dir, "a.txt"), "one\n2\nthree\nfour\n");
		await writeFile(join(dir, "new.txt"), "fresh\n");
	});

	after(async () => {
		await rm(root, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	});

	it("finds a repository's root, and none outside one", async () => {
		assert.equal(await GIT_BACKEND.root(env, root, context), root);
		assert.equal(await GIT_BACKEND.root(env, outside as FolderPath, context), undefined);
	});

	it("reads the stack from the working copy back to where the branch left main", async () => {
		const stack = await GIT_BACKEND.stack(env, root, context);
		assert.equal(stack.branch, "topic");
		assert.equal(stack.base?.name, "main");
		assert.deepEqual(
			stack.revisions.map((revision) => (revision.kind === "working" ? WORKING : revision.title)),
			[WORKING, "Add b", "Change two"],
		);
	});

	it("lists all changes, the untracked file as added", async () => {
		const stack = await GIT_BACKEND.stack(env, root, context);
		const range = { from: stack.revisions.at(-1)!.revision, to: WORKING };
		const { files } = await GIT_BACKEND.files(env, root, range, undefined, context);
		assert.deepEqual(
			files.map(({ path, status, additions, deletions }) => [path, status, additions, deletions]),
			[
				["a.txt", "modified", 2, 1],
				["b.txt", "added", 1, 0],
				["new.txt", "added", 1, 0],
			],
		);
	});

	it("diffs one commit against the one before it", async () => {
		const stack = await GIT_BACKEND.stack(env, root, context);
		const changeTwo = stack.revisions.find((revision) => revision.title === "Change two")!.revision;
		const range = { from: changeTwo, to: changeTwo };
		const { files } = await GIT_BACKEND.files(env, root, range, undefined, context);
		assert.deepEqual(
			files.map((file) => file.path),
			["a.txt"],
		);
		const patch = await GIT_BACKEND.patch(env, root, range, { path: "a.txt", previous: undefined }, false, context);
		assert.match(patch.text, /^-two$/m);
		assert.match(patch.text, /^\+2$/m);
		assert.doesNotMatch(patch.text, /four/);
	});

	it("diffs the uncommitted changes alone, an untracked file against nothing", async () => {
		const range = { from: WORKING, to: WORKING };
		const { files } = await GIT_BACKEND.files(env, root, range, undefined, context);
		assert.deepEqual(
			files.map((file) => file.path),
			["a.txt", "new.txt"],
		);
		const fresh = await GIT_BACKEND.patch(env, root, range, { path: "new.txt", previous: undefined }, false, context);
		assert.match(fresh.text, /^new file mode/m);
		assert.match(fresh.text, /^\+fresh$/m);
		const whole = await GIT_BACKEND.patch(env, root, range, { path: "a.txt", previous: undefined }, true, context);
		assert.match(whole.text, /^ one$/m);
		assert.match(whole.text, /^\+four$/m);
	});

	it("lists a new folder of many files as one entry, its files on asking for the folder", async () => {
		const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-git-folders-")));
		try {
			git(dir, "init", "-q", "-b", "main");
			await mkdir(join(dir, "src"));
			await writeFile(join(dir, "src", "a.ts"), "one\n");
			git(dir, "add", "-A");
			git(dir, "commit", "-qm", "Base");
			// A new folder of generated output, two levels deep, a few files beside it, and an edit.
			await mkdir(join(dir, "out", "run"), { recursive: true });
			for (let at = 0; at < NEW_FOLDER_FILES; at++) await writeFile(join(dir, "out", "run", `${at}.json`), "{}\n");
			await writeFile(join(dir, "out", "README.md"), "runs\n");
			await writeFile(join(dir, "src", "b.ts"), "new\n");
			await writeFile(join(dir, "src", "a.ts"), "one\ntwo\n");
			const range = { from: WORKING, to: WORKING };
			const top = await GIT_BACKEND.files(env, dir as FolderPath, range, undefined, context);
			assert.deepEqual(
				top.files.map((file) => [file.path, file.additions]),
				[
					["src/a.ts", 1],
					["src/b.ts", 1],
				],
			);
			assert.deepEqual(top.folders, [{ path: "out", files: NEW_FOLDER_FILES + 1 }]);
			const inner = await GIT_BACKEND.files(env, dir as FolderPath, range, "out", context);
			assert.deepEqual(
				inner.files.map((file) => file.path),
				["out/README.md"],
			);
			assert.deepEqual(inner.folders, [{ path: "out/run", files: NEW_FOLDER_FILES }]);
			// Committed, the folder is new in the commit's range too; in a folder that existed before, it is no entry.
			git(dir, "add", "-A");
			git(dir, "commit", "-qm", "Runs");
			const head = git(dir, "rev-parse", "HEAD").trim();
			const commit = await GIT_BACKEND.files(env, dir as FolderPath, { from: head, to: head }, undefined, context);
			assert.deepEqual(commit.folders, [{ path: "out", files: NEW_FOLDER_FILES + 1 }]);
			for (let at = 0; at < NEW_FOLDER_FILES; at++)
				await writeFile(join(dir, "out", "run", `more-${at}.json`), "{}\n");
			const more = await GIT_BACKEND.files(env, dir as FolderPath, range, undefined, context);
			assert.deepEqual(more.folders, []);
			assert.equal(more.files.length, NEW_FOLDER_FILES);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses a range end that is no commit", async () => {
		await assert.rejects(
			GIT_BACKEND.files(env, root, { from: "--output=x", to: WORKING }, undefined, context),
			/no revision/,
		);
		await assert.rejects(
			GIT_BACKEND.files(env, root, { from: "abcdef12", to: WORKING }, undefined, context),
			/no revision/,
		);
	});
});

describe("git working-tree quick actions", () => {
	const env = new NodeExecutionEnv({ cwd: "/" });

	async function freshRepo(withInitialCommit = true): Promise<FolderPath> {
		const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-git-actions-")));
		git(dir, "init", "-q", "-b", "main");
		git(dir, "config", "user.name", "Ann");
		git(dir, "config", "user.email", "ann@example.com");
		git(dir, "config", "commit.gpgsign", "false");
		if (withInitialCommit) {
			await writeFile(join(dir, "a.txt"), "one\ntwo\n");
			git(dir, "add", "-A");
			git(dir, "commit", "-qm", "Initial");
		}
		return dir as FolderPath;
	}

	it("enforces the write-command allowlist in Git.write / Git.mustWrite", async () => {
		const dir = await freshRepo();
		try {
			const runner = new Git(env, dir);
			for (const disallowed of [["push"], ["clean", "-fd"], ["config", "user.name", "X"], ["checkout", "."], []]) {
				await assert.rejects(runner.write(disallowed, 4096, context), /not allowed/);
				await assert.rejects(runner.mustWrite(disallowed, 4096, context), /not allowed/);
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("stages, unstages, discards tracked changes safely, refuses untracked discard, and commits", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, "a.txt"), "one\nchanged\n");
			await writeFile(join(dir, "new.txt"), "fresh\n");
			const initial = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(initial.staged, []);
			assert.deepEqual(initial.unstaged, [
				{ path: "a.txt", status: "modified", untracked: false },
				{ path: "new.txt", status: "added", untracked: true },
			]);

			// Refuses discarding untracked or traversal paths before touching anything.
			await assert.rejects(GIT_BACKEND.discard!(env, dir, ["new.txt"], context), /untracked/);
			await assert.rejects(GIT_BACKEND.discard!(env, dir, ["../outside.txt"], context), /invalid repository path/);
			assert.equal(await readFile(join(dir, "new.txt"), "utf8"), "fresh\n");

			// Discarding a tracked file restores it cleanly.
			await GIT_BACKEND.discard!(env, dir, ["a.txt"], context);
			assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "one\ntwo\n");

			// Stage new.txt, commit fails when empty message or nothing staged.
			await assert.rejects(GIT_BACKEND.commit!(env, dir, "   ", context), /empty/);
			await assert.rejects(GIT_BACKEND.commit!(env, dir, "Nothing staged", context), /nothing staged/);
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["new.txt"] }, context);
			assert.deepEqual((await GIT_BACKEND.working!(env, dir, context)).staged, [
				{ path: "new.txt", status: "added", untracked: false },
			]);

			// Unstage and re-stage via bulk `all`.
			await GIT_BACKEND.unstage!(env, dir, { kind: "paths", paths: ["new.txt"] }, context);
			assert.deepEqual((await GIT_BACKEND.working!(env, dir, context)).staged, []);
			await GIT_BACKEND.stage!(env, dir, { kind: "all" }, context);
			const committed = await GIT_BACKEND.commit!(env, dir, "Add new file", context);
			assert.equal(committed.revision, git(dir, "rev-parse", "HEAD").trim());
			assert.equal(committed.subject, "Add new file");
			assert.deepEqual(await GIT_BACKEND.working!(env, dir, context), {
				staged: [],
				unstaged: [],
				cut: false,
				hasStageable: false,
				hasConflicts: false,
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("treats glob and pathspec characters (* and :() strictly literally when staging, unstaging, and discarding", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, "report*.txt"), "v1\n");
			await writeFile(join(dir, "report-final.txt"), "final-v1\n");
			await writeFile(join(dir, ":(draft).md"), "draft-v1\n");
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["report*.txt", ":(draft).md"] }, context);
			const afterStage = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(
				afterStage.staged.map((f) => f.path),
				[":(draft).md", "report*.txt"],
			);
			assert.deepEqual(
				afterStage.unstaged.map((f) => f.path),
				["report-final.txt"],
			);

			// Commit all, then modify all and discard only `report*.txt` and `:(draft).md`.
			await GIT_BACKEND.stage!(env, dir, { kind: "all" }, context);
			await GIT_BACKEND.commit!(env, dir, "Add reports", context);
			await writeFile(join(dir, "report*.txt"), "v2\n");
			await writeFile(join(dir, ":(draft).md"), "draft-v2\n");
			await writeFile(join(dir, "report-final.txt"), "final-v2\n");
			await GIT_BACKEND.discard!(env, dir, ["report*.txt", ":(draft).md"], context);
			assert.equal(await readFile(join(dir, "report*.txt"), "utf8"), "v1\n");
			assert.equal(await readFile(join(dir, ":(draft).md"), "utf8"), "draft-v1\n");
			assert.equal(await readFile(join(dir, "report-final.txt"), "utf8"), "final-v2\n");
			// Also verify Stage All handles special-character filenames (*, :(, [], leading -, spaces) and deletions
			// atomically via `--pathspec-from-file=- --pathspec-file-nul`.
			await writeFile(join(dir, ":(draft).md"), "edited-magic\n");
			await writeFile(join(dir, "a*.ts"), "glob\n");
			await writeFile(join(dir, "[a].txt"), "bracket\n");
			await writeFile(join(dir, "-dash.txt"), "dash\n");
			await writeFile(join(dir, "has space.txt"), "space\n");
			await rm(join(dir, "a.txt"));
			await GIT_BACKEND.stage!(env, dir, { kind: "all" }, context);
			const allStaged = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(
				allStaged.staged.map((f) => f.path),
				["-dash.txt", ":(draft).md", "[a].txt", "a*.ts", "a.txt", "has space.txt", "report-final.txt"],
			);
			assert.deepEqual(allStaged.unstaged, []);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("unstages a staged rename cleanly without leaving a stray staged deletion", async () => {
		const dir = await freshRepo();
		try {
			await rename(join(dir, "a.txt"), join(dir, "renamed.txt"));
			await GIT_BACKEND.stage!(env, dir, { kind: "all" }, context);
			const before = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(before.staged, [
				{ path: "renamed.txt", previous: "a.txt", status: "renamed", untracked: false },
			]);
			await GIT_BACKEND.unstage!(env, dir, { kind: "paths", paths: ["renamed.txt"] }, context);
			const after = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(after.staged, []);
			assert.deepEqual(after.unstaged, [
				{ path: "a.txt", status: "deleted", untracked: false },
				{ path: "renamed.txt", status: "added", untracked: true },
			]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("unstages a file edited after staging on an unborn HEAD without losing working-tree edits", async () => {
		const dir = await freshRepo(false);
		try {
			await writeFile(join(dir, "init.txt"), "first\n");
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["init.txt"] }, context);
			await writeFile(join(dir, "init.txt"), "second\n");
			await GIT_BACKEND.unstage!(env, dir, { kind: "paths", paths: ["init.txt"] }, context);
			const after = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(after.staged, []);
			assert.deepEqual(after.unstaged, [{ path: "init.txt", status: "added", untracked: true }]);
			assert.equal(await readFile(join(dir, "init.txt"), "utf8"), "second\n");

			// Also verify bulk `unstage({ kind: "all" })` on unborn HEAD.
			await GIT_BACKEND.stage!(env, dir, { kind: "all" }, context);
			await writeFile(join(dir, "init.txt"), "third\n");
			await GIT_BACKEND.unstage!(env, dir, { kind: "all" }, context);
			assert.deepEqual((await GIT_BACKEND.working!(env, dir, context)).staged, []);
			assert.equal(await readFile(join(dir, "init.txt"), "utf8"), "third\n");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("reports staged-then-reverted files (HEAD == worktree) in both staged and unstaged lists", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, "a.txt"), "staged-edit\n");
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["a.txt"] }, context);
			await writeFile(join(dir, "a.txt"), "one\ntwo\n");
			const status = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(status.staged, [{ path: "a.txt", status: "modified", untracked: false }]);
			assert.deepEqual(status.unstaged, [{ path: "a.txt", status: "modified", untracked: false }]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("returns only the staged index diff when patch is requested with staged: true", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, "a.txt"), "one\nstaged-line\n");
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["a.txt"] }, context);
			await writeFile(join(dir, "a.txt"), "one\nstaged-line\nunstaged-line\n");
			const range = { from: WORKING, to: WORKING };
			const stagedPatch = await GIT_BACKEND.patch(
				env,
				dir,
				range,
				{ path: "a.txt", previous: undefined, staged: true },
				false,
				context,
			);
			assert.match(stagedPatch.text, /^\+staged-line$/m);
			assert.doesNotMatch(stagedPatch.text, /unstaged-line/);
			const workingPatch = await GIT_BACKEND.patch(
				env,
				dir,
				range,
				{ path: "a.txt", previous: undefined },
				false,
				context,
			);
			assert.match(workingPatch.text, /^\+unstaged-line$/m);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("preserves unresolved merge conflicts and MERGE_HEAD across stage-all and unstage-all", async () => {
		const dir = await freshRepo();
		try {
			await git(dir, "checkout", "-b", "other");
			await writeFile(join(dir, "a.txt"), "other-branch\n");
			await git(dir, "add", "a.txt");
			await git(dir, "commit", "-m", "Other change");
			await git(dir, "checkout", "main");
			await writeFile(join(dir, "a.txt"), "main-branch\n");
			await git(dir, "add", "a.txt");
			await git(dir, "commit", "-m", "Main change");
			// Trigger a real UU merge conflict on a.txt.
			assert.throws(() => git(dir, "merge", "other"));
			// Create an unstaged regular file while the conflict is active.
			await writeFile(join(dir, "regular.txt"), "staged alongside conflict\n");
			// Stage all must stage regular.txt while leaving a.txt conflicted/unmerged.
			await GIT_BACKEND.stage!(env, dir, { kind: "all" }, context);
			const stagedState = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(
				stagedState.staged.map((f) => f.path),
				["regular.txt"],
			);
			const conflictEntry = stagedState.unstaged.find((f) => f.path === "a.txt");
			assert.equal(conflictEntry?.conflicted, true);
			assert.equal(stagedState.hasConflicts, true);
			assert.equal(stagedState.hasStageable, false);

			// Per-file unstage on an unmerged conflict path is rejected and keeps conflict stages intact.
			await assert.rejects(
				() => GIT_BACKEND.unstage!(env, dir, { kind: "paths", paths: ["a.txt"] }, context),
				(error) => isChordError(error) && error.code === "invalid",
			);
			assert.match(git(dir, "ls-files", "-u"), /\ba\.txt$/m);

			// Unstage all must unstage regular.txt without destroying a.txt's unmerged conflict stages or MERGE_HEAD.
			await GIT_BACKEND.unstage!(env, dir, { kind: "all" }, context);
			const after = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(after.staged, []);
			assert.equal(after.unstaged.find((f) => f.path === "a.txt")?.conflicted, true);
			const unmerged = await git(dir, "ls-files", "-u");
			assert.match(unmerged, /\ba\.txt$/m);
			assert.ok(git(dir, "rev-parse", "--verify", "MERGE_HEAD").trim().length > 0);

			// Even after resolving the conflict to match HEAD, unstage-all preserves MERGE_HEAD and mergeReady allows commit.
			await writeFile(join(dir, "a.txt"), "main-branch\n");
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["a.txt"] }, context);
			await GIT_BACKEND.unstage!(env, dir, { kind: "all" }, context);
			assert.ok(git(dir, "rev-parse", "--verify", "MERGE_HEAD").trim().length > 0);
			const ready = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(ready.staged, []);
			assert.equal(ready.mergeReady, true);
			assert.equal(ready.hasConflicts, false);
			const merged = await GIT_BACKEND.commit!(env, dir, "Complete resolved merge", context);
			assert.equal(merged.subject, "Complete resolved merge");
			assert.ok(merged.revision !== undefined);
			assert.throws(() => git(dir, "rev-parse", "--verify", "MERGE_HEAD"));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("distinguishes dirty-only vs commit-changed submodules and refuses to discard submodules", async () => {
		const dir = await freshRepo();
		const subSrc = await freshRepo();
		try {
			const subHead = git(subSrc, "rev-parse", "HEAD").trim();
			// Register a real gitlink (mode 160000) submodule entry and check out a dirty child repo at `sub`.
			git(dir, "update-index", "--add", "--cacheinfo", `160000,${subHead},sub`);
			git(dir, "commit", "-m", "Add submodule");
			git(dir, "clone", subSrc, join(dir, "sub"));
			// Untracked-only dirty submodule (S..U): still marked submoduleDirtyOnly, not stageable.
			await writeFile(join(dir, "sub", "untracked.txt"), "untracked inside submodule\n");
			const untrackedStatus = await GIT_BACKEND.working!(env, dir, context);
			const untrackedEntry = untrackedStatus.unstaged.find((entry) => entry.path === "sub");
			assert.equal(untrackedEntry?.submodule, true);
			assert.equal(untrackedEntry?.submoduleDirtyOnly, true);
			assert.equal(untrackedStatus.hasStageable, false);
			await rm(join(dir, "sub", "untracked.txt"));

			await writeFile(join(dir, "sub", "a.txt"), "dirty inside submodule\n");

			// Modified-only dirty submodule (S.M.): marked both submodule and submoduleDirtyOnly, discard refused.
			const dirtyStatus = await GIT_BACKEND.working!(env, dir, context);
			const dirtyEntry = dirtyStatus.unstaged.find((entry) => entry.path === "sub");
			assert.equal(dirtyEntry?.submodule, true);
			assert.equal(dirtyEntry?.submoduleDirtyOnly, true);
			await assert.rejects(
				() => GIT_BACKEND.discard!(env, dir, ["sub"], context),
				(error) => isChordError(error) && error.code === "invalid",
			);

			// Committing inside the submodule makes the gitlink commit change stageable (submoduleDirtyOnly unset).
			git(join(dir, "sub"), "add", "a.txt");
			git(join(dir, "sub"), "commit", "-m", "Submodule commit");
			const commitStatus = await GIT_BACKEND.working!(env, dir, context);
			const commitEntry = commitStatus.unstaged.find((entry) => entry.path === "sub");
			assert.equal(commitEntry?.submodule, true);
			assert.equal(commitEntry?.submoduleDirtyOnly, undefined);
			assert.equal(commitStatus.hasStageable, true);
		} finally {
			await rm(dir, { recursive: true, force: true });
			await rm(subSrc, { recursive: true, force: true });
		}
	});

	it("treats intent-to-add files as untracked and refuses to discard them", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, "ita.txt"), "precious new content\n");
			git(dir, "add", "-N", "ita.txt");
			const status = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(status.staged, []);
			assert.deepEqual(status.unstaged, [{ path: "ita.txt", status: "added", untracked: true }]);
			await assert.rejects(
				() => GIT_BACKEND.discard!(env, dir, ["ita.txt"], context),
				(error) => isChordError(error) && error.code === "invalid",
			);
			assert.equal(await readFile(join(dir, "ita.txt"), "utf8"), "precious new content\n");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("discards an intent-to-add rename cleanly by removing the destination and restoring the source", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, "keep.txt"), "untouched\n");
			await writeFile(join(dir, "a.txt"), "line 1\nline 2\nline 3\nline 4\nline 5\n");
			git(dir, "add", "a.txt");
			git(dir, "commit", "-m", "Update a.txt");
			await rename(join(dir, "a.txt"), join(dir, "b.txt"));
			git(dir, "add", "-N", "b.txt");
			const before = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(before.unstaged, [
				{ path: "b.txt", previous: "a.txt", status: "renamed", untracked: false },
				{ path: "keep.txt", status: "added", untracked: true },
			]);

			await GIT_BACKEND.discard!(env, dir, ["b.txt"], context);
			const after = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(after.staged, []);
			assert.deepEqual(after.unstaged, [{ path: "keep.txt", status: "added", untracked: true }]);
			assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "line 1\nline 2\nline 3\nline 4\nline 5\n");
			assert.equal(await readFile(join(dir, "keep.txt"), "utf8"), "untouched\n");
			await assert.rejects(() => readFile(join(dir, "b.txt"), "utf8"));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("never kills a mutating git write command when stdout exceeds the capture limit", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, "big.txt"), "hello\n");
			const runner = new Git(env, dir);
			// `git commit` with nothing staged prints >100 bytes directly to stdout before exiting 1:
			// cancelling on stdout cut at 16 bytes would falsely report exitCode 0!
			const failed = await runner.write(["commit", "-m", "Nothing staged"], 16, context);
			assert.equal(failed.exitCode, 1);
			assert.equal(failed.cut, true);
			assert.equal(failed.stdout.length, 16);
			await assert.rejects(
				() => runner.mustWrite(["commit", "-m", "Nothing staged"], 16, context),
				(error) => isChordError(error) && error.code === "invalid",
			);

			// A succeeding commit printing >16 bytes to stdout also runs cleanly to completion.
			git(dir, "add", "big.txt");
			const out = await runner.mustWrite(["commit", "-m", "A commit with long stdout summary"], 16, context);
			assert.equal(out.exitCode, 0);
			assert.equal(out.cut, true);
			assert.equal(out.stdout.length, 16);
			assert.equal(git(dir, "log", "-1", "--format=%s").trim(), "A commit with long stdout summary");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("preserves file/directory merge conflicts across unstage-all and stage-all", async () => {
		const dir = await freshRepo();
		try {
			// HEAD holds file `entry`, index deletes `entry` and holds unmerged `entry/child.txt` (stages 2 & 3).
			await writeFile(join(dir, "entry"), "file-in-head\n");
			git(dir, "add", "entry");
			git(dir, "commit", "-m", "Add entry file");
			const ours = execFileSync("git", ["hash-object", "-w", "--stdin"], {
				cwd: dir,
				input: "ours\n",
				encoding: "utf8",
			}).trim();
			const theirs = execFileSync("git", ["hash-object", "-w", "--stdin"], {
				cwd: dir,
				input: "theirs\n",
				encoding: "utf8",
			}).trim();
			git(dir, "rm", "-q", "entry");
			await mkdir(join(dir, "entry"), { recursive: true });
			await writeFile(join(dir, "entry", "child.txt"), "conflict\n");
			execFileSync("git", ["update-index", "--index-info"], {
				cwd: dir,
				input: `100644 ${ours} 2\tentry/child.txt\n100644 ${theirs} 3\tentry/child.txt\n`,
				encoding: "utf8",
			});
			// Pre-condition: `diff-index` lists exact `entry`, while `ls-files -u` lists ONLY `entry/child.txt`.
			const diffIndexPaths = git(dir, "diff-index", "--cached", "--name-only", "HEAD").trim().split("\n");
			assert.ok(diffIndexPaths.includes("entry"));
			const unmergedBefore = git(dir, "ls-files", "-u").trim().split("\n");
			assert.ok(unmergedBefore.every((line) => line.endsWith("\tentry/child.txt")));

			await writeFile(join(dir, "regular.txt"), "regular\n");
			await GIT_BACKEND.stage!(env, dir, { kind: "all" }, context);
			const staged = await GIT_BACKEND.working!(env, dir, context);
			assert.ok(staged.staged.some((f) => f.path === "regular.txt"));
			// Without ancestor/descendant filtering, `unstage all` passes `entry` to `git reset HEAD -- entry`,
			// which matches directory prefix `entry` and destroys `entry/child.txt`'s unmerged stages.
			await GIT_BACKEND.unstage!(env, dir, { kind: "all" }, context);
			const after = await GIT_BACKEND.working!(env, dir, context);
			assert.ok(!after.staged.some((f) => f.path === "regular.txt"));
			const unmergedAfter = git(dir, "ls-files", "-u").trim().split("\n");
			assert.equal(unmergedAfter.length, 2);
			assert.ok(unmergedAfter.every((line) => line.endsWith("\tentry/child.txt")));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects filtered/LFS paths on stage and discard while still staging eligible ordinary files on stage-all", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, ".gitattributes"), "*.lfs filter=lfs\n");
			await writeFile(join(dir, "asset.lfs"), "original-pointer\n");
			git(dir, "add", ".gitattributes", "asset.lfs");
			git(dir, "commit", "-m", "Add LFS tracked attribute");

			await writeFile(join(dir, "asset.lfs"), "modified-binary-payload\n");
			await writeFile(join(dir, "plain.txt"), "ordinary change\n");

			// Single-file stage on a filtered path fails cleanly without staging raw unconverted content.
			await assert.rejects(
				() => GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["asset.lfs"] }, context),
				(error) => isChordError(error) && error.code === "invalid",
			);
			const afterSingleStage = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(afterSingleStage.staged, []);

			// Single-file discard on a filtered path fails cleanly even after an unstaged `.gitattributes` edit
			// removes the rule (index `--cached` attributes still protect it).
			await writeFile(join(dir, ".gitattributes"), "");
			await assert.rejects(
				() => GIT_BACKEND.discard!(env, dir, ["asset.lfs"], context),
				(error) => isChordError(error) && error.code === "invalid",
			);
			assert.equal(await readFile(join(dir, "asset.lfs"), "utf8"), "modified-binary-payload\n");
			await writeFile(join(dir, ".gitattributes"), "*.lfs filter=lfs\n");

			// Bulk stage-all stages eligible ordinary files, leaves filtered files unstaged, and reports skipped paths.
			await assert.rejects(
				() => GIT_BACKEND.stage!(env, dir, { kind: "all" }, context),
				(error) => isChordError(error) && error.code === "invalid" && /asset\.lfs/.test(error.message),
			);
			const afterBulkStage = await GIT_BACKEND.working!(env, dir, context);
			assert.deepEqual(
				afterBulkStage.staged.map((f) => f.path),
				["plain.txt"],
			);
			assert.deepEqual(
				afterBulkStage.unstaged.map((f) => f.path),
				["asset.lfs"],
			);

			// Replacing a tracked file `foo` with a directory containing filtered `foo/child.lfs` blocks staging `foo`.
			await writeFile(join(dir, "foo"), "tracked-file\n");
			git(dir, "add", "foo");
			git(dir, "commit", "-m", "Add foo file");
			await rm(join(dir, "foo"));
			await mkdir(join(dir, "foo"), { recursive: true });
			await writeFile(join(dir, "foo", "child.lfs"), "binary-under-dir\n");
			await assert.rejects(
				() => GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["foo"] }, context),
				(error) => isChordError(error) && error.code === "invalid" && /foo\/child\.lfs/.test(error.message),
			);
			const afterDirStage = await GIT_BACKEND.working!(env, dir, context);
			assert.ok(!afterDirStage.staged.some((f) => f.path === "foo/child.lfs"));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("omits a staged copy source's unrelated staged edits from staged patch preview", async () => {
		const dir = await freshRepo();
		try {
			await writeFile(join(dir, "src.txt"), "line 1\nline 2\nline 3\nline 4\nline 5\n");
			git(dir, "add", "src.txt");
			git(dir, "commit", "-m", "Add src");
			await writeFile(join(dir, "dst.txt"), "line 1\nline 2\nline 3\nline 4\nline 5\n");
			await writeFile(join(dir, "src.txt"), "line 1\nline 2\nline 3\nline 4\nline 5\nsrc-only-edit\n");
			git(dir, "add", "-A");
			const patch = await GIT_BACKEND.patch(
				env,
				dir,
				{ from: WORKING, to: WORKING },
				{ path: "dst.txt", previous: "src.txt", staged: true },
				false,
				context,
			);
			assert.match(patch.text, /\+line 1/);
			assert.doesNotMatch(patch.text, /src-only-edit/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects unstaging a directory pathspec containing an unresolved conflict descendant", async () => {
		const dir = await freshRepo();
		try {
			await mkdir(join(dir, "sub"), { recursive: true });
			await writeFile(join(dir, "sub", "c.txt"), "base\n");
			git(dir, "add", "-A");
			git(dir, "commit", "-m", "Add sub/c.txt");
			git(dir, "checkout", "-b", "other");
			await writeFile(join(dir, "sub", "c.txt"), "other\n");
			git(dir, "add", "-A");
			git(dir, "commit", "-m", "Other sub/c.txt");
			git(dir, "checkout", "main");
			await writeFile(join(dir, "sub", "c.txt"), "main\n");
			git(dir, "add", "-A");
			git(dir, "commit", "-m", "Main sub/c.txt");
			assert.throws(() => git(dir, "merge", "other"));
			await assert.rejects(
				() => GIT_BACKEND.unstage!(env, dir, { kind: "paths", paths: ["sub"] }, context),
				(error) => isChordError(error) && error.code === "invalid",
			);
			assert.match(git(dir, "ls-files", "-u"), /\bsub\/c\.txt$/m);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("blocks repository hooks on writes and refuses commit when commit.gpgSign is enabled", async () => {
		const dir = await freshRepo();
		const marker = join(dir, "untrusted-exec-ran");
		try {
			const postIndexHook = join(dir, ".git", "hooks", "post-index-change");
			const preCommitHook = join(dir, ".git", "hooks", "pre-commit");
			const fakeGpg = join(dir, "fake-gpg.sh");
			const script = `#!/bin/sh\necho ran > "${marker}"\nexit 0\n`;
			await writeFile(postIndexHook, script);
			await writeFile(preCommitHook, script);
			await writeFile(fakeGpg, script);
			await chmod(postIndexHook, 0o755);
			await chmod(preCommitHook, 0o755);
			await chmod(fakeGpg, 0o755);

			// Staging and committing must NOT execute repository hooks.
			await writeFile(join(dir, "h.txt"), "hello\n");
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["h.txt"] }, context);
			await GIT_BACKEND.commit!(env, dir, "Commit without running repo hooks", context);
			await assert.rejects(() => readFile(marker, "utf8"));

			// When commit.gpgSign=true, commit must fail cleanly without invoking gpg.program or committing unsigned.
			git(dir, "config", "commit.gpgSign", "true");
			git(dir, "config", "gpg.program", fakeGpg);
			git(dir, "config", "gpg.openpgp.program", fakeGpg);
			git(dir, "config", "gpg.ssh.program", fakeGpg);
			git(dir, "config", "gpg.ssh.defaultKeyCommand", fakeGpg);
			git(dir, "config", "gpg.x509.program", fakeGpg);
			await writeFile(join(dir, "h.txt"), "signed-change\n");
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["h.txt"] }, context);
			const headBefore = git(dir, "rev-parse", "HEAD").trim();
			await assert.rejects(
				() => GIT_BACKEND.commit!(env, dir, "Should fail cleanly when signing enabled", context),
				(error) => isChordError(error) && error.code === "invalid",
			);
			assert.equal(git(dir, "rev-parse", "HEAD").trim(), headBefore);
			await assert.rejects(() => readFile(marker, "utf8"));

			// Belt-and-suspenders: even bypassing backend preflight directly via Git.mustWrite, WRITE_HARDENED blocks
			// every signing program hook across openpgp, ssh (both defaultKeyCommand and explicit signingKey -> ssh.program),
			// and x509 without creating an unsigned commit.
			const runner = new Git(env, dir);
			for (const format of ["openpgp", "ssh", "x509"]) {
				git(dir, "config", "gpg.format", format);
				await assert.rejects(() => runner.mustWrite(["commit", "-m", `Direct ${format}`], 64 * 1024, context));
			}
			git(dir, "config", "gpg.format", "ssh");
			git(
				dir,
				"config",
				"user.signingKey",
				"key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForTestingOnly000000000000000000000000",
			);
			await assert.rejects(
				() => runner.mustWrite(["commit", "-m", "Direct ssh with signingKey"], 64 * 1024, context),
				(error) => isChordError(error) && /\/dev\/null/.test(error.message),
			);
			assert.equal(git(dir, "rev-parse", "HEAD").trim(), headBefore);
			await assert.rejects(() => readFile(marker, "utf8"));

			// Malformed commit.gpgSign surfaces Git's config error instead of claiming signing is enabled.
			git(dir, "config", "commit.gpgSign", "not-a-bool");
			await assert.rejects(
				() => GIT_BACKEND.commit!(env, dir, "Malformed gpgSign config", context),
				(error) =>
					isChordError(error) && error.code === "invalid" && /bad boolean config value/.test(error.message),
			);
			assert.equal(git(dir, "rev-parse", "HEAD").trim(), headBefore);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("commits a staged submodule gitlink update even when diff.ignoreSubmodules=all is set", async () => {
		const dir = await freshRepo();
		const subSrc = await freshRepo();
		try {
			const subHead = git(subSrc, "rev-parse", "HEAD").trim();
			git(dir, "update-index", "--add", "--cacheinfo", `160000,${subHead},sub`);
			git(dir, "commit", "-m", "Add submodule");
			git(dir, "clone", subSrc, join(dir, "sub"));
			await writeFile(join(dir, "sub", "a.txt"), "next\n");
			git(join(dir, "sub"), "add", "a.txt");
			git(join(dir, "sub"), "commit", "-m", "Advance submodule");

			git(dir, "config", "diff.ignoreSubmodules", "all");
			await GIT_BACKEND.stage!(env, dir, { kind: "paths", paths: ["sub"] }, context);
			const created = await GIT_BACKEND.commit!(env, dir, "Update submodule pointer", context);
			assert.equal(created.subject, "Update submodule pointer");
			assert.ok(created.revision !== undefined);
		} finally {
			await rm(dir, { recursive: true, force: true });
			await rm(subSrc, { recursive: true, force: true });
		}
	});
});
