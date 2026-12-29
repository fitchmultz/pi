/**
 * What the model reads about code mode: the tool's fixed description (the script environment and `api()`, which looks
 * up APIs), and the `codemode` prompt section, which says what the tools the model is offered resolve to in scripts
 * and lists the namespaces of the other tools scripts can call, one line each, and the names of the other tools, with
 * declarations only within a token budget (none by default). Every
 * selected extension's namespace is listed whether or not it has tools yet, so the section stays the same when an
 * extension's deferred tools come and go (an MCP server connecting); the tool's description never changes.
 */
import type { CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import { renderToolSample, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import {
	CODEMODE_DESCRIPTION,
	type DiscoveryCatalog,
	offeredToolsLine,
	codemodeSection as renderCodemodeSection,
} from "@earendil-works/pi-codemode/discovery";
import { declaredNamespaces } from "../harness/namespaces.ts";
import type { Agent, Extension, ToolNamespace, ToolRegistration } from "../harness/types.ts";
import { TOOL_SEARCH_TOOL_NAME } from "../tool-search/tool-search.ts";
import { readScriptOutputSchema, readStructuredOutputSchema } from "../tools/read-output.ts";
import { CODEMODE_INTERNAL_PREFIX, MODELS_DESCRIPTION } from "./models.ts";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "./output.ts";

/**
 * Default token budget of the tool declarations in the `codemode` section: none, so the section lists namespaces and
 * tool names, and scripts look up APIs with `api()`.
 */
export const DEFAULT_CODEMODE_INLINE_BUDGET = 0;
export const CODEMODE_TOOL_NAME = "codemode";

const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };

/** The code mode tool's description: the script environment and its globals, the same for every conversation. */
export function codemodeDescription(models: boolean): string {
	return [
		CODEMODE_DESCRIPTION.replace('"max_output_tokens": 10000', `"max_output_tokens": ${DEFAULT_MAX_OUTPUT_TOKENS}`),
		'- Use `// @options: {"background": true}` to run the script in the background and return a receipt immediately; its result arrives as a follow-up message when it finishes.',
		"- The script survives a restart: it resumes where it was, without running finished calls again.",
		'- `const result = await saveOutput({ filename, data, encoding: "base64" })` saves binary output; use `"utf8"` for text. Files go in the run output directory, using only the last component of `path` or `filename`. Return a media result to attach it, or reopen it with `await tools.read({ blobRef: result.handle })` in this run.',
		"- Print look-ups with `await show(tools.read({ path }), tools.grep({ pattern }))`, not `text(await ...)` or `Promise.all`, which stop at the first failed call. It prints each result under its call, a failed call as `FAILED:` and its error, and returns the `Promise.allSettled` results. The calls run concurrently: keep ordered and state-changing calls out of it.",
		"- `await tools.tool_search({ query, limit?, namespace? })` returns the same ranked matches as `searchTools()` without loading tools for the model.",
		...(models ? [MODELS_DESCRIPTION] : []),
	].join("\n");
}

/** What a script sees of a tool: its declaration. Tools without an output schema resolve to their text output. */
export function declarationOf(tool: ToolRegistration): {
	name: string;
	description: string;
	inputSchema: CodemodeJsonSchema;
	outputSchema: CodemodeJsonSchema;
} {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters as CodemodeJsonSchema,
		outputSchema:
			tool.structuredOutputSchema === readStructuredOutputSchema
				? (readScriptOutputSchema as CodemodeJsonSchema)
				: ((tool.structuredOutputSchema as CodemodeJsonSchema | undefined) ?? TEXT_OUTPUT_SCHEMA),
	};
}

/** `toolSample` of a tool: its description and TypeScript declaration. */
export function sampleOf(tool: ToolRegistration): string {
	return renderToolSample(declarationOf(tool));
}

/**
 * What `api()` and the other discovery globals answer from for `agent`: the tools its scripts can call, each in its
 * extension's namespace, and the namespaces its extensions declare. A subagent tool can hand a child
 * `discover(discoveryCatalog(agent), "api", namespaces)` so it starts with the APIs its task needs.
 */
export function discoveryCatalog(agent: Agent): DiscoveryCatalog {
	const namespaces = namespacesOf(agent.extensions);
	return {
		tools: agent.callable
			.filter((tool) => !tool.name.startsWith(CODEMODE_INTERNAL_PREFIX) && !isSearchIdentifier(tool.name))
			.map((tool) => ({ ...declarationOf(tool), namespace: namespaces.get(tool.name)?.name })),
		namespaces: declaredNamespaces(agent.extensions),
	};
}

/**
 * The namespace of each tool the extensions bring, by tool name: its own `namespace`, else its extension's. A tool
 * several extensions name belongs to the first one's (with none when it and the first declare none).
 */
export function namespacesOf(extensions: readonly Extension[]): ReadonlyMap<string, ToolNamespace> {
	const namespaces = new Map<string, ToolNamespace>();
	const seen = new Set<string>();
	for (const extension of extensions)
		for (const tool of extension.tools ?? []) {
			if (seen.has(tool.name)) continue;
			seen.add(tool.name);
			const namespace = tool.namespace ?? extension.namespace;
			if (namespace !== undefined) namespaces.set(tool.name, namespace);
		}
	return namespaces;
}

/**
 * The `codemode` section: what the `offered` tools (offered to the model, callable by scripts too) resolve to in
 * scripts when that is not their text, which their declarations do not say (see `offeredToolsLine` of pi-codemode);
 * then the names of the `tools` scripts can call that have no namespace, then every namespace the selected
 * `extensions` declare, by name, one line each with its description, and tool declarations as far as `budget` allows
 * (see `codemodeSection` of pi-codemode). The text changes only with the namespaces and the tools. `undefined`
 * without any of them.
 */
export function codemodeSection(
	tools: readonly ToolRegistration[],
	extensions: readonly Extension[],
	budget: number,
	offered: readonly ToolRegistration[] = [],
): string | undefined {
	const namespaces = namespacesOf(extensions);
	const parts = [
		offeredToolsLine(offered.map(declarationOf)),
		renderCodemodeSection(
			{
				tools: tools.map((tool) => ({ ...declarationOf(tool), namespace: namespaces.get(tool.name)?.name })),
				namespaces: declaredNamespaces(extensions),
			},
			budget,
		),
	].filter((part) => part !== undefined);
	return parts.length === 0 ? undefined : parts.join("\n");
}

/** Whether the tool occupies the script search alias. */
export function isSearchIdentifier(name: string): boolean {
	return toCodemodeIdentifier(name) === TOOL_SEARCH_TOOL_NAME;
}
