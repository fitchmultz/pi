// The transcript's rows (`rows.ts`, pure; ERNDL-1267 test 5): every row kind from a fixture transcript; a run of
// calls and every answer's thinking between two texts one activity row, keyed after the row before it, its steps never
// rows of their own; an answer of only thinking its run's, reported as its answer; an append leaves every earlier row the
// same object; a page loaded before keeps every later row's object; the live tail keyed as its committed rows (the
// answer, the run's line, a compaction's marker, which carries its task), kept while its rows stay the same; an input
// entry (`pi.harness.input`) a user row as `pi.user` is; results for the reader after the answer or in place; each
// detail level's rows.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TaskId } from "@earendil-works/pi-durable";
import { SilentTurnEntry, STAY_SILENT_TOOL_NAME } from "@earendil-works/pi-roam/v1";
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { EntryRecord, TranscriptItem } from "@earendil-works/pi-roam/v1/web";
import { CODEMODE_TOOL, type Standalone } from "../cards.ts";
import type { NestedCall } from "../contract.web.ts";
import { RowIndex } from "../list/row-index.ts";
import { RowCache } from "../row-cache.ts";
import {
	activityTarget,
	afterKey,
	anchoredEntry,
	answerKey,
	CallCache,
	CommittedRowState,
	committedRows,
	failureDetail,
	goingIndex,
	goingRow,
	orderLiveRows,
	type ResultPlacement,
	type Row,
	type RunHeadRow,
	rowHasEntry,
	SUBAGENT_SPAWN_TOOL,
	scrollAnchor,
	scrollAnchorAlias,
	type TailRow,
	tailRows,
	withRunHeads,
	withStoppedRun,
} from "../rows.ts";
import { spawnTile } from "../swarm-summary.ts";

let id = 0;
const entry = (kind: string, model?: object, data?: object, byTaskId?: TaskId): TranscriptItem => ({
	kind: "entry",
	entry: {
		id: ++id,
		conversationId: 1,
		kind,
		...(model ? { model: [model] } : {}),
		...(data ? { data } : {}),
		...(byTaskId === undefined ? {} : { byTaskId }),
	} as EntryRecord,
});
const user = (text: string) => entry("pi.user", { role: "user", content: text, timestamp: id });
const assistant = (content: object[], stopReason = "stop") =>
	entry("pi.assistant", { role: "assistant", content, stopReason, timestamp: 1000 + id });
const call = (callId: string, name = "bash") => ({ type: "toolCall", id: callId, name, arguments: { command: "ls" } });
const result = (callId: string, toolName = "bash", isError = false) =>
	entry("pi.tool-result", {
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text: "ok" }],
		isError,
	});

/** A fixture: a question, a note with two calls, a step of thinking with a third, the answer, markers, another kind. */
function fixture(): TranscriptItem[] {
	id = 0;
	return [
		{ kind: "earlier" },
		user("fix the build"),
		assistant([{ type: "text", text: "Looking." }, call("c1"), call("c2", "read")], "toolUse"),
		result("c1"),
		result("c2"),
		assistant([{ type: "thinking", thinking: "hmm" }, call("c3")], "toolUse"),
		result("c3"),
		assistant([{ type: "text", text: "Fixed." }]),
		entry("pi.system", { role: "system", content: "" }),
		entry("pi.compaction", undefined, { reason: "threshold" }),
		entry("pi.reset"),
		entry("chat.peer-message", undefined, { from: "Leo" }),
		assistant([{ type: "text", text: "partial" }], "aborted"),
	];
}

/** No standalone tools. */
const NONE: Standalone = new Map();

/** No call makes a result for the reader. */
const NO_RESULTS: ResultPlacement = { of: () => false, nested: () => [] };

const kinds = (rows: readonly Row[]) => rows.map((row) => row.kind);

describe("committed rows", () => {
	it("keeps a reply calling only refused stay_silent under Steps", () => {
		const ask = user("Start the job");
		const reply = assistant(
			[{ type: "text", text: "I'm starting it." }, call("quiet", STAY_SILENT_TOOL_NAME)],
			"toolUse",
		);
		for (const receipts of [[], [result("quiet", STAY_SILENT_TOOL_NAME, true)]]) {
			const rows = committedRows([ask, reply, ...receipts], new RowCache(), new CallCache(), NONE, NO_RESULTS, 1);
			assert.deepEqual(kinds(rows), ["edge", "user", "activity"]);
			assert.equal(rows.find((row) => row.kind === "activity")?.steps[0]?.kind, "note");
		}
	});

	it("shows the reply of a successfully settled silent batch outside Steps", () => {
		const ask = user("Start the job");
		const reply = assistant(
			[{ type: "text", text: "I started the job." }, call("start"), call("quiet", STAY_SILENT_TOOL_NAME)],
			"toolUse",
		);
		const quiet = result("quiet", STAY_SILENT_TOOL_NAME);
		assert.ok(reply.kind === "entry");
		const successful = [ask, reply, result("start"), quiet];
		for (const detail of [1, 2] as const) {
			const cache = new RowCache<Row>();
			const calls = new CallCache();
			const before = committedRows(successful, cache, calls, NONE, NO_RESULTS, detail);
			assert.equal(before.find((row) => row.kind === "answer")?.final, detail === 2 ? false : undefined);
			const settled = committedRows(
				[...successful, entry(SilentTurnEntry.kind, undefined, { reply: reply.entry.id })],
				cache,
				calls,
				NONE,
				NO_RESULTS,
				detail,
			);
			assert.deepEqual(kinds(settled), ["edge", "user", "answer", "activity"]);
			assert.equal(settled.find((row) => row.kind === "answer")?.final, true);
			assert.deepEqual(
				withRunHeads(settled, new RowCache<RunHeadRow>()).map((row) => row.kind),
				["edge", "user", "run-head", "answer", "activity"],
			);
			const steps = settled.find((row) => row.kind === "activity")?.steps;
			assert.deepEqual(
				steps?.map((step) => (step.kind === "call" ? step.call.toolCall : step.kind)),
				["start"],
			);
		}

		const vetoed = [ask, reply, result("start", "bash", true), quiet];
		const ordinary = [
			ask,
			assistant([{ type: "text", text: "I started the job." }, call("start")], "toolUse"),
			result("start"),
		];
		const continued = [...successful, assistant([{ type: "text", text: "The job is done." }])];
		for (const items of [vetoed, ordinary, continued]) {
			const rows = committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 1);
			assert.equal(rows.filter((row) => row.kind === "answer").length, items === continued ? 1 : 0);
			assert.equal(rows.find((row) => row.kind === "activity")?.steps[0]?.kind, "note");
		}
	});

	it("promotes the nominated earlier reply and keeps the later Steps in the same run", () => {
		const reply = assistant([{ type: "text", text: "I started the job." }, call("start")], "toolUse");
		assert.ok(reply.kind === "entry");
		const items = [
			user("Start the job"),
			reply,
			result("start"),
			assistant([call("check")], "toolUse"),
			result("check"),
			assistant([call("quiet", STAY_SILENT_TOOL_NAME)], "toolUse"),
			result("quiet", STAY_SILENT_TOOL_NAME),
		];
		assert.deepEqual(kinds(committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 1)), [
			"edge",
			"user",
			"activity",
		]);
		const rows = committedRows(
			[
				...items,
				entry(SilentTurnEntry.kind, undefined, { reply: reply.entry.id }),
				user("Another job finished"),
				assistant([call("again", STAY_SILENT_TOOL_NAME)], "toolUse"),
				result("again", STAY_SILENT_TOOL_NAME),
				entry(SilentTurnEntry.kind, undefined, { reply: null }),
			],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			1,
		);
		assert.deepEqual(kinds(rows), ["edge", "user", "answer", "activity", "user"]);
		assert.deepEqual(
			rows.flatMap((row) => (row.kind === "answer" ? [row.entry.id] : [])),
			[reply.entry.id],
		);
		const steps = rows.find((row) => row.kind === "activity")?.steps;
		assert.deepEqual(
			steps?.flatMap((step) => (step.kind === "call" ? [step.call.toolCall] : [])),
			["start", "check"],
		);
		assert.equal(withRunHeads(rows, new RowCache<RunHeadRow>()).filter((row) => row.kind === "run-head").length, 1);
	});

	it("omits stay_silent from the assistant steps and from result-only history", () => {
		const hidden = entry("pi.tool-result", {
			role: "toolResult",
			toolCallId: "quiet",
			toolName: STAY_SILENT_TOOL_NAME,
		});
		const answer = assistant([call("quiet", STAY_SILENT_TOOL_NAME), call("shown")], "toolUse");
		const rows = committedRows(
			[user("go"), answer, hidden, result("shown")],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			4,
		);
		assert.deepEqual(
			rows.flatMap((row) => (row.kind === "step" ? [row.call.toolCall] : [])),
			["shown"],
		);
		assert.deepEqual(kinds(committedRows([hidden], new RowCache(), new CallCache(), NONE, NO_RESULTS, 4)), ["edge"]);
	});

	it("keeps the same Question row as its issuing nested call pages into view at any detail", () => {
		const script = assistant([call("script", CODEMODE_TOOL)], "toolUse");
		const scriptResult = entry("pi.tool-result", {
			toolCallId: "script",
			details: {
				calls: [
					{ id: 1, name: "ask" },
					{ id: 2, name: "other" },
				],
			},
		});
		const later = assistant([call("separate")], "toolUse");
		const question = entry("pi.things.request", undefined, { request: "question", toolCall: "script/c1" });
		const cache = new RowCache<Row>();
		const calls = new CallCache();
		const tail = committedRows([later, question], cache, calls, NONE, NO_RESULTS, 2);
		assert.deepEqual(kinds(tail), ["edge", "activity", "entry"]);
		const card = tail.at(-1)!;
		const loaded = [script, scriptResult, later, question];
		const collapsed = committedRows(loaded, cache, calls, NONE, NO_RESULTS, 2);
		assert.deepEqual(kinds(collapsed), ["edge", "activity", "entry"]);
		assert.equal(collapsed.at(-1), card);
		const expanded = committedRows(loaded, cache, calls, NONE, NO_RESULTS, 4);
		assert.deepEqual(kinds(expanded), ["edge", "step", "entry", "step"]);
		assert.equal(expanded[2], card);
		assert.equal(expanded[1]?.kind === "step" && expanded[1].call.toolCall, "script");
	});

	it("keeps a committed answer's scroll anchor when an older answer has the same timestamp", () => {
		const answer = (text: string) =>
			entry("pi.assistant", {
				role: "assistant",
				timestamp: 700,
				stopReason: "stop",
				content: [{ type: "text", text }],
			});
		const older = answer("Older answer");
		const held = answer("Already visible answer");
		assert.ok(held.kind === "entry");
		const rows = new RowCache<Row>();
		const calls = new CallCache();
		const layout = (items: TranscriptItem[]) => {
			const drawn = committedRows(items, rows, calls, NONE, NO_RESULTS, 1);
			return new RowIndex(
				drawn,
				(at) => scrollAnchor(drawn[at]!),
				(at) => scrollAnchorAlias(drawn[at]!),
			);
		};
		const id = `entry:${held.entry.id}`;
		const streaming: TailRow = { kind: "streaming", key: answerKey({ timestamp: 700 }), alone: undefined };
		const saved = scrollAnchor(streaming);
		const afterCommit = layout([held]);
		assert.ok(afterCommit.of(id) !== undefined);
		assert.equal(afterCommit.of(saved), afterCommit.of(id), "the streaming anchor names the committed row");
		const afterPaging = layout([older, held]);
		assert.ok(afterPaging.of(id) !== undefined, "the committed anchor still resolves after paging");
		assert.equal(afterPaging.of(saved), undefined, "a shared timestamp cannot select either committed answer");
	});

	it("shows the exact answer's text when it would be grouped under Steps", () => {
		const note = assistant([{ type: "text", text: "Looking." }, call("seek")], "toolUse");
		assert.ok(note.kind === "entry");
		const items = [user("Check this"), note, result("seek"), assistant([{ type: "text", text: "Done." }])];
		const usual = committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 1);
		assert.ok(!usual.some((row) => row.kind === "answer" && row.entry.id === note.entry.id));
		const revealed = committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 1, note.entry.id);
		assert.ok(revealed.some((row) => row.kind === "answer" && row.entry.id === note.entry.id));
		assert.ok(revealed.some((row) => row.kind === "activity" && row.steps.some((step) => step.kind === "call")));
	});

	it("draws an input entry as a user row, as Durable's own pi.user", () => {
		id = 0;
		const author = { kind: "person", person: "p1", name: "Ann" };
		const input = entry(
			INPUT_ENTRY,
			{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
			{ author },
		);
		const rows = committedRows([input, user("continue")], new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
		assert.deepEqual(kinds(rows), ["edge", "user", "user"], "an input entry is a user row");
	});

	it("draws every row kind; a turn's calls are one activity row, its steps no rows of their own", () => {
		const items = fixture();
		const cache = new RowCache<Row>();
		const calls = new CallCache();
		const rows = committedRows(items, cache, calls, NONE, NO_RESULTS, 2);
		assert.deepEqual(kinds(rows), [
			"edge",
			"user",
			"answer",
			"activity",
			"answer",
			"marker",
			"marker",
			"entry",
			"answer",
			"marker",
		]);
		const activity = rows[3] as Extract<Row, { kind: "activity" }>;
		assert.deepEqual(
			activity.steps.map((step) =>
				step.kind === "call" ? [step.call.toolCall, step.call.result !== undefined] : ["thought"],
			),
			[["c1", true], ["c2", true], ["thought"], ["c3", true]],
		);
		assert.equal(activity.key, `act:${rows[2]!.key}`, "keyed after the row before it");
		assert.equal((rows[2] as Extract<Row, { kind: "answer" }>).final, false, "a note between steps");
		assert.equal((rows[4] as Extract<Row, { kind: "answer" }>).final, true);
		assert.deepEqual(
			rows.filter((row) => row.kind === "marker").map((row) => (row as Extract<Row, { kind: "marker" }>).marks),
			["compacted", "reset", "interrupted"],
		);
		assert.equal((rows[0] as Extract<Row, { kind: "edge" }>).more, true);
	});

	it("groups model errors by durable task across partial text and does not merge a new task", () => {
		const failure = (task: number, timestamp: number, errorMessage: string, text?: string) =>
			entry(
				"pi.assistant",
				{
					role: "assistant",
					content: text === undefined ? [] : [{ type: "text", text }],
					stopReason: "error",
					timestamp,
					errorMessage,
				},
				undefined,
				task as TaskId,
			);
		const items = [user("Start"), failure(9, 1001, "First problem", "Partial answer")];
		const state = new CommittedRowState();
		const cache = new RowCache<Row>();
		const calls = new CallCache();
		const build = () => committedRows(items, cache, calls, NONE, NO_RESULTS, 2, undefined, undefined, state);
		const before = build();
		items.push(failure(9, 1002, "Second problem"), failure(10, 1003, "Different task"));
		const after = build();
		const groups = after.filter((row) => row.kind === "failed");
		assert.deepEqual(
			groups.map((row) => [...(row.earlier ?? []), row.entry].map(failureDetail)),
			[["First problem", "Second problem"], ["Different task"]],
		);
		assert.equal(
			after.find((row) => row.kind === "answer"),
			before.find((row) => row.kind === "answer"),
		);
	});

	it("an append leaves every earlier row the same object; a page loaded before keeps every later row", () => {
		const items = fixture();
		const cache = new RowCache<Row>();
		const calls = new CallCache();
		const before = committedRows(items, cache, calls, NONE, NO_RESULTS, 2);
		const after = committedRows([...items, user("thanks")], cache, calls, NONE, NO_RESULTS, 2);
		assert.equal(after.length, before.length + 1);
		for (const [index, row] of before.entries()) assert.equal(after[index], row, `row ${row.key} kept`);
		const earlier = [{ kind: "earlier" } as const, user("an older one"), ...items.slice(1)];
		const paged = committedRows(earlier, cache, calls, NONE, NO_RESULTS, 2);
		for (const row of before.slice(1)) assert.ok(paged.includes(row), `row ${row.key} kept after a page`);
	});

	it("a run's row changes when a result arrives, its other calls stay the same objects", () => {
		id = 0;
		const start: TranscriptItem[] = [user("go"), assistant([call("x1"), call("x2")], "toolUse"), result("x1")];
		const cache = new RowCache<Row>();
		const calls = new CallCache();
		const first = committedRows(start, cache, calls, NONE, NO_RESULTS, 2);
		const next = committedRows([...start, result("x2")], cache, calls, NONE, NO_RESULTS, 2);
		assert.equal(next[1], first[1], "the user row");
		assert.notEqual(next[2], first[2], "the activity row (a result arrived)");
		const callsOf = (row: Row | undefined) =>
			(row as Extract<Row, { kind: "activity" }>).steps.map((step) => (step.kind === "call" ? step.call : step));
		assert.equal(callsOf(next[2])[0], callsOf(first[2])[0], "x1's call");
		assert.notEqual(callsOf(next[2])[1], callsOf(first[2])[1], "x2's call");
	});
});

describe("a result whose call isn't loaded", () => {
	// Astra, round 1 (must 7) and Opus S6: a result above the window's calls drew nothing.
	it("is a call of its own, replaced (not doubled) once a page brings its call", () => {
		id = 0;
		const earlier = assistant([call("o1")], "toolUse");
		const items: TranscriptItem[] = [{ kind: "earlier" }, result("o1"), user("thanks")];
		const cache = new RowCache<Row>();
		const calls = new CallCache();
		const rows = committedRows(items, cache, calls, NONE, NO_RESULTS, 2);
		assert.deepEqual(kinds(rows), ["edge", "activity", "user"]);
		const callOf = (row: Row | undefined) => {
			const step = (row as Extract<Row, { kind: "activity" }>).steps[0]!;
			assert.equal(step.kind, "call");
			return step.call;
		};
		const orphan = callOf(rows[1]);
		assert.deepEqual([orphan.toolCall, orphan.name, orphan.result !== undefined], ["o1", "bash", true]);
		const paged = committedRows([earlier, ...items.slice(1)], cache, calls, NONE, NO_RESULTS, 2);
		assert.deepEqual(kinds(paged), ["edge", "activity", "user"]);
		assert.deepEqual(callOf(paged[1]).args, { command: "ls" });
	});
});

describe("standalone tools' calls", () => {
	const OPEN = "pi__things__workspace__open";
	const SHOWN: Standalone = new Map([[OPEN, true]]);
	const anna = { kind: "person", person: "p1", name: "Anna" };
	const input = (author: object) =>
		entry(INPUT_ENTRY, { role: "user", content: [{ type: "text", text: "go" }], timestamp: id }, { author });
	const script = (callId: string, calls: readonly object[]) =>
		entry("pi.tool-result", {
			role: "toolResult",
			toolCallId: callId,
			toolName: "codemode",
			content: [{ type: "text", text: "ok" }],
			details: { calls },
			isError: false,
		});
	const listed = (n: number, name: string) => ({ id: n, name, args: "{}", status: "ok" });

	it("puts a settled script's calls of one right after the script, ending its activity", () => {
		id = 0;
		const items: TranscriptItem[] = [
			input(anna),
			assistant([call("s1", "codemode"), call("c2")], "toolUse"),
			script("s1", [listed(1, "bash"), listed(2, OPEN)]),
			result("c2"),
			assistant([call("c3")], "toolUse"),
			result("c3"),
		];
		const rows = committedRows(items, new RowCache(), new CallCache(), SHOWN, NO_RESULTS, 2);
		assert.deepEqual(
			rows.map((row) => row.key),
			["edge", "e:1", "act:e:1", "n:s1/c2", "act:n:s1/c2"],
		);
		const nested = rows[3] as Extract<Row, { kind: "nested" }>;
		assert.deepEqual([nested.call.toolCall, nested.toolCall], ["s1", "s1/c2"]);
		// Without the tool standalone: one activity, as before.
		assert.deepEqual(kinds(committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 2)), [
			"edge",
			"user",
			"activity",
		]);
	});

	it("gives a top-level call of one a row of its own outside the activity", () => {
		id = 0;
		const items: TranscriptItem[] = [
			input(anna),
			assistant([call("c1"), call("o1", OPEN), call("c2")], "toolUse"),
			result("c1"),
			result("o1"),
			result("c2"),
		];
		assert.deepEqual(
			committedRows(items, new RowCache(), new CallCache(), SHOWN, NO_RESULTS, 2).map((row) => row.key),
			["edge", "e:1", "act:e:1", "c:o1", "act:c:o1"],
		);
	});

	it("resolves a standalone call row's run and step in the steps view", () => {
		id = 0;
		const items: TranscriptItem[] = [input(anna), assistant([call("o1", OPEN)], "toolUse"), result("o1")];
		const rows = committedRows(items, new RowCache(), new CallCache(), SHOWN, NO_RESULTS, 2);
		const run = activityTarget(rows, "o1", undefined);
		assert.equal(run?.kind, "run");
		assert.equal(run?.step, "o1");
		assert.equal(run?.row.key, "c:o1");
		assert.equal(run?.row.steps.length, 1);
		assert.equal(run?.row.steps[0]?.kind, "call");
		const opened = activityTarget(rows, "o1", "o1");
		assert.equal(opened?.kind, "step");
		assert.equal(opened?.step, "o1");
		assert.equal(activityTarget(rows, "o1", "other")?.kind, "run");
	});

	it("shows a running script's calls of one in the live tail, keyed as their settled rows", () => {
		const slices = {
			answer: undefined,
			busy: true,
			failure: undefined,
			compactions: undefined,
			queued: [],
			nested: new Map([
				[
					"s1",
					[
						{ callId: "s1/c1", name: "bash", parentCallId: "s1" },
						{ callId: "s1/c2", name: OPEN, parentCallId: "s1" },
					] as never,
				],
			]),
		};
		assert.deepEqual(
			tailRows(slices, new Set(), RAN, SHOWN, 2, []).map((row) => row.key),
			["n:s1/c2"],
		);
		assert.deepEqual(tailRows(slices, new Set(["n:s1/c2"]), RAN, SHOWN, 2, []), []);
		assert.deepEqual(tailRows(slices, new Set(), RAN, NONE, 2, []), []);
	});
});

describe("the live tail", () => {
	const slices = (answer: object | undefined, more: object = {}) => ({
		answer: answer as never,
		busy: true,
		failure: undefined,
		compactions: undefined,
		queued: [],
		nested: new Map(),
		...more,
	});
	const keys = (rows: readonly { readonly key: string }[]) => rows.map((row) => row.key);
	const streaming = (content: object[], timestamp = 5) => ({ role: "assistant", content, timestamp });

	it("keys the streaming answer as its committed answer will be; the same rows keep the array", () => {
		const answer = streaming([{ type: "text", text: "Hi" }]);
		const queued = { queued: [{ id: 3, mode: "followUp" as const }] };
		const first = tailRows(slices(answer, queued), new Set(), ASKED, NONE, 2, []);
		assert.deepEqual(
			keys(first),
			[answerKey({ timestamp: 5 }), "q:3"],
			"an answer that begins with words has no line",
		);
		assert.equal(tailRows(slices(answer, queued), new Set(), ASKED, NONE, 2, first), first);
		assert.deepEqual(
			keys(tailRows(slices(answer, queued), new Set([answerKey({ timestamp: 5 })]), ASKED, NONE, 2, first)),
			["q:3"],
		);
		const failed = { taskId: 9, inputs: [], reason: "model_error" } as never;
		assert.deepEqual(
			tailRows(slices(undefined, { busy: false, failure: failed }), new Set(), ASKED, NONE, 2, []).map(
				(row) => row.kind,
			),
			["run-failed"],
		);
	});

	it("does not repeat a model error the trailing failed answer already reports", () => {
		const failedRow = {
			kind: "failed",
			key: "f:9",
			entry: { byTaskId: 9, model: [{ errorMessage: "the provider said no" }] },
		} as unknown as Row;
		const failure = {
			taskId: 9,
			inputs: [],
			reason: "model_error",
			detail: "the provider said no",
		};
		assert.deepEqual(
			keys(tailRows(slices(undefined, { busy: false, failure }), new Set(), failedRow, NONE, 2, [])),
			[],
			"already shown by the failed answer",
		);
		assert.deepEqual(
			keys(tailRows(slices(undefined, { busy: false, failure }), new Set(), ASKED, NONE, 2, [])),
			["rf:9"],
			"no failed answer yet",
		);
		const other = { ...failure, taskId: 10 };
		assert.deepEqual(
			keys(tailRows(slices(undefined, { busy: false, failure: other }), new Set(), failedRow, NONE, 2, [])),
			["rf:10"],
			"the same diagnostic from another task is still reported",
		);
	});

	it("shows the authoritative retry signal rather than guessing from a cut-off answer", () => {
		const retry = { from: 4, at: 6, error: "The host stopped while the model was answering" };
		assert.deepEqual(tailRows(slices(undefined, { retry }), new Set(), STOPPED, NONE, 2, []), [
			{ kind: "retrying", key: "retrying", detail: retry.error },
		]);
	});

	it("keeps the stopped task's marker in place after a chat-only message", () => {
		const taskId = 9 as TaskId;
		const partial = (text: string, task: TaskId) =>
			entry(
				"pi.assistant",
				{ role: "assistant", content: [{ type: "text", text }], stopReason: "aborted", timestamp: 1000 + id },
				undefined,
				task,
			);
		const items = [
			user("Earlier run"),
			partial("Interrupted by restart", 8 as TaskId),
			user("New run"),
			partial("Partial answer", taskId),
			entry(ChatEntry.kind, undefined, {
				author: { kind: "person", person: "p-1", name: "Anna" },
				said: "Just for the people",
			}),
		];
		const committed = committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
		const rows = withStoppedRun(committed, taskId);
		assert.deepEqual(keys(rows), keys(committed), "no duplicate marker or move past chat");
		assert.deepEqual(
			rows.flatMap((row) => (row.kind === "marker" ? [row.marks] : [])),
			["interrupted", "stopped"],
		);
		assert.equal(rows.at(-1)?.kind, "user");
		assert.equal(withStoppedRun(committed, undefined), committed, "no known Stop once the live outcome is cleared");
		assert.deepEqual(
			keys(withStoppedRun([ASKED], taskId)),
			[ASKED.key, "stop:task:9"],
			"a Stop before the first token still has a marker",
		);
	});

	it("orders queued messages above active working lines and run-failed notices (TUI parity)", () => {
		const line = afterKey("act", ASKED.key);
		const queued = { queued: [{ id: 3, mode: "followUp" as const }] };
		// Waiting before any streaming words: queued renders above working.
		assert.deepEqual(
			keys(tailRows(slices(undefined, queued), new Set(), ASKED, NONE, 2, [])),
			["q:3", line],
			"queued above active waiting line",
		);
		// Streaming thinking (no words yet): queued renders above working.
		const thinking = streaming([{ type: "thinking", thinking: "hmm" }]);
		assert.deepEqual(
			keys(tailRows(slices(thinking, queued), new Set(), ASKED, NONE, 2, [])),
			["q:3", line],
			"queued above active thinking line",
		);
		// Streaming thinking + words + tool call: settled pre-text line -> streaming words -> queued -> after-text working.
		const both = streaming([
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: "Looking." },
			{ type: "toolCall", id: "c9", name: "bash", arguments: {} },
		]);
		const bothRows = tailRows(slices(both, queued), new Set(), ASKED, NONE, 2, []);
		assert.deepEqual(
			keys(bothRows),
			[line, answerKey({ timestamp: 5 }), "q:3", afterKey("act", answerKey({ timestamp: 5 }))],
			"pre-text answered line -> streaming -> queued -> after-text working",
		);
		assert.equal((bothRows[0] as Extract<TailRow, { kind: "working" }>).state, "answered");
		assert.equal((bothRows[3] as Extract<TailRow, { kind: "working" }>).after, true);
		assert.equal((bothRows[3] as Extract<TailRow, { kind: "working" }>).state, "going");
		// Idle with a run failure: queued renders above run-failed.
		const failed = { taskId: 9, inputs: [], reason: "model_error" } as never;
		assert.deepEqual(
			keys(tailRows(slices(undefined, { busy: false, failure: failed, ...queued }), new Set(), ASKED, NONE, 2, [])),
			["q:3", "rf:9"],
			"queued above run-failed",
		);
		// Committed active (going) activity row also stays below queued messages with zero jump on commit.
		const committed = [ASKED, RAN];
		const active = goingRow(RAN, true, false);
		const queuedTail: readonly TailRow[] = [{ kind: "queued", key: "q:3", item: 3 }];
		assert.deepEqual(
			keys(orderLiveRows(committed, 1, active, queuedTail)),
			[ASKED.key, "q:3", RAN.key],
			"queued renders above committed going activity row",
		);
		// Once words begin streaming, the answered activity row stays above streaming -> queued.
		const answered = goingRow(RAN, true, true);
		const streamTail: readonly TailRow[] = [
			{ kind: "streaming", key: answerKey({ timestamp: 5 }), alone: undefined },
			{ kind: "queued", key: "q:3", item: 3 },
		];
		assert.deepEqual(
			keys(orderLiveRows(committed, 1, answered, streamTail)),
			[ASKED.key, RAN.key, answerKey({ timestamp: 5 }), "q:3"],
			"answered activity stays above streaming and queued",
		);
	});

	it("keeps every other queued row's object when one is taken back", () => {
		const queued = Array.from({ length: 20 }, (_, id) => ({ id, mode: "followUp" as const }));
		const first = tailRows(slices(undefined, { busy: false, queued }), new Set(), ASKED, NONE, 2, []);
		const next = tailRows(
			slices(undefined, { busy: false, queued: queued.slice(0, -1) }),
			new Set(),
			ASKED,
			NONE,
			2,
			first,
		);
		assert.equal(next.length, 19);
		assert.ok(
			next.every((row, at) => row === first[at]),
			"each row the same object: its memo row renders not",
		);
	});

	it("stands for the run with a line keyed as its activity will be, until a committed activity does", () => {
		const line = afterKey("act", ASKED.key);
		assert.deepEqual(
			keys(tailRows(slices(undefined), new Set(), ASKED, NONE, 2, [])),
			[line],
			"before the first token",
		);
		// A thought is the line's: the answer's row comes with its first words.
		const thinking = streaming([{ type: "thinking", thinking: "hmm" }]);
		assert.deepEqual(keys(tailRows(slices(thinking), new Set(), ASKED, NONE, 2, [])), [line]);
		assert.deepEqual(keys(tailRows(slices(thinking), new Set(), RAN, NONE, 2, [])), []);
		assert.deepEqual(keys(tailRows(slices(undefined, { busy: false }), new Set(), ASKED, NONE, 2, [])), [], "idle");
		// A final answer or a stop ends the run, also in the frame before the busy slice says so.
		for (const last of [FINAL, STOPPED])
			assert.deepEqual(keys(tailRows(slices(undefined), new Set(), last, NONE, 2, [])), [], last.key);
	});

	it("draws the streaming answer once its words show; until then the run's line stands for the run", () => {
		const line = afterKey("act", ASKED.key);
		const key = answerKey({ timestamp: 5 });
		const tail = (text: string, previous: readonly TailRow[] = []) =>
			tailRows(slices(streaming([{ type: "text", text }])), new Set(), ASKED, NONE, 2, previous);
		for (const held of ["```", "```ty", "```typescript", "| a | b |", "<details>", "<table><tr><td>", "<!-- a note"])
			assert.deepEqual(keys(tail(held)), [line], `held back: ${JSON.stringify(held)}`);
		assert.deepEqual(keys(tail("```ts\nconst a = 1;")), [key], "a line of code");
		const drawn = tail("Here");
		assert.deepEqual(keys(drawn), [key], "words");
		// A held delimiter must not remove a row that was already visible.
		assert.deepEqual(keys(tail("```", drawn)), [key]);
	});

	it("puts a streaming answer's calls after its words on a line of their own, keyed after the answer", () => {
		const note = streaming([
			{ type: "text", text: "Looking." },
			{ type: "toolCall", id: "c9", name: "bash", arguments: {} },
		]);
		const rows = tailRows(slices(note), new Set(), ASKED, NONE, 2, []);
		assert.deepEqual(keys(rows), [answerKey({ timestamp: 5 }), afterKey("act", answerKey({ timestamp: 5 }))]);
		assert.equal((rows[1] as Extract<TailRow, { kind: "working" }>).after, true);
	});

	it("does not open an after-text work row for a streaming stay_silent call", () => {
		const answer = streaming([
			{ type: "text", text: "Already reported." },
			{ type: "toolCall", id: "quiet", name: STAY_SILENT_TOOL_NAME, arguments: {} },
		]);
		assert.deepEqual(keys(tailRows(slices(answer), new Set(), ASKED, NONE, 2, [])), [answerKey(answer)]);
	});

	it("keys a compaction running as its marker will be, none once that marker is committed", () => {
		const compactions = { compactions: [{ taskId: 4 }], busy: false };
		const rows = tailRows(slices(undefined, compactions), new Set(), FINAL, NONE, 2, []);
		assert.deepEqual(keys(rows), [afterKey("cmp", FINAL.key)]);
		// The entry is committed a frame before the live slices let go of its compaction.
		const compacted = committedRows(
			[assistant([{ type: "text", text: "Done." }]), entry("pi.compaction", undefined, { reason: "threshold" })],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		assert.equal(compacted.at(-1)!.key, afterKey("cmp", compacted.at(-2)!.key));
		assert.deepEqual(tailRows(slices(undefined, compactions), new Set(), compacted.at(-1)!, NONE, 2, []), []);
	});

	it("a compaction running carries its task, which its Cancel names: another task under the same key is a new row", () => {
		const running = (taskId: number) => slices(undefined, { compactions: [{ taskId }], busy: false });
		const tasks = (rows: readonly TailRow[]) => rows.map((row) => (row.kind === "compacting" ? row.task : undefined));
		const first = tailRows(running(4), new Set(), FINAL, NONE, 2, []);
		assert.deepEqual(tasks(first), [4]);
		assert.equal(tailRows(running(4), new Set(), FINAL, NONE, 2, first), first, "the same task: kept");
		const next = tailRows(running(5), new Set(), FINAL, NONE, 2, first);
		assert.deepEqual(keys(next), keys(first));
		assert.deepEqual(tasks(next), [5]);
	});
});

describe("an answer's thinking", () => {
	it("is its run's: a thought before its words, one line with the calls around it", () => {
		id = 0;
		const rows = committedRows(
			[
				user("go"),
				assistant([{ type: "thinking", thinking: "first" }, call("c1")], "toolUse"),
				result("c1"),
				assistant([
					{ type: "thinking", thinking: "then" },
					{ type: "text", text: "Done." },
				]),
			],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		assert.deepEqual(kinds(rows), ["edge", "user", "activity", "answer"]);
		const run = rows[2] as Extract<Row, { kind: "activity" }>;
		assert.deepEqual(
			run.steps.map((step) => step.kind),
			["thought", "call", "thought"],
		);
		assert.equal(run.answeredAt, undefined);
	});

	it("alone in a final answer is a run of its own, reported shown at the answer's time", () => {
		id = 0;
		const thought = assistant([{ type: "thinking", thinking: "nothing to say" }]);
		const rows = committedRows([user("go"), thought], new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
		assert.deepEqual(kinds(rows), ["edge", "user", "activity"]);
		const run = rows[2] as Extract<Row, { kind: "activity" }>;
		assert.equal(
			run.answeredAt,
			((thought as Extract<TranscriptItem, { kind: "entry" }>).entry.model?.[0] as { timestamp: number }).timestamp,
		);
	});
});

/** A settled script's call `toolCall` of `write`, as `resultPlacement` builds it. */
const written = (toolCall: string): NestedCall => ({
	name: "write",
	args: { kind: "cut", text: "{…" },
	status: "done",
	session: ids.session("s"),
	toolCall,
	depth: 1,
	subject: { path: "a.txt" },
});

describe("results for the reader", () => {
	/** `c1`'s and `c3`'s results show: the rest none. */
	const placed: ResultPlacement = {
		of: (call) => call.toolCall === "c1" || call.toolCall === "c3",
		nested: () => [],
	};

	it("shows nothing after the answer: a turn ends with its answer", () => {
		id = 0;
		const items = [
			user("go"),
			assistant([call("c2")], "toolUse"),
			result("c2"),
			assistant([{ type: "text", text: "Done." }]),
		];
		assert.deepEqual(kinds(committedRows(items, new RowCache(), new CallCache(), NONE, placed, 2)), [
			"edge",
			"user",
			"activity",
			"answer",
		]);
	});

	it("puts a settled script's calls' results at the script's place, in its calls' order", () => {
		id = 0;
		const items = [
			user("go"),
			assistant([call("s1", "codemode")], "toolUse"),
			result("s1"),
			assistant([{ type: "text", text: "Done." }]),
		];
		const scripted = (listed: readonly string[]): ResultPlacement => ({
			of: () => false,
			nested: (each) => (each.name === "codemode" ? listed.map((at) => written(`${each.toolCall}/${at}`)) : []),
		});
		const cache = new RowCache<Row>();
		const calls = new CallCache();
		const rows = committedRows(items, cache, calls, NONE, scripted(["c1", "c2"]), 2);
		assert.deepEqual(kinds(rows), ["edge", "user", "activity", "results", "answer"]);
		const results = rows[3] as Extract<Row, { kind: "results" }>;
		assert.deepEqual(
			results.results.map((each) =>
				each.kind === "call" ? each.call.toolCall : `${each.nested.toolCall} ${each.nested.name}`,
			),
			["s1/c1 write", "s1/c2 write"],
			"a script's calls at its place, in order",
		);
		assert.equal(committedRows(items, cache, calls, NONE, scripted(["c1", "c2"]), 2)[3], results, "kept");
		const other = committedRows(items, cache, calls, NONE, scripted(["c1", "c3"]), 2)[3];
		assert.notEqual(other, results, "another script's call: another row");
	});

	it("puts a script's calls' results at its place also when the script runs as a step of its own (detail 4)", () => {
		id = 0;
		const items = [
			user("go"),
			assistant([call("s1", "codemode")], "toolUse"),
			result("s1"),
			assistant([{ type: "text", text: "Done." }]),
		];
		const placement: ResultPlacement = {
			of: () => false,
			nested: (each) => (each.name === "codemode" ? [written("s1/c1")] : []),
		};
		const rows = committedRows(items, new RowCache(), new CallCache(), NONE, placement, 4);
		assert.deepEqual(kinds(rows), ["edge", "user", "step", "results", "answer"]);
	});

	it("asks no script's calls of a call known only by its result", () => {
		id = 0;
		const asked: string[] = [];
		const placement: ResultPlacement = {
			of: () => false,
			nested: (each) => {
				asked.push(each.toolCall);
				return [];
			},
		};
		committedRows([result("s0"), user("go")], new RowCache(), new CallCache(), NONE, placement, 2);
		assert.deepEqual(asked, []);
	});

	it("puts a result right after its call, splitting the run's line around it", () => {
		id = 0;
		const items = [
			user("go"),
			assistant([call("c2"), call("c3"), call("c4")], "toolUse"),
			result("c2"),
			result("c3"),
			result("c4"),
			assistant([{ type: "text", text: "Done." }]),
		];
		const rows = committedRows(items, new RowCache(), new CallCache(), NONE, placed, 2);
		assert.deepEqual(kinds(rows), ["edge", "user", "activity", "results", "activity", "answer"]);
		assert.equal(rows[3]!.key, "r:c3");
		assert.equal(rows[4]!.key, afterKey("act", "r:c3"));
	});

	it("shows a running call's result in place at once, the line before it going on until the call is over", () => {
		id = 0;
		const items = [user("go"), assistant([call("c2"), call("c3")], "toolUse"), result("c2")];
		const rows = committedRows(items, new RowCache(), new CallCache(), NONE, placed, 2);
		assert.deepEqual(kinds(rows), ["edge", "user", "activity", "results"]);
		assert.equal(goingIndex(rows), 2, "the line before the running call's result");
		const slices = {
			answer: undefined,
			busy: true,
			failure: undefined,
			compactions: undefined,
			queued: [],
			nested: new Map(),
		};
		assert.deepEqual(tailRows(slices, new Set(), rows.at(-1)!, NONE, 2, []), [], "no line waits after it");
		const over = committedRows([...items, result("c3")], new RowCache(), new CallCache(), NONE, placed, 2);
		assert.equal(goingIndex(over), over.length - 1, "once it is over, the line after it waits");
		assert.deepEqual(
			tailRows(slices, new Set(), over.at(-1)!, NONE, 2, []).map((row) => row.kind),
			["working"],
		);
	});
});

describe("detail levels", () => {
	/** A turn: a note with a call, thinking with a call, the answer; both calls' results show, each in place. */
	function turn(): TranscriptItem[] {
		id = 0;
		return [
			user("go"),
			assistant([{ type: "text", text: "Looking." }, call("c1")], "toolUse"),
			result("c1"),
			assistant([{ type: "thinking", thinking: "hmm" }, call("c3")], "toolUse"),
			result("c3"),
			assistant([{ type: "text", text: "Done." }]),
		];
	}
	const placed: ResultPlacement = {
		of: (call) => call.toolCall === "c1" || call.toolCall === "c3",
		nested: () => [],
	};
	const stepKinds = (row: Row | undefined) =>
		row?.kind === "activity" ? row.steps.map((step) => step.kind) : undefined;

	it("1: the turn's notes, thinking and calls on its run, split by each result in place", () => {
		const rows = committedRows(turn(), new RowCache(), new CallCache(), NONE, placed, 1);
		assert.deepEqual(kinds(rows), ["edge", "user", "activity", "results", "activity", "results", "answer"]);
		assert.deepEqual(stepKinds(rows[2]), ["note", "call"]);
		assert.deepEqual(stepKinds(rows[4]), ["thought", "call"]);
	});

	it("2: the note an answer row, thinking and calls on lines between", () => {
		const rows = committedRows(turn(), new RowCache(), new CallCache(), NONE, placed, 2);
		assert.deepEqual(kinds(rows), ["edge", "user", "answer", "activity", "results", "activity", "results", "answer"]);
		assert.deepEqual(stepKinds(rows[3]), ["call"]);
		assert.deepEqual(stepKinds(rows[5]), ["thought", "call"]);
	});

	it("3: thinking a closed row of its own, only calls on lines", () => {
		const rows = committedRows(turn(), new RowCache(), new CallCache(), NONE, placed, 3);
		assert.deepEqual(kinds(rows), [
			"edge",
			"user",
			"answer",
			"activity",
			"results",
			"thought",
			"activity",
			"results",
			"answer",
		]);
		assert.deepEqual(stepKinds(rows[3]), ["call"]);
		assert.equal((rows[5] as Extract<Row, { kind: "thought" }>).open, false);
	});

	it("4: thinking open, each call a row of its own, no lines", () => {
		const rows = committedRows(turn(), new RowCache(), new CallCache(), NONE, placed, 4);
		assert.deepEqual(kinds(rows), [
			"edge",
			"user",
			"answer",
			"step",
			"results",
			"thought",
			"step",
			"results",
			"answer",
		]);
		assert.equal((rows[5] as Extract<Row, { kind: "thought" }>).open, true);
		assert.deepEqual(
			rows.map((row) => row.key).filter((key) => key.startsWith("s:")),
			["s:c1", "s:c3"],
		);
	});

	it("reports an answer of only thinking shown from its thought's row at 3 and 4", () => {
		id = 0;
		const items = [user("go"), assistant([{ type: "thinking", thinking: "done thinking" }])];
		const rows = committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 3);
		const thought = rows.at(-1) as Extract<Row, { kind: "thought" }>;
		assert.equal(thought.kind, "thought");
		assert.notEqual(thought.answeredAt, undefined);
	});

	it("1: the answer being written has no row of its own and the run's line goes on through it", () => {
		id = 0;
		const asked = committedRows([user("go")], new RowCache(), new CallCache(), NONE, NO_RESULTS, 1).at(-1)!;
		const slices = {
			answer: {
				role: "assistant",
				content: [{ type: "text", text: "Maybe" }],
				timestamp: 5,
			} as unknown as NonNullable<Parameters<typeof tailRows>[0]["answer"]>,
			busy: true,
			failure: undefined,
			compactions: undefined,
			queued: [],
			nested: new Map(),
		};
		const rows = tailRows(slices, new Set(), asked, NONE, 1, []);
		assert.deepEqual(
			rows.map((row) => [row.kind, row.kind === "working" ? row.state : undefined]),
			[["working", "going"]],
		);
	});
});

describe("a run going on", () => {
	it("is the last row, the run's line while the agent works: no second line in the tail", () => {
		id = 0;
		const going = [user("go"), assistant([call("c1")], "toolUse"), result("c1")];
		const rows = committedRows(going, new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
		const last = rows.at(-1)!;
		assert.equal(last.kind, "activity");
		assert.equal((goingRow(last, true, false) as Extract<Row, { kind: "activity" }>).state, "going");
		const slices = {
			answer: undefined,
			busy: true,
			failure: undefined,
			compactions: undefined,
			queued: [],
			nested: new Map(),
		};
		assert.deepEqual(tailRows(slices, new Set(rows.map((row) => row.key)), last, NONE, 2, []), []);
	});
});

describe("a run's line while the agent works", () => {
	const run = (answeredAt: number | undefined) =>
		({ kind: "activity", key: "act:e:1", steps: [], answeredAt, state: "settled" }) as unknown as Row;
	const stateOf = (row: Row) => (row as Extract<Row, { kind: "activity" }>).state;

	it("goes on until the streaming answer has words, which end it", () => {
		assert.equal(stateOf(goingRow(run(undefined), true, false)), "going");
		assert.equal(stateOf(goingRow(run(undefined), true, true)), "answered");
		const idle = run(undefined);
		assert.equal(goingRow(idle, false, false), idle, "idle: the committed row itself");
	});

	it("stays settled after an answer of only thinking, also when the next run is busy first", () => {
		assert.equal(stateOf(goingRow(run(5), true, false)), "settled");
		assert.deepEqual(
			tailRows(
				{
					answer: undefined,
					busy: true,
					failure: undefined,
					compactions: undefined,
					queued: [],
					nested: new Map(),
				},
				new Set(),
				run(5),
				NONE,
				2,
				[],
			),
			[],
			"no line of its own either",
		);
	});

	it("stands quiet with the streaming thought once the answer has words, as a line of its own too", () => {
		const answer = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "hmm" },
				{ type: "text", text: "Done." },
			],
			timestamp: 5,
		} as never;
		const slices = { answer, busy: true, failure: undefined, compactions: undefined, queued: [], nested: new Map() };
		const line = tailRows(slices, new Set(), ASKED, NONE, 2, [])[0] as Extract<TailRow, { kind: "working" }>;
		assert.equal(line.state, "answered");
	});
});

// Max's Ticker spec, "An answer in its place": the answer of a turn with nothing else stands where its line waited.
describe("an answer in its place", () => {
	const slices = (content: object[]) => ({
		answer: { role: "assistant", content, timestamp: 5 } as never,
		busy: true,
		failure: undefined,
		compactions: undefined,
		queued: [],
		nested: new Map(),
	});
	const streamingOf = (rows: readonly TailRow[]) =>
		rows.find((row): row is Extract<TailRow, { kind: "streaming" }> => row.kind === "streaming");

	it("streams where the run's line waited, its key, when its words come with no thinking before them", () => {
		const line = afterKey("act", ASKED.key);
		const alone = tailRows(slices([{ type: "text", text: "Hi" }]), new Set(), ASKED, NONE, 2, []);
		assert.deepEqual(
			alone.map((row) => row.kind),
			["streaming"],
		);
		assert.equal(streamingOf(alone)?.alone, line);
		const thought = [
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: "Hi" },
		];
		assert.equal(
			streamingOf(tailRows(slices(thought), new Set(), ASKED, NONE, 2, []))?.alone,
			undefined,
			"after a line",
		);
		assert.equal(
			streamingOf(tailRows(slices([{ type: "text", text: "Hi" }]), new Set(), RAN, NONE, 2, []))?.alone,
			undefined,
			"after a run",
		);
		// The same rows keep the array only while the answer stands in the same place.
		const working = tailRows(slices([]), new Set(), ASKED, NONE, 2, []);
		assert.notEqual(tailRows(slices([{ type: "text", text: "Hi" }]), new Set(), ASKED, NONE, 2, working), working);
	});

	it("keeps that place committed: an answer right after the input, none after its run or the loaded entries' edge", () => {
		const rows = committedRows(
			[
				user("plain"),
				assistant([{ type: "text", text: "Just this." }]),
				user("think first"),
				assistant([
					{ type: "thinking", thinking: "hmm" },
					{ type: "text", text: "After a thought." },
				]),
			],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		const answers = rows.filter((row): row is Extract<Row, { kind: "answer" }> => row.kind === "answer");
		assert.equal(answers[0]!.alone, afterKey("act", rows[1]!.key), "the key of the line it took the place of");
		assert.equal(answers[1]!.alone, undefined, "after its run's line");
		const windowed = committedRows(
			[{ kind: "earlier" }, assistant([{ type: "text", text: "Its turn is above." }])],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		assert.equal((windowed[1] as Extract<Row, { kind: "answer" }>).alone, undefined, "the edge");
	});
});

describe("the heads of runs", () => {
	/** The rows with their heads, by kind, a head by what it follows; no two rows share a key. */
	const headsOf = (items: readonly TranscriptItem[], tail: readonly TailRow[] = []) => {
		const rows = withRunHeads(
			[...committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 2), ...tail],
			new RowCache(),
		);
		assert.equal(new Set(rows.map((row) => row.key)).size, rows.length, "each row a key of its own");
		return rows.map((row) => (row.kind === "run-head" ? `run after ${row.after}` : row.kind));
	};

	it("has a row above each run's first own row, not above its later texts", () => {
		id = 0;
		const items = [
			user("one"),
			assistant([{ type: "text", text: "Looking." }, call("c1")], "toolUse"),
			result("c1"),
			assistant([{ type: "text", text: "Done." }]),
			user("two"),
			assistant([{ type: "thinking", thinking: "hmm" }, call("c2")], "toolUse"),
			result("c2"),
			entry("pi.compaction", undefined, { reason: "threshold" }),
			assistant([{ type: "text", text: "Done too." }]),
		];
		assert.deepEqual(headsOf(items), [
			"edge",
			"user",
			"run after 1",
			"answer",
			"activity",
			"answer",
			"user",
			"run after 5",
			"activity",
			"marker",
			"answer",
		]);
	});

	it("follows a drawn input, and no other plugin's entry", () => {
		id = 0;
		const done = assistant([{ type: "text", text: "Done." }]);
		const drawn = entry("news", undefined, { harness: "drawn", author: { kind: "plugin", name: "News" }, drawn: {} });
		const next = assistant([{ type: "text", text: "Seen." }, call("c1")], "toolUse");
		const card = entry("card", undefined, {});
		const last = assistant([{ type: "text", text: "And done." }]);
		assert.deepEqual(headsOf([done, drawn, next, card, last]), [
			"edge",
			"run after undefined",
			"answer",
			"updates",
			"run after 2",
			"answer",
			"activity",
			"entry",
			"answer",
		]);
	});

	it("keeps a cut-off answer and what goes on after it in one run", () => {
		id = 0;
		const asked = user("one");
		const cut = assistant([{ type: "text", text: "partial" }], "aborted");
		const on = assistant([{ type: "text", text: "Done." }]);
		assert.deepEqual(headsOf([asked, cut, on]), ["edge", "user", "run after 1", "answer", "marker", "answer"]);
		const failed = assistant([], "error");
		assert.deepEqual(headsOf([asked, failed]), ["edge", "user", "run after 1", "failed"]);
		const truncated = assistant([{ type: "text", text: "cut short" }], "length");
		assert.deepEqual(headsOf([asked, truncated, on]), [
			"edge",
			"user",
			"run after 1",
			"answer",
			"truncated",
			"answer",
		]);
		const truncatedCalls = assistant([{ type: "text", text: "calling" }, call("c1")], "length");
		assert.deepEqual(headsOf([asked, truncatedCalls]), [
			"edge",
			"user",
			"run after 1",
			"answer",
			"activity",
			"truncated",
		]);
	});

	it("ends the turn on a length truncation and drops stale live working rows", () => {
		id = 0;
		const items = [user("one"), assistant([{ type: "text", text: "partial" }, call("c1")], "length")];
		const rows = committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
		assert.deepEqual(
			rows.map((row) => row.kind),
			["edge", "user", "answer", "activity", "truncated"],
		);
		const activity = rows[3] as Extract<Row, { kind: "activity" }>;
		assert.equal(activity.state, "settled");
		const slices = {
			answer: undefined,
			busy: true,
			failure: undefined,
			compactions: undefined,
			queued: [],
			nested: new Map(),
		};
		const tail = tailRows(slices, new Set(rows.map((row) => row.key)), rows.at(-1)!, NONE, 2, []);
		assert.deepEqual(tail, []);
	});

	it("does not emit a truncated row or hide working state for a persistent deadline stop during auto-renewal", () => {
		const slices = {
			answer: undefined,
			busy: true,
			failure: undefined,
			compactions: undefined,
			queued: [],
			nested: new Map(),
		};

		for (const content of [[], [{ type: "text", text: "partial before deadline" }]] as const) {
			id = 0;
			const expired = entry("pi.assistant", {
				role: "assistant",
				content,
				stopReason: "length",
				rawStopReason: "incomplete.reasoning_deadline_exceeded",
				timestamp: 1000 + id + 1,
			});
			const rows = committedRows([user("one"), expired], new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
			assert.equal(
				rows.some((row) => row.kind === "truncated"),
				false,
				"persistent deadline must not emit a truncated row",
			);
			const tail = tailRows(slices, new Set(rows.map((row) => row.key)), rows.at(-1)!, NONE, 2, []);
			assert.deepEqual(
				tail.map((row) => row.kind),
				["working"],
				"automatic deadline renewal keeps the working indicator visible while busy",
			);
		}
	});

	it("has none for a run whose start isn't loaded", () => {
		id = 0;
		const rest = assistant([{ type: "text", text: "Its start is above." }]);
		assert.deepEqual(headsOf([{ kind: "earlier" }, rest]), ["edge", "answer"]);
	});

	it("keeps its row and key from the live tail to the committed run", () => {
		id = 0;
		const cache = new RowCache<RunHeadRow>();
		const asked = user("one");
		const rowsOf = (items: readonly TranscriptItem[]) =>
			committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
		const working = { kind: "working", key: "act:e:1", after: false, state: "going" } as const;
		const live = withRunHeads([...rowsOf([asked]), working], cache)[2];
		const committed = withRunHeads(rowsOf([asked, assistant([{ type: "text", text: "Done." }])]), cache)[2];
		assert.equal(live?.key, "head:1");
		assert.equal(committed, live);
	});

	it("begins no run after an answer of only thinking while its run's end is still on its way, at 3 and 4", () => {
		id = 0;
		const items = [user("one"), assistant([{ type: "thinking", thinking: "hmm" }])];
		for (const detail of [3, 4] as const) {
			const rows = committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, detail);
			const slices = {
				answer: undefined,
				busy: true,
				failure: undefined,
				compactions: undefined,
				queued: [],
				nested: new Map(),
			};
			const tail = tailRows(slices, new Set(rows.map((row) => row.key)), rows.at(-1)!, NONE, detail, []);
			assert.deepEqual(
				withRunHeads([...rows, ...tail], new RowCache()).map((row) => row.kind),
				["edge", "user", "run-head", "thought"],
			);
		}
	});

	it("keeps its key as earlier history loads above it, after an answer of only thinking too", () => {
		id = 0;
		const [asked, thought, more] = [
			user("one"),
			assistant([{ type: "thinking", thinking: "hmm" }]),
			assistant([{ type: "text", text: "Done." }]),
		];
		const headKey = (items: readonly TranscriptItem[]) =>
			withRunHeads(committedRows(items, new RowCache(), new CallCache(), NONE, NO_RESULTS, 2), new RowCache())
				.filter((row) => row.kind === "run-head")
				.at(-1)?.key;
		assert.equal(headKey([{ kind: "earlier" }, thought, more]), "head:2");
		assert.equal(headKey([asked, thought, more]), "head:2");
	});

	it("goes on over a message people say to each other while the agent works", () => {
		id = 0;
		const items = [
			user("one"),
			assistant([call("c1")], "toolUse"),
			result("c1"),
			entry(ChatEntry.kind, undefined, {}),
			assistant([{ type: "text", text: "Done." }]),
		];
		assert.deepEqual(headsOf(items), ["edge", "user", "run after 1", "activity", "user", "answer"]);
	});

	it("is put back on Back by the entry it follows, loaded around it", () => {
		id = 0;
		const asked = [user("one"), assistant([{ type: "text", text: "Done." }])];
		const rows = withRunHeads(
			committedRows(asked, new RowCache(), new CallCache(), NONE, NO_RESULTS, 2),
			new RowCache(),
		);
		const head = rows.find((row) => row.kind === "run-head")!;
		assert.equal(anchoredEntry(scrollAnchor(head)), 1);
		assert.equal(anchoredEntry("head:start"), undefined);
	});
});

describe("automatic swarm collapsing", () => {
	const spawnStandalone = new Map([[SUBAGENT_SPAWN_TOOL, true as const]]);

	it("collapses >= 2 consecutive subagent spawns into one swarm-calls row while leaving a single spawn standalone", () => {
		id = 0;
		const single = committedRows(
			[
				user("start one"),
				assistant([call("c1", SUBAGENT_SPAWN_TOOL)], "toolUse"),
				result("c1", SUBAGENT_SPAWN_TOOL),
			],
			new RowCache(),
			new CallCache(),
			spawnStandalone,
			NO_RESULTS,
			2,
		);
		assert.deepEqual(
			single.map((row) => row.kind),
			["edge", "user", "call"],
		);

		id = 0;
		const batch = committedRows(
			[
				user("start swarm"),
				assistant(
					[call("c1", SUBAGENT_SPAWN_TOOL), call("c2", SUBAGENT_SPAWN_TOOL), call("c3", SUBAGENT_SPAWN_TOOL)],
					"toolUse",
				),
				result("c1", SUBAGENT_SPAWN_TOOL),
				result("c2", SUBAGENT_SPAWN_TOOL),
				result("c3", SUBAGENT_SPAWN_TOOL),
			],
			new RowCache(),
			new CallCache(),
			spawnStandalone,
			NO_RESULTS,
			2,
		);
		const swarm = batch.find((row) => row.kind === "swarm-calls");
		assert.ok(swarm !== undefined && swarm.kind === "swarm-calls");
		assert.equal(swarm.items.length, 3);
	});

	it("collapses >= 2 consecutive subagent reports (including reused child) into one swarm-reports row", () => {
		id = 0;
		const report = (conversation: string, name: string, outcome: "answered" | "failed") =>
			entry("pi.harness.input", [{ role: "user", content: [{ type: "text", text: "report" }], timestamp: 1 }], {
				author: { kind: "subagent", conversation, name, outcome },
			});
		const rows = committedRows(
			[user("go"), report("c-1", "worker-1", "failed"), report("c-1", "worker-1", "failed")],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		const swarm = rows.find((row) => row.kind === "swarm-reports");
		assert.ok(swarm !== undefined && swarm.kind === "swarm-reports");
		assert.equal(swarm.entries.length, 2);

		id = 0;
		const pluginReport = (conversation: string, name: string) =>
			entry("pi.subagents.report", [{ role: "user", content: [{ type: "text", text: "report" }], timestamp: 1 }], {
				harness: "drawn",
				author: { kind: "subagent", conversation, name, outcome: "answered" },
				drawn: { ok: true },
			});
		const pluginRows = committedRows(
			[user("go"), pluginReport("c-1", "worker-1"), pluginReport("c-2", "worker-2")],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		const pluginSwarm = pluginRows.find((row) => row.kind === "swarm-reports");
		assert.ok(pluginSwarm !== undefined && pluginSwarm.kind === "swarm-reports");
		assert.equal(pluginSwarm.entries.length, 2);
	});

	it("folds single subagent reports, agent/Intercom messages, plugin notices, and mixed internal runs into updates while keeping human/chat/conversation rows uncollapsed", () => {
		id = 0;
		const person = entry(
			"pi.harness.input",
			[{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
			{ author: { kind: "person", person: "p-1", name: "Mitch" } },
		);
		const chat = entry(ChatEntry.kind, [{ role: "user", content: [{ type: "text", text: "chat" }], timestamp: 2 }], {
			author: { kind: "person", person: "p-1", name: "Mitch" },
		});
		const mainInstruction = entry(
			"pi.harness.input",
			[{ role: "user", content: [{ type: "text", text: "do this" }], timestamp: 3 }],
			{ author: { kind: "conversation", conversation: "1", name: "main", main: true } },
		);
		const loneReport = entry(
			"pi.harness.input",
			[{ role: "user", content: [{ type: "text", text: "done" }], timestamp: 4 }],
			{ author: { kind: "subagent", conversation: "c-1", name: "reviewer", outcome: "answered" } },
		);
		const agentMsg = entry(
			"pi.harness.input",
			[{ role: "user", content: [{ type: "text", text: "ping" }], timestamp: 5 }],
			{ author: { kind: "agent", session: "s-2", name: "Deploy fix" } },
		);
		const pluginNotice = entry(
			"fitchmultz.background/notice",
			[{ role: "user", content: [{ type: "text", text: "finished" }], timestamp: 6 }],
			{
				harness: "drawn",
				author: { kind: "plugin", plugin: "fitchmultz.background", name: "Background command" },
				drawn: { ok: true },
			},
		);
		// Lone subagent report folds into updates; human/chat/pi.user/conversation stay user rows.
		const singleRows = committedRows(
			[person, chat, user("plain"), mainInstruction, loneReport],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		assert.deepEqual(kinds(singleRows), ["edge", "user", "user", "user", "user", "updates"]);
		const singleUpdate = singleRows.at(-1);
		assert.ok(singleUpdate?.kind === "updates");
		assert.equal(singleUpdate.entries.length, 1);

		// Mixed consecutive internal updates (subagent + agent + plugin) fold into ONE updates row.
		const mixedRows = committedRows(
			[person, loneReport, agentMsg, pluginNotice, user("after")],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		assert.deepEqual(kinds(mixedRows), ["edge", "user", "updates", "user"]);
		const mixed = mixedRows[2];
		assert.ok(mixed?.kind === "updates");
		assert.equal(mixed.entries.length, 3);
		assert.equal(rowHasEntry(mixed, mixed.entries[1]!.id), true);
		assert.equal(scrollAnchor(mixed), `entry:${mixed.entries[0]!.id}`);

		// Agent + plugin notices fold into updates, not swarm-reports.
		const agentRows = committedRows([agentMsg, pluginNotice], new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
		assert.deepEqual(kinds(agentRows), ["edge", "updates"]);

		// Growing from 1 subagent report (updates) to 2 (swarm-reports) keeps one stable strip key, and live activity
		// after a folded strip matches the committed activity key (act:e:<lastEntryId>).
		const secondReport = entry(
			"pi.harness.input",
			[{ role: "user", content: [{ type: "text", text: "done 2" }], timestamp: 7 }],
			{ author: { kind: "subagent", conversation: "c-2", name: "scout", outcome: "answered" } },
		);
		const oneReport = committedRows([person, loneReport], new RowCache(), new CallCache(), NONE, NO_RESULTS, 2);
		const twoReports = committedRows(
			[person, loneReport, secondReport],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		assert.equal(oneReport.at(-1)!.kind, "updates");
		assert.equal(twoReports.at(-1)!.kind, "swarm-reports");
		assert.equal(oneReport.at(-1)!.key, twoReports.at(-1)!.key, "same key when 1 report grows to 2+ swarm-reports");
		const liveAfterFold = tailRows(
			{ answer: undefined, busy: true, failure: undefined, compactions: undefined, queued: [], nested: new Map() },
			new Set(),
			twoReports.at(-1)!,
			NONE,
			2,
			[],
		);
		const committedAfterFold = committedRows(
			[person, loneReport, secondReport, assistant([call("c1")], "toolUse")],
			new RowCache(),
			new CallCache(),
			NONE,
			NO_RESULTS,
			2,
		);
		assert.equal(
			liveAfterFold[0]?.key,
			committedAfterFold.at(-1)?.key,
			"live working line after folded strip matches committed activity key",
		);
	});

	it("groups live nested spawns per script parent so concurrent scripts never drop children", () => {
		const slot = (parent: string, index: number, name: string) => ({
			parentCallId: parent,
			parentTaskId: 1 as never,
			taskId: index as never,
			callId: `${parent}/c${index}`,
			name: SUBAGENT_SPAWN_TOOL,
			arguments: { name },
			status: "running" as const,
			depth: 1,
		});
		const nested = new Map([
			["script-1", [slot("script-1", 1, "a"), slot("script-1", 2, "b")]],
			["script-2", [slot("script-2", 1, "c"), slot("script-2", 2, "d")]],
		]);
		const tail = tailRows(
			{ answer: undefined, busy: true, failure: undefined, compactions: undefined, queued: [], nested },
			new Set(),
			ASKED,
			spawnStandalone,
			2,
			[],
		);
		const swarms = tail.filter((row) => row.kind === "live-swarm-nested");
		assert.equal(swarms.length, 2, "one live swarm row per script parent");
		assert.deepEqual(
			swarms.map((row) => row.items.map((item) => item.toolCall)),
			[
				["script-1/c1", "script-1/c2"],
				["script-2/c1", "script-2/c2"],
			],
		);
	});

	it("unpacks CardArgs, retains subject.conversation even when archived, and treats cancelled as stopped", () => {
		const emptyIndex = { byConversation: new Map(), byName: new Map() };
		const settledObject = spawnTile({
			key: "script-1/c1",
			args: { kind: "object", value: { name: "audit-worker", model: "gemini-4-neon" } },
			subject: { conversation: "conv-archived-1" },
			durationMs: 14_200,
			callStatusValue: "done",
			step: "script-1",
			index: emptyIndex,
		});
		assert.deepEqual(
			{
				name: settledObject.name,
				model: settledObject.model,
				conversation: settledObject.conversation,
				status: settledObject.status,
				meta: settledObject.meta,
			},
			{
				name: "audit-worker",
				model: "gemini-4-neon",
				conversation: "conv-archived-1",
				status: "done",
				meta: "14s",
			},
		);

		const cutCancelled = spawnTile({
			key: "script-1/c2",
			args: { kind: "cut", text: '{"name":"cut-worker","model":"gpt-6.2-sol","prompt":"...truncated' },
			callStatusValue: "cancelled",
			step: "script-1",
			index: emptyIndex,
		});
		assert.equal(cutCancelled.name, "cut-worker");
		assert.equal(cutCancelled.model, "gpt-6.2-sol");
		assert.equal(cutCancelled.status, "stopped");

		const startedAt = Date.now() - 45_000;
		const busyRow = {
			conversation: "conv-busy-1",
			name: "busy-worker",
			model: null,
			lastActivityAt: Date.now(),
			run: { kind: "busy", work: { startedAt } },
		};
		const busyTile = spawnTile({
			key: "script-1/c3",
			args: { kind: "object", value: { name: "busy-worker" } },
			subject: { conversation: "conv-busy-1" },
			durationMs: 200,
			callStatusValue: "done",
			step: "script-1",
			index: { byConversation: new Map([["conv-busy-1", busyRow as never]]), byName: new Map() },
		});
		assert.equal(busyTile.status, "running");
		assert.equal(busyTile.startedAt, startedAt, "busy subagent carries live startedAt for the ticking strip clock");
		assert.equal(busyTile.meta, undefined, "busy subagent does not freeze launch latency into static meta");
	});
});

/** Committed rows a tail follows: a person's input, a run's line, a final answer, a stop. */
const ASKED = { kind: "user", key: "e:1", entry: {} } as Row;
const RAN = {
	kind: "activity",
	key: "act:e:1",
	steps: [],
	answeredAt: undefined,
	state: "settled",
} as Row;
const FINAL = { kind: "answer", key: "a:3", entry: { model: [{ timestamp: 3 }] }, final: true } as unknown as Row;
const STOPPED = {
	kind: "marker",
	key: "stop:4",
	entry: { byTaskId: 9, model: [{ timestamp: 4 }] },
	marks: "interrupted",
} as unknown as Row;
