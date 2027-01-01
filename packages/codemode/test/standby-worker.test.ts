import { execFile } from "node:child_process";
import { on } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
	CodemodeSandbox,
	type CodemodeSandboxOptions,
	type CodemodeWasmModule,
	createStandbyCodemodeWorker,
	loadQuickJSWasm,
	type StandbyCodemodeWorkerOptions,
} from "../src/index.ts";
import {
	isWorkerReadyMessage,
	isWorkerToHostMessage,
	type StandbyStartMessage,
	type StandbyWorkerData,
	type VmStartData,
	type WorkerToHostMessage,
} from "../src/runtime/protocol.ts";

import { prepareVm, startVm } from "../src/runtime/vm.ts";

const wasm = await loadQuickJSWasm();

function hasWebAssemblyModule(value: unknown): value is { Module: new (bytes: Uint8Array) => CodemodeWasmModule } {
	return typeof value === "object" && value !== null && "Module" in value && typeof value.Module === "function";
}

function prepare(options: Omit<StandbyCodemodeWorkerOptions, "wasm"> = {}) {
	const standby = createStandbyCodemodeWorker({ wasm, ...options });
	if (!standby) {
		throw new Error("Expected a standby worker");
	}
	onTestFinished(() => {
		standby.dispose();
		return standby.exited;
	});
	return standby;
}

function create(options: CodemodeSandboxOptions = {}) {
	const standby = prepare({ workerUrl: options.workerUrl, memoryLimitBytes: options.memoryLimitBytes });
	const takeStandbyWorker = vi.fn<NonNullable<CodemodeSandboxOptions["takeStandbyWorker"]>>(() => standby);
	const sandbox = new CodemodeSandbox({ wasm, takeStandbyWorker, ...options });
	onTestFinished(() => sandbox.close());
	return { sandbox, standby, takeStandbyWorker };
}

describe("standby workers", () => {
	it("keeps the exact FNV-1a prelude fingerprint and never checks out a worker for deterministic runs", async () => {
		const { sandbox, standby, takeStandbyWorker } = create();
		const onStarted = vi.fn<(summary: string) => void>();
		const run = sandbox.start("return Date.now()", {
			startedAt: 42,
			seed: 1,
			onStarted,
			onCall: vi.fn<() => void>(),
		});
		expect(await run.result).toMatchObject({ ok: true, value: 42 });
		expect(onStarted).toHaveBeenCalledTimes(1);
		expect(onStarted.mock.calls[0]?.[0]).toContain("prelude 82c456d8,");
		expect(takeStandbyWorker).not.toHaveBeenCalled();
		expect(standby.dead).toBe(false);
	});

	it("rebases performance time and locks it down after 350 ms idle", async () => {
		const { sandbox, standby } = create();
		await delay(350);
		expect(standby.dead).toBe(false);
		const result = await sandbox.execute(`
			const { writable, configurable } = Object.getOwnPropertyDescriptor(globalThis, "performance");
			return [
				performance.now(), Date.now(), performance.timeOrigin,
				Object.isFrozen(performance), Object.isFrozen(performance.now), writable, configurable,
			];
		`);
		const now = Date.now();
		expect(standby.dead).toBe(true);
		if (!result.ok) {
			throw new Error(result.error.message);
		}
		if (!Array.isArray(result.value)) {
			throw new Error("Expected array result");
		}
		const values: readonly unknown[] = result.value;
		const elapsed = values[0];
		const wall = values[1];
		const origin = values[2];
		const lockdown = values.slice(3);
		if (typeof elapsed !== "number" || typeof wall !== "number" || typeof origin !== "number") {
			throw new Error("Expected numeric timing values");
		}
		expect(elapsed).toBeGreaterThanOrEqual(0);
		expect(elapsed).toBeLessThan(50);
		expect(Math.abs(wall - now)).toBeLessThan(100);
		expect(Math.abs(wall - (origin + elapsed))).toBeLessThan(100);
		expect(lockdown).toEqual([true, true, false, false]);
	});

	it("seeds Math.random independently even for concurrently prepared VMs", async () => {
		const runs = [create(), create()];
		const values = await Promise.all(
			runs.map(async ({ sandbox, standby }) => {
				const result = await sandbox.execute("return Math.random()");
				if (!result.ok) {
					throw new Error(result.error.message);
				}
				expect(standby.dead).toBe(true);
				return result.value;
			}),
		);
		expect(values[0]).not.toBe(values[1]);
	});

	it.each(["standby", "cold"])("seeds %s VMs independently at identical clock readings", async (kind) => {
		const now = 1_700_000_000_000;
		vi.useFakeTimers({ now, toFake: ["Date", "hrtime"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const data: VmStartData = {
			code: "return [Date.now(), performance.timeOrigin, performance.now(), Math.random()]",
			tools: [],
			globals: [],
			pendingNamespaces: [],
			store: {},
			memoryLimitBytes: undefined,
		};
		const sample = async () => {
			const options = { wasm, shouldInterrupt: () => false };
			const messages: WorkerToHostMessage[] = [];
			const post = (message: WorkerToHostMessage) => messages.push(message);
			const session =
				kind === "standby"
					? (await prepareVm(options)).start(data, post)
					: await startVm({ ...options, data, post });
			session.dispose();
			const message: WorkerToHostMessage | undefined = messages.at(0);
			if (
				message === undefined ||
				message.type !== "done" ||
				!message.ok ||
				message.value === undefined ||
				message.value === ""
			) {
				throw new Error("VM did not return a sample");
			}
			const parsed: unknown = JSON.parse(message.value);
			if (
				!Array.isArray(parsed) ||
				parsed.length !== 4 ||
				!parsed.every((value): value is number => typeof value === "number")
			) {
				throw new Error("Expected four numeric sample values");
			}
			const [wall, origin, elapsed, random] = parsed;
			expect([wall, origin, elapsed]).toEqual([now, now, 0]);
			return random;
		};
		const first = await sample();
		expect(await sample()).not.toBe(first);
	});

	it("freezes built-ins while allowing instance overrides", async () => {
		const { sandbox, standby } = create();
		const result = await sandbox.execute(`
			"use strict";
			const blocked = [];
			for (const patch of [
				() => { Array.prototype.toJSON = () => "patched"; },
				() => { Object.prototype.extra = true; },
				() => { globalThis.JSON = {}; },
			]) {
				try { patch(); } catch (error) { blocked.push(error.name); }
			}
			class MyError extends Error { constructor(m) { super(m); this.name = "MyError"; } }
			return [blocked, JSON.stringify([1]), new MyError("test").toString()];
		`);
		expect(result).toMatchObject({
			ok: true,
			value: [["TypeError", "TypeError", "TypeError"], "[1]", "MyError: test"],
		});
		expect(standby.dead).toBe(true);
	});

	// PIF-493
	it("starts cold and prepared VMs on 512 KiB without preloading an oversized snapshot or retaining prior loads", async () => {
		const memoryLimitBytes = 512 * 1024;
		const unread = "x".repeat(256 * 1024 - 2);
		const small = "s".repeat(16 * 1024);
		const store = { a: unread, b: unread, c: unread, d: unread, small };
		const code = `
			let total = 0;
			for (let i = 0; i < 100; i++) total += load("small").length;
			await null;
			return total + load("small").length;`;
		const expected = { ok: true, value: small.length * 101 };
		const cold = new CodemodeSandbox({ wasm, memoryLimitBytes });
		onTestFinished(() => cold.close());
		expect(await cold.execute(code, { store })).toMatchObject(expected);
		const { sandbox, standby } = create({ memoryLimitBytes });
		expect(await sandbox.execute(code, { store })).toMatchObject(expected);
		await standby.exited;
	});

	it("enforces the same heap limit as a cold VM", async () => {
		const memoryLimitBytes = 8 << 20;
		const { sandbox, standby } = create({ memoryLimitBytes });
		const cold = new CodemodeSandbox({ wasm, memoryLimitBytes });
		onTestFinished(() => cold.close());
		const script = "return new Uint8Array(16 << 20)";
		const result = await sandbox.execute(script);
		expect(result).toMatchObject({ ok: false, error: { name: "InternalError", message: "out of memory" } });
		expect(result).toEqual(await cold.execute(script));
		expect(standby.dead).toBe(true);
	});

	it("turns deep recursion into a catchable RangeError", async () => {
		const { sandbox, standby } = create();
		const result = await sandbox.execute(`
			function dive() { dive(); }
			try { dive(); } catch (error) { return error.name; }
		`);
		expect(result).toMatchObject({ ok: true, value: "RangeError" });
		expect(standby.dead).toBe(true);
	});

	describe.each(["while (true) {}", "while (true) await null"])("%s", (loop) => {
		it.each(["aborted", "timeout"])("terminates after the running script is %s", async (kind) => {
			const controller = new AbortController();
			const started = Promise.withResolvers<undefined>();
			const { sandbox, standby } = create({
				tools: [{ name: "running", execute: () => started.resolve(undefined) }],
			});
			const pending = sandbox.execute(`tools.running(); ${loop}`, { signal: controller.signal, timeoutMs: 500 });
			await started.promise;
			if (kind === "aborted") {
				controller.abort();
			}
			expect(await pending).toMatchObject({ ok: false, error: { kind } });
			await standby.exited;
		});
	});

	it("applies a checkout-time abort to the script, not the prelude", async () => {
		const interrupt = new SharedArrayBuffer(4);
		const workerData: StandbyWorkerData = { standby: true, wasm, interrupt };
		const worker = new Worker(new URL("../src/runtime/worker.ts", import.meta.url), { workerData });
		try {
			const messages = on(worker, "message");
			worker.postMessage(
				{
					type: "start",
					data: {
						code: "while (true) {}",
						tools: [],
						globals: [],
						pendingNamespaces: [],
						store: {},
						memoryLimitBytes: undefined,
					},
				} satisfies StandbyStartMessage,
				[],
			);
			// Simulate a delayed terminate(): the host sets the interrupt flag immediately after checkout.
			Atomics.store(new Int32Array(interrupt), 0, 1);
			let ready = false;
			let readyWhenReceived = false;
			let received: WorkerToHostMessage | undefined;
			for await (const [message] of messages) {
				if (isWorkerReadyMessage(message)) {
					ready = true;
				}
				if (isWorkerToHostMessage(message)) {
					readyWhenReceived = ready;
					received = message;
					break;
				}
			}
			expect(readyWhenReceived).toBe(true);
			expect(received).toMatchObject({ type: "crash" });
			expect(received?.type === "crash" ? received.message : "").toContain("interrupted");
		} finally {
			await worker.terminate();
		}
	});

	it("accepts immediate checkout before ready and releases admission only on exit", async () => {
		const release = vi.fn<() => void>();
		const acquireWorker = vi.fn<() => () => void>(() => release);
		const onWorkerStarted = vi.fn<() => void>();
		const { sandbox, standby, takeStandbyWorker } = create({
			acquireWorker,
			onWorkerStarted,
			tools: [{ name: "echo", execute: (args) => args }],
		});
		const result = await sandbox.execute('return await tools.echo(load("key"))', { store: { key: { exact: 42 } } });
		expect(result).toMatchObject({ ok: true, value: { exact: 42 } });
		expect(takeStandbyWorker).toHaveBeenCalledTimes(1);
		const [checkoutRequest] = takeStandbyWorker.mock.calls[0];
		expect(checkoutRequest.workerUrl).toBeInstanceOf(URL);
		expect(checkoutRequest.wasm).toBe(wasm);
		expect(checkoutRequest.memoryLimitBytes).toBeUndefined();
		expect(acquireWorker).toHaveBeenCalledBefore(takeStandbyWorker);
		expect(onWorkerStarted).toHaveBeenCalledTimes(1);
		await standby.exited;
		expect(release).toHaveBeenCalledTimes(1);
	});

	it("does not reuse a claimed VM or dispose it out from under a running script", async () => {
		const started = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		const { sandbox, standby } = create({
			tools: [
				{
					name: "wait",
					execute() {
						started.resolve(undefined);
						return resume.promise;
					},
				},
			],
		});
		const first = sandbox.execute("globalThis.marker = 42; await tools.wait(); return marker;");
		await started.promise;
		standby.dispose();
		expect(standby.dead).toBe(false);
		expect(await sandbox.execute("return typeof globalThis.marker")).toMatchObject({ ok: true, value: "undefined" });
		resume.resolve(undefined);
		expect(await first).toMatchObject({ ok: true, value: 42 });
		await standby.exited;
	});

	it("discards a mismatched worker and launches cold with the requested limit", async () => {
		const standby = prepare({ memoryLimitBytes: 8 << 20 });
		const sandbox = new CodemodeSandbox({ wasm, takeStandbyWorker: () => standby });
		onTestFinished(() => sandbox.close());
		expect(await sandbox.execute("return new Uint8Array(16 << 20).length")).toMatchObject({
			ok: true,
			value: 16 << 20,
		});
		expect(standby.dead).toBe(true);
		await standby.exited;
	});

	it("discards a standby prepared with a different wasm module and runs the configured one", async () => {
		const webAssembly: unknown = Object.getOwnPropertyDescriptor(globalThis, "WebAssembly")?.value;
		if (!hasWebAssemblyModule(webAssembly)) {
			throw new Error("Expected global WebAssembly.Module constructor");
		}
		const empty = new webAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
		const cold = new CodemodeSandbox({ wasm: empty });
		onTestFinished(() => cold.close());
		const failure = await cold.execute("return 42");
		expect(failure).toMatchObject({ ok: false, error: { kind: "sandbox" } });
		const { sandbox, standby } = create({ wasm: Promise.resolve(empty) });
		expect(await sandbox.execute("return 42")).toEqual(failure);
		expect(standby.dead).toBe(true);
	});

	it("drops pending replies, host bindings, store and heap between checkouts of one thread", async () => {
		const memoryLimitBytes = 8 << 20;
		const recycle = vi.fn<() => boolean>(() => true);
		const standby = prepare({ memoryLimitBytes, recycle });
		const options = { wasm, memoryLimitBytes, takeStandbyWorker: () => standby };
		const late = Promise.withResolvers<string>();
		const first = new CodemodeSandbox({
			...options,
			tools: [{ name: "old", execute: () => late.promise }],
			globals: [{ name: "previous", execute: () => 1 }],
		});
		const current = Promise.withResolvers<string>();
		const started = Promise.withResolvers<undefined>();
		const next = new CodemodeSandbox({
			...options,
			tools: [
				{
					name: "newTool",
					execute() {
						started.resolve(undefined);
						return current.promise;
					},
				},
			],
		});
		onTestFinished(() => Promise.all([first.close(), next.close()]).then(() => undefined));
		const before = await first.execute(
			`
			const bytes = new Uint8Array(5 << 20);
			bytes[0] = 17;
			globalThis.keep = () => bytes;
			tools.old().then(() => text("stale"));
			return load("a");
		`,
			{ store: { a: "first" } },
		);
		expect(before).toMatchObject({ ok: true, value: "first", calls: [{ status: "cancelled" }] });
		expect(recycle).toHaveBeenCalledWith(standby);
		const pending = next.execute(`
			const answer = await tools.newTool();
			return [answer, typeof keep, typeof previous, typeof load("a"), new Uint8Array(5 << 20)[0], ALL_TOOLS.map(t => t.name)];
		`);
		await started.promise;
		late.resolve("stale");
		await delay(5);
		current.resolve("current");
		expect(await pending).toMatchObject({
			ok: true,
			output: [],
			value: ["current", "undefined", "undefined", "undefined", 0, ["newTool"]],
		});
		expect(recycle).toHaveBeenCalledTimes(2);
		expect(standby.dead).toBe(false);
	});

	it("physically retires a reusable thread after a heap error", async () => {
		const memoryLimitBytes = 8 << 20;
		const recycle = vi.fn<() => boolean>(() => true);
		const standby = prepare({ memoryLimitBytes, recycle });
		const sandbox = new CodemodeSandbox({ wasm, memoryLimitBytes, takeStandbyWorker: () => standby });
		onTestFinished(() => sandbox.close());
		expect(await sandbox.execute("return 1")).toMatchObject({ ok: true });
		expect(await sandbox.execute("return new Uint8Array(16 << 20)")).toMatchObject({
			ok: false,
			error: { message: "out of memory" },
		});
		expect(recycle).toHaveBeenCalledOnce();
		expect(standby.dead).toBe(true);
		await standby.exited;
	});

	it("terminates a reusable thread when recycle throws", async () => {
		const recycle = vi.fn<() => boolean>(() => {
			throw new Error("corrupted worker");
		});
		const standby = prepare({ recycle });
		const sandbox = new CodemodeSandbox({ wasm, takeStandbyWorker: () => standby });
		onTestFinished(() => sandbox.close());
		expect(await sandbox.execute("return 1")).toMatchObject({ ok: true, value: 1 });
		expect(recycle).toHaveBeenCalledOnce();
		expect(standby.dead).toBe(true);
		await standby.exited;
	});

	it("ignores a disposed worker", async () => {
		const { sandbox, standby } = create();
		standby.dispose();
		standby.dispose();
		expect(standby.dead).toBe(true);
		expect(await sandbox.execute("return 7")).toMatchObject({ ok: true, value: 7 });
	});

	it("retires failed preparations before checkout", async () => {
		const standby = prepare({ memoryLimitBytes: 1 });
		await standby.exited;
		expect(standby.dead).toBe(true);
	});

	it("handles an idle worker error without an unhandled error event", async () => {
		const standby = prepare({ workerUrl: new URL("./missing-worker.ts", import.meta.url) });
		await standby.exited;
		expect(standby.dead).toBe(true);
	});
});

const childImports = `import { createStandbyCodemodeWorker, loadQuickJSWasm } from "${new URL("../src/index.ts", import.meta.url).href}";`;

describe("standby process lifetime", () => {
	it("lets Node exit normally with a live idle worker and no dispose()", async () => {
		const script = `
			${childImports}
			const worker = createStandbyCodemodeWorker({ wasm: await loadQuickJSWasm() });
			setTimeout(() => console.log(worker?.dead), 300);
		`;
		const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], { timeout: 3000 });
		expect(stdout.trim()).toBe("false");
	});

	it("skips preparation without changing a deleted cwd", async () => {
		const script = `
			${childImports}
			import { mkdtempSync, rmdirSync } from "node:fs";
			import { tmpdir } from "node:os";
			import { join } from "node:path";
			const wasm = await loadQuickJSWasm();
			const cwd = mkdtempSync(join(tmpdir(), "codemode-standby-"));
			process.chdir(cwd);
			process.cwd();
			rmdirSync(cwd);
			let changed = false;
			process.chdir = () => { changed = true; };
			console.log(createStandbyCodemodeWorker({ wasm }) === undefined && !changed);
		`;
		const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], { timeout: 3000 });
		expect(stdout.trim()).toBe("true");
	});
});
