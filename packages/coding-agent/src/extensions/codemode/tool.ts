/**
 * The `codemode` tool: the model writes JavaScript that calls other tools. Scripts use `tools`,
 * `ALL_TOOLS`, `text()`, `image()`, `show()`, `exit()`, `store()`/`load()`, `console.*`, and `return <value>`,
 * may start with a `// @options:` line, and reach the model catalog, classifiers, and image models
 * through `models.*`. Results start with a "Script completed" or "Script failed" header.
 *
 * Scripts can call the session's nested tools, as allowed by `callers` and `exposure`, also one
 * registered while the script runs. A call under a pending namespace (`pi.registerPendingNamespace()`)
 * waits for the namespace's tools. Nested calls run through the agent loop's tool
 * pipeline (`ctx.executeTool`), so validation, `tool_call`/`tool_result` hooks, and permission
 * checks apply exactly as for direct calls. Only the script's output reaches the model; nested
 * results do not.
 *
 * Nested results are handed to the script as follows:
 * - A tool that declares `outputSchema` resolves to its `structuredContent`, also for error
 *   results that carry one. A cut `read` can resolve to all its text. `show(call)` prints the
 *   short page and continuation notice; `text()` and `return` use the value as given.
 * - Any other tool resolves to its text content as one string.
 * - A failed, blocked, or invalid call rejects with an Error carrying the tool's error text.
 *
 * A script that fails returns a normal error result that keeps its partial output, followed by
 * "Script error:" and the error. `store(key, value)` and `load(key)` keep JSON values across
 * calls; successful scripts append their writes to the session as `codemode-store` custom entries,
 * so each branch sees the values written on its own path.
 */

import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CodemodeJsonSchema, CodemodeTool, ParsedCodemodeSource } from "@earendil-works/pi-codemode";
import {
	codemodeMember,
	codemodeToolNames,
	describeToolOutput,
	toCodemodeIdentifier,
} from "@earendil-works/pi-codemode/declarations";
import { CODEMODE_DESCRIPTION, codemodeSection, type DiscoveryNamespace } from "@earendil-works/pi-codemode/discovery";
import { CODEMODE_SOURCE_GRAMMAR } from "@earendil-works/pi-codemode/source";
import { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS } from "@earendil-works/pi-codemode/store-limits";
import { type Static, Type } from "typebox";
import { getDocsPath } from "../../config.ts";
import type {
	ExtensionMode,
	PendingNamespace,
	ToolDefinition,
	ToolInfo,
	ToolLoadout,
	ToolLoadoutChanges,
	ToolNamespace,
} from "../../core/extensions/types.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import type { NormalizedBuildSystemPromptOptions } from "../../core/system-prompt.ts";
import { allowsModelCaller, allowsToolCaller } from "../../core/tool-callers.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "../../core/tools/tool-definition-wrapper.ts";
import { codemodeDirectCallError } from "../tool-search/tool.ts";
import { loadCodemodeExecutor } from "./execute.lazy.ts";
import { codemodeRenderers } from "./renderer.ts";

export const CODEMODE_TOOL_NAME = "codemode";

/** The mode that produced each prompt's codemode section, including SDK overrides. */
export const codemodePromptModes = new WeakMap<NormalizedBuildSystemPromptOptions["sections"], CodemodeMode>();

/** Session-local catalogs to revalidate before a script looks up tools. */
export const codemodeRefreshTools = new WeakMap<
	object,
	(
		select: (namespaces: ToolNamespace[]) => readonly DiscoveryNamespace[],
		remainingMs: number,
		signal: AbortSignal,
	) => Promise<void>
>();

/** Only the latest unconsumed parser rejection, owned by a live session or a standalone tool. */
export const codemodeRepairs = new WeakMap<
	object,
	ParsedCodemodeSource & { id: string; sessionId?: string; leafId?: string | null }
>();

/** Custom entry type holding one script's `store()` writes: {@link CodemodeStoreEntryData}. */
export const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";

/** Custom message type of the completion message a background script delivers. */
export const CODEMODE_BACKGROUND_COMPLETION_TYPE = "codemode-background";

export interface CodemodeStoreEntryData {
	set: Record<string, unknown>;
	delete: string[];
}

/** The part of the model registry that scripts reach through `models`. */
export type CodemodeModelRuntime = Pick<
	ModelRegistry,
	"getModelsOfType" | "getAvailableOfType" | "getModelOfType" | "classify" | "generateImages"
>;

/** Keep the start receipt and the prompt aligned with the lifetime of the host. */
export function oneShotBackgroundGuidance(
	mode: ExtensionMode,
	options: Pick<CodemodeToolOptions, "hostWaits">,
): string | undefined {
	if (options.hostWaits || (mode !== "print" && mode !== "json")) return undefined;
	return "This one-shot invocation cancels unfinished background Codemode scripts on exit, without delivering their results or saving their store writes. Run scripts in the foreground when you need the result.";
}

export interface CodemodeToolOptions {
	/** The host keeps print/JSON sessions alive to receive background completions. */
	hostWaits?: boolean;
	/** Session tool names and metadata for diagnostics about calls to unavailable tools. */
	getSessionTools?: () => { all: ToolInfo[]; active: string[] };
	/** Invalidate script declarations on registration, including same-name replacements. */
	getToolRegistryVersion?: () => number;
	/** Namespace of a tool, for `api()` and `searchTools()`. */
	getToolNamespace?: (toolName: string) => ToolNamespace | undefined;
	/**
	 * Namespaces whose tools are still coming (`pi.getPendingNamespaces()`). A script may call their tools before they
	 * are registered, and its lookups that name one wait for it. Without it, no namespace is pending.
	 */
	getPendingNamespaces?: () => readonly PendingNamespace[];
	/** Prompt guidelines of every tool, by tool name, shown with declarations by `api()`, `describeTool()` and `ALL_TOOLS`. */
	getToolGuidelines?: () => ReadonlyMap<string, readonly string[]>;
	/**
	 * Expose the `models` namespace to scripts, backed by the session's model registry
	 * (`ctx.modelRegistry`). Without it, `models` is not declared.
	 */
	models?: boolean;
	/**
	 * Persists `store()` writes as a session custom entry. Without it, writes last only for the
	 * current script; `load()` still reads entries already on the branch.
	 */
	appendEntry?: (customType: string, data: CodemodeStoreEntryData) => void;
	/** How the tool presents the loadout while active (the `codemode.mode` setting). Default: `on`. */
	getMode?: () => CodemodeMode;
	/**
	 * The direct tools active when the last `codemode` section was written. Mode `only` hides only these, since the
	 * section lists no other (a direct MCP server connecting meanwhile, a tool activated during a run). Unset or
	 * undefined: every active direct tool.
	 */
	getListedTools?: () => ReadonlySet<string> | undefined;
}

const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };
const HANDLE_FIELDS = {
	handle: Type.String(),
	mimeType: Type.String(),
	note: Type.String(),
};
const VIDEO_HANDLE_SCHEMA = Type.Object({ type: Type.Literal("video"), ...HANDLE_FIELDS });
const DOCUMENT_HANDLE_SCHEMA = Type.Object({
	type: Type.Literal("document"),
	filename: Type.String(),
	...HANDLE_FIELDS,
});

export const codemodeSchema = Type.Object({
	code: Type.String({
		description: "Raw JavaScript source.",
	}),
});

export type CodemodeToolInput = Static<typeof codemodeSchema>;

export type CodemodeNestedCallStatus = "running" | "ok" | "error" | "cancelled";

export interface CodemodeNestedCall {
	/** Tool call id of the nested call, `<codemode call id>/<n>`. */
	id: string;
	name: string;
	/** Compact JSON of the arguments, truncated for display. */
	args: string;
	status: CodemodeNestedCallStatus;
	durationMs?: number;
	/** Error text, truncated for display. */
	error?: string;
	/** Cost in USD of a `models.*` call that reported usage. */
	cost?: number;
}

export interface CodemodeToolDetails {
	calls: CodemodeNestedCall[];
	/** Bounded first line of the script failure, independent of printed or truncated output. */
	errorPreview?: string;
	/** Set on the receipt of a background script: the run whose completion carries the result. */
	background?: { runId: string };
	/** Temp file with the full text output, when the output was truncated. */
	fullOutputPath?: string;
	/** Temp file containing only the text omitted between the visible head and tail. */
	omittedOutputPath?: string;
}

export const codemodeToolSystemPromptContribution = {
	snippet: "Run JavaScript that calls other tools",
	guidelines: [
		"Batch independent calls directly or in codemode with show() or Promise.allSettled(), not fail-fast Promise.all(). Use codemode for chains, loops or filtering. Keep dependent calls and shared-state mutations ordered.",
		"Emit only what the next decision needs: filter, slice, or aggregate read/bash outputs inside codemode instead of dumping whole files or logs back to the model; print small look-ups with show(...calls) and concise slices with text(value), not whole allSettled receipts or JSON-wrapped dumps.",
	],
} as const;

/**
 * The reference for scripts: globals, tool results, `store()`, the `models` API, and limits.
 * The path differs per installed release, so the tool description never contains it: a changed
 * description redeclares the tool. Scripts get it from `models.docs()`, and errors name it.
 */
export const CODEMODE_DOCS_PATH = join(getDocsPath(), "codemode.md");

/** The fixed part of the description; the details live in {@link CODEMODE_DOCS_PATH}. */
function describeScripts(models: boolean): string {
	return [
		CODEMODE_DESCRIPTION,
		"- `await show(tools.read({ path }), tools.grep({ pattern }))` prints each result or error (a short page for unpaged `read`) and returns `Promise.allSettled()` results. Keep ordered and state-changing calls out of it. Prefer either for independent calls: `Promise.all()` fails fast on one missing file.",
		'- Use `// @options: {"background": true}` to return a receipt. The result arrives as a message if the session stays open. Output defaults to 6000 tokens.',
		`- \`store()\` limits (UTF-16 code units): ${MAX_STORE_VALUE_CHARS} per serialized JSON value; ${MAX_STORE_TOTAL_CHARS} per script for pending keys plus their serialized JSON values. Stored history does not count. Delete a key with \`store(key, undefined)\`.`,
		"- Unless a callable tool uses that name, `await tools.tool_search({ query, limit?, namespace? })` aliases `searchTools()` without loading tools.",
		models
			? "`models`: classifiers and image generation. Read Pi's docs/codemode.md first; `await models.docs()` returns its absolute path."
			: "Read Pi's docs/codemode.md for details.",
	].join("\n");
}

/**
 * What a script sees of a tool: its description followed by its prompt guidelines, which the system
 * prompt only has for declared tools. Tools without an output schema resolve to their text output.
 */
export function toCodemodeDeclaration(
	tool: Pick<AgentTool, "name" | "description" | "parameters" | "outputSchema">,
	guidelines: readonly string[] = [],
): Omit<CodemodeTool, "execute"> {
	const bullets = guidelines.flatMap((guideline) => (guideline.trim() ? [`- ${guideline.trim()}`] : []));
	let outputSchema = (tool.outputSchema as CodemodeJsonSchema | undefined) ?? TEXT_OUTPUT_SCHEMA;
	// The public read schema describes the host attachment. Scripts only receive a run-local handle.
	if (tool.name === "read" && typeof outputSchema === "object" && Array.isArray(outputSchema.anyOf)) {
		const variants: { properties?: { type?: { const?: string } } }[] = outputSchema.anyOf;
		outputSchema = {
			...outputSchema,
			anyOf: variants.map((variant) => {
				const type = variant.properties?.type?.const;
				if (type === "video") return VIDEO_HANDLE_SCHEMA;
				if (type === "document") return DOCUMENT_HANDLE_SCHEMA;
				return variant;
			}),
		};
	}
	return {
		name: tool.name,
		description: bullets.length > 0 ? `${tool.description.trim()}\n\n${bullets.join("\n")}` : tool.description,
		inputSchema: tool.parameters as CodemodeJsonSchema,
		outputSchema,
	};
}

/** Scripts cannot run codemode recursively. */
export function getCodemodeCallableTools(tools: readonly AgentTool[]): AgentTool[] {
	return tools.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);
}

/**
 * The `codemode` prompt section: the namespaces of the tools scripts can call, one line each, and the names of the
 * other tools, with declarations within `budget` (estimated tokens). Direct tools hidden by mode `only` get their
 * declarations regardless of budget. Deferred tools contribute only their namespaces. Pending namespaces are listed
 * too, as connecting while none of their tools are listed.
 */
export function createCodemodeSection(
	tools: readonly ToolInfo[],
	pending: readonly PendingNamespace[],
	active: ReadonlySet<string>,
	mode: CodemodeMode,
	budget: number,
): string | undefined {
	const hidden = (tool: ToolInfo) => mode === "only" && isCodemodeHiddenDirectTool(tool, active);
	const listed = tools.filter((tool) => isCodemodeListedTool(tool, active, mode));
	const namespaces = new Map<string, DiscoveryNamespace>(
		listed.flatMap((tool) => (tool.namespace ? [[tool.namespace.name, tool.namespace] as const] : [])),
	);
	for (const { namespace } of pending) {
		namespaces.set(namespace.name, { ...(namespaces.get(namespace.name) ?? namespace), pending: true });
	}
	return codemodeSection(
		{
			tools: listed
				.filter((tool) => tool.exposure !== "deferred")
				.map((tool) => ({
					...toCodemodeDeclaration(tool, tool.promptGuidelines),
					namespace: tool.namespace?.name,
				})),
			namespaces: [...namespaces.values()],
		},
		budget,
		new Set(listed.filter(hidden).map((tool) => tool.name)),
		codemodeToolNames(
			tools.filter(
				(tool) =>
					tool.name !== CODEMODE_TOOL_NAME && allowsToolCaller(tool.callers, tool.exposure, active.has(tool.name)),
			),
		),
	);
}

/** Whether the codemode section replaces this direct tool's model declaration in mode `only`. */
export function isCodemodeHiddenDirectTool(tool: ToolInfo, active: ReadonlySet<string>): boolean {
	return (
		tool.name !== CODEMODE_TOOL_NAME &&
		tool.exposure === "direct" &&
		active.has(tool.name) &&
		allowsToolCaller(tool.callers, tool.exposure, true) &&
		allowsModelCaller(tool.callers, tool.exposure)
	);
}

/** Whether the tool is represented in the codemode section, even when only its namespace is listed. */
export function isCodemodeListedTool(tool: ToolInfo, active: ReadonlySet<string>, mode: CodemodeMode): boolean {
	const isActive = active.has(tool.name);
	if (tool.name === CODEMODE_TOOL_NAME || !allowsToolCaller(tool.callers, tool.exposure, isActive)) return false;
	return (
		tool.exposure === "codemode" ||
		tool.exposure === "deferred" ||
		(tool.exposure === "direct" && (mode === "only" || !isActive || !allowsModelCaller(tool.callers, tool.exposure)))
	);
}

/**
 * A declared tool's description followed by how scripts call it and what the call resolves to, or undefined for a tool
 * that resolves to text unless its alias belongs to another tool. The arguments are the tool's declared parameters.
 */
function describeScriptCall(tool: AgentTool, jsName: string): string | undefined {
	const output = describeToolOutput(tool.name, toCodemodeDeclaration(tool).outputSchema);
	const identifier = toCodemodeIdentifier(tool.name);
	if (output === undefined && jsName === identifier) return undefined;
	const target = identifier === tool.name ? "" : ` \`${codemodeMember(jsName)}\``;
	return `${tool.description.trim()}\n\nCodemode${target} returns ${output ?? "text"}.`;
}

/**
 * How the codemode tool presents tools that are both declared and callable from scripts:
 * - `on`: the descriptions of those that do not resolve to their text say how scripts call them and what the call
 *   resolves to; the `codemode` section lists callable tools the model is not offered.
 * - `only`: requests leave out the declarations of active `direct` tools; the `codemode` section lists them.
 */
function prepareCodemodeLoadout(loadout: ToolLoadout, options: CodemodeToolOptions): ToolLoadoutChanges {
	scheduleStandby();
	const mode = options.getMode?.() ?? SETTINGS_DEFAULTS.codemode.mode;
	const callable = codemodeToolNames(getCodemodeCallableTools(loadout.callable));
	const declared = loadout.declared.filter((tool) => callable.has(tool.name));
	if (mode === "only") {
		const listed = options.getListedTools?.();
		return {
			hiddenDeclarations: declared
				.filter((tool) => loadout.getExposure(tool.name) === "direct" && (listed?.has(tool.name) ?? true))
				.map((tool) => tool.name),
		};
	}
	return {
		descriptions: Object.fromEntries(
			declared.flatMap((tool) => {
				const description = describeScriptCall(tool, callable.get(tool.name)!);
				return description === undefined ? [] : [[tool.name, description]];
			}),
		),
	};
}

let warming = false;

// Only active tools prepare loadouts. Coalesce simultaneous loadout rebuilds without blocking startup.
function scheduleStandby(): void {
	if (warming || process.versions.bun) return;
	warming = true;
	setImmediate(() => {
		void loadCodemodeExecutor()
			.then(({ warmCodemodeStandby }) => warmCodemodeStandby())
			.catch(() => undefined)
			.finally(() => {
				warming = false;
			});
	}).unref();
}

export function createCodemodeToolDefinition(
	options: CodemodeToolOptions = {},
): ToolDefinition<typeof codemodeSchema, CodemodeToolDetails | undefined> {
	const standalone = {};
	return {
		name: CODEMODE_TOOL_NAME,
		label: CODEMODE_TOOL_NAME,
		description: describeScripts(options.models === true),
		promptSnippet: codemodeToolSystemPromptContribution.snippet,
		promptGuidelines: [...codemodeToolSystemPromptContribution.guidelines],
		parameters: codemodeSchema,
		// Scripts must not start other scripts.
		exposure: "model-only",
		callers: ["model"],
		prepareLoadout: (loadout) => prepareCodemodeLoadout(loadout, options),
		directCallError: codemodeDirectCallError,
		// A script waits for the tools it calls through pending namespaces itself, so nothing has to be registered
		// before it starts.
		reachesTools: () => [],
		// Capable models write the script as raw text instead of a JSON-escaped string.
		constrainedSampling: { type: "grammar", variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
		// A call may arrive before speculative warmup finishes.
		execute: async (toolCallId, params, signal, onUpdate, ctx) =>
			(await loadCodemodeExecutor()).executeCodemode(toolCallId, params, signal, onUpdate, ctx, options, standalone),
		...codemodeRenderers,
	};
}

/** Create the codemode tool as an AgentTool. The script can call whatever tools the agent loop provides. */
export function createCodemodeTool(options: CodemodeToolOptions = {}): TypeBoxAgentTool<typeof codemodeSchema> {
	const definition = createCodemodeToolDefinition(options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, { promptSnippet: definition.promptSnippet, promptGuidelines: definition.promptGuidelines });
	return tool;
}
