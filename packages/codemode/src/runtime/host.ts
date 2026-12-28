import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread, Worker } from "node:worker_threads";
import type { CodemodeSandboxOptions, StandbyCodemodeWorker, StandbyCodemodeWorkerOptions } from "../types.ts";
import { type CodemodeWasmModule, loadQuickJSWasm } from "../wasm.ts";
import { CodemodeSandboxBase, errorMessage, type VmLauncher } from "./execution.ts";
import {
	isWorkerReadyMessage,
	type StandbyStartMessage,
	type StandbyWorkerData,
	type VmStartData,
	type WorkerData,
} from "./protocol.ts";

/** Avoid structured-cloning large tool/global arrays when pre-serialized JSON is already attached. */
function compactWorkerStartData(data: VmStartData): VmStartData {
	if (data.toolsJson === undefined && data.globalsJson === undefined && data.nonCallableJson === undefined) {
		return data;
	}
	return {
		...data,
		...(data.toolsJson !== undefined ? { tools: [] } : {}),
		...(data.globalsJson !== undefined ? { globals: [] } : {}),
		...(data.nonCallableJson !== undefined ? { nonCallable: undefined } : {}),
	};
}

function resolveWorkerUrl(workerUrl?: string | URL): string | URL {
	if (workerUrl !== undefined) {
		return typeof workerUrl === "string" && !isAbsolute(workerUrl) && !process.versions.bun
			? resolve(workerUrl)
			: workerUrl;
	}
	// `.ts` when running from source (tests, tsx), `.js` from the published dist.
	return new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);
}

function workerKey(workerUrl: string | URL): string {
	return typeof workerUrl === "string" && isAbsolute(workerUrl) ? pathToFileURL(workerUrl).href : String(workerUrl);
}

function isMissingCwdError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) return false;
	return error.code === "ENOENT" || error.code === "ESTALE";
}

function missingProcessCwd(): boolean {
	if (!isMainThread) return false;
	try {
		realpathSync.native(".");
		return false;
	} catch (error) {
		return isMissingCwdError(error);
	}
}

/**
 * Node's worker bootstrap calls `process.cwd()` before running the worker script. If the launch
 * directory was deleted while Node's main-thread JS cwd cache still returns the old path,
 * `realpathSync.native(".")` reveals the missing kernel cwd (`ENOENT`/`ESTALE`). Re-attach the
 * cached path if recreated, or fall back to a non-project root before starting the worker.
 */
function recoverDeletedProcessCwd(): void {
	if (!missingProcessCwd()) return;
	const candidates: string[] = [];
	try {
		candidates.push(process.cwd());
	} catch {
		// Process cwd was not cached before the directory disappeared.
	}
	const tempDir = tmpdir();
	const rootDir = parse(tempDir).root;
	if (rootDir) candidates.push(rootDir);
	candidates.push(tempDir);
	try {
		candidates.push(homedir());
	} catch {
		// Ignore environments without a resolvable home directory.
	}
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			process.chdir(candidate);
			return;
		} catch {
			// Try the next fallback directory.
		}
	}
}

function terminate(worker: Worker, interrupt: SharedArrayBuffer): void {
	Atomics.store(new Int32Array(interrupt), 0, 1);
	// A non-interruptible built-in can delay Bun's terminate() until it returns (#10748).
	// Do not hold up the result while that worker exits.
	void worker.terminate().catch(() => undefined);
	// terminate() refs the worker internally; unref it after requesting termination.
	worker.unref();
}

interface StandbyState {
	worker: Worker;
	interrupt: SharedArrayBuffer;
	workerKey: string;
	wasm: CodemodeWasmModule;
	memoryLimitBytes?: number;
	claimed: boolean;
	generation: number;
	recycle?: () => boolean;
	onIdleError(): void;
	markDead(): void;
}

const standbys = new WeakMap<StandbyCodemodeWorker, StandbyState>();

/** Boot a fresh VM without keeping the process alive or changing a deleted working directory. */
export function createStandbyCodemodeWorker(options: StandbyCodemodeWorkerOptions): StandbyCodemodeWorker | undefined {
	if (missingProcessCwd()) return undefined;
	const workerUrl = resolveWorkerUrl(options.workerUrl);
	const interrupt = new SharedArrayBuffer(4);
	const { wasm, memoryLimitBytes } = options;
	const recycle = process.versions.bun ? undefined : options.recycle;
	const workerData: StandbyWorkerData = { standby: true, wasm, interrupt, memoryLimitBytes, reusable: !!recycle };
	const worker = new Worker(workerUrl, { workerData });
	worker.unref();
	let dead = false;
	const state: StandbyState = {
		worker,
		interrupt,
		workerKey: workerKey(workerUrl),
		wasm,
		memoryLimitBytes,
		claimed: false,
		generation: 0,
		recycle: recycle && (() => recycle(handle)),
		onIdleError: dispose,
		markDead() {
			dead = true;
		},
	};
	function dispose(): void {
		if (dead || state.claimed) return;
		state.markDead();
		terminate(worker, interrupt);
	}
	worker.on("error", state.onIdleError);
	const exited = new Promise<void>((resolve) => {
		worker.once("exit", () => {
			state.markDead();
			resolve();
		});
	});
	const handle: StandbyCodemodeWorker = {
		exited,
		get dead() {
			return dead;
		},
		dispose,
	};
	standbys.set(handle, state);
	return handle;
}

function claimStandby(
	standby: StandbyCodemodeWorker,
	workerUrl: string | URL,
	wasm: CodemodeWasmModule,
	memoryLimitBytes?: number,
): StandbyState | undefined {
	const state = standbys.get(standby);
	if (!state || standby.dead || state.claimed) return undefined;
	if (state.wasm !== wasm || state.workerKey !== workerKey(workerUrl) || state.memoryLimitBytes !== memoryLimitBytes) {
		standby.dispose();
		return undefined;
	}
	state.claimed = true;
	state.worker.off("error", state.onIdleError);
	state.worker.ref();
	return state;
}

/**
 * Only a clean Node standby may outlive its execution. A fresh VM and interrupt per run keep
 * termination simple: a runaway script, including one that only spins the microtask queue, is
 * killed with `terminate()` and cannot poison a later run. Before terminating, the host sets a
 * shared interrupt flag that the VM polls, because Bun's `terminate()` cannot stop a thread that
 * is spinning in wasm. Stopping requests termination without waiting for exit: some built-ins do
 * not poll the flag, so on Bun a worker can outlive the script's result.
 */
function workerLauncher(options: CodemodeSandboxOptions): VmLauncher {
	return async (data, events) => {
		let module: CodemodeWasmModule;
		try {
			module = await (options.wasm ?? loadQuickJSWasm());
		} catch (error) {
			throw new Error(`Failed to load QuickJS: ${errorMessage(error)}`);
		}
		const workerUrl = resolveWorkerUrl(options.workerUrl);
		const startData = options.workerUrl === undefined ? compactWorkerStartData(data) : data;
		const releaseWorker = options.acquireWorker?.();
		let worker: Worker;
		let interrupt: SharedArrayBuffer;
		let standby: StandbyCodemodeWorker | undefined;
		let claimed: StandbyState | undefined;
		try {
			recoverDeletedProcessCwd();
			if (data.deterministic === undefined) {
				standby = options.takeStandbyWorker?.({
					workerUrl,
					wasm: module,
					memoryLimitBytes: data.memoryLimitBytes,
				});
				if (standby) claimed = claimStandby(standby, workerUrl, module, data.memoryLimitBytes);
			}
			if (claimed) {
				({ worker, interrupt } = claimed);
			} else {
				interrupt = new SharedArrayBuffer(4);
				const workerData: WorkerData = { ...startData, wasm: module, interrupt };
				worker = new Worker(workerUrl, { workerData });
			}
		} catch (error) {
			releaseWorker?.();
			throw new Error(`Failed to start worker: ${errorMessage(error)}`);
		}
		if (releaseWorker) worker.once("exit", releaseWorker);
		const onMessage = (message: unknown) => {
			if (isWorkerReadyMessage(message)) return;
			// Node 24/26 --watch leaks dependency reports onto the worker channel (nodejs/node#65044).
			if (
				typeof message === "object" &&
				message !== null &&
				("watch:import" in message || "watch:require" in message)
			)
				return;
			events.message(message);
		};
		const onError = (error: unknown) => {
			events.failure({
				kind: "sandbox",
				name: error instanceof Error ? error.name : undefined,
				message: errorMessage(error),
			});
		};
		const onExit = (code: number) => {
			events.failure({ kind: "sandbox", message: `Worker exited with code ${code} before the script settled` });
		};
		worker.on("message", onMessage);
		worker.on("error", onError);
		worker.on("exit", onExit);
		const generation = claimed?.generation;
		const stop = async (reason?: "completed" | "failed"): Promise<void> => {
			if (reason === "completed" && claimed?.recycle) {
				worker.off("message", onMessage);
				worker.off("error", onError);
				worker.off("exit", onExit);
				worker.on("error", claimed.onIdleError);
				worker.unref();
				claimed.claimed = false;
				claimed.interrupt = new SharedArrayBuffer(4);
				claimed.generation++;
				let recycled = false;
				try {
					recycled = claimed.recycle();
				} catch {
					recycled = false;
				}
				if (recycled) {
					if (releaseWorker) worker.off("exit", releaseWorker);
					releaseWorker?.();
					return;
				}
			}
			claimed?.markDead();
			terminate(worker, interrupt);
		};
		try {
			if (claimed) {
				worker.postMessage({
					type: "start",
					data: startData,
					interrupt,
				} satisfies StandbyStartMessage);
			}
			options.onWorkerStarted?.(
				claimed && standby ? standby.exited : new Promise<void>((resolve) => worker.once("exit", () => resolve())),
			);
		} catch (error) {
			void stop("failed");
			throw error;
		}
		return { post: (message) => worker.postMessage(generation ? { ...message, generation } : message), stop };
	};
}

/**
 * Runs JavaScript in a QuickJS VM (a separate wasm instance) inside a worker thread. The worker
 * keeps script execution off the host thread: QuickJS runs synchronously, so a spinning script on
 * the host thread would block its event loop. Requires `node:worker_threads` (Node or Bun); see
 * `InlineCodemodeSandbox` and `RemoteCodemodeSandbox` in `@earendil-works/pi-codemode/portable`
 * for other runtimes.
 */
export class CodemodeSandbox extends CodemodeSandboxBase {
	constructor(options: CodemodeSandboxOptions = {}) {
		super(options, workerLauncher(options));
	}
}
