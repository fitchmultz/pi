/**
 * Tool discovery for code mode hosts: what the model is told up front (the tool's description and the `codemode`
 * prompt section listing namespaces), and the answers of the discovery globals and of a host's tool search over one
 * catalog of tools and namespaces. `api(...)` is the one scripts are told about; `searchTools()`, `describeTool()`
 * and `describeNamespace()` keep answering for scripts written against them.
 *
 * `api()` answers in compact TypeScript: one line per type, parameter notes as `/* ... *\/` comments, the first
 * sentence of a description in lists and the whole description when a tool is asked for by name. A namespace too
 * large to show whole is shown as an index of its tool names.
 */

import { describeToolOutput, renderToolEntry, renderToolSample, resolveSchemaRef } from "./declarations.ts";
import { codemodeMember, codemodeToolNames, toCodemodeIdentifier } from "./names.ts";
import {
	namedByQuery,
	rankSearch,
	type SearchDocument,
	type SearchMatch,
	searchQuery,
	toolSearchText,
	unknownQueryNames,
} from "./ranking.ts";
import type { CodemodeTool } from "./types.ts";

export { tokenize, toolSearchText } from "./ranking.ts";

/** A tool in a {@link DiscoveryCatalog}: its declaration and the name of its namespace. */
export type DiscoveryTool = Pick<CodemodeTool, "name" | "description" | "inputSchema" | "outputSchema"> & {
	readonly namespace?: string;
};

/**
 * A namespace in a {@link DiscoveryCatalog}. `aliases` are other names scripts may look it up by. `pending`: its tools
 * may still arrive (an MCP server connecting), so a script may call them before they are listed
 * (`CodemodeExecuteOptions.pendingNamespaces`); while the catalog has none of them, it is listed as connecting.
 */
export type DiscoveryNamespace = {
	readonly name: string;
	readonly description?: string;
	readonly instructions?: string;
	readonly aliases?: readonly string[];
	readonly pending?: boolean;
};

/** What the discovery globals answer from: the tools a script can call and the namespaces they belong to. */
export type DiscoveryCatalog = {
	readonly tools: readonly DiscoveryTool[];
	readonly namespaces: readonly DiscoveryNamespace[];
};

/** The discovery globals {@link discover} answers, called with spread arguments. */
export const DISCOVERY_GLOBALS = ["api", "searchTools", "describeTool", "describeNamespace"] as const;

/** One of {@link DISCOVERY_GLOBALS}. */
export type DiscoveryGlobal = (typeof DISCOVERY_GLOBALS)[number];

/** Results of `searchTools()` unless it says `limit`. */
const DEFAULT_SEARCH_LIMIT = 8;

/** Answer from the current tools, resolving explicit scopes against the catalog used to choose which namespaces to wait for. */
export function discover(
	catalog: DiscoveryCatalog,
	global: DiscoveryGlobal,
	args: readonly unknown[],
	beforeWait: DiscoveryCatalog = catalog,
): unknown {
	switch (global) {
		case "api":
			return answerApi(catalog, args.flat(), beforeWait);
		case "searchTools":
			return searchTools(catalog, args, beforeWait);
		case "describeTool":
			return describeTool(catalog, args[0]);
		case "describeNamespace":
			return describeNamespace(catalog, args[0], beforeWait);
	}
}

/**
 * The code mode tool's description, the same for every conversation: the script environment and `api()`. Hosts
 * append their extras (the `models` API, a docs path) and list the tools in the `codemode` prompt section
 * ({@link codemodeSection}).
 */
export const CODEMODE_DESCRIPTION = `Run JavaScript in a sandbox: the input is the raw body of an async function (not JSON, no code fence). Tools are \`await tools.<name>(args)\`: the tools you are offered, and the tools and namespaces in the \`codemode\` section. Calls resolve to JSON values, or text for tools without an output type, and reject on failure, unless a tool with an output type resolves with a value reporting it (check its fields). Only what you \`return\` or \`text()\` comes back, so filter, join and count inside the script. The sandbox is plain JavaScript without Node or browser APIs (no \`process\`, \`require\`, \`fs\`, \`fetch\` or timers): reach files, commands and the network through tools.
Before first use, \`return await api(...)\` shows APIs: a namespace (signatures, or its tool names when it is large), tools by name (with their whole documentation), or \`{ query: "what you want to do", namespace? }\` to search. Ask for everything you need in one call; "…" marks text cut short.
Also: \`console.log()\`, \`image(dataUrlOrImageBlock)\`, \`exit()\`, \`store(key, value)\`/\`load(key)\` across calls, an optional first line \`// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}\`.`;

/** How a pending namespace without listed tools is marked where it is listed: what a script can do about it. */
const PENDING_NOTE = "connecting: its tools are not listed yet; a call to one by name waits for it";

/** Characters per token when estimating the cost of a declaration in the `codemode` section. */
const CHARS_PER_TOKEN = 4;

/**
 * Characters of the namespace lines together. Descriptions shrink evenly to fit, as the coding agent's MCP server list
 * does, so hundreds of namespaces do not flood the prompt; names are always listed.
 */
const NAMESPACE_LINES_CHARS = 4096;

/** A tool's declaration in the `codemode` section, and its estimated tokens. */
type SectionEntry = { name: string; text: string; cost: number };

/**
 * The `codemode` prompt section: the names of the catalog's tools without a namespace, then the catalog's namespaces
 * by name, one line each with its description. Declarations follow (tools without a namespace first, then each
 * namespace's under its line) as far as `budget` (estimated tokens) allows, and always for the tools in `inline`; a
 * tool shown with its declaration is not named. For a partial listing, pass the keys of the full callable set.
 * Hosts pick the tools and namespaces; `undefined` when there are none.
 */
export function codemodeSection(
	catalog: DiscoveryCatalog,
	budget: number,
	inline: ReadonlySet<string> = new Set(),
	keys = codemodeToolNames(catalog.tools),
): string | undefined {
	if (catalog.tools.length === 0 && catalog.namespaces.length === 0) return undefined;
	const namespaces = [...catalog.namespaces].sort((a, b) => a.name.localeCompare(b.name));
	const ungrouped: SectionEntry[] = [];
	const groups = new Map(namespaces.map((namespace) => [namespace.name, [] as SectionEntry[]]));
	for (const tool of catalog.tools) {
		const text = renderToolEntry(tool, keys.get(tool.name)!);
		const group = (tool.namespace === undefined ? undefined : groups.get(tool.namespace)) ?? ungrouped;
		group.push({ name: tool.name, text, cost: Math.ceil(text.length / CHARS_PER_TOKEN) });
	}
	const budgeted = [ungrouped, ...groups.values()].map((entries) => entries.filter(({ name }) => !inline.has(name)));
	const shown = new Set([...selectDeclarations(budgeted, budget), ...inline]);

	const declarations = (entries: readonly SectionEntry[]) =>
		entries.filter(({ name }) => shown.has(name)).map(({ text }) => `\n${text}\n`);
	const lines = declarations(ungrouped);
	const unlisted = ungrouped.filter(({ name }) => !shown.has(name));
	if (unlisted.length > 0) {
		lines.push(
			`Tools scripts can call: ${unlisted.map(({ name }) => codemodeMember(keys.get(name)!, "")).join(", ")}`,
		);
	}
	if (namespaces.length > 0)
		lines.push(
			'Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:',
		);
	const heads = namespaces.map((namespace) =>
		isConnecting(namespace, groups.get(namespace.name)!) ? `${namespace.name} (${PENDING_NOTE})` : namespace.name,
	);
	// Each description also takes a ": " separator.
	const names = heads.reduce((chars, head) => chars + head.length + 3, 0);
	const perLine = Math.floor((NAMESPACE_LINES_CHARS - names) / Math.max(namespaces.length, 1)) - 2;
	namespaces.forEach((namespace, index) => {
		const whole = namespace.description?.trim().replace(/\s+/g, " ") ?? "";
		const summary = whole.length <= perLine ? whole : perLine > 1 ? `${whole.slice(0, perLine - 1).trimEnd()}…` : "";
		lines.push(`- ${heads[index]}${summary ? `: ${summary}` : ""}`, ...declarations(groups.get(namespace.name)!));
	});
	return lines.join("\n");
}

/** Whether a namespace shows as connecting: it is pending and none of its tools are there yet. */
function isConnecting(namespace: DiscoveryNamespace, tools: readonly unknown[]): boolean {
	return namespace.pending === true && tools.length === 0;
}

/**
 * The namespaces a discovery call names, for a host to wait for those still pending before it answers: a namespace or
 * a namespace's tool by name (`api("blender")`, `api("blender.render")`, `describeTool("mcp__blender__render")`), or
 * the namespace of a search within one. A search across namespaces names none: it answers from what is there, listing
 * the connecting namespaces it could not search.
 */
export function namedNamespaces(
	catalog: DiscoveryCatalog,
	global: DiscoveryGlobal,
	args: readonly unknown[],
): DiscoveryNamespace[] {
	const named = new Set<DiscoveryNamespace>();
	const byName = (name: unknown) => {
		if (typeof name !== "string") return;
		const wanted = looseName(name);
		for (const namespace of catalog.namespaces) {
			const aliases = [namespace.name, ...(namespace.aliases ?? [])].map(looseName);
			if (aliases.some((alias) => wanted === alias || wanted.startsWith(`${alias}__`))) named.add(namespace);
		}
	};
	const [first, second] = args as [unknown, { namespace?: unknown } | undefined];
	switch (global) {
		case "api":
			for (const arg of args.flat()) {
				if (!isObject(arg)) byName(arg);
				else if (typeof arg.namespace === "string") {
					for (const namespace of scopedNamespaces(catalog, arg.namespace)) named.add(namespace);
				}
			}
			break;
		case "searchTools":
			return typeof second?.namespace === "string" ? scopedNamespaces(catalog, second.namespace) : [];
		case "describeTool":
			byName(first);
			break;
		case "describeNamespace":
			return typeof first === "string" ? scopedNamespaces(catalog, first).slice(0, 1) : [];
	}
	return [...named];
}

/**
 * What the tools the model is offered resolve to in scripts, in one line, for hosts whose tool declarations do not say
 * it: ``In scripts, the tools you are offered resolve to text, except: `tools.bash()` to `{ output, exit_code }`.``
 * Without it, models guess (a string, the page a direct call shows) and spend a script finding out. Tools that resolve
 * to their text are left out, so a host with text tools only pays nothing; tools whose results look the same (the
 * MCP tools of servers without output schemas) share one entry. `undefined` when every tool resolves to text.
 */
export function offeredToolsLine(tools: readonly Pick<CodemodeTool, "name" | "outputSchema">[]): string | undefined {
	const callsByShape = new Map<string, string[]>();
	const keys = codemodeToolNames(tools);
	for (const tool of tools) {
		const shape = describeToolOutput(tool.name, tool.outputSchema);
		if (shape === undefined) continue;
		const calls = callsByShape.get(shape) ?? [];
		if (calls.length === 0) callsByShape.set(shape, calls);
		calls.push(`\`${codemodeMember(keys.get(tool.name)!)}()\``);
	}
	if (callsByShape.size === 0) return undefined;
	const entries = [...callsByShape].map(([shape, calls]) => `${calls.join(", ")} to ${shape}`);
	return `In scripts, the tools you are offered resolve to text, except: ${entries.join("; ")}.`;
}

/**
 * The declarations that fit the budget: in each round every group (tools without a namespace first, then namespaces
 * by name) places its cheapest remaining tool; a group whose next tool does not fit drops out while the others
 * continue. Every namespace is represented before any namespace is complete.
 */
function selectDeclarations(groups: readonly (readonly SectionEntry[])[], budget: number): Set<string> {
	const queues = groups.map((entries) => [...entries].sort((a, b) => a.cost - b.cost));
	const shown = new Set<string>();
	let remaining = budget;
	let active = queues.filter((queue) => queue.length > 0);
	while (active.length > 0) {
		active = active.filter((queue) => {
			const next = queue[0]!;
			if (next.cost > remaining) return false;
			remaining -= next.cost;
			shown.add(next.name);
			queue.shift();
			return queue.length > 0;
		});
	}
	return shown;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `searchTools(query, { limit?, namespace? })`: the best matches, each with its declaration. */
function searchTools(
	catalog: DiscoveryCatalog,
	args: readonly unknown[],
	beforeWait: DiscoveryCatalog,
): { name: string; description: string }[] {
	const [query, options] = args as [unknown, { limit?: unknown; namespace?: unknown } | undefined];
	if (typeof query !== "string") throw new Error("searchTools() expects a query string");
	const limit = options?.limit ?? DEFAULT_SEARCH_LIMIT;
	if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
		throw new Error("searchTools() limit must be a positive integer");
	}
	const namespace = options?.namespace;
	if (namespace !== undefined && namespace !== null && typeof namespace !== "string") {
		throw new Error("searchTools() namespace must be a string");
	}
	const hits = searchCatalog(catalog, query, limit, namespace ? scopedNamespaces(beforeWait, namespace) : undefined);
	const { keys } = catalogIndex(catalog);
	return hits.map((tool) => {
		const name = keys.get(tool.name)!;
		return { name, description: renderToolSample(tool, { jsName: name }) };
	});
}

/** `describeTool(name)`: the tool's declaration, or undefined. */
function describeTool(catalog: DiscoveryCatalog, name: unknown): string | undefined {
	if (typeof name !== "string") throw new Error("describeTool() expects a tool name");
	const { keys } = catalogIndex(catalog);
	const tool = catalog.tools.find((candidate) => candidate.name === name || keys.get(candidate.name) === name);
	return tool === undefined ? undefined : renderToolSample(tool, { jsName: keys.get(tool.name) });
}

/** `describeNamespace(name)`: the namespace with its instructions and the identifiers of its tools, or undefined. */
function describeNamespace(catalog: DiscoveryCatalog, name: unknown, beforeWait: DiscoveryCatalog): object | undefined {
	if (typeof name !== "string") throw new Error("describeNamespace() expects a namespace name");
	const [target] = scopedNamespaces(beforeWait, name);
	const namespace = catalog.namespaces.find((candidate) => candidate.name === target?.name);
	if (namespace === undefined) return undefined;
	const index = catalogIndex(catalog);
	return {
		name: namespace.name,
		...(namespace.description ? { description: namespace.description } : {}),
		...(namespace.instructions ? { instructions: namespace.instructions } : {}),
		tools: toolsOf(index, namespace).map((tool) => index.keys.get(tool.name)!),
	};
}

/**
 * The `limit` best matches for `query` among the catalog's tools, best first (BM25 over names, descriptions,
 * parameters and namespace text), among the tools of `within` when given. Within one namespace its text is left out:
 * every candidate shares it, so its words would match every tool instead of telling them apart. A host's own tool
 * search (`tool_search`) ranks with it, as `searchTools()` and `api()` do.
 */
export function searchCatalog(
	catalog: DiscoveryCatalog,
	query: string,
	limit: number,
	within?: readonly DiscoveryNamespace[],
): DiscoveryTool[] {
	const ranked = rankCatalog(catalog, query, limit, within);
	return ranked.matches.map(({ tool }) => tool);
}

/**
 * Rank a model's tool search. Tools it cannot load participate in exact-name diagnostics, but never become hits.
 * Weak matches are returned for display; callers only load or inline strong matches.
 */
export function searchToolCatalog(
	catalog: DiscoveryCatalog,
	query: string,
	otherTools: readonly DiscoveryTool[],
	within?: readonly DiscoveryNamespace[],
) {
	const { parsed, matches, pool, others, named } = rankCatalog(
		catalog,
		query,
		catalog.tools.length,
		within,
		otherTools,
	);
	const unknown = unknownQueryNames(
		parsed,
		[...pool, ...others],
		(within ?? catalog.namespaces).flatMap(({ name, aliases }) => [name, ...(aliases ?? [])]),
	);
	return { matches, named, unknown };
}

function isMcpToolName(name: string): boolean {
	// A shortened name can lose the separator after its server part.
	return (
		/^mcp__[a-z0-9_-]+__[a-z0-9_-]+$/i.test(name) ||
		(name.length === 64 && /^mcp__[a-z0-9_-]+_[0-9a-f]{8}$/i.test(name))
	);
}

/** A literal key wins. If only case agrees, keep every matching candidate rather than picking by catalog order. */
function exactMcpTools(name: string, tools: readonly DiscoveryTool[]): readonly DiscoveryTool[] {
	const direct = tools.find((tool) => tool.name === name);
	if (direct !== undefined) return [direct];
	const entries = tools.map((tool) => ({
		tool,
		qualified:
			tool.namespace !== undefined &&
			/^mcp__/i.test(tool.namespace) &&
			!tool.name.toLowerCase().startsWith(`${tool.namespace.toLowerCase()}__`)
				? `${tool.namespace}__${tool.name}`
				: tool.name,
	}));
	const qualified = entries.filter((entry) => entry.qualified === name);
	if (qualified.length > 0) return qualified.map(({ tool }) => tool);
	const folded = name.toLowerCase();
	const caseMatches = entries.filter(
		({ tool, qualified }) => tool.name.toLowerCase() === folded || qualified.toLowerCase() === folded,
	);
	if (caseMatches.length > 0) return caseMatches.map(({ tool }) => tool);
	const identifier = toCodemodeIdentifier(name);
	const aliases = entries.filter(
		({ tool, qualified }) =>
			toCodemodeIdentifier(tool.name) === identifier || toCodemodeIdentifier(qualified) === identifier,
	);
	return aliases.length === 1 ? aliases.map(({ tool }) => tool) : [];
}

function rankCatalog(
	catalog: DiscoveryCatalog,
	query: string,
	limit: number,
	within?: readonly DiscoveryNamespace[],
	otherTools?: readonly DiscoveryTool[],
) {
	const index = catalogIndex(catalog);
	let pool = catalog.tools;
	let others = otherTools ?? [];
	if (within !== undefined) {
		const contains = (tool: DiscoveryTool) => within.some(({ name }) => name === tool.namespace);
		// Multiple namespaces may interleave. Keep catalog order for ties.
		pool = within.length === 1 ? toolsOf(index, within[0]!) : pool.filter(contains);
		others = others.filter(contains);
	}
	// An exact MCP name asks for only that tool, even when a server hasn't registered it. An identifier
	// spelling is unambiguous only if a single tool normalizes to it.
	const name = query.trim().replace(/^[^\p{L}\p{M}\p{N}_$-]+|[^\p{L}\p{M}\p{N}_$-]+$/gu, "");
	const mcp = isMcpToolName(name) ? new Set(exactMcpTools(name, [...pool, ...others])) : undefined;
	if (mcp !== undefined) {
		pool = pool.filter((tool) => mcp.has(tool));
		others = others.filter((tool) => mcp.has(tool));
	}
	const documents =
		within === undefined
			? allDocuments(catalog, index, pool)
			: pool.map((tool) => cachedDocument(index.scoped, tool, undefined));
	const parsed = searchQuery(query);
	const diagnosticNames = others.map(({ name, namespace }) => ({ name, namespaceName: namespace }));
	const exact =
		otherTools === undefined
			? undefined
			: new Set(
					mcp === undefined
						? namedByQuery(parsed, [...documents, ...diagnosticNames])
						: [...mcp].map(({ name }) => name),
				);
	const byName = new Map(pool.map((tool) => [tool.name, tool]));
	const matches: (SearchMatch & { tool: DiscoveryTool })[] = rankSearch(parsed, documents, limit, exact).map(
		(match) => ({ ...match, tool: byName.get(match.name)! }),
	);
	return {
		parsed,
		matches,
		named: diagnosticNames.filter(({ name }) => exact?.has(name)).map(({ name }) => name),
		pool: documents,
		others: diagnosticNames,
	};
}

// Hosts can mutate catalogs or nested inputSchema objects in place. Group namespaces by tool/namespace
// identity, and reuse cached SearchDocument instances only when freshly computed text and namespace match
// so unchanged tools still hit rankDocuments()'s WeakMap index while deep edits invalidate immediately.
type CatalogIndex = {
	tools: readonly { tool: DiscoveryTool; name: string; namespace: string | undefined }[];
	keys: ReadonlyMap<string, string>;
	groups: ReadonlyMap<string | undefined, readonly DiscoveryTool[]>;
	scoped: WeakMap<DiscoveryTool, SearchDocument>;
	global: WeakMap<DiscoveryTool, SearchDocument>;
};

const catalogIndexes = new WeakMap<DiscoveryCatalog, CatalogIndex>();

function catalogIndex(catalog: DiscoveryCatalog): CatalogIndex {
	let index = catalogIndexes.get(catalog);
	if (!index || !matchesGroups(index, catalog)) {
		index = {
			tools: catalog.tools.map((tool) => ({ tool, name: tool.name, namespace: tool.namespace })),
			keys: codemodeToolNames(catalog.tools),
			groups: Map.groupBy(catalog.tools, (tool) => tool.namespace),
			scoped: index?.scoped ?? new WeakMap(),
			global: index?.global ?? new WeakMap(),
		};
		catalogIndexes.set(catalog, index);
	}
	return index;
}

function matchesGroups(index: CatalogIndex, catalog: DiscoveryCatalog): boolean {
	if (catalog.tools.length !== index.tools.length) return false;
	for (let i = 0; i < catalog.tools.length; i++) {
		const tool = catalog.tools[i]!;
		const saved = index.tools[i]!;
		if (tool !== saved.tool || tool.name !== saved.name || tool.namespace !== saved.namespace) return false;
	}
	return true;
}

function allDocuments(
	catalog: DiscoveryCatalog,
	index: CatalogIndex,
	pool: readonly DiscoveryTool[],
): SearchDocument[] {
	const namespaces = new Map(
		catalog.namespaces.map(({ name, description, instructions }) => [
			name,
			`${name} ${description ?? ""} ${instructions ?? ""}`,
		]),
	);
	return pool.map((tool) => {
		const namespaceText = tool.namespace === undefined ? undefined : namespaces.get(tool.namespace);
		return cachedDocument(index.global, tool, namespaceText);
	});
}

function cachedDocument(
	cache: WeakMap<DiscoveryTool, SearchDocument>,
	tool: DiscoveryTool,
	namespaceText: string | undefined,
): SearchDocument {
	const text = toolSearchText(tool);
	const saved = cache.get(tool);
	if (
		saved &&
		saved.name === tool.name &&
		saved.text === text &&
		saved.namespaceName === tool.namespace &&
		saved.namespaceText === namespaceText
	) {
		return saved;
	}
	const document: SearchDocument = { name: tool.name, text, namespaceName: tool.namespace, namespaceText };
	cache.set(tool, document);
	return document;
}

function toolsOf(index: CatalogIndex, namespace: DiscoveryNamespace): readonly DiscoveryTool[] {
	return index.groups.get(namespace.name) ?? [];
}

/**
 * A name as models write it: lowercase, `.` and `/` as `__`, other characters invalid in identifiers as `_`, without
 * a leading `mcp__`. `GitHub`, `mcp__github` and `github` are one name; `github.get_me` is `github__get_me`.
 */
function looseName(name: string): string {
	return toCodemodeIdentifier(name.trim().replace(/[./]/g, "__"))
		.toLowerCase()
		.replace(/^mcp__/, "");
}

/** The namespaces `name` names, in any spelling (see {@link looseName}), by their name or an alias. */
function findNamespaces(namespaces: readonly DiscoveryNamespace[], name: string): DiscoveryNamespace[] {
	const wanted = looseName(name);
	return namespaces.filter((namespace) =>
		[namespace.name, ...(namespace.aliases ?? [])].some((alias) => looseName(alias) === wanted),
	);
}

/** An explicit scope prefers the namespace's own name to any other namespace's alias. */
export function scopedNamespaces(catalog: DiscoveryCatalog, name: string): DiscoveryNamespace[] {
	const exact = catalog.namespaces.find((namespace) => namespace.name === name);
	if (exact) return [exact];
	const matches = findNamespaces(catalog.namespaces, name);
	if (matches.length > 0) return matches;
	// Only fall back to identifier spelling when `lab.docs` does not already name `lab__docs`.
	const id = toCodemodeIdentifier(name);
	return catalog.namespaces.filter((namespace) =>
		[namespace.name, ...(namespace.aliases ?? [])].some((alias) => toCodemodeIdentifier(alias) === id),
	);
}

/** Tools a bare name may mean (`get_me` for `mcp__github__get_me`) are listed up to this many. */
const MAX_NAME_MATCHES = 5;

/**
 * The tools `name` names: the tool it names by its full name in any spelling (`notes.list` for `notes__list`, the tool
 * `tools.notes.list()` calls); else every tool it names with its namespace in front (`billing.list_invoices` for
 * `list_invoices` in namespace `billing`); else tools whose name ends in `__<name>` (`get_me` for
 * `mcp__github__get_me`), so a spelling that fits several tools shows them all.
 */
function findTools(catalog: DiscoveryCatalog, name: string): DiscoveryTool[] {
	const wanted = looseName(name);
	const named = catalog.tools.filter((tool) => looseName(tool.name) === wanted);
	// Show every spelling, but put the tool an exact call reaches first.
	if (named.length > 0) return named.sort((a, b) => Number(b.name === name) - Number(a.name === name));
	const prefixed = catalog.tools.filter(
		(tool) => tool.namespace !== undefined && wanted === `${looseName(tool.namespace)}__${looseName(tool.name)}`,
	);
	if (prefixed.length > 0) return prefixed;
	return catalog.tools.filter((tool) => looseName(tool.name).endsWith(`__${wanted}`)).slice(0, MAX_NAME_MATCHES);
}

/** Results of an `api()` search unless it says `limit`. */
const API_SEARCH_LIMIT = 6;
/** Search results after this many are one line each. */
const FULL_SEARCH_HITS = 2;
/** A namespace whose signatures are longer than this many characters is shown as an index of its tool names. */
const NAMESPACE_BUDGET = 6000;
/** Namespace instructions longer than this are not shown in answers. */
const INSTRUCTIONS_CHARS = 400;

/**
 * `api(...args)`: each argument is a namespace (its signatures, or an index of its tools when large), a tool by name
 * (its whole documentation), `{ query, namespace?, limit? }` (a search), `{ namespace }` (the namespace), or a string
 * that names nothing (a search for it). Names may be written in any spelling (see {@link looseName}).
 */
function answerApi(catalog: DiscoveryCatalog, args: readonly unknown[], beforeWait: DiscoveryCatalog): string {
	const answer = new Answer(catalog, beforeWait);
	for (const arg of args) {
		if (isObject(arg)) {
			const query = typeof arg.query === "string" ? arg.query.trim() : "";
			const namespace = typeof arg.namespace === "string" ? arg.namespace : undefined;
			const limit = typeof arg.limit === "number" && arg.limit > 0 ? Math.ceil(arg.limit) : API_SEARCH_LIMIT;
			if (query !== "") answer.search(query, namespace, limit);
			else if (namespace !== undefined) answer.namespace(namespace);
			else answer.line("// api() takes tool and namespace names, { query, namespace?, limit? } and { namespace }");
			continue;
		}
		const name = String(arg);
		const namespaces = findNamespaces(catalog.namespaces, name);
		if (namespaces.length > 0) {
			for (const namespace of namespaces) answer.namespaceView(namespace);
			continue;
		}
		const tools = findTools(catalog, name);
		if (tools.length > 0) answer.tools(tools);
		else {
			answer.line(`// no namespace or tool named "${name}"; searching instead`);
			answer.search(name, undefined, API_SEARCH_LIMIT);
		}
	}
	return answer.text();
}

/**
 * How much of a tool a signature shows. `summary`: the first sentence and short notes, outputs outlined. `hit`: a
 * summary with the whole description when it is short, since models act on a search hit without asking for more.
 */
type Detail = "summary" | "hit" | "full";

/** A search hit's description up to this many characters is shown whole. */
export const HIT_DESCRIPTION_CHARS = 600;

/** One `api()` answer: its blocks, the namespace headers already shown, and the named types it declares. */
class Answer {
	private readonly catalog: DiscoveryCatalog;
	private readonly beforeWait: DiscoveryCatalog;
	private readonly index: CatalogIndex;
	private readonly blocks: string[] = [];
	private state = {
		headers: new Set<string>(),
		full: new Set<DiscoveryTool>(),
		listed: new Set<string>(),
		types: new TypeWriter(),
	};

	constructor(catalog: DiscoveryCatalog, beforeWait: DiscoveryCatalog, index = catalogIndex(catalog)) {
		this.catalog = catalog;
		this.beforeWait = beforeWait;
		this.index = index;
	}

	private fork(): Answer {
		const answer = new Answer(this.catalog, this.beforeWait, this.index);
		const { headers, full, listed, types } = this.state;
		answer.state = { headers: new Set(headers), full: new Set(full), listed: new Set(listed), types: types.fork() };
		return answer;
	}

	line(text: string): void {
		this.blocks.push(text);
	}

	// One synchronous answer can visit every namespace. Reuse the index for all of them.
	private toolsOf(namespace: DiscoveryNamespace): readonly DiscoveryTool[] {
		return toolsOf(this.index, namespace);
	}

	/** A failed connection can remove a target. Never fall through to another server's alias. */
	private scope(name: string): DiscoveryNamespace[] {
		const targets = scopedNamespaces(this.beforeWait, name);
		if (this.catalog === this.beforeWait) return targets;
		return this.catalog.namespaces.filter((ns) => targets.some((target) => target.name === ns.name));
	}

	namespace(name: string): void {
		const namespaces = this.scope(name);
		if (namespaces.length === 0) this.line(`// no namespace named "${name}"`);
		for (const namespace of namespaces) this.namespaceView(namespace);
	}

	/** A namespace: whole documentation when it fits the budget, else its signatures, else an index of its tools. */
	namespaceView(namespace: DiscoveryNamespace): void {
		const { listed } = this.state;
		if (this.fitting(namespace, "full") || listed.has(namespace.name)) return;
		listed.add(namespace.name);
		if (this.fitting(namespace, "summary")) return;
		const tools = this.toolsOf(namespace);
		const header = this.header(namespace.name);
		const prefix = toCodemodeIdentifier(`${namespace.name}__`);
		const keys = tools.map((tool) => this.index.keys.get(tool.name)!);
		const shared = keys.every((key) => key.startsWith(prefix) && IDENTIFIER.test(key));
		const names = keys.map((key) => (shared ? key.slice(prefix.length) : key));
		// Spelled out, since models read `api("x", ...)` as a namespace followed by a tool, or by arguments.
		const called = shared ? `, called as tools.${prefix}<name>(args)` : "";
		const examples = names.slice(0, 2).map((name) => JSON.stringify(name));
		this.blocks.push(
			[
				header,
				`// ${tools.length} tools${called}. Signatures, several names at once: api(${examples.join(", ")}); ` +
					`search: api({ query: "what you want to do", namespace: "${namespace.name}" }).`,
				names.map((name) => (shared ? name : codemodeMember(name, ""))).join(", "),
			]
				.filter(Boolean)
				.join("\n"),
		);
	}

	/** Adds the namespace's tools at `detail` when they fit the budget; whether they did. */
	private fitting(namespace: DiscoveryNamespace, detail: Detail): boolean {
		const { headers, full, types } = this.state;
		const trialTypes = types.fork();
		const shown = headers.has(namespace.name);
		const group = this.toolsOf(namespace);
		const tools = detail === "full" && full.size ? group.filter((tool) => !full.has(tool)) : group;
		const signatures = tools.map((tool) => signature(tool, this.index.keys.get(tool.name)!, detail, trialTypes));
		const text = [this.header(namespace.name), ...signatures].filter(Boolean).join("\n");
		const addedTypes = trialTypes.declarationsSince(types);
		const totalLength =
			addedTypes.reduce((sum, declaration) => sum + declaration.length, 0) +
			text.length +
			Math.max(0, addedTypes.length + (text ? 1 : 0) - 1) * 2;
		if (totalLength > NAMESPACE_BUDGET) {
			if (!shown) headers.delete(namespace.name);
			return false;
		}
		types.adopt(trialTypes);
		if (detail === "full") for (const tool of tools) full.add(tool);
		if (text) this.blocks.push(text);
		return true;
	}

	/** Tools asked for by name, with their whole documentation, under their namespaces' headers. */
	tools(tools: readonly DiscoveryTool[]): void {
		const { full, types } = this.state;
		const lines: string[] = [];
		for (const tool of tools) {
			if (full.has(tool)) continue;
			full.add(tool);
			const header = this.header(tool.namespace);
			if (header) lines.push(header);
			lines.push(signature(tool, this.index.keys.get(tool.name)!, "full", types));
		}
		if (lines.length) this.blocks.push(lines.join("\n"));
	}

	/**
	 * The best matches: the first few as signatures, the rest one line each. Within namespaces small enough to show
	 * whole, the namespaces with their whole documentation instead: as cheap, and a first sentence can leave out what a
	 * call must get right.
	 */
	search(query: string, namespace: string | undefined, limit: number): void {
		const within = namespace === undefined ? undefined : this.scope(namespace);
		if (within !== undefined && within.length > 0) {
			const answer = this.fork();
			if (within.every((candidate) => answer.fitting(candidate, "full"))) {
				this.state = answer.state;
				for (const block of answer.blocks) this.line(block);
				return;
			}
		}
		const where = namespace === undefined ? "" : ` in ${namespace}`;
		const found = within?.length === 0 || query === "" ? [] : searchCatalog(this.catalog, query, limit, within);
		if (found.length === 0) {
			this.line(
				within?.length === 0 ? `// no namespace named "${namespace}"` : `// nothing matches "${query}"${where}`,
			);
			if (within?.length !== 0) this.unsearched(within);
			return;
		}
		const lines = [`// best matches for "${query}"${where}`];
		for (const [index, tool] of found.entries()) {
			const header = index < FULL_SEARCH_HITS ? this.header(tool.namespace) : "";
			if (header !== "") lines.push(header);
			const key = this.index.keys.get(tool.name)!;
			lines.push(index < FULL_SEARCH_HITS ? signature(tool, key, "hit", this.state.types) : brief(tool, key));
		}
		if (found.length > FULL_SEARCH_HITS) lines.push(`// full signatures: api("<name>")`);
		this.blocks.push(lines.join("\n"));
		this.unsearched(within);
	}

	/** The connecting namespaces a search could not search, among `within` or all. */
	private unsearched(within: readonly DiscoveryNamespace[] | undefined): void {
		const connecting = (within ?? this.catalog.namespaces).filter((namespace) =>
			isConnecting(namespace, this.toolsOf(namespace)),
		);
		if (connecting.length === 0) return;
		const names = connecting.map((namespace) => namespace.name).join(", ");
		this.line(`// not searched, still connecting: ${names}; look again in a later script, or call a tool by name`);
	}

	/**
	 * `// <namespace>` and its instructions, the first time the answer mentions the namespace; else empty. Long
	 * instructions are left to `describeNamespace()`.
	 */
	private header(name: string | undefined): string {
		if (name === undefined || this.state.headers.has(name)) return "";
		this.state.headers.add(name);
		const namespace = this.catalog.namespaces.find((candidate) => candidate.name === name);
		const connecting = namespace !== undefined && isConnecting(namespace, this.toolsOf(namespace));
		const title = connecting ? `// ${name} (${PENDING_NOTE})` : `// ${name}`;
		const text = namespace?.instructions?.replace(/\s+/g, " ").trim();
		if (!text) return title;
		if (text.length > INSTRUCTIONS_CHARS) return `${title} (instructions: describeNamespace("${name}"))`;
		return `${title}\n// ${comment(text)}`;
	}

	text(): string {
		return [...this.state.types.declarations(), ...this.blocks].join("\n\n");
	}
}

/**
 * A tool as `api()` shows it: its description as comments, then `tools.<id>(args: T): Promise<R>;`. A summary shows
 * the description's first sentence, marked `…` when there is more, and outputs two levels deep; a hit shows a short
 * description whole.
 */
function signature(tool: DiscoveryTool, key: string, detail: Detail, types: TypeWriter): string {
	const description = tool.description?.trim() ?? "";
	const first = firstSentence(description);
	const whole = detail === "full" || (detail === "hit" && description.length <= HIT_DESCRIPTION_CHARS);
	const lines = whole ? description.split(/\r?\n/) : [first.length < description.length ? `${first} …` : first];
	const typeDetail = detail === "full" ? "full" : "summary";
	const input = tool.inputSchema === undefined ? "unknown" : types.render(tool.inputSchema, typeDetail, "input");
	const output = tool.outputSchema === undefined ? "unknown" : types.render(tool.outputSchema, typeDetail, "output");
	return [
		...lines.filter((line) => line.trim() !== "").map((line) => `// ${comment(line)}`),
		`${codemodeMember(key)}(args: ${input}): Promise<${output}>;`,
	].join("\n");
}

/** A search hit past the first few: `name(a, b?) — summary`. */
function brief(tool: DiscoveryTool, key: string): string {
	const schema = isObject(tool.inputSchema) ? tool.inputSchema : {};
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const params = Object.keys(isObject(schema.properties) ? schema.properties : {}).map((name) =>
		required.has(name) ? name : `${name}?`,
	);
	return `${codemodeMember(key, "")}(${params.join(", ")}) — ${firstSentence(tool.description?.trim() ?? "")}`;
}

/** The first sentence: up to the first period followed by whitespace, or the first line. "e.g." does not end it. */
export function firstSentence(text: string): string {
	return (/^(?:[^.\n]|\.(?=\S))*\.?/.exec(text)?.[0] ?? text).trim();
}

/** Text that cannot end a comment it is put in. */
function comment(text: string): string {
	return text.replaceAll("*/", "*\\/");
}

/** Characters of a parameter note in a summary. */
const NOTE_CHARS = 120;
/** Levels of an output type a summary shows before `{…}`. */
const OUTLINE_DEPTH = 2;
/** Local `$ref` expansions per rendered schema, so shared definitions cannot blow up the output. */
const MAX_REF_EXPANSIONS = 32;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Renders schemas as one-line TypeScript types for one answer. A nested object schema with a `title` is declared once
 * per answer as `type <Title> = {...}` and named where it is used; a different schema under a title already declared
 * is written out.
 */
class TypeWriter {
	/** Titled types declared so far, with the notes they were drawn with. */
	private named = new Map<string, { schema: object; notes: RenderContext["notes"]; text: string }>();

	/** A copy whose declarations can be kept with {@link adopt} or dropped. */
	fork(): TypeWriter {
		const copy = new TypeWriter();
		copy.named = new Map(this.named);
		return copy;
	}

	adopt(other: TypeWriter): void {
		this.named = other.named;
	}

	declarations(): string[] {
		return [...this.named].map(([name, { text }]) => `type ${name} = ${text};`);
	}

	declarationsSince(previous: TypeWriter): string[] {
		const added: string[] = [];
		for (const [name, { text }] of this.named) {
			if (!previous.named.has(name)) added.push(`type ${name} = ${text};`);
		}
		return added;
	}

	/** Inputs show parameter notes; outputs show field notes only in full, and summaries outline them. */
	render(schema: unknown, detail: "summary" | "full", role: "input" | "output"): string {
		const context: RenderContext = {
			root: schema,
			resolving: new Set(),
			expansions: 0,
			notes: role === "input" ? (detail === "full" ? "whole" : "short") : detail === "full" ? "whole" : "none",
			depthLimit: role === "output" && detail === "summary" ? OUTLINE_DEPTH : Number.POSITIVE_INFINITY,
		};
		return this.type(schema, 0, context);
	}

	private type(schema: unknown, depth: number, context: RenderContext): string {
		if (schema === true || schema === undefined) return "unknown";
		if (schema === false) return "never";
		if (!isObject(schema)) return "unknown";
		if (typeof schema.$ref === "string") return this.reference(schema.$ref, depth, context);
		if ("const" in schema) return JSON.stringify(schema.const) ?? "unknown";
		if (Array.isArray(schema.enum)) return union(schema.enum.map((value) => JSON.stringify(value) ?? "unknown"));
		const variants = Array.isArray(schema.anyOf)
			? schema.anyOf
			: Array.isArray(schema.oneOf)
				? schema.oneOf
				: undefined;
		if (variants !== undefined) return union(variants.map((variant) => this.type(variant, depth, context)));
		if (Array.isArray(schema.allOf)) {
			const parts = schema.allOf.map((part) => this.type(part, depth, context)).filter((part) => part !== "unknown");
			return parts.length === 0
				? "unknown"
				: parts.map((part) => (part.includes(" | ") ? `(${part})` : part)).join(" & ");
		}
		const type = schema.type;
		if (Array.isArray(type)) return union(type.map((entry) => this.type({ ...schema, type: entry }, depth, context)));
		switch (type) {
			case "string":
				return "string";
			case "number":
			case "integer":
				return "number";
			case "boolean":
				return "boolean";
			case "null":
				return "null";
			case "array":
				return this.array(schema, depth, context);
			case "object":
				return this.object(schema, depth, context);
			case undefined:
				if (isObject(schema.properties) || "additionalProperties" in schema)
					return this.object(schema, depth, context);
				if ("items" in schema || "prefixItems" in schema) return this.array(schema, depth, context);
				return "unknown";
			default:
				return "unknown";
		}
	}

	private array(schema: Record<string, unknown>, depth: number, context: RenderContext): string {
		const hasPrefix = Array.isArray(schema.prefixItems);
		const items = hasPrefix ? schema.prefixItems : schema.items;
		if (Array.isArray(items)) {
			const tail = hasPrefix ? schema.items : schema.additionalItems;
			if (items.length === 0) {
				if (tail === false) return "[]";
				if (tail === true || isObject(tail)) return this.arrayOf(tail, depth, context);
				return "unknown[]";
			}
			const parts = items.map((item) => this.type(item, depth, context));
			if (tail === true || isObject(tail)) parts.push(`...${this.arrayOf(tail, depth, context)}`);
			return `[${parts.join(", ")}]`;
		}
		return this.arrayOf(items, depth, context);
	}

	private arrayOf(schema: unknown, depth: number, context: RenderContext): string {
		const item = this.type(schema, depth, context);
		return isCompound(item) ? `(${item})[]` : `${item}[]`;
	}

	private reference(ref: string, depth: number, context: RenderContext): string {
		if (context.resolving.has(ref) || context.expansions >= MAX_REF_EXPANSIONS) return "unknown";
		const target = resolveSchemaRef(ref, context.root);
		if (target === undefined) return "unknown";
		context.expansions++;
		context.resolving.add(ref);
		try {
			return this.type(target, depth, context);
		} finally {
			context.resolving.delete(ref);
		}
	}

	private object(schema: Record<string, unknown>, depth: number, context: RenderContext): string {
		const properties = isObject(schema.properties) ? Object.entries(schema.properties) : [];
		if (properties.length === 0) {
			const additional = schema.additionalProperties;
			if (isObject(additional)) return `Record<string, ${this.type(additional, depth + 1, context)}>`;
			return isObject(schema.properties) && additional !== true ? "{}" : "object";
		}
		if (depth >= context.depthLimit) return "{…}";
		// A titled type is declared once, drawn whole; an outline cuts it at a depth that depends on where it is used,
		// and a use with other notes than its declaration's is written out, so no use shows another's detail.
		const title =
			depth > 0 &&
			context.depthLimit === Number.POSITIVE_INFINITY &&
			typeof schema.title === "string" &&
			IDENTIFIER.test(schema.title)
				? schema.title
				: undefined;
		const declared = title === undefined ? undefined : this.named.get(title);
		if (declared?.schema === schema && declared.notes === context.notes) return title!;
		const required = new Set(Array.isArray(schema.required) ? schema.required : []);
		const members = properties.map(([name, property]) => {
			const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
			const optional = required.has(name) ? "" : "?";
			return `${key}${optional}: ${this.type(property, depth + 1, context)}${note(property, context)}`;
		});
		const text = `{ ${members.join("; ")} }`;
		if (title === undefined || declared !== undefined) return text;
		this.named.set(title, { schema, notes: context.notes, text });
		return title;
	}
}

type RenderContext = {
	root: unknown;
	/** References being expanded on the current path, to stop at recursive types. */
	resolving: Set<string>;
	expansions: number;
	notes: "whole" | "short" | "none";
	/** Object levels shown before `{…}`. */
	depthLimit: number;
};

/** A property's description as ` /* note *\/`, cut to {@link NOTE_CHARS} in summaries. */
function note(property: unknown, context: RenderContext): string {
	if (context.notes === "none" || !isObject(property) || typeof property.description !== "string") return "";
	let text = property.description.replace(/\s+/g, " ").trim().replace(/\.$/, "");
	if (text === "") return "";
	if (context.notes === "short" && text.length > NOTE_CHARS) text = `${text.slice(0, NOTE_CHARS - 1).trimEnd()}…`;
	return ` /* ${comment(text)} */`;
}

/** Whether a rendered type is a union or intersection at its top level, outside brackets and string literals. */
function isCompound(type: string): boolean {
	let depth = 0;
	for (let index = 0; index < type.length; index++) {
		const char = type[index]!;
		if (char === '"') {
			while (++index < type.length && type[index] !== '"') if (type[index] === "\\") index++;
		} else if ("{([<".includes(char)) depth++;
		else if ("})]>".includes(char)) depth--;
		else if (depth === 0 && (char === "|" || char === "&")) return true;
	}
	return false;
}

function union(types: string[]): string {
	const unique = [...new Set(types)];
	if (unique.includes("unknown")) return "unknown";
	return unique.length === 0 ? "never" : unique.join(" | ");
}
