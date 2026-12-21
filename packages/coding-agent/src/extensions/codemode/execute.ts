/**
 * Runs one codemode script in the sandbox. Split from tool.ts and loaded through
 * execute.lazy.ts so the sandbox runtime can warm after the tool becomes active.
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentTool, AgentToolCallOutcome, AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
	AnyModel,
	ClassifierContext,
	DocumentAttachment,
	ImageContent,
	ImagesContext,
	ImagesOptions,
	InputContent,
	ModelType,
	ModelTypeMap,
	TextContent,
	Usage,
	VideoContent,
} from "@earendil-works/pi-ai";
import {
	type CodemodeNonCallableTool,
	type CodemodeOutputItem,
	type CodemodeResult,
	CodemodeSandbox,
	type CodemodeSandboxOptions,
	type CodemodeSourceOptions,
	type CodemodeTool,
	type CodemodeWasmModule,
	createStandbyCodemodeWorker,
	findToolNamed,
	loadQuickJSWasm,
	MAX_OUTPUT_IMAGE_CHARS,
	MAX_OUTPUT_ITEMS,
	MAX_STORE_TOTAL_CHARS,
	type ParsedCodemodeSource,
	parseCodemodeSource,
	pendingNamespaceOf,
	renderToolSample,
	type StandbyCodemodeWorker,
	toCodemodeIdentifier,
} from "@earendil-works/pi-codemode";
import { codemodeToolNames } from "@earendil-works/pi-codemode/declarations";
import {
	DISCOVERY_GLOBALS,
	type DiscoveryCatalog,
	type DiscoveryNamespace,
	discover,
	namedNamespaces,
	scopedNamespaces,
} from "@earendil-works/pi-codemode/discovery";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { getCodemodeWorkerSpecifier, getQuickJSWasmPath } from "../../config.ts";
import type { ExtensionToolContext, PendingNamespace, ToolNamespace } from "../../core/extensions/types.ts";
import { NESTED_CALL_LIMITS, previewNestedError } from "../../core/nested-tool-calls.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { allowsToolCaller } from "../../core/tool-callers.ts";
import {
	DEFAULT_MAX_BYTES,
	formatSize,
	STRUCTURED_MAX_BYTES,
	sliceHead,
	sliceTail,
} from "../../core/tools/truncate.ts";
import { combineUsage } from "../../core/usage-totals.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { writeOutputFile } from "../../utils/output-files.ts";
import { markTerminalReplies, shownJobIds } from "../background-command/receipts.ts";
import { projectMcpResource, READ_MCP_RESOURCE_TOOL } from "../mcp/tools.ts";
import {
	Bm25Ranker,
	createToolSearchDocument,
	DEFAULT_TOOL_SEARCH_LIMIT,
	matchingNamespaces,
	TOOL_SEARCH_TOOL_NAME,
} from "../tool-search/tool.ts";
import {
	CODEMODE_BACKGROUND_COMPLETION_TYPE,
	CODEMODE_DOCS_PATH,
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeModelRuntime,
	type CodemodeNestedCall,
	type CodemodeStoreEntryData,
	type CodemodeToolDetails,
	type CodemodeToolInput,
	type CodemodeToolOptions,
	codemodeRepairs,
	getCodemodeCallableTools,
	oneShotBackgroundGuidance,
	toCodemodeDeclaration,
} from "./tool.ts";

const ARGS_PREVIEW_CHARS = 200;
/** `models.classify()` and `models.generateImages()` calls one script may have in flight; `Promise.all` over many items queues the rest. */
const MAX_CONCURRENT_MODEL_CALLS = 4;
/**
 * Heap limit for the QuickJS VM. The worker shares pi's process, so without a limit a runaway
 * script can grow to wasm32's 4 GiB and take the session down. Overruns throw
 * `InternalError: out of memory` inside the script.
 */
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
// Shared across calls and sessions. Allow one replacement while a cancelled worker is still exiting.
const DEFAULT_MAX_CODEMODE_WORKERS = 2;

/** `PI_CODEMODE_MAX_WORKERS` if it is a positive integer. Read per call so SDK hosts can set it at runtime. */
function maxCodemodeWorkers(): number {
	const value = Number(process.env.PI_CODEMODE_MAX_WORKERS);
	return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_CODEMODE_WORKERS;
}

/**
 * How long a script waits for a free worker before failing. Bounds the wait when every worker is
 * held by a script that waits on another script, for example an in-process subagent that uses codemode.
 */
const CODEMODE_WORKER_WAIT_MS = 60_000;
const STANDBY_IDLE_MS = 45_000;
// One preloaded thread, plus the clean thread a script returns while its replacement is preparing.
const MAX_IDLE_STANDBY_WORKERS = 2;
let cachedWasm: CodemodeWasmModule | undefined;
let standbyWorkerUrl: string | URL | undefined;
const standbys = new Map<StandbyCodemodeWorker, { wasm: CodemodeWasmModule; timer: NodeJS.Timeout }>();
// Includes reservations and workers still exiting. A launch inherits an idle thread's physical slot.
let activeCodemodeWorkers = 0;

// A limit change or standby eviction can use up a slot while WASM loads. Keep the
// original timer and abort listener until we can grant a ready script its slot.
interface CodemodeWorkerWaiter {
	prepare?: () => void;
	grant?: () => void;
}

type WorkerAdmission = { wasm: Promise<CodemodeWasmModule> } | "aborted" | "timeout";

const codemodeWorkerWaiters: CodemodeWorkerWaiter[] = [];

/**
 * Reserve one worker slot, waiting in arrival order while all are taken. Resolves with why it could
 * not reserve one: the signal aborted, or `timeoutMs` passed.
 */
function reserveCodemodeWorker(signal: AbortSignal | undefined, timeoutMs: number): Promise<WorkerAdmission> {
	if (signal?.aborted) return Promise.resolve("aborted");
	const path = getQuickJSWasmPath();
	return new Promise((resolve) => {
		const settle = (outcome: WorkerAdmission) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (outcome === "aborted" || outcome === "timeout") {
				const index = codemodeWorkerWaiters.indexOf(waiter);
				if (index >= 0) codemodeWorkerWaiters.splice(index, 1);
				admitCodemodeWorkers();
			}
			resolve(outcome);
		};
		const waiter: CodemodeWorkerWaiter = {
			prepare() {
				const wasm = loadQuickJSWasm(path);
				// Observe failure even if the script aborts before the sandbox can await the
				// original promise. The sandbox reports the actual load error to the caller.
				void wasm
					.then(
						(module) => {
							cachedWasm = module;
						},
						() => undefined,
					)
					.then(() => {
						waiter.grant = () => settle({ wasm });
						admitCodemodeWorkers();
					});
			},
		};
		const onAbort = () => settle("aborted");
		const timer = setTimeout(() => settle("timeout"), timeoutMs);
		codemodeWorkerWaiters.push(waiter);
		signal?.addEventListener("abort", onAbort, { once: true });
		admitCodemodeWorkers();
	});
}

/** Give free slots to waiting scripts in arrival order. */
function admitCodemodeWorkers(): void {
	if (!codemodeWorkerWaiters.length) return;
	const limit = maxCodemodeWorkers();
	for (const [worker, idle] of standbys) {
		if (worker.dead || idle.wasm !== cachedWasm || standbys.size > limit) evictStandby(worker);
	}
	while (activeCodemodeWorkers < limit && codemodeWorkerWaiters[0]?.grant) {
		activeCodemodeWorkers++;
		codemodeWorkerWaiters.shift()!.grant!();
	}
	const slots = Math.min(codemodeWorkerWaiters.length, limit - activeCodemodeWorkers);
	for (let i = 0; i < slots; i++) {
		const waiter = codemodeWorkerWaiters[i];
		waiter.prepare?.();
		waiter.prepare = undefined;
	}
}

function releaseCodemodeWorker(): void {
	activeCodemodeWorkers--;
	admitCodemodeWorkers();
}

function clearStandby(worker: StandbyCodemodeWorker): void {
	clearTimeout(standbys.get(worker)?.timer);
	standbys.delete(worker);
}

function evictStandby(worker: StandbyCodemodeWorker): void {
	clearStandby(worker);
	// A replacement must wait for actual exit, even with a one-worker limit.
	activeCodemodeWorkers++;
	void worker.exited.then(releaseCodemodeWorker);
	worker.dispose();
}

const takeStandbyWorker: NonNullable<CodemodeSandboxOptions["takeStandbyWorker"]> = ({
	workerUrl,
	wasm,
	memoryLimitBytes,
}) => {
	// This is the resolved built-in entry, including the package default in an unbundled install.
	const previousUrl = standbyWorkerUrl;
	standbyWorkerUrl = workerUrl;
	const worker = standbys.keys().next().value;
	if (!worker) return undefined;
	if (
		worker.dead ||
		standbys.get(worker)!.wasm !== wasm ||
		memoryLimitBytes !== CODEMODE_MEMORY_LIMIT_BYTES ||
		(previousUrl !== undefined && String(workerUrl) !== String(previousUrl))
	) {
		evictStandby(worker);
		if (activeCodemodeWorkers > maxCodemodeWorkers()) throw new Error("Codemode standby worker is still exiting");
		return undefined;
	}
	clearStandby(worker);
	// The reservation now owns this worker. Overlap its script with the next fresh VM's boot.
	replenishStandby();
	return worker;
};

function releaseAfterScript(): void {
	releaseCodemodeWorker();
	replenishStandby();
}

/** Speculative only: an actual script still observes any loader failure via its normal admission. */
export async function warmCodemodeStandby(): Promise<void> {
	if (standbys.size || process.versions.bun || activeCodemodeWorkers || codemodeWorkerWaiters.length) return;
	const wasm = await loadQuickJSWasm(getQuickJSWasmPath());
	if (standbys.size || activeCodemodeWorkers || codemodeWorkerWaiters.length) return;
	standbyWorkerUrl = getCodemodeWorkerSpecifier();
	cachedWasm = wasm;
	replenishStandby();
}

function replenishStandby(): void {
	if (
		activeCodemodeWorkers >= maxCodemodeWorkers() ||
		codemodeWorkerWaiters.length ||
		standbys.size ||
		process.versions.bun ||
		!cachedWasm
	) {
		return;
	}
	const wasm = cachedWasm;
	function park(worker: StandbyCodemodeWorker): void {
		standbys.set(worker, { wasm, timer: setTimeout(() => evictStandby(worker), STANDBY_IDLE_MS).unref() });
	}
	let worker: StandbyCodemodeWorker | undefined;
	try {
		worker = createStandbyCodemodeWorker({
			wasm,
			workerUrl: standbyWorkerUrl,
			memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
			recycle(worker) {
				if (standbys.size >= MAX_IDLE_STANDBY_WORKERS) return false;
				// This reservation is still counted. Accepting transfers it to the idle list.
				if (wasm !== cachedWasm || activeCodemodeWorkers + standbys.size > maxCodemodeWorkers()) return false;
				park(worker);
				return true;
			},
		});
	} catch {
		// Worker construction can fail. A speculative launch must never throw from an exit listener.
		return;
	}
	if (!worker) return;
	park(worker);
	void worker.exited.then(() => clearStandby(worker));
}

const MODEL_TYPES: ReadonlySet<string> = new Set<ModelType>(["chat", "image", "classifier"]);

function truncateText(text: string, maxChars: number): string {
	return text.length > maxChars ? `${sliceHead(text, maxChars - 3)}...` : text;
}

function previewScriptError(error: string): string {
	return truncateText(error.split("\n", 1)[0], NESTED_CALL_LIMITS.maxErrorChars);
}

function previewArgs(args: unknown): string {
	if (args === undefined) return "";
	try {
		return truncateText(JSON.stringify(args) ?? "", ARGS_PREVIEW_CHARS);
	} catch {
		return "";
	}
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function toModelType(value: unknown): ModelType {
	if (typeof value === "string" && MODEL_TYPES.has(value)) return value as ModelType;
	throw new Error(`Unknown model type ${JSON.stringify(value)}. Use "chat", "image", or "classifier".`);
}

function toProvider(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error("provider must be a string");
	return value;
}

/** Catalog entry for scripts. `headers` is dropped because models.json headers can carry credentials. */
function toModelInfo(model: AnyModel): Record<string, unknown> {
	const info: Record<string, unknown> = { ...model };
	delete info.headers;
	return info;
}

/** `an image`, `a classifier`. */
function withArticle(word: string): string {
	return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}

/** A JSON value from a script, read field by field: values that are not objects have no fields. */
type ScriptValue = { readonly [key: string]: unknown } | null | undefined;

/** A script value in an error message: `undefined`, `a string`, `an array`, or its keys (`{ prompt }`). */
function describeValue(value: unknown): string {
	if (value === undefined || value === null) return String(value);
	if (Array.isArray(value)) return value.length === 0 ? "an empty array" : "an array";
	if (typeof value === "object") {
		const keys = Object.keys(value);
		if (keys.length === 0) return "{}";
		return `{ ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", ..." : ""} }`;
	}
	return typeof value === "string" ? "a string" : `a ${typeof value}`;
}

const CLASSIFIER_CONTEXT_SHAPE =
	'{ state: { ... }, images?: [{ type: "image", data: <base64>, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } }';

/** Check a script's classifier context, so mistakes fail with the expected shape instead of a provider error. */
function checkClassifierContext(context: unknown): ClassifierContext {
	const fail = (problem: string) =>
		new Error(
			`models.classify() ${problem}. Expected context: ${CLASSIFIER_CONTEXT_SHAPE}. See "Classify" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	}
	const { state, images, questions } = context as Record<string, unknown>;
	if (typeof state !== "object" || state === null || Array.isArray(state)) {
		throw fail(`context.state must be an object, got ${describeValue(state)}`);
	}
	if (images !== undefined) {
		if (!Array.isArray(images)) throw fail(`context.images must be an array, got ${describeValue(images)}`);
		images.forEach((image: ScriptValue, index) => {
			if (image?.type !== "image" || typeof image.data !== "string" || typeof image.mimeType !== "string") {
				throw fail(`context.images[${index}] must be an image block, got ${describeValue(image)}`);
			}
		});
	}
	if (
		typeof questions !== "object" ||
		questions === null ||
		Array.isArray(questions) ||
		Object.keys(questions).length === 0
	) {
		throw fail(`context.questions must map question IDs to questions, got ${describeValue(questions)}`);
	}
	const isStrings = (values: unknown[]) => values.length > 0 && values.every((value) => typeof value === "string");
	for (const [id, question] of Object.entries(questions)) {
		const at = `context.questions.${id}`;
		if (typeof question !== "object" || question === null || Array.isArray(question)) {
			throw fail(`${at} must be a question object, got ${describeValue(question)}`);
		}
		const { type, instructions, criteria } = question as Record<string, unknown>;
		if (typeof instructions !== "string") throw fail(`${at}.instructions must be a string`);
		if (type === "choice") {
			if (
				typeof criteria !== "object" ||
				criteria === null ||
				Array.isArray(criteria) ||
				!isStrings(Object.values(criteria))
			) {
				throw fail(`${at} is a "choice" question, so criteria must map each label to its meaning`);
			}
		} else if (type === "score") {
			if (!Array.isArray(criteria) || !isStrings(criteria)) {
				throw fail(`${at} is a "score" question, so criteria must list the levels as strings, lowest first`);
			}
		} else if (type === "bool") {
			const labels = criteria as ScriptValue;
			if (typeof labels?.true !== "string" || typeof labels.false !== "string") {
				throw fail(`${at} is a "bool" question, so criteria must be { true: string, false: string }`);
			}
		} else {
			throw fail(`${at}.type must be "choice", "score", or "bool", got ${JSON.stringify(type)}`);
		}
	}
	return context as unknown as ClassifierContext;
}

/** Check a script's image context, so mistakes such as `{ prompt }` fail with the expected shape. */
function checkImagesContext(context: unknown): ImagesContext {
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected context: { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data: <base64>, mimeType } references] }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	}
	const { input } = context as Record<string, unknown>;
	if (!Array.isArray(input) || input.length === 0) {
		throw fail(`context.input must be a non-empty array of blocks, got ${describeValue(input)}`);
	}
	input.forEach((block: ScriptValue, index) => {
		if (block?.type === "text" && typeof block.text === "string") return;
		if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") return;
		throw fail(`context.input[${index}] must be a text or image block, got ${describeValue(block)}`);
	});
	return context as unknown as ImagesContext;
}

type CodemodeImagesOptions = Pick<ImagesOptions, "aspectRatio" | "size">;

const IMAGES_OPTION_KEYS = new Set(["aspectRatio", "size"]);

/** Validate optional generation options from a script; unknown keys throw, so typos and request fields such as `apiKey` never pass silently. */
function checkImagesOptions(options: unknown): CodemodeImagesOptions | undefined {
	if (options === undefined || options === null) return undefined;
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected options: { aspectRatio?, size? }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof options !== "object" || Array.isArray(options)) {
		throw fail(`expects an options object as its third argument, got ${describeValue(options)}`);
	}
	const record = options as Record<string, unknown>;
	const unknownKey = Object.keys(record).find((key) => !IMAGES_OPTION_KEYS.has(key));
	if (unknownKey !== undefined) throw fail(`does not accept options.${unknownKey}`);
	const checked: CodemodeImagesOptions = {};
	if (record.aspectRatio !== undefined) {
		if (typeof record.aspectRatio !== "string" || record.aspectRatio.trim().length === 0) {
			throw fail(`options.aspectRatio must be a non-empty string, got ${describeValue(record.aspectRatio)}`);
		}
		checked.aspectRatio = record.aspectRatio.trim();
	}
	if (record.size !== undefined) {
		if (typeof record.size !== "string" || record.size.trim().length === 0) {
			throw fail(`options.size must be a non-empty string, got ${describeValue(record.size)}`);
		}
		checked.size = record.size.trim();
	}
	return Object.keys(checked).length > 0 ? checked : undefined;
}

/** The fields of `ClassifierResult` and `AssistantImages` that a nested call row reports. */
interface ModelCallResult {
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	usage?: Usage;
}

/** Runs at most `limit` calls at once, in call order. */
function createLimiter(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async (run) => {
		if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
		active++;
		try {
			return await run();
		} finally {
			active--;
			waiting.shift()?.();
		}
	};
}

function isStoreEntryData(data: unknown): data is CodemodeStoreEntryData {
	if (typeof data !== "object" || data === null) return false;
	const { set, delete: deleted } = data as Partial<CodemodeStoreEntryData>;
	return (
		typeof set === "object" &&
		set !== null &&
		Array.isArray(deleted) &&
		deleted.every((key: unknown) => typeof key === "string")
	);
}

interface CachedBranchStore {
	entries: readonly SessionEntry[];
	store: ReadonlyMap<string, unknown>;
}

const rootStores = new WeakMap<SessionEntry, CachedBranchStore>();

function readCodemodeStoreMap(branch: readonly SessionEntry[]): ReadonlyMap<string, unknown> {
	const root = branch[0];
	if (!root) return new Map();
	// Key by the root entry so each session retains at most one prefix snapshot (never quadratic when
	// navigating backward), while verifying every cached entry reference to prevent cross-session collisions.
	const cached = rootStores.get(root);
	let start = 0;
	let base: ReadonlyMap<string, unknown> | undefined;
	if (cached && cached.entries.length <= branch.length && cached.entries.every((entry, i) => entry === branch[i])) {
		if (cached.entries.length === branch.length) return cached.store;
		start = cached.entries.length;
		base = cached.store;
	}
	// Never mutate a previously returned map in place: copy lazily only when new store entries exist.
	let store: Map<string, unknown> | undefined;
	for (let i = start; i < branch.length; i++) {
		const entry = branch[i];
		if (entry.type !== "custom" || entry.customType !== CODEMODE_STORE_ENTRY_TYPE || !isStoreEntryData(entry.data)) {
			continue;
		}
		store ??= base ? new Map(base) : new Map();
		for (const key of entry.data.delete) store.delete(key);
		for (const [key, value] of Object.entries(entry.data.set)) store.set(key, value);
	}
	const result = store ?? base ?? new Map<string, unknown>();
	rootStores.set(root, { entries: branch.slice(), store: result });
	return result;
}

/** Values of `load()`: the `codemode-store` entries on the branch, applied from the root. */
export function readCodemodeStore(branch: readonly SessionEntry[]): Record<string, unknown> {
	return Object.fromEntries(readCodemodeStoreMap(branch));
}

/** Compare JSON without recursion. Scripts can observe object key order through load(). */
export function jsonValueEqual(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	const stack: [unknown, unknown][] = [[left, right]];
	while (stack.length) {
		const [a, b] = stack.pop()!;
		if (a === b) continue;
		if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
		if (Array.isArray(a)) {
			if (!Array.isArray(b) || a.length !== b.length) return false;
			for (let i = 0; i < a.length; i++) stack.push([a[i], b[i]]);
			continue;
		}
		if (Array.isArray(b)) return false;
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		if (keysA.length !== keysB.length) return false;
		for (let i = 0; i < keysA.length; i++) {
			const key = keysA[i];
			if (key !== keysB[i]) return false;
			stack.push([(a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]]);
		}
	}
	return true;
}

/** Recheck the live branch at commit: another script can have filled it since this script started. */
function storeCommitError(current: ReadonlyMap<string, unknown>, writes: CodemodeStoreEntryData): string | undefined {
	const deleted = new Set(writes.delete);
	let used = 0;
	let retained = 0;
	for (const [key, value] of current) {
		const json = JSON.stringify(value);
		if (json === undefined) continue;
		const size = key.length + json.length;
		used += size;
		if (!deleted.has(key) && !Object.hasOwn(writes.set, key)) retained += size;
	}
	let write = 0;
	for (const [key, value] of Object.entries(writes.set)) {
		let json: string | undefined;
		try {
			json = JSON.stringify(value);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return `store(${JSON.stringify(truncateText(key, 100))}) value could not be serialized (${detail}). Flatten deeply nested values before storing.`;
		}
		if (json === undefined) {
			return `store(${JSON.stringify(truncateText(key, 100))}) value is not JSON-serializable.`;
		}
		write += key.length + json.length;
	}
	const next = retained + write;
	if (next <= MAX_STORE_TOTAL_CHARS) return undefined;

	const largest = Array.from(current, ([key, value]) => ({
		key,
		size: key.length + (JSON.stringify(value)?.length ?? 0),
	}))
		.sort((a, b) => b.size - a.size)
		.slice(0, 10)
		.map(({ key, size }) => `${JSON.stringify(truncateText(key, 100))}: ${size}`)
		.join(", ");
	return `store is full: ${used}/${MAX_STORE_TOTAL_CHARS} UTF-16 code units used; write: ${write}; would use: ${next}. Largest keys (key + JSON): ${largest}. Delete keys with store(key, undefined).`;
}

/** Default token budget for script output. */
const DEFAULT_MAX_OUTPUT_TOKENS = 6000;
/** Characters per token when estimating. */
const CHARS_PER_TOKEN = 4;

type HandledAttachment = VideoContent | DocumentAttachment;

/** Pi displays the sandbox's raw return value like text(), except for audio and host-issued handles. */
function appendReturnValue(output: CodemodeOutputItem[], value: unknown): void {
	const block = value as ScriptValue;
	if ((block?.type === "video" || block?.type === "document") && typeof block.handle === "string") {
		if (typeof block.note === "string" && block.note !== "") output.push({ type: "text", text: block.note });
		output.push({ type: block.type, handle: block.handle });
		return;
	}
	if (block?.type === "document" && (typeof block.data === "string" || (block.source as ScriptValue)?.kind)) {
		output.push({ type: "text", text: "[Document unavailable]" });
		return;
	}
	if (block?.type !== "audio" || !Object.hasOwn(block, "data")) {
		output.push({ type: "text", text: typeof value === "string" ? value : (JSON.stringify(value) ?? String(value)) });
		return;
	}
	const { data, mimeType, note } = block;
	const base64 = typeof data === "string" ? data.replace(/\s+/g, "") : "";
	if (
		typeof mimeType !== "string" ||
		!mimeType.toLowerCase().startsWith("audio/") ||
		base64.length % 4 !== 0 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
	) {
		output.push({ type: "text", text: "[Audio omitted: expected base64 data and an audio MIME type.]" });
		return;
	}
	// A return value hasn't passed through the VM's output counters like show() attachments have.
	const chars = output.reduce(
		(sum, item) => sum + (item.type === "image" || item.type === "audio" ? item.data.length : 0),
		base64.length,
	);
	const caption = typeof note === "string" && note !== "" ? note : undefined;
	if (chars > MAX_OUTPUT_IMAGE_CHARS || output.length + (caption ? 2 : 1) > MAX_OUTPUT_ITEMS) {
		output.push({ type: "text", text: "[Audio omitted: script output limit exceeded.]" });
		return;
	}
	if (caption) output.push({ type: "text", text: caption });
	output.push({ type: "audio", data: base64, mimeType });
}

/**
 * Lay out the script's output so the model can tell items apart: providers join adjacent text
 * blocks with a newline or with nothing. With more than one text item (`text()` or the returned
 * value), each starts with a `==> text N/M <==` line. `console.*` lines follow all other output in
 * one `<console_output>` block.
 */
function formatOutput(
	output: readonly CodemodeOutputItem[],
	attachments: ReadonlyMap<string, HandledAttachment>,
): InputContent[] {
	const total = output.filter((item) => item.type === "text" && !item.console).length;
	const items: InputContent[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "video" || item.type === "document") {
			const attachment = attachments.get(item.handle);
			if (attachment?.type === item.type) items.push(attachment);
			else
				items.push({
					type: "text",
					text: item.type === "video" ? "[Video unavailable]" : "[Document unavailable]",
				});
		} else if (item.type !== "text") {
			items.push(item);
		} else if (item.console) {
			consoleLines.push(item.text);
		} else {
			index++;
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
		}
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return items;
}

/**
 * Join adjacent text items into one, each part starting on its own line. The separator check looks
 * at the last non-empty part, not the joined text: reading the end of a growing concatenation makes
 * V8 copy it on every item, which is quadratic (#10678).
 */
function joinAdjacentText(items: InputContent[]): InputContent[] {
	if (items.length <= 1) return items;
	const joined: InputContent[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

function formatCallSummary(calls: readonly CodemodeNestedCall[]): string {
	if (calls.length === 0) return "No tool calls were made.";
	const runs: string[] = [];
	for (let start = 0; start < calls.length; ) {
		const { name, status } = calls[start];
		let end = start + 1;
		while (end < calls.length && calls[end].name === name && calls[end].status === status) end++;
		const count = end - start;
		runs.push(`${name} (${status})${count > 1 ? ` ×${count}` : ""}`);
		start = end;
	}
	return `Tool calls made before the failure (they are not undone): ${runs.join(", ")}`;
}

function formatError(result: Extract<CodemodeResult, { ok: false }>, calls: readonly CodemodeNestedCall[]): string {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	return `${head}\n\n${formatCallSummary(calls)}`;
}

/** Write the full text output to a temp file, like bash does for truncated output. */
async function spillOutput(
	text: string,
	prefix = "pi-codemode",
): Promise<{ kind: "saved"; path: string } | { kind: "failed"; error: string }> {
	try {
		return { kind: "saved", path: await writeOutputFile(prefix, ".txt", text) };
	} catch (error) {
		return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
	}
}

/** File extensions of the image types `image()` accepts. Must list every type the sandbox's `image()` detects. */
const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

/**
 * Save each image to a temp file and put a text item with its path before it. The model sees the
 * image but has no other way to reach its bytes: scripts cannot write files, and `write` only takes
 * text. Images shown more than once are saved once.
 */
async function saveImages(items: InputContent[]): Promise<InputContent[]> {
	const labels = new Map<string, Promise<string>>();
	const label = async ({ data, mimeType }: ImageContent): Promise<string> => {
		const bytes = Buffer.from(data, "base64");
		const kind = `${mimeType}, ${formatSize(bytes.length)}`;
		const extension = IMAGE_EXTENSIONS[mimeType];
		if (!extension) throw new Error(`No file extension for image type ${mimeType}`);
		// A failed write (disk full, unwritable temp dir) must not discard the result of a script whose
		// tool calls already ran, so it becomes part of the label.
		try {
			const path = await writeOutputFile("pi-codemode", extension, bytes);
			return `[Image saved to ${path} (${kind})]`;
		} catch (error) {
			return `[Image (${kind}) could not be saved: ${error instanceof Error ? error.message : String(error)}]`;
		}
	};
	const result = await Promise.all(
		items.map(async (item): Promise<InputContent[]> => {
			if (item.type !== "image") return [item];
			let pending = labels.get(item.data);
			if (!pending) {
				pending = label(item);
				labels.set(item.data, pending);
			}
			return [{ type: "text", text: await pending }, item];
		}),
	);
	return result.flat();
}

/** A paged read can never return a line larger than its byte cap, even with limit: 1. */
export function describeSpill(text: string): { lineCount: number; hasLongLine: boolean; hint: string } {
	let lineCount = 0;
	let hasLongLine = false;
	for (let start = 0; start < text.length; ) {
		const newline = text.indexOf("\n", start);
		const end = newline === -1 ? text.length : newline;
		lineCount++;
		// One UTF-16 code unit needs at most three UTF-8 bytes.
		if (!hasLongLine && (end - start) * 3 > DEFAULT_MAX_BYTES) {
			hasLongLine = Buffer.byteLength(text.slice(start, end)) > DEFAULT_MAX_BYTES;
		}
		start = end + 1;
	}
	let hint = "read with offset/limit";
	if (hasLongLine) {
		hint =
			Buffer.byteLength(text) <= STRUCTURED_MAX_BYTES
				? "long lines: in codemode, slice the result of await tools.read({ path }) without limit"
				: "long lines: use bash to extract a byte range";
	}
	return { lineCount, hasLongLine, hint };
}

/**
 * Apply the token budget: when the combined text exceeds it, the text items become one
 * item that keeps the start and end of the text, and media follow it. The full text is written to
 * a temp file, with a separate file for just the omitted middle.
 */
async function truncateOutput(
	items: InputContent[],
	maxTokens: number,
): Promise<{ items: InputContent[] } & Pick<CodemodeToolDetails, "fullOutputPath" | "omittedOutputPath">> {
	const texts = items.filter((item): item is TextContent => item.type === "text").map((item) => item.text);
	const combined = texts.join("\n");
	const budget = maxTokens * CHARS_PER_TOKEN;
	if (texts.length === 0 || combined.length <= budget) return { items };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const head = sliceHead(combined, headChars);
	const tail = sliceTail(combined, tailChars);
	const omitted = combined.slice(head.length, combined.length - tail.length);
	const full = describeSpill(combined);
	let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${full.lineCount}\n\n${head}…${Math.ceil(omitted.length / CHARS_PER_TOKEN)} tokens truncated…${tail}`;
	const [spilled, recovery] = await Promise.all([spillOutput(combined), spillOutput(omitted, "pi-codemode-omitted")]);
	text +=
		recovery.kind === "saved"
			? `\n\n[Omitted output: ${recovery.path} (only the missing middle; ${full.hasLongLine ? describeSpill(omitted).hint : full.hint})]`
			: `\n\n[Could not save the omitted output: ${recovery.error}]`;
	text +=
		spilled.kind === "saved"
			? `\n\n[Full output: ${spilled.path} (${full.hint})]`
			: `\n\n[Could not save the full output: ${spilled.error}]`;
	return {
		items: [{ type: "text", text }, ...items.filter((item) => item.type !== "text")],
		...(spilled.kind === "saved" ? { fullOutputPath: spilled.path } : {}),
		...(recovery.kind === "saved" ? { omittedOutputPath: recovery.path } : {}),
	};
}

/**
 * The value a script receives for a nested call: a tool that declares
 * `outputSchema` resolves to its `structuredContent`, also for error results that carry one (such
 * as MCP results with `isError`); any other tool resolves to its text content. Other failures
 * reject with the tool's error text.
 */
function toScriptValue(
	tool: AgentTool<any>,
	outcome: AgentToolCallOutcome,
	attachments: Map<string, HandledAttachment>,
): unknown {
	const { result } = outcome;
	if (tool.outputSchema && result.structuredContent !== undefined) {
		const value = result.structuredContent;
		if (!result.content.some((item) => item.type === "video" || item.type === "document")) return value;
		// Only a matching native attachment authorizes a source. Never open a path from script JSON.
		const issue = (attachment: HandledAttachment, note?: unknown) => {
			const handle = randomUUID();
			attachments.set(handle, attachment);
			return {
				type: attachment.type,
				handle,
				mimeType: attachment.mimeType,
				...(attachment.type === "document" ? { filename: attachment.filename } : {}),
				note,
			};
		};
		const project = (item: unknown) => {
			const block = item as ScriptValue;
			if (block?.type === "resource") {
				return { ...block, resource: projectMcpResource(block.resource, result.content, issue) };
			}
			if (block?.type !== "video" && block?.type !== "document") return item;
			const { type } = block;
			const attachment = result.content.find(
				(candidate): candidate is HandledAttachment =>
					candidate.type === type &&
					(candidate.type !== "document" || candidate.filename === block.filename) &&
					candidate.mimeType === block.mimeType &&
					candidate.data === block.data &&
					isDeepStrictEqual(candidate.source, block.source) &&
					isDeepStrictEqual(candidate.options, block.options),
			);
			if (!attachment) return item;
			return issue(attachment, block.note);
		};
		const block = value as ScriptValue;
		if (tool.name === READ_MCP_RESOURCE_TOOL && Array.isArray(block?.contents)) {
			return { ...block, contents: block.contents.map((item) => projectMcpResource(item, result.content, issue)) };
		}
		return Array.isArray(block?.content) ? { ...block, content: block.content.map(project) } : project(value);
	}
	const text = textOf(result);
	if (outcome.isError) throw new Error(text || `Tool "${tool.name}" failed`);
	return text;
}

let imageDecoder: ReturnType<typeof createNodePiImages> | undefined;

/** Only show() emits these fields. Decode the exact bytes it sent before permitting a model attachment. */
async function prepareImageField({ data, mimeType }: { data: string; mimeType: string }): Promise<CodemodeOutputItem> {
	const bytes = Buffer.from(data, "base64");
	imageDecoder ??= createNodePiImages();
	const decoder = await imageDecoder;
	const decoded = await decoder.prepare(bytes, mimeType, {
		// The fitter takes unsigned 32-bit dimensions. Infinity becomes zero and shrinks conversions to 1×1.
		maxWidth: 0xffffffff,
		maxHeight: 0xffffffff,
		maxBytes: Infinity,
	});
	if (decoded && (decoded.data === data || bytes.toString("base64") === data.replace(/\s+/g, ""))) {
		return { type: "image", data: decoded.data, mimeType: decoded.mimeType };
	}
	return {
		type: "text",
		text: `[Image omitted: could not decode image.data (${bytes.length} bytes); the settled value retains it.]`,
	};
}

function formatCommitFailure(
	result: AgentToolResult<CodemodeToolDetails>,
	message: string,
): AgentToolResult<CodemodeToolDetails> {
	const content = result.content.map((item, index) =>
		index === 0 && item.type === "text"
			? { ...item, text: item.text.replace(/^Script completed\n/, "Script failed\n") }
			: item,
	);
	return {
		...result,
		details: { ...result.details, errorPreview: result.details.errorPreview ?? previewScriptError(message) },
		content: [
			...content,
			{
				type: "text",
				text: `Script error:\n${message}\nStore writes were not saved. Do not repeat completed tool effects; retry only the store changes.`,
			},
		],
		isError: true,
	};
}

const REPAIR_PREFIX = "// @repair:";

function repairHint(id = "ID from parse error"): string {
	return `To retry with one exact, unique replacement, send only this line to codemode:\n${REPAIR_PREFIX} {"id":"${id}","oldText":"unique text","newText":"replacement"}`;
}

function repairSource(
	input: string,
	ctx: ExtensionToolContext | undefined,
	owner: object,
): ParsedCodemodeSource | string {
	const line = input.trim();
	if (!line.startsWith(REPAIR_PREFIX) || /[\r\n]/.test(line)) return repairHint();
	let edit: ScriptValue;
	try {
		edit = JSON.parse(line.slice(REPAIR_PREFIX.length));
	} catch {
		return repairHint();
	}
	if (typeof edit?.id !== "string" || typeof edit.oldText !== "string" || typeof edit.newText !== "string") {
		return repairHint();
	}
	const { id, oldText, newText } = edit;
	const session = ctx?.sessionManager;
	const pending = codemodeRepairs.get(owner);
	if (
		!pending ||
		pending.id !== id ||
		pending.sessionId !== session?.getSessionId() ||
		(pending.leafId && !session?.getBranch({ images: "defer" }).some((entry) => entry.id === pending.leafId))
	) {
		return "Unknown or expired repair ID on this branch. Use the latest parse error's ID or send the full corrected script.";
	}
	const { code } = pending;
	const index = code.indexOf(oldText);
	if (!oldText || index < 0 || code.indexOf(oldText, index + 1) !== -1) {
		return "oldText must be nonempty and match exactly once in the script. Include unique surrounding text and retry with the same ID.";
	}
	// Claim before yielding, even when the new call will run in the background.
	codemodeRepairs.delete(owner);
	return { code: code.slice(0, index) + newText + code.slice(index + oldText.length), options: pending.options };
}

/**
 * Run one script. Without a session context (a plain Agent or a direct call) there are no session
 * tools to call, `store()` starts empty, and writes are dropped.
 */
export async function executeCodemode(
	toolCallId: string,
	input: CodemodeToolInput,
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<CodemodeToolDetails>) => void) | undefined,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions = {},
	standalone: object = options,
): Promise<AgentToolResult<CodemodeToolDetails>> {
	const owner = ctx?.sessionManager ?? standalone;
	let source = parseCodemodeSource(input.code, { background: true });
	if (source.code.trimStart().startsWith(REPAIR_PREFIX)) {
		const repaired = repairSource(input.code, ctx, owner);
		if (typeof repaired === "string") {
			return { content: [{ type: "text", text: repaired }], details: { calls: [] }, isError: true };
		}
		source = repaired;
	}
	const { code, options: sourceOptions } = source;
	if (sourceOptions.background) return startBackgroundCodemode(toolCallId, code, sourceOptions, ctx, options);
	const run = startScript(toolCallId, code, sourceOptions, signal, onUpdate, ctx, options);
	const result = await run.finished;
	return run.commit(result, owner) ?? result;
}

function startBackgroundCodemode(
	toolCallId: string,
	code: string,
	sourceOptions: CodemodeSourceOptions,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions,
): AgentToolResult<CodemodeToolDetails> {
	if (!ctx?.runInBackground) {
		return {
			content: [
				{
					type: "text",
					text: "Background codemode scripts need a session tool context that can report a result after the tool call returns; this host cannot run one.",
				},
			],
			details: { calls: [] },
			isError: true,
		};
	}
	const runId = ctx.runInBackground<CodemodeToolDetails>(CODEMODE_BACKGROUND_COMPLETION_TYPE, async (runSignal) => {
		// No onUpdate: this call already returned, and the completion message carries the record.
		const run = startScript(toolCallId, code, sourceOptions, runSignal, undefined, ctx, options);
		const result = await run.finished;
		return {
			...result,
			commit: () => run.commit(result, ctx.sessionManager),
		};
	});
	const guidance =
		oneShotBackgroundGuidance(ctx.mode, options) ?? "Its result arrives as a message when the script finishes.";
	return {
		content: [
			{
				type: "text",
				text: `Script running in background.\nRun ${runId}. ${guidance}`,
			},
		],
		details: { calls: [], background: { runId } },
	};
}

/** A started script, with session changes deferred until delivery. */
interface ScriptRun {
	finished: Promise<AgentToolResult<CodemodeToolDetails>>;
	/** Publish a repair or apply store writes, returning a replacement result if needed. */
	commit: (
		output: AgentToolResult<CodemodeToolDetails>,
		owner: object,
	) => AgentToolResult<CodemodeToolDetails> | undefined;
}

interface CachedToolSample extends Pick<AgentTool, "name" | "description" | "parameters" | "outputSchema"> {
	jsName: string;
	guidelines?: readonly string[];
	sample: string;
}

const toolSamples = new WeakMap<AgentTool, CachedToolSample>();

function toolSample(tool: AgentTool, jsName: string, guidelines?: readonly string[]): string {
	const cached = toolSamples.get(tool);
	const { name, description, parameters, outputSchema } = tool;
	if (
		cached &&
		cached.name === name &&
		cached.jsName === jsName &&
		cached.description === description &&
		cached.parameters === parameters &&
		cached.outputSchema === outputSchema &&
		cached.guidelines?.length === guidelines?.length &&
		!guidelines?.some((value, index) => value !== cached.guidelines?.[index])
	) {
		return cached.sample;
	}
	const sample = renderToolSample(toCodemodeDeclaration(tool, guidelines), { jsName });
	toolSamples.set(tool, {
		name,
		jsName,
		description,
		parameters,
		outputSchema,
		guidelines: guidelines?.slice(),
		sample,
	});
	return sample;
}

function startScript(
	toolCallId: string,
	code: string,
	sourceOptions: CodemodeSourceOptions,
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<CodemodeToolDetails>) => void) | undefined,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions,
): ScriptRun {
	const startedAt = performance.now();
	const calls: CodemodeNestedCall[] = [];
	const attachments = new Map<string, HandledAttachment>();
	let finalStatuses: Map<string, string> | undefined;
	// Usage of the script's `models.*` calls. Nested tool calls report theirs through the session.
	let modelUsage: Usage | undefined;
	// Images returned by `models.generateImages()`, to notice a script that never shows them.
	let generatedImages = 0;
	const addGeneratedImages = (count: number) => {
		generatedImages += count;
	};
	const addModelUsage = (usage: Usage) => {
		modelUsage = modelUsage ? combineUsage(modelUsage, usage) : usage;
	};

	const snapshot = (): CodemodeToolDetails => ({ calls: calls.slice() });
	const publish = () => onUpdate?.({ content: [], details: snapshot() });
	// Show the script as running before its first nested call, so the row's timer starts.
	publish();

	const rows: NestedRows = {
		publish,
		start: (name, args) => {
			const index = calls.length;
			calls.push({ id: `${toolCallId}/?`, name, args: previewArgs(args), status: "running" });
			return { index, startedAt: performance.now() };
		},
		run: async ({ index, startedAt: rowStartedAt }, tool, args, callSignal, setDisplay) => {
			// Only tools from ctx.tools are callable, so ctx is set here.
			if (!ctx) throw new Error("Tool calls need a session");
			if (calls[index].name !== tool.name) calls[index] = { ...calls[index], name: tool.name };
			const outcome = await ctx.executeTool(tool.name, args, {
				signal: callSignal,
				onStart: (id) => {
					calls[index] = { ...calls[index], id };
					publish();
				},
			});
			calls[index] = {
				...calls[index],
				durationMs: performance.now() - rowStartedAt,
				status: outcome.isError ? (callSignal.aborted ? "cancelled" : "error") : "ok",
				...(outcome.isError
					? { error: previewNestedError(textOf(outcome.result) || `Tool "${tool.name}" failed`) }
					: {}),
			};
			publish();
			const value = toScriptValue(tool, outcome, attachments);
			if (!outcome.isError && typeof value === "string") {
				if (!sourceOptions.background && tool.name === "background_command" && !callSignal.aborted) {
					const block = outcome.result.content[0];
					const id = block?.type === "text" && block.text === value && shownJobIds(calls[index].id, block)[0];
					if (id) {
						finalStatuses ??= new Map();
						finalStatuses.set(id, value);
					}
				}
				const shown = textOf(outcome.result);
				if (shown.length > 0 && shown !== value) setDisplay?.(shown);
			}
			return value;
		},
		fail: ({ index, startedAt: rowStartedAt }, error, callSignal) => {
			calls[index] = {
				...calls[index],
				durationMs: performance.now() - rowStartedAt,
				status: callSignal.aborted ? "cancelled" : "error",
				error: previewNestedError(error instanceof Error ? error.message : String(error)),
			};
			publish();
		},
	};

	let result: CodemodeResult | undefined;
	const finished = (async (): Promise<AgentToolResult<CodemodeToolDetails>> => {
		// The wait for a worker counts toward the script's deadline.
		const deadline = sourceOptions.timeoutMs ?? Number.POSITIVE_INFINITY;
		const waitStartedAt = performance.now();
		const admission = await reserveCodemodeWorker(signal, Math.min(deadline, CODEMODE_WORKER_WAIT_MS));
		const waitedMs = performance.now() - waitStartedAt;
		if (admission === "aborted" || admission === "timeout") {
			const waited = ((performance.now() - startedAt) / 1000).toFixed(1);
			const reason = signal?.reason;
			const error =
				admission === "aborted"
					? `Script aborted: ${reason instanceof Error ? reason.message : "Execution aborted"}`
					: deadline <= CODEMODE_WORKER_WAIT_MS
						? `Script timed out: Execution timed out after ${deadline} ms while waiting for a free codemode worker`
						: `No codemode worker became free within ${CODEMODE_WORKER_WAIT_MS / 1000} seconds. All ${maxCodemodeWorkers()} workers, shared by every session in this process, are held by other scripts. Retry after they finish.`;
			return {
				content: [
					{ type: "text", text: `Script failed\nWall time ${waited} seconds\nOutput:\n` },
					{ type: "text", text: `Script error:\n${error}\n\nThe script did not start.` },
				],
				details: { ...snapshot(), errorPreview: previewScriptError(error) },
				isError: true,
			};
		}
		// The reservation covers the one worker this script starts. A launch that resumes after the result
		// settled finds it released and starts no worker.
		let reserved = true;

		let sandbox: CodemodeSandbox | undefined;
		try {
			// Capture callable tools, pending namespaces, and session metadata together after worker admission
			// so tools arriving while waiting for a worker are callable and never misclassified as inactive.
			const callable = ctx ? getCodemodeCallableTools(ctx.tools) : [];
			const sessionTools = ctx ? options.getSessionTools?.() : undefined;
			const guidelines = sessionTools
				? new Map(sessionTools.all.map((tool) => [tool.name, tool.promptGuidelines ?? []] as const))
				: options.getToolGuidelines?.();
			const keys = codemodeToolNames(callable);
			const sandboxTools: CodemodeTool[] = callable.map((tool) => ({
				name: tool.name,
				description: toolSample(tool, keys.get(tool.name)!, guidelines?.get(tool.name)),
				execute: (args, { signal: callSignal, setDisplay }) =>
					rows.run(rows.start(tool.name, args), tool, args, callSignal, setDisplay),
			}));
			const pending = createPendingCalls(ctx, options, rows);
			const { searchTool, globals } = createDiscovery(callable, keys, pending, options, sessionTools?.all);
			if (searchTool) sandboxTools.unshift(searchTool);
			let nonCallable: CodemodeNonCallableTool[] | undefined;
			if (sessionTools) {
				const callableNames = new Set(sandboxTools.map((tool) => tool.name));
				const active = new Set(sessionTools.active);
				nonCallable = sessionTools.all.flatMap<CodemodeNonCallableTool>(({ name, exposure, callers }) => {
					if (
						callableNames.has(name) ||
						exposure === "hidden" ||
						callers?.length === 0 ||
						pendingNamespaceOf(name, pending.names) !== undefined
					) {
						return [];
					}
					const isActive = active.has(name);
					return [
						{ name, reason: isActive && !allowsToolCaller(callers, exposure, true) ? "model-only" : "inactive" },
					];
				});
			}
			sandbox = new CodemodeSandbox({
				tools: sandboxTools,
				nonCallable,
				globals: [
					...globals,
					...(options.models && ctx
						? createModelGlobals(
								ctx.modelRegistry,
								toolCallId,
								ctx.sessionManager.getSessionId(),
								calls,
								publish,
								addModelUsage,
								addGeneratedImages,
							)
						: []),
				],
				timeoutMs: Math.max(1, Math.round(deadline - waitedMs)),
				memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
				wasm: admission.wasm,
				workerUrl: getCodemodeWorkerSpecifier(),
				takeStandbyWorker,
				acquireWorker: () => {
					if (!reserved || signal?.aborted) throw new Error("The script already settled");
					// The sandbox owns the reservation until physical exit or a clean transfer to standby.
					reserved = false;
					return releaseAfterScript;
				},
			});
			const store = ctx ? readCodemodeStore(ctx.sessionManager.getBranch({ images: "defer" })) : {};
			result = await sandbox.execute(code, {
				signal,
				store,
				pendingNamespaces: pending.names,
				executePending: pending.execute,
				prepareImageField,
			});
		} finally {
			await sandbox?.close();
			if (reserved) {
				reserved = false;
				releaseCodemodeWorker();
			}
		}
		// Calls still marked running were cut off by the script ending, a timeout, or an abort.
		for (const [index, call] of calls.entries()) {
			if (call.status === "running") calls[index] = { ...call, status: "cancelled" };
		}
		const scriptOutput = [...result.output];
		if (result.ok && result.value !== undefined) appendReturnValue(scriptOutput, result.value);
		const items = formatOutput(scriptOutput, attachments);
		const details = snapshot();
		if (!result.ok) {
			const error = formatError(result, calls);
			details.errorPreview = previewScriptError(error);
			items.push({ type: "text", text: `Script error:\n${error}` });
		}
		if (generatedImages > 0 && !items.some((item) => item.type === "image")) {
			items.push({
				type: "text",
				text: `Note: models.generateImages() returned ${generatedImages} image${generatedImages === 1 ? "" : "s"} that the script did not show. Show each image block of result.output with image(block).`,
			});
		}

		const truncated = await truncateOutput(
			joinAdjacentText(items),
			sourceOptions.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
		);
		// After truncation, which joins the text items and moves media after them, so each path stays
		// next to its image and is never cut.
		const output = truncated.items.some((item) => item.type === "image")
			? joinAdjacentText(await saveImages(truncated.items))
			: truncated.items;
		const wallTime = ((performance.now() - startedAt) / 1000).toFixed(1);
		const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${wallTime} seconds\nOutput:\n`;
		if (result.ok && !signal?.aborted && finalStatuses) {
			for (const block of output) {
				if (block.type !== "text") continue;
				const ids: string[] = [];
				for (const [id, text] of finalStatuses) if (block.text.includes(text)) ids.push(id);
				if (ids.length) markTerminalReplies(toolCallId, block, ids);
			}
		}
		if (truncated.fullOutputPath) details.fullOutputPath = truncated.fullOutputPath;
		if (truncated.omittedOutputPath) details.omittedOutputPath = truncated.omittedOutputPath;
		return {
			content: [{ type: "text", text: header }, ...output],
			details,
			...(modelUsage ? { usage: modelUsage } : {}),
			...(result.ok ? {} : { isError: true }),
		};
	})();
	const commit: ScriptRun["commit"] = (output, owner) => {
		if (result && !result.ok && result.error.phase === "parse") {
			const id = randomUUID().slice(0, 8);
			const session = ctx?.sessionManager;
			codemodeRepairs.set(owner, {
				id,
				code,
				options: sourceOptions,
				sessionId: session?.getSessionId(),
				leafId: session?.getLeafId(),
			});
			// Keep the retry instruction visible even when the script's output budget cut the error short.
			const text = `\nNothing ran. ${repairHint(id)}`;
			return { ...output, content: [...output.content, { type: "text", text }] };
		}
		if (!result?.ok) return undefined;
		let writes = result.storeWrites;
		const entries = Object.entries(writes.set);
		if (entries.length === 0 && writes.delete.length === 0) return undefined;
		if (ctx) {
			const current = readCodemodeStoreMap(ctx.sessionManager.getBranch({ images: "defer" }));
			const set = entries.filter(([key, value]) => !current.has(key) || !jsonValueEqual(current.get(key), value));
			const deleted = writes.delete.filter((key) => current.has(key));
			if (set.length === 0 && deleted.length === 0) return undefined;
			writes = { set: Object.fromEntries(set), delete: deleted };
			const error = storeCommitError(current, writes);
			if (error) return formatCommitFailure(output, error);
		}
		options.appendEntry?.(CODEMODE_STORE_ENTRY_TYPE, writes);
		return undefined;
	};
	return { finished, commit };
}

/** A row of the script's calls and when it started showing as running. */
interface NestedRow {
	index: number;
	startedAt: number;
}

/** The rows of the script's nested calls: one starts running, then runs its tool or fails before the tool ran. */
interface NestedRows {
	publish(): void;
	start(name: string, args: unknown): NestedRow;
	run(
		row: NestedRow,
		tool: AgentTool<any>,
		args: unknown,
		signal: AbortSignal,
		setDisplay?: (text: string) => void,
	): Promise<unknown>;
	fail(row: NestedRow, error: unknown, signal: AbortSignal): void;
}

/** How long a call, or a lookup, waits for a pending namespace's tools. */
const PENDING_WAIT_MS = 60_000;

/** Tools a missing tool's error lists of its namespace. */
const MISSING_TOOL_LIST = 10;

/** The namespaces pending when a script starts, and what it knows of them while it runs. */
interface ScriptPending {
	/** Their names: the script calls their tools by name (`CodemodeExecuteOptions.pendingNamespaces`). */
	names: string[];
	/** Runs a call to one of their tools (`CodemodeExecuteOptions.executePending`). */
	execute(
		name: string,
		args: unknown,
		context: { signal: AbortSignal; setDisplay?(text: string): void },
	): Promise<unknown>;
	/** Waits until each of the namespaces `names` names stopped being pending, a minute at most. */
	waitFor(names: readonly string[], signal: AbortSignal): Promise<void>;
	/** Those still pending. */
	stillPending(): ToolNamespace[];
	/** Tools registered since the script started under one of them. */
	arrived(): AgentTool<any>[];
	/** How many of them stopped being pending so far: a catalog built before a change is stale. */
	settled(): number;
}

/**
 * The namespaces pending when the script starts (`CodemodeToolOptions.getPendingNamespaces`). A call to one of their
 * tools that the script started without shows as a running row while it waits for the namespace, a minute at most,
 * then runs the tool the name names among the namespace's ({@link findToolNamed}: `tools.Docs.Search` calls
 * `docs__Search`, which runs `docs__search`), or fails saying whether the namespace failed, is still connecting, or has
 * no such tool.
 */
function createPendingCalls(
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions,
	rows: NestedRows,
): ScriptPending {
	const pending = ctx ? (options.getPendingNamespaces?.() ?? []) : [];
	const names = pending.map(({ namespace }) => namespace.name);
	/** How each one stopped being pending: its tools came, or why they will not. */
	const outcomes = new Map<PendingNamespace, { ok: true } | { ok: false; reason: string }>();
	for (const entry of pending) {
		entry.ready.then(
			() => outcomes.set(entry, { ok: true }),
			(error: unknown) =>
				outcomes.set(entry, { ok: false, reason: error instanceof Error ? error.message : String(error) }),
		);
	}
	const named = (wanted: readonly string[]) => pending.filter(({ namespace }) => wanted.includes(namespace.name));
	const toolsUnder = (namespace: string) =>
		ctx ? getCodemodeCallableTools(ctx.tools).filter((tool) => tool.name.startsWith(`${namespace}__`)) : [];
	const unavailable = (name: string, entry: PendingNamespace): string => {
		const namespace = entry.namespace.name;
		const outcome = outcomes.get(entry);
		const why =
			outcome === undefined
				? `${namespace} is still connecting after a minute`
				: !outcome.ok
					? `${namespace} failed to connect: ${outcome.reason}`
					: undefined;
		if (why !== undefined) return `Tool "${name}" is not available: ${why}`;
		const tools = toolsUnder(namespace).map((tool) => tool.name);
		if (tools.length === 0) return `Tool "${name}" is not available: ${namespace} has no tools`;
		const listed = tools.slice(0, MISSING_TOOL_LIST).join(", ") + (tools.length > MISSING_TOOL_LIST ? ", ..." : "");
		return `Tool "${name}" is not available: ${namespace} has no such tool. Its tools: ${listed}`;
	};
	return {
		names,
		waitFor: (wanted, signal) => waitForPending(named(wanted), signal),
		stillPending: () => pending.filter((entry) => !outcomes.has(entry)).map(({ namespace }) => namespace),
		arrived: () =>
			ctx && names.length > 0
				? getCodemodeCallableTools(ctx.tools).filter((tool) => pendingNamespaceOf(tool.name, names) !== undefined)
				: [],
		settled: () => outcomes.size,
		execute: async (name, args, { signal, setDisplay }) => {
			// The sandbox calls only under one of `names`, by the namespace's name and the rest as the script wrote it.
			const entry = named([pendingNamespaceOf(name, names)!])[0]!;
			const row = rows.start(name, args);
			// Only pending tools need a visible row before they have a dispatch ID.
			rows.publish();
			let tool: AgentTool<any> | undefined;
			try {
				await waitForPending([entry], signal);
				tool = findToolNamed(toolsUnder(entry.namespace.name), name);
				if (!tool) throw new Error(unavailable(name, entry));
			} catch (error) {
				rows.fail(row, error, signal);
				throw error;
			}
			return rows.run(row, tool, args, signal, setDisplay);
		},
	};
}

/** Waits until each of `entries` stopped being pending, `PENDING_WAIT_MS` at most. Rejects when `signal` aborts. */
async function waitForPending(entries: readonly PendingNamespace[], signal: AbortSignal): Promise<void> {
	if (entries.length === 0) return;
	let timer: NodeJS.Timeout | undefined;
	const capped = Promise.race([
		Promise.allSettled(entries.map((entry) => entry.ready)),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, PENDING_WAIT_MS);
		}),
	]);
	try {
		await raceWithAbortSignal(capped, signal);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * `api()`, `searchTools()`, `describeTool()`, `describeNamespace()`, and `tools.tool_search()`: lookup and ranked
 * search over the script's nested tools and their namespaces, also the tools that arrived under a pending namespace.
 * A lookup that names a pending namespace waits for it first, a minute at most; a search across namespaces answers from
 * what is there and lists the namespaces still connecting. The catalog is built on the first call and again after a
 * pending namespace settled, so scripts that look nothing up do not pay for it.
 */
function createDiscovery(
	tools: readonly AgentTool<any>[],
	initialKeys: ReadonlyMap<string, string>,
	pending: ScriptPending,
	options: CodemodeToolOptions,
	initialSessionTools?: readonly { name: string; namespace?: ToolNamespace; promptGuidelines?: readonly string[] }[],
): { searchTool: CodemodeTool | undefined; globals: CodemodeTool[] } {
	const indexFrom = (
		entries: readonly { name: string; namespace?: ToolNamespace; promptGuidelines?: readonly string[] }[],
	) => {
		const namespaces = new Map<string, ToolNamespace>();
		const guidelines = new Map<string, readonly string[]>();
		for (const tool of entries) {
			if (tool.namespace) namespaces.set(tool.name, tool.namespace);
			guidelines.set(tool.name, tool.promptGuidelines ?? []);
		}
		return {
			namespaceOf: (name: string) => namespaces.get(name),
			guidelines,
		};
	};
	let metadataSnapshot:
		| {
				settled: number;
				namespaceOf: (name: string) => ToolNamespace | undefined;
				guidelines: ReadonlyMap<string, readonly string[]> | undefined;
		  }
		| undefined;
	const snapshotMetadata = () => {
		const settled = pending.settled();
		if (metadataSnapshot?.settled === settled) return metadataSnapshot;
		const liveTools =
			settled === 0 && initialSessionTools
				? initialSessionTools
				: (options.getSessionTools?.().all ?? initialSessionTools);
		if (liveTools) {
			metadataSnapshot = { settled, ...indexFrom(liveTools) };
			return metadataSnapshot;
		}
		const guidelines = options.getToolGuidelines?.();
		const namespaceCache = new Map<string, ToolNamespace | undefined>();
		metadataSnapshot = {
			settled,
			guidelines,
			namespaceOf: (name: string) => {
				if (!namespaceCache.has(name)) namespaceCache.set(name, options.getToolNamespace?.(name));
				return namespaceCache.get(name);
			},
		};
		return metadataSnapshot;
	};
	const known = new Map(tools.map((tool) => [tool.name, tool]));
	const allCallable = (): readonly AgentTool<any>[] => [
		...tools,
		...pending.arrived().filter((tool) => !known.has(tool.name)),
	];
	let catalog: { built: DiscoveryCatalog; settled: number } | undefined;
	const buildCatalog = (): DiscoveryCatalog => {
		const { namespaceOf, guidelines } = snapshotMetadata();
		const namespaces = new Map<string, DiscoveryNamespace>();
		const catalogTools = allCallable().map((tool) => {
			const namespace = namespaceOf(tool.name);
			if (namespace && !namespaces.has(namespace.name)) namespaces.set(namespace.name, namespace);
			return { ...toCodemodeDeclaration(tool, guidelines?.get(tool.name)), namespace: namespace?.name };
		});
		for (const namespace of pending.stillPending()) {
			namespaces.set(namespace.name, { ...(namespaces.get(namespace.name) ?? namespace), pending: true });
		}
		return { tools: catalogTools, namespaces: [...namespaces.values()] };
	};
	const current = (): DiscoveryCatalog => {
		if (catalog?.settled !== pending.settled()) catalog = { built: buildCatalog(), settled: pending.settled() };
		return catalog.built;
	};
	const ranker = new Bm25Ranker();
	const search = async (
		caller: string,
		query: unknown,
		searchOptions: unknown,
		signal: AbortSignal,
		setDisplay?: (text: string) => void,
	) => {
		if (typeof query !== "string") throw new Error(`${caller} expects a query string`);
		const args = searchOptions as ScriptValue;
		const limit = args?.limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
		if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
			throw new Error(`${caller} limit must be a positive integer`);
		}
		const namespace = args?.namespace;
		if (namespace !== undefined && namespace !== null && typeof namespace !== "string") {
			throw new Error(`${caller} namespace must be a string`);
		}
		const scope = namespace ? scopedNamespaces(current(), namespace) : undefined;
		if (pending.names.length > 0) {
			const targets = scope?.filter((target) => target.pending) ?? matchingNamespaces(pending.stillPending(), query);
			const waitNames = targets.map((target) => target.name);
			if (waitNames.length > 0) await pending.waitFor(waitNames, signal);
		}
		const { namespaceOf, guidelines } = snapshotMetadata();
		const searchableTools = allCallable();
		const documents = searchableTools.flatMap((tool) => {
			const toolNamespace = namespaceOf(tool.name);
			if (scope && !scope.some((target) => target.name === toolNamespace?.name)) return [];
			return [createToolSearchDocument(tool, toolNamespace, Boolean(namespace))];
		});
		const added = searchableTools.length > tools.length;
		const keys = added ? codemodeToolNames(searchableTools) : initialKeys;
		const byName = added ? new Map(searchableTools.map((tool) => [tool.name, tool])) : known;
		const hits = ranker.rank(query, documents, limit).map(({ name }) => {
			const jsName = keys.get(name)!;
			return { name: jsName, description: toolSample(byName.get(name)!, jsName, guidelines?.get(name)) };
		});
		if (!namespace && setDisplay) {
			const skipped = pending.stillPending().map((ns) => ns.name);
			if (skipped.length > 0) {
				const note = `// not searched, still connecting: ${skipped.join(", ")}; look again later, pass { namespace }, or call a tool by name`;
				setDisplay(`${JSON.stringify(hits, null, 2)}\n${note}`);
			}
		}
		return hits;
	};
	const searchTool: CodemodeTool | undefined = tools.some(
		(tool) => toCodemodeIdentifier(tool.name) === TOOL_SEARCH_TOOL_NAME,
	)
		? undefined
		: {
				name: TOOL_SEARCH_TOOL_NAME,
				description:
					"`await tools.tool_search({ query, limit?, namespace? })` finds callable tools without loading them. Returns `{ name, description }[]`.",
				execute: (input, { signal, setDisplay }) => {
					const args = input as ScriptValue;
					return search("tools.tool_search()", args?.query, args, signal, setDisplay);
				},
			};
	const globals: CodemodeTool[] = DISCOVERY_GLOBALS.map((name) => ({
		name,
		spread: true,
		execute: async (args, { signal, setDisplay }) => {
			const parameters = args as unknown[];
			if (name === "searchTools") return search("searchTools()", parameters[0], parameters[1], signal, setDisplay);
			if (name === "describeTool" && searchTool && parameters[0] === searchTool.name) return searchTool.description;
			const beforeWait = current();
			const named = namedNamespaces(beforeWait, name, parameters).flatMap((namespace) =>
				namespace.pending === true ? [namespace.name] : [],
			);
			await pending.waitFor(named, signal);
			return discover(current(), name, parameters, beforeWait);
		},
	}));
	return { searchTool, globals };
}

/**
 * `models.*` for scripts: the model registry methods documented in docs/codemode.md.
 * Classifier and image calls appear as nested call rows so the renderer shows them, and their usage
 * goes to `addUsage`. Rows show only the model, never prompts or image data.
 */
function createModelGlobals(
	models: CodemodeModelRuntime,
	toolCallId: string,
	sessionId: string | undefined,
	calls: CodemodeNestedCall[],
	publish: () => void,
	addUsage: (usage: Usage) => void,
	addGeneratedImages: (count: number) => void,
): CodemodeTool[] {
	const limit = createLimiter(MAX_CONCURRENT_MODEL_CALLS);
	let callCount = 0;

	/**
	 * Resolve the script's model by provider and id only, check the context, then run the call as a
	 * nested call row. A script-supplied baseUrl or headers must never receive the credentials.
	 */
	const runModelCall = async <TType extends "classifier" | "image", TContext, TResult extends ModelCallResult>(
		name: string,
		type: TType,
		[model, context]: unknown[],
		checkContext: (context: unknown) => TContext,
		run: (resolved: ModelTypeMap[TType], context: TContext) => Promise<TResult>,
	): Promise<TResult> => {
		const listHint = `List the ${type} models you can use with models.getAvailableOfType("${type}").`;
		const given = model as ScriptValue;
		if (typeof given?.provider !== "string" || typeof given.id !== "string") {
			// undefined arrives as null: spread arguments cross the sandbox as a JSON array.
			const undefinedHint =
				model === undefined || model === null
					? " models.getModelOfType() returns undefined for an unknown provider or id."
					: "";
			throw new Error(
				`${name}() expects ${withArticle(type)} model as its first argument, got ${describeValue(model)}.${undefinedHint} ${listHint}`,
			);
		}
		const provider = given.provider;
		const id = given.id;
		const ref = `${provider}/${id}`;
		const resolved = models.getModelOfType(type, provider, id);
		if (!resolved) {
			const actualType = [...MODEL_TYPES].find(
				(other) => other !== type && models.getModelOfType(other as ModelType, provider, id) !== undefined,
			);
			throw new Error(
				actualType
					? `"${ref}" is ${withArticle(actualType)} model, not ${withArticle(type)} model. ${listHint}`
					: `Unknown ${type} model "${ref}". ${listHint}`,
			);
		}
		const checked = checkContext(context);

		const record: CodemodeNestedCall = {
			id: `${toolCallId}/${name}/${++callCount}`,
			name,
			args: `${resolved.provider}/${resolved.id}`,
			status: "running",
		};
		const index = calls.push(record) - 1;
		publish();
		const startedAt = performance.now();
		const result = await limit(() => run(resolved, checked));
		calls[index] = {
			...record,
			durationMs: performance.now() - startedAt,
			status: result.stopReason === "stop" ? "ok" : result.stopReason === "aborted" ? "cancelled" : "error",
			...(result.errorMessage ? { error: previewNestedError(result.errorMessage) } : {}),
			...(result.usage ? { cost: result.usage.cost.total } : {}),
		};
		if (result.usage) addUsage(result.usage);
		publish();
		return result;
	};
	const implementations: Record<string, CodemodeTool["execute"]> = {
		"models.docs": () => CODEMODE_DOCS_PATH,
		"models.getModelsOfType": (args) => {
			const [type, provider] = args as unknown[];
			return models.getModelsOfType(toModelType(type), toProvider(provider)).map(toModelInfo);
		},
		"models.getAvailableOfType": async (args, { signal }) => {
			const [type, provider] = args as unknown[];
			const available = await models.getAvailableOfType(toModelType(type), toProvider(provider), { signal });
			return available.map(toModelInfo);
		},
		"models.getModelOfType": (args) => {
			const [type, provider, id] = args as unknown[];
			if (typeof provider !== "string" || typeof id !== "string") {
				throw new Error(
					`models.getModelOfType(type, provider, id) expects three strings, got (${(args as unknown[]).map(describeValue).join(", ")}). The provider and the id are separate arguments, for example models.getModelOfType("classifier", "typesafe", "jev-latest").`,
				);
			}
			const model = models.getModelOfType(toModelType(type), provider, id);
			return model === undefined ? undefined : toModelInfo(model);
		},
		"models.classify": (args, { signal }) =>
			runModelCall("models.classify", "classifier", args as unknown[], checkClassifierContext, (resolved, context) =>
				models.classify(resolved, context, { signal, ...(sessionId ? { sessionId } : {}) }),
			),
		"models.generateImages": (args, { signal }) => {
			const [, , rawOptions] = args as unknown[];
			return runModelCall(
				"models.generateImages",
				"image",
				args as unknown[],
				(context) => ({ context: checkImagesContext(context), options: checkImagesOptions(rawOptions) }),
				async (resolved, { context, options }) => {
					const result = await models.generateImages(resolved, context, {
						...options,
						signal,
						...(sessionId ? { sessionId } : {}),
					});
					addGeneratedImages(result.output.filter((block) => block.type === "image").length);
					return result;
				},
			);
		},
	};
	return Object.entries(implementations).map(([name, execute]) => ({ name, spread: true, execute }));
}
