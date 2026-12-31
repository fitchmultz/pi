// The providers on the real harness (target §6, §7): a session's worker linked to the server, holding test
// model providers (`testModelProvider`) as the session's worker: a first submit waits for `ready` and reaches the model
// the session chose through the provider registered under the thing's id (`ModelRef { provider: <thing>, modelId }`);
// a second model provider of the same kind is a second provider; a changed model is configured only once its
// definition is in, so the next submit runs on it (never `no_model`).

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as deadline } from "node:timers/promises";
import {
	type Context,
	BACKGROUND_CONTEXT as context,
	contribute,
	defineFacet,
	until,
	type WorkspaceId,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ids, ROOT_CONVERSATION, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-roam/v1/worker";
import type { KnownSettings, OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	type HeldThing,
	HeldThings,
	InterfaceHarnessParts,
	interfaceSlot,
	SessionModelCatalog,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { FAUX_MODELS, FauxModelProvider, fauxServer, fauxWorker, scripted } from "../../../test/faux-model-provider.ts";
import { SENDER } from "../../../test/harness-world.ts";
import { ModelDefinitions } from "../contract.server.ts";
import { type ModelId, ModelProvider, type ProviderId, SessionModels } from "../contract.ts";
import { ModelProviderCode } from "../contract.worker.ts";
import { own } from "./own-ids.ts";
import { type ProvidersServer, providersServer } from "./server-world.ts";
import { type WorkerWorld, workerWorld } from "./worker-world.ts";

let s: ProvidersServer;
let worker: WorkerWorld | undefined;

beforeEach(async () => {
	s = await providersServer([], [{ name: "pi.test-model-provider", facet: fauxServer }]);
});

afterEach(async () => {
	await worker?.close(context);
	worker = undefined;
	await s.close();
});

/** Holds model provider `thing` of the test kind on `w` as the session's worker, live. */
async function held(
	w: WorkerWorld,
	workspace: WorkspaceId,
	thing: ProviderId,
	holdContext: Context,
): Promise<HeldThing> {
	const ref = w.host.hold(FauxModelProvider.contract, { workspace, thing }, holdContext);
	await until(ref.state, (state) => state.kind === "live", within("the model provider's hold", context));
	return {
		thing,
		workspace,
		depth: 0,
		kind: FauxModelProvider.name,
		implements: ModelProvider.name,
		ref: ref as unknown as HeldThing["ref"],
		granted: ref.granted,
	};
}

/** The interface part's slot: where the sessions plugin's holding lists the model providers for this plugin's part. */
const PROVIDERS_SLOT = interfaceSlot(ModelProvider.name, "pi.providers");

/** A holding's lists of `things` (model providers of the test kind): under their kind, and at the interface part's slot. */
const listed = (things: readonly HeldThing[]) =>
	new Map([
		[FauxModelProvider.name, things],
		[PROVIDERS_SLOT, things],
	]);

/** Settings choosing `model` of `provider`. */
const choosing = (provider: ProviderId, model: ModelId): KnownSettings => ({
	model: { provider, model, thinking: "off" },
	location: null,
	conversations: new Map(),
	known: true,
	ended: false,
	main: ids.conversation("1"),
});

/** Submits `text` and waits for its answer. */
async function answerTo(harness: OpenHarness, text: string, requestId: string, conversation?: ConversationKey) {
	const id = await harness.submit(conversation, { text, requestId, author: SENDER }, context);
	return (await harness.durable.submission(id, context))!.wait(within(`the answer to ${text}`, context));
}

/** Submits `text` to the main conversation and waits for it to settle: its status. */
async function submitted(harness: OpenHarness, text: string, requestId: string): Promise<string> {
	return (await answerTo(harness, text, requestId)).status;
}

describe("the providers on the real harness", () => {
	it("runs a first submit on the session's model through the provider under the thing's id", async () => {
		const ann = await s.person("Ann");
		const session = await s.session("s1");
		const thing = await testModelProvider(s, { workspace: session, by: ann, script: ["hello"] }, context);
		worker = await workerWorld(s.host, session, context);
		const { context: holds } = withCancel(context);
		worker.hold({
			things: listed([await held(worker, session, thing, holds)]),
		});
		worker.settle(choosing(thing, own.model("faux-1")));
		const harness = await worker.harness(context);
		assert.equal(await submitted(harness, "hi", "r1"), "done");
	});

	it("keeps two model providers of one kind apart, and configures a changed model once its definition is in", async () => {
		const ann = await s.person("Ann");
		const session = await s.session("s1");
		const one = await testModelProvider(s, { workspace: session, by: ann, script: ["one"], name: "One" }, context);
		const two = await testModelProvider(s, { workspace: session, by: ann, script: ["two"], name: "Two" }, context);
		worker = await workerWorld(s.host, session, context);
		const { context: holds } = withCancel(context);
		const things = [await held(worker, session, one, holds), await held(worker, session, two, holds)];
		worker.hold({ things: listed(things) });
		worker.settle(choosing(one, own.model("faux-1")));
		const harness = await worker.harness(context);
		assert.equal(await submitted(harness, "first", "r1"), "done");
		// Another model provider's model whose definition the worker doesn't hold yet: the next submit runs on it.
		worker.settle({
			...choosing(one, own.model("faux-1")),
			conversations: new Map([
				[ROOT_CONVERSATION, { model: { provider: two, model: own.model("faux-thinking"), thinking: "low" } }],
			]),
		});
		assert.equal(await submitted(harness, "second", "r2"), "done");
		const root = (await harness.durable.conversation(ROOT_CONVERSATION_ID, context))!;
		assert.deepEqual((await root.agent(context)).model, { provider: two, modelId: "faux-thinking" });
	});

	// Two definitions arriving together give the part twice: the first give's settings watch, replaced while it
	// attached, must not be started (an unhandled `Watch is stopped` ended the worker).
	it("starts with two models in use at once (the session's and the main conversation's) without a failure", async () => {
		const ann = await s.person("Ann");
		const session = await s.session("s1");
		const thing = await testModelProvider(s, { workspace: session, by: ann }, context);
		worker = await workerWorld(s.host, session, context);
		const { context: holds } = withCancel(context);
		worker.hold({ things: listed([await held(worker, session, thing, holds)]) });
		worker.settle({
			...choosing(thing, own.model("faux-1")),
			conversations: new Map([
				[ROOT_CONVERSATION, { model: { provider: thing, model: own.model("faux-thinking"), thinking: "low" } }],
			]),
		});
		assert.equal(await submitted(await worker.harness(context), "hi", "r1"), "done");
	});

	it("lets a give replaced at once go without starting its settings watch", async () => {
		const ann = await s.person("Ann");
		const session = await s.session("s1");
		const thing = await testModelProvider(s, { workspace: session, by: ann }, context);
		worker = await workerWorld(s.host, session, context);
		const { context: holds } = withCancel(context);
		const one = await held(worker, session, thing, holds);
		const part = (await worker.host.registry(InterfaceHarnessParts, context)).value.get(ModelProvider.name)![0]!.value
			.part;
		// The part's own call, as the harness makes it; its objects are only read by its effect.
		const stop = part([one] as never, {} as never).again!(() => {});
		stop();
		await new Promise<void>((resolve) => setImmediate(resolve));
	});

	it("makes a submit wait for a changed model whose definition is delayed (Astra)", async () => {
		await s.close();
		const began = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		// The faux kind's definitions, the second model's held back (first by plugin name: this one wins the kind).
		const definitions = defineFacet((_host, self) =>
			self.contribute(ModelDefinitions, [
				{
					kind: FauxModelProvider.name,
					definition: async (_thing, model) => {
						if (model === "faux-thinking") {
							began.resolve();
							await finish.promise;
						}
						return FAUX_MODELS.find(({ id }) => id === model);
					},
				},
			]),
		);
		s = await providersServer(
			[],
			[
				{ name: "a-definitions", facet: definitions },
				{ name: "pi.test-model-provider", facet: fauxServer },
			],
		);
		try {
			const ann = await s.person("Ann");
			const session = await s.session("s1");
			const thing = await testModelProvider(s, { workspace: session, by: ann }, context);
			worker = await workerWorld(s.host, session, context);
			const { context: holds } = withCancel(context);
			worker.hold({
				things: listed([await held(worker, session, thing, holds)]),
			});
			worker.settle(choosing(thing, own.model("faux-1")));
			const harness = await worker.harness(context);
			assert.equal(await submitted(harness, "one", "r1"), "done");
			worker.settle({
				...choosing(thing, own.model("faux-1")),
				conversations: new Map([
					[ROOT_CONVERSATION, { model: { provider: thing, model: own.model("faux-thinking"), thinking: "low" } }],
				]),
			});
			await began.promise;
			const second = submitted(harness, "two", "r2");
			const early = await Promise.race([second.then(() => true), deadline(1000, false)]);
			finish.resolve();
			assert.equal(await second, "done");
			assert.equal(early, false, "the second submit finished with its model's definition still pending");
			const root = (await harness.durable.conversation(ROOT_CONVERSATION_ID, context))!;
			assert.deepEqual((await root.agent(context)).model, { provider: thing, modelId: "faux-thinking" });
		} finally {
			finish.resolve();
		}
	});

	it("runs the next request on a kind's new request code once its plugin reloads (Astra)", async () => {
		const ann = await s.person("Ann");
		const session = await s.session("s1");
		const thing = await testModelProvider(s, { workspace: session, by: ann }, context);
		worker = await workerWorld(s.host, session, context);
		const { context: holds } = withCancel(context);
		worker.hold({
			things: listed([await held(worker, session, thing, holds)]),
		});
		worker.settle(choosing(thing, own.model("faux-1")));
		const harness = await worker.harness(context);
		assert.equal(await submitted(harness, "one", "r1"), "done");
		let loads = 0;
		const next = {
			kind: FauxModelProvider.name,
			load: async () => {
				loads++;
				return scripted();
			},
		};
		await worker.reload(
			"pi.test-model-provider",
			defineFacet((_host, self) => {
				thingHarness(self, FauxModelProvider);
				self.contribute(ModelProviderCode, [next]);
			}),
			context,
		);
		assert.equal(
			(await worker.host.registry(ModelProviderCode, context)).value.get(FauxModelProvider.name)?.value,
			next,
		);
		assert.equal(await submitted(harness, "two", "r2"), "done");
		assert.equal(loads, 1);
	});

	it("restores a selected model when its kind's request code returns after a reload gap", async () => {
		const ann = await s.person("Ann");
		const session = await s.session("s1");
		const thing = await testModelProvider(s, { workspace: session, by: ann }, context);
		const w = await workerWorld(s.host, session, context);
		worker = w;
		const { context: holds, cancel } = withCancel(context);
		const model = own.model("faux-1");
		const release = Promise.withResolvers<void>();
		// Only the request code changes. The server still offers the same definition through the same live Use hold.
		const facet = (open: () => Promise<void>) =>
			defineFacet((host) =>
				contribute(host, "pi.test-model-provider.request-code", (object) => {
					object.open(open, () => {});
					object.contribute(ModelProviderCode, [{ kind: FauxModelProvider.name, load: async () => scripted() }]);
				}),
			);
		try {
			await w.reload(
				"pi.test-model-provider",
				facet(async () => {}),
				context,
			);
			const code = await w.host.registry(ModelProviderCode, context);
			await until(code, (value) => value.has(FauxModelProvider.name), within("initial request code", context));
			const provider = await held(w, session, thing, holds);
			w.hold({ things: listed([provider]) });
			w.settle(choosing(thing, model));
			const harness = await w.harness(context);
			const catalog = await w.host.registry(SessionModelCatalog, context);
			const waitForWithdrawal = () =>
				until(
					catalog,
					(value) => value?.harness === harness && value.models.getModel(thing, model) === undefined,
					within("model withdrawn", context),
				);
			assert.equal(await submitted(harness, "first", "r1"), "done");
			await w.reload(
				"pi.test-model-provider",
				facet(() => release.promise),
				context,
			);
			await until(code, (value) => !value.has(FauxModelProvider.name), within("request code withdrawn", context));
			await waitForWithdrawal();
			release.resolve();
			await until(code, (value) => value.has(FauxModelProvider.name), within("replaced request code", context));
			const resumed = await answerTo(harness, "after reload", "r2");
			assert.equal(
				resumed.status,
				"done",
				`the selected model answered after request code returned: ${resumed.status === "unanswered" ? resumed.reason : resumed.status}`,
			);
			assert.equal(harness.models.getModel(thing, model)?.id, model);

			await w.reload(
				"pi.test-model-provider",
				defineFacet(() => {}),
				context,
			);
			await waitForWithdrawal();
			assert.equal(code.value.has(FauxModelProvider.name), false);
			assert.equal(provider.ref.state.value.kind, "live");
			assert.equal(provider.granted.has("use"), true);
			const withdrawn = await answerTo(harness, "after withdrawal", "r3");
			assert.equal(withdrawn.status, "unanswered");
			assert.equal(withdrawn.reason, "no_model");
			const root = (await harness.durable.conversation(ROOT_CONVERSATION_ID, context))!;
			assert.deepEqual((await root.agent(context)).model, { provider: thing, modelId: model });
		} finally {
			release.resolve();
			cancel();
		}
	});

	it("waits only for the conversation whose model provider is reloading", async () => {
		const ann = await s.person("Ann");
		const session = await s.session("s1");
		const thing = await testModelProvider(s, { workspace: session, by: ann }, context);
		const other = await testModelProvider(s, { workspace: session, by: ann }, context);
		const w = await workerWorld(s.host, session, context);
		worker = w;
		const { context: holds, cancel } = withCancel(context);
		try {
			const provider = await held(w, session, thing, holds);
			const healthy = await held(w, session, other, holds);
			const model = own.model("faux-1");
			const picked = choosing(other, model);
			const reloadingModel = { provider: thing, model, thinking: "off" } as const;
			w.hold({ things: listed([provider, healthy]) });
			w.settle(picked);
			const harness = await w.harness(context);
			const branch = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			const key = conversationKey(branch.id);
			const settings: KnownSettings = {
				...picked,
				conversations: new Map([
					[ROOT_CONVERSATION, { model: picked.model }],
					[key, { model: reloadingModel }],
				]),
			};
			w.settle(settings);
			assert.equal((await answerTo(harness, "first", "r1", key)).status, "done");
			assert.deepEqual((await branch.agent(context)).model, { provider: thing, modelId: model });
			const catalog = await w.host.registry(SessionModelCatalog, context);
			const offered = await w.host.get(SessionModels, { workspace: session, agents: "own" }, holds);
			const code = await w.host.registry(ModelProviderCode, context);
			w.hold({ things: listed([healthy]), reloading: new Set([thing]) });
			await until(
				catalog,
				(value) => value?.harness === harness && value.models.getModel(thing, model) === undefined,
				within("worker model withdrawn", context),
			);
			await until(offered.complete, Boolean, within("server model list complete", context));
			assert.ok(offered.providers.value.includes(thing));
			assert.deepEqual(await offered.definition!({ provider: thing, model }, context), FAUX_MODELS[0]);
			assert.equal(code.value.has(FauxModelProvider.name), true);

			// Another reload withdraws and restores the request code before the very same Use hold recovers.
			await w.reload(
				"pi.test-model-provider",
				defineFacet(() => {}),
				context,
			);
			assert.equal(code.value.has(FauxModelProvider.name), false);
			await w.reload("pi.test-model-provider", fauxWorker, context);
			assert.equal(code.value.has(FauxModelProvider.name), true);

			// A new conversation keeps the default it was made with, even if that model isn't offered yet.
			w.settle({ ...settings, model: reloadingModel });
			await harness.ready(holds);
			const created = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			assert.equal((await created.agent(context)).model, undefined);
			w.settle(settings);
			await harness.ready(holds);

			const send = (conversation: ConversationKey, text: string, requestId: string) => {
				let admitted = false;
				const answer = harness
					.submit(conversation, { text, requestId, author: SENDER }, within(`submit ${text}`, holds))
					.then(async (id) => {
						admitted = true;
						return (await harness.durable.submission(id, context))!.wait(within(`answer ${text}`, holds));
					});
				void answer.catch(() => {});
				return {
					answer,
					get admitted() {
						return admitted;
					},
				};
			};
			const waiting = send(key, "during reload", "r2");
			const first = send(conversationKey(created.id), "first input while reloading", "r5");
			const unaffected = await answerTo(harness, "healthy during reload", "r3");
			assert.equal(unaffected.status, "done", "an unrelated conversation answers while the provider is reloading");
			const admittedBeforeHandOver = waiting.admitted;
			// Run a Durable turn while the replacement holding is unpublished. The pending harness send
			// must still wait for its provider while Durable makes progress on the old holding.
			const holding = await w.host.registry(HeldThings, context);
			w.hold(undefined);
			await until(holding, (value) => value === undefined, within("the holding hand-over", holds));
			const main = (await harness.durable.conversation(ROOT_CONVERSATION_ID, context))!;
			const work = await main.submit({ type: "input", content: "work during hand-over" }, context);
			const duringHandOver = await work.wait(within("Durable work during hand-over", holds));
			const admittedDuringHandOver = waiting.admitted;
			const admittedFirst = first.admitted;
			w.hold({ things: listed([provider, healthy]) });
			const answer = await waiting.answer;
			const outcome = answer.status === "unanswered" ? answer.reason : answer.status;
			assert.ok(!admittedBeforeHandOver, `ready during provider reload: ${outcome}`);
			assert.ok(!admittedDuringHandOver, `ready during holding hand-over: ${outcome}`);
			assert.equal(answer.status, "done");
			assert.equal(duringHandOver.status, "done");
			const firstAnswer = await first.answer;
			assert.ok(
				!admittedFirst,
				`ready before the creation-time model returned: ${firstAnswer.status === "unanswered" ? firstAnswer.reason : firstAnswer.status}`,
			);
			assert.equal(firstAnswer.status, "done");
			assert.deepEqual((await created.agent(context)).model, { provider: thing, modelId: model });

			const by = { kind: "person", person: ann.person } as const;
			await s.things.setRole(
				{ workspace: session, thing, party: { kind: "agent", session }, role: "none", source: by, by },
				context,
			);
			await until(provider.ref.state, (state) => state.kind === "failed", within("Use withdrawn", context));
			w.hold({ things: listed([healthy]) });
			const withdrawn = await answerTo(harness, "after losing Use", "r4", key);
			assert.equal(withdrawn.status, "unanswered");
			assert.equal(withdrawn.reason, "no_model");
		} finally {
			cancel();
		}
	});

	it("makes a submit already waiting for another part follow a model chosen meanwhile (Astra's recheck)", async () => {
		await s.close();
		const began = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const definitions = defineFacet((_host, self) =>
			self.contribute(ModelDefinitions, [
				{
					kind: FauxModelProvider.name,
					definition: async (_thing, model) => {
						if (model === "faux-thinking") {
							began.resolve();
							await finish.promise;
						}
						return FAUX_MODELS.find(({ id }) => id === model);
					},
				},
			]),
		);
		s = await providersServer(
			[],
			[
				{ name: "a-definitions", facet: definitions },
				{ name: "pi.test-model-provider", facet: fauxServer },
			],
		);
		try {
			const ann = await s.person("Ann");
			const session = await s.session("s1");
			const thing = await testModelProvider(s, { workspace: session, by: ann }, context);
			worker = await workerWorld(s.host, session, context);
			const { context: holds } = withCancel(context);
			worker.hold({
				things: listed([await held(worker, session, thing, holds)]),
			});
			worker.settle(choosing(thing, own.model("faux-1")));
			const harness = await worker.harness(context);
			assert.equal(await submitted(harness, "one", "r1"), "done");
			// Another part of the faux kind whose readiness the next submit waits for.
			const other = Promise.withResolvers<void>();
			const otherStarted = Promise.withResolvers<void>();
			await worker.reload(
				"pi.test-model-provider",
				defineFacet((_host, self) => {
					thingHarness(self, FauxModelProvider, () => ({
						ready: async () => {
							otherStarted.resolve();
							await other.promise;
						},
					}));
					self.contribute(ModelProviderCode, [{ kind: FauxModelProvider.name, load: async () => scripted() }]);
				}),
				context,
			);
			const second = submitted(harness, "two", "r2");
			await otherStarted.promise;
			worker.settle({
				...choosing(thing, own.model("faux-1")),
				conversations: new Map([
					[ROOT_CONVERSATION, { model: { provider: thing, model: own.model("faux-thinking"), thinking: "low" } }],
				]),
			});
			await began.promise;
			other.resolve();
			const early = await Promise.race([second.then(() => true), deadline(1000, false)]);
			finish.resolve();
			assert.equal(await second, "done");
			assert.equal(early, false, "the waiting submit finished on the earlier model");
			const root = (await harness.durable.conversation(ROOT_CONVERSATION_ID, context))!;
			assert.deepEqual((await root.agent(context)).model, { provider: thing, modelId: "faux-thinking" });
		} finally {
			finish.resolve();
		}
	});
});
