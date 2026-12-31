// The subagents worker's archive follower: retries transient Stop failures, yields to session end,
// re-archives after restore, and skips rows with no conversation.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context, obj, plugin, until } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	type ConversationId,
	fauxAssistantMessage,
	LiveDoc,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { StopsDoc } from "@earendil-works/pi-roam/v1/worker/sessions";
import { defined } from "../../../test/defined.ts";
import {
	FAUX,
	harnessWorld,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	partFacet,
	SENDER,
	SETTINGS,
} from "../../../test/harness-world.ts";
import { eventually } from "../../../test/until.ts";
import { carrier } from "../tasks.ts";
import subagentsFacet from "../worker.ts";
import { gate, UNSET_GIVEN } from "./worker-fixture.ts";

async function archiveWorld(): Promise<{
	readonly world: Awaited<ReturnType<typeof harnessWorld>>;
	readonly hold: () => void;
	readonly waiting: Promise<void>;
	readonly release: () => void;
}> {
	const Slow = plugin("test").thing("slow", { version: 1, ticks: {}, input: obj({}) });
	const ready = gate();
	const waiting = gate();
	let slow = false;
	const part = partFacet("test.slow", Slow, () => ({
		ready: async () => {
			if (!slow) {
				return;
			}
			waiting.resolve();
			await ready.promise;
		},
	}));
	const world = await harnessWorld(context, {
		settings: SETTINGS,
		facets: [{ name: "pi.subagents", facet: subagentsFacet }, part],
		holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Slow.name]: [PROVIDER] }),
	});
	return {
		world,
		hold: () => {
			slow = true;
		},
		waiting: waiting.promise,
		release: () => {
			ready.resolve();
		},
	};
}

function heldAnswer(text: string): {
	readonly entered: Promise<void>;
	readonly release: () => void;
	readonly respond: () => Promise<AssistantMessage>;
} {
	const entered = gate();
	const releaseGate = gate();
	return {
		entered: entered.promise,
		release: () => {
			releaseGate.resolve();
		},
		respond: async () => {
			entered.resolve();
			await releaseGate.promise;
			return fauxAssistantMessage(text);
		},
	};
}

await describe("the archive follower", async () => {
	await it("retries a transient Stop failure on the next settings change while the subagent stays archived", async (t) => {
		const { world } = await archiveWorld();
		const model = heldAnswer("done");
		try {
			const open = await world.harness(context);
			await open.ready(context);
			const durable = open.durable;
			const agent = await durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			const key = conversationKey(agent.id);
			FAUX.setResponses([model.respond]);
			await open.submit(key, { author: SENDER, text: "start", requestId: "r" }, context);
			await model.entered;
			const ready = open.ready.bind(open);
			let readyCalls = 0;
			t.mock.method(open, "ready", async (...args: Parameters<typeof ready>) => {
				if (readyCalls++ === 0) {
					throw new Error("transient Stop failure");
				}
				await ready(...args);
			});
			const archived = { name: "running", archived: true as const };
			world.settle({ ...SETTINGS, conversations: new Map([[key, archived]]) });
			await eventually(
				() => world.errors.length,
				(count) => count === 1,
			);
			assert.equal((await durable.snapshot(StopsDoc, agent.id, context))?.count ?? 0, 0);
			world.settle({
				...SETTINGS,
				conversations: new Map([
					[key, archived],
					[ids.conversation("777"), { ...archived, name: "other" }],
				]),
			});
			await eventually(
				async () => (await durable.snapshot(StopsDoc, agent.id, context))?.count ?? 0,
				(count) => count === 1,
			);
			model.release();
			await durable.waitForIdle(context);
			assert.equal((await durable.snapshot(LiveDoc, agent.id, context))?.runFailure?.reason, "aborted");
		} finally {
			model.release();
			await world.close(context);
		}
	});

	await it("gives way to the session's end while its Stop waits for the parts, without a routine failure", async () => {
		const { world, hold, waiting, release } = await archiveWorld();
		const model = heldAnswer("done");
		try {
			const open = await world.harness(context);
			await open.ready(context);
			const durable = open.durable;
			const other = await durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			const key = conversationKey(other.id);
			FAUX.setResponses([model.respond]);
			await open.submit(key, { author: SENDER, text: "start", requestId: "r" }, context);
			await model.entered;
			hold();
			const baseModel = defined(SETTINGS.model, "SETTINGS.model");
			world.settle({
				...SETTINGS,
				conversations: new Map([
					[key, { name: "test", archived: true as const, model: { ...baseModel, model: ids.model("m2") } }],
				]),
			});
			await waiting;
			assert.equal((await durable.snapshot(StopsDoc, other.id, context))?.count ?? 0, 0, "the Stop waits");
			world.settle({ ...SETTINGS, ended: true });
			await eventually(() => open.closing, Boolean);
			model.release();
			await eventually(
				() => world.closes(),
				(count) => count === 1,
			);
			assert.deepEqual(world.errors, [], "no routine failure");
		} finally {
			release();
			model.release();
			await world.close(context);
		}
	});

	await it("archives an idle subagent again after a restore while another Stop waits", async () => {
		const { world, hold, waiting, release } = await archiveWorld();
		const second = heldAnswer("second");
		const restored = heldAnswer("restored");
		const last = heldAnswer("last");
		try {
			const open = await world.harness(context);
			await open.ready(context);
			const durable = open.durable;
			const make = () => durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			const a = await make();
			const b = await make();
			const c = await make();
			const key = conversationKey(a.id);
			const secondKey = conversationKey(b.id);
			const lastKey = conversationKey(c.id);
			const count = async (id: ConversationId): Promise<number> =>
				(await durable.snapshot(StopsDoc, id, context))?.count ?? 0;
			const settings = await world.host.registry(SessionSettings, context);
			const harness = await world.host.registry(SessionHarness, context);
			const Carrier = carrier({ settings, harness, given: UNSET_GIVEN });
			FAUX.setResponses([second.respond, last.respond, restored.respond]);
			const input = { author: SENDER, text: "start", requestId: "r" };
			await open.submit(secondKey, input, context);
			await second.entered;
			await open.submit(lastKey, input, context);
			await last.entered;
			const archived = { name: "test", archived: true as const };
			const other = { name: "second", archived: true as const };
			hold();
			world.settle({
				...SETTINGS,
				conversations: new Map([
					[key, archived],
					[secondKey, other],
				]),
			});
			await waiting;
			world.settle({
				...SETTINGS,
				conversations: new Map<ConversationKey, { name: string; archived?: true }>([
					[key, { name: "test" }],
					[secondKey, other],
				]),
			});
			await until(settings, (now) => now?.known === true && now.conversations.get(key)?.archived !== true, context);
			const author = { kind: "conversation", conversation: SETTINGS.main, name: "main", main: true } as const;
			const task = await durable.commit(
				(tx) =>
					tx.createTask(
						Carrier,
						{
							to: a.id,
							name: "test",
							text: "work after restore",
							first: false,
							author,
							waits: { reply: false, archive: false },
						},
						{ ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true },
					),
				context,
			);
			await restored.entered;
			const restoredRun = defined((await durable.snapshot(LiveDoc, a.id, context))?.run, "restored run");
			release();
			await eventually(
				() => count(b.id),
				(n) => n === 1,
			);
			assert.equal(await count(a.id), 0);
			const secondRun = defined((await durable.snapshot(LiveDoc, b.id, context))?.run, "second run");
			await eventually(
				async () => (await durable.getTask(secondRun.taskId, context))?.abortRequested === true,
				Boolean,
			);
			world.settle({
				...SETTINGS,
				conversations: new Map([
					[key, archived],
					[secondKey, other],
					[lastKey, { name: "last", archived: true as const }],
				]),
			});
			await until(
				settings,
				(now) =>
					now?.known === true &&
					now.conversations.get(key)?.archived === true &&
					now.conversations.get(lastKey)?.archived === true,
				context,
			);
			second.release();
			await eventually(
				async () =>
					(await durable.getTask(restoredRun.taskId, context))?.abortRequested === true || (await count(c.id)) > 0,
				Boolean,
			);
			restored.release();
			const result = (await durable.waitForTask(task, context)).state.outcome;
			assert.equal(result.status, "completed");
			await eventually(
				() => count(c.id),
				(n) => n === 1,
			);
			last.release();
			await durable.waitForIdle(context);
			assert.deepEqual(
				{
					stops: [await count(a.id), await count(b.id), await count(c.id)],
					result: result.result?.state,
					errors: world.errors,
				},
				{ stops: [1, 1, 1], result: "stopped", errors: [] },
				"the restore freed A for its second archive",
			);
		} finally {
			release();
			second.release();
			restored.release();
			last.release();
			await world.close(context);
		}
	});

	await it("gives way to the session's end while an admitted archive Stop waits for its model", async () => {
		const { world } = await archiveWorld();
		const first = heldAnswer("first");
		const second = heldAnswer("second");
		try {
			const open = await world.harness(context);
			await open.ready(context);
			const durable = open.durable;
			const a = await durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			const b = await durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			FAUX.setResponses([first.respond, second.respond]);
			const input = { author: SENDER, text: "start", requestId: "r" };
			await open.submit(conversationKey(a.id), input, context);
			await first.entered;
			await open.submit(conversationKey(b.id), input, context);
			await second.entered;
			const run = defined((await durable.snapshot(LiveDoc, a.id, context))?.run, "first run");
			world.settle({
				...SETTINGS,
				conversations: new Map([
					[conversationKey(a.id), { name: "first", archived: true as const }],
					[conversationKey(b.id), { name: "second", archived: true as const }],
				]),
			});
			await eventually(async () => (await durable.getTask(run.taskId, context))?.abortRequested === true, Boolean);
			world.settle({ ...SETTINGS, ended: true });
			await eventually(() => open.closing, Boolean);
			first.release();
			second.release();
			await eventually(
				() => world.closes(),
				(n) => n === 1,
			);
			assert.deepEqual(world.errors, [], "closing Durable ends the archive follower's work");
		} finally {
			first.release();
			second.release();
			await world.close(context);
		}
	});

	await it("skips an archived row with no conversation and stops the archived runs after it", async () => {
		const { world } = await archiveWorld();
		const model = heldAnswer("done");
		try {
			const open = await world.harness(context);
			await open.ready(context);
			const other = await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			FAUX.setResponses([model.respond]);
			await open.submit(conversationKey(other.id), { author: SENDER, text: "start", requestId: "r" }, context);
			await model.entered;
			const archived = { name: "gone", archived: true as const };
			world.settle({
				...SETTINGS,
				conversations: new Map([
					[ids.conversation("777"), archived],
					[conversationKey(other.id), { ...archived, name: "running" }],
				]),
			});
			await eventually(
				async () => (await open.durable.snapshot(StopsDoc, other.id, context))?.count ?? 0,
				(count) => count === 1,
			);
			model.release();
			await open.durable.waitForIdle(context);
			assert.deepEqual(world.errors, [], "no routine failure");
			const live = await open.durable.snapshot(LiveDoc, other.id, context);
			assert.equal(live?.runFailure?.reason, "aborted", "the running one stopped");
		} finally {
			model.release();
			await world.close(context);
		}
	});
});
