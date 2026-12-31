// The subagent tools on a real session's worker (target §9, "Subagents"): spawning, one-shots, tools and allowlists,
// names, configuring, forking, orphans, stop/answer races, and registry lookup cost.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ChatEntry, type ConversationSetting } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import {
	type Agent,
	type Conversation,
	type ConversationId,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	LiveDoc,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-roam/v1/worker";
import { stopConversation } from "@earendil-works/pi-roam/v1/worker/sessions";
import { defined } from "../../../test/defined.ts";
import { asAgents } from "../../../test/sessions-server.ts";
import { pluginFile } from "../../../test/support.ts";
import { eventually } from "../../../test/until.ts";
import { subagentTool } from "../names.ts";
import { Anchor, carrier } from "../tasks.ts";
import {
	call,
	hanging,
	SUBAGENTS,
	type SubagentsWorker,
	say,
	script,
	startSubagentsWorker,
	subagent,
	toolOf,
} from "./worker-fixture.ts";

let w: SubagentsWorker;

before(async () => {
	w = await startSubagentsWorker();
});

after(async () => {
	await w?.close();
});

describe("spawning", () => {
	it("registers the subagent on A, and its answer reaches the main agent as one report", async () => {
		w.routed([
			[/spawn a reviewer/, () => subagent("spawn", { name: "reviewer", task: "Review the diff" })],
			[/Review the diff/, say("Found 3 issues.")],
			[/Found 3 issues/, say("Noted.")],
		]);
		assert.equal((await w.h.ask("spawn a reviewer", context)).status, "done");
		const reviewer = await w.registeredKey("reviewer");
		const reports = await eventually(
			() => w.inputsBy(ROOT_CONVERSATION_ID, "subagent"),
			(found) => found.length > 0,
		);
		assert.deepEqual(
			reports,
			[
				{
					author: { kind: "subagent", conversation: reviewer, name: "reviewer", outcome: "answered" },
					said: "Found 3 issues.",
				},
			],
			"the answer reported once, by the subagent",
		);
		const task = await w.inputsBy(conversationId(reviewer), "conversation");
		assert.deepEqual(
			task.map(({ said }) => said),
			["Review the diff"],
			"the task, by the main agent",
		);
	});

	it("refuses the name main: it names the main agent in a send", async () => {
		w.routed([[/spawn main/, () => subagent("spawn", { name: "main", task: "Anything" })]]);
		await w.h.ask("spawn main", context);
		const result = w.lastCodemode();
		assert.ok(result.isError && result.text.includes("main names the main agent"), "refused by its name");
		assert.equal((await w.registry()).has("main"), false, "no subagent named main");
	});

	it("gives a subagent no spawn: subagents start no subagents", async () => {
		w.routed([
			[/spawn a helper/, () => subagent("spawn", { name: "helper", task: "Spawn a grandchild" })],
			[/Spawn a grandchild/, () => subagent("spawn", { name: "grandchild", task: "nothing" })],
			[/pi__subagents__tools__spawn is inactive in this session/, say("Refused.")],
			[/Refused\./, say("Noted.")],
		]);
		await w.h.ask("spawn a helper", context);
		const helper = await w.registeredKey("helper");
		await eventually(
			() => w.reportsOf(helper),
			(found) => found.length > 0,
		);
		assert.equal((await w.registry()).has("grandchild"), false, "no grandchild registered");
		const said = (await w.entries(conversationId(helper))).map((entry) => JSON.stringify(entry.model ?? [])).join();
		assert.ok(
			said.includes("pi__subagents__tools__spawn is inactive in this session"),
			"no spawn, the helper's tool result",
		);
	});
});

describe("spawning, cut off or refused", () => {
	it("a restart after the registration and before the task was submitted: its carrier submits it then", async () => {
		const open = await w.h.harness(context);
		await open.ready(context);
		const registered = Promise.withResolvers<void>();
		const ready = open.ready;
		open.ready = (ctx) => {
			registered.resolve();
			return new Promise((_resolve, reject) =>
				ctx.abortSignal?.addEventListener("abort", () => reject(ctx.abortSignal?.reason), { once: true }),
			);
		};
		w.routed([
			[/spawn a survivor/, () => subagent("spawn", { name: "survivor", task: "Durable work" })],
			[/Durable work/, say("Finished.")],
		]);
		const asking = w.h.ask("spawn a survivor", context).catch(() => undefined);
		await registered.promise;
		const survivor = await w.registeredKey("survivor");
		await w.h.restart(context);
		await asking;
		open.ready = ready;
		await w.carriersDone();
		assert.deepEqual(
			(await w.inputsBy(conversationId(survivor), "conversation")).map(({ said }) => said),
			["Durable work"],
			"the task submitted once, after the restart",
		);
		const reports = await eventually(
			() => w.reportsOf(survivor),
			(found) => found.length > 0,
		);
		assert.deepEqual(
			reports.map(({ said }) => said),
			["Finished."],
		);
		assert.equal((await w.registry()).get("survivor"), survivor, "still registered after the restart");
		const listed = await w.conversationsOnA(false);
		assert.ok(
			listed.some(({ conversation }) => conversation === survivor),
			"still listed after the restart",
		);
	});

	it("never runs on a model A offers but the worker still lacks once ready: registered, never sent, reported", async () => {
		const provider = await testModelProvider(
			w.t,
			{ workspace: w.h.workspace, by: await owner(w.t, context), name: "only on the server" },
			context,
		);
		w.routed([
			[
				/spawn elsewhere/,
				() =>
					subagent("spawn", {
						name: "elsewhere",
						task: "Run on the other provider",
						model: { provider, model: "faux-1", thinking: "off" },
					}),
			],
			[/Run on the other provider/, say("Ran on the wrong provider.")],
		]);
		await w.h.ask("spawn elsewhere", context);
		const elsewhere = await w.registeredKey("elsewhere");
		await w.carriersDone();
		assert.deepEqual(
			await w.inputsBy(conversationId(elsewhere), "conversation"),
			[],
			"no subagent on a model this worker lacks",
		);
		const result = w.lastCodemode();
		assert.ok(!result.isError, "A offers it: the spawn registers it");
		assert.match(
			result.text,
			/It never ran: the model faux-1 of provider .* isn't available here; the task was not sent/,
		);
		const [notSent] = await eventually(
			() => w.reportsOf(elsewhere),
			(found) => found.length > 0,
		);
		assert.match(defined(notSent, "not-sent report").said, /isn't available here; the task was not sent/);
	});

	it("refuses a model the session's providers don't offer, through A: nothing registered, nothing run", async () => {
		const chosen = defined(await w.onA((a, ctx) => until(a.model, () => true, ctx)), "chosen model");
		w.routed([
			[
				/spawn on nothing/,
				() =>
					subagent("spawn", {
						name: "nowhere",
						task: "Run on no model",
						model: { ...chosen, model: "faux-none" },
					}),
			],
			[/Run on no model/, say("Ran anyway.")],
		]);
		await w.h.ask("spawn on nothing", context);
		const result = w.lastCodemode();
		assert.ok(result.isError, "refused");
		assert.match(result.text, /model faux-none of .* is not offered to session/);
		assert.equal((await w.registry()).has("nowhere"), false, "nothing registered");
		await w.carriersDone();
	});
});

describe("a one-shot without a schema", () => {
	it("resolves the script's call with its text, reports nothing, is archived and frees its name", async () => {
		const code =
			"const a = await tools.pi__subagents__tools__spawn({ name: 'plain', once: true, task: 'Plain job' }); " +
			"const b = await tools.pi__subagents__tools__spawn({ name: 'plain', once: true, task: 'Plain job again' }); " +
			"return [a, b];";
		w.routed([
			[/start a plain one-shot/, () => call("codemode", { code })],
			[/Plain job again/, say("Second answer.")],
			[/Plain job/, say("Plain answer.")],
		]);
		await w.h.ask("start a plain one-shot", context);
		assert.match(
			w.lastCodemode().text,
			/"text":\s*"Plain answer\."[\s\S]*"text":\s*"Second answer\."/,
			"each call's answer",
		);
		await w.carriersDone();
		const archived = await w.conversationsOnA(true);
		const plains = archived.filter(({ name }) => name === "plain").map(({ conversation }) => conversation);
		assert.equal(plains.length, 2, "both archived: the first freed its name for the second");
		for (const plain of plains) {
			assert.deepEqual(await w.reportsOf(plain), [], "the script took its answer: no report");
			assert.equal((await w.inputsBy(conversationId(plain), "conversation")).length, 1, "asked nothing more");
		}
	});
});

describe("a one-shot with a schema", () => {
	it("answers through reply, asked once more after a run without it; the script gets the result; no report", async () => {
		const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
		const code =
			`return await tools.pi__subagents__tools__spawn({ name: "counter", task: "Count the files", once: true, ` +
			`schema: ${JSON.stringify(schema)} });`;
		w.routed([
			[/count once/, () => call("codemode", { code })],
			[/Count the files/, say("About three, I think.")],
			[/Call the reply tool/, () => call("reply", { n: 3 })],
			[/"result"/, say("Three.")],
		]);
		assert.equal((await w.h.ask("count once", context)).status, "done");
		assert.match(w.lastCodemode().text, /"result":\s*\{\s*"n":\s*3\s*\}/, "the reply's value, the script's result");
		await w.carriersDone();
		const counter = defined(
			(await w.conversationsOnA(true)).find(({ name }) => name === "counter"),
			"archived counter",
		).conversation;
		assert.deepEqual(await w.reportsOf(counter), [], "the script took its answer: no report");
	});

	it("a schema needs wait or once, and is for spawn", async () => {
		const schema = { type: "object", properties: { n: { type: "number" } } };
		const kept = `return await tools.pi__subagents__tools__spawn({ name: "kept", task: "Job", schema: ${JSON.stringify(schema)} });`;
		const sent = `return await tools.pi__subagents__tools__send({ to: "kept", message: "More", wait: true, schema: ${JSON.stringify(schema)} });`;
		w.routed([
			[/a kept one with a schema/, () => call("codemode", { code: kept })],
			[/a send with a schema/, () => call("codemode", { code: sent })],
		]);
		await w.h.ask("a kept one with a schema", context);
		assert.match(w.lastCodemode().text, /schema needs wait or once/);
		await w.h.ask("a send with a schema", context);
		assert.ok(w.lastCodemode().text.includes("schema: unknown field"), "a send takes no schema: schema is for spawn");
	});
});

describe("a one-shot's reply beside another call", () => {
	it("ends the run after its round, its value kept", async () => {
		const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
		let more = 0;
		const code =
			`return await tools.pi__subagents__tools__spawn({ name: "mixed", task: "Give a mixed reply", once: true, ` +
			`schema: ${JSON.stringify(schema)} });`;
		w.routed([
			[/mixed once/, () => call("codemode", { code })],
			[
				/Give a mixed reply/,
				() =>
					fauxAssistantMessage(
						[fauxToolCall("reply", { n: 9 }), fauxToolCall("codemode", { code: script("list", {}) })],
						{ stopReason: "toolUse" },
					),
			],
			[
				/"agents"|Replied\.|Call the reply tool/,
				() => {
					more++;
					return fauxAssistantMessage([fauxText("More.")]);
				},
			],
			[/"result"/, say("Nine.")],
		]);
		await w.h.ask("mixed once", context);
		await w.carriersDone();
		const mixed = defined(
			(await w.conversationsOnA(true)).find(({ name }) => name === "mixed"),
			"archived mixed",
		).conversation;
		const answers = (await w.entries(conversationId(mixed))).filter(
			(entry) => entry.model?.[0]?.role === "assistant",
		);
		assert.equal(answers.length, 1, "one round: the run ended after it");
		assert.equal(more, 0, "no request after the reply's round");
		assert.match(w.lastCodemode().text, /"result":\s*\{\s*"n":\s*9\s*\}/, "its value, the script's result");
	});
});

describe("tools", () => {
	it("an empty allowlist offers the subagent no tools at all; its answer still reaches the main agent", async () => {
		w.routed([
			[/spawn a thinker/, () => subagent("spawn", { name: "thinker", task: "Think only", tools: [] })],
			[/Think only/, say("Thought.")],
			[/Thought\./, say("Noted.")],
		]);
		await w.h.ask("spawn a thinker", context);
		const thinker = await w.registeredKey("thinker");
		const harness = await w.h.harness(context);
		const agent = await defined(
			await harness.durable.conversation(conversationId(thinker), context),
			"thinker conversation",
		).agent(context);
		assert.deepEqual([...agent.tools, ...agent.callable], [], "no tool of the model's, none of a script's");
		await w.carriersDone();
		assert.equal((await w.reportsOf(thinker)).length, 1, "its answer reported");
	});

	it("a one-shot with an empty allowlist has reply alone, and answers through it", async () => {
		let offered: string[] = [];
		w.routed([
			[
				/sort this/,
				() =>
					call("codemode", {
						code: "return await tools.pi__subagents__tools__spawn({ name: 'sorter', task: 'Sort strange text', tools: [], once: true, schema: { type: 'object', properties: { kind: { type: 'string' } }, required: ['kind'] } });",
					}),
			],
			[
				/Sort strange text/,
				async () => {
					const sorter = await w.registeredKey("sorter");
					const { durable } = await w.h.harness(context);
					const agent = await defined(
						await durable.conversation(conversationId(sorter), context),
						"sorter conversation",
					).agent(context);
					offered = agent.tools.map(({ name }) => name);
					return call("reply", { kind: "bug" });
				},
			],
			[/"kind"/, say("Sorted.")],
		]);
		await w.h.ask("sort this", context);
		assert.deepEqual(offered, ["reply"]);
		assert.match(w.lastCodemode().text, /"kind":\s*"bug"/);
	});
});

describe("tools allowlists", () => {
	const KEPT = ["codemode", ...(["send", "answer", "list"] as const).map(subagentTool)];
	const answer = () =>
		JSON.parse(w.lastCodemode().text.replace(/^[^{]*/, "")) as {
			tools?: string[];
			agents?: { name: string; tools: string[] }[];
		};
	const toolsOf = async (name: string) => {
		const key = await w.registeredKey(name);
		const harness = await w.h.harness(context);
		const agent = await defined(
			await harness.durable.conversation(conversationId(key), context),
			`${name} conversation`,
		).agent(context);
		return agent.tools.map(({ name: tool }) => tool).sort((a, b) => a.localeCompare(b));
	};

	it("passes deferred names and namespaces through spawn to the subagent's tool search", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-roam-subagent-deferred-"));
		let server: TestServer | undefined;
		let session: TestHarness | undefined;
		try {
			const fixture = await pluginFile(root, "test.deferred", "worker.ts");
			await writeFile(
				fixture,
				`import { contribute, defineFacet, obj } from "@earendil-works/pi-roam/v1";
				import { defineExtension, defineTool } from "@earendil-works/pi-roam/v1/worker";
				import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
				const book = (server, callers) => defineTool({
					name: "mcp__" + server + "__find",
					namespace: { name: "mcp__" + server, description: server },
					description: "Find a record.",
					toolExposure: "deferred",
					callers,
					parameters: obj({}),
					execute: async () => ({ output: [] }),
				});
				export default defineFacet((host) => {
					contribute(host, "test.deferred", (object) => {
						object.contribute(HarnessPlugins, [defineExtension({
							name: "test.deferred",
							tools: [book("books"), book("reviews", ["model"])],
						})]);
					});
				});`,
			);
			const dir = dirname(fixture);
			server = await testServer({ plugins: [TEST_MODEL_PROVIDER, dir] }, context);
			session = await testHarness(server, { plugins: [SUBAGENTS, dir], settings: "agent thing" }, context);
			const { durable } = await session.harness(context);
			for (const [name, selector, expected] of [
				["reader", "mcp__books__find", "mcp__books__find"],
				["reviewer", "mcp__reviews", "mcp__reviews__find"],
			] as const) {
				const byName = selector === expected;
				session.respond([
					subagent("spawn", { name, task: "Find a record", tools: [selector], wait: true }),
					...(byName ? [call("tool_search", { query: expected })] : []),
					say("Child done")(),
					say("Parent done")(),
				]);
				assert.equal((await session.ask(`Spawn ${name}`, context)).status, "done");
				const row: ConversationSetting | undefined = await asAgents(
					server.host,
					session.session,
					async (a, ctx) => (await until(a.settings, () => true, ctx)).rows.find((entry) => entry.name === name),
					context,
				);
				assert.ok(row);
				assert.deepEqual(row.tools, [selector]);
				const child: Conversation | undefined = await durable.conversation(
					conversationId(row.conversation),
					context,
				);
				assert.ok(child);
				const agent: Agent = await child.agent(context);
				assert.ok(agent.tools.some(({ name: tool }) => tool === "tool_search"));
				assert.deepEqual(
					agent.deferred.map(({ name: tool }) => tool),
					[expected],
				);
				if (byName) {
					const result = (await child.context(context)).messages.find(
						(message) => message.role === "toolResult" && message.toolName === "tool_search",
					);
					assert.ok(result?.role === "toolResult" && !result.isError);
					assert.ok(
						result.content.some((part) => part.type === "text" && part.text.includes(`tools.${expected}`)),
					);
				}
			}
		} finally {
			try {
				await session?.close(context);
			} finally {
				try {
					await server?.close(context);
				} finally {
					await rm(root, { recursive: true, force: true });
				}
			}
		}
	});

	it("code mode with send, answer and list beside what it names, nothing when empty; each answer says exactly what the subagent got", async () => {
		w.routed([[/what can I give/, () => subagent("list", {})]]);
		await w.h.ask("what can I give", context);
		const offered = (
			JSON.parse(w.lastCodemode().text.replace(/^[^{]*/, "")) as { tools: { name: string }[] }
		).tools.map(({ name }) => name);
		assert.deepEqual(offered.slice(0, 2), ["tool_search", "codemode"]);
		const namespace = defined(offered[2], "offered namespace");
		w.routed([
			[/spawn a scripter/, () => subagent("spawn", { name: "scripter", task: "Script", tools: ["codemode"] })],
			[/spawn a namer/, () => subagent("spawn", { name: "namer", task: "Name", tools: [namespace] })],
			[/spawn a bare one/, () => subagent("spawn", { name: "bare", task: "Bare", tools: ["nothing"] })],
			[/narrow the namer/, () => subagent("update", { name: "namer", tools: [] })],
			[/list them/, () => subagent("list", {})],
			[/^(Script|Name|Bare)$/, say("Done.")],
		]);
		await w.h.ask("spawn a scripter", context);
		assert.deepEqual(answer().tools, [...KEPT], "code mode named");
		assert.deepEqual(await toolsOf("scripter"), ["codemode"]);
		await w.h.ask("spawn a namer", context);
		assert.deepEqual(answer().tools, [...KEPT, namespace], "a namespace named");
		assert.ok((await toolsOf("namer")).includes("codemode"));
		await w.h.ask("spawn a bare one", context);
		assert.deepEqual(answer().tools, [], "names nothing offers alone: no tools");
		assert.deepEqual(await toolsOf("bare"), []);
		const bare = await w.registeredKey("bare");
		const { settings } = await w.sources();
		assert.deepEqual(
			settings.value?.known === true ? settings.value.conversations.get(bare)?.tools : "unknown",
			[],
			"A stores only the selectors that name something offered: what applies is what the call answered",
		);
		await w.h.ask("narrow the namer", context);
		assert.deepEqual(answer().tools, [], "[]: none");
		await w.h.ask("list them", context);
		const listed = new Map(defined(answer().agents, "listed agents").map(({ name, tools }) => [name, tools]));
		assert.deepEqual(listed.get("namer"), []);
		assert.deepEqual(listed.get("scripter"), [...KEPT]);
		await w.carriersDone();
	});
});

describe("archived, as A says", () => {
	it("list reads A's archive whoever wrote it: a person's from the page and the main agent's stop", async () => {
		const listed = async () => {
			await w.h.ask("list all", context);
			const parsed = JSON.parse(w.lastCodemode().text.replace(/^[^{]*/, "")) as {
				agents: { name: string; archived: boolean }[];
			};
			return new Map(parsed.agents.map(({ name, archived }) => [name, archived]));
		};
		w.routed([
			[/spawn the pair/, () => subagent("spawn", { name: "paged", task: "Pair one" })],
			[/spawn the other/, () => subagent("spawn", { name: "tooled", task: "Pair two" })],
			[/stop the other/, () => subagent("stop", { name: "tooled", archive: true })],
			[/list all/, () => subagent("list", { archived: true })],
			[/^Pair (one|two)$/, say("Ready.")],
		]);
		await w.h.ask("spawn the pair", context);
		await w.h.ask("spawn the other", context);
		const paged = await w.registeredKey("paged");
		await w.carriersDone();
		assert.deepEqual(
			[...(await listed())].filter(([name]) => name === "paged"),
			[["paged", false]],
		);
		await w.onA((a, ctx) => a.archiveAgent!({ conversation: paged, archived: true }, ctx));
		await eventually(listed, (agents) => agents.get("paged") === true);
		await w.h.ask("stop the other", context);
		await eventually(listed, (agents) => agents.get("tooled") === true);
		const archivedOnA = await w.conversationsOnA(true);
		assert.ok(
			["paged", "tooled"].every((name) => archivedOnA.some((conversation) => conversation.name === name)),
			"A says the same",
		);
	});
});

describe("names", () => {
	it("are unique among the subagents not archived: an archived one's name is taken again, and it isn't restored over it", async () => {
		w.routed([
			[/spawn a namer/, () => subagent("spawn", { name: "twin", task: "First twin" })],
			[/spawn the twin again/, () => subagent("spawn", { name: "twin", task: "Second twin" })],
			[/(First|Second) twin/, say("Here.")],
		]);
		await w.h.ask("spawn a namer", context);
		const first = await w.registeredKey("twin");
		await w.h.ask("spawn the twin again", context);
		assert.match(w.lastCodemode().text, /twin exists already/);
		await w.onA((a, ctx) => a.archiveAgent!({ conversation: first, archived: true }, ctx));
		await eventually(
			async () => {
				await w.h.ask("spawn the twin again", context);
				return w.lastCodemode();
			},
			(result) => !result.isError,
		);
		await w.carriersDone();
		await assert.rejects(
			w.onA((a, ctx) => a.archiveAgent!({ conversation: first, archived: false }, ctx)),
			/a subagent named twin exists already/,
			"its name is taken",
		);
	});
});

describe("configuring", () => {
	it("a model cleared (null) takes the caller's as it is now", async () => {
		const chosen = defined(await w.onA((a, ctx) => until(a.model, () => true, ctx)), "chosen model");
		w.routed([
			[
				/spawn a thinker on another model/,
				() =>
					subagent("spawn", {
						name: "rethink",
						task: "Think about it",
						model: { ...chosen, model: "faux-thinking" },
					}),
			],
			[/reset the thinker/, () => subagent("update", { name: "rethink", model: null })],
		]);
		await w.h.ask("spawn a thinker on another model", context);
		await w.carriersDone();
		const rethink = await w.registeredKey("rethink");
		const open = await w.h.harness(context);
		const agent = async () =>
			(
				await defined(
					await open.durable.conversation(conversationId(rethink), context),
					"rethink conversation",
				).agent(context)
			).model?.modelId;
		assert.equal(await agent(), "faux-thinking");
		await w.h.ask("reset the thinker", context);
		await open.ready(context);
		assert.equal(await agent(), chosen.model, "the caller's model");
	});
});

describe("cost", () => {
	it("a name lookup on unchanged settings walks the registry once", async () => {
		let visits = 0;
		const named = new Map(
			Array.from({ length: 300 }, (_, i) => [ids.conversation(String(i + 2)), { name: `helper${i}` }] as const),
		);
		const each = named[Symbol.iterator].bind(named);
		Object.assign(named, {
			[Symbol.iterator]: function* () {
				for (const entry of each()) {
					visits++;
					yield entry;
				}
			},
		});
		const settings = { known: true, main: ids.conversation("1"), conversations: named };
		const mockSources = { settings: { watch: async () => ({ value: settings, stop: async () => {} }) } };
		const tool = toolOf("answer", {} as never, mockSources as never, undefined as never);
		const running = { doc: async () => ({ run: { inputs: [5] } }) };
		const api = { conversationId: 1, commit: async (change: (tx: unknown) => unknown) => change(running) };
		const read = () => tool.execute({ name: "helper299" } as never, api as never, context);
		await read();
		assert.ok(visits > 0, "the first lookup indexes the names");
		visits = 0;
		await read();
		assert.equal(visits, 0, "the second reads the index");
	});
});

describe("forking", () => {
	it("starts from the main agent's context before its turn: an earlier turn in, the spawning turn out", async () => {
		w.routed([
			[/remember the code word/, say("Remembered.")],
			[/fork a checker/, () => subagent("spawn", { name: "checker", task: "Check it", context: "fork" })],
			[/Check it/, say("Checked.")],
			[/Checked\./, say("Noted.")],
		]);
		await w.h.ask("remember the code word: heron", context);
		await w.h.ask("fork a checker", context);
		const checker = await w.registeredKey("checker");
		const harness = await w.h.harness(context);
		const forked = defined(
			await harness.durable.conversation(conversationId(checker), context),
			"forked conversation",
		);
		const text = JSON.stringify((await forked.context(context)).messages);
		assert.ok(text.includes("heron"), "the earlier turn is in its context");
		assert.ok(!text.includes("fork a checker"), "the spawning turn is not");
		await w.carriersDone();
	});

	it("runs on main's model also where main had none at the fork point (people's chat before the first pick)", async () => {
		const harness = await w.h.harness(context);
		const main = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context), "main conversation");
		const { model, thinkingLevel } = await main.agent(context);
		await main.configure({ model: null }, context);
		await main.submit({ type: "write", entry: { kind: ChatEntry.kind, data: {} } }, context);
		await main.configure({ model, thinkingLevel }, context);
		w.routed([
			[/fork an early one/, () => subagent("spawn", { name: "early", task: "Start early", context: "fork" })],
			[/Start early/, say("Started.")],
			[/Started\./, say("Noted.")],
		]);
		await w.h.ask("fork an early one", context);
		await w.carriersDone();
		const early = await w.registeredKey("early");
		assert.deepEqual(
			(await w.reportsOf(early)).map(({ said }) => said),
			["Started."],
			"it answered, on main's model",
		);
	});
});

describe("orphans", () => {
	it("ends an anchor no registry row names when the harness opens", async () => {
		const harness = await w.h.harness(context);
		const anchor = await harness.durable.commit(async (tx) => {
			const id = await tx.createTask(Anchor, null, {
				ownership: { kind: "conversation" },
				conversationId: ROOT_CONVERSATION_ID,
				background: true,
			});
			await tx.createConversation({ ownership: { kind: "task", taskId: id } });
			return id;
		}, context);
		await w.h.restart(context);
		const reopened = await w.h.harness(context);
		await eventually(
			async () => (await reopened.durable.getTask(anchor, context))?.state.status,
			(status) => status === "terminal",
		);
	});
});

describe("stops, reported", () => {
	it("a person's Stop is reported once, even when an entry arrives between its carriers' reports", async () => {
		const open = await w.h.harness(context);
		await open.ready(context);
		const child = await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const both = Promise.withResolvers<void>();
		w.routed([
			[
				/pending first/,
				async () => {
					started.resolve();
					await finish.promise;
					return subagent("list", {});
				},
			],
			[/pending second|"agents"/, hanging(both)],
		]);
		const first = await child.submit({ type: "input", content: "pending first" }, context);
		await started.promise;
		const second = await child.submit({ type: "input", content: "pending second", whenBusy: "steer" }, context);
		finish.resolve();
		await both.promise;
		await stopConversation(open, conversationKey(child.id), context);
		const settled = [await first.wait(context), await second.wait(context)];
		assert.equal(
			(await open.durable.snapshot(LiveDoc, child.id, context))!.runFailure!.inputs.length,
			2,
			"one run, two inputs",
		);
		const phase = carrier(await w.sources()).definition.phases.settled;
		const wake = (value: (typeof settled)[number]) =>
			phase(
				{
					input: { to: child.id, name: "cut-stop" },
					state: { checkpoint: { phase: "settled", attempt: 1 } },
				} as never,
				{
					readSignal: async (_signal: unknown, key: string) =>
						key === "settled-1" ? { kind: "value", value } : undefined,
					conversation: (id: ConversationId, ctx: typeof context) => open.durable.conversation(id, ctx),
					commit: (change: never, ctx: typeof context) => open.durable.commit(change, ctx),
					now: () => Date.now(),
				} as never,
				context,
			);
		await wake(settled[0]!);
		await (
			await child.submit({ type: "write", entry: { kind: "test.annotation", data: { note: "between" } } }, context)
		).wait(context);
		await wake(settled[1]!);
		await (await open.durable.root(context)).waitForIdle(context);
		assert.deepEqual(
			(await w.reportsOf(conversationKey(child.id))).map(({ said }) => said),
			["The user stopped this subagent."],
		);
	});

	it("the main agent's stop quiets only its abort: an answer that won the race is reported", async () => {
		const asked = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		w.routed([
			[/start stoprace/, () => subagent("spawn", { name: "stoprace", task: "Almost done" })],
			[
				/Almost done/,
				async () => {
					asked.resolve();
					await finish.promise;
					return say("Completed normally")();
				},
			],
		]);
		await w.h.ask("start stoprace", context);
		await asked.promise;
		const open = await w.h.harness(context);
		const id = conversationId(await w.registeredKey("stoprace"));
		const child = defined(await open.durable.conversation(id, context), "stoprace conversation");
		const api = {
			conversationId: ROOT_CONVERSATION_ID,
			commit: (change: never, ctx: typeof context) => open.durable.commit(change, ctx),
			conversation: async () => ({
				abort: async () => {
					finish.resolve();
					await child.waitForIdle(context);
					await child.abort(context);
				},
			}),
		};
		const tool = toolOf("stop", open.objects!, await w.sources(), carrier(await w.sources()));
		await tool.execute({ name: "stoprace" } as never, api as never, context);
		await w.carriersDone();
		assert.deepEqual(
			(await w.reportsOf(conversationKey(id))).map(({ said }) => said),
			["Completed normally"],
		);
	});
});

describe("answer and list, read whole", () => {
	it("answer says working while a run's tool step is under way, never its text as an answer", async () => {
		const step = Promise.withResolvers<void>();
		w.routed([
			[/make racer/, () => subagent("spawn", { name: "answerrace", task: "Warm up" })],
			[/Warm up/, say("first final")],
			[
				/round two/,
				() =>
					fauxAssistantMessage(
						[fauxText("middle, not final"), fauxToolCall("codemode", { code: script("list", {}) })],
						{ stopReason: "toolUse" },
					),
			],
			[/"agents"/, hanging(step)],
		]);
		await w.h.ask("make racer", context);
		await w.carriersDone();
		const open = await w.h.harness(context);
		const id = conversationId(await w.registeredKey("answerrace"));
		const child = defined(await open.durable.conversation(id, context), "answerrace conversation");
		await child.submit({ type: "input", content: "round two" }, context);
		await step.promise;
		const api = {
			conversationId: ROOT_CONVERSATION_ID,
			commit: (change: never, ctx: typeof context) => open.durable.commit(change, ctx),
		};
		const tool = toolOf("answer", open.objects!, await w.sources(), carrier(await w.sources()));
		try {
			const got = JSON.stringify(await tool.execute({ name: "answerrace" } as never, api as never, context));
			assert.match(got, /"state":"working"/);
			assert.doesNotMatch(got, /middle, not final/);
		} finally {
			await child.abort(context);
		}
	});

	it("a subagent without an allowlist lists its tools as null: everything the main agent has", async () => {
		w.routed([
			[/start toolreader/, () => subagent("spawn", { name: "toolreader", task: "List our actual tools" })],
			[/List our actual tools/, () => subagent("list", {})],
		]);
		await w.h.ask("start toolreader", context);
		await w.carriersDone();
		const id = conversationId(await w.registeredKey("toolreader"));
		const result = (await w.entries(id))
			.flatMap((entry) => entry.model ?? [])
			.find((message) => message.role === "toolResult" && message.toolName === "codemode");
		assert.ok(result?.role === "toolResult");
		const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		const listed = JSON.parse(text.slice(text.indexOf("{"))) as { agents: { name: string; tools: unknown }[] };
		assert.equal(
			defined(
				listed.agents.find(({ name }) => name === "toolreader"),
				"toolreader row",
			).tools,
			null,
			"an allowlist never set lists as null",
		);
	});
});
