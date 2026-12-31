// The figures on a real worker feed follow Durable's context, not the redacted or paged transcript.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	obj,
	plugin,
	until,
	type Watchable,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { within } from "@earendil-works/pi-roam/v1/testing";
import {
	type Api,
	type Conversation,
	ConversationTranscript,
	type ConversationView,
	type EntryDraft,
	type EntryId,
	estimateContext,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	type Harness,
	type Model,
} from "@earendil-works/pi-roam/v1/worker";
import { CHOICE, harnessWorld, holdingOf, PROVIDER, partFacet, SETTINGS } from "../../../test/harness-world.ts";
import { serveAgentConversation } from "../agent-conversation.ts";
import { AgentConversation, type ContextUsage } from "../contract.ts";

const conversations = { name: "pi.sessions", facet: defineFacet((host) => serveAgentConversation(host)) };
const modelKind = plugin("test.context").thing("provider", { version: 1, ticks: {}, input: obj({}) });

/** A worker with a scripted provider that can return a genuine native-summary block of the requested API. */
async function fixture(api?: "openai-responses" | "anthropic-messages") {
	const faux = fauxProvider({
		...(api === undefined ? {} : { api }),
		provider: CHOICE.provider,
		models: [
			{ id: CHOICE.model, contextWindow: 464_000, maxTokens: 64_000 },
			{ id: "second", contextWindow: 464_000, maxTokens: 64_000 },
		],
	});
	const world = await harnessWorld(context, {
		facets: [conversations, partFacet("test.context", modelKind, () => ({ providers: [faux.provider] }))],
		holding: holdingOf({ [modelKind.name]: [PROVIDER] }),
		settings: SETTINGS,
	});
	const harness = await world.harness(context);
	await harness.ready(context);
	const root = await harness.durable.root(context);
	const model = harness.models.getModel(CHOICE.provider, CHOICE.model);
	assert.ok(model);
	if (api !== undefined) {
		Object.assign(model, {
			compat: {
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsAdditionalTools: true,
			},
		});
	}
	return {
		world,
		root,
		durable: harness.durable,
		model,
		async turn(content: string, answer: FauxResponseStep, conversation: Conversation = root) {
			faux.appendResponses([answer]);
			const submission = await conversation.submit({ type: "input", content }, context);
			const outcome = await submission.wait(context);
			assert.equal(outcome.status, "done");
		},
		summarize: (response: FauxResponseStep) => faux.appendResponses([response]),
	};
}

type ReadView = (at: EntryId | undefined, matches?: (view: ConversationView) => boolean) => Promise<ConversationView>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Check the feed fields used by the transcript window and meter. */
function isView(value: unknown): value is ConversationView {
	if (!isRecord(value)) {
		return false;
	}
	const { conversation, entries, before, docs } = value;
	return (
		isRecord(conversation) &&
		"id" in conversation &&
		typeof conversation.id === "number" &&
		Array.isArray(entries) &&
		entries.every((entry: unknown) => isRecord(entry) && "id" in entry && typeof entry.id === "number") &&
		(before === undefined || typeof before === "number") &&
		isRecord(docs)
	);
}

async function reading<T>(
	world: Awaited<ReturnType<typeof fixture>>["world"],
	conversation: Conversation,
	run: (read: ReadView, raw: Watchable<unknown>) => Promise<T>,
) {
	return world.host.root(async (ctx) => {
		const feed = withTicks(
			await ctx.get(AgentConversation, { session: world.session, conversation: conversationKey(conversation.id) }),
			"read",
		);
		assert.ok(feed !== undefined);
		return run(async (at, matches) => {
			const value = await until(
				feed.view,
				(view) =>
					isView(view) &&
					view.entries.at(-1)?.id === at &&
					isRecord(view.docs["pi.context-usage"]) &&
					(matches?.(view) ?? true),
				within("the worker's estimate for the observed tail", ctx),
			);
			assert.ok(isView(value));
			return value;
		}, feed.view);
	}, context);
}

function usage(view: Pick<ConversationView, "docs">): ContextUsage {
	const measure = view.docs["pi.context-usage"];
	assert.ok(isRecord(measure), "the view carries the worker's active-context estimate");
	const { tokens, model } = measure;
	assert.ok(typeof tokens === "number");
	if (model === null) {
		return { tokens, model };
	}
	assert.ok(isRecord(model));
	const { provider, model: id } = model;
	assert.ok(typeof provider === "string" && typeof id === "string");
	return { tokens, model: { provider, model: id } };
}

async function paired(conversation: Conversation, model: Model<Api>, read: ReadView) {
	const latest = (await conversation.entries({}, 1, undefined, context)).items.at(0);
	const view = await read(latest?.id, (next) => usage(next).model?.model === model.id);
	const active = await conversation.context(context);
	assert.equal(usage(view).tokens, estimateContext(active, [], model));
	return { view, active, tokens: usage(view).tokens };
}

async function compact(durable: Harness, conversation: Conversation) {
	const task = await conversation.compact(undefined, context);
	const outcome = (await durable.waitForTask(task, context)).state.outcome;
	assert.equal(outcome.status, "completed", JSON.stringify(outcome));
}

await describe("the worker's context meter", async () => {
	for (const [scope, api] of [
		["window", "openai-responses"],
		["prefix", "anthropic-messages"],
	] as const) {
		await it(`matches Durable across a provider ${scope} summary and the next request`, async (t) => {
			const f = await fixture(api);
			t.after(() => f.world.close(context));
			const { root, model, durable } = f;
			await root.configure(
				{
					compaction: {
						providerSummary: scope,
						reserveTokens: 64_000,
						keepRecentTokens: 30_000,
						backgroundTokens: 0,
					},
				},
				context,
			);
			const transcript = new ConversationTranscript(() => {
				throw new Error("The context figure must not need earlier pages");
			});
			await reading(f.world, root, async (read) => {
				for (let i = 0; i < 3; i++) {
					await f.turn("x".repeat(scope === "window" ? 42_000 : 35_000), fauxAssistantMessage("ok"));
				}
				const reasoning = {
					type: "thinking",
					thinking: "y".repeat(3500),
					thinkingSignature: JSON.stringify({
						type: "reasoning",
						id: "rs_123",
						summary: [{ type: "summary_text", text: "y".repeat(3500) }],
						encrypted_content: "s".repeat(3396),
					}),
				} as const;
				await f.turn(
					"x".repeat(scope === "window" ? 42_000 : 34_986),
					scope === "window"
						? fauxAssistantMessage([reasoning, { type: "text", text: "ok" }])
						: fauxAssistantMessage("ok"),
				);
				const before = await paired(root, model, read);
				transcript.merge(before.view);
				f.summarize({
					...fauxAssistantMessage(""),
					providerSummary: {
						provider: model.underlyingProvider ?? model.provider,
						api,
						model: model.id,
						block:
							scope === "window"
								? { type: "compaction", encrypted_content: "opaque" }
								: { type: "compaction", content: "summary", signature: "signed" },
						outputTokens: 450,
					},
				});
				await compact(durable, root);
				const after = await paired(root, model, read);
				assert.equal(after.active.messages[0]?.role, "system");
				assert.equal(after.active.messages[0].providerSummary?.outputTokens, 450);
				assert.ok(after.tokens < before.tokens, "the native summary replaced part of the prompt");
				assert.equal(usage(transcript.merge(after.view)).tokens, after.tokens);

				const next = "z".repeat(Math.floor((393_500 - after.tokens) * 3.5));
				await f.turn(next, async (_transcript, options) => {
					assert.equal(options?.providerSummary, undefined, "this request is an answer, not another compaction");
					const live = await paired(root, model, read);
					assert.ok(live.tokens < 400_001, "the context meter is below the blocking threshold");
					assert.equal(usage(transcript.merge(live.view)).tokens, live.tokens);
					return fauxAssistantMessage("ok");
				});
				const settled = await paired(root, model, read);
				assert.equal(usage(transcript.merge(settled.view)).tokens, settled.tokens);
			});
		});
	}

	await it("drops a measured prefix affected by a later edit and keeps an unaffected measurement", async (t) => {
		const f = await fixture();
		t.after(() => f.world.close(context));
		const { root, model } = f;
		await f.turn("x".repeat(70), fauxAssistantMessage("a".repeat(7)));
		const early = estimateContext(await root.context(context), [], model);
		await f.turn("y".repeat(35_000), fauxAssistantMessage("b".repeat(7)));
		const input = (await root.context(context)).entries.findLast((entry) => entry.kind === "pi.user");
		assert.ok(input?.model);
		const original = input.model;
		await reading(f.world, root, async (read) => {
			const before = await paired(root, model, read);
			const append = async (entry: EntryDraft) => {
				assert.equal((await (await root.submit({ type: "write", entry }, context)).wait(context)).status, "done");
			};
			await append({ kind: "test.note" });
			assert.equal((await paired(root, model, read)).tokens, before.tokens, "a display-only append preserves usage");
			await append({ kind: "test.edit", edits: [{ target: input.id, action: "omit" }] });
			const edited = await paired(root, model, read);
			assert.equal(
				edited.tokens,
				early + 2,
				"the earlier real answer's measured usage plus the later answer's text",
			);
			await append({
				kind: "test.edit",
				edits: [{ target: input.id, action: "replace", messages: original }],
			});
			assert.equal(
				(await paired(root, model, read)).tokens,
				before.tokens,
				"restoring the prefix restores its measure",
			);
		});
	});

	await it("opens after the measured answer left the window and updates on a model switch, fork, and reset", async (t) => {
		const f = await fixture();
		t.after(() => f.world.close(context));
		const { root, model, durable } = f;
		await f.turn("x".repeat(35_000), fauxAssistantMessage("ok"));
		const answer = (await root.entries({}, 1, undefined, context)).items.at(0);
		assert.ok(answer);
		const first = estimateContext(await root.context(context), [], model);
		const transcript = new ConversationTranscript(() => {
			throw new Error("Measuring the context does not request missing pages");
		});
		await reading(f.world, root, async (read) => {
			transcript.merge(await read(answer.id));
		});
		for (let i = 0; i < 280; i++) {
			const write = await root.submit({ type: "write", entry: { kind: "test.note" } }, context);
			assert.equal((await write.wait(context)).status, "done");
		}
		// Count native reads on the worker's fresh conversation handle, not the control reads on `root`.
		const attach = durable.conversation.bind(durable);
		let reads = 0;
		t.mock.method(durable, "conversation", async (...args: Parameters<Harness["conversation"]>) => {
			const conversation = await attach(...args);
			if (conversation?.id === root.id) {
				const read = conversation.context.bind(conversation);
				t.mock.method(conversation, "context", (...contextArgs: Parameters<Conversation["context"]>) => {
					reads++;
					return read(...contextArgs);
				});
			}
			return conversation;
		});
		await reading(f.world, root, async (read) => {
			const { view, tokens } = await paired(root, model, read);
			assert.ok(view.before !== undefined && view.before >= answer.id);
			assert.equal(tokens, first, "a new reader does not need to page back to the answer");
			const rejoined = transcript.merge(view);
			assert.ok(
				rejoined.items.some((item) => item.kind === "gap"),
				"the resumed transcript missed entries",
			);
			assert.equal(usage(rejoined).tokens, first);

			const calls = reads;
			assert.ok(calls > 0, "the worker read its active context");
			const tail = view.entries.at(-1)?.id;
			const agent = view.docs["pi.agent"];
			await root.configure({ maxTurns: 42 }, context);
			const configured = await read(tail, (next) => next.docs["pi.agent"] !== agent);
			assert.equal(usage(configured).tokens, first);
			assert.equal(reads, calls, "a docs-only change unrelated to context does not read it again");

			const harness = await f.world.harness(context);
			const switched = harness.models.getModel(CHOICE.provider, "second");
			assert.ok(switched);
			await root.configure({ model: { provider: CHOICE.provider, modelId: switched.id } }, context);
			const afterSwitch = await paired(root, switched, read);
			assert.equal(afterSwitch.view.entries.at(-1)?.id, tail, "the model changed without appending entries");
			assert.deepEqual(usage(afterSwitch.view).model, { provider: CHOICE.provider, model: switched.id });
			assert.notEqual(afterSwitch.tokens, first, "the old model's measurement does not apply to the same tail");
			assert.equal(reads, calls + 1, "the model switch reads the active context once");
			await root.configure({ model: { provider: CHOICE.provider, modelId: model.id } }, context);
			await paired(root, model, read);
		});
		const branch = await root.fork(answer.id, { ownership: { kind: "ownerless" } }, context);
		await reading(f.world, branch, async (read) => {
			assert.equal((await paired(branch, model, read)).tokens, first);
			await branch.reset("new handoff", context);
			assert.equal((await paired(branch, model, read)).tokens, 4);
			await branch.reset(undefined, context);
			assert.equal((await paired(branch, model, read)).tokens, 0);
		});
	});

	await it("updates the same saved model and tail when its provider changes or comes online", async (t) => {
		const first = fauxProvider({
			api: "google-generative-ai",
			provider: CHOICE.provider,
			models: [{ id: CHOICE.model }],
		});
		const next = fauxProvider({
			api: "google-interactions",
			provider: CHOICE.provider,
			models: [{ id: CHOICE.model }],
		});
		let offered: typeof first.provider | undefined = first.provider;
		let refresh: (() => void) | undefined;
		const offer = (provider: typeof first.provider) => {
			assert.ok(refresh);
			offered = provider;
			refresh();
		};
		const options = {
			facets: [
				conversations,
				partFacet("test.context", modelKind, () => ({
					providers: offered === undefined ? [] : [offered],
					again: (ask) => {
						refresh = ask;
						return () => undefined;
					},
				})),
			],
			holding: holdingOf({ [modelKind.name]: [PROVIDER] }),
			settings: SETTINGS,
		};
		const world = await harnessWorld(context, options);
		t.after(() => world.close(context));
		const harness = await world.harness(context);
		await harness.ready(context);
		const root = await harness.durable.root(context);
		first.setResponses([fauxAssistantMessage("ok")]);
		const asked = await root.submit({ type: "input", content: "x".repeat(35_000) }, context);
		assert.equal((await asked.wait(context)).status, "done");
		const active = await root.context(context);
		const tail = active.entries.at(-1)?.id;
		const model = harness.models.getModel(CHOICE.provider, CHOICE.model);
		assert.ok(model);
		const previous = estimateContext(active, [], model);
		await reading(world, root, async (read) => {
			assert.equal(usage(await read(tail)).tokens, previous);
			offer(next.provider);
			await harness.ready(context);
			const replacement = harness.models.getModel(CHOICE.provider, CHOICE.model);
			assert.ok(replacement);
			assert.equal(replacement.api, "google-interactions");
			const expected = estimateContext(active, [], replacement);
			assert.notEqual(expected, previous);
			await read(tail, (view) => usage(view).tokens === expected);
		});

		await world.stop(context);
		offered = undefined;
		refresh = undefined;
		const restarted = await harnessWorld(context, {
			...options,
			at: world.path,
			session: world.session,
			server: world.server,
		});
		try {
			const opening = await restarted.harness(context);
			const saved = await opening.durable.root(context);
			await reading(restarted, saved, async (read, raw) => {
				const value = await until(raw, isView, within("the view before its provider is offered", context));
				assert.ok(isView(value));
				assert.equal(value.entries.at(-1)?.id, tail);
				assert.equal(value.docs["pi.context-usage"], null);
				offer(first.provider);
				await opening.ready(context);
				assert.equal(usage(await read(tail)).tokens, previous);
			});
		} finally {
			await restarted.close(context);
		}
	});
});
