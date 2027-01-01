import { setTimeout as setTimeoutPromise } from "node:timers/promises";
import type { JsonValue } from "@earendil-works/chord/json";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	defineExtension,
	defineTool,
	type TaskId,
	ToolResultEntry,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import {
	CODEMODE_MODULE_VERSION,
	type CodemodeGlobal,
	CodemodeJournalDoc,
	CodemodeRunDoc,
	createCodemodeTool,
} from "../src/codemode/codemode.ts";
import { applyCodemodeStoreWrites, CodemodeStoreSnapshotDoc } from "../src/codemode/store.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { SqliteStorage } from "../src/storage/sqlite/storage.ts";
import { allEntries, openChat } from "./chat-support.ts";
import {
	codemodeChat,
	DONE,
	nestedCount,
	restart,
	resultText,
	script,
	scriptTask,
	sqlitePath,
	tool,
} from "./codemode-support.ts";
import { addHooks, addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { aborted, deferred, eventually, required } from "./task-support.ts";

/** Change the captured store cut only to exercise divergence checks with altered replay inputs. */
async function replaceReplayStore(tx: Tx, task: TaskId, k: JsonValue): Promise<void> {
	const { conversationId } = required(await tx.task(task));
	await applyCodemodeStoreWrites(tx, conversationId, { set: { k }, delete: [] });
	await tx.retireDoc(CodemodeStoreSnapshotDoc, task);
	await tx.doc(CodemodeStoreSnapshotDoc, task);
}

describe("durable code mode replay", () => {
	it("resumes a script after a restart without running its finished calls again", async () => {
		const chat = codemodeChat();
		const { harness, result } = await restart(
			chat,
			`const a = await tools.echo({ text: "a" });
			const held = await tools.hold({ id: 1 });
			const b = await tools.echo({ text: "b" });
			return [a, held, b];`,
		);
		expect(result).toEqual({ text: '["echo a","held 1","echo b"]', isError: false });
		expect(Object.fromEntries(chat.echo)).toEqual({ a: 1, b: 1 });
		expect(await nestedCount(harness)).toBe(3);
		// The VM ran twice; hold, replay-safe, reran once after the restart.
		expect(chat.vm.starts).toBe(2);
		expect(chat.holds.runs).toBe(2);
		await harness.close(context);
	});

	it("replays results in the order they arrived, not the order the calls were made", async () => {
		const chat = codemodeChat();
		const code = `const order = [];
			await Promise.all([tools.slow({ id: 1 }).then(() => order.push(1)), tools.slow({ id: 2 }).then(() => order.push(2))]);
			await tools.echo({ text: order.join(",") });
			await tools.hold({});
			return order;`;
		// 2 finishes first, then 1.
		chat.slows.release(2);
		const [{ harness, result }] = await Promise.all([
			restart(chat, code),
			chat.slows.finishedCall(2).then(() => chat.slows.release(1)),
		]);
		expect(result).toEqual({ text: "[2,1]", isError: false });
		expect(Object.fromEntries(chat.echo)).toEqual({ "2,1": 1 });
		await harness.close(context);
	});

	it("journals globals with their results and hands a replay the recorded ones", async () => {
		let counter = 0;
		const globals: CodemodeGlobal[] = [{ name: "next", execute: async () => ++counter }];
		const chat = codemodeChat(globals);
		const { harness, result } = await restart(
			chat,
			`const n = await next(); await tools.hold({}); return [n, await next()];`,
		);
		// The first next() ran once and was replayed from the journal; the second ran after the restart.
		expect(result).toEqual({ text: "[1,2]", isError: false });
		expect(counter).toBe(2);
		await harness.close(context);
	});

	it("replays tools.tool_search as discovery without loading a tool or creating a nested search task", async () => {
		const chat = codemodeChat();
		// An unscoped search would rank the tool named exactly "issues" first.
		addTool(
			chat.setup.registry,
			tool("issues", async () => ({})),
		);
		chat.setup.registry.install(
			defineExtension({
				name: "tracker",
				namespace: { name: "tracker", description: "Issue tracker" },
				tools: ["issues_get", "issues_put"].map((name) =>
					defineTool({ ...tool(name, async () => ({})), deferred: true }),
				),
			}),
		);
		const args = { query: "issues", limit: 1, namespace: "tracker" };
		const { harness, root, result } = await restart(
			chat,
			`let found;
			try { found = await tools.tool_search(${JSON.stringify(args)}); } finally { await tools.hold({}); }
			return found;`,
			async (opened, task) => {
				const journal = await opened.snapshot(CodemodeJournalDoc, task, context);
				expect(journal?.entries[0]?.global).toMatchObject({
					name: "tools.tool_search",
					args,
					outcome: { ok: true, value: [{ name: "issues_get" }] },
				});
			},
		);
		expect(chat.vm.starts).toBe(2);
		expect(result.isError).toBe(false);
		expect(JSON.parse(result.text)).toEqual([
			{ name: "issues_get", description: expect.stringContaining("issues_get(args:") as unknown },
		]);
		expect((await root.agent(context)).deferred.map((registration) => registration.name)).toContain("issues_get");
		expect(await nestedCount(harness)).toBe(1);
		const entry = required((await allEntries(root)).find((candidate) => ToolResultEntry.is(candidate)));
		expect(required(entry.model)[0]).toMatchObject({ details: { calls: [{ name: "hold" }] } });
		await harness.close(context);
	});

	it("keeps model-only and inactive tool errors after a restart changes the registered tools", async () => {
		const chat = codemodeChat();
		const publish = tool("publish", async () => ({}));
		const installed = addTool(chat.setup.registry, publish);
		addTool(chat.setup.registry, {
			...tool("deferred_model", async () => ({})),
			callers: ["model"],
			deferred: true,
		});
		const path = await sqlitePath();
		let opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		await opened.root.configure({ tools: { remove: [publish] } }, context);
		chat.setup.faux.setResponses([
			script(`
			const errors = [];
			for (const name of ["codemode", "publish", "deferred_model"]) {
				try { await tools[name]({}); } catch (error) { errors.push(error.message); }
			}
			await tools.hold({ text: errors.join("\\n") });
			return errors;`),
			DONE,
		]);
		const id = (await opened.root.submit({ type: "input", content: "go" }, context)).id;
		await chat.holds.reached.promise;
		await opened.harness.close(context);
		installed.dispose();
		chat.holds.block = false;
		opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		opened.harness.resume();
		expect((await required(await opened.harness.submission(id, context)).wait(context)).status).toBe("done");
		const result = await resultText(opened.root);
		expect(result.isError).toBe(false);
		expect(JSON.parse(result.text)).toEqual([
			expect.stringContaining("codemode is a direct model-only tool"),
			expect.stringContaining("publish is inactive in this session"),
			expect.stringContaining("deferred_model is inactive in this session"),
		]);
		expect(await nestedCount(opened.harness)).toBe(1);
		await opened.harness.close(context);
	});

	it("keeps the script's clock and randomness across a restart", async () => {
		const chat = codemodeChat();
		const { harness, result } = await restart(
			chat,
			`const before = [Date.now(), Math.random()];
			await tools.hold({});
			await tools.echo({ text: String(before[0]) + "/" + String(before[1]) });
			return "ok";`,
		);
		expect(result.text).toBe("ok");
		// One echo: the same arguments, so the rerun admitted no second call.
		expect([...chat.echo.values()]).toEqual([1]);
		await harness.close(context);
	});

	it("ends the call when a resumed script made a different number of calls than before", async () => {
		const chat = codemodeChat();
		const { harness, result } = await restart(
			chat,
			`await tools.echo({ text: "a" }); await tools.hold({});`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					const journal = await tx.doc(CodemodeJournalDoc, task);
					journal.entries[0].issuedAfter = 7;
				}, context);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("after result 1 it had made 2 calls, where it had made 7");
		await harness.close(context);
	});

	it("ends the call at once when a resumed script waits without making a call it made before", async () => {
		const chat = codemodeChat();
		const { harness, result } = await restart(
			chat,
			`await tools.echo({ text: "a" }); await tools.hold({});`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					const journal = await tx.doc(CodemodeJournalDoc, task);
					journal.entries[0].id = 99;
				}, context);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("it waits without making call 99");
		// hold, admitted before the restart, resumed on its own; no call was admitted by the replay.
		expect(await nestedCount(harness)).toBe(2);
		await harness.close(context);
	});

	it("ends the call when a resumed script calls a global with other arguments", async () => {
		const chat = codemodeChat([{ name: "next", execute: async () => 1 }]);
		const { harness, result } = await restart(chat, `await next(); await tools.hold({});`, async (opened, task) => {
			await opened.commit(async (tx) => {
				const journal = await tx.doc(CodemodeJournalDoc, task);
				required(journal.entries[0].global).args = "other";
			}, context);
		});
		expect(result.isError).toBe(true);
		expect(result.text).toContain("call 1 is next");
		await harness.close(context);
	});

	it("admits no call of a diverging replay, even one the script never made before", async () => {
		const chat = codemodeChat();
		// With k set, the replay makes three extra calls after result 1, which the live run did not make; the count in
		// result 1's acknowledgment shows the divergence only after they were issued.
		const { harness, result } = await restart(
			chat,
			`await tools.echo({ text: "a" });
			const extra = load("k") ?? 0;
			for (let i = 0; i < extra; i++) tools.echo({ text: "extra" + i });
			await tools.hold({});`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, 3);
				}, context);
			},
			async (opened, task) => {
				await eventually(
					async () => (await opened.snapshot(CodemodeJournalDoc, task, context))?.entries[0]?.issuedAfter === 2,
				);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("after result 1 it had made 5 calls, where it had made 2");
		expect(Object.fromEntries(chat.echo)).toEqual({ a: 1 });
		expect(await nestedCount(harness)).toBe(2);
		await harness.close(context);
	});

	it("ends the call when a resumed script ends where it went on before", async () => {
		const chat = codemodeChat();
		const { harness, result } = await restart(
			chat,
			`await tools.echo({ text: "a" }); if (load("k")) return "early"; await tools.hold({});`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, true);
				}, context);
			},
			// The live run acknowledged result 1 before the restart: it went on after it.
			async (opened, task) => {
				await eventually(
					async () => (await opened.snapshot(CodemodeJournalDoc, task, context))?.entries[0]?.issuedAfter === 2,
				);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("it ended after result 1, where it went on before");
		await harness.close(context);
	});

	it("ends the call when a resumed script ends before calls the live run made, even without a recorded count", async () => {
		const chat = codemodeChat();
		const { harness, result } = await restart(
			chat,
			`await tools.echo({ text: "a" }); if (load("k")) return "early"; await tools.echo({ text: "b" }); await tools.hold({});`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, true);
					// As if the live run crashed before recording result 1's count.
					const journal = await tx.doc(CodemodeJournalDoc, task);
					delete journal.entries[0].issuedAfter;
				}, context);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("it ended after result 1, where it went on before");
		await harness.close(context);
	});

	it("ends the call when a resumed script makes a call an earlier attempt admitted with other arguments", async () => {
		const chat = codemodeChat();
		const { harness, result } = await restart(
			chat,
			`await tools.echo({ text: load("k") ?? "a" }); await tools.hold({});`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, "other");
					// As if the restart came before the first journal commit: the rerun runs live from the start.
					const journal = await tx.doc(CodemodeJournalDoc, task);
					journal.entries.length = 0;
				}, context);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("different path");
		expect(result.text).toContain("call 1 is tools.echo");
		expect(Object.fromEntries(chat.echo)).toEqual({ a: 1 });
		await harness.close(context);
	});

	it("records a count the live run never recorded as soon as a replay acknowledges it", async () => {
		const chat = codemodeChat();
		const path = await sqlitePath();
		chat.setup.faux.setResponses([script(`await tools.echo({ text: "a" }); await tools.hold({});`), DONE]);
		let opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		const id = (await opened.root.submit({ type: "input", content: "go" }, context)).id;
		await chat.holds.reached.promise;
		await opened.harness.close(context);
		// As if result 1's count was never recorded; hold blocks again after the restart.
		chat.holds.reached = deferred();
		opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		const task = await scriptTask(opened.harness);
		await opened.harness.commit(async (tx) => {
			delete (await tx.doc(CodemodeJournalDoc, task)).entries[0].issuedAfter;
		}, context);
		opened.harness.resume();
		// The replay acknowledges result 1 and goes live; the script waits on hold, and the count is already recorded.
		await chat.holds.reached.promise;
		await eventually(
			async () => (await opened.harness.snapshot(CodemodeJournalDoc, task, context))?.entries[0]?.issuedAfter === 2,
		);
		await opened.harness.close(context);
		chat.holds.block = false;
		opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		opened.harness.resume();
		expect((await required(await opened.harness.submission(id, context)).wait(context)).status).toBe("done");
		await opened.harness.close(context);
	});

	it("stores no outcome when the host closes the sandbox, and replays the script after a restart", async () => {
		const chat = codemodeChat();
		const path = await sqlitePath();
		chat.setup.faux.setResponses([
			script(`await tools.echo({ text: "a" }); await tools.hold({}); return "done";`),
			DONE,
		]);
		let opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		const id = (await opened.root.submit({ type: "input", content: "go" }, context)).id;
		await chat.holds.reached.promise;
		const task = await scriptTask(opened.harness);
		// A host shutting down closes the sandbox before the Harness.
		await chat.sandbox.close();
		await setTimeoutPromise(100);
		expect((await opened.harness.snapshot(CodemodeRunDoc, task, context))?.result).toBeUndefined();
		await opened.harness.close(context);
		// The next process has a new sandbox.
		chat.holds.block = false;
		addTool(
			chat.setup.registry,
			createCodemodeTool({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 }) }),
		);
		opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		opened.harness.resume();
		expect((await required(await opened.harness.submission(id, context)).wait(context)).status).toBe("done");
		expect(await resultText(opened.root)).toEqual({ text: "done", isError: false });
		expect(Object.fromEntries(chat.echo)).toEqual({ a: 1 });
		await opened.harness.close(context);
	});

	it("checks a rerun's calls against an earlier attempt's before admitting any later call", async () => {
		const chat = codemodeChat();
		// With k set, call 1 has other arguments and call 2 is another tool than before; call 3 would be new.
		const { harness, result } = await restart(
			chat,
			`const k = load("k");
			tools.echo({ text: k ?? "a" });
			if (k) tools.echo({ text: "new" });
			await tools.hold({});`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, "x");
					// As if the restart came before the first journal commit.
					(await tx.doc(CodemodeJournalDoc, task)).entries.length = 0;
				}, context);
			},
		);
		expect(result.isError).toBe(true);
		// The first run already made more calls than before.
		expect(result.text).toContain("its first run made 3 calls, where it had made 2");
		expect(await nestedCount(harness)).toBe(2);
		expect(Object.fromEntries(chat.echo)).toEqual({ a: 1 });
		await harness.close(context);
	});

	it("ends the call when a rerun makes a global call where an earlier attempt made a tool call", async () => {
		const chat = codemodeChat([{ name: "pick", execute: async () => 1 }]);
		const { harness, result } = await restart(
			chat,
			`if (load("k")) { await pick(); await tools.echo({ text: "new" }); } else { await tools.hold({}); }`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, true);
				}, context);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("call 1 is pick(), but was tools.hold({})");
		expect(chat.echo.size).toBe(0);
		await harness.close(context);
	});

	it("ends the call when a rerun's first run makes fewer calls than an earlier attempt admitted", async () => {
		// Live, the first run admits hold 1 and hold 2. With k set, it makes only hold 1, and after its result a global and a
		// new tool call: the global's ID is hold 2's key, which no check after the release would see.
		const chat = codemodeChat([{ name: "pick", execute: async () => 1 }]);
		const { harness, result } = await restart(
			chat,
			`const k = load("k");
			const first = tools.hold({ id: 1 });
			if (!k) tools.hold({ id: 2 });
			await first;
			await pick();
			await tools.echo({ text: "new" });`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, true);
				}, context);
			},
			async (opened, task) => {
				await eventually(async () => (await opened.snapshot(CodemodeJournalDoc, task, context))?.firstIssued === 2);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("its first run made 1 calls, where it had made 2");
		expect(chat.echo.size).toBe(0);
		await harness.close(context);
	});

	it("ends the call when a rerun without journal entries ends in its first run, where it went on before", async () => {
		const chat = codemodeChat();
		const { harness, result } = await restart(
			chat,
			`if (load("k")) { store("x", 1); return "early"; } await tools.hold({});`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, true);
				}, context);
			},
			async (opened, task) => {
				await eventually(async () => (await opened.snapshot(CodemodeJournalDoc, task, context))?.firstIssued === 1);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("it ended after result 0, where it went on before");
		await harness.close(context);
	});

	it("checks every call a rerun holds before launching any of them", async () => {
		// Live, call 1 is a global that never finishes and call 2 is hold; with k set, call 1 is a new tool call and call 2
		// holds with other arguments. Checking call 1 alone would launch it before call 2's conflict shows.
		const chat = codemodeChat([
			{
				name: "forever",
				execute: async (_args, _api, callContext) => {
					await aborted(required(callContext.abortSignal));
					return null;
				},
			},
		]);
		const { harness, result } = await restart(
			chat,
			`const k = load("k");
			if (k) tools.echo({ text: "new" }); else forever();
			await tools.hold({ id: k ? 2 : 1 });`,
			async (opened, task) => {
				await opened.commit(async (tx) => {
					await replaceReplayStore(tx, task, true);
				}, context);
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain('call 2 is tools.hold({"id":2}), but was tools.hold({"id":1})');
		expect(chat.echo.size).toBe(0);
		expect(await nestedCount(harness)).toBe(1);
		await harness.close(context);
	});

	it("keeps a global's undefined result undefined, live and replayed", async () => {
		const chat = codemodeChat([{ name: "nothing", execute: async () => undefined }]);
		const { harness, result } = await restart(
			chat,
			`const before = await nothing(); await tools.hold({}); return [before === undefined, (await nothing()) === undefined];`,
		);
		expect(result).toEqual({ text: "[true,true]", isError: false });
		await harness.close(context);
	});

	it("refuses to resume when the sandbox's fingerprint or the code mode version changed", async () => {
		for (const field of ["fingerprint", "version"] as const) {
			const chat = codemodeChat();
			const { harness, result } = await restart(
				chat,
				`await tools.hold({}); await tools.echo({ text: "late" });`,
				async (opened, task) => {
					await opened.commit(async (tx) => {
						const run = await tx.doc(CodemodeRunDoc, task);
						if (field === "fingerprint") {
							required(run.start).fingerprint = "another sandbox";
						} else {
							required(run.start).version = 0;
						}
					}, context);
				},
			);
			expect(result.isError).toBe(true);
			expect(result.text).toContain("cannot resume");
			expect(chat.echo.size).toBe(0);
			await harness.close(context);
		}
	});

	it("rejects an incompatible start without reading its snapshot or journal (#633)", async () => {
		const chat = codemodeChat();
		const find = vi.spyOn(SqliteStorage.prototype, "findDocument");
		const scan = vi.spyOn(SqliteStorage.prototype, "scanDocuments");
		const version = CODEMODE_MODULE_VERSION - 1;
		try {
			const { harness, result } = await restart(
				chat,
				`await tools.hold({}); await tools.echo({ text: "late" });`,
				async (opened, task) => {
					await opened.commit(async (tx) => {
						const start = required((await tx.doc(CodemodeRunDoc, task)).start);
						start.version = version;
						delete start.fingerprint;
					}, context);
					find.mockClear();
					scan.mockClear();
				},
			);
			try {
				expect(result.isError).toBe(true);
				expect(result.text).toContain(
					`it started under code mode version ${version}, this is ${CODEMODE_MODULE_VERSION}`,
				);
				expect(chat.vm.starts).toBe(1);
				expect(chat.echo.size).toBe(0);
				expect(find.mock.calls.map(([address]) => address.kind)).not.toContain(CodemodeJournalDoc.definition.kind);
				expect(scan.mock.calls.map(([query]) => query.kind)).not.toContain("pi.codemode.store");
			} finally {
				await harness.close(context);
			}
		} finally {
			find.mockRestore();
			scan.mockRestore();
		}
	});

	it("times a script out across a restart, without admitting new calls", async () => {
		const chat = codemodeChat();
		// The deadline passes while the Harness is closed, on its clock, which the restart moves a minute past it: on the
		// wall clock a 300 ms deadline also ran out before a loaded machine reached the script's first call, and the case
		// waited for that call forever (ERNDL-1412).
		let skipped = 0;
		chat.setup.now = () => Date.now() + skipped;
		const { harness, result } = await restart(
			chat,
			`// @options: {"timeout_ms": 60000}
			await tools.hold({}); await tools.echo({ text: "late" });`,
			async () => {
				skipped = 120_000;
			},
		);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("deadline passed");
		expect(chat.echo.size).toBe(0);
		expect(chat.vm.starts).toBe(1);
		await harness.close(context);
	});

	it("returns a decided outcome after a restart without running the script again", async () => {
		const chat = codemodeChat();
		const path = await sqlitePath();
		chat.holds.block = false;
		chat.setup.faux.setResponses([script(`return "first"`), DONE]);
		// Stop after execute() returned, so after the outcome is stored, and before the result commits.
		const stopped = { block: true, reached: deferred() };
		addHooks(chat.setup.registry, ToolTask, {
			afterTool: async (call, _result, _api, hookContext) => {
				if (call.name !== "codemode" || !stopped.block) {
					return;
				}
				stopped.reached.resolve();
				await aborted(required(hookContext.abortSignal));
				return;
			},
		});
		let opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		const id = (await opened.root.submit({ type: "input", content: "go" }, context)).id;
		await stopped.reached.promise;
		const task = await scriptTask(opened.harness);
		expect((await opened.harness.snapshot(CodemodeRunDoc, task, context))?.result).toBeDefined();
		await opened.harness.close(context);
		stopped.block = false;
		opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
		opened.harness.resume();
		expect((await required(await opened.harness.submission(id, context)).wait(context)).status).toBe("done");
		expect(await resultText(opened.root)).toEqual({ text: "first", isError: false });
		expect(chat.vm.starts).toBe(1);
		await opened.harness.close(context);
	});
});
