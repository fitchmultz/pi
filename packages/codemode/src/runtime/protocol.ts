import type { CodemodeDuring, CodemodeError, CodemodeNonCallableReason, CodemodeOutputItem } from "../types.ts";
import type { CodemodeWasmModule } from "../wasm.ts";

/**
 * Messages between the host (main thread) and the worker. Tool arguments,
 * results, and values cross as JSON strings: the worker passes them into and
 * out of the QuickJS VM as strings and never builds structured values itself.
 */

/**
 * Everything a VM needs to run one script, independent of where it runs. Plain data, so it can
 * cross a `postMessage` or a Workers RPC call unchanged.
 */
export interface VmStartData {
	code: string;
	/** `jsName` is the identifier the script uses; `description` is listed in `ALL_TOOLS`. */
	tools: { name: string; jsName: string; description: string }[];
	/** Pre-serialized JSON of `tools` when the host already encoded the toolset. */
	toolsJson?: string;
	nonCallable?: { name: string; jsName: string; reason: CodemodeNonCallableReason }[];
	/** Pre-serialized JSON of `nonCallable` when already encoded. */
	nonCallableJson?: string;
	globals: { name: string; spread: boolean }[];
	/** Pre-serialized JSON of `globals` when already encoded. */
	globalsJson?: string;
	/** Namespaces whose tools may arrive while the script runs: their undeclared members call by name. */
	pendingNamespaces: string[];
	/** The host can decode a structured result's image field when show() emits it. */
	prepareImageFields?: boolean;
	memoryLimitBytes: number | undefined;
	/** Immutable launch snapshot for `load()`: key to JSON text. */
	store: Readonly<Record<string, string>>;
	/**
	 * Run deterministically (`CodemodeSandboxBase.start()`): UTC, a virtual clock starting at `startedAt` (ms since
	 * the epoch) that moves only with delivered results, randomness from `seed`, no `WeakRef`, results applied in
	 * `seq` order, and `started`/`idle` messages.
	 */
	deterministic?: { startedAt: number; seed: number };
	/** Report `phase: "parse"` on deterministic script syntax errors. */
	reportParsePhase?: boolean;
}

export interface WorkerData extends VmStartData {
	/** Compiled `quickjs-wasi` module. Structured clone shares the compiled code with the worker. */
	wasm: CodemodeWasmModule;
	/**
	 * One Int32 the host sets to non-zero before terminating the worker. The VM's interrupt handler
	 * polls it, because Bun's `worker.terminate()` cannot stop a thread that is spinning in wasm.
	 */
	interrupt: SharedArrayBuffer;
}

/** Only the worker transport sees the standby handshake, never the script's message channel. */
export interface StandbyWorkerData {
	readonly standby: true;
	readonly reusable?: boolean;
	readonly wasm: CodemodeWasmModule;
	readonly interrupt: SharedArrayBuffer;
	readonly memoryLimitBytes?: number;
}

export interface StandbyStartMessage {
	readonly type: "start";
	readonly interrupt?: SharedArrayBuffer;
	readonly data: VmStartData;
}

export interface WorkerReadyMessage {
	readonly type: "ready";
}

export function isStandbyWorkerData(value: unknown): value is StandbyWorkerData {
	return typeof value === "object" && value !== null && "standby" in value && value.standby === true;
}

export function isStandbyStartMessage(value: unknown): value is StandbyStartMessage {
	return typeof value === "object" && value !== null && "type" in value && value.type === "start";
}

export function isWorkerReadyMessage(value: unknown): value is WorkerReadyMessage {
	return typeof value === "object" && value !== null && "type" in value && value.type === "ready";
}

/** JSON-encoded `{ name?, message, stack? }` of an error thrown by the script. */
export type ScriptErrorJson = string;

export type WorkerToHostMessage =
	| { type: "call"; id: number; target: "tool" | "global"; name: string; args: string | undefined }
	| { type: "output"; item: CodemodeOutputItem | { type: "imageField"; data: string; mimeType: string } }
	/**
	 * `writes` is a JSON array with one entry per changed key: `[key, json]` for `store()` or `[key]` for deletion. Deterministic mode: `during`
	 * is the result the VM was processing when the script finished (0: its first run) and the calls issued by then.
	 */
	| { type: "done"; ok: true; value: string | undefined; writes: string; during?: CodemodeDuring }
	// Keep the VM's phase outside the script-controlled error JSON.
	| { type: "done"; ok: false; error: ScriptErrorJson; phase?: CodemodeError["phase"]; during?: CodemodeDuring }
	/** The VM failed outside the script's control, for example a wasm trap. */
	| { type: "crash"; message: string }
	/** Deterministic mode, before the script runs: what the VM is, so a replay can refuse a different one. */
	| { type: "started"; fingerprint: string }
	/**
	 * Deterministic mode, after the script waits again: having processed result `seq` (0: the script's first run), it
	 * has issued `issued` calls in total.
	 */
	| { type: "idle"; seq: number; issued: number };

export type HostToWorkerMessage =
	/**
	 * `payload` is the JSON result when `ok`, otherwise the error message. Deterministic mode: `seq` numbers the
	 * results from 1 in the order the VM applies them, and the VM's clock reads `now` while it processes this one.
	 */
	{
		type: "result";
		/** Standby thread generation. A late reply must never settle another VM's call. */
		generation?: number;
		id: number;
		ok: boolean;
		payload: string | undefined;
		/** JSON-encoded replacement for `VmStartData`'s `tools` and `nonCallable` before the script resumes. */
		tools?: string;
		/** When `ok`, text `show()` prints instead of formatting the result. */
		display?: string;
		seq?: number;
		now?: number;
		/** Deterministic mode, `ok: false`: a JSON object whose properties the script's `Error` gets. */
		properties?: string;
	};

export function isWorkerToHostMessage(value: unknown): value is WorkerToHostMessage {
	if (typeof value !== "object" || value === null) return false;
	const type = (value as { type?: unknown }).type;
	return (
		type === "call" ||
		type === "output" ||
		type === "done" ||
		type === "crash" ||
		type === "started" ||
		type === "idle"
	);
}

export function isHostToWorkerMessage(value: unknown): value is HostToWorkerMessage {
	return typeof value === "object" && value !== null && (value as { type?: unknown }).type === "result";
}
