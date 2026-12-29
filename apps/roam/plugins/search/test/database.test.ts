// The real FTS database: conversation cursors, exact hit targets, and atomic writes and deletion.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { epochOf } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { SearchDatabase } from "../database.ts";
import type { Batch } from "../own.server.ts";

const SESSION = ids.session("first");
const OTHER = ids.session("second");
const MAIN = ids.conversation("1");
const BRANCH = ids.conversation("9");
const SUBAGENT = ids.conversation("11");
const MESSAGE = { entry: ids.entry(2), role: "user", messageAt: epochOf(100), text: "A zircon compass" } as const;
const PAGE = { query: "zircon compass", offset: 0, limit: 100 };

describe("search index", () => {
	let dir: string;
	let path: string;
	let db: SearchDatabase;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-roam-search-"));
		path = join(dir, "search.sqlite");
		db = new SearchDatabase(path, "startup");
	});

	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("rejects gaps and advances overlapping scans without duplicating hits", () => {
		const start = db.bookmark(SESSION, MAIN);
		assert.ok(start);
		assert.equal(start.through, 0);
		const batch: Batch = {
			session: SESSION,
			conversation: MAIN,
			generation: start.generation,
			after: 0,
			through: ids.entry(3),
			messages: [MESSAGE],
		};
		assert.deepEqual(db.index({ ...batch, after: ids.entry(1) }), start);
		assert.deepEqual(db.matches(PAGE), []);
		assert.equal(db.index(batch)?.through, 3);
		assert.equal(db.index(batch)?.through, 3);
		assert.equal(db.index({ ...batch, through: ids.entry(4) })?.through, 4);
		assert.equal(db.bookmark(SESSION, MAIN)?.through, 4);
		assert.deepEqual(
			db.matches(PAGE).map(({ session, entry, snippet }) => [session, entry, snippet]),
			[[SESSION, MESSAGE.entry, MESSAGE.text]],
		);
	});

	it("trims a recovered empty conversation only if its bookmark still matches", () => {
		const start = db.bookmark(SESSION, MAIN)!;
		const branch = db.bookmark(SESSION, BRANCH);
		const batch = {
			session: SESSION,
			conversation: MAIN,
			generation: start.generation,
			after: start.through,
			through: MESSAGE.entry,
			messages: [MESSAGE],
		};
		const bookmark = db.index(batch)!;
		const trim = { session: SESSION, conversation: MAIN, through: 0 as const };
		assert.equal(db.trim({ ...trim, bookmark: start }), null, "don't trim another scan's work");
		assert.equal(db.matches(PAGE).length, 1);
		assert.equal(db.trim({ ...trim, bookmark })?.through, 0);
		assert.deepEqual(db.matches(PAGE), []);
		assert.equal(db.index(batch), null);
		assert.deepEqual(db.bookmark(SESSION, BRANCH), branch);
	});

	it("treats punctuated terms as phrases and does not interpret FTS syntax", () => {
		const start = db.bookmark(SESSION, MAIN);
		assert.ok(start);
		const filename = { ...MESSAGE, text: "Open auth.ts before editing" };
		const separate = { ...MESSAGE, entry: ids.entry(3), text: "Use auth in the ts build" };
		db.index({
			session: SESSION,
			conversation: MAIN,
			generation: start.generation,
			after: start.through,
			through: separate.entry,
			messages: [filename, separate],
		});
		assert.deepEqual(
			db.matches({ ...PAGE, query: "auth.ts" }).map(({ entry }) => entry),
			[filename.entry],
		);
		assert.deepEqual(
			new Set(db.matches({ ...PAGE, query: "auth ts" }).map(({ entry }) => entry)),
			new Set([filename.entry, separate.entry]),
		);
		assert.deepEqual(db.matches({ ...PAGE, query: '"*' }), []);
		assert.deepEqual(db.matches({ ...PAGE, query: "auth OR unseen" }), []);
	});

	function indexTexts(session: Batch["session"], texts: string[]): void {
		const start = db.bookmark(session, MAIN)!;
		db.index({
			session,
			conversation: MAIN,
			generation: start.generation,
			after: start.through,
			through: ids.entry(texts.length),
			messages: texts.map((text, at) => ({ ...MESSAGE, entry: ids.entry(at + 1), text })),
		});
	}

	// https://github.com/earendil-works/pi/issues/13595
	it("finds Chinese, Japanese and Korean words inside a sentence and leaves no trace of the split in the excerpt", () => {
		const compaction = "帮我看看上下文压缩为什么失败了";
		const database = "数据库换成PostgreSQL，原因是并发写入更稳定";
		const button = "ユーザーIDとボタンの色を直して";
		const korean = "로그인 버튼을 파란색으로";
		indexTexts(SESSION, [compaction, database, button, korean]);
		const found = (query: string) => db.matches({ ...PAGE, query }).map(({ snippet }) => snippet);
		assert.deepEqual(found("压缩"), [compaction]);
		assert.deepEqual(found("并发写入"), [database]);
		assert.deepEqual(found("PostgreSQL"), [database]);
		assert.deepEqual(found("ボタン"), [button]);
		assert.deepEqual(found("ユーザー"), [button]);
		assert.deepEqual(found("ID"), [button]);
		assert.deepEqual(found("버튼"), [korean]);
		assert.deepEqual(found("失败 压缩"), [compaction], "terms may come in any order");
		assert.deepEqual(found("缩压"), [], "a term's characters must stand together, in order");
		assert.deepEqual(
			db
				.history({ session: SESSION, conversation: MAIN, query: "写入", limit: 20 })
				.hits.map(({ entry, snippet }) => [entry, snippet]),
			[[2, database]],
		);
	});

	it("excludes CJK words split by punctuation or whitespace before ranking and limiting", () => {
		const exact = "帮我看看上下文压缩为什么失败了";
		const separated = [
			"文件已经解压，缩略图也生成了",
			"解压。缩小图片",
			"解压\n缩小图片",
			"解压 缩小图片",
			"解压\u200b缩小图片",
		];
		indexTexts(SESSION, [exact, ...separated]);
		indexTexts(OTHER, separated);

		const query = "压缩";
		assert.deepEqual(db.matchingSessions(query), [SESSION]);
		const hits = db.matches({ ...PAGE, query });
		assert.deepEqual(
			hits.map((hit) => hit.snippet),
			[exact],
		);
		assert.deepEqual(db.visibleMatches({ query, sessions: [SESSION], limit: 1 }), hits);
		for (const term of [query, '"压缩"', "压缩*"]) {
			const result = db.history({ session: SESSION, conversation: MAIN, query: term, limit: 1 });
			assert.deepEqual(
				result.hits.map((hit) => hit.snippet),
				[exact],
			);
			assert.equal(result.more, false);
		}
		// Separate terms can still occur anywhere, including on either side of a break.
		assert.equal(db.matches({ ...PAGE, query: "压 缩" }).length, 1 + 2 * separated.length);
		const phrase = db.history({ session: SESSION, conversation: MAIN, query: '"压 缩"', limit: 20 });
		assert.deepEqual(phrase.hits.map((hit) => hit.snippet).sort(), separated.toSorted());
		assert.deepEqual(db.matches({ ...PAGE, query: "gap" }), []);
	});

	it("keeps a character's own marks from ending a CJK word", () => {
		const kana = "がくせい".normalize("NFD");
		const variant = "葛\u{e0100}城市";
		const heart = "解压❤️缩小";
		const accent = "cafe\u0301压缩";
		indexTexts(SESSION, [kana, variant, heart, accent]);
		const found = (query: string) => db.matches({ ...PAGE, query }).map(({ snippet }) => snippet);
		assert.deepEqual(found("くせ"), [kana]);
		assert.deepEqual(found("がく".normalize("NFD")), [kana]);
		assert.deepEqual(found("葛城"), [variant]);
		assert.deepEqual(found("压缩"), [accent]);
		assert.deepEqual(found("cafe"), [accent]);
	});

	it("treats a NUL in a query as a term separator", () => {
		const start = db.bookmark(SESSION, MAIN);
		assert.ok(start);
		db.index({
			session: SESSION,
			conversation: MAIN,
			generation: start.generation,
			after: start.through,
			through: MESSAGE.entry,
			messages: [MESSAGE],
		});
		assert.deepEqual(db.matches({ ...PAGE, query: "zircon\0compass" }), db.matches(PAGE));
		assert.deepEqual(db.matches({ ...PAGE, query: "zircon\0unseen" }), []);
	});

	it("keeps the whole snippet when the first match is late but the text fits", () => {
		const start = db.bookmark(SESSION, MAIN)!;
		const text = "When preparing for the next expedition, remember to pack the zircon compass and spare batteries.";
		db.index({
			session: SESSION,
			conversation: MAIN,
			generation: start.generation,
			after: start.through,
			through: MESSAGE.entry,
			messages: [{ ...MESSAGE, text }],
		});
		assert.equal(db.matches(PAGE)[0]?.snippet, text);
	});

	it("keeps a match after a long token in the bounded session snippet", () => {
		const start = db.bookmark(SESSION, MAIN)!;
		db.index({
			session: SESSION,
			conversation: MAIN,
			generation: start.generation,
			after: start.through,
			through: MESSAGE.entry,
			messages: [{ ...MESSAGE, text: `${"W".repeat(500)} zircon compass ${"afterward ".repeat(50)}` }],
		});
		const hits = db.matches(PAGE);
		assert.deepEqual(db.visibleMatches({ query: PAGE.query, sessions: [SESSION], limit: PAGE.limit }), hits);
		const snippet = hits[0]!.snippet;
		assert.ok(snippet.startsWith("…"));
		assert.ok(snippet.includes("zircon compass"));
		assert.ok(snippet.length <= 300);
	});

	it("tracks main, branch, and subagent scans independently and returns each exact target", () => {
		const scans = [
			{ conversation: SUBAGENT, entry: ids.entry(13), text: "The zircon compass needs calibration" },
			{ conversation: BRANCH, entry: ids.entry(10), text: "A spare zircon compass" },
			{ conversation: MAIN, entry: MESSAGE.entry, text: MESSAGE.text },
		];
		// Batches can arrive out of entry order across conversations, for example when backfilling an older branch.
		for (const { conversation, entry, text } of scans) {
			const start = db.bookmark(SESSION, conversation);
			assert.ok(start);
			assert.equal(start.through, 0);
			assert.equal(
				db.index({
					session: SESSION,
					conversation,
					generation: start.generation,
					after: start.through,
					through: entry,
					messages: [{ ...MESSAGE, entry, text }],
				})?.through,
				entry,
			);
		}
		db.close();
		db = new SearchDatabase(path, "startup");
		for (const { conversation, entry } of scans) assert.equal(db.bookmark(SESSION, conversation)?.through, entry);
		assert.deepEqual(
			db
				.matches(PAGE)
				.toSorted((left, right) => left.entry - right.entry)
				.map(({ session, conversation, entry, snippet }) => [session, conversation, entry, snippet]),
			scans.toReversed().map(({ conversation, entry, text }) => [SESSION, conversation, entry, text]),
		);
	});

	it("rejects a branch batch that duplicates an inherited entry without committing its new text or cursor", () => {
		const main = db.bookmark(SESSION, MAIN);
		assert.ok(main);
		db.index({
			session: SESSION,
			conversation: MAIN,
			generation: main.generation,
			after: 0,
			through: MESSAGE.entry,
			messages: [MESSAGE],
		});
		const branch = db.bookmark(SESSION, BRANCH);
		assert.ok(branch);
		const branchMessage = { ...MESSAGE, entry: ids.entry(10), text: "A spare zircon compass" };
		const batch: Batch = {
			session: SESSION,
			conversation: BRANCH,
			generation: branch.generation,
			after: 0,
			through: branchMessage.entry,
			messages: [branchMessage],
		};
		assert.throws(() => db.index({ ...batch, messages: [branchMessage, MESSAGE] }), /UNIQUE constraint failed/);
		assert.deepEqual(db.bookmark(SESSION, BRANCH), branch);
		assert.deepEqual(
			db.matches(PAGE).map(({ conversation }) => conversation),
			[MAIN],
		);
		assert.equal(db.index(batch)?.through, branchMessage.entry);
		assert.equal(db.matches(PAGE).length, 2);
	});

	it("purges the whole session and refuses late history even for conversations it hadn't indexed", () => {
		const start = db.bookmark(SESSION, MAIN);
		assert.ok(start);
		const batch: Batch = {
			session: SESSION,
			conversation: MAIN,
			generation: start.generation,
			after: 0,
			through: MESSAGE.entry,
			messages: [MESSAGE],
		};
		const branch = { ...MESSAGE, entry: ids.entry(10) };
		db.index(batch);
		db.index({ ...batch, conversation: BRANCH, through: branch.entry, messages: [branch] });
		db.index({ ...batch, session: OTHER });
		db.remove(SESSION);
		assert.equal(db.index(batch), null);
		const subagent = { ...MESSAGE, entry: ids.entry(13) };
		assert.equal(db.index({ ...batch, conversation: SUBAGENT, through: subagent.entry, messages: [subagent] }), null);
		db.close();
		db = new SearchDatabase(path, "startup");
		assert.equal(db.bookmark(SESSION, MAIN), null);
		assert.equal(db.bookmark(SESSION, BRANCH), null);
		assert.deepEqual(
			db.matches(PAGE).map(({ session }) => session),
			[OTHER],
		);
	});

	it("applies history session, conversation and entry bounds before ranking and the limit", () => {
		const strong = "needle ".repeat(20);
		const fill = (session: Batch["session"], conversation: Batch["conversation"], messages: Batch["messages"]) => {
			const start = db.bookmark(session, conversation);
			assert.ok(start);
			const through = messages.at(-1)?.entry;
			assert.ok(through);
			db.index({ session, conversation, generation: start.generation, after: 0, through, messages });
		};
		fill(OTHER, MAIN, [{ ...MESSAGE, entry: ids.entry(5), text: strong }]);
		fill(SESSION, BRANCH, [{ ...MESSAGE, entry: ids.entry(6), text: strong }]);
		fill(SESSION, MAIN, [
			{ ...MESSAGE, entry: ids.entry(3), text: "needle here" },
			{ ...MESSAGE, entry: ids.entry(4), text: "needle two" },
			{ ...MESSAGE, entry: ids.entry(50), text: strong },
		]);
		const args = { session: SESSION, conversation: MAIN, query: "needl*", before: ids.entry(50) };
		const first = db.history({ ...args, limit: 1 });
		assert.deepEqual(
			first.hits.map(({ entry, role, snippet }) => [entry, role, snippet]),
			[[4, "user", "needle two"]],
		);
		assert.equal(first.more, true);
		assert.equal(first.indexedThrough, 50);
		assert.deepEqual(
			db.history({ ...args, limit: 20 }).hits.map(({ entry }) => entry),
			[4, 3],
		);
		assert.deepEqual(db.history({ ...args, query: "...", limit: 20 }), { hits: [], more: false, indexedThrough: 50 });
	});

	for (const phase of ["startup", "running"] as const) {
		it(`splits the text of a format 1 index opened at ${phase}, keeping its messages, cursors and deletions`, () => {
			db.close();
			rmSync(path);
			const chinese = "张三的分数从 100 改成 95";
			const separated = "十分，数一数";
			const latin = "Set MAX_USERS\0 to 95";
			{
				using old = new DatabaseSync(path);
				old.exec(FORMAT_1);
				const insert = old.prepare(
					"INSERT INTO messages (session, conversation, entry, role, messageAt, text) VALUES (?, ?, ?, 'user', 100, ?)",
				);
				for (const [at, text] of [chinese, separated, latin].entries()) insert.run(SESSION, MAIN, at + 1, text);
				old.prepare("INSERT INTO cursors VALUES (?, ?, 7)").run(SESSION, MAIN);
				old.prepare("INSERT INTO deleted_sessions VALUES (?)").run(OTHER);
			}
			const found = (query: string) =>
				db.matches({ ...PAGE, query }).map(({ entry, snippet }) => [entry, snippet] as const);
			// The second open finds the current format and must not split the text again.
			for (const _ of ["upgrade", "reopen"]) {
				db = new SearchDatabase(path, phase);
				assert.deepEqual(found("分数"), [[1, chinese]]);
				assert.deepEqual(
					found("MAX_USERS").map(([entry]) => entry),
					[3],
				);
				assert.equal(db.bookmark(SESSION, MAIN)?.through, 7);
				assert.equal(db.bookmark(OTHER, MAIN), null);
				db.close();
			}
			{
				using upgraded = new DatabaseSync(path);
				// Fails unless the FTS index holds exactly the tokens of the stored text.
				upgraded.exec("INSERT INTO message_search (message_search, rank) VALUES ('integrity-check', 1)");
				assert.equal(upgraded.prepare("SELECT text FROM messages WHERE entry = 3").get()?.text, latin);
			}
			db = new SearchDatabase(path, phase);
			const bookmark = db.bookmark(SESSION, MAIN)!;
			const added = { ...MESSAGE, entry: ids.entry(8), text: "新的分数" };
			const batch = { session: SESSION, conversation: MAIN, generation: bookmark.generation };
			db.index({ ...batch, after: bookmark.through, through: added.entry, messages: [added] });
			assert.deepEqual(new Set(found("分数").map(([entry]) => entry)), new Set([1, 8]));
			db.remove(SESSION);
			assert.deepEqual(found("分数"), []);
		});
	}

	it("indexes tool calls and tool results separately from prose, supports includeToolResults, and cleans them up on trim/remove", () => {
		const start = db.bookmark(SESSION, MAIN);
		assert.ok(start);
		const assistantEntry = ids.entry(3);
		const toolResultEntry = ids.entry(4);
		const laterToolEntry = ids.entry(5);
		const batch: Batch = {
			session: SESSION,
			conversation: MAIN,
			generation: start.generation,
			after: 0,
			through: laterToolEntry,
			messages: [
				{ entry: assistantEntry, role: "assistant", messageAt: epochOf(100), text: "Inspecting sharedtoken prose" },
			],
			toolMessages: [
				{
					entry: assistantEntry,
					role: "assistant",
					messageAt: epochOf(100),
					text: '[tool: read] {"path":"sharedtoken/argonly.ts"}',
				},
				{
					entry: toolResultEntry,
					role: "toolResult",
					messageAt: epochOf(101),
					text: "[toolResult: read, done]\nexport const resultonly = 42;",
				},
				{
					entry: laterToolEntry,
					role: "toolResult",
					messageAt: epochOf(102),
					text: "[toolResult: bash, failed]\ntailonly failure",
				},
			],
		};
		const saved = db.index(batch);
		assert.equal(saved?.through, laterToolEntry);

		// Default person search and default history search never return tool args or tool results.
		assert.deepEqual(db.matches({ ...PAGE, query: "argonly" }), []);
		assert.deepEqual(db.matches({ ...PAGE, query: "resultonly" }), []);
		assert.deepEqual(db.history({ session: SESSION, conversation: MAIN, query: "argonly", limit: 20 }).hits, []);
		assert.deepEqual(db.history({ session: SESSION, conversation: MAIN, query: "resultonly", limit: 20 }).hits, []);

		// Opt-in includeToolResults finds tool call args and tool results and deduplicates dual matches on the same entry.
		const argHits = db.history({
			session: SESSION,
			conversation: MAIN,
			query: "argonly",
			limit: 20,
			includeToolResults: true,
		});
		assert.deepEqual(
			argHits.hits.map(({ entry, role }) => [entry, role]),
			[[assistantEntry, "assistant"]],
		);
		const resultHits = db.history({
			session: SESSION,
			conversation: MAIN,
			query: "resultonly",
			limit: 20,
			includeToolResults: true,
		});
		assert.deepEqual(
			resultHits.hits.map(({ entry, role }) => [entry, role]),
			[[toolResultEntry, "toolResult"]],
		);
		const dedupHits = db.history({
			session: SESSION,
			conversation: MAIN,
			query: "sharedtoken",
			limit: 20,
			includeToolResults: true,
		});
		assert.deepEqual(
			dedupHits.hits.map(({ entry }) => entry),
			[assistantEntry],
			"an assistant entry matching in both prose and tool args appears once",
		);
		// Respects `before` bound for tool results too.
		assert.deepEqual(
			db.history({
				session: SESSION,
				conversation: MAIN,
				query: "tailonly",
				before: laterToolEntry,
				limit: 20,
				includeToolResults: true,
			}).hits,
			[],
		);

		// trim() discards tool_messages past the new cursor.
		assert.ok(db.trim({ session: SESSION, conversation: MAIN, bookmark: saved!, through: toolResultEntry }));
		assert.deepEqual(
			db.history({ session: SESSION, conversation: MAIN, query: "tailonly", limit: 20, includeToolResults: true })
				.hits,
			[],
		);
		assert.equal(
			db.history({ session: SESSION, conversation: MAIN, query: "resultonly", limit: 20, includeToolResults: true })
				.hits.length,
			1,
		);

		// remove() purges tool_messages too.
		db.remove(SESSION);
		assert.deepEqual(
			db.history({ session: SESSION, conversation: MAIN, query: "resultonly", limit: 20, includeToolResults: true })
				.hits,
			[],
		);
	});

	const fill = (
		session: Batch["session"],
		conversation: Batch["conversation"],
		messages: Batch["messages"],
		toolMessages: NonNullable<Batch["toolMessages"]> = [],
	) => {
		const start = db.bookmark(session, conversation);
		assert.ok(start);
		const through = Math.max(
			...messages.map((m) => m.entry),
			...toolMessages.map((t) => t.entry),
		) as Batch["through"];
		db.index({ session, conversation, generation: start.generation, after: 0, through, messages, toolMessages });
	};

	it("searches and reads across authorized sessions, unsplit CJK text, and respects around and includeToolResults", () => {
		fill(
			SESSION,
			MAIN,
			[
				{ entry: ids.entry(1), role: "user", messageAt: epochOf(10), text: "上下文压缩计划" },
				{ entry: ids.entry(2), role: "assistant", messageAt: epochOf(11), text: "Looking into it." },
				{ entry: ids.entry(4), role: "user", messageAt: epochOf(13), text: "After tool." },
			],
			[
				{ entry: ids.entry(2), role: "assistant", messageAt: epochOf(11), text: '[tool: read] {"path":"plan.md"}' },
				{
					entry: ids.entry(3),
					role: "toolResult",
					messageAt: epochOf(12),
					text: "[toolResult: read, done]\nsecret_tool_output",
				},
			],
		);
		fill(OTHER, BRANCH, [
			{ entry: ids.entry(7), role: "user", messageAt: epochOf(20), text: "上下文压缩 sibling hit" },
		]);

		assert.deepEqual(new Set(db.matchingHistorySessions({ query: "压缩" })), new Set([SESSION, OTHER]));
		assert.deepEqual(db.matchingHistorySessions({ query: "secret_tool_output" }), []);
		assert.deepEqual(db.matchingHistorySessions({ query: "secret_tool_output", includeToolResults: true }), [
			SESSION,
		]);

		const onlyOther = db.historyAcross({ sessions: [OTHER], query: "压缩", limit: 10 });
		assert.deepEqual(
			onlyOther.hits.map(({ session, conversation, entry }) => [session, conversation, entry]),
			[[OTHER, BRANCH, 7]],
		);

		// Reading prose entry with around=1 excludes toolResult by default, includes it when includeToolResults=true.
		const proseRead = db.historyRead({
			items: [{ session: SESSION, conversation: MAIN, entry: ids.entry(2) }],
			around: 1,
		});
		assert.deepEqual(proseRead.missing, []);
		assert.deepEqual(proseRead.entries, [
			{ session: SESSION, conversation: MAIN, entry: 1, role: "user", text: "上下文压缩计划" },
			{ session: SESSION, conversation: MAIN, entry: 2, role: "assistant", text: "Looking into it." },
			{ session: SESSION, conversation: MAIN, entry: 4, role: "user", text: "After tool." },
		]);

		const fullRead = db.historyRead({
			items: [{ session: SESSION, conversation: MAIN, entry: ids.entry(2) }],
			around: 1,
			includeToolResults: true,
		});
		assert.deepEqual(fullRead.entries, [
			{ session: SESSION, conversation: MAIN, entry: 1, role: "user", text: "上下文压缩计划" },
			{
				session: SESSION,
				conversation: MAIN,
				entry: 2,
				role: "assistant",
				text: 'Looking into it.\n[tool: read] {"path":"plan.md"}',
			},
			{
				session: SESSION,
				conversation: MAIN,
				entry: 3,
				role: "toolResult",
				text: "[toolResult: read, done]\nsecret_tool_output",
			},
		]);

		// Explicitly requesting a toolResult entry still returns it even without includeToolResults.
		const directTool = db.historyRead({
			items: [
				{ session: SESSION, conversation: MAIN, entry: ids.entry(3) },
				{ session: OTHER, conversation: BRANCH, entry: ids.entry(99) },
			],
		});
		assert.deepEqual(directTool.entries, [
			{
				session: SESSION,
				conversation: MAIN,
				entry: 3,
				role: "toolResult",
				text: "[toolResult: read, done]\nsecret_tool_output",
			},
		]);
		assert.deepEqual(directTool.missing, [{ session: OTHER, conversation: BRANCH, entry: 99 }]);
	});

	it("redacts tool arguments on call-only assistant entries unless includeToolResults is true", () => {
		fill(
			SESSION,
			MAIN,
			[{ entry: ids.entry(1), role: "user", messageAt: epochOf(10), text: "Run secret lookup" }],
			[
				{
					entry: ids.entry(2),
					role: "assistant",
					messageAt: epochOf(11),
					text: '[tool: read] {"path":"secret_arg_token"}\n[tool: bash] {"command":"echo hidden"}',
				},
			],
		);

		const withoutOptIn = db.historyRead({
			items: [{ session: SESSION, conversation: MAIN, entry: ids.entry(2) }],
		});
		assert.deepEqual(withoutOptIn.missing, []);
		assert.deepEqual(withoutOptIn.entries, [
			{ session: SESSION, conversation: MAIN, entry: 2, role: "assistant", text: "[tool: read]\n[tool: bash]" },
		]);
		assert.ok(!withoutOptIn.entries[0]?.text.includes("secret_arg_token"));

		const withOptIn = db.historyRead({
			items: [{ session: SESSION, conversation: MAIN, entry: ids.entry(2) }],
			includeToolResults: true,
		});
		assert.deepEqual(withOptIn.entries, [
			{
				session: SESSION,
				conversation: MAIN,
				entry: 2,
				role: "assistant",
				text: '[tool: read] {"path":"secret_arg_token"}\n[tool: bash] {"command":"echo hidden"}',
			},
		]);
	});

	it("bounds historyRead text server-side to budget and reports truncated", () => {
		fill(SESSION, MAIN, [
			{ entry: ids.entry(1), role: "user", messageAt: epochOf(10), text: "A".repeat(200) },
			{ entry: ids.entry(2), role: "assistant", messageAt: epochOf(11), text: "B".repeat(200) },
			{ entry: ids.entry(3), role: "user", messageAt: epochOf(12), text: "C".repeat(200) },
		]);

		// Budget fits entry 1 + overhead (~280 chars) but not entry 2.
		const multi = db.historyRead({
			items: [{ session: SESSION, conversation: MAIN, entry: ids.entry(2) }],
			around: 1,
			budget: 350,
		});
		assert.equal(multi.truncated, true);
		assert.equal(multi.entries.length, 1);
		assert.equal(multi.entries[0]?.entry, 1);
		assert.equal(multi.entries[0]?.text, "A".repeat(200));

		// Budget smaller than the first entry clips on a UTF-16 code-point boundary and marks truncated.
		fill(OTHER, MAIN, [{ entry: ids.entry(1), role: "user", messageAt: epochOf(20), text: "😀".repeat(60) }]);
		const clipped = db.historyRead({
			items: [{ session: OTHER, conversation: MAIN, entry: ids.entry(1) }],
			budget: 100,
		});
		assert.equal(clipped.truncated, true);
		assert.equal(clipped.entries.length, 1);
		assert.ok((clipped.entries[0]?.text.length ?? 0) < 100);
		assert.equal(clipped.entries[0]?.text.isWellFormed(), true);
	});

	for (const phase of ["startup", "running"] as const) {
		it(`upgrades a format 2 index in place at ${phase}, tracks toolThrough at 0 until backfilled, and preserves deletions`, () => {
			db.close();
			rmSync(path);
			{
				using old = new DatabaseSync(path);
				old.exec(FORMAT_2);
				old.prepare(
					"INSERT INTO messages (session, conversation, entry, role, messageAt, text) VALUES (?, ?, 1, 'user', 100, ?)",
				).run(SESSION, MAIN, "existing message");
				old.prepare("INSERT INTO cursors VALUES (?, ?, 5)").run(SESSION, MAIN);
				old.prepare("INSERT INTO deleted_sessions VALUES (?)").run(OTHER);
			}
			db = new SearchDatabase(path, phase);
			const upgraded = db.bookmark(SESSION, MAIN);
			assert.equal(upgraded?.through, 5);
			assert.equal(upgraded?.toolThrough, 0);
			assert.equal(db.bookmark(OTHER, MAIN), null);
			assert.equal(db.matches({ ...PAGE, query: "existing" }).length, 1);

			// Before backfill, prose history is indexed through 5 while includeToolResults reports indexedThrough 0.
			assert.equal(
				db.history({ session: SESSION, conversation: MAIN, query: "existing", limit: 10 }).indexedThrough,
				5,
			);
			assert.equal(
				db.history({
					session: SESSION,
					conversation: MAIN,
					query: "existing",
					limit: 10,
					includeToolResults: true,
				}).indexedThrough,
				0,
			);

			// A normal forward batch advances through without falsely claiming pre-upgrade entries 1..5 were backfilled.
			const afterForward = db.index({
				session: SESSION,
				conversation: MAIN,
				generation: upgraded!.generation,
				after: upgraded!.through,
				through: ids.entry(6),
				messages: [],
				toolMessages: [
					{
						entry: ids.entry(6),
						role: "toolResult",
						messageAt: epochOf(200),
						text: "[toolResult: bash, done]\nupgraded_tool_hit",
					},
				],
			});
			assert.equal(afterForward?.through, 6);
			assert.equal(afterForward?.toolThrough, 0);

			// Unified range scan from toolThrough (0) through 6 backfills pre-upgrade tool entries without duplicating entry 6.
			const afterBackfill = db.index({
				session: SESSION,
				conversation: MAIN,
				generation: afterForward!.generation,
				after: 0,
				through: ids.entry(6),
				messages: [],
				toolMessages: [
					{
						entry: ids.entry(2),
						role: "assistant",
						messageAt: epochOf(110),
						text: '[tool: read] {"path":"pre_upgrade_arg.ts"}',
					},
					{
						entry: ids.entry(3),
						role: "toolResult",
						messageAt: epochOf(120),
						text: "[toolResult: read, done]\npre_upgrade_result",
					},
					{
						entry: ids.entry(6),
						role: "toolResult",
						messageAt: epochOf(200),
						text: "[toolResult: bash, done]\nupgraded_tool_hit",
					},
				],
			});
			assert.equal(afterBackfill?.through, 6);
			assert.equal(afterBackfill?.toolThrough, undefined);

			const preHit = db.history({
				session: SESSION,
				conversation: MAIN,
				query: "pre_upgrade_result",
				limit: 10,
				includeToolResults: true,
			});
			assert.equal(preHit.indexedThrough, 6);
			assert.equal(preHit.hits.length, 1);
			assert.equal(preHit.hits[0]?.entry, 3);

			const postHit = db.history({
				session: SESSION,
				conversation: MAIN,
				query: "upgraded_tool_hit",
				limit: 10,
				includeToolResults: true,
			});
			assert.equal(postHit.hits.length, 1);
			assert.equal(postHit.hits[0]?.entry, 6);
		});
	}

	it("leaves an incompatible index unchanged when opened after startup", () => {
		db.close();
		{
			using old = new DatabaseSync(path);
			old.exec("PRAGMA user_version = 0");
		}
		assert.throws(() => new SearchDatabase(path, "running"), /restart the server to rebuild it/);
		using unchanged = new DatabaseSync(path, { readOnly: true });
		assert.equal(unchanged.prepare("PRAGMA user_version").get()?.user_version, 0);
	});
});

/** The schema as format 1 wrote it. Frozen: it stands for the indexes people have. */
const FORMAT_1 = `
	CREATE TABLE messages (
		rowid INTEGER PRIMARY KEY, session TEXT NOT NULL, conversation TEXT NOT NULL, entry INTEGER NOT NULL,
		role TEXT NOT NULL, messageAt INTEGER NOT NULL, text TEXT NOT NULL,
		UNIQUE (session, entry)
	) STRICT;
	CREATE TABLE cursors (
		session TEXT NOT NULL, conversation TEXT NOT NULL, through INTEGER NOT NULL,
		PRIMARY KEY (session, conversation)
	) STRICT;
	CREATE TABLE deleted_sessions (session TEXT PRIMARY KEY) STRICT;
	CREATE VIRTUAL TABLE message_search USING fts5(text, content='messages', content_rowid='rowid');
	CREATE TRIGGER messages_insert AFTER INSERT ON messages BEGIN
		INSERT INTO message_search (rowid, text) VALUES (new.rowid, new.text);
	END;
	CREATE TRIGGER messages_delete AFTER DELETE ON messages BEGIN
		INSERT INTO message_search (message_search, rowid, text) VALUES ('delete', old.rowid, old.text);
	END;
	PRAGMA user_version = 1;
`;

/** The schema as format 2 wrote it (split CJK, no tool_messages table). Frozen for upgrade tests. */
const FORMAT_2 = `
	CREATE TABLE messages (
		rowid INTEGER PRIMARY KEY, session TEXT NOT NULL, conversation TEXT NOT NULL, entry INTEGER NOT NULL,
		role TEXT NOT NULL, messageAt INTEGER NOT NULL, text TEXT NOT NULL,
		UNIQUE (session, entry)
	) STRICT;
	CREATE TABLE cursors (
		session TEXT NOT NULL, conversation TEXT NOT NULL, through INTEGER NOT NULL,
		PRIMARY KEY (session, conversation)
	) STRICT;
	CREATE TABLE deleted_sessions (session TEXT PRIMARY KEY) STRICT;
	CREATE VIRTUAL TABLE message_search USING fts5(text, content='messages', content_rowid='rowid');
	CREATE TRIGGER messages_insert AFTER INSERT ON messages BEGIN
		INSERT INTO message_search (rowid, text) VALUES (new.rowid, new.text);
	END;
	CREATE TRIGGER messages_delete AFTER DELETE ON messages BEGIN
		INSERT INTO message_search (message_search, rowid, text) VALUES ('delete', old.rowid, old.text);
	END;
	PRAGMA user_version = 2;
`;
