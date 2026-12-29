// A conversation's committed rows shared by its views (`committed-rows.ts`): the transcript and the steps view at one
// detail level get one build per change of the items or the cards (the same array, the same row objects), another
// level its own; a level not shown keeps no tool cards the registry replaced since (GC), and builds again with them.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TableItem } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	ConversationTranscript,
	type ConversationView,
	type EntryRecord,
	type TranscriptItem,
} from "@earendil-works/pi-roam/v1/web";
import { collected } from "../../../test/until.ts";
import { sharedRows } from "../committed-rows.ts";
import type { ToolCardEntry } from "../contract.web.ts";
import type { ConversationModel } from "../conversation-model.ts";

const session = ids.session("session");

/** A conversation's items: a question and its answer (only the fields the rows read). */
function items(): readonly TranscriptItem[] {
	const entry = (id: number, kind: string, model: object): TranscriptItem => ({
		kind: "entry",
		entry: { id, conversationId: 1, kind, model: [model] } as unknown as EntryRecord,
	});
	return [
		entry(1, "pi.user", { role: "user", content: "hi", timestamp: 1 }),
		entry(2, "pi.assistant", {
			role: "assistant",
			content: [{ type: "text", text: "Hello." }],
			stopReason: "stop",
			timestamp: 2,
		}),
	];
}

/** A registry's tool cards: one card, its code a closure of its own. */
function cardsOf(): ReadonlyMap<string, TableItem<ToolCardEntry>> {
	const card = { hasResult: () => true };
	return new Map([["swap", { plugin: "swap-side", value: { tool: "swap", card } } as TableItem<ToolCardEntry>]]);
}

describe("a conversation's shared committed rows", () => {
	it("builds once per change for every view at one level; another level builds its own", () => {
		// The rows are built for the model by identity alone: no member of it is read.
		const model = { appendedSince: () => false } as unknown as ConversationModel;
		const first = items();
		const transcript = sharedRows(model, first, undefined, session, 2);
		assert.equal(sharedRows(model, first, undefined, session, 2), transcript, "the steps view's: the same build");
		const terse = sharedRows(model, first, undefined, session, 1);
		assert.notEqual(terse, transcript, "another level, its own");
		const next = [...first];
		const after = sharedRows(model, next, undefined, session, 2);
		assert.notEqual(after, transcript, "new items, a new build");
		assert.ok(
			after.every((row, at) => row === transcript[at]),
			"over the same row cache: each unchanged row the same object",
		);
	});

	it("evaluates only the affected suffix when a tool call and result append to a 500-step run", () => {
		const transcript = new ConversationTranscript(async () => ({ items: [] }));
		const model = { appendedSince: transcript.appendedSince.bind(transcript) } as unknown as ConversationModel;
		const evaluated = new Set<number>();
		const entry = (id: number, kind: string, message: object): EntryRecord =>
			({
				id,
				conversationId: 1,
				get kind() {
					evaluated.add(id);
					return kind;
				},
				model: [message],
			}) as unknown as EntryRecord;
		const call = (n: number) =>
			entry(n, "pi.assistant", {
				role: "assistant",
				content: [{ type: "toolCall", id: `call-${n}`, name: "read", arguments: { path: "notes.md" } }],
				timestamp: n,
				stopReason: "toolUse",
			});
		const put = (entries: readonly EntryRecord[], before?: number) =>
			transcript.merge({ conversation: { id: 1 }, docs: {}, entries, before } as ConversationView).items;
		const first = put(
			Array.from({ length: 500 }, (_, index) => call(index + 2)),
			1,
		);
		const initial = sharedRows(model, first, undefined, session, 2);
		evaluated.clear();
		const next = put([call(502)], 501);
		const appended = sharedRows(model, next, undefined, session, 2);
		assert.deepEqual([...evaluated], [502], "appending a step does not evaluate the previous 500");

		evaluated.clear();
		const result = entry(503, "pi.tool-result", { toolCallId: "call-502", toolName: "read" });
		const done = put([result], 502);
		const settled = sharedRows(model, done, undefined, session, 2);
		assert.deepEqual(
			[...evaluated].sort((a, b) => a - b),
			[502, 503],
			"a result only replays its call and itself",
		);
		const steps = settled.at(-1);
		assert.ok(steps?.kind === "activity");
		assert.equal(steps.steps.length, 501);
		const last = steps.steps.at(-1);
		assert.ok(last?.kind === "call");
		assert.equal(last.call.result, result);
		assert.ok(appended.at(-1)?.kind === "activity");
		const initialRun = initial.at(-1);
		assert.ok(initialRun?.kind === "activity");
		assert.equal(initialRun.steps.length, 500, "previous React snapshots are immutable");
		assert.deepEqual(
			settled,
			sharedRows({} as ConversationModel, done, undefined, session, 2),
			"same as a full build",
		);

		const prepended = put([entry(1, "pi.user", { role: "user", content: "Start", timestamp: 1 })]);
		assert.equal(transcript.appendedSince(done, prepended), false);
		assert.deepEqual(
			sharedRows(model, prepended, undefined, session, 2),
			sharedRows({} as ConversationModel, prepended, undefined, session, 2),
			"a prepend reconstructs the history and its row anchors",
		);
	});

	// Hot swap: each level's last build kept its cards strongly, so a level not shown now kept the tool cards of a
	// plugin applied since (its old code) for the conversation's life.
	it("keeps no cards the registry replaced since at a level not shown, and builds that level again with the new ones", async () => {
		const model = { appendedSince: () => false } as unknown as ConversationModel;
		const shown = items();
		const kept = (() => {
			const first = cardsOf();
			const level2 = sharedRows(model, shown, first, session, 2);
			assert.equal(sharedRows(model, shown, first, session, 2), level2, "the same cards: the same build");
			sharedRows(model, shown, first, session, 3);
			return { cards: new WeakRef(first), level2 };
		})();
		// The person moved to level 3, where the cards changed (an apply), level 2 not shown since.
		const second = cardsOf();
		sharedRows(model, shown, second, session, 3);
		assert.ok(await collected([kept.cards]), "the replaced cards collected while the model lives");
		assert.notEqual(
			sharedRows(model, shown, second, session, 2),
			kept.level2,
			"level 2 built again with the new cards",
		);
		assert.notEqual(sharedRows(model, shown, undefined, session, 3), sharedRows(model, shown, second, session, 3));
	});
});
