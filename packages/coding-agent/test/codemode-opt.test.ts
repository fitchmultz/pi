// vitest: isolated (the first loadout only creates a standby if no earlier file warmed the process-wide pool)
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import * as codemode from "@earendil-works/pi-codemode";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as config from "../src/config.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { activeSessionBranch, SessionManager } from "../src/core/session-manager.ts";
import { createReadTool } from "../src/core/tools/read.ts";
import { DEFAULT_MAX_BYTES, STRUCTURED_MAX_BYTES, splitLinesForCounting } from "../src/core/tools/truncate.ts";
import {
	describeSpill,
	executeCodemode,
	jsonValueEqual,
	readCodemodeStore,
	readCodemodeStoreMap,
	warmCodemodeStandby,
} from "../src/extensions/codemode/execute.ts";
import {
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeStoreEntryData,
	type CodemodeToolDetails,
	createCodemodeToolDefinition,
} from "../src/extensions/codemode/tool.ts";
import { convertMcpResult } from "../src/extensions/mcp/tools.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";

let testModelRegistry: ModelRegistry | undefined;

beforeAll(async () => {
	testModelRegistry = await createInMemoryModelRegistry(AuthStorage.inMemory());
});

function expectTextBlockContaining(block: unknown, expected: string): void {
	expect(
		typeof block === "object" &&
			block !== null &&
			"type" in block &&
			block.type === "text" &&
			"text" in block &&
			typeof block.text === "string"
			? block.text
			: "",
	).toContain(expected);
}

function expectTextBlockMatching(block: unknown, expected: RegExp): void {
	expect(
		typeof block === "object" &&
			block !== null &&
			"type" in block &&
			block.type === "text" &&
			"text" in block &&
			typeof block.text === "string"
			? block.text
			: "",
	).toMatch(expected);
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("codemode spill recovery", () => {
	const page = "read with offset/limit";
	const unpaged = "long lines: in codemode, slice the result of await tools.read({ path }) without limit";
	const bytes = "long lines: use bash to extract a byte range";
	const line = "😀".repeat(DEFAULT_MAX_BYTES / 4);
	const file = "é".repeat(STRUCTURED_MAX_BYTES / 2);

	it.each([
		["empty", "", page],
		["one line", "one", page],
		["trailing newline", "one\ntwo\n", page],
		["empty lines", "\n\n", page],
		["CRLF", "a\r\nb\r\n", page],
		["exact page", `${line}\n${line}`, page],
		["over page by CR", `${line}\r\n`, unpaged],
		["over page by one byte", `x\n${line}a\ny`, unpaged],
		["three-byte code units", "文".repeat(Math.ceil(DEFAULT_MAX_BYTES / 3)), unpaged],
		["exact unpaged read", file, unpaged],
		["over unpaged read by one byte", `${file}\n`, bytes],
		["large file with short lines", `${line}\n`.repeat(21), page],
	])("%s", (_case, text, hint) => {
		expect(describeSpill(text)).toEqual({
			lineCount: splitLinesForCounting(text).length,
			hasLongLine: hint !== page,
			hint,
		});
	});
});

describe("process-wide standby admission", () => {
	const run = (code: string, signal?: AbortSignal) =>
		executeCodemode("standby", { code }, signal, undefined, undefined);

	// Observe replenishment without polling or advancing the idle timer.
	function observeStandbys() {
		const factory = codemode.createStandbyCodemodeWorker;
		const workers: codemode.StandbyCodemodeWorker[] = [];
		const create = vi.spyOn(codemode, "createStandbyCodemodeWorker").mockImplementation((options) => {
			const worker = factory(options);
			if (worker) {
				workers.push(worker);
			}
			return worker;
		});
		const nextStandby = () =>
			new Promise<codemode.StandbyCodemodeWorker>((resolve, reject) => {
				create.mockImplementationOnce((options) => {
					const worker = factory(options);
					if (worker) {
						workers.push(worker);
						resolve(worker);
					} else {
						reject(new Error("Expected a standby worker"));
					}
					return worker;
				});
			});
		return { create, factory, workers, nextStandby };
	}

	it("warms an active loadout and replenishes the standby while the first script still runs", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "2");
		const { nextStandby } = observeStandbys();
		const first = nextStandby();
		const prepareLoadout = createCodemodeToolDefinition().prepareLoadout;
		if (!prepareLoadout) {
			throw new Error("Expected codemode prepareLoadout");
		}
		prepareLoadout({
			callable: [],
			registered: [],
			declared: [],
			getNamespace: () => undefined,
			getExposure: () => "direct",
			getPromptGuidelines: () => [],
		});
		const standby = await first;
		const post = vi.spyOn(Worker.prototype, "postMessage");
		const controller = new AbortController();
		const replacement = nextStandby();
		const running = run("while (true) {}", controller.signal);
		const next = await replacement;
		try {
			expect(standby.dead).toBe(false);
			expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "start" }));
		} finally {
			controller.abort();
			await running;
			await standby.exited;
			next.dispose();
			await next.exited;
		}
	});

	it("handles a shared missing WASM file even when the first execution aborts before launch", async () => {
		const missing = `${config.getQuickJSWasmPath()}.missing`;
		vi.spyOn(config, "getQuickJSWasmPath").mockReturnValue(missing);
		const unhandled = vi.fn<(reason: unknown) => void>();
		process.on("unhandledRejection", unhandled);
		try {
			const controller = new AbortController();
			const first = run("return 1", controller.signal);
			const second = run("return 2");
			controller.abort();
			const [aborted, failed] = await Promise.all([first, second]);
			expect(aborted.isError).toBe(true);
			expectTextBlockContaining(failed.content[1], "ENOENT");
			await setImmediate();
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
		}
	});

	it("starts neither a script nor a standby when aborted a microtask after reservation", async () => {
		await codemode.loadQuickJSWasm(config.getQuickJSWasmPath());
		const once = vi.spyOn(Worker.prototype, "once");
		const create = vi.spyOn(codemode, "createStandbyCodemodeWorker");
		const controller = new AbortController();
		const pending = run("return 1", controller.signal);
		await Promise.resolve();
		controller.abort();
		expect((await pending).isError).toBe(true);
		expect(once.mock.calls.some(([event]) => event === "exit")).toBe(false);
		expect(create).not.toHaveBeenCalled();
	});

	it("retains the 60-second wait deadline when the limit drops while WASM loads", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "2");
		const wasm = await codemode.loadQuickJSWasm();
		const loading = Promise.withResolvers<codemode.CodemodeWasmModule>();
		const load = vi.spyOn(codemode, "loadQuickJSWasm").mockReturnValue(loading.promise);
		const controller = new AbortController();
		const first = run("while (true) {}", controller.signal);
		let result: Awaited<ReturnType<typeof run>> | undefined;
		const second = run("return 2", controller.signal).then((value) => {
			result = value;
			return value;
		});
		const { nextStandby } = observeStandbys();
		const next = nextStandby();
		try {
			await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
			vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
			loading.resolve(wasm);
			await vi.advanceTimersByTimeAsync(60_000);
			expectTextBlockContaining(result?.content[1], "60 seconds");
		} finally {
			controller.abort();
			await Promise.all([first, second]);
			const standby = await next;
			standby.dispose();
			await standby.exited;
		}
	});

	it("never fails an admitted script when the limit drops just after WASM resolves", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "2");
		const wasm = await codemode.loadQuickJSWasm();
		const loading = Promise.withResolvers<codemode.CodemodeWasmModule>();
		const load = vi.spyOn(codemode, "loadQuickJSWasm").mockReturnValue(loading.promise);
		const { nextStandby } = observeStandbys();
		const next = nextStandby();
		const launches = [run("return 1"), run("return 2")];
		await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
		loading.resolve(wasm);
		await Promise.resolve();
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		const results = await Promise.all(launches);
		const standby = await next;
		standby.dispose();
		await standby.exited;
		expect(results.map((result) => result.content[1])).toEqual([
			{ type: "text", text: "1" },
			{ type: "text", text: "2" },
		]);
	});

	it.each([1, 2])("reuses threads but gives every script a fresh VM with a limit of %i", async (limit) => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", String(limit));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { create, workers, nextStandby } = observeStandbys();
		const post = vi.spyOn(Worker.prototype, "postMessage");
		const [first] = await Promise.all([nextStandby(), run("return 1")]);
		for (let i = 0; i < 5; i++) {
			const result = await run(`
				const before = [typeof globalThis.secret, typeof setTimeout, typeof [].extra, Object.isFrozen(Array.prototype)];
				const heap = new Uint8Array(1024 * 1024);
				globalThis.secret = () => heap;
				Array.prototype.extra = 42;
				(async () => { while (true) await null; })();
				return before.join(",");
			`);
			expect(result.content[1]).toEqual({ type: "text", text: "undefined,undefined,undefined,true" });
		}
		vi.advanceTimersByTime(44_999);
		expect(first.dead).toBe(false);
		vi.advanceTimersByTime(1);
		await Promise.all(workers.map((worker) => worker.exited));
		expect(create).toHaveBeenCalledTimes(limit);
		expect(new Set(post.mock.contexts).size).toBe(limit);
	});

	it("retains only two idle workers after staggered overlapping scripts", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "3");
		const { workers } = observeStandbys();
		await warmCodemodeStandby();
		const { tool, run: runWithTool } = fixture();
		const started = Promise.withResolvers<undefined>();
		const finish = Promise.withResolvers<undefined>();
		tool.execute = async () => {
			started.resolve(undefined);
			await finish.promise;
			return { content: [], details: {} };
		};
		const first = runWithTool("await tools.echo({})");
		await started.promise;
		// The second script takes the replacement and leaves a third thread warming.
		const second = await run("return 2");
		finish.resolve(undefined);
		const result = await first;
		try {
			expect(second.isError).toBeUndefined();
			expect(result.isError).toBeUndefined();
			expect(workers.map((worker) => worker.dead)).toEqual([true, false, false]);
			// If the retiring worker exits last, it replenishes the empty pool before the next test.
			await workers[0].exited;
		} finally {
			for (const worker of workers) {
				worker.dispose();
			}
			await Promise.all(workers.map((worker) => worker.exited));
		}
	});

	it("terminates a timed-out standby and starts its replacement only after exit", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		const { nextStandby } = observeStandbys();
		const [first] = await Promise.all([nextStandby(), run("return 1")]);
		const stop = vi.spyOn(Worker.prototype, "terminate");
		const order: string[] = [];
		const exitRecorded = first.exited.then(() => {
			order.push("exit");
			return null;
		});
		const next = nextStandby().then((worker) => {
			order.push("replacement");
			return worker;
		});
		const result = await run('// @options: {"timeout_ms": 100}\nwhile (true) {}');
		expect(result.isError).toBe(true);
		expect(stop).toHaveBeenCalledOnce();
		expect(first.dead).toBe(true);
		await exitRecorded;
		const replacement = await next;
		expect(order).toEqual(["exit", "replacement"]);
		replacement.dispose();
		await replacement.exited;
	});

	it.each(["dead", "different WASM"])("waits for a %s standby to exit at capacity", async (reason) => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		const { create, nextStandby } = observeStandbys();
		const [standby] = await Promise.all([nextStandby(), run("return 1")]);
		const wasm = create.mock.calls[0][0].wasm;
		const module = reason === "dead" ? wasm : structuredClone(wasm);
		const load = vi.spyOn(codemode, "loadQuickJSWasm").mockResolvedValue(module);
		const held = Promise.withResolvers<number>();
		const stop = vi.spyOn(Worker.prototype, "terminate").mockReturnValueOnce(held.promise);
		if (reason === "dead") {
			standby.dispose();
		}
		try {
			const blocked = await run('// @options: {"timeout_ms": 50}\nreturn 2');
			expectTextBlockContaining(blocked.content[1], "while waiting for a free");
			expect(stop).toHaveBeenCalledOnce();
			expect(load.mock.calls.length > 0).toBe(reason !== "dead");
		} finally {
			const worker: unknown = stop.mock.contexts[0];
			stop.mockRestore();
			if (worker instanceof Worker) {
				held.resolve(worker.terminate());
			} else {
				held.reject(new Error("Expected Worker instance"));
			}
			await standby.exited;
		}
		const [replacement, result] = await Promise.all([nextStandby(), run("return 3")]);
		replacement.dispose();
		await replacement.exited;
		expect(result.content[1]).toEqual({ type: "text", text: "3" });
		expect(create.mock.calls[1][0].wasm).toBe(module);
	});

	it("counts a retiring standby until exit even if the limit drops during WASM loading", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "2");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { create, nextStandby } = observeStandbys();
		const wasm = await codemode.loadQuickJSWasm();
		const [standby] = await Promise.all([nextStandby(), run("return 1")]);
		const next = nextStandby();

		const loading = Promise.withResolvers<codemode.CodemodeWasmModule>();
		const load = vi.spyOn(codemode, "loadQuickJSWasm").mockReturnValueOnce(loading.promise);
		const pending = run("return 2");
		await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
		const held = Promise.withResolvers<number>();
		const stop = vi.spyOn(Worker.prototype, "terminate").mockReturnValueOnce(held.promise);
		const once = vi.spyOn(Worker.prototype, "once");
		try {
			vi.advanceTimersByTime(45_000);
			expect(stop).toHaveBeenCalledOnce();
			vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
			loading.resolve(wasm);
			const blocked = run('// @options: {"timeout_ms": 50}\nreturn 3');
			await vi.advanceTimersByTimeAsync(50);
			const blockedResult = await blocked;
			expect(Object.keys(blockedResult.content[1]).toSorted()).toEqual(["text", "type"]);
			expectTextBlockContaining(blockedResult.content[1], "while waiting for a free codemode worker");
			expect(once.mock.calls.some(([event]) => event === "exit")).toBe(false);
			expect(stop).toHaveBeenCalledOnce();
		} finally {
			loading.resolve(wasm);
			const worker: unknown = stop.mock.contexts[0];
			stop.mockRestore();
			if (worker instanceof Worker) {
				held.resolve(worker.terminate());
			} else {
				held.reject(new Error("Expected Worker instance"));
			}
			await standby.exited;
		}
		expect((await pending).content[1]).toEqual({ type: "text", text: "2" });
		const replacement = await next;
		expect(create).toHaveBeenCalledTimes(2);
		replacement.dispose();
		await replacement.exited;
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps launch order when the limit drops after admission", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "3");
		const { create, nextStandby } = observeStandbys();
		const wasm = await codemode.loadQuickJSWasm();
		const loading = Promise.withResolvers<codemode.CodemodeWasmModule>();
		const load = vi.spyOn(codemode, "loadQuickJSWasm").mockReturnValue(loading.promise);
		const order: number[] = [];
		const launches = [1, 2, 3, 4].map(async (n) => {
			const result = await run(`return ${n}`);
			order.push(n);
			return result;
		});
		await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3));
		const next = nextStandby();
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		loading.resolve(wasm);
		const results = await Promise.all(launches);
		expect(results.every((result) => result.isError === undefined)).toBe(true);
		expect(order).toEqual([1, 2, 3, 4]);
		const standby = await next;
		expect(create).toHaveBeenCalledOnce();
		standby.dispose();
		await standby.exited;
	});
});

function fixture() {
	if (!testModelRegistry) {
		throw new Error("Expected testModelRegistry");
	}
	const sessionManager = SessionManager.inMemory();
	const tool: AgentTool = {
		name: "echo",
		label: "Echo",
		description: "Echo text",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
	let count = 0;
	const executeTool: ExtensionToolContext["executeTool"] = async (name, _args, options) => {
		const id = `test/${++count}`;
		options?.onStart?.(id);
		return {
			toolCall: { type: "toolCall", id, name, arguments: {} },
			result: await tool.execute(id, {}),
			isError: false,
		};
	};
	const runtime = createExtensionRuntime();
	runtime.getThinkingLevel = () => "off";
	const runner = new ExtensionRunner([], runtime, process.cwd(), sessionManager, testModelRegistry);
	const ctx: ExtensionToolContext = {
		...runner.createContext(),
		tools: [tool],
		executeTool,
		runInBackground: () => {
			throw new Error("runInBackground is not supported in fixture");
		},
	};
	const guidelines = ["First guideline"];
	const writes: CodemodeStoreEntryData[] = [];
	const run = (code: string, onUpdate?: Parameters<typeof executeCodemode>[3]) =>
		executeCodemode("test", { code }, undefined, onUpdate, ctx, {
			getToolGuidelines: () => new Map([[tool.name, guidelines]]),
			appendEntry: (type, data) => {
				writes.push(data);
				sessionManager.appendCustomEntry(type, data);
			},
		});
	return { tool, guidelines, writes, run };
}

describe("codemode session hot paths", () => {
	it("returns audio metadata as JSON, but never prints an attachment's data (PIF-405)", async () => {
		const { run } = fixture();
		const metadata = { type: "audio", codec: "opus", channels: 2 };
		const audio = { type: "audio", data: "UklGRgAAAABXQVZF", mimeType: "Audio/WAV" };
		const output = async (value: object) => (await run(`return ${JSON.stringify(value)};`)).content.slice(1);
		expect(await output(metadata)).toEqual([{ type: "text", text: JSON.stringify(metadata) }]);
		expect(await output(audio)).toEqual([audio]);
		const malformedDuration = await run(`
			const audio = ${JSON.stringify(audio)};
			await show({ ...audio, durationSec: Infinity }, { ...audio, durationSec: "1" });
			return { ...audio, durationSec: -1 };
		`);
		expect(malformedDuration.content.slice(1)).toStrictEqual([audio, audio, audio]);
		expect(await output({ ...audio, data: "invalid-encoding!" })).toEqual([
			{ type: "text", text: "[Audio omitted: expected base64 data and an audio MIME type.]" },
		]);
	});

	it("shows and returns only videos authorized by this script's host tool calls (PIF-406)", async () => {
		const { tool, run } = fixture();
		const cwd = mkdtempSync(join(tmpdir(), "pi-codemode-video-"));
		onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
		const path = join(cwd, "clip.mp4");
		writeFileSync(
			path,
			Buffer.from("000000186674797069736f6d0000020069736f6d69736f320000000866726565000000086d646174", "hex"),
		);
		const { size, mtimeMs } = statSync(path);
		const source = { kind: "file", path: realpathSync(path), size, mtimeMs };
		const video = { type: "video", mimeType: "video/mp4", source, options: { fps: 4 } };
		const read = createReadTool(cwd);
		tool.name = read.name;
		tool.outputSchema = read.outputSchema;
		tool.execute = (id) => read.execute(id, { path: "clip.mp4", video: { fps: 4 } });
		const result = await run(`
			const [clip] = await show(tools.read({path:"clip.mp4", video:{fps:4}}));
			const video = clip.value;
			if (Object.keys(video).sort().join() !== "handle,mimeType,note,type") throw new Error("expected an opaque handle");
			store("clip", video);
			return {...video, source: {kind:"file", path:"different.mp4"}, options:{fps:1}, data:"AAAA"};
		`);
		expect(result.isError).toBeUndefined();
		expect(result.content.slice(1)).toEqual([
			{
				type: "text",
				text: '==> text 1/2 <==\nread {"path":"clip.mp4","video":{"fps":4}}\nRead video file [video/mp4]',
			},
			video,
			{ type: "text", text: "==> text 2/2 <==\nRead video file [video/mp4]" },
			video,
		]);
		const stale = await run(
			'const old = load("clip"); await tools.read({path:"clip.mp4"}); await show(old); return old;',
		);
		expect(stale.isError).toBeUndefined();
		expectTextBlockContaining(stale.content[1], "[Video unavailable]");
		expect(stale.content.some((block) => block.type === "video")).toBe(false);
		const forged = await run(`const fake = ${JSON.stringify(video)}; await show(fake); return fake;`);
		expect(forged.isError).toBeUndefined();
		expect(forged.content.some((block) => block.type === "video")).toBe(false);
		const info = await run('return {type:"video",codec:"av1"};');
		expect(info.content[1]).toEqual({ type: "text", text: '{"type":"video","codec":"av1"}' });
		const declaration = await run('return await describeTool("read");');
		expectTextBlockContaining(declaration.content[1], "handle: string");
	});

	it("shows embedded MCP media without printing blobs or discarding the structured result", async () => {
		const { tool, run } = fixture();
		const video = { uri: "docs://media/clip.mp4", mimeType: "video/mp4", blob: "dmlk" };
		const audio = { uri: "docs://media/a.wav", mimeType: "audio/wav", blob: "YXVk" };
		const pdf = { uri: "docs://media/a.pdf", mimeType: "application/pdf", blob: "JVBERg==" };
		tool.outputSchema = Type.Unknown();
		tool.execute = () =>
			convertMcpResult(
				"docs",
				"media",
				{
					content: [video, audio, pdf].map((resource) => ({ type: "resource", resource })),
					structuredContent: { count: 3 },
				},
				{ saveOutput: async () => "/tmp/media" },
			);
		const result = await run(`
			const [reply] = await show(tools.echo());
			const { content, structuredContent } = reply.value;
			await show(content[1], content[2].resource);
			return [structuredContent.count, content[0].resource.uri, content[1].resource.blob.length];
		`);
		expect(result.isError).toBeUndefined();
		expect(result.content).toContainEqual({ type: "video", mimeType: video.mimeType, data: video.blob });
		const sound = { type: "audio", mimeType: audio.mimeType, data: audio.blob };
		expect(result.content.filter((block) => block.type === "audio")).toEqual([sound, sound]);
		const text = result.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\\n");
		expect(text).toContain(JSON.stringify([3, video.uri, audio.blob.length]));
		for (const resource of [video, audio, pdf]) {
			expect(text).not.toContain(resource.blob);
		}

		tool.name = "read_mcp_resource";
		tool.execute = async () => ({
			content: [{ type: "video", data: video.blob, mimeType: video.mimeType }],
			structuredContent: { server: "docs", uri: video.uri, contents: [video] },
			details: {},
		});
		const read = await run(`
			const [reply] = await show(tools.read_mcp_resource());
			return reply.value.contents[0];
		`);
		expect(read.isError).toBeUndefined();
		const clip = { type: "video", data: video.blob, mimeType: video.mimeType };
		expect(read.content.filter((block) => block.type === "video")).toEqual([clip, clip]);
	});

	it("authorizes only matching embedded document bytes and preserves the resource URI", async () => {
		const { tool, run } = fixture();
		const doc = { type: "document", filename: "report.pdf", data: "JVBERg==", mimeType: "application/pdf" } as const;
		const resource = { uri: "docs://report.pdf", mimeType: doc.mimeType, blob: doc.data };
		tool.outputSchema = Type.Unknown();
		tool.execute = async () => ({
			content: [doc],
			structuredContent: {
				content: [
					{ type: "resource", resource },
					{ type: "resource", resource: { ...resource, blob: "ZmFrZQ==" } },
				],
			},
			details: {},
		});
		const result = await run(`
			const [response] = await show(tools.echo());
			const [real, other] = response.value.content;
			if (real.resource.blob || other.resource.handle) throw new Error("incorrect resource projection");
			return real.resource;
		`);
		expect(result.isError).toBeUndefined();
		expect(result.content.filter((block) => block.type === "document")).toEqual([doc, doc]);
	});

	it("keeps inline video from typed tools on the host, including content blocks (PIF-406)", async () => {
		const { tool, run } = fixture();
		const video = { type: "video", mimeType: "video/mp4", data: "dmlk" } as const;
		tool.outputSchema = Type.Unknown();
		tool.execute = async () => ({ content: [video], structuredContent: { content: [video] }, details: {} });
		const result = await run(`
			const [response] = await show(tools.echo());
			const clip = response.value.content[0];
			if ("data" in clip || "source" in clip) throw new Error("video payload reached script");
			return clip;
		`);
		expect(result.content.slice(1)).toEqual([{ type: "text", text: "echo" }, video, video]);
	});

	it("shows and returns the original document without exposing local paths or accepting script changes (PIF-409)", async () => {
		const { tool, run } = fixture();
		const cwd = mkdtempSync(join(tmpdir(), "pi-codemode-document-"));
		onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
		const path = join(cwd, "diagram.pdf");
		writeFileSync(path, "%PDF-1.7\n%%EOF\n");
		const { size, mtimeMs } = statSync(path);
		const source = { kind: "file", path: realpathSync(path), size, mtimeMs };
		const document = { type: "document", filename: "diagram.pdf", mimeType: "application/pdf", source };
		const read = createReadTool(cwd);
		tool.name = read.name;
		tool.outputSchema = read.outputSchema;
		tool.execute = (id) => read.execute(id, { path: "diagram.pdf" });
		const result = await run(`
			const [read] = await show(tools.read({path:"diagram.pdf"}));
			const doc = read.value;
			if (Object.keys(doc).sort().join() !== "filename,handle,mimeType,note,type") throw new Error("expected a document handle");
			store("doc", doc);
			return {...doc, source:{kind:"file",path:"other.pdf"}, options:{startPage:2}, filename:"other.pdf"};
		`);
		expect(result.isError).toBeUndefined();
		expect(result.content.filter((block) => block.type === "document")).toEqual([document, document]);
		const text = result.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		expect(text).toContain('read {"path":"diagram.pdf"}');
		expect(text).not.toContain(cwd);
		expect(text).not.toContain("%PDF");
		const stale = await run(
			'const doc = load("doc"); await tools.read({path:"diagram.pdf"}); await show(doc); return doc;',
		);
		expect(stale.isError).toBeUndefined();
		expect(stale.content.every((block) => block.type === "text")).toBe(true);
		const declaration = await run('return await describeTool("read");');
		expectTextBlockMatching(declaration.content[1], /filename: string; handle: string;/);
	});

	it("resolves inline document handles only for their original kind and keeps bytes out of text (PIF-409)", async () => {
		const { tool, run } = fixture();
		const doc = {
			type: "document",
			filename: "notes.rtf",
			mimeType: "application/rtf",
			data: "e1xydGYxfQ==",
		} as const;
		tool.outputSchema = Type.Unknown();
		tool.execute = async () => ({ content: [doc], details: {}, structuredContent: { content: [doc] } });
		const result = await run(`
			const [reply] = await show(tools.echo());
			const doc = reply.value.content[0];
			if ("source" in doc || "data" in doc) throw new Error("document bytes reached script");
			image({...doc, type:"image"});
			await show({...doc, type:"video"});
			return {...doc, handle:"not-issued", data:"Zm9yZ2Vk"};
		`);
		expect(result.isError).toBeUndefined();
		expect(result.content.slice(1)).toEqual([
			{ type: "text", text: "echo" },
			doc,
			{ type: "text", text: "[Image unavailable]\n[Video unavailable]\n[Document unavailable]" },
		]);
	});

	it("does not attach or print raw document data or file references returned by scripts (PIF-409)", async () => {
		const { run } = fixture();
		for (const payload of [{ data: "Zm9yZ2Vk" }, { source: { kind: "file", path: "/private/file.pdf" } }]) {
			const fake = { type: "document", filename: "fake.pdf", mimeType: "application/pdf", ...payload };
			const result = await run(`const doc = ${JSON.stringify(fake)}; await show(doc); return doc;`);
			expect(result.content.slice(1)).toEqual([
				{
					type: "text",
					text: "==> text 1/2 <==\n[Document unavailable]\n==> text 2/2 <==\n[Document unavailable]",
				},
			]);
		}
	});

	it("preserves the duration of shown and returned audio without spilling base64 (PIF-405, PIF-470)", async () => {
		const { tool, run } = fixture();
		const data = "UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==";
		const audio = { type: "audio", data, mimeType: "audio/wav", durationSec: 1 / 16_000 };
		const note = "Read audio file [audio/wav]";
		const read = createReadTool(process.cwd(), {
			operations: {
				access: async () => {
					// Fixture file is always readable.
				},
				readFile: async () => Buffer.from(data, "base64"),
			},
		});
		tool.name = read.name;
		tool.outputSchema = read.outputSchema;
		tool.execute = (id) => read.execute(id, { path: "clip.wav" });
		expect((await tool.execute("direct", {})).structuredContent).toMatchObject(audio);
		const code = 'await show(tools.read({ path: "clip.wav" })); return await tools.read({ path: "clip.wav" });';
		const shown = await run(code);
		expect(shown.content.slice(1)).toEqual([
			{ type: "text", text: `==> text 1/2 <==\nread {"path":"clip.wav"}\n${note}` },
			audio,
			{ type: "text", text: `==> text 2/2 <==\n${note}` },
			audio,
		]);
		const cut = await run(`// @options: {"max_output_tokens": 5}\n${code}`);
		for (const path of [cut.details.fullOutputPath, cut.details.omittedOutputPath]) {
			if (path === undefined || path === "") {
				throw new Error("Expected a text spill");
			}
			onTestFinished(() => unlinkSync(path));
			expect(readFileSync(path, "utf8")).not.toContain(audio.data);
		}
		expect(cut.content.slice(2)).toEqual([audio, audio]);
	});

	it("reuses samples and invalidates all declaration fields, including in-place guideline edits", async () => {
		const { tool, guidelines, run } = fixture();
		const render = vi.spyOn(codemode, "renderToolSample");
		const sample = async () => {
			const result = await run('return ALL_TOOLS.find(tool => tool.name !== "tool_search").description');
			expect(result.isError).toBeUndefined();
			return result.content[1];
		};
		const first = await sample();
		expect(await sample()).toEqual(first);
		expect(render).toHaveBeenCalledOnce();
		tool.description = "Changed description";
		expectTextBlockContaining(await sample(), "Changed description");
		tool.parameters = Type.Object({ message: Type.String() });
		expectTextBlockContaining(await sample(), "message: string");
		tool.outputSchema = Type.Number();
		expectTextBlockContaining(await sample(), "Promise<number>");
		guidelines[0] = "Changed guideline";
		expectTextBlockContaining(await sample(), "Changed guideline");
		tool.name = "repeat";
		expectTextBlockContaining(await sample(), "repeat(args:");
		expect(render).toHaveBeenCalledTimes(6);
	});

	it("observes an in-place replacement in a caller-owned array", () => {
		const manager = SessionManager.inMemory();
		manager.appendCustomEntry("root");
		manager.appendCustomEntry(CODEMODE_STORE_ENTRY_TYPE, { set: { value: 1 }, delete: [] });
		manager.appendCustomEntry("tail");
		const entries = manager.getBranch({ images: "defer" });
		expect(readCodemodeStore(entries)).toEqual({ value: 1 });
		const middle = entries[1];
		if (middle.type !== "custom") {
			throw new Error("Expected store entry");
		}
		entries[1] = { ...middle, data: { set: { value: 2 }, delete: [] } };
		expect(readCodemodeStore(entries)).toEqual({ value: 2 });
	});

	it("does not visit a cached branch prefix again when reading new store entries", () => {
		const manager = SessionManager.inMemory();
		for (let i = 0; i < 100; i++) {
			manager.appendCustomEntry("other");
		}
		const { path } = activeSessionBranch(manager);
		const visit = vi.fn<(index: number) => void>();
		path.forEach((entry, i) => {
			Object.defineProperty(path, i, {
				get: () => {
					visit(i);
					return entry;
				},
			});
		});
		expect(readCodemodeStoreMap(manager).size).toBe(0);
		expect(visit).toHaveBeenCalledTimes(100);
		visit.mockClear();
		manager.appendCustomEntry(CODEMODE_STORE_ENTRY_TYPE, { set: { value: 1 }, delete: [] });
		expect(readCodemodeStoreMap(manager).get("value")).toBe(1);
		expect(visit).not.toHaveBeenCalled();
	});

	it("reuses the deferred branch prefix and isolates forks, switches and rewritten entries", () => {
		const manager = SessionManager.inMemory();
		const append = (value: number) =>
			manager.appendCustomEntry(CODEMODE_STORE_ENTRY_TYPE, { set: { value }, delete: [] });
		const branch = () => manager.getBranch({ images: "defer" });
		const store = () => Object.fromEntries(readCodemodeStoreMap(manager));
		const read = vi.fn<() => number>(() => 1);
		const root = manager.appendCustomEntry(CODEMODE_STORE_ENTRY_TYPE, {
			set: {
				get value() {
					return read();
				},
			},
			delete: [],
		});
		const original = branch();
		read.mockClear();
		expect(store()).toEqual({ value: 1 });
		const left = append(2);
		expect(branch()[0]).toBe(original[0]);
		expect(store()).toEqual({ value: 2 });
		expect(read).toHaveBeenCalledOnce();
		manager.branch(root);
		expect(store()).toEqual({ value: 1 });
		append(3);
		expect(store()).toEqual({ value: 3 });
		manager.branch(left);
		expect(store()).toEqual({ value: 2 });
		const rewritten = [];
		for (const entry of branch()) {
			if (entry.type === "custom") {
				rewritten.push({ ...entry, data: { set: { value: 4 }, delete: [] } });
			} else {
				rewritten.push(entry);
			}
		}
		expect(readCodemodeStore(rewritten)).toEqual({ value: 4 });
		expect(store()).toEqual({ value: 2 });
	});

	it("isolates sessions with identical root and leaf references but different middle entries", () => {
		const left = SessionManager.inMemory();
		left.appendCustomEntry("root");
		left.appendCustomEntry(CODEMODE_STORE_ENTRY_TYPE, { set: { side: "left" }, delete: [] });
		left.appendCustomEntry("leaf");
		const branch = left.getBranch({ images: "defer" });
		const [root, middle, leaf] = branch;
		if (middle.type !== "custom") {
			throw new Error("Expected a store entry");
		}
		const right = SessionManager.inMemory(process.cwd(), undefined, [
			root,
			{ ...middle, data: { set: { side: "right" }, delete: [] } },
			leaf,
		]);
		const other = right.getBranch({ images: "defer" });
		expect(other[0]).toBe(root);
		expect(other[2]).toBe(leaf);
		expect(readCodemodeStoreMap(left).get("side")).toBe("left");
		expect(readCodemodeStoreMap(right).get("side")).toBe("right");
		expect(readCodemodeStoreMap(left).get("side")).toBe("left");
	});

	it("compares repeated deeply nested writes without exhausting the host stack", async () => {
		let left: unknown = 0;
		let right: unknown = 0;
		let diff: unknown = 1;
		for (let i = 0; i < 10_000; i++) {
			left = [left];
			right = [right];
			diff = [diff];
		}
		expect(jsonValueEqual(left, right)).toBe(true);
		expect(jsonValueEqual(left, diff)).toBe(false);

		const { run, writes } = fixture();
		const deep = 'let a = 0; for (let i = 0; i < 1000; i++) a = [a]; store("deep", a)';
		expect((await run(deep)).isError).toBeUndefined();
		expect((await run(deep)).isError).toBeUndefined();
		expect(writes).toHaveLength(1);
	});

	it("rejects store writes that overflow host JSON.stringify without poisoning later scripts", async () => {
		const { run, writes } = fixture();
		const stringify = JSON.stringify;
		const spy = vi.spyOn(JSON, "stringify").mockImplementation(function (
			this: unknown,
			value: unknown,
			replacer?: Parameters<typeof JSON.stringify>[1],
			space?: string | number,
		) {
			if (typeof value === "object" && value !== null && "tooDeep" in value) {
				throw new RangeError("Maximum call stack size exceeded");
			}
			return stringify.call(this, value, replacer, space);
		});
		try {
			const failed = await run('store("deep", { tooDeep: true })');
			expect(failed.isError).toBe(true);
			const text = failed.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			expect(text).toContain('store("deep") value could not be serialized');
			expect(text).toContain("Store writes were not saved");
			expect(writes).toHaveLength(0);
		} finally {
			spy.mockRestore();
		}
		// Subsequent scripts on the same branch still execute normally.
		const next = await run('store("ok", 1); return load("ok")');
		expect(next.isError).toBeUndefined();
		expect(next.content[1]).toEqual({ type: "text", text: "1" });
		expect(writes).toHaveLength(1);
	});

	it("persists object key order changes visible to the next script", async () => {
		const { run, writes } = fixture();
		await run('store("obj", { a: 1, b: 2 })');
		await run('store("obj", { b: 2, a: 1 })');
		expect((await run('return Object.keys(load("obj"))')).content[1]).toEqual({ type: "text", text: '["b","a"]' });
		expect(writes).toHaveLength(2);
	});

	it("skips structurally equal writes and absent deletes, preserving changes in mixed batches", async () => {
		const { run, writes } = fixture();
		await run('store("data", { a: [1, null, { b: true }], c: 2 }); store("old", "delete")');
		const same = 'store("data", { a: [1, null, { b: true }], c: 2 }); store("absent", undefined);';
		expect((await run(same)).isError).toBeUndefined();
		expect(writes).toHaveLength(1);
		await run(`${same} store("new", 3); store("old", undefined)`);
		expect(writes[1]).toEqual({ set: { new: 3 }, delete: ["old"] });
		await run('store("data", { a: [1, null, { b: false }], c: 2 })');
		expect(writes[2]).toEqual({ set: { data: { a: [1, null, { b: false }], c: 2 } }, delete: [] });
	});

	it("keeps running snapshots immutable and shares unchanged rows between updates", async () => {
		const { run } = fixture();
		const updates: CodemodeToolDetails[] = [];
		const result = await run("await tools.echo({}); await tools.echo({})", ({ details }) => updates.push(details));
		expect(result.isError).toBeUndefined();
		expect(updates.map(({ calls }) => calls.map(({ status }) => status))).toEqual([
			[],
			["running"],
			["ok"],
			["ok", "running"],
			["ok", "ok"],
		]);
		expect(updates[1].calls[0]).not.toHaveProperty("durationMs");
		expect(updates[2].calls[0]).toBe(updates[3].calls[0]);
		expect(updates[3].calls[1]).not.toBe(updates[4].calls[1]);
	});
});
