import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { type AssistantMessage, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { type CodemodeRun, CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	type Conversation,
	defineTool,
	type Harness,
	MemoryStorage,
	type PersistedMessage,
	type TaskId,
	type ToolRegistration,
	ToolResultEntry,
	ToolTask,
} from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { expect, onTestFinished } from "vitest";
import { type CodemodeGlobal, createCodemodeTool } from "../src/codemode/codemode.ts";
import { NodeExecutionEnv } from "../src/env/node.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { allEntries, type ChatSetup, chatSetup, openChat } from "./chat-support.ts";
import { addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { aborted, type Deferred, deferred, required } from "./task-support.ts";
import { temporaryDirectory } from "./temp-support.ts";

const Parameters = obj({ text: opt(str()), id: opt(num()) });

export function tool(
	name: string,
	execute: ToolRegistration<typeof Parameters>["execute"],
	replay: "safe" | "unsafe" = "unsafe",
): ToolRegistration<typeof Parameters> {
	return defineTool({ name, description: name, parameters: Parameters, execute, replay });
}

export const DONE = fauxAssistantMessage([fauxText("done")]);

export function script(code: string): AssistantMessage {
	return fauxAssistantMessage([fauxToolCall("codemode", { code }, { id: "s1" })], { stopReason: "toolUse" });
}

export async function sqlitePath(): Promise<string> {
	return join(await temporaryDirectory("pi-durable-codemode-"), "session.sqlite");
}

/**
 * A chat with the code mode tool and test tools:
 * - `echo` returns `echo <text>` and counts its runs by text;
 * - `hold` (replay-safe) waits for `holds.gate` while `holds.block` is set, then returns `held <id>`;
 * - `slow` returns `slow <id>` once `slows.release(id)` was called.
 */
type CodemodeChat = {
	setup: ChatSetup;
	sandbox: CodemodeSandbox;
	vm: { starts: number; onStart?: (run: CodemodeRun) => void };
	echo: Map<string, number>;
	holds: { block: boolean; reached: Deferred; runs: number };
	slows: { release: (id: number) => void; finishedCall: (id: number) => Promise<void> };
};

export function codemodeChat(globals: CodemodeGlobal[] = [], maxOutputTokens?: number): CodemodeChat {
	const setup = chatSetup();
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
	onTestFinished(() => sandbox.close());
	const vm: { starts: number; onStart?: (run: CodemodeRun) => void } = { starts: 0 };
	const start = sandbox.start.bind(sandbox);
	sandbox.start = (code, options) => {
		vm.starts++;
		const run = start(code, options);
		vm.onStart?.(run);
		return run;
	};
	addTool(
		setup.registry,
		createCodemodeTool({ sandbox, globals, ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }) }),
	);
	const echo = new Map<string, number>();
	addTool(
		setup.registry,
		tool("echo", async (args) => {
			echo.set(args.text ?? "", (echo.get(args.text ?? "") ?? 0) + 1);
			return { output: [{ type: "text", text: `echo ${args.text ?? ""}` }] };
		}),
	);
	const holds = { block: true, reached: deferred(), runs: 0 };
	addTool(
		setup.registry,
		tool(
			"hold",
			async (args, _api, callContext) => {
				holds.runs++;
				if (holds.block) {
					holds.reached.resolve();
					await aborted(required(callContext.abortSignal));
				}
				return { output: [{ type: "text", text: `held ${args.id ?? ""}` }] };
			},
			"safe",
		),
	);
	const gates = new Map<number, Deferred>();
	const done = new Map<number, Deferred>();
	const once = (map: Map<number, Deferred>, id: number) => {
		const found = map.get(id) ?? deferred();
		map.set(id, found);
		return found;
	};
	const slows = {
		release: (id: number) => once(gates, id).resolve(),
		/** Resolves once call `id` has finished. */
		finishedCall: (id: number) => once(done, id).promise,
	};
	addTool(
		setup.registry,
		tool("slow", async (args) => {
			await once(gates, args.id ?? 0).promise;
			once(done, args.id ?? 0).resolve();
			return { output: [{ type: "text", text: `slow ${args.id ?? 0}` }] };
		}),
	);
	return { setup, sandbox, vm, echo, holds, slows };
}

export async function scriptTask(harness: Harness): Promise<TaskId> {
	const tasks = (await harness.commit((tx) => tx.scanTasks({ kind: ToolTask.definition.name }, 100), context)).items;
	return required(tasks.find((task) => resultObject(task.input).kind === "model")).id;
}

export async function nestedCount(harness: Harness): Promise<number> {
	const tasks = (await harness.commit((tx) => tx.scanTasks({ kind: ToolTask.definition.name }, 100), context)).items;
	return tasks.filter((task) => resultObject(task.input).kind === "nested").length;
}

type CodemodeMessage = Extract<PersistedMessage, { role: "toolResult" }>;
type ScriptResult = { text: string; isError: boolean };

/** The last code mode call's persisted result. */
export async function resultMessage(root: Conversation): Promise<CodemodeMessage> {
	const entry = required((await allEntries(root)).findLast((candidate) => ToolResultEntry.is(candidate)));
	const message = entry.model?.[0];
	assert(message?.role === "toolResult");
	return message;
}

/** The script output without its elapsed-time header. */
export async function resultText(root: Conversation): Promise<ScriptResult> {
	const { content, isError } = await resultMessage(root);
	const text = content.map((item) => (item.type === "text" ? item.text : "")).join("");
	return { text: text.replace(/^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/, ""), isError };
}

/** Narrow a JSON object at the persisted task or result boundary. */
export function resultObject(value: unknown): Record<string, unknown> {
	assert(isResultObject(value));
	return value;
}

function isResultObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The ordered rows of a persisted code mode result. */
export function callRows(message: CodemodeMessage): Record<string, unknown>[] {
	const rows = resultObject(message.details).calls;
	assert(Array.isArray(rows));
	return rows.map(resultObject);
}

/** Read a string field from a persisted result. */
export function resultString(value: unknown): string {
	assert(typeof value === "string");
	return value;
}

/**
 * Run `code` until `holds.reached`, close the Harness (a restart), let `between` change the stored state, then reopen
 * with `hold` no longer blocking and wait for the answer.
 */
export async function restart(
	chat: CodemodeChat,
	code: string,
	between: (harness: Harness, task: TaskId) => Promise<void> = async () => {},
	beforeClose: (harness: Harness, task: TaskId) => Promise<void> = async () => {},
): Promise<{ harness: Harness; root: Conversation; result: ScriptResult }> {
	const path = await sqlitePath();
	chat.setup.faux.setResponses([script(code), DONE]);
	let opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
	const id = (await opened.root.submit({ type: "input", content: "go" }, context)).id;
	await chat.holds.reached.promise;
	await beforeClose(opened.harness, await scriptTask(opened.harness));
	await opened.harness.close(context);
	chat.holds.block = false;
	opened = await openChat(await openNodeSqliteStorage(path), chat.setup);
	await between(opened.harness, await scriptTask(opened.harness));
	opened.harness.resume();
	expect((await required(await opened.harness.submission(id, context)).wait(context)).status).toBe("done");
	return { ...opened, result: await resultText(opened.root) };
}

/** Real file outputs, with their temp directories owned by the test. */
export class TemporaryOutputEnv extends NodeExecutionEnv {
	override async createTempDir(
		prefix: string | undefined,
		callContext: Context,
	): ReturnType<NodeExecutionEnv["createTempDir"]> {
		const result = await super.createTempDir(prefix, callContext);
		if (result.ok) {
			onTestFinished(() => rm(result.value, { recursive: true, force: true }));
		}
		return result;
	}
}

/** Run `code` once in a chat with a Node environment; the result's content and details. */
export async function runScript(
	code: string,
	chat = codemodeChat(),
): Promise<{ text: string; message: CodemodeMessage }> {
	chat.holds.block = false;
	const cwd = await temporaryDirectory("pi-codemode-env-");
	chat.setup.faux.setResponses([script(code), DONE]);
	const { harness, root } = await openChat(new MemoryStorage(), chat.setup, {
		env: new TemporaryOutputEnv({ cwd }),
	});
	await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
	const message = await resultMessage(root);
	await harness.close(context);
	return {
		text: message.content.map((item) => (item.type === "text" ? item.text : `<${item.type}>`)).join(""),
		message,
	};
}
