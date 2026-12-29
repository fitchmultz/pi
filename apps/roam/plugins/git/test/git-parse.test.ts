// What git prints, read (`git-parse.ts`): log records, `--name-status -z` and `--numstat -z` with renames and binary
// files, merged into changed files in path order.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	changedFiles,
	commitResult,
	committedShortId,
	filteredPaths,
	logRevisions,
	nameStatus,
	numStats,
	porcelainStatusV2,
	stageEntries,
} from "../git-parse.ts";

describe("git's output read", () => {
	it("reads log records, newest first as printed", () => {
		const out = "aaa\0a1\0Ann\x001700000000\0First line\x1e\nbbb\0b1\0Bo\x001700000100\0Second\x1e\n";
		assert.deepEqual(
			logRevisions(out).map(({ revision, short, author, at, title, kind }) => [
				revision,
				short,
				author,
				at,
				title,
				kind,
			]),
			[
				["aaa", "a1", "Ann", 1_700_000_000_000, "First line", "commit"],
				["bbb", "b1", "Bo", 1_700_000_100_000, "Second", "commit"],
			],
		);
	});

	it("reads statuses with a rename's two paths", () => {
		assert.deepEqual(nameStatus("M\0src/a.ts\0R087\0old.md\0new.md\0A\0b.ts\0D\0c.ts\0"), [
			{ status: "modified", path: "src/a.ts" },
			{ status: "renamed", path: "new.md", previous: "old.md" },
			{ status: "added", path: "b.ts" },
			{ status: "deleted", path: "c.ts" },
		]);
	});

	it("reads counts, a rename's under its new path and a binary file's as none", () => {
		const counts = numStats("3\t1\tsrc/a.ts\0" + "0\t0\t\0old.md\0new.md\0" + "-\t-\tlogo.png\0");
		assert.deepEqual(counts.get("src/a.ts"), { additions: 3, deletions: 1 });
		assert.deepEqual(counts.get("new.md"), { additions: 0, deletions: 0 });
		assert.deepEqual(counts.get("logo.png"), { additions: undefined, deletions: undefined });
	});

	it("merges them into files in path order", () => {
		const files = changedFiles(
			[
				{ status: "modified", path: "z.ts" },
				{ status: "added", path: "logo.png" },
				{ status: "renamed", path: "b.md", previous: "a.md" },
			],
			numStats("2\t2\tz.ts\0-\t-\tlogo.png\0"),
		);
		assert.deepEqual(files, [
			{ path: "b.md", status: "renamed", additions: 0, deletions: 0, binary: false, previous: "a.md" },
			{ path: "logo.png", status: "added", additions: 0, deletions: 0, binary: true },
			{ path: "z.ts", status: "modified", additions: 2, deletions: 2, binary: false },
		]);
	});

	it("separates porcelain v2 -z entries into staged, unstaged, untracked, and renames", () => {
		const out =
			"1 M. N... 100644 100644 100644 aaa bbb staged.ts\0" +
			"1 .M N... 100644 100644 100644 aaa bbb unstaged.ts\0" +
			"1 MM N... 100644 100644 100644 aaa bbb both.ts\0" +
			"2 R. N... 100644 100644 100644 aaa bbb R100 new.ts\0old.ts\0" +
			"? fresh.ts\0" +
			"! ignored.ts\0";
		assert.deepEqual(porcelainStatusV2(out), {
			staged: [
				{ path: "both.ts", status: "modified", untracked: false },
				{ path: "new.ts", previous: "old.ts", status: "renamed", untracked: false },
				{ path: "staged.ts", status: "modified", untracked: false },
			],
			unstaged: [
				{ path: "both.ts", status: "modified", untracked: false },
				{ path: "fresh.ts", status: "added", untracked: true },
				{ path: "unstaged.ts", status: "modified", untracked: false },
			],
		});
	});

	it("keeps unmerged conflict entries out of staged and marks them conflicted", () => {
		const out =
			"u UU N... 100644 100644 100644 100644 a b c both.ts\0" +
			"u AA N... 000000 100644 100644 100644 a b c added.ts\0" +
			"u DU N... 100644 000000 100644 100644 a b c deleted-us.ts\0" +
			"u DD N... 100644 000000 000000 000000 a b c deleted-both.ts\0" +
			"u AU N... 000000 100644 000000 100644 a b c add-us.ts\0" +
			"u UD N... 100644 100644 000000 100644 a b c del-them.ts\0" +
			"u UA N... 000000 000000 100644 100644 a b c add-them.ts\0";
		assert.deepEqual(porcelainStatusV2(out), {
			staged: [],
			unstaged: [
				{ path: "add-them.ts", status: "modified", untracked: false, conflicted: true },
				{ path: "add-us.ts", status: "modified", untracked: false, conflicted: true },
				{ path: "added.ts", status: "modified", untracked: false, conflicted: true },
				{ path: "both.ts", status: "modified", untracked: false, conflicted: true },
				{ path: "del-them.ts", status: "modified", untracked: false, conflicted: true },
				{ path: "deleted-both.ts", status: "deleted", untracked: false, conflicted: true },
				{ path: "deleted-us.ts", status: "modified", untracked: false, conflicted: true },
			],
		});
	});

	it("preserves worktree renames, submodules, ls-files stage entries, and filter attributes", () => {
		assert.deepEqual(porcelainStatusV2("2 .R N... 100644 100644 100644 aaa bbb R100 dst.ts\0src.ts\0"), {
			staged: [],
			unstaged: [{ path: "dst.ts", previous: "src.ts", status: "renamed", untracked: false }],
		});
		const entries = stageEntries(
			"100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 0\ta.txt\0" +
				"160000 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 0\tsub/mod\0",
		);
		assert.deepEqual([...entries.tracked], ["a.txt", "sub/mod"]);
		assert.deepEqual([...entries.submodules], ["sub/mod"]);
		const v2 = porcelainStatusV2(
			"1 .M S.M. 160000 160000 160000 aaa aaa dirty-mod\0" +
				"1 .M S..U 160000 160000 160000 aaa aaa untracked-mod\0" +
				"1 .M SC.. 160000 160000 160000 aaa aaa commit-mod\0" +
				"1 .D S... 160000 160000 000000 aaa 000 deleted-mod\0" +
				"1 .A N... 000000 000000 100644 000 000 intent.ts\0" +
				"2 R. N... 100644 100644 100644 aaa aaa R100 dst.ts\0src.ts\0" +
				"u UU N... 100644 100644 100644 100644 a b c conflict file.ts\0" +
				"? fresh.txt\0",
		);
		assert.deepEqual(v2.staged, [{ path: "dst.ts", previous: "src.ts", status: "renamed", untracked: false }]);
		assert.deepEqual(v2.unstaged, [
			{ path: "commit-mod", status: "modified", untracked: false, submodule: true },
			{ path: "conflict file.ts", status: "modified", untracked: false, conflicted: true },
			{ path: "deleted-mod", status: "deleted", untracked: false, submodule: true },
			{ path: "dirty-mod", status: "modified", untracked: false, submodule: true, submoduleDirtyOnly: true },
			{ path: "fresh.txt", status: "added", untracked: true },
			{ path: "intent.ts", status: "added", untracked: true },
			{ path: "untracked-mod", status: "modified", untracked: false, submodule: true, submoduleDirtyOnly: true },
		]);
		assert.deepEqual(
			[...filteredPaths("data.bin\0filter\0lfs\0raw.bin\0filter\0unset\0plain.txt\0filter\0unspecified\0")],
			["data.bin"],
		);
	});

	it("discards unterminated trailing records and truncated renames missing their previous path", () => {
		const ok = "1 M. N... 100644 100644 100644 aaa bbb ok.ts\0";
		assert.deepEqual(porcelainStatusV2(`${ok}1 .M N... 100644 100644 100644 aaa bbb cut-off.ts`), {
			staged: [{ path: "ok.ts", status: "modified", untracked: false }],
			unstaged: [],
		});
		assert.deepEqual(porcelainStatusV2(`${ok}2 R. N... 100644 100644 100644 aaa bbb R100 dst.ts\0src-cut`), {
			staged: [{ path: "ok.ts", status: "modified", untracked: false }],
			unstaged: [],
		});
		assert.deepEqual(porcelainStatusV2(`${ok}2 R. N... 100644 100644 100644 aaa bbb R100 dst.ts\0`), {
			staged: [{ path: "ok.ts", status: "modified", untracked: false }],
			unstaged: [],
		});
		assert.deepEqual(porcelainStatusV2("1 .A N... 000000 000000 100644 000 000 intent.ts\0"), {
			staged: [],
			unstaged: [{ path: "intent.ts", status: "added", untracked: true }],
		});
	});

	it("extracts created commit short hashes from git commit stdout", () => {
		assert.equal(committedShortId("[main abc1234] Add feature\n 1 file changed\n"), "abc1234");
		assert.equal(committedShortId("[main (root-commit) deadbeef] Initial commit\n"), "deadbeef");
		assert.equal(committedShortId("[detached HEAD 0123456789ab] Detached\n"), "0123456789ab");
		assert.equal(committedShortId("[feat/wave-b cafebabe] Scoped\n"), "cafebabe");
		assert.equal(committedShortId("[feat]1 abc1234] Branch with bracket and [foo deadbeef]\n"), "abc1234");
		assert.equal(committedShortId("running pre-commit hook...\n[main 1234abcd] After hook output\n"), "1234abcd");
		assert.equal(
			committedShortId("[hook 1111111] pre-commit helper\n[main 2222222] Actual commit\n 1 file changed\n"),
			"2222222",
		);
		assert.equal(committedShortId("unexpected output\n"), undefined);
	});

	it("reads a commit result record", () => {
		assert.deepEqual(commitResult("0123456789abcdef\u00000123456\u0000Ship quick actions\n"), {
			revision: "0123456789abcdef",
			short: "0123456",
			subject: "Ship quick actions",
		});
	});
});
