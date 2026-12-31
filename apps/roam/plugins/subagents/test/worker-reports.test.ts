// The subagent worker's reporting, sibling messaging, carrier recovery, and Stop semantics.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { InboxDoc } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { ids, owner, testModelProvider } from "@earendil-works/pi-roam/v1/testing";
import {
	type ConversationId,
	fauxAssistantMessage,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type TaskId,
} from "@earendil-works/pi-roam/v1/worker";
import { stopConversation } from "@earendil-works/pi-roam/v1/worker/sessions";
import { defined } from "../../../test/defined.ts";
import { eventually } from "../../../test/until.ts";
import { Anchor, carrier } from "../tasks.ts";
import { call, gate, hanging, type SubagentsWorker, say, startSubagentsWorker, subagent } from "./worker-fixture.ts";

let current: SubagentsWorker | undefined;

function worker(): SubagentsWorker {
	return defined(current, "subagents worker fixture");
}

await describe("subagents worker: reports, stops, and carriers", async () => {
	before(async () => {
		current = await startSubagentsWorker();
	});

	after(async () => {
		await current?.close();
	});

	async function createRecoveredCarrier(options: {
		readonly providerName: string;
		readonly name: string;
		readonly text: string;
		readonly waits?: { readonly reply: boolean; readonly archive: boolean };
	}): Promise<{ readonly child: ConversationId; readonly task: TaskId }> {
		const w = worker();
		const provider = await testModelProvider(
			w.t,
			{ workspace: w.h.workspace, by: await owner(w.t, context), name: options.providerName },
			context,
		);
		const open = await w.h.harness(context);
		await open.ready(context);
		const Carrier = carrier(await w.sources());
		const made = await open.durable.commit(async (tx) => {
			const anchor = await tx.createTask(Anchor, null, {
				ownership: { kind: "conversation" },
				conversationId: ROOT_CONVERSATION_ID,
				background: true,
			});
			const ownership = { ownership: { kind: "task", taskId: anchor } } as const;
			const child = await tx.createConversation(ownership);
			const author = {
				kind: "conversation",
				conversation: conversationKey(ROOT_CONVERSATION_ID),
				name: "main",
				main: true,
			} as const;
			const task = await tx.createTask(
				Carrier,
				{
					to: child.id,
					name: options.name,
					text: options.text,
					first: true,
					author,
					...(options.waits === undefined ? {} : { waits: options.waits }),
				},
				ownership,
			);
			return { child: child.id, task };
		}, context);
		await w.onA((a, ctx) =>
			defined(a.addAgent, "addAgent")(
				{
					conversation: conversationKey(made.child),
					name: options.name,
					model: { provider, model: ids.model("faux-1"), thinking: "off" },
				},
				ctx,
			),
		);
		return made;
	}

	await describe("reports", async () => {
		await it("a failed run is reported with what ended it, in full", async () => {
			const w = worker();
			const error = "401 authentication_error: invalid x-api-key";
			w.routed([
				[/spawn a breaker/, () => subagent("spawn", { name: "breaker", task: "Break now" })],
				[/Break now/, () => fauxAssistantMessage([], { stopReason: "error", errorMessage: error })],
			]);
			await w.h.ask("spawn a breaker", context);
			const breaker = await w.registeredKey("breaker");
			const reports = await eventually(
				() => w.reportsOf(breaker),
				(found) => found.length > 0,
			);
			assert.deepEqual(
				reports.map(({ author, said }) => [author.kind === "subagent" ? author.outcome : "", said]),
				[["failed", `Failed: model_error. ${error}`]],
				"what ended the run, in full",
			);
		});
	});

	await describe("reports, what they say", async () => {
		await it("an answer is reported verbatim", async () => {
			const w = worker();
			const text = "  indented code\nnext  ";
			w.routed([
				[/start verbatim/, () => subagent("spawn", { name: "verbatim", task: "Please indent" })],
				[/Please indent/, say(text)],
			]);
			await w.h.ask("start verbatim", context);
			await w.carriersDone();
			const verbatim = await w.registeredKey("verbatim");
			assert.deepEqual(
				(await w.reportsOf(verbatim)).map(({ said }) => said),
				[text],
				"the answer's words exactly",
			);
		});

		await it("a refused send is no message sent: the answer with its words is reported", async () => {
			const w = worker();
			w.routed([
				[/start a bad sender/, () => subagent("spawn", { name: "badsend", task: "Send badly" })],
				[/Send badly/, () => subagent("send", { to: "main", message: 42 })],
				[/.*/, say("My actual answer.")],
			]);
			await w.h.ask("start a bad sender", context);
			await w.carriersDone();
			const badsend = await w.registeredKey("badsend");
			assert.deepEqual(
				(await w.reportsOf(badsend)).map(({ said }) => said),
				["My actual answer."],
			);
		});

		await it("a script's sends reach the main agent each, and its answer is reported as it said it", async () => {
			const w = worker();
			const code =
				"for (const message of ['Part one.', 'Part two.']) await tools.pi__subagents__tools__send({ to: 'main', message }); " +
				"return 'sent both';";
			w.routed([
				[/start a messenger/, () => subagent("spawn", { name: "messenger", task: "Send two parts" })],
				[/Send two parts/, () => call("codemode", { code })],
				[/sent both/, say("Part two.")],
			]);
			await w.h.ask("start a messenger", context);
			await w.carriersDone();
			const messenger = await w.registeredKey("messenger");
			assert.deepEqual(
				(await w.inputsBy(ROOT_CONVERSATION_ID, "conversation"))
					.filter(({ author }) => author.kind === "conversation" && author.name === "messenger")
					.map(({ said }) => said),
				["Part one.", "Part two."],
			);
			assert.deepEqual(
				(await w.reportsOf(messenger)).map(({ said }) => said),
				["Part two."],
			);
		});

		await it("a message to a busy subagent joins its run at its next step: the run is reported once", async () => {
			const w = worker();
			const asked = gate();
			const release = gate();
			w.routed([
				[/start a steered one/, () => subagent("spawn", { name: "steered", task: "Work on it" })],
				[
					/Work on it/,
					async () => {
						asked.resolve();
						await release.promise;
						return subagent("list", {});
					},
				],
				[/steer it/, () => subagent("send", { to: "steered", message: "One more point" })],
				[/One more point|"agents"/, say("Finished, both points.")],
			]);
			await w.h.ask("start a steered one", context);
			await asked.promise;
			await w.h.ask("steer it", context);
			const steered = await w.registeredKey("steered");
			await w.waitForInbox(conversationId(steered), "One more point");
			release.resolve();
			await w.carriersDone();
			assert.deepEqual(
				(await w.reportsOf(steered)).map(({ said }) => said),
				["Finished, both points."],
				"one report for the run",
			);
		});

		await it("reaches a busy main agent at its next step, inside its run", async () => {
			const w = worker();
			w.routed([
				[/spawn a quick one/, () => subagent("spawn", { name: "quick", task: "Quick job" })],
				[
					/"name":\s*"quick"/,
					async () => {
						await w.waitForInbox(ROOT_CONVERSATION_ID, "Quick done.");
						return subagent("list", {});
					},
				],
				[/Quick job/, say("Quick done.")],
				[/Quick done\./, say("Main saw it mid-run.")],
			]);
			await w.h.ask("spawn a quick one", context);
			const all = await w.entries(ROOT_CONVERSATION_ID);
			const at = all.findIndex(
				(entry) => inputAuthor(entry)?.kind === "subagent" && JSON.stringify(entry.model).includes("Quick done."),
			);
			assert.ok(at > 0, "reported");
			assert.equal(
				defined(all[at - 1], "entry before report").kind,
				"pi.tool-result",
				"taken right after a step of main's run",
			);
			assert.ok(
				JSON.stringify(defined(all[at + 1], "entry after report").model).includes("Main saw it mid-run."),
				"answered in the same run",
			);
			await w.carriersDone();
		});

		await it("a script's send with wait gets the answer and main hears nothing; a kept subagent stays for more", async () => {
			const w = worker();
			w.routed([
				[/start a critic/, () => subagent("spawn", { name: "critic", task: "Wait for plans" })],
				[/Wait for plans/, say("Ready.")],
				[
					/ask the critic/,
					() =>
						call("codemode", {
							code: "return await tools.pi__subagents__tools__send({ to: 'critic', message: 'Does this plan hold?', wait: true });",
						}),
				],
				[/Does this plan hold/, say("It holds.")],
			]);
			await w.h.ask("start a critic", context);
			await w.carriersDone();
			const critic = await w.registeredKey("critic");
			const initialReports = (await w.reportsOf(critic)).length;
			await w.h.ask("ask the critic", context);
			assert.match(w.lastCodemode().text, /"text":\s*"It holds\."/, "the script's answer");
			await w.carriersDone();
			assert.equal((await w.reportsOf(critic)).length, initialReports, "no report of the waited answer");
			assert.equal((await w.registry()).get("critic"), critic, "kept, not archived");
		});

		await it("a waited answer a run of other messages ended too reaches main once, by its carrier or not at all", async () => {
			const w = worker();
			const asked = gate();
			const release = gate();
			w.routed([
				[/start a shared one/, () => subagent("spawn", { name: "shared", task: "Hold on" })],
				[
					/Hold on/,
					async () => {
						asked.resolve();
						await release.promise;
						return subagent("list", {});
					},
				],
				[
					/wait on it too/,
					() =>
						call("codemode", {
							code: "return await tools.pi__subagents__tools__send({ to: 'shared', message: 'And this', wait: true });",
						}),
				],
				[/"agents"|And this/, say("Both done.")],
			]);
			await w.h.ask("start a shared one", context);
			await asked.promise;
			const waiting = w.h.ask("wait on it too", context);
			const shared = await w.registeredKey("shared");
			await w.waitForInbox(conversationId(shared), "And this");
			release.resolve();
			await waiting;
			await w.carriersDone();
			assert.ok((await w.reportsOf(shared)).length <= 1, "the run's one answer reported at most once");
		});
	});

	await describe("stopping", async () => {
		await it("the main agent's stop reports nothing; the subagent stays listed", async () => {
			const w = worker();
			const asked = gate();
			w.routed([
				[/spawn a sleeper/, () => subagent("spawn", { name: "sleeper", task: "Sleep long" })],
				[/Sleep long/, hanging(asked)],
				[/stop the sleeper/, () => subagent("stop", { name: "sleeper" })],
			]);
			await w.h.ask("spawn a sleeper", context);
			await asked.promise;
			const sleeper = await w.registeredKey("sleeper");
			await w.h.ask("stop the sleeper", context);
			await w.carriersDone();
			assert.deepEqual(await w.reportsOf(sleeper), [], "no report of the main agent's own stop");
			assert.ok((await w.registry()).has("sleeper"), "still a subagent of the session");
		});
	});

	await describe("stopping a run that took a steer", async () => {
		await it("the main agent's stop reports nothing for either message", async () => {
			const w = worker();
			const asked = gate();
			const release = gate();
			const consumed = gate();
			w.routed([
				[/start a steered sleeper/, () => subagent("spawn", { name: "steerstop", task: "Work steered" })],
				[
					/Work steered/,
					async () => {
						asked.resolve();
						await release.promise;
						return subagent("list", {});
					},
				],
				[/steer the sleeper/, () => subagent("send", { to: "steerstop", message: "Also this" })],
				[/stop the steered one/, () => subagent("stop", { name: "steerstop" })],
				[/Also this|"agents"/, hanging(consumed)],
			]);
			await w.h.ask("start a steered sleeper", context);
			await asked.promise;
			await w.h.ask("steer the sleeper", context);
			const steerstop = await w.registeredKey("steerstop");
			await w.waitForInbox(conversationId(steerstop), "Also this");
			release.resolve();
			await consumed.promise;
			await w.h.ask("stop the steered one", context);
			await w.carriersDone();
			assert.deepEqual(await w.reportsOf(steerstop), [], "no report of the main agent's own stop");
		});
	});

	await describe("a person's Stop", async () => {
		await it("is reported to the main agent once, as stopped, for a run that took two messages", async () => {
			const w = worker();
			const first = gate();
			const go = gate();
			const asked = gate();
			w.routed([
				[/spawn a napper/, () => subagent("spawn", { name: "napper", task: "Nap long" })],
				[/tell the napper more/, () => subagent("send", { to: "napper", message: "Also nap" })],
				[
					/Nap long/,
					async () => {
						first.resolve();
						await go.promise;
						return subagent("list", {});
					},
				],
				[/Also nap/, hanging(asked)],
				[/stopped this subagent/, say("Noted.")],
			]);
			await w.h.ask("spawn a napper", context);
			await first.promise;
			await w.h.ask("tell the napper more", context);
			const napper = await w.registeredKey("napper");
			const harness = await w.h.harness(context);
			await w.waitForInbox(conversationId(napper), "Also nap");
			go.resolve();
			await asked.promise;
			await stopConversation(harness, napper, context);
			await w.carriersDone();
			assert.deepEqual(
				(await w.reportsOf(napper)).map(({ author, said }) => [
					author.kind === "subagent" ? author.outcome : "",
					said,
				]),
				[["stopped", "The user stopped this subagent."]],
				"once for the run",
			);
		});

		await it("a message withdrawn before it ran says nothing", async () => {
			const w = worker();
			const asked = gate();
			w.routed([
				[/spawn a busy one/, () => subagent("spawn", { name: "busyone", task: "Busy work" })],
				[/queue a note/, () => subagent("send", { to: "busyone", message: "A queued note" })],
				[/Busy work/, hanging(asked)],
			]);
			await w.h.ask("spawn a busy one", context);
			await asked.promise;
			await w.h.ask("queue a note", context);
			const busyone = await w.registeredKey("busyone");
			const harness = await w.h.harness(context);
			const inbox = await eventually(
				() => harness.durable.snapshot(InboxDoc, conversationId(busyone), context),
				(found) => JSON.stringify(found).includes("A queued note"),
			);
			const item = defined(
				inbox?.items.find((each) => JSON.stringify(each).includes("A queued note")),
				"queued note submission",
			);
			await defined(await harness.durable.submission(item.id, context), "queued submission").abort(context);
			w.routed([[/stop the busy one/, () => subagent("stop", { name: "busyone" })]]);
			await w.h.ask("stop the busy one", context);
			await w.carriersDone();
			assert.deepEqual(await w.reportsOf(busyone), [], "nothing for a message that never ran, nor for main's stop");
		});
	});

	await describe("messages between agents", async () => {
		await it("a subagent's message reaches the main agent by its name; list names the subagents and the tools to give", async () => {
			const w = worker();
			const code = `return await tools.pi__subagents__tools__list({});`;
			w.routed([
				[/spawn a teller/, () => subagent("spawn", { name: "teller", task: "Tell main hello" })],
				[/Tell main hello/, () => subagent("send", { to: "main", message: "Hello from teller" })],
				[/"sent":\s*true|sent/, say("Told.")],
				[/list them/, () => call("codemode", { code })],
			]);
			await w.h.ask("spawn a teller", context);
			const teller = await w.registeredKey("teller");
			const messages = await eventually(
				async () =>
					(await w.inputsBy(ROOT_CONVERSATION_ID, "conversation")).filter(
						({ said }) => said === "Hello from teller",
					),
				(found) => found.length > 0,
			);
			assert.deepEqual(defined(messages[0], "teller message").author, {
				kind: "conversation",
				conversation: teller,
				name: "teller",
			});
			await w.carriersDone();
			await w.h.ask("list them", context);
			const raw: unknown = JSON.parse(w.lastCodemode().text.replace(/^[^{]*/, ""));
			assert.ok(typeof raw === "object" && raw !== null && "agents" in raw && "tools" in raw);
			const agents = Array.isArray(raw.agents) ? raw.agents : [];
			const tools = Array.isArray(raw.tools) ? raw.tools : [];
			assert.ok(
				agents.some(
					(entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "name") === "teller",
				),
				"the subagents by name",
			);
			assert.ok(
				tools.length > 0 &&
					!tools.some(
						(entry) =>
							typeof entry === "object" &&
							entry !== null &&
							Reflect.get(entry, "name") === "pi__subagents__tools",
					),
				"the tools to give, without the implicit subagent tools",
			);
		});
	});

	await describe("reports, the edges", async () => {
		await it("a spawn by a top-level conversation that is not main is not stamped main", async () => {
			const w = worker();
			const open = await w.h.harness(context);
			await open.ready(context);
			const branch = await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			w.routed([[/spawn from a branch/, () => subagent("spawn", { name: "branchkid", task: "Branch work" })]]);
			await (await branch.submit({ type: "input", content: "spawn from a branch" }, context)).wait(context);
			await w.carriersDone();
			const branchkid = await w.registeredKey("branchkid");
			const [input] = await w.inputsBy(conversationId(branchkid), "conversation");
			const first = defined(input, "branchkid input");
			assert.equal(first.author.kind === "conversation" && first.author.conversation, conversationKey(branch.id));
			assert.notEqual(first.author.kind === "conversation" && first.author.main, true, "not main when sent");
		});

		await it("a failed run that took a steer reports once per input, each in full", async () => {
			const w = worker();
			const asked = gate();
			const release = gate();
			w.routed([
				[/start a failing one/, () => subagent("spawn", { name: "fail2", task: "Blocking failed run" })],
				[
					/Blocking failed run/,
					async () => {
						asked.resolve();
						await release.promise;
						return subagent("list", {});
					},
				],
				[/queue a point/, () => subagent("send", { to: "fail2", message: "Other point" })],
				[/Other point|"agents"/, () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 no" })],
				[/Failed: model_error/, say("Noted.")],
			]);
			await w.h.ask("start a failing one", context);
			await asked.promise;
			await w.h.ask("queue a point", context);
			const fail2 = await w.registeredKey("fail2");
			await w.waitForInbox(conversationId(fail2), "Other point");
			release.resolve();
			await w.carriersDone();
			const open = await w.h.harness(context);
			const live = await open.durable.snapshot(LiveDoc, conversationId(fail2), context);
			assert.equal(defined(live?.runFailure, "fail2 runFailure").inputs.length, 2);
			assert.deepEqual(
				(await w.reportsOf(fail2)).map(({ author }) => author.kind === "subagent" && author.outcome),
				["failed", "failed"],
				"one report per input of the failed run",
			);
		});

		await it("a failed input replayed after later runs reports its own failure, whatever failed before it", async () => {
			const w = worker();
			const busy = gate();
			const release = gate();
			const fail = (message: string) => () =>
				fauxAssistantMessage([], { stopReason: "error", errorMessage: message });
			w.routed([
				[/start two failures/, () => subagent("spawn", { name: "twofail", task: "Hold the first generation" })],
				[
					/Hold the first generation/,
					async () => {
						busy.resolve();
						await release.promise;
						return fail("401 trace from the first run")();
					},
				],
				[/queue a late steer/, () => subagent("send", { to: "twofail", message: "Start a new generation" })],
				[/Start a new generation|Resume queued work/, fail("401 trace from the second run")],
				[/Replace live/, say("The third succeeded.")],
			]);
			await w.h.ask("start two failures", context);
			await busy.promise;
			await w.h.ask("queue a late steer", context);
			const twofail = await w.registeredKey("twofail");
			const id = conversationId(twofail);
			await w.waitForInbox(id, "Start a new generation");
			release.resolve();
			const open = await w.h.harness(context);
			const first = await eventually(
				() => open.durable.snapshot(LiveDoc, id, context),
				(live) => live?.runFailure?.detail === "401 trace from the first run",
			);
			const child = defined(await open.durable.conversation(id, context), "twofail conversation");
			await (await child.submit({ type: "input", content: "Resume queued work" }, context)).wait(context);
			await w.carriersDone();
			const second = defined((await open.durable.snapshot(LiveDoc, id, context))?.runFailure, "second runFailure");
			assert.notEqual(defined(first?.runFailure, "first runFailure").taskId, second.taskId, "two runs");
			assert.equal(second.detail, "401 trace from the second run");
			const failures = async (): Promise<readonly string[]> =>
				(await w.reportsOf(twofail))
					.filter(({ author }) => author.kind === "subagent" && author.outcome === "failed")
					.map(({ said }) => said);
			await eventually(failures, (found) => found.length >= 2);
			assert.deepEqual(
				(await failures()).toSorted((a, b) => a.localeCompare(b)),
				["Failed: model_error. 401 trace from the first run", "Failed: model_error. 401 trace from the second run"],
				"each failure reported, the second too",
			);
		});

		await it("a recovered one-shot whose model this worker lacks answers why and is archived: its name is free", async () => {
			const w = worker();
			const open = await w.h.harness(context);
			const made = await createRecoveredCarrier({
				providerName: "absent for a one-shot",
				name: "lostonce",
				text: "Never sent",
				waits: { reply: false, archive: true },
			});
			const ended = await open.durable.waitForTask(made.task, context);
			assert.match(JSON.stringify(ended.state.outcome), /isn't available here; the task was not sent/);
			const archived = await w.conversationsOnA(true);
			assert.ok(
				archived.some(({ conversation }) => conversation === conversationKey(made.child)),
				"archived: its name is free",
			);
			assert.deepEqual(await w.reportsOf(conversationKey(made.child)), [], "its script's answer, never reported");
		});

		await it("a recovered spawn whose model this worker lacks sends nothing and reports why", async () => {
			const w = worker();
			w.routed([[/Not for the default provider/, say("Ran on the inherited provider.")]]);
			const made = await createRecoveredCarrier({
				providerName: "absent after a restart",
				name: "recovered",
				text: "Not for the default provider",
			});
			await w.carriersDone();
			assert.equal(
				(await w.entries(made.child)).some((entry) => entry.model?.[0]?.role === "assistant"),
				false,
				"never answered on another provider",
			);
			const [notSent] = await eventually(
				() => w.reportsOf(conversationKey(made.child)),
				(found) => found.length > 0,
			);
			assert.match(
				defined(notSent, "recovered not-sent report").said,
				/isn't available here; the task was not sent/,
			);
		});
	});

	await describe("carriers", async () => {
		await it("a sibling's message is answered back to it: the sibling gets the answer, main gets nothing for it", async () => {
			const w = worker();
			w.routed([
				[/launch worker A/, () => subagent("spawn", { name: "aa", task: "First job" })],
				[/First job/, say("ready for more")],
				[/launch worker B/, () => subagent("spawn", { name: "bb", task: "Message your sibling" })],
				[/Message your sibling/, () => subagent("send", { to: "aa", message: "Second job" })],
				[/"sent":\s*true/, say("Sent it.")],
				[/Second job/, say("second job done")],
				[/second job done/, say("Thanks aa.")],
			]);
			await w.h.ask("launch worker A", context);
			await w.carriersDone();
			await w.h.ask("launch worker B", context);
			await w.carriersDone();
			const aa = await w.registeredKey("aa");
			const bb = conversationId(await w.registeredKey("bb"));
			const back = await eventually(
				() => w.inputsBy(bb, "subagent"),
				(found) => found.length > 0,
			);
			assert.deepEqual(
				back.map(({ author, said }) => [author.kind === "subagent" && author.name, said]),
				[["aa", "second job done"]],
				"bb gets aa's answer, by aa",
			);
			assert.deepEqual(
				(await w.reportsOf(aa)).map(({ said }) => said),
				["ready for more"],
				"main hears only of its own message",
			);
		});

		await it("one run answering main's message and a sibling's reports to each of them", async () => {
			const w = worker();
			const asked = gate();
			const release = gate();
			w.routed([
				[/launch worker E/, () => subagent("spawn", { name: "ee", task: "Hold on" })],
				[
					/Hold on/,
					async () => {
						asked.resolve();
						await release.promise;
						return subagent("list", {});
					},
				],
				[/launch worker F/, () => subagent("spawn", { name: "ff", task: "Note ee something" })],
				[/Note ee something/, () => subagent("send", { to: "ee", message: "Sibling note" })],
				[/"sent":\s*true/, say("Noted ee.")],
				[/Sibling note|"agents"/, say("both handled")],
			]);
			await w.h.ask("launch worker E", context);
			await asked.promise;
			await w.h.ask("launch worker F", context);
			const ee = await w.registeredKey("ee");
			const ff = conversationId(await w.registeredKey("ff"));
			await w.waitForInbox(conversationId(ee), "Sibling note");
			release.resolve();
			await w.carriersDone();
			const answers = (await w.entries(conversationId(ee))).filter(
				(entry) => entry.model?.[0]?.role === "assistant",
			);
			assert.equal(answers.length, 2, "one run: its tool round, then its one answer");
			assert.deepEqual(
				(await w.reportsOf(ee)).map(({ said }) => said),
				["both handled"],
				"main hears it, for its task",
			);
			assert.deepEqual(
				(await w.inputsBy(ff, "subagent")).map(({ said }) => said),
				["both handled"],
				"the sibling hears it too",
			);
		});

		await it("an archived sender gets the answer written into its transcript, no run; its next input's context holds it", async () => {
			const w = worker();
			const release = gate();
			w.routed([
				[/launch worker C/, () => subagent("spawn", { name: "cc", task: "Wait for work" })],
				[/Wait for work/, say("waiting")],
				[/launch worker D/, () => subagent("spawn", { name: "dd", task: "Hand cc a job" })],
				[/Hand cc a job/, () => subagent("send", { to: "cc", message: "Slow job" })],
				[/"sent":\s*true/, say("Handed.")],
				[
					/Slow job/,
					async () => {
						await release.promise;
						return say("slow job done")();
					},
				],
				[/Anything new/, say("Yes: cc finished.")],
			]);
			await w.h.ask("launch worker C", context);
			await w.carriersDone();
			await w.h.ask("launch worker D", context);
			const dd = await w.registeredKey("dd");
			const open = await w.h.harness(context);
			const child = defined(await open.durable.conversation(conversationId(dd), context), "dd conversation");
			await child.waitForIdle(context);
			await w.onA((a, ctx) => defined(a.archiveAgent, "archiveAgent")({ conversation: dd, archived: true }, ctx));
			const { settings } = await w.sources();
			await until(settings, (now) => now?.known === true && now.conversations.get(dd)?.archived === true, context);
			release.resolve();
			await w.carriersDone();
			const said = await w.inputsBy(conversationId(dd), "subagent");
			assert.deepEqual(
				said.map(({ said: text }) => text),
				["slow job done"],
				"written into dd's transcript",
			);
			assert.equal((await open.durable.snapshot(LiveDoc, conversationId(dd), context))?.run, undefined, "no run");
			const last = defined((await w.entries(conversationId(dd))).at(-1), "last dd entry");
			assert.equal(inputAuthor(last)?.kind, "subagent", "nothing after it: dd never answered it");
			await w.onA((a, ctx) => defined(a.archiveAgent, "archiveAgent")({ conversation: dd, archived: false }, ctx));
			await (await child.submit({ type: "input", content: "Anything new?" }, context)).wait(context);
			const messages = JSON.stringify((await child.context(context)).messages);
			assert.ok(messages.indexOf("slow job done") < messages.indexOf("Anything new?"), "read with its next input");
			assert.ok(messages.includes("slow job done"));
		});

		await it("archives a one-shot and reports its answer when its caller stops waiting", async () => {
			const w = worker();
			const asked = gate();
			const finish = gate();
			const code =
				"return await tools.pi__subagents__tools__spawn({ name: 'stoppedonce', once: true, task: 'Private background work' })";
			w.routed([
				[/fan out and stop/, () => call("codemode", { code })],
				[
					/Private background work/,
					async () => {
						asked.resolve();
						await finish.promise;
						return say("job done")();
					},
				],
				[/job done/, say("received")],
			]);
			const running = w.h.ask("fan out and stop", context);
			await asked.promise;
			const open = await w.h.harness(context);
			await (await open.durable.root(context)).abort(context);
			await running;
			const key = await w.registeredKey("stoppedonce");
			finish.resolve();
			await w.carriersDone();
			assert.ok(
				(await w.entries(conversationId(key))).some((entry) => JSON.stringify(entry.model).includes("job done")),
			);
			const archived = await w.conversationsOnA(true);
			assert.ok(
				archived.some(({ conversation }) => conversation === key),
				"archived: its name is free",
			);
			assert.deepEqual(
				(await w.reportsOf(key)).map(({ said }) => said),
				["job done"],
				"the cancelled wait sends one report",
			);
		});

		await it("a send with once is refused: once is for spawn", async () => {
			const w = worker();
			w.routed([
				[/start a kept one for once/, () => subagent("spawn", { name: "argskid", task: "Await input" })],
				[/send it once/, () => subagent("send", { to: "argskid", message: "oops", once: true })],
			]);
			await w.h.ask("start a kept one for once", context);
			await w.carriersDone();
			await w.h.ask("send it once", context);
			const result = w.lastCodemode();
			assert.ok(
				result.isError && result.text.includes("once: unknown field"),
				"a send takes no once: once is for spawn",
			);
			const argskid = await w.registeredKey("argskid");
			assert.deepEqual(
				(await w.inputsBy(conversationId(argskid), "conversation")).map(({ said }) => said),
				["Await input"],
				"nothing sent",
			);
		});

		await it("a subagent cannot wait for itself: refused before anything is sent", async () => {
			const w = worker();
			const code =
				"return await tools.pi__subagents__tools__send({ to: 'selfwait', message: 'Reply to this', wait: true })";
			w.routed([
				[/start a selfwait/, () => subagent("spawn", { name: "selfwait", task: "Run self wait" })],
				[/Run self wait/, () => call("codemode", { code })],
			]);
			await w.h.ask("start a selfwait", context);
			await w.carriersDone();
			const id = conversationId(await w.registeredKey("selfwait"));
			const said = JSON.stringify(await w.entries(id));
			assert.match(said, /a subagent cannot wait for itself/);
			assert.deepEqual(
				(await w.inputsBy(id, "conversation")).map(({ said: text }) => text),
				["Run self wait"],
				"nothing sent to itself",
			);
		});
	});
});
