/**
 * Durable code mode: a tool that runs model-written JavaScript in a QuickJS sandbox, whose script survives a restart.
 *
 * Problem: a script is in-memory VM state. A restart while
 *
 *     const results = await Promise.all(paths.map((path) => tools.read({ path })));
 *
 * waits for the last of 200 reads would lose the script and every read it made.
 *
 * Solution: deterministic replay (`CodemodeSandboxBase.start()` in pi-codemode). The VM only runs when the host hands
 * it a result; given the same start data, clock, seed, and results in the same order, it makes the same calls with
 * the same arguments. The tool is replay-safe: after a restart, `execute()` runs again, starts the script again from
 * the stored start data, and hands it the results it got before, in the order it got them, from a journal written
 * before each delivery. Nested tool calls reattach to their tasks by key (`c<VM call id>`), so they never run twice
 * unless their own replay policy reruns them; their results come from `NestedCallDoc`. Then the script continues live.
 *
 * Documents, scoped to the code mode call's task and gone when it settles:
 * - `pi.codemode.run`: the start data, written once before the VM starts, and the outcome, written once when the call
 *   decides it (with the store writes, in one transaction), so a rerun after that returns it without a VM.
 * - `pi.codemode.journal`: one entry per delivered result, in delivery order: the VM call ID, the clock value, the
 *   calls the VM had issued after processing it (once acknowledged), and a global's outcome, which nothing else stores.
 *
 * Each result's acknowledged call count is recorded with the next journal commit, or at once when the VM has processed
 * everything delivered: a script waiting on a long call is where a restart usually finds it. A sequential script
 * therefore costs one journal commit and one count commit per result, on top of its nested calls' own; that is the
 * price of checking the most common crash point.
 *
 * A call is launched only once the count of calls issued in the drain that made it is committed. So every key an earlier
 * attempt admitted is at most its last recorded count; a replay checks every recorded count, so when it releases its
 * calls it has made every call an earlier attempt could have admitted, and later calls are new.
 *
 * A rerun refuses to replay (no new nested calls; nested calls admitted earlier may still resume on their own and are
 * aborted by the call's cleanup) when this module's version or the VM's fingerprint changed, when the deadline passed,
 * or when the script diverges: it makes another call, or calls in another order, than the journal says. Each ends the
 * call with an error result.
 *
 * The same replay lets a script wait without a process (spec §7.6, "Parking"). A script that waits on nothing but
 * nested calls a gate or the tool itself parked (`checkPark()`) parks too: the VM stops, nothing is decided, and the
 * call waits on those calls' tasks with policy `any`. Their status reaches the call through one watch of `pi.live`
 * (`nested-status.ts`). A wake runs `execute()` again, which replays the script and delivers the calls that ended
 * meanwhile in the order they ended. A script with `timeout_ms` parks beside a deadline task (`deadline.ts`).
 */
import type { Context } from "@earendil-works/chord/context";
import { ownedSlice } from "@earendil-works/chord/delta";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { TextContent } from "@earendil-works/pi-ai";
import { toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import {
	DISCOVERY_GLOBALS,
	type DiscoveryCatalog,
	type DiscoveryGlobal,
	discover,
} from "@earendil-works/pi-codemode/discovery";
import { pendingNamespaceOf } from "@earendil-works/pi-codemode/names";
import type {
	CodemodeHostCall,
	CodemodeNonCallableTool,
	CodemodeOutcome,
	CodemodeResult,
	CodemodeRun,
	CodemodeSandboxBase,
	CodemodeStoreWrites,
} from "@earendil-works/pi-codemode/portable";
import {
	CODEMODE_SOURCE_GRAMMAR,
	CodemodeSourceError,
	type CodemodeSourceOptions,
	parseCodemodeSource,
} from "@earendil-works/pi-codemode/source";
import { MAX_STORE_TOTAL_CHARS } from "@earendil-works/pi-codemode/store-limits";
import { obj, type Static, str } from "@earendil-works/pi-schema";
import { defineDoc } from "../documents.ts";
import { UserEntry } from "../entries.ts";
import type { ExecutionEnv } from "../env/index.ts";
import { errorMessage } from "../errors.ts";
import { effectiveToolExposure } from "../harness/agent.ts";
import { defineExtension, defineTool, hook, section } from "../harness/define.ts";
import { LiveDoc, removeNestedSlots } from "../harness/live.ts";
import { pendingNamespaces } from "../harness/namespaces.ts";
import { NestedCallDoc, nestedToolCall, startNestedCall, ToolTask, type ToolTaskInput } from "../harness/tool.ts";
import type {
	Agent,
	Extension,
	HookApi,
	NestedCallOptions,
	NestedToolExecutionResult,
	ToolDiagnostic,
	ToolExecutionApi,
	ToolExecutionResult,
	ToolHookCall,
	ToolPark,
	ToolRegistration,
	UserInput,
} from "../harness/types.ts";
import { mediaRefsInContent, type PersistedContent } from "../media/content.ts";
import { isMediaBlobRef, type MediaBlobRef, type MediaKind, mediaReader } from "../media/contract.ts";
import { assertSupportedMedia, detectMediaMime, documentFilename } from "../media/mime.ts";
import { sha256Hex } from "../media/sha256.ts";
import { defineTask } from "../tasks.ts";
import { TOOL_SEARCH_TOOL_NAME } from "../tool-search/tool-search.ts";
import { fromBase64, type ImageProcessor } from "../tools/image-processor.ts";
import { readStructuredOutputSchema } from "../tools/read-output.ts";
import type { JsonObject, NextTaskState, Task, TaskId, TaskOptions, TaskRuntime } from "../types.ts";
import { CodemodeDeadlineTask, DEADLINE_KEY, disarmDeadline } from "./deadline.ts";
import {
	CODEMODE_TOOL_NAME,
	codemodeDescription,
	codemodeSection,
	DEFAULT_CODEMODE_INLINE_BUDGET,
	discoveryCatalog,
	isSearchIdentifier,
	sampleOf,
} from "./describe.ts";
import {
	CATALOG_GLOBALS,
	CODEMODE_INTERNAL_PREFIX,
	type CodemodeModelCatalog,
	catalogCall,
	createModelTools,
	GENERATE_IMAGES_TOOL,
	MAX_CONCURRENT_MODEL_CALLS,
	MODEL_CALLS,
} from "./models.ts";
import { NestedStatusWatch, parkedStatus } from "./nested-status.ts";
import {
	type CodemodeAttachment,
	type CodemodeAttachmentHandle,
	type CodemodeAttachmentRecord,
	type CodemodeAttachmentSummary,
	DEFAULT_MAX_OUTPUT_TOKENS,
	formatResult,
	type OutputFile,
	prepareCodemodeImageField,
} from "./output.ts";

export type { CodemodeAttachment, CodemodeAttachmentHandle, CodemodeAttachmentRecord, CodemodeAttachmentSummary };
export { CODEMODE_TOOL_NAME };

/**
 * Bump for changes that affect replaying a recorded run, such as interpreting results or start data differently.
 * New globals, such as `models.docs`, do not affect replay: a run starts the VM with its saved list of globals.
 */
export const CODEMODE_MODULE_VERSION = 7;

export const CODEMODE_BACKGROUND_TASK_NAME = "pi.codemode.background";

const REPAIR_PREFIX = "// @repair:";

/**
 * One tool as the script sees it: `tools.<jsName>`. `hidden`: an internal tool of this extension (`pi.codemode.*`),
 * which scripts reach only through a global such as `models.classify()`; never in `tools`, `ALL_TOOLS`, or tool search.
 */
type DeclaredTool = { name: string; jsName: string; description: string; hidden?: true };

/** What a call starts with; a rerun starts the VM from exactly this. */
type Start = {
	version: number;
	startedAt: number;
	seed: number;
	/** The VM's fingerprint, recorded by the first run before any call is admitted. */
	fingerprint?: string;
	/** `startedAt + timeout_ms` when the script set one. */
	deadline?: number;
	tools: DeclaredTool[];
	/** Known but unavailable sandbox tools; a replay gives the same error even if the agent's tools changed. */
	nonCallable?: Pick<CodemodeNonCallableTool, "name" | "reason">[];
	/** Namespaces whose tools may still arrive (`ToolNamespace.pending`): the script calls their tools by name. */
	pendingNamespaces: string[];
	globals: { name: string; spread: boolean }[];
	/** `max_output_tokens` of the script's options line, or the default. */
	maxOutputTokens: number;
	/** Per-run random nonce used to mint deterministic yet unguessable attachment handles across replays. */
	attachmentNonce?: string;
	store: Record<string, JsonValue>;
};

type StoredSourceOptions = {
	maxOutputTokens?: number;
	timeoutMs?: number;
	background?: boolean;
};

function toStoredSourceOptions(options: CodemodeSourceOptions): StoredSourceOptions {
	return {
		...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
		...(options.background === undefined ? {} : { background: options.background }),
	};
}

type RunState = {
	start?: Start;
	/** Resolved script after claiming a `// @repair:` record, so reruns do not re-claim the deleted record. */
	repaired?: { code: string; options: StoredSourceOptions };
	/** Directory of the result's files (the full output, images), created once: a rerun writes the same files again. */
	outputDir?: string;
	/** The outcome, decided once. */
	result?: JsonObject;
	/** Opaque host-issued attachment handles scoped to this run (blob refs only, never raw base64). */
	attachments?: Record<CodemodeAttachmentHandle, CodemodeAttachmentRecord>;
};

/** Latest parse-error repair record for a conversation (`// @repair:`). */
export type CodemodeRepairRecord = {
	id?: string;
	code?: string;
	options?: StoredSourceOptions;
	/** True when `code` is raw input that failed `@options` parsing and needs `parseCodemodeSource` after repair. */
	raw?: true;
};

export const CodemodeRepairDoc = defineDoc<CodemodeRepairRecord>({
	kind: "pi.codemode.repair",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

export const CodemodeRunDoc = defineDoc<RunState>({
	kind: "pi.codemode.run",
	version: 2,
	scope: "task",
	initial: () => ({ attachments: {} }),
	migrate: (value) => ({
		...value,
		attachments: (value as Partial<RunState>).attachments ?? {},
	}),
	// The document retires with its task.
	checkpointWhen: () => false,
});

type JournalEntry = {
	/** The VM's call ID. Its result is the entry's position + 1 (`seq`). */
	id: number;
	/** The VM clock while it processes this result. */
	at: number;
	/** Calls the VM had issued after processing this result; absent until acknowledged. */
	issuedAfter?: number;
	/** A global's call and outcome; a tool's result is its nested call's. */
	global?: { name: string; args?: JsonValue; outcome: JsonObject };
};

type JournalState = {
	entries: JournalEntry[];
	/** Calls the VM had issued after the script's first run, before any result; absent until acknowledged. */
	firstIssued?: number;
};

export const CodemodeJournalDoc = defineDoc<JournalState>({
	kind: "pi.codemode.journal",
	version: 1,
	scope: "task",
	initial: () => ({ entries: [] }),
	// The document retires with its task.
	checkpointWhen: () => false,
});

/**
 * What scripts keep with `store()` and read with `load()`, per conversation. Rewindable and copied as of the fork
 * point, so a fork sees the values as they were when its entry was committed.
 */
export const CodemodeStoreDoc = defineDoc<{ values: Record<string, JsonValue> }>({
	kind: "pi.codemode.store",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ values: {} }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** One tool call a script made, as the code mode call's details show it. */
export type CodemodeNestedCall = {
	/** The VM's number for the call; its nested call ID is `<callId>/c<id>`. */
	id: number;
	name: string;
	/** Compact JSON of the arguments, cut for display. */
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	/** Error text, cut for display. */
	error?: string;
	/**
	 * What the call acted on (`NestedToolExecutionResult.subject`, from `ToolRegistration.subject()`: a file tool's
	 * `{ path }`), kept whole where `args` is cut; absent when its result has none (see there) and for a call without a
	 * result (`cancelled`).
	 */
	subject?: JsonObject;
};

/**
 * The code mode call's details, in its result: its tool calls in the order it made them, with their status. Calls to
 * globals are not listed. While the script runs, UIs show its nested calls from `pi.live.nestedTools`, so the list is
 * written once, with the result.
 */
export type CodemodeToolDetails = {
	calls: CodemodeNestedCall[];
	/** Set on the receipt of a background script: the background task ID whose completion delivers the result. */
	background?: { runId: string };
	/** Temp file with the complete text output, when the output was cut to its token budget. */
	fullOutputPath?: string;
	/** Temp file with only the text omitted between the displayed start and end. */
	omittedOutputPath?: string;
	/** Deferred media attachments resolved from host-issued handles into this result. */
	attachments?: CodemodeAttachmentSummary[];
};

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
const MAX_TRUNCATION_EXAMPLES = 5;
const MAX_TRUNCATION_MESSAGE_CHARS = 2048;

function cut(text: string, max: number): string {
	// A copy: the row outlives the arguments or error text it previews.
	return text.length > max ? `${ownedSlice(text, 0, max - 3)}...` : text;
}

/** A function scripts call as a top-level global; its result is journaled. */
export type CodemodeGlobal = {
	readonly name: string;
	readonly spread?: boolean;
	execute(args: unknown, api: ToolExecutionApi, context: Context): Promise<JsonValue | undefined>;
};

const codemodeSchema = obj({ code: str({ description: "Raw JavaScript source." }) }, { open: true });

export type CodemodeToolInput = Static<typeof codemodeSchema>;

export type CodemodeToolOptions = {
	/** Runs the scripts: `CodemodeSandbox` on Node, `RemoteCodemodeSandbox` on Cloudflare. */
	readonly sandbox: CodemodeSandboxBase;
	/** Estimated tokens the tool declarations in the `codemode` section may use. Default 0: namespaces and names only. */
	readonly inlineBudget?: number;
	/**
	 * Give scripts `models.*`: the model catalog, classifiers, and image generation. Default true. A function
	 * is read when describing codemode and when each new script starts; replays keep the original globals.
	 */
	readonly models?: boolean | (() => boolean);
	/** Typed models resolved through the host rather than preloaded in the harness's `Models`. */
	readonly modelCatalog?: () => CodemodeModelCatalog | undefined;
	/**
	 * The token budget of a script's output when its options line sets no `max_output_tokens`; default
	 * `DEFAULT_MAX_OUTPUT_TOKENS`. Read when a script starts (a getter may change it between scripts); a rerun keeps the
	 * budget its script started with.
	 */
	readonly maxOutputTokens?: number;
	/** Optional image processor used to verify/decode `show()` image fields; falls back to portable header validation. */
	readonly images?: ImageProcessor;
	/** @internal Host functions scripts call as globals. */
	readonly globals?: readonly CodemodeGlobal[];
};

/** Outputs bounded by the script's own token budget; the Harness's limits only stop a runaway. */
const OUTPUT_LIMITS = { maxBytes: 4 * 1024 * 1024, maxLines: 100_000 } as const;

const SEARCH_GLOBAL = `tools.${TOOL_SEARCH_TOOL_NAME}`;
const SAVE_OUTPUT_GLOBAL = "saveOutput";
const MEDIA_EXTENSIONS: Readonly<Record<string, string>> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/bmp": ".bmp",
	"audio/wav": ".wav",
	"audio/mpeg": ".mp3",
	"audio/ogg": ".ogg",
	"audio/flac": ".flac",
	"audio/mp4": ".m4a",
	"audio/webm": ".webm",
	"audio/aac": ".aac",
	"audio/aiff": ".aiff",
	"video/mp4": ".mp4",
	"video/webm": ".webm",
	"video/quicktime": ".mov",
	"video/3gpp": ".3gp",
	"video/x-m4v": ".m4v",
	"video/x-matroska": ".mkv",
	"application/pdf": ".pdf",
	"application/zip": ".zip",
	"application/epub+zip": ".epub",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
	"application/vnd.oasis.opendocument.text": ".odt",
	"application/vnd.oasis.opendocument.spreadsheet": ".ods",
	"application/vnd.oasis.opendocument.presentation": ".odp",
};
const SEARCH_TOOL = {
	name: TOOL_SEARCH_TOOL_NAME,
	jsName: TOOL_SEARCH_TOOL_NAME,
	description:
		"`await tools.tool_search({ query, limit?, namespace? })` finds callable tools without loading them. Returns `{ name, description }[]`.",
};

function modelsEnabled(models: CodemodeToolOptions["models"]): boolean {
	return typeof models === "function" ? models() : models !== false;
}

/** Adapt the nested tool call to the shared search global without changing its journal identity. */
function searchFromScript(catalog: DiscoveryCatalog, input: unknown): unknown {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		throw new Error("tools.tool_search() expects an object with a query string");
	}
	const { query, limit, namespace } = input as Record<string, unknown>;
	try {
		return discover(catalog, "searchTools", [query, { limit, namespace }]);
	} catch (error) {
		throw new Error(errorMessage(error).replace(/^searchTools\(\)/, "tools.tool_search()"));
	}
}

/** The code mode tool. Scripts call the conversation's callable tools as `tools.<name>(args)`. */
export function createCodemodeTool(options: CodemodeToolOptions): ToolRegistration<typeof codemodeSchema> {
	return defineTool({
		name: CODEMODE_TOOL_NAME,
		get description() {
			return codemodeDescription(modelsEnabled(options.models));
		},
		parameters: codemodeSchema,
		outputLimits: OUTPUT_LIMITS,
		// Capable models write the script as raw text instead of a JSON-escaped string; pi-ai applies it only for them.
		constrainedSampling: { type: "grammar", variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
		callers: ["model"],
		replay: "safe",
		execute: (args, api, context) => new CodemodeCall(options, api, context).execute(args.code),
	});
}

/**
 * The `codemode` extension: the code mode tool, the `codemode` prompt section listing the tools scripts can call, and
 * a hint on the model's direct calls of those tools (`scriptOnlyHint`).
 */
export function createCodemodeExtension(options: CodemodeToolOptions): Extension {
	return defineExtension({
		name: "codemode",
		tools: [createCodemodeTool(options), ...(options.models === false ? [] : createModelTools(options.modelCatalog))],
		// The timer of a parked script with `timeout_ms`, plus background script execution (`// @options: {"background": true}`).
		tasks: [CodemodeDeadlineTask, createCodemodeBackgroundTask(options)],
		hooks: [hook(ToolTask, { afterTool: scriptOnlyHint })],
		sections: [
			section("codemode", (input) => {
				// Deferred tools are found with `api()`, also once `tool_search` offered them, so loading one leaves the
				// section as it was; the tools the model is offered it knows already, but for what they resolve to in scripts.
				const callable = input.agent.callable.filter(
					(tool) =>
						!isSearchIdentifier(tool.name) &&
						!tool.name.startsWith(CODEMODE_INTERNAL_PREFIX) &&
						effectiveToolExposure(tool) !== "deferred",
				);
				const offered = callable.filter((tool) =>
					input.agent.tools.some((candidate) => candidate.name === tool.name),
				);
				return codemodeSection(
					callable.filter((tool) => !offered.includes(tool)),
					input.agent.extensions,
					options.inlineBudget ?? DEFAULT_CODEMODE_INLINE_BUDGET,
					offered,
				);
			}),
		],
	});
}

/**
 * A model-issued call of a tool only scripts may call fails `tool_unavailable` with the bare "Tool X is not
 * available": models call such tools directly, since the `codemode` section names them, and without saying where the
 * tool is the model retries blind. Its diagnostic says to call it from a script, while the model is offered code mode
 * and not the tool (a tool installed during the run is offered by the next request).
 */
async function scriptOnlyHint(
	call: ToolHookCall,
	result: ToolExecutionResult,
	api: HookApi,
	context: Context,
): Promise<ToolExecutionResult | undefined> {
	// Every result passes here: the agent is read only for a direct call that failed to resolve.
	if (call.parent !== undefined || call.name.startsWith(CODEMODE_INTERNAL_PREFIX)) return undefined;
	const diagnostics = result.diagnostics ?? [];
	// A result rebuilt from the call's slot ends with the Harness's own diagnostic.
	const index = diagnostics.findLastIndex((diagnostic) => diagnostic.code === "tool_unavailable");
	if (index === -1) return undefined;
	// In an abort handler the agent may not resolve, as `toolForLimits` knows; the result then stays as it is.
	const agent = await api.agent(context).catch(() => undefined);
	if (
		agent === undefined ||
		!agent.tools.some((tool) => tool.name === CODEMODE_TOOL_NAME) ||
		agent.tools.some((tool) => tool.name === call.name) ||
		!agent.callable.some((tool) => tool.name === call.name)
	) {
		return undefined;
	}
	const message = `Tool ${call.name} is not available as a direct tool call: call it from a ${CODEMODE_TOOL_NAME} script, as \`await tools.${toCodemodeIdentifier(call.name)}(args)\``;
	return { ...result, diagnostics: diagnostics.with(index, { ...diagnostics[index]!, message }) };
}

/**
 * What a script gets for a nested call, as in the coding agent. A tool with a schema resolves with its value, also on
 * an error result that carries one (`bash`'s `{ output, exitCode }` for a nonzero exit); a schema-less tool
 * resolves with its text output, images left out, as its declaration says. Any other error rejects, with its text: a
 * schema-less tool's output, else its error diagnostics.
 */
function outcomeOf(name: string, structured: boolean, result: NestedToolExecutionResult): CodemodeOutcome {
	const value = structured ? result.structuredOutput : textOf(result.structuredOutput);
	if (!result.isError || (structured && value !== undefined)) {
		if (typeof value === "string") {
			const shownBase = structured && result.output !== undefined ? result.output : value;
			const notices = result.diagnostics
				.filter((d) => d.severity === "info" || d.severity === "warn")
				.map((d) => `[${d.message}]`);
			const display =
				notices.length === 0
					? shownBase
					: shownBase === ""
						? notices.join("\n")
						: `${shownBase}\n\n${notices.join("\n")}`;
			if (display !== value) {
				return { ok: true, value, display };
			}
		}
		return { ok: true, value };
	}
	const message = structured ? "" : (value as string);
	const diagnostics = result.diagnostics
		.filter((diagnostic) => diagnostic.severity === "error")
		.map((diagnostic) => diagnostic.message)
		.join("\n");
	return {
		ok: false,
		message: message || diagnostics || `Tool ${name} failed`,
		...(value === undefined ? {} : { properties: { structuredOutput: value } }),
	};
}

function repairHint(id = "ID from parse error"): string {
	return `To retry with one exact, unique replacement, send only this line to codemode:\n${REPAIR_PREFIX} {"id":"${id}","oldText":"unique text","newText":"replacement"}`;
}

function parseRepairDirective(input: string): { id: string; oldText: string; newText: string } | undefined {
	const line = input.trim();
	if (!line.startsWith(REPAIR_PREFIX) || /[\r\n]/.test(line)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line.slice(REPAIR_PREFIX.length));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const { id, oldText, newText } = parsed as Record<string, unknown>;
	if (typeof id !== "string" || typeof oldText !== "string" || typeof newText !== "string") return undefined;
	return { id, oldText, newText };
}

type CodemodeBackgroundInput = {
	readonly code: string;
	readonly options: StoredSourceOptions;
	readonly toolCallId: string;
};
type CodemodeBackgroundCheckpoint = { phase: "run" } | { phase: "parked" };
type CodemodeBackgroundResult = { readonly ok: boolean };
type BackgroundRuntime = TaskRuntime<
	CodemodeBackgroundInput,
	CodemodeBackgroundCheckpoint,
	CodemodeBackgroundResult,
	object
>;

function createCodemodeBackgroundTask(
	options: CodemodeToolOptions,
): Task<CodemodeBackgroundInput, CodemodeBackgroundCheckpoint, CodemodeBackgroundResult, object> {
	const runScript = async (
		task: { readonly input: CodemodeBackgroundInput },
		runtime: BackgroundRuntime,
		context: Context,
	): Promise<void> => {
		const bgApi = await createBackgroundToolApi(runtime, task.input.toolCallId, context);
		const outcome = await new CodemodeCall(options, bgApi, context).executeParsed(
			task.input.code,
			task.input.options,
		);
		if ("kind" in outcome && outcome.kind === "wait") {
			await runtime.commit(
				() => ({
					status: "waiting",
					checkpoint: { phase: "parked" },
					on: outcome.on,
					policy: outcome.policy,
				}),
				context,
			);
			return;
		}
		const settled = outcome as ToolExecutionResult;
		const nestedIds = (await runtime.ownedTasks(context))
			.filter(
				(record) => record.kind === ToolTask.definition.name && (record.input as ToolTaskInput).kind === "nested",
			)
			.map((record) => record.id);
		await Promise.all(nestedIds.map((id) => runtime.abortOwned(id, context)));
		const content = backgroundCompletionContent(runtime.taskId, settled);
		const conversation = await runtime.conversation(runtime.conversationId, context);
		await runtime.commit(
			async (tx): Promise<NextTaskState<CodemodeBackgroundCheckpoint, CodemodeBackgroundResult>> => {
				if (conversation !== undefined) {
					await conversation.admit(tx, {
						type: "input",
						content,
						entry: { kind: UserEntry.kind, origin: { kind: "job", name: "codemode" } },
						whenBusy: "steer",
						requestId: `codemode-bg:${runtime.taskId}`,
					});
				}
				const live = await tx.doc(LiveDoc, runtime.conversationId);
				removeNestedSlots(live, runtime.taskId);
				return {
					status: "terminal",
					outcome: { status: "completed", result: { ok: settled.isError !== true } },
				};
			},
			context,
		);
	};

	return defineTask<CodemodeBackgroundInput, CodemodeBackgroundCheckpoint, CodemodeBackgroundResult>({
		name: CODEMODE_BACKGROUND_TASK_NAME,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: runScript,
			parked: runScript,
		},
		abort: async (_task, runtime, context) => {
			const nestedIds = (await runtime.ownedTasks(context))
				.filter(
					(record) =>
						record.kind === ToolTask.definition.name && (record.input as ToolTaskInput).kind === "nested",
				)
				.map((record) => record.id);
			await Promise.all(nestedIds.map((id) => runtime.abortOwned(id, context)));
			await runtime.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, runtime.conversationId);
				removeNestedSlots(live, runtime.taskId);
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
		},
	});
}

function backgroundCompletionContent(taskId: TaskId, result: ToolExecutionResult): UserInput {
	const header: TextContent = {
		type: "text",
		text: `Background codemode script ${taskId} ${result.isError ? "failed" : "completed"}:`,
	};
	const items: PersistedContent[] = [header, ...(result.output ?? [])];
	const diagnostics = result.diagnostics ?? [];
	if (diagnostics.length > 0) {
		items.push({
			type: "text",
			text: diagnostics.map((diagnostic) => `[${diagnostic.severity}] ${diagnostic.message}`).join("\n"),
		});
	}
	return items;
}

async function createBackgroundToolApi(
	runtime: BackgroundRuntime,
	toolCallId: string,
	context: Context,
): Promise<ToolExecutionApi> {
	const env = await runtime.env(context);
	const api: ToolExecutionApi = {
		taskId: runtime.taskId,
		media: runtime.media,
		images: runtime.images,
		policy: (await runtime.agent(context)).policy,
		conversationId: runtime.conversationId,
		callId: toolCallId,
		caller: "model",
		wake: undefined,
		checkpoint: undefined,
		registry: runtime.registry,
		agent: runtime.agent,
		get models() {
			return runtime.models;
		},
		get env() {
			return env;
		},
		now: () => runtime.now(),
		output: () => {},
		outputWindow: undefined,
		retainedOutput: () => ({
			text: "",
			truncated: false,
			droppedBytes: 0,
			droppedLines: 0,
			totalBytes: 0,
			totalLines: 0,
			outputBytes: 0,
			outputLines: 0,
			lastLinePartial: false,
			firstLineBytes: 0,
		}),
		diagnostic: () => {},
		details: async () => {},
		commit: async (change, commitContext, commitOptions) => {
			let result: Awaited<ReturnType<typeof change>> | undefined;
			await runtime.commit(
				async (tx) => {
					result = await change(tx);
					return undefined;
				},
				commitContext,
				commitOptions,
			);
			return result as Awaited<ReturnType<typeof change>>;
		},
		memo: runtime.memo,
		readSignal: runtime.readSignal,
		createTask: async <I, S extends { phase: string }, R, H extends object>(
			task: Task<I, S, R, H>,
			taskInput: I,
			{ key, ...taskOptions }: Omit<TaskOptions, "conversationId"> & { readonly key?: string },
			taskContext: Context,
		): Promise<TaskId<R>> => {
			let id: TaskId<R> | undefined;
			await runtime.commit(async (tx) => {
				if (key === undefined) {
					id = await tx.createTask(task, taskInput, taskOptions);
					return undefined;
				}
				const member = await tx.doc(NestedCallDoc, runtime.taskId, key, null);
				if (member.taskId !== undefined) {
					id = member.taskId as TaskId<R>;
					return undefined;
				}
				id = await tx.createTask(task, taskInput, taskOptions);
				member.kind = "task";
				member.taskId = id;
				return undefined;
			}, taskContext);
			return id!;
		},
		getTask: runtime.getTask,
		waitForTask: runtime.waitForTask,
		conversation: runtime.conversation,
		snapshot: runtime.snapshot,
		snapshotAsOf: runtime.snapshotAsOf,
		watchDoc: runtime.watchDoc,
		executeTool: (async (
			name: string,
			toolArgs: JsonObject,
			callContext: Context,
			callOptions: NestedCallOptions & {
				readonly key: string;
				readonly wait?: boolean;
			},
		) => {
			const { key } = callOptions;
			const id = await startNestedCall(
				runtime,
				toolCallId,
				name,
				toolArgs,
				{
					key,
					progress: callOptions.progress,
					namespace: callOptions.namespace,
					abandonOnRestart: false,
				},
				callContext,
			);
			const nested = nestedToolCall(runtime, id, key, name);
			return callOptions.wait === false ? nested : nested.result(callContext);
		}) as ToolExecutionApi["executeTool"],
	};
	return api;
}

/** The text of a schema-less tool's collapsed output: a string, one image, or an array of text and image blocks. */
function textOf(value: JsonValue | undefined): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value.flatMap((item) => (isText(item) ? [item.text] : [])).join("\n");
}

function isText(item: unknown): item is TextContent {
	return typeof item === "object" && item !== null && (item as TextContent).type === "text";
}

function errorResult(message: string): ToolExecutionResult {
	return { output: [{ type: "text", text: message }], isError: true };
}

/** Recheck the live store before publishing any writes: other scripts may have finished since this one started. */
function applyStoreWrites(current: Record<string, JsonValue>, writes: CodemodeStoreWrites): string | undefined {
	const deleted = new Set(writes.delete);
	const sizes = Object.entries(current).map(([key, value]) => ({
		key,
		size: key.length + JSON.stringify(value).length,
	}));
	let used = 0;
	let retained = 0;
	for (const { key, size } of sizes) {
		used += size;
		if (!deleted.has(key) && !Object.hasOwn(writes.set, key)) retained += size;
	}
	const entries = Object.entries(writes.set);
	let write = 0;
	for (const [key, value] of entries) {
		try {
			const json = JSON.stringify(value);
			if (json === undefined) return `store(${JSON.stringify(key.slice(0, 100))}) value is not JSON-serializable.`;
			write += key.length + json.length;
		} catch (error) {
			return `store(${JSON.stringify(key.slice(0, 100))}) value could not be serialized (${errorMessage(error)}). Flatten deeply nested values before storing.`;
		}
	}
	const next = retained + write;
	if (next > MAX_STORE_TOTAL_CHARS) {
		const largest = sizes
			.sort((a, b) => b.size - a.size)
			.slice(0, 10)
			.map(({ key, size }) => `${JSON.stringify(key.slice(0, 100))}: ${size}`)
			.join(", ");
		return `store is full: ${used}/${MAX_STORE_TOTAL_CHARS} UTF-16 code units used; write: ${write}; would use: ${next}. Largest keys (key + JSON): ${largest}. Delete keys with store(key, undefined).`;
	}
	for (const key of deleted) delete current[key];
	for (const [key, value] of entries) current[key] = value as JsonValue;
	return undefined;
}

/** Explain only tools known to this agent, using its resolved registration before extension defaults. */
function nonCallableTools(agent: Agent): CodemodeNonCallableTool[] {
	const known = new Map<string, ToolRegistration>();
	for (const ext of agent.extensions) for (const tool of ext.tools ?? []) known.set(tool.name, tool);
	const offered = new Set(agent.tools.map((tool) => tool.name));
	for (const tool of [...agent.tools, ...agent.deferred]) known.set(tool.name, tool);
	for (const tool of agent.callable) known.delete(tool.name);
	const nonCallable: CodemodeNonCallableTool[] = [];
	for (const tool of known.values()) {
		const exposure = effectiveToolExposure(tool);
		if (isSearchIdentifier(tool.name) || tool.name.startsWith(CODEMODE_INTERNAL_PREFIX) || exposure === "hidden") {
			continue;
		}
		const modelOnly =
			offered.has(tool.name) &&
			(exposure === "model-only" || (tool.callers !== undefined && !tool.callers.includes("tools")));
		nonCallable.push({ name: tool.name, reason: modelOnly ? "model-only" : "inactive" });
	}
	return nonCallable;
}

/** One execution of the code mode tool: a first run, or a rerun after a restart that replays the journal. */
class CodemodeCall {
	private readonly options: CodemodeToolOptions;
	private readonly api: ToolExecutionApi;
	private readonly context: Context;
	private readonly controller = new AbortController();
	private run!: CodemodeRun;
	private start!: Start;
	/** The journal as this attempt found it; replay delivers exactly these. */
	private replayed: JournalEntry[] = [];
	/** Entries in the journal, replayed and live; the next delivery is `length + 1`. */
	private journalLength = 0;
	/** Replayed entries delivered so far. */
	private nextReplayed = 0;
	private replaying = false;
	/** Whether an earlier attempt ran this call: its nested call keys may already exist. */
	private rerun = false;
	/** Whether live calls may launch; before, they are held (see `release()`). */
	private released = false;
	/** The count an earlier attempt recorded after the script's first run. */
	private firstIssued: number | undefined;
	/** The highest issued count known to be committed: calls up to it may launch. */
	private durableIssued = 0;
	/** Live calls waiting for their issued count to be committed. */
	private waiting: CodemodeHostCall[] = [];
	/** Journal index of each replayed call ID. */
	private replayIndex = new Map<number, number>();
	/** Calls the VM issued so far; its call IDs are 1, 2, ... */
	private issued = 0;
	/** Replay: results of journaled calls, ready to deliver in journal order. */
	private readonly ready = new Map<number, CodemodeOutcome>();
	/** Replay: calls the journal does not have, admitted once replay is done. */
	private held: CodemodeHostCall[] = [];
	/** Live: finished calls waiting for their journal commit. */
	private queue: { id: number; at: number; outcome: CodemodeOutcome; global?: JournalEntry["global"] }[] = [];
	/** Acknowledged counts to record, by result number (0: the script's first run). */
	private readonly acks = new Map<number, number>();
	private committing = false;
	/** Set once the call decided an outcome other than the script's own (divergence, mismatch) or failed. */
	private ended: ToolExecutionResult | undefined;
	private failure: unknown;
	/** `models.classify()`/`generateImages()` calls in flight, and those waiting for a slot. */
	private modelCalls = 0;
	private readonly modelWaiters: (() => void)[] = [];
	/** Images `models.generateImages()` returned, to notice a script that never shows them. */
	private generatedImages = 0;
	/** The script's tool calls for `details`, by VM call ID. */
	private readonly rows = new Map<number, CodemodeNestedCall>();
	/** Only the first few truncated calls in call order, even if they finish (or replay) in another order. */
	private readonly truncations: { id: number; message: string }[] = [];
	private truncatedCalls = 0;
	/** Resolves once the VM's fingerprint is checked or recorded; nothing is delivered or admitted before. */
	private gate!: Promise<void>;
	private openGate!: () => void;
	/** Live tool calls whose result the script has not got yet, admitted under their keys: VM call ID to task. */
	private readonly outstanding = new Map<number, TaskId>();
	/** The VM's last report that it waits: having processed result `seq`, it had issued `issued` calls. */
	private idle: { seq: number; issued: number } | undefined;
	/**
	 * The park, once the call decided to park (the first decision wins). Deciding stops the VM, so the run is finished
	 * (`stopped`): nothing launches, journals, or delivers after, and the waits for nested results end with the
	 * invocation; the next attempt reads those results by key.
	 */
	private parked: Extract<ToolPark, { kind: "wait" }> | undefined;
	/** The nested calls' slot statuses, and a call when one may have parked; armed at the first script that could park. */
	private readonly statuses: NestedStatusWatch;
	/**
	 * The calls of `outstanding` not seen parked since they were admitted, in call order: a check reads from the first,
	 * which kept the last one from parking, and stops at the first not parked, so each call is read about once.
	 */
	private readonly unverified = new Set<number>();
	/** Whether this attempt may park: a timed script only with a live deadline timer to wake it (`deadline.ts`). */
	private parkable = true;
	/** The deadline task an earlier park of this call created; a commit that decides the outcome disarms it. */
	private deadline: TaskId | undefined;
	/** Host-issued attachment handles scoped to this run, loaded from and persisted to `CodemodeRunDoc.attachments`. */
	private readonly attachments = new Map<CodemodeAttachmentHandle, CodemodeAttachmentRecord>();
	/** Only the built-in read tool can receive a resolved storage reference. */
	private readTool: string | undefined;
	/** Newly issued attachment records waiting to be persisted in `CodemodeRunDoc.attachments`. */
	private readonly pendingAttachments = new Map<CodemodeAttachmentHandle, CodemodeAttachmentRecord>();
	/** The parsed script body and options, retained to store a `CodemodeRepairDoc` on VM parse failure. */
	private scriptCode = "";
	private scriptOptions: CodemodeSourceOptions = {};

	constructor(options: CodemodeToolOptions, api: ToolExecutionApi, context: Context) {
		this.options = options;
		this.api = api;
		this.context = context;
		this.statuses = new NestedStatusWatch(api, () => this.checkPark());
		this.gate = new Promise((resolve) => {
			this.openGate = resolve;
		});
	}

	async execute(source: string): Promise<ToolExecutionResult | ToolPark> {
		try {
			return await this.attempt(source);
		} finally {
			await this.statuses.stop();
		}
	}

	async executeParsed(code: string, sourceOptions: CodemodeSourceOptions): Promise<ToolExecutionResult | ToolPark> {
		try {
			return await this.runParsed(code, sourceOptions);
		} finally {
			await this.statuses.stop();
		}
	}

	private async attempt(source: string): Promise<ToolExecutionResult | ToolPark> {
		const { api, context } = this;
		// Check whether this task already settled or already claimed a `// @repair:` record before a restart.
		const prior = await api.snapshot(CodemodeRunDoc, api.taskId, context);
		if (prior?.result !== undefined) {
			return copyJson(prior.result as JsonValue) as ToolExecutionResult;
		}
		let code: string;
		let sourceOptions: CodemodeSourceOptions;
		if (prior?.repaired !== undefined) {
			code = prior.repaired.code;
			sourceOptions = prior.repaired.options;
		} else if (source.trimStart().startsWith(REPAIR_PREFIX)) {
			const directive = parseRepairDirective(source);
			if (directive === undefined) {
				return { output: [{ type: "text", text: repairHint() }], isError: true, details: { calls: [] } };
			}
			const claimed = await this.claimRepair(directive);
			if (claimed.kind === "done") return claimed.result;
			code = claimed.code;
			sourceOptions = claimed.options;
		} else {
			try {
				const parsed = parseCodemodeSource(source, { background: true });
				code = parsed.code;
				sourceOptions = parsed.options;
			} catch (error) {
				if (!(error instanceof CodemodeSourceError)) throw error;
				return this.recordSourceParseError(source, error.message);
			}
		}

		if (sourceOptions.background === true) {
			return this.startBackground(code, sourceOptions);
		}
		return this.runParsed(code, sourceOptions);
	}

	private async recordSourceParseError(source: string, message: string): Promise<ToolExecutionResult> {
		if (source.trim() === "") {
			return { output: [{ type: "text", text: message }], isError: true, details: { calls: [] } };
		}
		const id = crypto.randomUUID().slice(0, 8);
		const text = `${message}\nNothing ran. ${repairHint(id)}`;
		const result: ToolExecutionResult = {
			output: [{ type: "text", text }],
			isError: true,
			details: { calls: [] },
		};
		return this.api.commit(async (tx) => {
			const run = await tx.doc(CodemodeRunDoc, this.api.taskId);
			if (run.result !== undefined) return copyJson(run.result as JsonValue) as ToolExecutionResult;
			const repair = await tx.doc(CodemodeRepairDoc, this.api.conversationId);
			repair.id = id;
			repair.code = source;
			delete repair.options;
			repair.raw = true;
			run.result = copyJson(result as unknown as JsonValue, { omitUndefinedProperties: true }) as JsonObject;
			return result;
		}, this.context);
	}

	private async claimRepair(directive: {
		id: string;
		oldText: string;
		newText: string;
	}): Promise<
		{ kind: "done"; result: ToolExecutionResult } | { kind: "ok"; code: string; options: CodemodeSourceOptions }
	> {
		const { api, context } = this;
		return api.commit(async (tx) => {
			const run = await tx.doc(CodemodeRunDoc, api.taskId);
			if (run.result !== undefined) {
				return { kind: "done", result: copyJson(run.result as JsonValue) as ToolExecutionResult };
			}
			if (run.repaired !== undefined) {
				return {
					kind: "ok",
					code: run.repaired.code,
					options: copyJson(run.repaired.options as unknown as JsonValue) as unknown as CodemodeSourceOptions,
				};
			}
			const repair = await tx.doc(CodemodeRepairDoc, api.conversationId);
			if (repair.id !== directive.id || repair.code === undefined) {
				return {
					kind: "done",
					result: {
						output: [
							{
								type: "text",
								text: "Unknown or expired repair ID on this branch. Use the latest parse error's ID or send the full corrected script.",
							},
						],
						isError: true,
						details: { calls: [] },
					},
				};
			}
			const storedCode = repair.code;
			const index = storedCode.indexOf(directive.oldText);
			if (directive.oldText === "" || index < 0 || storedCode.indexOf(directive.oldText, index + 1) !== -1) {
				return {
					kind: "done",
					result: {
						output: [
							{
								type: "text",
								text: "oldText must be nonempty and match exactly once in the script. Include unique surrounding text and retry with the same ID.",
							},
						],
						isError: true,
						details: { calls: [] },
					},
				};
			}
			const patched =
				storedCode.slice(0, index) + directive.newText + storedCode.slice(index + directive.oldText.length);
			let resolvedCode: string;
			let resolvedOptions: CodemodeSourceOptions;
			if (repair.raw === true) {
				try {
					const parsed = parseCodemodeSource(patched, { background: true });
					resolvedCode = parsed.code;
					resolvedOptions = parsed.options;
				} catch (error) {
					if (!(error instanceof CodemodeSourceError)) throw error;
					const newId = crypto.randomUUID().slice(0, 8);
					repair.id = newId;
					repair.code = patched;
					delete repair.options;
					repair.raw = true;
					const result: ToolExecutionResult = {
						output: [{ type: "text", text: `${error.message}\nNothing ran. ${repairHint(newId)}` }],
						isError: true,
						details: { calls: [] },
					};
					run.result = copyJson(result as unknown as JsonValue, { omitUndefinedProperties: true }) as JsonObject;
					return { kind: "done", result };
				}
			} else {
				resolvedCode = patched;
				resolvedOptions = copyJson(
					(repair.options ?? {}) as unknown as JsonValue,
				) as unknown as CodemodeSourceOptions;
			}
			// Claim/delete the repair record before running, and persist `repaired` on `CodemodeRunDoc` for crash replay.
			delete repair.id;
			delete repair.code;
			delete repair.options;
			delete repair.raw;
			run.repaired = {
				code: resolvedCode,
				options: toStoredSourceOptions(resolvedOptions),
			};
			return { kind: "ok", code: resolvedCode, options: resolvedOptions };
		}, context);
	}

	private async startBackground(code: string, sourceOptions: CodemodeSourceOptions): Promise<ToolExecutionResult> {
		const { api, context } = this;
		const registered = api.registry.task(CODEMODE_BACKGROUND_TASK_NAME);
		if (registered === undefined) {
			return {
				output: [
					{
						type: "text",
						text: "Background codemode scripts are not enabled in this registry: install createCodemodeExtension().",
					},
				],
				isError: true,
				details: { calls: [] },
			};
		}
		const backgroundTask = registered as Task<
			CodemodeBackgroundInput,
			CodemodeBackgroundCheckpoint,
			CodemodeBackgroundResult,
			object
		>;
		return api.commit(async (tx): Promise<ToolExecutionResult> => {
			const run = await tx.doc(CodemodeRunDoc, api.taskId);
			if (run.result !== undefined) {
				return copyJson(run.result as JsonValue) as ToolExecutionResult;
			}
			const taskId = await tx.createTask(
				backgroundTask,
				{
					code,
					options: toStoredSourceOptions(sourceOptions),
					toolCallId: api.callId,
				},
				{ ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true },
			);
			const receipt: ToolExecutionResult = {
				output: [{ type: "text", text: `Script running in background.\nRun ${taskId}.` }],
				details: { calls: [], background: { runId: String(taskId) } } as unknown as JsonValue,
			};
			run.result = copyJson(receipt as unknown as JsonValue, { omitUndefinedProperties: true }) as JsonObject;
			return receipt;
		}, context);
	}

	private async runParsed(
		code: string,
		sourceOptions: CodemodeSourceOptions,
	): Promise<ToolExecutionResult | ToolPark> {
		this.scriptCode = code;
		this.scriptOptions = sourceOptions;
		const { api, context } = this;
		const agent = await api.agent(context);
		const hasModels = modelsEnabled(this.options.models);
		const callable = agent.callable.filter(
			(tool) => !isSearchIdentifier(tool.name) && (hasModels || !tool.name.startsWith(CODEMODE_INTERNAL_PREFIX)),
		);
		this.readTool = callable.find((tool) => tool.structuredOutputSchema === readStructuredOutputSchema)?.name;
		const tools: DeclaredTool[] = callable.map((tool) => ({
			name: tool.name,
			jsName: toCodemodeIdentifier(tool.name),
			description: sampleOf(tool),
			...(tool.name.startsWith(CODEMODE_INTERNAL_PREFIX) ? { hidden: true as const } : {}),
		}));
		const pending = pendingNamespaces(agent.extensions);
		const models = hasModels ? [...CATALOG_GLOBALS, ...Object.keys(MODEL_CALLS)] : [];
		const customGlobals = this.options.globals ?? [];
		const hasCustomSaveOutput = customGlobals.some((global) => global.name === SAVE_OUTPUT_GLOBAL);
		const globals = [
			...DISCOVERY_GLOBALS.map((name) => ({ name, spread: true })),
			...models.map((name) => ({ name, spread: true })),
			...(hasCustomSaveOutput ? [] : [{ name: SAVE_OUTPUT_GLOBAL, spread: true }]),
			...customGlobals.map((global) => ({ name: global.name, spread: global.spread === true })),
		];
		const now = api.now();
		const seed = crypto.getRandomValues(new Uint32Array(1))[0]!;
		const attachmentNonce = randomHex(16);
		type Found =
			| { kind: "done"; done: ToolExecutionResult }
			| {
					kind: "started";
					start: Start;
					journal: JournalEntry[];
					firstIssued: number | undefined;
					rerun: boolean;
					attachments: Record<CodemodeAttachmentHandle, CodemodeAttachmentRecord>;
			  };
		const found = await api.commit(async (tx): Promise<Found> => {
			const run = await tx.doc(CodemodeRunDoc, api.taskId);
			if (run.result !== undefined)
				return { kind: "done", done: copyJson(run.result as JsonValue) as ToolExecutionResult };
			const rerun = run.start !== undefined;
			if (run.start === undefined) {
				const store = await tx.doc(CodemodeStoreDoc, api.conversationId);
				const timeout = sourceOptions.timeoutMs;
				const nonCallable = nonCallableTools(agent);
				run.start = {
					version: CODEMODE_MODULE_VERSION,
					startedAt: now,
					seed,
					attachmentNonce,
					...(timeout === undefined ? {} : { deadline: now + timeout }),
					tools,
					...(nonCallable.length === 0 ? {} : { nonCallable }),
					pendingNamespaces: pending,
					globals,
					maxOutputTokens:
						sourceOptions.maxOutputTokens ?? this.options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
					store: copyJson(store.values as JsonValue) as Record<string, JsonValue>,
				};
				run.attachments ??= {};
			}
			const journal = await tx.doc(CodemodeJournalDoc, api.taskId);
			return {
				kind: "started",
				start: copyJson(run.start as unknown as JsonValue) as unknown as Start,
				journal: copyJson(journal.entries as unknown as JsonValue) as unknown as JournalEntry[],
				firstIssued: journal.firstIssued,
				rerun,
				attachments: copyJson((run.attachments ?? {}) as unknown as JsonValue) as unknown as Record<
					CodemodeAttachmentHandle,
					CodemodeAttachmentRecord
				>,
			};
		}, context);
		if (found.kind === "done") return found.done;
		this.start = found.start;
		for (const [handle, record] of Object.entries(found.attachments)) {
			this.attachments.set(handle, record);
		}
		this.replayed = found.journal;
		this.replayIndex = new Map(found.journal.map((entry, index) => [entry.id, index]));
		this.journalLength = found.journal.length;
		this.replaying = found.journal.length > 0;
		this.rerun = found.rerun;
		this.firstIssued = found.firstIssued;
		// A loop, not spread arguments: a journal can hold more entries than a call takes arguments.
		this.durableIssued = found.journal.reduce(
			(max, entry) => Math.max(max, entry.issuedAfter ?? 0),
			found.firstIssued ?? 0,
		);

		if (this.start.deadline !== undefined) await this.findDeadline(this.start.deadline);

		if (this.start.version !== CODEMODE_MODULE_VERSION) {
			return this.decide(
				errorResult(
					`The script cannot resume: it started under code mode version ${this.start.version}, this is ${CODEMODE_MODULE_VERSION}.`,
				),
			);
		}
		const remaining = this.start.deadline === undefined ? undefined : this.start.deadline - this.api.now();
		if (remaining !== undefined && remaining <= 0) return this.timedOut();

		const onAbort = () => this.controller.abort(context.abortSignal?.reason);
		context.abortSignal?.addEventListener("abort", onAbort, { once: true });
		if (context.abortSignal?.aborted) onAbort();
		try {
			this.run = this.options.sandbox.start(code, {
				startedAt: this.start.startedAt,
				seed: this.start.seed,
				tools: [SEARCH_TOOL, ...this.start.tools.filter((tool) => tool.hidden !== true)],
				nonCallable: this.start.nonCallable,
				pendingNamespaces: this.start.pendingNamespaces,
				...(this.options.images === undefined
					? {}
					: { prepareImageField: (image) => prepareCodemodeImageField(image, this.options.images!) }),
				reportParsePhase: true,
				globals: this.start.globals,
				store: this.start.store,
				signal: this.controller.signal,
				...(remaining === undefined ? {} : { timeoutMs: remaining }),
				onStarted: (fingerprint) => void this.checkFingerprint(fingerprint),
				onCall: (call) => this.onCall(call),
				onIdle: (seq, issued) => this.onIdle(seq, issued),
			});
			const result = await this.run.result;
			if (this.failure !== undefined) throw this.failure;
			if (this.ended !== undefined) return this.ended;
			context.abortSignal?.throwIfAborted();
			if (this.parked !== undefined) return this.park(this.parked);
			// Aborted, but not by this call: the host closed the sandbox, for example while shutting down before closing the
			// Harness. That decides nothing about the script: store nothing and end with this invocation, so a later attempt
			// replays it.
			if (!result.ok && result.error.kind === "aborted" && !this.controller.signal.aborted) {
				await new Promise<void>((resolve) => {
					if (context.abortSignal === undefined || context.abortSignal.aborted) resolve();
					else context.abortSignal.addEventListener("abort", () => resolve(), { once: true });
				});
				context.abortSignal?.throwIfAborted();
				throw new Error("The code mode sandbox was closed while the script ran");
			}
			// A replay that ends where the live run went on is a divergence (design §4.3).
			const during = result.during;
			// Within the replayed part, the first run included: a rerun without journal entries replays that much too.
			if (this.rerun && during !== undefined && during.seq <= this.replayed.length) {
				// The live run went on: it acknowledged that result, or it made a call that later results answer, which the
				// replay never made.
				const continued =
					(during.seq === 0
						? this.replayed.length > 0 || this.firstIssued !== undefined
						: this.replayed[during.seq - 1]?.issuedAfter !== undefined) ||
					this.replayed.slice(during.seq).some((entry) => entry.id > during.issued);
				if (continued) {
					return this.decide(
						errorResult(
							`The script took a different path when resumed after a restart: it ended after result ${during.seq}, where it went on before.`,
						),
					);
				}
			}
			return this.complete(result);
		} finally {
			context.abortSignal?.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * End a call whose deadline passed while no VM ran (it was parked, or the process was down) with the timeout, as
	 * the script's own failure: the calls it made are listed from their nested calls' records, with their truncation
	 * notices and generated images, as a failed script lists them (their effects are not undone). No VM starts and
	 * nothing runs again; a call without a result is `cancelled` (the call's cleanup aborts it). Every key an attempt
	 * admitted is at most the last recorded count, so those are the keys to read; their tasks are found first, and which
	 * have a result is read at one point, in one transaction, so the list is a state that existed.
	 */
	private async timedOut(): Promise<ToolExecutionResult> {
		const { api, context } = this;
		const ids: number[] = [];
		for (let id = 1; id <= this.durableIssued; id++) {
			if ((await api.snapshot(NestedCallDoc, api.taskId, `c${id}`, context))?.taskId !== undefined) ids.push(id);
		}
		// The rows, notices and image counts are taken while the members are read: nothing of a stored result, which may
		// be large, leaves the transaction.
		await api.commit(async (tx) => {
			for (const id of ids) {
				// The member exists: reading it creates nothing.
				const member = await tx.doc(NestedCallDoc, api.taskId, `c${id}`, null);
				const input = (await tx.task(member.taskId!))!.input as unknown as Extract<
					ToolTaskInput,
					{ kind: "nested" }
				>;
				const call: CodemodeHostCall = { id, target: "tool", name: input.call.name, args: input.call.arguments };
				this.started(call);
				if (member.result !== undefined) this.record(call, member.result as unknown as NestedToolExecutionResult);
			}
		}, context);
		return this.complete({
			ok: false,
			error: { kind: "timeout", message: "its deadline passed while it was not running." },
			output: [],
			calls: [],
		});
	}

	/** Store an outcome the call decided, and end the VM if it runs; returns the outcome. */
	private async decide(decided: ToolExecutionResult): Promise<ToolExecutionResult> {
		const result = { ...decided, details: this.details() as unknown as JsonValue };
		await this.api.commit(async (tx) => {
			if (this.deadline !== undefined) await disarmDeadline(tx, this.deadline);
			const run = await tx.doc(CodemodeRunDoc, this.api.taskId);
			run.result ??= copyJson(result as unknown as JsonValue, { omitUndefinedProperties: true }) as JsonObject;
		}, this.context);
		return result;
	}

	/** End the call with `message`: store it as the outcome, then stop the VM with an error the script cannot catch. */
	private diverge(message: string): void {
		if (this.ended !== undefined || this.failure !== undefined) return;
		// Admitted reads carry storage addresses, which are never script-visible handles.
		const reason = message.replace(/sha256-[0-9a-f]{64}/g, "[attachment]");
		const result = errorResult(`The script took a different path when resumed after a restart: ${reason}`);
		this.ended = result;
		this.decide(result).then(
			() => this.controller.abort(new Error(reason)),
			(error: unknown) => this.fail(error),
		);
	}

	/** Whether nothing more may happen: the run has its outcome (a park stops it too), or the call decided or failed. */
	private get stopped(): boolean {
		return this.ended !== undefined || this.failure !== undefined || this.run?.finished === true;
	}

	private fail(error: unknown): void {
		if (this.failure !== undefined) return;
		this.failure = error;
		this.controller.abort(error);
	}

	/**
	 * The deadline task an earlier park created, which the outcome's commit disarms whatever is installed now; and
	 * whether this attempt may park. A timed script parks only with a deadline timer that can still wake it: the
	 * deadline task installed, and the one an earlier park created, if any, still live. One that ended without the
	 * deadline having come (aborted or faulted on its own) leaves the script running, its VM's own deadline in force: a
	 * park never extends a timeout.
	 */
	private async findDeadline(until: number): Promise<void> {
		const { api, context } = this;
		this.deadline = (await api.snapshot(NestedCallDoc, api.taskId, DEADLINE_KEY, context))?.taskId;
		if (api.registry.task(CodemodeDeadlineTask.definition.name) === undefined) {
			this.parkable = false;
			return;
		}
		if (this.deadline === undefined) return;
		const status = (await api.getTask(this.deadline, context))?.state.status;
		if (status === "terminal" && api.now() < until) this.parkable = false;
	}

	/**
	 * Park when the script waits on nothing but parked nested calls (the park rule): the VM is idle, having processed
	 * everything delivered and made no call since, nothing is being journaled, every call it made is launched, and each
	 * one still without a result is a nested call whose `pi.live` slot is `sleeping` or `waiting`. Then nothing can
	 * happen until one of those calls changes: the call stops the VM, writes no outcome, and parks with a wait on their
	 * tasks (policy `any`, so the script sees each result as it comes). A global, a model call waiting for its slot, a
	 * call still being admitted, or a nested call that runs keeps the script running.
	 *
	 * A slot is the call's status as its own commits show it: `sleeping` also while a woken gate runs again before
	 * intent (intent sets `running`). Parking then is safe: a call that ends wakes the parked call, one that sleeps
	 * again leaves it parked.
	 *
	 * Called after every change the rule reads: a call admitted, a journal commit, a commit that may have parked a
	 * nested call. Synchronous once the watch is armed, so the rule holds at the moment the park is decided: the first
	 * decision wins, and stopping the VM finishes the run, after which nothing is launched, journaled, or delivered.
	 * A nested call that wakes or ends after that only makes the wait end at once: the next attempt reads it by key.
	 */
	private checkPark(): void {
		if (!this.mayPark()) return;
		if (!this.statuses.armed) {
			// Armed before any status is read, so a commit after the read reaches a later check.
			this.statuses.arm(this.context).then(
				() => this.checkPark(),
				(error: unknown) => {
					if (!this.stopped) this.fail(error);
				},
			);
			return;
		}
		// No await since `mayPark()` above: the rule still holds as the park is decided.
		if (!this.allParked()) return;
		this.parked = { kind: "wait", on: [...this.outstanding.values()], policy: "any" };
		// Ends the run at once (`stopped`): what still arrives is dropped.
		this.controller.abort(new Error("The script parked"));
	}

	/**
	 * The park rule's part about the call and its VM: it waits on live tool calls only, and nothing is underway. Some
	 * conditions state the rule though others imply them, kept so it reads whole: a cancelled call has its run
	 * finished (`stopped`), a run still replaying or unreleased has no live call outstanding, and an empty wait is a
	 * stalled script, which the VM fails; nothing being journaled is the rule (a park could not land before a commit
	 * in flight anyway).
	 */
	private mayPark(): boolean {
		return (
			this.parkable &&
			!this.stopped &&
			this.context.abortSignal?.aborted !== true &&
			this.released &&
			!this.replaying &&
			// Idle on the last delivery: the VM reports its calls before it waits, and makes none until it is delivered
			// another result, so it made none since.
			this.idle?.seq === this.journalLength &&
			!this.committing &&
			this.queue.length === 0 &&
			this.acks.size === 0 &&
			this.outstanding.size > 0 &&
			// Every issued call without a journaled result is an admitted nested call: none waits for its count, is held,
			// is a global, or waits for a model slot (those are not in `outstanding`; a call leaves it as its result
			// comes, before it is queued).
			this.outstanding.size === this.issued - this.journalLength
		);
	}

	/**
	 * Whether every outstanding call's slot is parked. The calls not seen parked yet are read in order up to the first that
	 * is not; once all were seen, all are read again, since one may have run meanwhile, and one that has is read first
	 * next time.
	 */
	private allParked(): boolean {
		for (const id of this.unverified) {
			if (!parkedStatus(this.statuses.status(this.outstanding.get(id)!))) return false;
			this.unverified.delete(id);
		}
		for (const [id, task] of this.outstanding) {
			if (!parkedStatus(this.statuses.status(task))) {
				this.unverified.add(id);
				return false;
			}
		}
		return true;
	}

	/** The park the call returns: its wait, and for a timed script its deadline task, created at its first park. */
	private async park(parked: Extract<ToolPark, { kind: "wait" }>): Promise<ToolPark> {
		const until = this.start.deadline;
		if (until === undefined) return parked;
		const { api, context } = this;
		this.deadline ??= await api.createTask(
			CodemodeDeadlineTask,
			{ until },
			{ ownership: { kind: "task", taskId: api.taskId }, key: DEADLINE_KEY },
			context,
		);
		return { ...parked, on: [...parked.on, this.deadline] };
	}

	/** The script's own outcome, stored with its store writes in one transaction. */
	private async complete(result: CodemodeResult): Promise<ToolExecutionResult> {
		const details = this.details();
		const diagnostics: ToolDiagnostic[] = this.truncations.map(({ message }) => ({
			severity: "warn",
			code: "nested_output_truncated",
			message,
		}));
		const omitted = this.truncatedCalls - diagnostics.length;
		if (omitted > 0)
			diagnostics.push({
				severity: "warn",
				code: "nested_output_truncated",
				message: `Additional nested calls with truncated output: ${omitted}.`,
			});
		const { content, attachments, ...paths } = await formatResult(result, {
			generatedImages: this.generatedImages,
			wallMs: this.api.now() - this.start.startedAt,
			maxOutputTokens: this.start.maxOutputTokens,
			calls: details.calls,
			limits: OUTPUT_LIMITS,
			write: this.outputFiles(),
			attachments: Object.fromEntries(this.attachments),
			blobs: this.api.media,
			...(this.options.images === undefined ? {} : { images: this.options.images }),
		});
		const parseRepairId = !result.ok && result.error.phase === "parse" ? crypto.randomUUID().slice(0, 8) : undefined;
		const finalContent =
			parseRepairId === undefined
				? content
				: [...content, { type: "text" as const, text: `\nNothing ran. ${repairHint(parseRepairId)}` }];
		const tool: ToolExecutionResult = {
			output: finalContent,
			isError: !result.ok,
			...(diagnostics.length > 0 ? { diagnostics } : {}),
			details: {
				...details,
				...paths,
				...(attachments === undefined ? {} : { attachments }),
			} as unknown as JsonValue,
		};
		const writes = result.ok ? result.storeWrites : undefined;
		const newAttachments = [...this.pendingAttachments];
		this.pendingAttachments.clear();
		return this.api.commit(async (tx) => {
			// First: a signal comes before the commit's table writes.
			if (this.deadline !== undefined) await disarmDeadline(tx, this.deadline);
			const run = await tx.doc(CodemodeRunDoc, this.api.taskId);
			if (newAttachments.length > 0) {
				run.attachments ??= {};
				for (const [handle, record] of newAttachments) {
					run.attachments[handle] ??= copyJson(record as unknown as JsonValue, {
						omitUndefinedProperties: true,
					}) as unknown as CodemodeAttachmentRecord;
				}
			}
			if (run.result !== undefined) return run.result as ToolExecutionResult;
			let outcome = tool;
			if (writes !== undefined && (Object.keys(writes.set).length > 0 || writes.delete.length > 0)) {
				const store = await tx.doc(CodemodeStoreDoc, this.api.conversationId);
				const error = applyStoreWrites(store.values, writes);
				if (error !== undefined) {
					outcome = {
						...tool,
						isError: true,
						output: [
							...finalContent.map((item, index) =>
								index === 0 && item.type === "text"
									? { ...item, text: item.text.replace(/^Script completed\n/, "Script failed\n") }
									: item,
							),
							{
								type: "text",
								text: `\nScript error:\n${error}\nStore writes were not saved. Do not repeat completed tool effects; retry only the store changes.`,
							},
						],
					};
				}
			}
			tx.claimMedia(mediaRefsInContent(finalContent), this.api.taskId);
			run.result = copyJson(outcome as unknown as JsonValue, { omitUndefinedProperties: true }) as JsonObject;
			if (parseRepairId !== undefined) {
				const repair = await tx.doc(CodemodeRepairDoc, this.api.conversationId);
				repair.id = parseRepairId;
				repair.code = this.scriptCode;
				repair.options = toStoredSourceOptions(this.scriptOptions);
				delete repair.raw;
			}
			return outcome;
		}, this.context);
	}

	/** Writes the result's files under fixed names into the run's output directory, so a rerun overwrites them. */
	private outputFiles(): OutputFile {
		const env = this.api.env;
		let directory: Promise<string> | undefined;
		return async (name, data) => {
			if (env === undefined) return { kind: "failed", error: "no execution environment" };
			try {
				directory ??= this.outputDir(env);
				const path = `${await directory}/${name}`;
				const written = await env.writeFile(path, data, this.context);
				return written.ok ? { kind: "saved", path } : { kind: "failed", error: written.error.message };
			} catch (error) {
				return { kind: "failed", error: errorMessage(error) };
			}
		};
	}

	/** The run's output directory: the recorded one, else a new temp directory, recorded before any file is written. */
	private async outputDir(env: ExecutionEnv): Promise<string> {
		const recorded = await this.api.commit(
			async (tx) => (await tx.doc(CodemodeRunDoc, this.api.taskId)).outputDir,
			this.context,
		);
		if (recorded !== undefined) return recorded;
		const created = await env.createTempDir("pi-codemode-", this.context);
		if (!created.ok) throw new Error(created.error.message);
		return this.api.commit(async (tx) => {
			const run = await tx.doc(CodemodeRunDoc, this.api.taskId);
			run.outputDir ??= created.value;
			return run.outputDir!;
		}, this.context);
	}

	private async checkFingerprint(fingerprint: string): Promise<void> {
		const recorded = this.start.fingerprint;
		if (recorded !== undefined) {
			if (recorded !== fingerprint) {
				this.ended = errorResult(
					`The script cannot resume: the sandbox changed since it started (${recorded} -> ${fingerprint}).`,
				);
				await this.decide(this.ended).catch((error: unknown) => this.fail(error));
				this.controller.abort(new Error("Sandbox fingerprint changed"));
				return;
			}
		} else {
			try {
				await this.api.commit(async (tx) => {
					const run = await tx.doc(CodemodeRunDoc, this.api.taskId);
					if (run.start !== undefined) run.start.fingerprint = fingerprint;
				}, this.context);
			} catch (error) {
				this.fail(error);
				return;
			}
		}
		this.openGate();
		// Nothing was delivered before the gate: start now. A rerun without a journal releases its calls at the
		// script's first acknowledgment instead.
		if (this.replaying) this.deliverReplayed();
		else if (!this.rerun) void this.release();
	}

	private onCall(made: CodemodeHostCall): void {
		if (this.stopped) return;
		const call = normalizeCall(made);
		if (call.target === "tool") this.started(call);
		this.issued = Math.max(this.issued, call.id);
		const index = this.replaying ? (this.replayIndex.get(call.id) ?? -1) : -1;
		if (index === -1) {
			if (this.released) {
				this.waiting.push(call);
				this.launchCovered();
			} else this.held.push(call);
			return;
		}
		const entry = this.replayed[index]!;
		if (entry.global !== undefined) {
			if (call.target !== "global" || call.name !== entry.global.name || !sameJson(call.args, entry.global.args)) {
				this.diverge(`call ${call.id} is ${describe(call)}, but was a call to ${entry.global.name}`);
				return;
			}
			this.ready.set(call.id, entry.global.outcome as CodemodeOutcome);
			void this.gate.then(() => this.deliverReplayed());
			return;
		}
		if (call.target !== "tool") {
			this.diverge(`call ${call.id} is ${describe(call)}, but was a tool call`);
			return;
		}
		void this.gate
			.then(() => this.callTool(call))
			.then(
				(outcome) => {
					this.ready.set(call.id, outcome);
					this.deliverReplayed();
				},
				(error: unknown) => {
					if (this.stopped) return;
					if (this.context.abortSignal?.aborted) this.fail(error);
					// The key names another tool or other arguments.
					else this.diverge(`call ${call.id} is ${describe(call)}: ${errorMessage(error)}`);
				},
			);
	}

	/** Replay: deliver journaled results in journal order, each once the VM has issued its call. */
	private deliverReplayed(): void {
		while (this.nextReplayed < this.replayed.length && !this.stopped) {
			const entry = this.replayed[this.nextReplayed]!;
			const outcome = this.ready.get(entry.id);
			if (entry.id > this.issued || outcome === undefined) return;
			this.ready.delete(entry.id);
			this.nextReplayed++;
			this.run.deliver(this.nextReplayed, entry.at, entry.id, outcome);
		}
	}

	private onIdle(seq: number, issued: number): void {
		if (this.stopped) return;
		// A count an earlier attempt recorded must match; a missing one is recorded now.
		if (this.rerun && seq <= this.replayed.length) {
			const recorded = seq === 0 ? this.firstIssued : this.replayed[seq - 1]!.issuedAfter;
			if (recorded !== undefined && recorded !== issued) {
				this.diverge(
					seq === 0
						? `its first run made ${issued} calls, where it had made ${recorded}`
						: `after result ${seq} it had made ${issued} calls, where it had made ${recorded}`,
				);
				return;
			}
		}
		this.idle = { seq, issued };
		this.acks.set(seq, issued);
		if (!this.replaying) {
			// A rerun without a journal: every call an earlier attempt could have admitted is made by now.
			if (seq === 0 && this.rerun) void this.release();
			// Committed at once when the script has processed everything delivered: calls it made wait for it, and a script
			// waiting on a long call is where a restart usually finds it. Otherwise with the next commit; the VM catches up
			// without waiting on anything.
			if (seq === this.journalLength) void this.pump();
			return;
		}
		// Caught up: the VM processed everything delivered and waits.
		if (seq !== this.nextReplayed) return;
		const next = this.replayed[seq];
		if (next !== undefined) {
			if (next.id > issued) this.diverge(`it waits without making call ${next.id}, which it made before`);
			return;
		}
		// The last replayed result is acknowledged: continue live, admitting the calls the journal did not have once their
		// count is committed.
		this.replaying = false;
		void this.pump();
		void this.release();
	}

	/**
	 * Let the held calls launch, and later live calls, each once its issued count is committed. On a rerun, an earlier
	 * attempt may have admitted some of them under their keys, as other calls: when the replay releases (idle after the
	 * last journaled result, or after its first run without a journal) its counts matched every recorded one, so it has
	 * made every call an earlier attempt could have admitted. All held calls are checked first, whatever their target,
	 * and a divergence launches none. Calls made after this are new.
	 *
	 * Held calls whose nested call already ended (a wake after a park: the calls that ended while no VM ran) are
	 * delivered first, in one batch, in the order they ended (`endedAt`, then call ID for calls that ended together):
	 * no VM observed them yet, so this order is their first. Which ended is read at one point, in one transaction, so
	 * the batch is a state that existed. The others launch after them.
	 */
	private async release(): Promise<void> {
		await this.gate;
		if (this.stopped || this.released) return;
		const calls = this.held.splice(0);
		const launched: CodemodeHostCall[] = [];
		const ended: { call: CodemodeHostCall; at: number }[] = [];
		if (this.rerun) {
			let found: Earlier[];
			try {
				found = await this.earlier(calls);
			} catch (error) {
				this.fail(error);
				return;
			}
			if (this.stopped) return;
			for (const [index, call] of calls.entries()) {
				const made = found[index]!;
				if (made.kind === "other") {
					this.diverge(`call ${call.id} is ${describe(call)}, but was ${made.made}`);
					return;
				}
				if (made.kind === "ended") ended.push({ call, at: made.endedAt });
				else launched.push(call);
			}
		} else launched.push(...calls);
		if (ended.length > 0) {
			ended.sort((a, b) => a.at - b.at || a.call.id - b.call.id);
			// Still unreleased: no park check runs on a batch whose results are about to be delivered.
			if (!(await this.deliverEnded(ended.map(({ call }) => call)))) return;
		}
		this.released = true;
		this.waiting.push(...launched, ...this.held.splice(0));
		this.launchCovered();
	}

	/** Journal and deliver the results of calls whose nested calls ended, in the given order, as one batch. */
	private async deliverEnded(calls: readonly CodemodeHostCall[]): Promise<boolean> {
		const outcomes: CodemodeOutcome[] = [];
		for (const call of calls) {
			try {
				outcomes.push(await this.callTool(call));
			} catch (error) {
				this.failed(call, error);
				return false;
			}
			if (this.stopped) return false;
		}
		const at = this.api.now();
		for (const [index, call] of calls.entries()) this.queue.push({ id: call.id, at, outcome: outcomes[index]! });
		void this.pump();
		return true;
	}

	/** Launch the waiting calls whose issued count is committed. */
	private launchCovered(): void {
		if (!this.released || this.stopped) return;
		const covered = this.waiting.filter((call) => call.id <= this.durableIssued);
		if (covered.length === 0) return;
		this.waiting = this.waiting.filter((call) => call.id > this.durableIssued);
		for (const call of covered) this.launch(call);
	}

	/**
	 * What an earlier attempt made under each call's key: nothing, this same call (with the time its nested call ended,
	 * once it did), or another call: another target, tool, or arguments. The keys' tasks, which never change, are found
	 * first; their records are then read together, in one transaction.
	 */
	private async earlier(calls: readonly CodemodeHostCall[]): Promise<Earlier[]> {
		const { api, context } = this;
		const keyed: (TaskId | undefined)[] = [];
		for (const call of calls)
			keyed.push((await api.snapshot(NestedCallDoc, api.taskId, `c${call.id}`, context))?.taskId);
		const records = await api.commit(
			(tx) => Promise.all(keyed.map((taskId) => (taskId === undefined ? undefined : tx.task(taskId)))),
			context,
		);
		return calls.map((call, index) => {
			const record = records[index];
			const input = record?.input as ToolTaskInput | undefined;
			if (record === undefined || input?.kind !== "nested") return NONE;
			const made = input.call;
			if (call.target !== "tool" || made.name !== call.name || !sameJson(made.arguments, this.toolArgs(call)))
				return { kind: "other", made: `tools.${made.name}(${JSON.stringify(made.arguments)})` };
			// A record written before lifecycle times has no `endedAt`: it ended before any that has one.
			return record.state.status === "terminal" ? { kind: "ended", endedAt: record.endedAt ?? 0 } : SAME;
		});
	}

	/** Run one live call and journal its result. */
	private launch(call: CodemodeHostCall): void {
		if (this.stopped) return;
		const running: Promise<{ outcome: CodemodeOutcome; global?: JournalEntry["global"] }> =
			call.target === "tool"
				? this.callTool(call).then((outcome) => ({ outcome }))
				: this.callGlobal(call).then((outcome) => ({
						outcome,
						global: {
							name: call.name,
							...(call.args === undefined ? {} : { args: call.args as JsonValue }),
							outcome: outcome as JsonObject,
						},
					}));
		running.then(
			(done) => {
				// A result after the outcome is decided, or after a park, has nowhere to go; the next attempt reads it by key.
				if (this.stopped) return;
				this.queue.push({ id: call.id, at: this.api.now(), ...done });
				void this.pump();
			},
			(error: unknown) => this.failed(call, error),
		);
	}

	/** A live call that threw instead of answering. */
	private failed(call: CodemodeHostCall, error: unknown): void {
		// Stopped meanwhile: the outcome is decided, the call parked, or a waiting model call gave up.
		if (this.stopped) return;
		if (this.context.abortSignal?.aborted) this.fail(error);
		// A key an earlier attempt admitted with another tool or other arguments: this attempt took another path.
		else this.diverge(`call ${call.id} is ${describe(call)}: ${errorMessage(error)}`);
	}

	/** Compare and admit the same arguments without rewriting the script's call or accepting raw storage refs. */
	private toolArgs(call: CodemodeHostCall): JsonObject | undefined {
		const args = (call.args ?? {}) as JsonObject;
		if (call.name !== this.readTool || args.blobRef === undefined) return args;
		const attachment = typeof args.blobRef === "string" ? this.attachments.get(args.blobRef) : undefined;
		return attachment && { ...args, blobRef: attachment.blobRef };
	}

	private async callTool(call: CodemodeHostCall): Promise<CodemodeOutcome> {
		const args = this.toolArgs(call);
		if (!args) {
			const outcome = { ok: false, message: "Unknown attachment handle. Use a handle from this run." } as const;
			this.finishRow(call.id, outcome, { isError: true, diagnostics: [] });
			return outcome;
		}
		const model = call.name.startsWith(CODEMODE_INTERNAL_PREFIX);
		if (model) {
			await this.modelSlot();
			// The call may have stopped while this one waited: a finished script admits no new paid call.
			if (this.stopped) {
				this.releaseModelSlot();
				throw new Error("The script has ended");
			}
		}
		// A tool the script started without is a pending namespace's, which may still arrive.
		const declared = this.start.tools.some((tool) => tool.name === call.name);
		const namespace = declared ? undefined : pendingNamespaceOf(call.name, this.start.pendingNamespaces);
		let result: NestedToolExecutionResult;
		try {
			const nested = await this.api.executeTool(call.name, args, this.context, {
				key: `c${call.id}`,
				wait: false,
				...(namespace === undefined ? {} : { namespace }),
			});
			// A journaled call's result is delivered by the replay; only a live one is something the script waits for.
			const live = !this.replayIndex.has(call.id);
			if (live) {
				this.outstanding.set(call.id, nested.taskId);
				this.unverified.add(call.id);
				this.checkPark();
			}
			try {
				result = await nested.result(this.context);
			} finally {
				if (live) {
					this.outstanding.delete(call.id);
					this.unverified.delete(call.id);
				}
			}
		} finally {
			if (model) this.releaseModelSlot();
		}
		return this.record(call, result);
	}

	/**
	 * What a nested result means for the script and the call's result: its outcome, its row, its truncation notice, and
	 * the images it generated. Deferred media blocks (`StoredMedia`) receive opaque host-issued handles scoped to this run.
	 */
	private record(call: CodemodeHostCall, result: NestedToolExecutionResult): CodemodeOutcome {
		this.generatedImages += imagesOf(call, result);
		// From the result: a pending namespace's tool was not declared when the script started.
		const structured = result.structured === true;
		// A structured tool's preview may be cut even though its value for scripts is complete.
		if (!structured && result.diagnostics.length > 0 && !this.stopped) this.noteTruncation(call, result.diagnostics);
		let slot = 0;
		const projectedValue = projectNestedMedia(result.structuredOutput, (record) =>
			this.registerAttachment(call.id, slot++, record),
		);
		const projectedResult =
			projectedValue === result.structuredOutput ? result : { ...result, structuredOutput: projectedValue };
		const outcome = outcomeOf(call.name, structured, projectedResult);
		this.finishRow(call.id, outcome, result);
		return outcome;
	}

	/** Mint a deterministic, per-run unguessable handle for one blob-backed attachment and queue it for persistence. */
	private registerAttachment(
		callId: number,
		slot: number,
		record: CodemodeAttachmentRecord,
	): CodemodeAttachmentHandle {
		const nonce = this.start.attachmentNonce ?? String(this.start.seed);
		const handle: CodemodeAttachmentHandle = `att_${sha256Hex(new TextEncoder().encode(`${nonce}:${callId}:${slot}`)).slice(0, 24)}`;
		if (!this.attachments.has(handle)) {
			this.attachments.set(handle, record);
			this.pendingAttachments.set(handle, record);
		}
		return handle;
	}

	/** The script made a tool call: its row appears, running, also while it waits to launch. */
	private started(call: CodemodeHostCall): void {
		if (this.rows.has(call.id)) return;
		const args = call.args === undefined ? "" : (JSON.stringify(call.args) ?? "");
		const name = call.name.startsWith(CODEMODE_INTERNAL_PREFIX)
			? call.name.slice(CODEMODE_INTERNAL_PREFIX.length)
			: call.name;
		this.rows.set(call.id, { id: call.id, name, args: cut(args, ARGS_PREVIEW_CHARS), status: "running" });
	}

	/**
	 * The call ended: its row gets its status, duration, error, and subject. An error result is an error row,
	 * also when the script got its value (bash's nonzero exit).
	 */
	private finishRow(
		id: number,
		outcome: CodemodeOutcome,
		result: Pick<NestedToolExecutionResult, "isError" | "durationMs" | "subject" | "diagnostics">,
	): void {
		const row = this.rows.get(id);
		if (row === undefined) return;
		row.status = result.isError ? "error" : "ok";
		if (result.durationMs !== undefined) row.durationMs = result.durationMs;
		// A copy (at most 1,024 characters of JSON): the timeout reads the result inside its transaction, which the row
		// outlives.
		if (result.subject !== undefined) row.subject = copyJson(result.subject) as JsonObject;
		const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
		const error = !outcome.ok ? outcome.message : errors.map((diagnostic) => diagnostic.message).join("\n");
		if (result.isError && error !== "") row.error = cut(error, ERROR_PREVIEW_CHARS);
	}

	/** Keep the tool's own truncation and spill notices off the script value and on the outer result. */
	private noteTruncation(call: CodemodeHostCall, diagnostics: readonly ToolDiagnostic[]): void {
		const truncated = diagnostics.find((note) => note.code === "truncated");
		if (truncated === undefined) return;
		this.truncatedCalls++;
		if (this.truncations.length === MAX_TRUNCATION_EXAMPLES) {
			if (call.id > this.truncations[MAX_TRUNCATION_EXAMPLES - 1]!.id) return;
			this.truncations.pop();
		}
		const spill = diagnostics.find((note) => note.code === "full_output");
		let message = cut(`tools.${toCodemodeIdentifier(call.name)}: ${truncated.message}`, MAX_TRUNCATION_MESSAGE_CHARS);
		if (spill !== undefined) message += `\n${cut(spill.message, MAX_TRUNCATION_MESSAGE_CHARS)}`;
		this.truncations.push({ id: call.id, message });
		this.truncations.sort((a, b) => a.id - b.id);
	}

	/** The rows in call order; calls still running when the script ended were cancelled. */
	private details(): CodemodeToolDetails {
		const calls = [...this.rows.values()]
			.sort((a, b) => a.id - b.id)
			.map((row) => (row.status === "running" ? { ...row, status: "cancelled" as const } : row));
		return { calls };
	}

	/** Replayed globals skip their bodies. Use the journal's VM call ID, not a counter shared across globals. */
	private globalApi(id: number): ToolExecutionApi {
		const api = this.api;
		if (!this.scriptOptions.background) return api;
		let position = 0;
		return {
			...api,
			createTask: (task, input, options, context) =>
				api.createTask(
					task,
					input,
					options.key === undefined ? options : { ...options, key: `key:${options.key}` },
					context,
				),
			executeTool: ((
				name: string,
				args: JsonObject,
				context: Context,
				options?: NestedCallOptions & { wait?: boolean },
			) => {
				// Explicit keys still name one call across globals, separate from c<id> and the deadline task.
				const key = options?.key === undefined ? `g${id}:${++position}` : `key:${options.key}`;
				return options?.wait === false
					? api.executeTool(name, args, context, { ...options, key, wait: false })
					: api.executeTool(name, args, context, { ...options, key, wait: true });
			}) as ToolExecutionApi["executeTool"],
		};
	}

	private async callGlobal(call: CodemodeHostCall): Promise<CodemodeOutcome> {
		const discovery = call.name === SEARCH_GLOBAL || (DISCOVERY_GLOBALS as readonly string[]).includes(call.name);
		const catalog = (CATALOG_GLOBALS as readonly string[]).includes(call.name);
		const global =
			discovery || catalog ? undefined : this.options.globals?.find((candidate) => candidate.name === call.name);
		const builtInSaveOutput = !discovery && !catalog && global === undefined && call.name === SAVE_OUTPUT_GLOBAL;
		if (!discovery && !catalog && global === undefined && !builtInSaveOutput) {
			return { ok: false, message: `Unknown global ${call.name}` };
		}
		try {
			if (discovery) {
				const args = Array.isArray(call.args) ? call.args : [];
				if (call.name === "describeTool" && args[0] === SEARCH_TOOL.name) {
					return { ok: true, value: SEARCH_TOOL.description };
				}
				// Answer from the current tools; the journal gives the same answer on replay.
				const tools = discoveryCatalog(await this.api.agent(this.context));
				const value =
					call.name === SEARCH_GLOBAL
						? searchFromScript(tools, call.args)
						: discover(tools, call.name as DiscoveryGlobal, args);
				return { ok: true, value };
			}
			if (builtInSaveOutput) {
				const value = await this.saveOutput(call.id, call.args);
				return { ok: true, value };
			}
			const value = catalog
				? await catalogCall(call.name, call.args, this.api.models, this.context, this.options.modelCatalog?.())
				: await global!.execute(call.args, this.globalApi(call.id), this.context);
			return { ok: true, value };
		} catch (error) {
			if (this.context.abortSignal?.aborted) throw error;
			return { ok: false, message: errorMessage(error) };
		}
	}

	/**
	 * Built-in `saveOutput` global: persists script-produced binary media into `api.media` (and optionally the run's
	 * output directory) and returns an opaque handle with metadata, or writes non-media output to the run's output dir.
	 */
	private async saveOutput(callId: number, rawArgs: unknown): Promise<JsonValue> {
		const request = parseSaveOutputRequest(rawArgs);
		const { bytes, declaredMimeType } = decodeSaveOutputBytes(request);
		const detected = await detectMediaMime(mediaReader(bytes), declaredMimeType, request.filename ?? request.path);
		const safeName = request.filename === undefined ? undefined : sanitizeOutputFilename(request.filename);
		const safePathName = request.path === undefined ? undefined : sanitizeOutputFilename(request.path);
		if (detected !== undefined) {
			const kind = assertSupportedMedia(detected);
			const blobs = (this.api as { readonly media?: ToolExecutionApi["media"] }).media;
			if (blobs === undefined) throw new Error("No media blob store is available for saveOutput");
			let savedPath: string | undefined;
			if (this.api.env !== undefined) {
				const fileName = safePathName ?? safeName ?? `output-${callId}${MEDIA_EXTENSIONS[detected] ?? ".bin"}`;
				assertNotReservedOutputFilename(fileName);
				const written = await this.outputFiles()(fileName, bytes);
				if (written.kind === "failed") {
					throw new Error(`saveOutput could not write ${fileName}: ${written.error}`);
				}
				savedPath = written.path;
			} else if (request.path !== undefined) {
				throw new Error(
					`saveOutput could not write ${safePathName ?? request.path}: no execution environment is configured`,
				);
			}
			const attachmentName = safeName ?? safePathName;
			const descriptor = await blobs.put(bytes, {
				mimeType: detected,
				...(attachmentName === undefined ? {} : { filename: attachmentName }),
			});
			await this.api.commit((tx) => tx.claimMedia([descriptor.ref], this.api.taskId), this.context);
			const handle = this.registerAttachment(callId, 0, {
				blobRef: descriptor.ref,
				sha256: descriptor.sha256,
				kind,
				mimeType: descriptor.mimeType,
				size: descriptor.size,
				...(attachmentName === undefined ? {} : { filename: attachmentName }),
			});
			return {
				type: kind,
				handle,
				mimeType: descriptor.mimeType,
				size: descriptor.size,
				...(attachmentName === undefined ? {} : { filename: attachmentName }),
				...(savedPath === undefined ? {} : { path: savedPath }),
			};
		}
		const fileName = safePathName ?? safeName ?? `output-${callId}.bin`;
		assertNotReservedOutputFilename(fileName);
		const written = await this.outputFiles()(fileName, bytes);
		if (written.kind === "failed") {
			throw new Error(`saveOutput could not write ${fileName}: ${written.error}`);
		}
		const outputName = safeName ?? safePathName;
		return {
			path: written.path,
			size: bytes.byteLength,
			...(outputName === undefined ? {} : { filename: outputName }),
		};
	}

	private async modelSlot(): Promise<void> {
		if (this.modelCalls >= MAX_CONCURRENT_MODEL_CALLS) {
			await new Promise<void>((resolve) => this.modelWaiters.push(resolve));
		}
		this.modelCalls++;
	}

	private releaseModelSlot(): void {
		this.modelCalls--;
		this.modelWaiters.shift()?.();
	}

	/**
	 * Journal finished calls and acknowledged counts in one commit, then deliver the calls and launch the calls the
	 * counts cover; one commit in flight at a time, so what arrives meanwhile goes into the next.
	 */
	private async pump(): Promise<void> {
		if (this.committing || this.stopped) return;
		if (this.queue.length === 0 && this.acks.size === 0 && this.pendingAttachments.size === 0) return;
		this.committing = true;
		const batch = this.queue.splice(0);
		const acks = [...this.acks];
		this.acks.clear();
		const newAttachments = [...this.pendingAttachments];
		this.pendingAttachments.clear();
		try {
			await this.api.commit(async (tx) => {
				if (newAttachments.length > 0) {
					const run = await tx.doc(CodemodeRunDoc, this.api.taskId);
					run.attachments ??= {};
					const claimedRefs: MediaBlobRef[] = [];
					for (const [handle, record] of newAttachments) {
						run.attachments[handle] ??= copyJson(record as unknown as JsonValue, {
							omitUndefinedProperties: true,
						}) as unknown as CodemodeAttachmentRecord;
						claimedRefs.push(record.blobRef);
					}
					tx.claimMedia(claimedRefs, this.api.taskId);
				}
				const journal = await tx.doc(CodemodeJournalDoc, this.api.taskId);
				for (const [seq, issued] of acks) {
					if (seq === 0) journal.firstIssued ??= issued;
					else {
						const entry = journal.entries[seq - 1];
						if (entry !== undefined && entry.issuedAfter === undefined) entry.issuedAfter = issued;
					}
				}
				for (const item of batch) {
					const entry = {
						id: item.id,
						at: item.at,
						...(item.global === undefined ? {} : { global: item.global }),
					};
					journal.entries.push(
						copyJson(entry as unknown as JsonValue, { omitUndefinedProperties: true }) as unknown as JournalEntry,
					);
				}
			}, this.context);
		} catch (error) {
			this.fail(error);
			return;
		}
		for (const [, issued] of acks) this.durableIssued = Math.max(this.durableIssued, issued);
		for (const item of batch) {
			this.journalLength++;
			if (!this.run.finished) this.run.deliver(this.journalLength, item.at, item.id, item.outcome);
		}
		this.launchCovered();
		this.committing = false;
		void this.pump();
		this.checkPark();
	}
}

/** What an earlier attempt made under a call's key (`CodemodeCall.earlier()`). */
type Earlier =
	/** No call under its key: a new one. */
	| { readonly kind: "none" }
	/** This call, still live. */
	| { readonly kind: "same" }
	/** This call, ended then (Harness clock). */
	| { readonly kind: "ended"; readonly endedAt: number }
	/** Another call: another target, tool, or arguments. */
	| { readonly kind: "other"; readonly made: string };

const NONE: Earlier = { kind: "none" };
const SAME: Earlier = { kind: "same" };

/** Journal tool search as a global, and run effectful model globals as nested tools. */
function normalizeCall(call: CodemodeHostCall): CodemodeHostCall {
	if (call.target === "tool" && call.name === TOOL_SEARCH_TOOL_NAME) {
		return { id: call.id, target: "global", name: SEARCH_GLOBAL, args: call.args };
	}
	const tool = call.target === "global" ? MODEL_CALLS[call.name] : undefined;
	if (tool === undefined) return call;
	const [model, context, options] = Array.isArray(call.args) ? call.args : [];
	return {
		id: call.id,
		target: "tool",
		name: tool,
		args: {
			model: model ?? null,
			context: context ?? null,
			...(options === undefined ? {} : { options }),
		},
	};
}

/** The images a nested call generated: those of a `models.generateImages()` result, none for any other call. */
function imagesOf(call: CodemodeHostCall, result: NestedToolExecutionResult): number {
	return call.name === GENERATE_IMAGES_TOOL ? countImages(result.structuredOutput) : 0;
}

/** Image blocks in a `models.generateImages()` result. */
function countImages(value: unknown): number {
	const output = typeof value === "object" && value !== null ? (value as { output?: unknown }).output : undefined;
	return Array.isArray(output) ? output.filter((item) => (item as { type?: unknown })?.type === "image").length : 0;
}

function describe(call: CodemodeHostCall): string {
	return `${call.target === "tool" ? "tools." : ""}${call.name}(${JSON.stringify(call.args) ?? ""})`;
}

/** Structural JSON equality; key order does not matter. */
function sameJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		return (
			Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]))
		);
	}
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length &&
		keys.every(
			(key) =>
				Object.hasOwn(b, key) && sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
		)
	);
}

function randomHex(byteCount: number): string {
	const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
	let hex = "";
	for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

function isMediaKind(value: unknown): value is MediaKind {
	return value === "image" || value === "audio" || value === "video" || value === "document";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Walk a nested tool's `structuredOutput` and replace any deferred `StoredMedia` block (`blobRef` + `sha256` + `size`)
 * with an opaque per-run `handle`, stripping internal blob references so scripts cannot forge arbitrary refs.
 */
function projectNestedMedia(
	value: JsonValue | undefined,
	register: (record: CodemodeAttachmentRecord) => CodemodeAttachmentHandle,
): JsonValue | undefined {
	if (value === undefined || value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		let changed = false;
		const mapped = value.map((item) => {
			const next = projectNestedMedia(item, register) as JsonValue;
			if (next !== item) changed = true;
			return next;
		});
		return changed ? mapped : value;
	}
	const obj = value as Record<string, JsonValue>;
	const media = asStoredMediaRecord(obj);
	if (media !== undefined) {
		const handle = register(media);
		const projected: Record<string, JsonValue> = {};
		for (const [key, field] of Object.entries(obj)) {
			if (key === "blobRef" || key === "sha256" || key === "kind" || key === "data" || key === "source") continue;
			projected[key] = projectNestedMedia(field, register) as JsonValue;
		}
		projected.type = media.kind;
		projected.handle = handle;
		projected.mimeType = media.mimeType;
		projected.size = media.size;
		return projected;
	}
	let changed = false;
	let clone: Record<string, JsonValue> | undefined;
	for (const [key, field] of Object.entries(obj)) {
		const next = projectNestedMedia(field, register);
		if (next === field || next === undefined) continue;
		changed = true;
		clone ??= { ...obj };
		clone[key] = next;
	}
	return changed && clone !== undefined ? clone : value;
}

function asStoredMediaRecord(obj: Record<string, unknown>): CodemodeAttachmentRecord | undefined {
	const type = obj.type;
	const blobRef = obj.blobRef;
	const sha256 = obj.sha256;
	const size = obj.size;
	const mimeType = obj.mimeType;
	if (
		!isMediaKind(type) ||
		typeof blobRef !== "string" ||
		!isMediaBlobRef(blobRef) ||
		typeof sha256 !== "string" ||
		blobRef !== `sha256-${sha256}` ||
		typeof size !== "number" ||
		!Number.isSafeInteger(size) ||
		size < 0 ||
		typeof mimeType !== "string"
	) {
		return undefined;
	}
	const ref: MediaBlobRef = blobRef;
	const filename = typeof obj.filename === "string" ? obj.filename : undefined;
	const durationSec =
		typeof obj.durationSec === "number" && Number.isFinite(obj.durationSec) ? obj.durationSec : undefined;
	const pageCount =
		typeof obj.pageCount === "number" && Number.isSafeInteger(obj.pageCount) ? obj.pageCount : undefined;
	const options = isPlainObject(obj.options) ? (obj.options as JsonObject) : undefined;
	return {
		blobRef: ref,
		sha256,
		kind: type,
		mimeType,
		size,
		...(filename === undefined ? {} : { filename }),
		...(durationSec === undefined ? {} : { durationSec }),
		...(pageCount === undefined ? {} : { pageCount }),
		...(options === undefined ? {} : { options }),
	};
}

type SaveOutputRequest = {
	readonly filename?: string;
	readonly path?: string;
	readonly data: string | readonly number[];
	readonly encoding?: "base64" | "utf8";
	readonly mimeType?: string;
};

function parseSaveOutputRequest(rawArgs: unknown): SaveOutputRequest {
	const args = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
	if (args.length === 0) {
		throw new TypeError(
			"saveOutput expects ({ filename?, data, encoding?, mimeType? }) or (filename, data, mimeType?)",
		);
	}
	if (typeof args[0] === "string") {
		const filename = args[0];
		const data = args[1];
		const mimeType = args[2];
		if (typeof data !== "string" && !Array.isArray(data)) {
			throw new TypeError("saveOutput data must be a string or byte array");
		}
		if (mimeType !== undefined && typeof mimeType !== "string") {
			throw new TypeError("saveOutput mimeType must be a string");
		}
		return { filename, data, ...(mimeType === undefined ? {} : { mimeType }) };
	}
	if (!isPlainObject(args[0])) {
		throw new TypeError("saveOutput expects an options object or (filename, data, mimeType?)");
	}
	const input = args[0];
	const filename =
		typeof input.filename === "string" ? input.filename : typeof input.name === "string" ? input.name : undefined;
	const path = typeof input.path === "string" ? input.path : undefined;
	const data = input.data;
	if (typeof data !== "string" && !Array.isArray(data)) {
		throw new TypeError("saveOutput.data must be a string or byte array");
	}
	const encoding = input.encoding;
	if (encoding !== undefined && encoding !== "base64" && encoding !== "utf8") {
		throw new TypeError('saveOutput.encoding must be "base64" or "utf8"');
	}
	const mimeType = input.mimeType;
	if (mimeType !== undefined && typeof mimeType !== "string") {
		throw new TypeError("saveOutput.mimeType must be a string");
	}
	return {
		...(filename === undefined ? {} : { filename }),
		...(path === undefined ? {} : { path }),
		data,
		...(encoding === undefined ? {} : { encoding }),
		...(mimeType === undefined ? {} : { mimeType }),
	};
}

function decodeSaveOutputBytes(request: SaveOutputRequest): {
	readonly bytes: Uint8Array;
	readonly declaredMimeType?: string;
} {
	if (Array.isArray(request.data)) {
		const bytes = new Uint8Array(request.data.length);
		for (let i = 0; i < request.data.length; i++) {
			const value = request.data[i];
			if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255) {
				throw new TypeError(`saveOutput byte array element at index ${i} must be an integer 0..255`);
			}
			bytes[i] = value;
		}
		return { bytes, ...(request.mimeType === undefined ? {} : { declaredMimeType: request.mimeType }) };
	}
	const raw = request.data as string;
	const dataUri = /^data:([^;,]+)?(?:;[^;,]+)*;base64,/i.exec(raw);
	if (dataUri !== null) {
		const declaredMimeType = request.mimeType ?? dataUri[1];
		return {
			bytes: fromBase64(raw.slice(dataUri[0].length).replace(/\s+/g, "")),
			...(declaredMimeType === undefined ? {} : { declaredMimeType }),
		};
	}
	if (request.encoding === "utf8") {
		return {
			bytes: new TextEncoder().encode(raw),
			...(request.mimeType === undefined ? {} : { declaredMimeType: request.mimeType }),
		};
	}
	const binaryMime =
		request.mimeType !== undefined &&
		!request.mimeType.toLowerCase().startsWith("text/") &&
		request.mimeType.toLowerCase() !== "application/json";
	if (request.encoding === "base64" || (request.encoding === undefined && binaryMime)) {
		const cleaned = raw.replace(/\s+/g, "");
		if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
			throw new TypeError("saveOutput expected valid base64 data");
		}
		return {
			bytes: fromBase64(cleaned),
			...(request.mimeType === undefined ? {} : { declaredMimeType: request.mimeType }),
		};
	}
	return {
		bytes: new TextEncoder().encode(raw),
		...(request.mimeType === undefined ? {} : { declaredMimeType: request.mimeType }),
	};
}

const RESERVED_OUTPUT_FILENAME = /^(?:output\.txt|omitted\.txt|image-\d+\..+)$/i;

function assertNotReservedOutputFilename(fileName: string): void {
	if (RESERVED_OUTPUT_FILENAME.test(fileName)) {
		throw new Error(
			`saveOutput filename ${JSON.stringify(fileName)} is reserved for codemode output files (output.txt, omitted.txt, image-<n>.*); choose another name`,
		);
	}
}

function sanitizeOutputFilename(raw: string): string | undefined {
	const base = documentFilename(raw)
		.replace(/[\x00-\x1f/\\]/g, "")
		.trim();
	if (base === "" || base === "." || base === "..") return undefined;
	return base;
}
