// Tool hooks, always-installed extensions, invocation scope, and reloads during an active turn.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	bool,
	type Context,
	BACKGROUND_CONTEXT as context,
	contribute,
	defineFacet,
	obj,
	type PiRoamPrincipal,
	type PluginFacet,
	type Reference,
	SilentTurnEntry,
	STAY_SILENT_TOOL_NAME,
	str,
	until,
	type Writable,
} from "@earendil-works/pi-roam/v1";
import {
	chord,
	defineExtension,
	defineSignal,
	type Extension,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	hold,
	hook,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import { defined } from "../../../test/defined.ts";
import { eventually } from "../../../test/until.ts";
import { conversationKey } from "../contract.ts";
import { HarnessPlugins, type OpenHarness, SessionHarness } from "../contract.worker.ts";
import { defineTool, type HeldThing } from "../harness-part.ts";
import { ConversationSettings } from "../settings.ts";
import { thingHarness } from "../thing-harness.ts";
import { runtimeTools, Tools } from "./runtime-tools.ts";
import {
	extensions,
	type OpenRuntimeWorld,
	runtimeWorlds,
	Sleeper,
	scheduling,
	settled,
	testNames,
	transcript,
} from "./runtime-world.ts";
import {
	gate as completion,
	FAUX,
	HARNESS,
	type HarnessWorld,
	heldId as held,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	partFacet,
	SENDER,
	SETTINGS,
} from "./world.ts";

const openWorlds = runtimeWorlds();

const suites: Promise<void>[] = [];
suites.push(
	describe("the always-installed extensions", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("stay_silent requires a visible reply to direct input but can be silent on a completion with work remaining", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const start = defineTool({
					name: "start_background",
					direct: true,
					description: "Start background work",
					parameters: obj({}),
					async execute(_args, api, ctx) {
						await api.createTask(Sleeper, null, { ownership: { kind: "conversation" }, background: true }, ctx);
						return { output: [{ type: "text", text: "Started." }] };
					},
				});
				const facet = defineFacet((_host, self) =>
					self.contribute(HarnessPlugins, [
						defineExtension({ name: "test.silence", tools: [start], tasks: [Sleeper] }),
					]),
				);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [{ name: "test.silence", facet }],
				});
				const harness = await world.harness(context);
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				const offered = (await root.agent(context)).tools.find((tool) => tool.name === STAY_SILENT_TOOL_NAME);
				assert.deepEqual(defined(offered).callers, ["model"]);
				assert.equal(defined(offered).executionMode, "after-batch");
				const call = (text?: string, startWork = true) =>
					fauxAssistantMessage(
						[
							...(text === undefined ? [] : [fauxText(text)]),
							fauxToolCall(STAY_SILENT_TOOL_NAME, {}),
							...(startWork ? [fauxToolCall(start.name, {})] : []),
						],
						{ stopReason: "toolUse" },
					);
				FAUX.setResponses([call(), fauxAssistantMessage("I have started the first job.")]);
				const first = await harness.submit(
					undefined,
					{ text: "Start the first job", requestId: "first", author: SENDER },
					context,
				);
				assert.equal(await settled(harness, first), "done");
				let { results, answers } = await transcript(harness);
				const refused = (await root.context(context)).messages.find(
					(message) => message.role === "toolResult" && message.toolName === STAY_SILENT_TOOL_NAME,
				);
				assert.ok(refused?.role === "toolResult" && refused.isError);
				assert.match(defined(results.at(-2)), /direct user message/);
				assert.equal(answers.at(-1), "I have started the first job.");

				FAUX.setResponses([
					call("I am starting the second job."),
					fauxAssistantMessage("Extra request after the second job."),
				]);
				const second = await harness.submit(
					undefined,
					{ text: "Start the second job", requestId: "second", author: SENDER },
					context,
				);
				assert.equal(await settled(harness, second), "done");
				({ results, answers } = await transcript(harness));
				assert.deepEqual(results.slice(-2), ["Silent turn accepted.", "Started."]);
				assert.equal(answers.at(-1), "I am starting the second job.");

				FAUX.setResponses([call(undefined, false), fauxAssistantMessage("Extra request after the wake.")]);
				const wake = await harness.submit(
					undefined,
					{
						text: "A job finished",
						requestId: "wake",
						author: {
							kind: "subagent",
							conversation: conversationKey(ROOT_CONVERSATION_ID),
							name: "Worker",
							outcome: "answered",
						},
					},
					context,
				);
				assert.equal(await settled(harness, wake), "done");
				({ results, answers } = await transcript(harness));
				assert.equal(results.at(-1), "Silent turn accepted.");
				assert.equal(answers.at(-1), "I am starting the second job.");
				const [quiet] = (await root.entries({ order: "descending" }, 1, undefined, context)).items;
				assert.ok(SilentTurnEntry.is(quiet));
				assert.deepEqual(quiet.data, { reply: null }, "a new quiet wake cannot resettle the earlier reply");
				const { tasks } = await harness.durable.inspect(context);
				for (const { record } of tasks) {
					if (record.kind === Sleeper.definition.name) {
						await harness.durable.abortTask(record.id, context);
					}
				}
			}),
		);

		cases.push(
			it("stay_silent requires a new visible reply after a direct steer during a tool round", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const entered = completion();
				const release = completion();
				const check = defineTool({
					name: "check_status",
					direct: true,
					description: "Check work in progress",
					parameters: obj({}),
					async execute() {
						entered.resolve();
						await release.promise;
						return { output: [{ type: "text", text: "The build is green." }] };
					},
				});
				const facet = defineFacet((_host, self) =>
					self.contribute(HarnessPlugins, [defineExtension({ name: "test.steer", tools: [check] })]),
				);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [{ name: "test.steer", facet }],
				});
				const harness = await world.harness(context);
				FAUX.setResponses([
					fauxAssistantMessage([fauxText("I'm checking the build."), fauxToolCall(check.name, {})], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage([fauxToolCall(STAY_SILENT_TOOL_NAME, {})], { stopReason: "toolUse" }),
					fauxAssistantMessage("Yes, the build passed."),
				]);
				const first = await harness.submit(
					undefined,
					{ text: "Check the build.", requestId: "first", author: SENDER },
					context,
				);
				try {
					await entered.promise;
					const steer = await harness.submit(
						undefined,
						{
							text: "Did it pass?",
							requestId: "steer",
							author: SENDER,
							whenBusy: "steer",
						},
						context,
					);
					release.resolve();
					assert.equal(await settled(harness, steer), "done");
				} finally {
					release.resolve();
				}
				assert.equal(await settled(harness, first), "done");
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				const refused = (await root.context(context)).messages.find(
					(message) => message.role === "toolResult" && message.toolName === STAY_SILENT_TOOL_NAME,
				);
				assert.ok(refused?.role === "toolResult" && refused.isError);
				assert.equal((await transcript(harness)).answers.at(-1), "Yes, the build passed.");
				assert.equal(
					(await root.entries({ order: "descending" }, 20, undefined, context)).items.some((entry) =>
						SilentTurnEntry.is(entry),
					),
					false,
				);
			}),
		);

		cases.push(
			it("use the contribution published by a part on the first request and drop its tools and hooks on withdrawal", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const configured = defineExtension({ name: "test.policy", tools: [deployBash], hooks: GUARD_HOOKS });
				const facet = defineFacet((host) =>
					contribute(host, "test.policy", (self) => {
						const given = self.writable<readonly Extension[]>([defineExtension({ name: configured.name })]);
						self.contribute(HarnessPlugins, given);
						const plugins = self.registry(HarnessPlugins);
						thingHarness(self, Guard, (things) => {
							const wanted = things.length === 0 ? undefined : configured;
							return {
								tools: [guardRun],
								ready: async (ctx) => {
									given.set(wanted === undefined ? [] : [wanted]);
									await until(plugins, (value) => value.get(configured.name)?.value === wanted, ctx);
								},
							};
						});
					}),
				);
				const world = await hookWorld(harnessWorld, Guard, [held("g")], [{ name: "test.policy", facet }]);
				const harness = await world.harness(context);
				const ask = async (requestId: string) => {
					const changes: string[] = [];
					FAUX.setResponses([
						({ messages }) => {
							for (const message of messages) {
								if (message.role !== "system") {
									continue;
								}
								if (message.toolsAdded?.some(({ name }) => name === "bash") === true) {
									changes.push("added");
								}
								if (message.toolsRemoved?.some(({ name }) => name === "bash") === true) {
									changes.push("removed");
								}
							}
							return fauxAssistantMessage([fauxToolCall("guard_run", {})], { stopReason: "toolUse" });
						},
						fauxAssistantMessage("done"),
					]);
					const id = await harness.submit(undefined, { text: "go", requestId, author: SENDER }, context);
					assert.equal(await settled(harness, id), "done");
					return { changes, result: await lastResult(harness) };
				};
				const first = await ask("r-first");
				assert.deepEqual(first.changes, ["added"], "the first request includes the published tool");
				assert.match(first.result ?? "", /guarded here/);
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
				assert.deepEqual(await ask("r-withdrawn"), { changes: ["added", "removed"], result: "ran" });
			}),
		);

		cases.push(
			it("skip a queued gate already withdrawn when its notification arrives", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const late = latePlugin();
				const world = await hookWorld(
					harnessWorld,
					Guard,
					[],
					[partFacet("test.guard", Guard, () => ({ tools: [guardRun] })), late.plugin],
				);
				const harness = await world.harness(context);
				FAUX.setResponses([
					() => {
						late.set([defineExtension({ name: "test.policy", hooks: GUARD_HOOKS })]);
						late.set([]);
						return fauxAssistantMessage([fauxToolCall("guard_run", {})], { stopReason: "toolUse" });
					},
					fauxAssistantMessage("done"),
				]);
				const id = await harness.submit(
					undefined,
					{ text: "go", requestId: "r-queued-gate", author: SENDER },
					context,
				);
				assert.equal(await settled(harness, id), "done");
				assert.equal(await lastResult(harness), "ran", "the withdrawn gate never blocks a call");
			}),
		);

		cases.push(
			it("apply a gate published while a submit waits for settings", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const late = latePlugin();
				const world = await hookWorld(
					harnessWorld,
					Guard,
					[],
					[partFacet("test.guard", Guard, () => ({ tools: [guardRun] })), late.plugin],
				);
				const harness = await world.harness(context);
				await harness.ready(context);
				const policy = defineExtension({ name: "test.policy", hooks: GUARD_HOOKS });
				const plugins = await world.host.registry(HarnessPlugins, context);
				const applied = t.mock.method(
					ConversationSettings.prototype,
					"applied",
					async function (this: ConversationSettings, ctx: Context) {
						applied.mock.restore();
						late.set([defineExtension({ name: policy.name })]);
						await this.applied(ctx);
						// Publish the configured gate while the watcher is still processing the default.
						late.set([policy]);
						await until(plugins, (value) => value.get(policy.name)?.value === policy, ctx);
					},
					{ times: 1 },
				);
				assert.equal(await settled(harness, await submitCall(harness, "guard_run", {}, "r-wait")), "done");
				assert.match(
					(await lastResult(harness)) ?? "",
					/guarded here/,
					"the gate published during the settings wait",
				);
			}),
		);

		cases.push(
			it("follow their contributions: one added later appends, one gone is uninstalled", async (t) => {
				const { harnessWorld } = openWorlds(t);
				let given: Writable<readonly Extension[]> | undefined;
				const plugin = defineFacet((host) =>
					contribute(host, "test.dispatchers", (object) => {
						given = object.writable<readonly Extension[]>([defineExtension({ name: "test.first" })]);
						object.contribute(HarnessPlugins, given);
					}),
				);
				const world = await harnessWorld(context, { facets: [{ name: "test.plugin", facet: plugin }] });
				const harness = await world.harness(context);
				assert.equal(await scheduling(world), "paused");
				assert.ok(
					(await extensions(harness)).some(({ name }) => name === "test.first"),
					"the initial contribution is installed on open",
				);
				defined(given).set([defineExtension({ name: "test.first" }), defineExtension({ name: "test.later" })]);
				await eventually(
					() => extensions(harness),
					(installed) => installed.some(({ name }) => name === "test.later"),
				);
				// Installed after the built-ins and the things plugin's own, before one-shot replies and image fitting.
				// Code mode isn't selected here. A part added later appends before those last two.
				assert.deepEqual(
					(await extensions(harness)).map(({ name }) => name),
					[
						"pi.harness.inputs",
						"pi.harness.stay-silent",
						"pi.harness.things",
						"test.first",
						"test.later",
						"pi.harness.replies",
						"fit-images",
					],
				);
				defined(given).set([]);
				await eventually(
					() => extensions(harness),
					(installed) => !installed.some(({ name }) => name.startsWith("test.")),
				);
			}),
		);
		await Promise.all(cases);
	}),
);

/** A kind whose part gives `guard_run` always and, while one of its things is held, a gate that blocks it. */
const Guard = testNames.thing("guard", { version: 1, ticks: {}, input: obj({}) });
const guardRun = defineTool({
	name: "guard_run",
	direct: true,
	description: "Runs.",
	parameters: obj({}),
	execute: async () => ({ output: [{ type: "text", text: "ran" }] }),
});
/** Built once, as a part builds its hooks once per session: a give with the same objects installs nothing. */
const GUARD_HOOKS = [
	hook(ToolTask, { beforeTool: (call) => (call.name === "guard_run" ? { block: "guarded here" } : undefined) }),
];

/** Target §12's gate, given by a deploy kind's part: a risky `bash` call waits for a person's answer. */
const Deploy = testNames.thing("deploy", { version: 1, ticks: {}, input: obj({}) });
const Approval = defineSignal({ name: "approvals.decision", version: 1, schema: obj({ allow: bool() }) });
const DAY = 24 * 60 * 60 * 1000;
const isRisky = (args: Record<string, unknown>) => String(args.command).startsWith("rm ");
const digest = (args: unknown) => Buffer.from(JSON.stringify(args)).toString("base64url");
const APPROVALS = [
	hook(ToolTask, {
		beforeTool: async (call, api, ctx) => {
			if (call.name !== "bash" || !isRisky(call.arguments)) {
				return;
			} // every other call passes
			const key = digest(call.arguments); // other arguments, another question
			const state = await api.readSignal(Approval, key, ctx);
			// One deadline per question, memoized: every later pass reuses it.
			const deadline = await api.memo(`approvals.until.${key}`, api.now() + DAY, ctx);
			if (state === undefined) {
				return { sleep: { signals: [Approval.key(key)], until: deadline } };
			} // parked
			if (state.kind === "expired") {
				return { block: "No approval within a day" };
			}
			return state.value.allow ? undefined : { block: "Not approved" };
		},
	}),
];
const deployBash = defineTool({
	name: "bash",
	direct: true,
	description: "Runs a command.",
	parameters: obj({ command: str() }),
	execute: async ({ command }) => ({ output: [{ type: "text", text: `ran: ${command}` }] }),
});
const deployFacet = partFacet("test.deploy", Deploy, () => ({ tools: [deployBash], hooks: APPROVALS }));

/** A world holding the model provider and `Kind`'s `things`, with `facets`. */
const hookWorld = (
	harnessWorld: OpenRuntimeWorld,
	Kind: { readonly name: string },
	things: readonly HeldThing[],
	facets: readonly PluginFacet<PiRoamPrincipal>[],
) =>
	harnessWorld(context, {
		holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Kind.name]: things }),
		settings: SETTINGS,
		facets,
	});

/** A plugin whose `HarnessPlugins` contribution the test sets after open (`set`). */
function latePlugin() {
	let given: Writable<readonly Extension[]> | undefined;
	const facet = defineFacet((host) =>
		contribute(host, "test.late", (object) => {
			given = object.writable<readonly Extension[]>([]);
			object.contribute(HarnessPlugins, given);
		}),
	);
	return {
		plugin: { name: "test.late", facet },
		set: (next: readonly Extension[]) => defined(given).set(next),
	};
}

/** Submits a turn whose model calls `tool` with `args`, then answers. */
async function submitCall(
	harness: OpenHarness,
	tool: string,
	args: Parameters<typeof fauxToolCall>[1],
	requestId: string,
) {
	FAUX.setResponses([
		fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("answered")]),
	]);
	return await harness.submit(undefined, { text: "go", requestId, author: SENDER }, context);
}

/** The root conversation's tool slot once it sleeps (parked at its gates). */
async function parked(harness: OpenHarness) {
	const slot = await eventually(
		async () => (await harness.durable.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context))?.tools?.at(-1),
		(found) => found?.status === "sleeping",
	);
	return defined(defined(slot).taskId);
}

/** The text of the root conversation's last tool result. */
async function lastResult(harness: OpenHarness) {
	return (await transcript(harness)).results.at(-1);
}

suites.push(
	describe("a kind's hooks", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("block a call while a thing is held (the model's tool result says so); let go, the call runs", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await hookWorld(
					harnessWorld,
					Guard,
					[held("g1")],
					[partFacet("test.guard", Guard, () => ({ tools: [guardRun], hooks: GUARD_HOOKS }))],
				);
				const harness = await world.harness(context);
				assert.equal(await settled(harness, await submitCall(harness, "guard_run", {}, "r-held")), "done");
				assert.match((await lastResult(harness)) ?? "", /guarded here/);
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Guard.name]: [] }));
				assert.equal(await settled(harness, await submitCall(harness, "guard_run", {}, "r-let-go")), "done");
				assert.equal(await lastResult(harness), "ran");
			}),
		);

		cases.push(
			it("give target §12's gate as a part: a parked call runs once approved, is blocked once denied", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await hookWorld(harnessWorld, Deploy, [held("d1")], [deployFacet]);
				const harness = await world.harness(context);
				for (const allow of [true, false]) {
					const command = allow ? "rm -rf build" : "rm -rf dist";
					const id = await submitCall(harness, "bash", { command }, `r-${allow}`);
					const task = await parked(harness);
					const key = digest({ command });
					assert.equal(await harness.durable.signal(task, Approval, key, { allow }, context), "delivered");
					assert.equal(await settled(harness, id), "done");
					if (allow) {
						assert.equal(await lastResult(harness), `ran: ${command}`);
					} else {
						assert.match((await lastResult(harness)) ?? "", /Not approved/);
					}
				}
			}),
		);

		cases.push(
			it("check a parked call again at the let go: without the gate, its tool still offered, it runs", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await hookWorld(harnessWorld, Deploy, [held("d1")], [deployFacet]);
				const harness = await world.harness(context);
				const id = await submitCall(harness, "bash", { command: "rm -rf build" }, "r-parked");
				await parked(harness);
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Deploy.name]: [] }));
				assert.equal(await settled(harness, id), "done");
				assert.equal(await lastResult(harness), "ran: rm -rf build");
			}),
		);

		// Astra's repro (round 1): the recipe's part gives its tool and its gate only while held.
		cases.push(
			it("end a parked call tool_unavailable when the let go takes its tool with the gate", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const hooks = [hook(ToolTask, { beforeTool: () => ({ sleep: { signals: [Approval.key("count")] } }) })];
				const world = await hookWorld(
					harnessWorld,
					Guard,
					[held("tally")],
					[partFacet("test.guard", Guard, (things) => (things.length > 0 ? { tools: [guardRun], hooks } : {}))],
				);
				const harness = await world.harness(context);
				const id = await submitCall(harness, "guard_run", {}, "r-withdraw");
				await parked(harness);
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Guard.name]: [] }));
				assert.equal(await settled(harness, id), "done");
				assert.match((await lastResult(harness)) ?? "", /Tool guard_run is not available/);
			}),
		);

		// Astra's repro (round 1): hooks run in install order, and an extension contributed after open is appended.
		cases.push(
			it("dispatch a late always-installed hook after an already-held kind's: install order", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const order: string[] = [];
				const observe = (who: string) =>
					hook(ToolTask, {
						beforeTool: () => {
							order.push(who);
							return;
						},
					});
				const late = latePlugin();
				const world = await hookWorld(
					harnessWorld,
					Guard,
					[held("g")],
					[partFacet("test.guard", Guard, () => ({ tools: [guardRun], hooks: [observe("kind")] })), late.plugin],
				);
				const harness = await world.harness(context);
				late.set([defineExtension({ name: "test.late-hook", hooks: [observe("plugin")] })]);
				await eventually(
					() => extensions(harness),
					(installed) => installed.some(({ name }) => name === "test.late-hook"),
				);
				assert.equal(await settled(harness, await submitCall(harness, "guard_run", {}, "r-late")), "done");
				assert.deepEqual(order, ["kind", "plugin"], "the kind's hook first, the late plugin's after it");
			}),
		);

		// Astra's probe (round 1): an append (with image fitting's two publications) wakes a parked gate once.
		cases.push(
			it("wake a parked gate once for an append, then decide it by the kind's replacement hook", async (t) => {
				const { harnessWorld } = openWorlds(t);
				let calls = 0;
				const late = latePlugin();
				const gate = [
					hook(ToolTask, {
						beforeTool: () => {
							calls++;
							return { sleep: { signals: [Approval.key("color")] } };
						},
					}),
				];
				const changed = [hook(ToolTask, { beforeTool: () => ({ block: "changed my mind" }) })];
				const world = await hookWorld(
					harnessWorld,
					Guard,
					[held("first")],
					[
						partFacet("test.guard", Guard, (things) => ({
							tools: [guardRun],
							hooks: things[0]?.thing === "first" ? gate : changed,
						})),
						late.plugin,
					],
				);
				const harness = await world.harness(context);
				const id = await submitCall(harness, "guard_run", {}, "r-append");
				await parked(harness);
				assert.equal(calls, 1);
				late.set([defineExtension({ name: "test.append" })]);
				await eventually(
					async () => calls,
					(count) => count >= 2,
				);
				await parked(harness);
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Guard.name]: [held("second")] }));
				assert.equal(await settled(harness, id), "done");
				assert.match((await lastResult(harness)) ?? "", /changed my mind/);
				assert.equal(calls, 2, "one gate pass for the append");
			}),
		);

		// Astra's probe (round 1): a phase resolves its hooks once, from its own snapshot.
		cases.push(
			it("keep a running phase's hooks when the thing is let go before it answers; the next call has none", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const entered = completion();
				const release = completion();
				const hooks = [
					hook(ToolTask, {
						beforeTool: async () => {
							entered.resolve();
							await release.promise;
							return { block: "old phase" };
						},
					}),
				];
				const world = await hookWorld(
					harnessWorld,
					Guard,
					[held("g")],
					[partFacet("test.guard", Guard, () => ({ tools: [guardRun], hooks }))],
				);
				const harness = await world.harness(context);
				const id = await submitCall(harness, "guard_run", {}, "r-phase");
				try {
					await entered.promise;
					world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Guard.name]: [] }));
					await eventually(
						() => extensions(harness),
						(installed) => installed.find(({ name }) => name === Guard.name)?.hooks === undefined,
					);
				} finally {
					release.resolve();
				}
				assert.equal(await settled(harness, id), "done");
				assert.match((await lastResult(harness)) ?? "", /old phase/);
				assert.equal(await settled(harness, await submitCall(harness, "guard_run", {}, "r-next")), "done");
				assert.equal(await lastResult(harness), "ran");
			}),
		);

		cases.push(
			it("report a throwing afterTool naming its kind, and go on", async (t) => {
				const { harnessWorld } = openWorlds(t);
				let world: HarnessWorld;
				const reported: string[] = [];
				t.mock.method(console, "error", (...args: unknown[]) => {
					reported.push(args.join(" "));
				});
				try {
					const Broken = testNames.thing("broken", { version: 1, ticks: {}, input: obj({}) });
					const hooks = [
						hook(ToolTask, {
							afterTool: () => {
								throw new Error("the hook broke");
							},
						}),
					];
					world = await hookWorld(
						harnessWorld,
						Broken,
						[held("b1")],
						[partFacet("test.broken", Broken, () => ({ tools: [guardRun], hooks }))],
					);
					const harness = await world.harness(context);
					assert.equal(await settled(harness, await submitCall(harness, "guard_run", {}, "r-broken")), "done");
					assert.equal(await lastResult(harness), "ran");
					assert.ok(
						reported.some((line) => line.includes("test.broken") && line.includes("the hook broke")),
						reported.join("\n"),
					);
				} finally {
					t.mock.restoreAll();
				}
			}),
		);

		// Astra's repro (round 1): Durable turns a throwing beforeTool into the call's block; it reports no error.
		cases.push(
			it("block the call with a throwing beforeTool's text, reported nowhere (Durable's rule for beforeTool)", async (t) => {
				const { harnessWorld } = openWorlds(t);
				let world: HarnessWorld;
				const reported: string[] = [];
				t.mock.method(console, "error", (...args: unknown[]) => {
					reported.push(args.join(" "));
				});
				try {
					const hooks = [
						hook(ToolTask, {
							beforeTool: () => {
								throw new Error("decoder failed");
							},
						}),
					];
					world = await hookWorld(
						harnessWorld,
						Guard,
						[held("g")],
						[partFacet("test.guard", Guard, () => ({ tools: [guardRun], hooks }))],
					);
					const harness = await world.harness(context);
					assert.equal(await settled(harness, await submitCall(harness, "guard_run", {}, "r-throws")), "done");
					assert.match((await lastResult(harness)) ?? "", /Tool call blocked: decoder failed/);
					assert.ok(!reported.some((line) => line.includes("decoder failed")), reported.join("\n"));
				} finally {
					t.mock.restoreAll();
				}
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("reloads while in use", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("a kind's plugin mid-call: its extension replaced in place, the running call finishing on the old code", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const work = runtimeTools(harnessWorld);
				const world = await work.open();
				const harness = await world.harness(context);
				const id = await work.submit(harness, "r-kind");
				await work.entered();
				const before = await extensions(harness);
				const old = before.find(({ name }) => name === Tools.name);
				await world.reload("test.tools", context);
				await eventually(
					() => extensions(harness),
					(installed) => installed.find(({ name }) => name === Tools.name) !== old,
				);
				const after = await extensions(harness);
				assert.deepEqual(
					after.map(({ name }) => name),
					before.map(({ name }) => name),
				);
				assert.ok(after.every((extension, i) => extension === before[i] || extension.name === Tools.name));
				work.release();
				assert.equal(await settled(harness, id), "done");
				const { results, answers } = await transcript(harness);
				assert.deepEqual(results, [`v${work.generation() - 1}`]);
				assert.equal(answers.at(-1), "done");
			}),
		);

		cases.push(
			it("the harness plugin mid-run: the old Durable closed, the new one resuming the run to its answer", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const work = runtimeTools(harnessWorld);
				const world = await work.open();
				const old = await world.harness(context);
				const id = await work.submit(old, "r-harness");
				await work.entered();
				const { durable } = old;
				await world.reload(HARNESS.name, context);
				const registry = await world.host.registry(SessionHarness, context);
				const renewed = defined(await until(registry, (value) => value !== undefined && value !== old, context));
				await assert.rejects(durable.inspect(context));
				assert.equal(await settled(renewed, id), "done");
				assert.equal((await transcript(renewed)).answers.at(-1), "done");
			}),
		);

		cases.push(
			it("the things plugin: the kinds' extensions stay, and a submit after it runs", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const work = runtimeTools(harnessWorld);
				const world = await work.open({ waits: false });
				const harness = await world.harness(context);
				const before = (await extensions(harness)).map(({ name }) => name).sort();
				await world.reload("pi.things", context);
				const id = await work.submit(harness, "r-things");
				assert.equal(await settled(harness, id), "done");
				// The same extensions (the things plugin's own contributed anew by its reload, so installed in a new place).
				assert.deepEqual((await extensions(harness)).map(({ name }) => name).sort(), before);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("a tool's Chord calls", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("run as the session's worker: every phase context carries the worker's host", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Who = testNames.thing("who", { version: 1, ticks: {}, input: obj({}) });
				const who = defineTool({
					name: "who_am_i",
					direct: true,
					description: "Answers who the tool acts as.",
					parameters: obj({}),
					execute: async (_args, _api, ctx) => ({
						output: [{ type: "text", text: await chord(async (scope) => JSON.stringify(scope.principal), ctx) }],
					}),
				});
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Who.name]: [] }),
					settings: SETTINGS,
					facets: [partFacet("test.who", Who, () => ({ tools: [who] }))],
				});
				const harness = await world.harness(context);
				FAUX.setResponses([
					fauxAssistantMessage([fauxToolCall("who_am_i", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("ok")]),
				]);
				const id = await harness.submit(undefined, { text: "who", requestId: "r-who", author: SENDER }, context);
				assert.equal(await settled(harness, id), "done");
				assert.deepEqual(
					(await transcript(harness)).results.map((text): unknown => JSON.parse(text)),
					[{ kind: "worker", session: world.session }],
				);
			}),
		);

		cases.push(
			it("releases what a tool held with `hold` once its invocation ends, also on success", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Keep = testNames.thing("keep", { version: 1, ticks: {}, input: obj({}) });
				const Kept = testNames.local("kept", { version: 1, params: {}, members: {} });
				let ref: Reference<typeof Kept> | undefined;
				const keep = defineTool({
					name: "keep",
					direct: true,
					description: "Holds an object for its call.",
					parameters: obj({}),
					execute: async (_args, _api, ctx) => {
						ref = hold(Kept, {}, ctx);
						await until(ref.state, (state) => state.kind === "live", ctx);
						return { output: [{ type: "text", text: "kept" }] };
					},
				});
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Keep.name]: [] }),
					settings: SETTINGS,
					facets: [
						partFacet("test.keep", Keep, () => ({ tools: [keep] })),
						{ name: "test.kept", facet: defineFacet((host) => host.serve(Kept, () => ({}))) },
					],
				});
				const harness = await world.harness(context);
				FAUX.setResponses([
					fauxAssistantMessage([fauxToolCall("keep", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("ok")]),
				]);
				const id = await harness.submit(undefined, { text: "keep", requestId: "r-keep", author: SENDER }, context);
				assert.equal(await settled(harness, id), "done");
				assert.equal(ref?.state.value.kind, "ended");
			}),
		);
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
