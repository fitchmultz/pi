/**
 * Host side of an execution, shared by every place a VM can run.
 *
 * The host owns everything the script must not influence: the tool table, call records, output,
 * the deadline, the caller's abort signal, and the decoding of what the VM reports. The VM itself
 * runs somewhere a {@link VmLauncher} decides: a worker thread (`CodemodeSandbox`), the calling
 * thread (`InlineCodemodeSandbox`), or another isolate reached over RPC (`RemoteCodemodeSandbox`).
 * The two sides only exchange the messages in `protocol.ts`, so the launchers differ in transport
 * and termination, not in behavior.
 *
 * Lifecycle of one execution:
 * 1. The constructor arms the deadline and abort listener, then asks the launcher for a channel.
 * 2. Messages from the VM arrive through {@link VmEvents.message}; tool calls run here and their
 *    results go back through {@link VmChannel.post}. Replies produced before the launcher has
 *    returned its channel are queued and flushed when it arrives.
 * 3. The first terminal event wins: `done`, `crash`, a launcher failure, the deadline, or an abort.
 *    `finish()` aborts pending tool calls, asks the channel to stop, and resolves the result once
 *    that request completes. A worker or remote VM may exit later. Later events are ignored.
 *
 * The launcher, not this class, is responsible for actually stopping a running VM: a worker is
 * terminated, an in-thread VM is interrupted and disposed, and a remote VM is told to stop at its
 * next exchange.
 */
import { codemodeToolNames, pendingNamespaceOf, toCodemodeIdentifier } from "../names.ts";
import { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS } from "../store-limits.ts";
import type {
	CodemodeCall,
	CodemodeCallStatus,
	CodemodeDeclaredGlobal,
	CodemodeDeclaredTool,
	CodemodeDuring,
	CodemodeError,
	CodemodeExecuteOptions,
	CodemodeNonCallableTool,
	CodemodeOutcome,
	CodemodeOutputItem,
	CodemodeResult,
	CodemodeRun,
	CodemodeRunOptions,
	CodemodeSandboxBaseOptions,
	CodemodeStoreWrites,
	CodemodeTool,
} from "../types.ts";
import {
	type HostToWorkerMessage,
	isWorkerToHostMessage,
	type VmStartData,
	type WorkerToHostMessage,
} from "./protocol.ts";

const DEFAULT_TIMEOUT_MS = 300_000;
/** Largest delay `setTimeout` supports; larger finite values would overflow to 1 ms in Node. */
const MAX_TIMEOUT_MS = 2_147_483_647;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_GLOBALS: ReadonlySet<string> = new Set([
	// Sandbox prelude globals.
	"tools",
	"ALL_TOOLS",
	"console",
	"text",
	"image",
	"exit",
	"show",
	"globalThis",
	"store",
	"load",
	// QuickJS VM built-ins locked down on globalThis before globals are defined.
	"AggregateError",
	"Array",
	"ArrayBuffer",
	"AsyncDisposableStack",
	"BigInt",
	"BigInt64Array",
	"BigUint64Array",
	"Boolean",
	"DOMException",
	"DataView",
	"Date",
	"DisposableStack",
	"Error",
	"EvalError",
	"FinalizationRegistry",
	"Float16Array",
	"Float32Array",
	"Float64Array",
	"Function",
	"Infinity",
	"Int16Array",
	"Int32Array",
	"Int8Array",
	"InternalError",
	"Iterator",
	"JSON",
	"Map",
	"Math",
	"NaN",
	"Number",
	"Object",
	"Promise",
	"Proxy",
	"RangeError",
	"ReferenceError",
	"Reflect",
	"RegExp",
	"Set",
	"SharedArrayBuffer",
	"String",
	"SuppressedError",
	"Symbol",
	"SyntaxError",
	"TypeError",
	"URIError",
	"Uint16Array",
	"Uint32Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"WeakMap",
	"WeakRef",
	"WeakSet",
	"atob",
	"btoa",
	"decodeURI",
	"decodeURIComponent",
	"encodeURI",
	"encodeURIComponent",
	"escape",
	"eval",
	"isFinite",
	"isNaN",
	"parseFloat",
	"parseInt",
	"performance",
	"queueMicrotask",
	"undefined",
	"unescape",
]);

/** Callbacks a launcher uses to report what its VM does. */
export interface VmEvents {
	/** A message from the VM. Validated here, so launchers can pass through anything they receive. */
	message(message: unknown): void;
	/** The VM failed or stopped outside the bridge, for example a worker exit or a remote error. */
	failure(error: CodemodeError): void;
}

/** The host's handle on a running VM. */
export interface VmChannel {
	post(message: HostToWorkerMessage): void;
	/** Requests VM shutdown. Called once; may resolve before a worker or remote VM actually exits. */
	stop(reason?: "completed" | "failed"): Promise<void>;
}

/**
 * Starts a VM for one execution. Rejections become `sandbox` errors with the rejection's message.
 * The VM may start reporting messages before the returned promise settles.
 */
export type VmLauncher = (data: VmStartData, events: VmEvents) => VmChannel | Promise<VmChannel>;

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// Store keys must be own data properties, not invoke the inherited __proto__ setter.
function defineEntry<T>(target: Record<string, T>, key: string, value: T): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function serializeStore(store: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
	const serialized: Record<string, string> = {};
	for (const [key, value] of Object.entries(store ?? {})) {
		const json = JSON.stringify(value);
		if (json !== undefined) defineEntry(serialized, key, json);
	}
	return serialized;
}

/**
 * The prelude that serializes values for the host runs in the same VM as the script, so a script
 * that patches built-ins (for example `Array.prototype.toJSON`) can make it send malformed data.
 * Payloads that do not decode throw this error, and the execution fails as a sandbox error.
 */
class BridgeError extends Error {}

function parseBridgeJson(json: string, what: string): unknown {
	try {
		return JSON.parse(json);
	} catch {
		throw new BridgeError(`${what} is not valid JSON`);
	}
}

function parseStoreWrites(json: string): CodemodeStoreWrites {
	const entries = parseBridgeJson(json, "store writes");
	if (!Array.isArray(entries)) throw new BridgeError("store writes are not an array");
	const writes: CodemodeStoreWrites = { set: {}, delete: [] };
	const keys = new Set<string>();
	let writeChars = 0;
	for (const entry of entries) {
		if (
			!Array.isArray(entry) ||
			typeof entry[0] !== "string" ||
			(entry.length === 2 ? typeof entry[1] !== "string" : entry.length !== 1)
		) {
			throw new BridgeError("store writes contain a malformed entry");
		}
		const [key, value] = entry as [string, string?];
		if (keys.has(key)) throw new BridgeError("store writes contain a duplicate key");
		keys.add(key);
		if (value === undefined) {
			writes.delete.push(key);
			continue;
		}
		if (value.length > MAX_STORE_VALUE_CHARS) throw new BridgeError("store value exceeds the per-value limit");
		writeChars += key.length + value.length;
		if (writeChars > MAX_STORE_TOTAL_CHARS) throw new BridgeError("store writes exceed the script's write budget");
		defineEntry(writes.set, key, parseBridgeJson(value, `store value for ${JSON.stringify(key)}`));
	}
	return writes;
}

function parseScriptError(json: string): CodemodeError {
	const parsed = parseBridgeJson(json, "script error");
	if (typeof parsed !== "object" || parsed === null) throw new BridgeError("script error is not an object");
	const { name, message, stack } = parsed as Record<string, unknown>;
	if (
		typeof message !== "string" ||
		(name !== undefined && typeof name !== "string") ||
		(stack !== undefined && typeof stack !== "string")
	) {
		throw new BridgeError("script error is malformed");
	}
	return { kind: "script", name, message, stack };
}

interface PendingCall {
	record: CodemodeCall | undefined;
	startedAt: number;
	controller: AbortController;
}

/** Checks global names: identifiers or `namespace.member`, not shadowing a built-in global or each other. */
function checkGlobals(globals: readonly CodemodeDeclaredGlobal[]): void {
	const names = new Set<string>();
	const namespaces = new Set<string>();
	for (const global of globals) {
		const parts = global.name.split(".");
		if (parts.length > 2 || !parts.every((part) => IDENTIFIER.test(part)) || RESERVED_GLOBALS.has(parts[0])) {
			throw new Error(`Invalid global name "${global.name}"`);
		}
		if (names.has(global.name)) throw new Error(`Global "${global.name}" is already registered`);
		if (parts.length === 2) namespaces.add(parts[0]);
		names.add(global.name);
	}
	for (const name of namespaces) {
		if (names.has(name)) throw new Error(`Global "${name}" conflicts with the namespace "${name}"`);
	}
}

/** Callbacks of a host-controlled run: its calls go to the caller, which answers them with `deliver()`. */
type Control = Pick<CodemodeRunOptions, "onStarted" | "onCall" | "onIdle">;

interface PreparedTools {
	snapshot: readonly {
		tool: CodemodeDeclaredTool;
		name: string;
		jsName: string | undefined;
		description: string | undefined;
	}[];
	tools: VmStartData["tools"];
	toolsJson: string;
}

interface PreparedGlobals {
	snapshot: readonly { global: CodemodeDeclaredGlobal; name: string; spread: boolean }[];
	globals: VmStartData["globals"];
	globalsJson: string;
}

interface PreparedNonCallable {
	snapshot: readonly {
		entry: CodemodeNonCallableTool;
		name: string;
		jsName: string | undefined;
		reason: CodemodeNonCallableTool["reason"];
	}[];
	nonCallable: NonNullable<VmStartData["nonCallable"]>;
	nonCallableJson: string;
}

function toolsMatch(
	prepared: PreparedTools | undefined,
	tools: readonly CodemodeDeclaredTool[],
): prepared is PreparedTools {
	if (!prepared || prepared.snapshot.length !== tools.length) return false;
	for (let i = 0; i < tools.length; i++) {
		const prev = prepared.snapshot[i]!;
		const tool = tools[i]!;
		if (
			prev.tool !== tool ||
			prev.name !== tool.name ||
			prev.jsName !== tool.jsName ||
			prev.description !== tool.description
		) {
			return false;
		}
	}
	return true;
}

function globalsMatch(
	prepared: PreparedGlobals | undefined,
	globals: readonly CodemodeDeclaredGlobal[],
): prepared is PreparedGlobals {
	if (!prepared || prepared.snapshot.length !== globals.length) return false;
	for (let i = 0; i < globals.length; i++) {
		const prev = prepared.snapshot[i]!;
		const global = globals[i]!;
		if (prev.global !== global || prev.name !== global.name || prev.spread !== (global.spread === true)) {
			return false;
		}
	}
	return true;
}

function nonCallableMatches(
	prepared: PreparedNonCallable | undefined,
	nonCallable: readonly CodemodeNonCallableTool[] | undefined,
): boolean {
	if (!nonCallable?.length) return prepared === undefined;
	if (!prepared || prepared.snapshot.length !== nonCallable.length) return false;
	for (let i = 0; i < nonCallable.length; i++) {
		const prev = prepared.snapshot[i]!;
		const entry = nonCallable[i]!;
		if (
			prev.entry !== entry ||
			prev.name !== entry.name ||
			prev.jsName !== entry.jsName ||
			prev.reason !== entry.reason
		) {
			return false;
		}
	}
	return true;
}

function projectTools(
	tools: readonly Pick<CodemodeDeclaredTool, "name" | "jsName" | "description">[],
	deterministic: boolean,
): VmStartData["tools"] {
	// Deterministic runs supply their own unique script keys for replay.
	const keys = deterministic ? undefined : codemodeToolNames(tools);
	return tools.map((tool) => ({
		name: tool.name,
		jsName: tool.jsName ?? keys?.get(tool.name) ?? toCodemodeIdentifier(tool.name),
		description: tool.description ?? "",
	}));
}

function projectNonCallable(
	nonCallable: readonly Pick<CodemodeNonCallableTool, "name" | "jsName" | "reason">[],
): NonNullable<VmStartData["nonCallable"]> {
	return nonCallable.map(({ name, jsName, reason }) => ({
		name,
		jsName: jsName ?? toCodemodeIdentifier(name),
		reason,
	}));
}

function prepareTools(tools: readonly CodemodeDeclaredTool[], useComputedKeys: boolean): PreparedTools {
	const snapshot = tools.map((tool) => ({
		tool,
		name: tool.name,
		jsName: tool.jsName,
		description: tool.description,
	}));
	const entries = projectTools(snapshot, !useComputedKeys);
	return { snapshot, tools: entries, toolsJson: JSON.stringify(entries) };
}

function prepareGlobals(globals: readonly CodemodeDeclaredGlobal[]): PreparedGlobals {
	const snapshot = globals.map((global) => ({ global, name: global.name, spread: global.spread === true }));
	const entries = snapshot.map(({ name, spread }) => ({ name, spread }));
	return { snapshot, globals: entries, globalsJson: JSON.stringify(entries) };
}

function prepareNonCallable(
	nonCallable: readonly CodemodeNonCallableTool[] | undefined,
): PreparedNonCallable | undefined {
	if (!nonCallable?.length) return undefined;
	const snapshot = nonCallable.map((entry) => ({
		entry,
		name: entry.name,
		jsName: entry.jsName,
		reason: entry.reason,
	}));
	const entries = projectNonCallable(snapshot);
	return { snapshot, nonCallable: entries, nonCallableJson: JSON.stringify(entries) };
}

function scriptTools(
	{ tools, nonCallable }: { tools: readonly CodemodeDeclaredTool[]; nonCallable?: readonly CodemodeNonCallableTool[] },
	deterministic = false,
): Pick<VmStartData, "tools" | "nonCallable"> {
	return {
		tools: projectTools(tools, deterministic),
		nonCallable: nonCallable ? projectNonCallable(nonCallable) : undefined,
	};
}

interface ExecutionOptions {
	code: string;
	preparedTools: PreparedTools;
	preparedNonCallable?: PreparedNonCallable;
	preparedGlobals: PreparedGlobals;
	pendingNamespaces: readonly string[];
	/** Run the script's calls (a pending namespace's through `pending`); unused when `control` is set. */
	executors: {
		tools: ReadonlyMap<string, CodemodeTool>;
		globals: ReadonlyMap<string, CodemodeTool>;
		pending?: CodemodeExecuteOptions["executePending"];
		getToolUpdates?: CodemodeExecuteOptions["getToolUpdates"];
		prepareImageField?: CodemodeExecuteOptions["prepareImageField"];
	};
	timeoutMs: number;
	signal: AbortSignal | undefined;
	memoryLimitBytes: number | undefined;
	store: VmStartData["store"];
	deterministic?: { startedAt: number; seed: number };
	reportParsePhase?: boolean;
	control?: Control;
	launch: VmLauncher;
}

/** One script run in its own VM. */
class Execution {
	readonly promise: Promise<CodemodeResult>;
	private resolveResult!: (result: CodemodeResult) => void;
	private channel: VmChannel | undefined;
	/** Replies produced before the launcher returned the channel. */
	private unsent: HostToWorkerMessage[] = [];
	private readonly executors: ExecutionOptions["executors"];
	private readonly pendingNamespaces: readonly string[];
	private readonly control: Control | undefined;
	/** Result numbers `deliver()` used. */
	private readonly delivered = new Set<number>();
	private readonly signal: AbortSignal | undefined;
	private readonly timer: ReturnType<typeof setTimeout> | undefined;
	private readonly output: CodemodeOutputItem[] = [];
	private readonly preparing: Promise<void>[] = [];
	/** End the wait for presentation when the deadline, an abort, or a reentrant close cuts decoding short. */
	private endPresentation?: () => void;
	private readonly calls: CodemodeCall[] = [];
	private readonly pending = new Map<number, PendingCall>();
	/** Whether the execution has its outcome. */
	finished = false;

	constructor(options: ExecutionOptions) {
		this.promise = new Promise<CodemodeResult>((resolve) => {
			this.resolveResult = resolve;
		});
		this.executors = options.executors;
		this.pendingNamespaces = options.pendingNamespaces;
		this.control = options.control;
		this.signal = options.signal;

		if (Number.isFinite(options.timeoutMs)) {
			const timeoutMs = Math.min(options.timeoutMs, MAX_TIMEOUT_MS);
			this.timer = setTimeout(() => {
				this.finish({ kind: "timeout", message: `Execution timed out after ${timeoutMs} ms` });
			}, timeoutMs);
		}

		if (options.signal) {
			if (options.signal.aborted) {
				this.onAbort();
			} else {
				options.signal.addEventListener("abort", this.onAbort, { once: true });
			}
		}
		if (this.finished) return;

		const data: VmStartData = {
			code: options.code,
			tools: options.preparedTools.tools,
			toolsJson: options.preparedTools.toolsJson,
			...(options.preparedNonCallable
				? {
						nonCallable: options.preparedNonCallable.nonCallable,
						nonCallableJson: options.preparedNonCallable.nonCallableJson,
					}
				: {}),
			globals: options.preparedGlobals.globals,
			globalsJson: options.preparedGlobals.globalsJson,
			pendingNamespaces: [...options.pendingNamespaces],
			...(options.executors.prepareImageField ? { prepareImageFields: true } : {}),
			memoryLimitBytes: options.memoryLimitBytes,
			store: options.store,
			...(options.deterministic ? { deterministic: options.deterministic } : {}),
			...(options.reportParsePhase ? { reportParsePhase: true } : {}),
		};
		const events: VmEvents = {
			message: (message) => this.receive(message),
			failure: (error) => this.finish(error),
		};
		new Promise<VmChannel>((resolve) => resolve(options.launch(data, events))).then(
			(channel) => {
				if (this.finished) {
					void channel.stop("failed").catch(() => undefined);
					return;
				}
				this.channel = channel;
				for (const message of this.unsent.splice(0)) channel.post(message);
			},
			(error: unknown) => {
				this.finish({ kind: "sandbox", message: errorMessage(error) });
			},
		);
	}

	/** `CodemodeRun.deliver()`. */
	deliver(seq: number, now: number, id: number, outcome: CodemodeOutcome): void {
		if (this.finished) return;
		if (!Number.isFinite(now)) throw new Error(`The clock value of result ${seq} is not a finite number`);
		if (!Number.isInteger(seq) || seq < 1 || this.delivered.has(seq)) {
			throw new Error(`Result number ${seq} is not a positive integer used once`);
		}
		const pending = this.pending.get(id);
		if (pending === undefined) throw new Error(`Call ${id} is not waiting for a result`);
		if (!outcome.ok && outcome.properties !== undefined) {
			const { properties } = outcome;
			if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
				throw new Error(`The properties of result ${seq} are not an object`);
			}
		}
		// Serialized before anything is recorded, so a value JSON cannot hold leaves the call waiting for another answer.
		const payload = outcome.ok
			? outcome.value === undefined
				? undefined
				: JSON.stringify(outcome.value)
			: outcome.message;
		const properties =
			!outcome.ok && outcome.properties !== undefined ? JSON.stringify(outcome.properties) : undefined;
		this.delivered.add(seq);
		this.pending.delete(id);
		if (pending.record) {
			pending.record.status = outcome.ok ? "ok" : "error";
			pending.record.durationMs = performance.now() - pending.startedAt;
		}
		this.post({
			type: "result",
			id,
			ok: outcome.ok,
			payload,
			seq,
			now,
			...(properties === undefined ? {} : { properties }),
			...(outcome.ok && outcome.display !== undefined ? { display: outcome.display } : {}),
		});
	}

	abort(message: string): Promise<CodemodeResult> {
		this.finish({ kind: "aborted", message });
		return this.promise;
	}

	private readonly onAbort = (): void => {
		const reason: unknown = this.signal?.reason;
		this.finish({ kind: "aborted", message: reason instanceof Error ? reason.message : "Execution aborted" });
	};

	private post(message: HostToWorkerMessage): void {
		if (this.channel) this.channel.post(message);
		else this.unsent.push(message);
	}

	/** An exception here would escape into the launcher's transport and leave the execution unsettled. */
	private receive(message: unknown): void {
		try {
			this.handleMessage(message);
		} catch (error) {
			this.finish({
				kind: "sandbox",
				message:
					error instanceof BridgeError
						? `Sandbox bridge broken: ${error.message}. The script may have modified built-ins such as a prototype's toJSON.`
						: `Sandbox host failed: ${errorMessage(error)}`,
			});
		}
	}

	private handleMessage(message: unknown): void {
		if (this.finished) return;
		if (!isWorkerToHostMessage(message)) throw new BridgeError("unknown message from the worker");
		switch (message.type) {
			case "output": {
				const { item } = message;
				if (item.type !== "imageField") {
					this.output.push(item);
					break;
				}
				const prepare = this.executors.prepareImageField;
				if (!prepare) throw new BridgeError("unexpected image field");
				// Reserve the image's position. On a decoder failure or cancellation, keep the diagnostic.
				const index = this.output.length;
				this.output.push({ type: "text", text: "[Image omitted: decoding failed or was interrupted.]" });
				this.preparing.push(
					Promise.resolve()
						.then(() => prepare({ data: item.data, mimeType: item.mimeType }))
						.then((prepared) => {
							if (!this.finished || this.endPresentation) this.output[index] = prepared;
						})
						.catch(() => undefined),
				);
				break;
			}
			case "call": {
				if (this.pending.has(message.id)) throw new BridgeError(`duplicate call id ${message.id}`);
				const args = message.args === undefined ? undefined : parseBridgeJson(message.args, "call arguments");
				if (this.control) this.forwardCall(message, args, this.control);
				else void this.handleCall(message, args);
				break;
			}
			case "started":
				this.control?.onStarted?.(message.fingerprint);
				break;
			case "idle":
				this.control?.onIdle?.(message.seq, message.issued);
				break;
			case "done":
				this.handleDone(message);
				break;
			case "crash":
				this.finish({ kind: "sandbox", message: message.message });
				break;
		}
	}

	private handleDone(message: Extract<WorkerToHostMessage, { type: "done" }>): void {
		// Decode everything before finish(), which must not throw once it starts.
		if (!message.ok) {
			const error = parseScriptError(message.error);
			if (message.phase === "parse") error.phase = message.phase;
			this.finish(error, undefined, undefined, message.during);
			return;
		}
		const value = message.value === undefined ? undefined : parseBridgeJson(message.value, "return value");
		this.finish(undefined, value, parseStoreWrites(message.writes), message.during);
	}

	/** A host-controlled run: record the call and hand it to the caller, which answers with `deliver()`. */
	private forwardCall(message: Extract<WorkerToHostMessage, { type: "call" }>, args: unknown, control: Control): void {
		const { id, name, target } = message;
		const record: CodemodeCall | undefined =
			target === "tool" ? { name, status: "cancelled", durationMs: 0 } : undefined;
		if (record) this.calls.push(record);
		this.pending.set(id, { record, startedAt: performance.now(), controller: new AbortController() });
		control.onCall({ id, target, name, args });
	}

	private async handleCall(message: Extract<WorkerToHostMessage, { type: "call" }>, args: unknown): Promise<void> {
		const { id, name } = message;
		const isTool = message.target === "tool";
		const record: CodemodeCall | undefined = isTool ? { name, status: "cancelled", durationMs: 0 } : undefined;
		if (record) this.calls.push(record);
		const pending: PendingCall = { record, startedAt: performance.now(), controller: new AbortController() };
		this.pending.set(id, pending);

		let status: CodemodeCallStatus;
		let reply: HostToWorkerMessage;
		try {
			const tool = (isTool ? this.executors.tools : this.executors.globals).get(name);
			// A tool the script started without, under a pending namespace: the host waits for it.
			const late =
				isTool && pendingNamespaceOf(name, this.pendingNamespaces) !== undefined
					? this.executors.pending
					: undefined;
			let display: string | undefined;
			const context = {
				signal: pending.controller.signal,
				setDisplay: (text: string) => {
					display = text;
				},
			};
			let value: unknown;
			if (tool) value = await tool.execute(args, context);
			else if (late) value = await late(name, args, context);
			else throw new Error(`Unknown ${isTool ? "tool" : "global"} "${name}"`);
			reply = {
				type: "result",
				id,
				ok: true,
				payload: value === undefined ? undefined : JSON.stringify(value),
				...(display === undefined ? {} : { display }),
			};
			status = "ok";
		} catch (error) {
			reply = { type: "result", id, ok: false, payload: errorMessage(error) };
			status = "error";
		}

		// Already cancelled by finish(): the record keeps "cancelled" and the
		// VM is gone or going.
		if (!this.pending.delete(id)) return;
		if (record) {
			record.status = status;
			record.durationMs = performance.now() - pending.startedAt;
		}
		try {
			const updates = this.executors.getToolUpdates?.();
			if (updates) {
				reply.tools = JSON.stringify(scriptTools(updates));
				this.executors.tools = new Map(updates.tools.map((tool) => [tool.name, tool]));
			}
		} catch (error) {
			this.finish({ kind: "sandbox", message: errorMessage(error) });
			return;
		}
		this.post(reply);
	}

	private finish(
		error: CodemodeError | undefined,
		value?: unknown,
		writes?: CodemodeStoreWrites,
		during?: CodemodeDuring,
	): void {
		if (this.finished) {
			if (error?.kind === "timeout" || error?.kind === "aborted") {
				this.endPresentation?.();
				this.endPresentation = undefined;
			}
			return;
		}
		this.finished = true;
		// An unawaited tool's abort listener can synchronously close this sandbox. Install the gate first.
		const interrupted =
			this.preparing.length > 0 && (!error || error.kind === "script") ? Promise.withResolvers<void>() : undefined;
		this.endPresentation = interrupted?.resolve;

		const now = performance.now();
		for (const pending of this.pending.values()) {
			if (pending.record) pending.record.durationMs = now - pending.startedAt;
			pending.controller.abort();
		}
		this.pending.clear();
		this.unsent = [];

		const ended = during === undefined ? {} : { during: { seq: during.seq, issued: during.issued } };
		const result: CodemodeResult = error
			? { ok: false, error, output: this.output, calls: this.calls, ...ended }
			: {
					ok: true,
					value,
					output: this.output,
					calls: this.calls,
					storeWrites: writes ?? { set: {}, delete: [] },
					...ended,
				};
		// The first terminal event owns the result and stops the VM. Presentation gets only the remaining time.
		const stopped = this.channel?.stop(error ? "failed" : "completed").catch(() => undefined);
		this.channel = undefined;
		const publish = () => {
			this.endPresentation = undefined;
			clearTimeout(this.timer);
			this.signal?.removeEventListener("abort", this.onAbort);
			if (stopped) void stopped.then(() => this.resolveResult(result));
			else this.resolveResult(result);
		};
		if (interrupted) void Promise.race([interrupted.promise, Promise.all(this.preparing)]).then(publish);
		else publish();
	}
}

/**
 * Tool table, defaults, and in-flight executions; the behavior every sandbox shares. Subclasses
 * only choose where the VM runs by passing a {@link VmLauncher}.
 *
 * The script sees `tools.<name>(args)` for every registered tool, `ALL_TOOLS`, the output helpers
 * `text`, `image`, `exit`, and `console.*`, `store`/`load`, and the configured globals; nothing
 * else (no timers, `fetch`, `process`, `require`, modules). Each `execute()` gets its own VM; the
 * sandbox only holds the tool table and defaults. `close()` aborts in-flight executions.
 */
export class CodemodeSandboxBase {
	private readonly toolsByName = new Map<string, CodemodeTool>();
	private readonly globalsByName = new Map<string, CodemodeTool>();
	private readonly nonCallable: readonly CodemodeNonCallableTool[] | undefined;
	private preparedTools: PreparedTools | undefined;
	private preparedGlobals: PreparedGlobals | undefined;
	private preparedNonCallable: PreparedNonCallable | undefined;
	private readonly timeoutMs: number;
	private readonly memoryLimitBytes: number | undefined;
	private readonly launch: VmLauncher;
	private readonly running = new Set<Execution>();
	private closed = false;

	constructor(options: CodemodeSandboxBaseOptions, launch: VmLauncher) {
		this.nonCallable = options.nonCallable;
		this.preparedNonCallable = prepareNonCallable(options.nonCallable);
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.memoryLimitBytes = options.memoryLimitBytes;
		this.launch = launch;
		for (const tool of options.tools ?? []) this.registerTool(tool);
		checkGlobals(options.globals ?? []);
		for (const global of options.globals ?? []) this.globalsByName.set(global.name, global);
		this.preparedGlobals = prepareGlobals([...this.globalsByName.values()]);
	}

	/** Throws if a tool with the same name is already registered. */
	registerTool(tool: CodemodeTool): void {
		if (this.toolsByName.has(tool.name)) throw new Error(`Tool "${tool.name}" is already registered`);
		this.toolsByName.set(tool.name, tool);
		this.preparedTools = undefined;
	}

	unregisterTool(name: string): boolean {
		const deleted = this.toolsByName.delete(name);
		if (deleted) this.preparedTools = undefined;
		return deleted;
	}

	get tools(): CodemodeTool[] {
		return [...this.toolsByName.values()];
	}

	get globals(): CodemodeTool[] {
		return [...this.globalsByName.values()];
	}

	/**
	 * `code` is an async function body: `return` and top-level `await` work.
	 * Never rejects for script failures; those come back as `{ ok: false }`.
	 * The script can use `store(key, value)` and `load(key)` on `options.store`.
	 */
	execute(code: string, options: CodemodeExecuteOptions = {}): Promise<CodemodeResult> {
		if (this.closed) return Promise.reject(new Error("Sandbox is closed"));
		const tools = new Map(this.toolsByName);
		const toolList = [...tools.values()];
		if (!toolsMatch(this.preparedTools, toolList)) {
			this.preparedTools = prepareTools(toolList, true);
		}
		const globalList = [...this.globalsByName.values()];
		if (!globalsMatch(this.preparedGlobals, globalList)) {
			this.preparedGlobals = prepareGlobals(globalList);
		}
		if (!nonCallableMatches(this.preparedNonCallable, this.nonCallable)) {
			this.preparedNonCallable = prepareNonCallable(this.nonCallable);
		}
		const execution = new Execution({
			code,
			preparedTools: this.preparedTools,
			preparedNonCallable: this.preparedNonCallable,
			preparedGlobals: this.preparedGlobals,
			pendingNamespaces: options.pendingNamespaces ?? [],
			executors: {
				tools,
				globals: this.globalsByName,
				pending: options.executePending,
				getToolUpdates: options.getToolUpdates,
				prepareImageField: options.prepareImageField,
			},
			timeoutMs: options.timeoutMs ?? this.timeoutMs,
			signal: options.signal,
			memoryLimitBytes: this.memoryLimitBytes,
			store: serializeStore(options.store),
			launch: this.launch,
		});
		this.running.add(execution);
		return execution.promise.finally(() => this.running.delete(execution));
	}

	/**
	 * Run `code` deterministically, with the caller answering its calls: the same script, start time, seed, tools,
	 * globals, non-callable tool diagnostics, and store, answered with the same results in the same `seq` order,
	 * makes the same calls with the same arguments and produces the same output on any VM with the same
	 * fingerprint. A host can therefore replay it after a restart.
	 * The VM runs in UTC, its clock reads `startedAt` and then the `now` of the result being
	 * processed, its randomness comes from `seed`, and `WeakRef` and `FinalizationRegistry` do not exist.
	 *
	 * The run declares its own tools, globals, and non-callable tool diagnostics, and every call goes to
	 * `options.onCall`. Never rejects for script failures; abort through `options.signal` to end the run with
	 * an error the script cannot catch.
	 */
	start(code: string, options: CodemodeRunOptions): CodemodeRun {
		if (this.closed) throw new Error("Sandbox is closed");
		if (!Number.isFinite(options.startedAt) || options.startedAt < 0) {
			throw new Error("startedAt must be a non-negative number of milliseconds since the epoch");
		}
		if (!Number.isInteger(options.seed) || options.seed < 0 || options.seed > 0xffffffff) {
			throw new Error("seed must be a 32-bit unsigned integer");
		}
		const tools = options.tools ?? [];
		const rawNames = new Set(tools.map((tool) => tool.name));
		if (rawNames.size !== tools.length) throw new Error("Tool names must be unique");
		const scriptNames = tools.map((tool) => tool.jsName ?? toCodemodeIdentifier(tool.name));
		if (new Set(scriptNames).size !== tools.length) throw new Error("Tool script names must be unique");
		const shadowed = scriptNames.find(
			(scriptName, index) => scriptName !== tools[index]!.name && rawNames.has(scriptName),
		);
		if (shadowed !== undefined) throw new Error(`Tool script name "${shadowed}" conflicts with another tool name`);
		const globals = options.globals ?? [];
		checkGlobals(globals);
		const execution = new Execution({
			code,
			// Deterministic runs supply their own unique script keys for replay.
			preparedTools: prepareTools(tools, false),
			preparedNonCallable: prepareNonCallable(options.nonCallable),
			preparedGlobals: prepareGlobals(globals),
			pendingNamespaces: options.pendingNamespaces ?? [],
			executors: { tools: new Map(), globals: new Map(), prepareImageField: options.prepareImageField },
			timeoutMs: options.timeoutMs ?? Number.POSITIVE_INFINITY,
			signal: options.signal,
			memoryLimitBytes: this.memoryLimitBytes,
			store: options.serializedStore ?? serializeStore(options.store),
			deterministic: { startedAt: options.startedAt, seed: options.seed },
			reportParsePhase: options.reportParsePhase,
			control: { onStarted: options.onStarted, onCall: options.onCall, onIdle: options.onIdle },
			launch: this.launch,
		});
		this.running.add(execution);
		const result = execution.promise.finally(() => this.running.delete(execution));
		return {
			result,
			deliver: (seq, now, id, outcome) => execution.deliver(seq, now, id, outcome),
			get finished() {
				return execution.finished;
			},
		};
	}

	/** Aborts in-flight executions (they resolve with `kind: "aborted"`) and rejects new ones. */
	async close(): Promise<void> {
		this.closed = true;
		await Promise.all([...this.running].map((execution) => execution.abort("Sandbox closed")));
	}
}
