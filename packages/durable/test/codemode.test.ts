import { openStore, sqliteBackend } from "@earendil-works/chord";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	defineTool,
	Harness,
	InboxDoc,
	MemoryStorage,
	type TaskId,
	ToolResultEntry,
	ToolTask,
	type ToolTaskInput,
} from "@earendil-works/pi-durable";
import { num, obj, str } from "@earendil-works/pi-schema";
import { InMemoryTelemetryContext } from "@earendil-works/pi-telemetry";
import { describe, expect, it, vi } from "vitest";
import { CodemodeRepairDoc, type CodemodeToolDetails, createCodemodeExtension } from "../src/codemode/codemode.ts";
import { readCodemodeStore } from "../src/codemode/index.ts";
import { applyCodemodeStoreWrites, CodemodeStoreValueDoc } from "../src/codemode/store.ts";
import { openNodeSqliteDatabase, openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { SqliteStorage } from "../src/storage/sqlite/storage.ts";
import { StoreStorage } from "../src/storage/store/storage.ts";
import { allEntries, chatSetup, openChat } from "./chat-support.ts";
import { codemodeChat, DONE, nestedCount, resultText, script, sqlitePath, tool } from "./codemode-support.ts";
import { addTool } from "./harness-support.ts";
import { ControlledStorage, context } from "./session-support.ts";
import { deferred, eventually, required } from "./task-support.ts";

describe("durable code mode execution", () => {
	it("rejects a script that asks for a background run it cannot report on", async () => {
		const chat = codemodeChat();
		const setup = chat.setup;
		setup.faux.setResponses([script('// @options: {"background": true}\nreturn 1;'), DONE]);
		const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const result = await resultText(root);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("Background codemode scripts are not enabled in this registry");
		expect(await nestedCount(harness), "no nested call runs").toBe(0);
		expect(chat.vm.starts).toBe(0);
	});

	it("aborts a call still running when the script ends", async () => {
		const chat = codemodeChat();
		chat.setup.faux.setResponses([script(`tools.hold({}); await tools.echo({ text: "a" }); return 1;`), DONE]);
		const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), chat.setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(await resultText(root)).toEqual({ text: "1", isError: false });
		const tasks = (await harness.commit((tx) => tx.scanTasks({ kind: ToolTask.definition.name }, 100), context))
			.items;
		const hold = tasks.find(
			(task) =>
				(task.input as ToolTaskInput).kind === "nested" &&
				(task.input as { call: { name: string } }).call.name === "hold",
		)!;
		expect(chat.holds.runs).toBe(1);
		expect(hold.state).toMatchObject({ status: "terminal", outcome: { status: "aborted" } });
		await harness.close(context);
	});

	it("admits no call once the script has ended, even one it made before ending", async () => {
		const chat = codemodeChat();
		chat.holds.block = false;
		const storage = new ControlledStorage();
		// Hold the fingerprint commit, and so the admission of the script's call, until the script has ended.
		chat.vm.onStart = (run) => {
			const held = storage.holdCommits();
			void run.result.then(() => held.release());
		};
		chat.setup.faux.setResponses([script(`tools.echo({ text: "late" }); return 1;`), DONE]);
		const { harness, root } = await openChat(storage, chat.setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(await resultText(root)).toEqual({ text: "1", isError: false });
		expect(chat.echo.size).toBe(0);
		expect(await nestedCount(harness)).toBe(0);
		await harness.close(context);
	});

	it("drops a global's result that arrives after the script finished", async () => {
		const late = deferred<string>();
		const chat = codemodeChat([
			{ name: "slowly", execute: () => late.promise },
			{ name: "quickly", execute: async () => "quick" },
		]);
		chat.setup.faux.setResponses([script(`const pending = slowly(); await quickly(); return 1;`), DONE]);
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), chat.setup);
			await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
			expect(await resultText(root)).toEqual({ text: "1", isError: false });
			// The script's tool call has ended; its pending global resolves now.
			late.resolve("late");
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(rejections).toEqual([]);
			await harness.close(context);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});

	it("rejects a failed tool call with its error text and structured output", async () => {
		const chat = codemodeChat();
		addTool(
			chat.setup.registry,
			tool("fails", async () => ({ output: [{ type: "text", text: "permission denied" }], isError: true })),
		);
		chat.holds.block = false;
		chat.setup.faux.setResponses([
			script(`try { await tools.fails({}); } catch (e) { return [e.message, e.structuredOutput]; }`),
			DONE,
		]);
		const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), chat.setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(await resultText(root)).toEqual({
			text: '["permission denied","permission denied"]',
			isError: false,
		});
		await harness.close(context);
	});

	it("resolves a schema tool's error result that carries its value, and rejects one without with its text", async () => {
		const chat = codemodeChat();
		const Exit = obj({ output: str(), exitCode: num() });
		addTool(
			chat.setup.registry,
			defineTool({
				name: "run",
				description: "run",
				parameters: obj({}),
				structuredOutputSchema: Exit,
				// Like bash on a nonzero exit: an error result with its value.
				execute: async () => ({
					output: [{ type: "text", text: "no matches" }],
					structuredOutput: { output: "no matches", exitCode: 1 },
					isError: true,
				}),
			}),
		);
		addTool(
			chat.setup.registry,
			defineTool({
				name: "denied",
				description: "denied",
				parameters: obj({}),
				structuredOutputSchema: Exit,
				execute: async () => ({ output: [{ type: "text", text: "permission denied" }], isError: true }),
			}),
		);
		chat.holds.block = false;
		chat.setup.faux.setResponses([
			script(
				`const r = await tools.run({});
				let e; try { await tools.denied({}); } catch (error) { e = [error.message, error.structuredOutput ?? null]; }
				return [r.exitCode, r.output, e];`,
			),
			DONE,
		]);
		const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), chat.setup);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(await resultText(root)).toEqual({
			text: '[1,"no matches",["permission denied",null]]',
			isError: false,
		});
		await harness.close(context);
	});

	it("delivers a result only after its journal commit", async () => {
		const storage = new ControlledStorage();
		const seen: string[] = [];
		const chat = codemodeChat([
			{
				name: "first",
				execute: async () => {
					seen.push("first");
					// The next commit is this result's journal commit: it never lands.
					storage.failNextCommit(new Error("lost"));
					return 1;
				},
			},
			{
				name: "second",
				execute: async () => {
					seen.push("second");
					return 2;
				},
			},
		]);
		chat.holds.block = false;
		chat.setup.faux.setResponses([script(`await first(); await second();`), DONE]);
		const { harness, root } = await openChat(storage, chat.setup);
		await root.submit({ type: "input", content: "go" }, context);
		await eventually(() => seen.includes("first"));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(seen).toEqual(["first"]);
		await harness.close(context).catch(() => {});
	});

	it("keeps store() values per conversation, as of a fork's entry", async () => {
		const chat = codemodeChat();
		chat.holds.block = false;
		chat.setup.faux.setResponses([
			script(`store("k", 1); return load("k")`),
			DONE,
			script(`return [load("k") ?? null]`),
			DONE,
		]);
		const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), chat.setup);
		await (await root.submit({ type: "input", content: "first" }, context)).wait(context);
		const firstUser = (await allEntries(root)).find((entry) => entry.kind === "pi.user")!;
		await (await root.submit({ type: "input", content: "second" }, context)).wait(context);
		const results = (await allEntries(root)).filter((entry) => ToolResultEntry.is(entry));
		expect(chat.setup.reports).toEqual([]);
		const texts = results.map((entry) => (entry.model![0] as { content: { text: string }[] }).content[1]!.text);
		expect(texts).toEqual(["1", "[1]"]);
		// A fork at the first input is from before the first script stored anything.
		chat.setup.faux.setResponses([script(`return [load("k") ?? null]`), DONE]);
		const fork = await root.fork(firstUser.id, { ownership: { kind: "ownerless" } }, context);
		await (await fork.submit({ type: "input", content: "fork" }, context)).wait(context);
		const forkResult = (await allEntries(fork)).filter((entry) => ToolResultEntry.is(entry)).at(-1)!;
		expect((forkResult.model![0] as { content: { text: string }[] }).content[1]!.text).toBe("[null]");
		await harness.close(context);
	});

	it.each(["native", "Chord"] as const)("starts a script with paged %s SQLite reads (#1038)", async (backend) => {
		const chat = codemodeChat();
		chat.setup.faux.setResponses([script("return 1;"), DONE]);
		const db = await openNodeSqliteDatabase(await sqlitePath());
		const bulk = vi.spyOn(db, "forEachRow");
		const store = backend === "Chord" ? await openStore(sqliteBackend(db), context) : undefined;
		const storage =
			store === undefined ? await SqliteStorage.open(db) : await StoreStorage.open(store, "harness", context);
		const single = vi.spyOn(storage, "document");
		const start = vi.spyOn(chat.sandbox, "start");
		const { harness, root } = await openChat(storage, chat.setup);
		try {
			const special = ["", "\0", "\ud800", "\udc00", "\ufffd", "😀", "__proto__"];
			const set = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [special[i] ?? `key_${i}`, { i }]));
			await harness.commit((tx) => applyCodemodeStoreWrites(tx, root.id, { set, delete: [] }), context);
			const page = await storage.scanDocuments(
				{
					scope: { kind: "conversation", conversationId: root.id },
					kind: CodemodeStoreValueDoc.definition.kind,
					at: "current",
				},
				400,
				undefined,
				context,
			);
			const storeIds = new Set(page.items.map(({ id }) => id));
			expect(page.items).toHaveLength(300);
			single.mockClear();
			await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
			expect(await resultText(root)).toEqual({ text: "1", isError: false });
			expect(bulk).toHaveBeenCalledTimes(2);
			expect(single.mock.calls.filter(([id]) => storeIds.has(id))).toHaveLength(0);
			const [, launch] = required(start.mock.calls.at(0));
			expect(launch.store).toBeUndefined();
			expect(launch.serializedStore).toMatchObject({ key_299: '{"i":299}' });
			for (const [i, key] of special.entries()) {
				expect(launch.serializedStore?.[key]).toBe(`{"i":${i}}`);
			}
		} finally {
			await harness.close(context);
			await store?.close(context);
		}
	});

	it("journals results that finish together in one commit", async () => {
		const release = deferred();
		let waiting = 0;
		const chat = codemodeChat([
			{
				name: "wait",
				execute: async () => {
					if (++waiting === 50) release.resolve();
					await release.promise;
					return null;
				},
			},
		]);
		chat.holds.block = false;
		chat.setup.faux.setResponses([
			script(`return (await Promise.all(Array.from({ length: 50 }, () => wait()))).length`),
			DONE,
		]);
		const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), chat.setup);
		let journalCommits = 0;
		harness.observeCommits({
			advance: (publication) => {
				for (const change of publication.changes) {
					if (change.type === "document" && change.record.kind === "pi.codemode.journal") journalCommits++;
				}
			},
			end: () => {},
		});
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(await resultText(root)).toEqual({ text: "50", isError: false });
		// The journal's creation and a few groups, not one commit per result (51).
		expect(journalCommits).toBeLessThan(10);
		await harness.close(context);
	});
});

describe("durable code mode background runs and repair", () => {
	it("persists a background script's store and steers its result into a busy run (PIF-494)", async () => {
		const setup = chatSetup();
		const sandbox = new CodemodeSandbox();
		const gate = deferred<void>();
		const activeGate = deferred<void>();
		const activeReached = deferred<void>();
		setup.registry.install(createCodemodeExtension({ sandbox, models: false }));
		addTool(
			setup.registry,
			tool("slow", async () => {
				await gate.promise;
				return { output: [{ type: "text", text: "bg-done" }] };
			}),
		);
		addTool(
			setup.registry,
			tool("active", async () => {
				activeReached.resolve();
				await activeGate.promise;
				return { output: [] };
			}),
		);
		setup.faux.setResponses([
			script('// @options: {"background": true}\nconst v = await tools.slow({});\nstore("k", v);\nreturn v;'),
			DONE,
			fauxAssistantMessage([fauxToolCall("active", {})], { stopReason: "toolUse" }),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		try {
			const submitted = await root.submit({ type: "input", content: "start bg" }, context);
			await submitted.wait(context);
			const entries = await allEntries(root);
			const receiptEntry = entries.find((entry) => ToolResultEntry.is(entry));
			expect(receiptEntry).toBeDefined();
			const receiptMsg = receiptEntry?.model?.[0];
			const details =
				receiptMsg && receiptMsg.role === "toolResult"
					? (receiptMsg.details as CodemodeToolDetails | undefined)
					: undefined;
			expect(details?.background?.runId).toBeDefined();
			const runId = Number(details!.background!.runId) as TaskId;
			// Background task is excluded from ordinary waitForIdle() while still running.
			await harness.waitForIdle(context);
			expect((await harness.getTask(runId, context))?.state.status).not.toBe("terminal");

			const active = await root.submit({ type: "input", content: "stay busy" }, context);
			await activeReached.promise;
			gate.resolve();
			const terminal = await harness.waitForTask(runId, context);
			expect(terminal.state.outcome).toEqual({ status: "completed", result: { ok: true } });
			const origin = { kind: "job", name: "codemode" };
			expect((await harness.snapshot(InboxDoc, root.id, context))?.items).toMatchObject([
				{ mode: "steer", entry: { kind: "pi.user", origin } },
			]);
			activeGate.resolve();
			expect(await active.wait(context)).toMatchObject({ status: "done" });
			await harness.waitForIdle(context);

			const store = await readCodemodeStore(harness, root.id, context);
			expect(store).toEqual({ k: "bg-done" });
			const all = await allEntries(root);
			const delivered = all.find(
				(entry) =>
					entry.kind === "pi.user" &&
					JSON.stringify(entry.model ?? "").includes(`Background codemode script ${runId} completed`),
			);
			expect(delivered).toBeDefined();
			expect(delivered?.model?.[0]).toMatchObject({ origin });
			expect(JSON.stringify(delivered!.model)).toContain("bg-done");
			expect(setup.faux.state.callCount).toBe(4);
		} finally {
			activeGate.resolve();
			gate.resolve();
			await harness.close(context);
		}
	});

	it("repairs VM parse errors and @options errors with // @repair:, rejecting bad oldText and reuse", async () => {
		const setup = chatSetup();
		const sandbox = new CodemodeSandbox();
		setup.registry.install(createCodemodeExtension({ sandbox, models: false }));
		setup.faux.setResponses([script("const x = ; return x;"), DONE]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		try {
			await (await root.submit({ type: "input", content: "broken" }, context)).wait(context);
			const firstResult = await resultText(root);
			expect(firstResult.isError).toBe(true);
			expect(firstResult.text).toContain("Nothing ran.");
			const match = firstResult.text.match(/\/\/ @repair: \{"id":"([^"]+)"/);
			expect(match).not.toBeNull();
			const repairId = match![1]!;

			// Ambiguous/missing oldText fails without consuming the repair ID.
			setup.faux.setResponses([
				script(`// @repair: ${JSON.stringify({ id: repairId, oldText: "not-present", newText: "42" })}`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "bad oldText" }, context)).wait(context);
			const badOld = (await allEntries(root)).filter((entry) => ToolResultEntry.is(entry)).at(-1)!;
			expect(JSON.stringify(badOld.model)).toContain("oldText must be nonempty and match exactly once");
			expect((await harness.snapshot(CodemodeRepairDoc, root.id, context))?.id).toBe(repairId);

			// Valid repair claims & deletes the record and runs the fixed script.
			setup.faux.setResponses([
				script(`// @repair: ${JSON.stringify({ id: repairId, oldText: "const x = ;", newText: "const x = 42;" })}`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "fix" }, context)).wait(context);
			const fixed = (await allEntries(root)).filter((entry) => ToolResultEntry.is(entry)).at(-1)!;
			expect(JSON.stringify(fixed.model)).toContain("42");
			expect((await harness.snapshot(CodemodeRepairDoc, root.id, context))?.id).toBeUndefined();

			// Reusing the already-claimed repair ID fails cleanly.
			setup.faux.setResponses([
				script(`// @repair: ${JSON.stringify({ id: repairId, oldText: "const x = ;", newText: "const x = 99;" })}`),
				DONE,
			]);
			await (await root.submit({ type: "input", content: "reuse" }, context)).wait(context);
			const reused = (await allEntries(root)).filter((entry) => ToolResultEntry.is(entry)).at(-1)!;
			expect(JSON.stringify(reused.model)).toContain("Unknown or expired repair ID");
		} finally {
			await harness.close(context);
		}
	});

	it("preserves background: true across // @repair: when a background script fails to parse", async () => {
		const setup = chatSetup();
		const sandbox = new CodemodeSandbox();
		setup.registry.install(createCodemodeExtension({ sandbox, models: false }));
		setup.faux.setResponses([script('// @options: {"background": true}\nconst x = ; return x;'), DONE, DONE]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		try {
			await (await root.submit({ type: "input", content: "broken bg" }, context)).wait(context);
			const firstReceipt = (await allEntries(root)).filter((entry) => ToolResultEntry.is(entry)).at(-1)!;
			const firstMsg = firstReceipt.model?.[0];
			const firstDetails =
				firstMsg && firstMsg.role === "toolResult"
					? (firstMsg.details as CodemodeToolDetails | undefined)
					: undefined;
			const firstRunId = Number(firstDetails!.background!.runId) as TaskId;
			await harness.waitForTask(firstRunId, context);
			await harness.waitForIdle(context);

			const repairDoc = await harness.snapshot(CodemodeRepairDoc, root.id, context);
			expect(repairDoc?.id).toBeDefined();
			expect(repairDoc?.options?.background).toBe(true);
			const repairId = repairDoc!.id!;

			// Repairing the background script returns a background receipt and delivers the repaired result later.
			setup.faux.setResponses([
				script(`// @repair: ${JSON.stringify({ id: repairId, oldText: "const x = ;", newText: "const x = 77;" })}`),
				DONE,
				DONE,
			]);
			await (await root.submit({ type: "input", content: "fix bg" }, context)).wait(context);
			const repairReceipt = (await allEntries(root)).filter((entry) => ToolResultEntry.is(entry)).at(-1)!;
			expect(JSON.stringify(repairReceipt.model)).toContain("Script running in background.");
			const repairMsg = repairReceipt.model?.[0];
			const repairDetails =
				repairMsg && repairMsg.role === "toolResult"
					? (repairMsg.details as CodemodeToolDetails | undefined)
					: undefined;
			const secondRunId = Number(repairDetails!.background!.runId) as TaskId;
			const terminal = await harness.waitForTask(secondRunId, context);
			expect(terminal.state.outcome).toEqual({ status: "completed", result: { ok: true } });
			await harness.waitForIdle(context);

			const delivered = (await allEntries(root)).find(
				(entry) =>
					entry.kind === "pi.user" &&
					JSON.stringify(entry.model ?? "").includes(`Background codemode script ${secondRunId} completed`),
			);
			expect(delivered).toBeDefined();
			expect(JSON.stringify(delivered!.model)).toContain("77");
		} finally {
			await harness.close(context);
		}
	});

	it("assigns distinct default keys to repeated executeTool() calls from a background codemode global", async () => {
		const setup = chatSetup();
		const sandbox = new CodemodeSandbox();
		const seen: string[] = [];
		addTool(
			setup.registry,
			defineTool({
				name: "record_step",
				description: "Record step",
				parameters: obj({ label: str() }),
				execute: async ({ label }) => {
					seen.push(label);
					return { output: [{ type: "text", text: `ran:${label}` }], structuredOutput: `ran:${label}` };
				},
			}),
		);
		setup.registry.install(
			createCodemodeExtension({
				sandbox,
				models: false,
				globals: [
					{
						name: "stepRunner",
						execute: async (args, api, callContext) => {
							const { label, key } = args as { label: string; key?: string };
							const res = await api.executeTool(
								"record_step",
								{ label },
								callContext,
								key === undefined ? undefined : { key },
							);
							return res.structuredOutput;
						},
					},
				],
			}),
		);
		setup.faux.setResponses([
			script(
				'// @options: {"background": true}\nconst a = await stepRunner({ label: "first" });\nconst b = await stepRunner({ label: "second" });\nconst r1 = await stepRunner({ label: "cached", key: "same" });\nconst r2 = await stepRunner({ label: "cached", key: "same" });\nreturn a + "|" + b + "|" + r1 + "|" + r2;',
			),
			DONE,
			DONE,
		]);
		const telemetry = new InMemoryTelemetryContext();
		const harness = await Harness.open(
			new MemoryStorage(),
			{ models: setup.models, registry: setup.registry, telemetry },
			context,
		);
		harness.resume();
		const root = await harness.root(context, {
			agent: { model: { provider: setup.faux.provider.id, modelId: setup.faux.models[0]!.id } },
		});
		try {
			await (await root.submit({ type: "input", content: "run two bg global calls" }, context)).wait(context);
			const receiptEntry = (await allEntries(root)).filter((entry) => ToolResultEntry.is(entry)).at(-1)!;
			const receiptMsg = receiptEntry.model?.[0];
			const details =
				receiptMsg && receiptMsg.role === "toolResult"
					? (receiptMsg.details as CodemodeToolDetails | undefined)
					: undefined;
			const runId = Number(details!.background!.runId) as TaskId;
			const terminal = await harness.waitForTask(runId, context);
			expect(terminal.state.outcome).toEqual({ status: "completed", result: { ok: true } });
			await harness.waitForIdle(context);
			expect(seen).toEqual(["first", "second", "cached"]);
			const delivered = (await allEntries(root)).find(
				(entry) =>
					entry.kind === "pi.user" &&
					JSON.stringify(entry.model ?? "").includes(`Background codemode script ${runId} completed`),
			);
			expect(JSON.stringify(delivered?.model)).toContain("ran:first|ran:second|ran:cached|ran:cached");
			expect(
				telemetry
					.getSpans()
					.flatMap((span) => span.events)
					.filter((event) => event.name === "pi.durable.replay"),
			).toContainEqual({ name: "pi.durable.replay", attributes: { "tool.name": "record_step" } });
		} finally {
			await harness.close(context);
		}
	});
});
