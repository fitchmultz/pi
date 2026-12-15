/**
 * Tool discovery: the optional `tool_search` tool, using its own BM25 ranking rules and
 * pi-codemode's shared tokenization and schema search text.
 *
 * `tool_search` searches tools with `codemode` or `deferred` exposure and script-only tools
 * reachable through `codemode` when declared to the model. Normally it loads good matches for
 * the next model call, recorded in the transcript like any other tool change across `/tree`, resume,
 * and fork until a compaction or context rollover prunes idle loaded tools back to deferred. When
 * `codemode` is declared to a model without cache-preserving mid-conversation tool additions
 * (`getMidConvoToolSupport(model) === "none"`), it prefers inline `codemode` declarations for tools
 * callable from scripts. Tools that only allow scripts always take this route. It lists weaker
 * matches without loading them, and says when the query names a tool that is already declared or
 * cannot be offered.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { getMidConvoToolSupport } from "@earendil-works/pi-ai";
import type { CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import { renderToolSample, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import { firstSentence, HIT_DESCRIPTION_CHARS, tokenize, toolSearchText } from "@earendil-works/pi-codemode/discovery";
import { isMcpInputSchemaDeclarable } from "@earendil-works/pi-mcp";
import { type Static, Type } from "typebox";
import type {
	ExtensionAPI,
	ExtensionToolContext,
	ToolDefinition,
	ToolInfo,
	ToolNamespace,
} from "../../core/extensions/types.ts";
import { resolveRequestModel } from "../../core/google-api.ts";
import { allowsModelCaller } from "../../core/tool-callers.ts";
import { sliceHead } from "../../core/tools/truncate.ts";

export const TOOL_SEARCH_TOOL_NAME = "tool_search";
const CODEMODE_TOOL_NAME = "codemode";
const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;

/** Stop words are searchable as required names, but omitted from ordinary queries. */
export function toolSearchRetry(name: string): string {
	const query = tokenize(name).length === 0 ? `+${name}` : name;
	return `${TOOL_SEARCH_TOOL_NAME}({ query: ${JSON.stringify(query)} })`;
}

/** Codemode keeps the raw name even when another tool owns the normalized identifier. */
export function codemodeToolCall(name: string, tools: Iterable<{ name: string }>): string {
	const id = toCodemodeIdentifier(name);
	if (id !== name) {
		for (const tool of tools) {
			if (tool.name !== name && toCodemodeIdentifier(tool.name) === id) {
				return `return await tools[${JSON.stringify(name)}]({ ... })`;
			}
		}
	}
	return `return await tools.${id}({ ... })`;
}

/** A tool as the ranker sees it: its name and the texts built by {@link createToolSearchDocument}. */
export interface ToolSearchDocument {
	name: string;
	/** Description, schema descriptions, and property names. */
	text: string;
	/** Name of the tool's namespace, for example `mcp__docs`. */
	namespaceName?: string;
	/** Name, description, and instructions of the tool's namespace. */
	namespaceText?: string;
}

export interface ToolSearchMatch {
	name: string;
	score: number;
	/**
	 * Whether the tool is a good match, not one that only shares words with the query. The query names
	 * it, or enough of the query's terms are the tool's own, that is, in its name, its description and
	 * schema, or its namespace name: all of them, more than half when one is in a name, or at least
	 * four covering a third of the query when one is in the local name. A query that only names tools
	 * has no other good match: `mcp__app__thread_read` does not make `mcp__app__thread_list` one.
	 */
	strong: boolean;
}

/**
 * Search text of a tool: the description and the schema descriptions and property names, and
 * separately the namespace name, description, and instructions. The ranker reads the name from `name`.
 */
export function createToolSearchDocument(
	tool: Pick<ToolInfo, "name" | "description" | "parameters">,
	namespace?: ToolNamespace,
): ToolSearchDocument {
	const namespaceText = namespace
		? [namespace.name, namespace.description ?? "", namespace.instructions ?? ""].join(" ")
		: "";
	return {
		name: tool.name,
		text: toolSearchText({ description: tool.description, inputSchema: tool.parameters }),
		namespaceName: namespace?.name,
		namespaceText,
	};
}

/** Lowercase with characters invalid in script identifiers as `_`, so `dev-radius` matches `dev_radius`. */
function normalizeName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_$]/g, "_");
}

/**
 * Whether `query` is the tool's name: its full name or a suffix after a `__` separator, so
 * `thread_read` and `app__thread_read` both name `mcp__app__thread_read`. A `__` separator may be
 * written `_`, as models do: `app_thread_read` and `app thread read` name it too.
 */
function isExactNameQuery(query: string, name: string): boolean {
	const single = (text: string) => text.replace(/_+/g, "_");
	const wanted = single(query);
	const segments = normalizeName(name).split("__");
	return segments.some((_, index) => single(segments.slice(index).join("__")) === wanted);
}

/** A query word that names a tool or a server instead of describing one. */
interface NameWord {
	/** The word without its `+` and the punctuation around it. */
	text: string;
	/** Its search terms. A name contains the word when it has them all. */
	terms: readonly string[];
	/** Written `+word`: a tool is a match only if its name or its namespace name contains the word. */
	required: boolean;
}

/** Leading and trailing characters that are not part of a word, such as `+`, quotes, and commas. */
const NAME_EDGES = /^[^\p{L}\p{M}\p{N}_$]+|[^\p{L}\p{M}\p{N}_$]+$/gu;

/** Only a separator-only server name needs to keep edge hyphens in a required clause. */
const SEPARATOR_NAME = /^(?:mcp__)?([-_]+)$/i;
const SERVER_EDGES = /^[^\p{L}\p{M}\p{N}_$-]+|[^\p{L}\p{M}\p{N}_$-]+$/gu;

/** MCP also allows server names made entirely of separators, mapping `-` to `_` in the namespace. */
function nameTerms(name: string): string[] {
	const terms = tokenize(name, "name");
	const separators = SEPARATOR_NAME.exec(name)?.[1];
	if (separators) terms.push(separators.replaceAll("-", "_"));
	return terms;
}

/**
 * The words of a query that name a tool or a server: each `+word`, each word with an underscore, as
 * tool names are written, and the query itself when it is one word.
 */
function nameWords(query: string): NameWord[] {
	const words = query.trim().split(/\s+/);
	return words.flatMap((word) => {
		const required = word.startsWith("+");
		const server = required ? word.replace(SERVER_EDGES, "") : "";
		const text = server && SEPARATOR_NAME.test(server) ? server : word.replace(NAME_EDGES, "");
		if (!required && !text.includes("_") && words.length > 1) return [];
		const terms = required ? nameTerms(text) : tokenize(text);
		return terms.length === 0 ? [] : [{ text, terms, required }];
	});
}

/** Use the ranker's +word terms so +lab.docs waits for both lab_docs and lab__docs. */
export function matchingNamespaces(namespaces: readonly ToolNamespace[], query: string): ToolNamespace[] {
	const required = nameWords(query).filter((word) => word.required);
	if (required.length === 0) return [];
	return namespaces.filter((namespace) =>
		[namespace.name, ...(namespace.aliases ?? [])].some((name) => {
			const terms = new Set(nameTerms(name));
			return required.some((word) => word.terms.every((term) => terms.has(term)));
		}),
	);
}

/** Whether the query names the tool: as a whole, or with one of its name words. */
function namesTool(query: string, words: readonly NameWord[], name: string): boolean {
	return (
		isExactNameQuery(normalizeName(query.trim().replace(NAME_EDGES, "")), name) ||
		words.some((word) => isExactNameQuery(normalizeName(word.text), name))
	);
}

/** A document split into the fields the ranker weighs differently. */
interface IndexedDocument {
	name: string;
	/** Terms of the name, for example `mcp`, `app`, `thread`, `read` for `mcp__app__thread_read`. */
	nameTerms: ReadonlySet<string>;
	/** Whether `mcp` occurs in an actual tool or server name, beyond the protocol prefix. */
	hasMcpNameTerm: boolean;
	/** Terms of the last `__` segment of the name, the part models say: `thread`, `read`. */
	localNameTerms: readonly string[];
	textCounts: ReadonlyMap<string, number>;
	textLength: number;
	/** Terms of the namespace name, for example `mcp`, `app` for `mcp__app`. */
	namespaceNameTerms: ReadonlySet<string>;
	namespaceTerms: ReadonlySet<string>;
	/** Relevance only: tool and server names, local name alone, and the tool's own description and schema. */
	nameRootTokens: ReadonlyMap<string, readonly string[]>;
	localNameRoots: ReadonlySet<string>;
	textRootTokens: ReadonlyMap<string, readonly string[]>;
}

function indexDocument(document: ToolSearchDocument): IndexedDocument {
	const textCounts = new Map<string, number>();
	for (const term of tokenize(document.text)) textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
	const segments = document.name.split("__");
	const toolTerms = nameTerms(document.name);
	const localNameTerms = [...new Set(tokenize(segments[segments.length - 1]))];
	const namespace = document.namespaceName ?? "";
	const namespaceTerms = nameTerms(namespace);
	return {
		name: document.name,
		nameTerms: new Set(toolTerms),
		hasMcpNameTerm:
			toolTerms.includes("mcp", document.name.startsWith("mcp__") ? 1 : 0) ||
			namespaceTerms.includes("mcp", namespace.startsWith("mcp_") ? 1 : 0),
		localNameTerms,
		textCounts,
		textLength: [...textCounts.values()].reduce((sum, count) => sum + count, 0),
		namespaceNameTerms: new Set(namespaceTerms),
		namespaceTerms: new Set(tokenize(document.namespaceText ?? "")),
		nameRootTokens: indexRootTokens(new Set([...toolTerms, ...namespaceTerms])),
		localNameRoots: new Set(localNameTerms.flatMap(inflectionRoots)),
		textRootTokens: indexRootTokens(textCounts.keys()),
	};
}

/** A single token can have several roots, but can only cover one term of the query. */
function indexRootTokens(tokens: Iterable<string>): Map<string, string[]> {
	const byRoot = new Map<string, string[]>();
	for (const token of tokens) {
		for (const root of inflectionRoots(token)) {
			const matches = byRoot.get(root);
			if (matches) matches.push(token);
			else byRoot.set(root, [token]);
		}
	}
	return byRoot;
}

const DROP_E_SUFFIXES = new Set(["ed", "ing", "er", "ion", "ation"]);
const INFLECTION_SUFFIXES = [...DROP_E_SUFFIXES, "ate", "ated", "ating", "uate", "uated", "uating", "uation"];
const ENGLISH_ROOT = /^[a-z]{4,}$/;

/** Prefer the shortest possible root, keeping alternatives for words like create and creation. */
function inflectionRoots(term: string): string[] {
	if (!ENGLISH_ROOT.test(term)) return [term];
	const roots = [term];
	for (const suffix of INFLECTION_SUFFIXES) {
		if (!term.endsWith(suffix)) continue;
		const base = term.slice(0, -suffix.length);
		if (base.length >= 4) roots.push(base);
		// Restoring the e also handles -d after e, including four-letter roots like save.
		if (base.length >= 3 && DROP_E_SUFFIXES.has(suffix)) roots.push(`${base}e`);
	}
	return roots.sort((a, b) => a.length - b.length);
}

/**
 * A query term in the name counts this many times its IDF. The text part of a term is at most
 * `k1 + 1` (2.2) times its IDF and about 1 for a single mention, so a name match beats any number of
 * mentions in the description.
 */
const NAME_WEIGHT = 3;

/**
 * A query term in the namespace name, description, or instructions counts this many times its IDF. They
 * are shared by every tool of the server, so they help find the server but not the tool in it.
 */
const NAMESPACE_WEIGHT = 0.5;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/**
 * Okapi BM25 over the description, with the name and the namespace as separate fields:
 * - a `+word` in the query is a requirement: only tools whose name or namespace name contains the
 *   word are matches;
 * - a good match (see {@link ToolSearchMatch.strong}) ranks above the others. The namespace
 *   description and instructions do not make a tool a good match: every tool of the server shares
 *   them;
 * - then a tool that matches more of the query's terms, in any field, ranks above one that matches
 *   fewer, whatever their scores: for `screenshot window`, a tool whose description has both words
 *   beats `window`, whose name has one;
 * - a query term in the name scores more than any number of mentions in the description;
 * - a tool whose whole local name is in the query (`app` in `peekaboo app` for
 *   `mcp__peekaboo__app`) gets a bonus worth one more match of every query term, so among tools
 *   matching as many terms it mostly wins over tools that only mention the words;
 * - a query that names a tool ranks that tool first, before coverage: the whole query is its name, or
 *   one of its words is and is written as a name (`+word`, or with an underscore).
 *
 * The description alone is length-normalized, so a long name or long namespace instructions do
 * not lower a tool's score. Ties keep document order.
 */
export class Bm25Ranker {
	rank(
		query: string,
		documents: readonly ToolSearchDocument[],
		limit: number,
		// Tools that the query may name but that are not ranked.
		otherNames: readonly string[] = [],
	): ToolSearchMatch[] {
		const queryTerms = new Set(tokenize(query));
		const names = nameWords(query);
		const required = names.filter((word) => word.required);
		if ((queryTerms.size === 0 && required.length === 0) || documents.length === 0 || limit <= 0) return [];
		const indexed = documents.map(indexDocument);
		const averageLength = indexed.reduce((sum, document) => sum + document.textLength, 0) / indexed.length || 1;
		const idf = new Map(
			[...queryTerms].map((term) => {
				const frequency = indexed.filter(
					(document) =>
						document.nameTerms.has(term) || document.textCounts.has(term) || document.namespaceTerms.has(term),
				).length;
				return [term, Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5))] as const;
			}),
		);
		const fullNameBonus = [...idf.values()].reduce((sum, value) => sum + value, 0);
		const named = indexed.filter((document) => namesTool(query, names, document.name));
		// Name terms of every tool the query names, ranked or not.
		const namedTerms = [
			...named.map((document) => document.nameTerms),
			...otherNames.filter((name) => namesTool(query, names, name)).map((name) => new Set(tokenize(name))),
		];
		// Every term belongs to the name of a tool the query names: the query names tools and describes none.
		const onlyNames =
			namedTerms.length > 0 && [...queryTerms].every((term) => namedTerms.some((terms) => terms.has(term)));
		// Process overlapping root families in a stable order regardless of query word order.
		const queryTermRoots = [...queryTerms].sort().map(inflectionRoots);
		const matches: (ToolSearchMatch & { covered: number; exact: boolean })[] = [];
		for (const document of indexed) {
			const inName = (term: string) => document.nameTerms.has(term) || document.namespaceNameTerms.has(term);
			if (!required.every((word) => word.terms.every(inName))) continue;
			const norm = BM25_K1 * (1 - BM25_B + (BM25_B * document.textLength) / averageLength);
			let score = 0;
			let covered = 0;
			for (const term of queryTerms) {
				const count = document.textCounts.get(term) ?? 0;
				const weight =
					(document.nameTerms.has(term) ? NAME_WEIGHT : 0) +
					(document.namespaceTerms.has(term) ? NAMESPACE_WEIGHT : 0) +
					(count * (BM25_K1 + 1)) / (count + norm);
				if (weight > 0) covered++;
				score += (idf.get(term) ?? 0) * weight;
			}
			const local = document.localNameTerms;
			// Inflections affect relevance, not literal BM25 scores, name lookups or +filters.
			const seenRoots = new Set<string>();
			let own = 0;
			let hasNameMatch = false;
			let hasLocalNameMatch = false;
			for (const queryRoots of queryTermRoots) {
				const nameTokens = queryRoots.flatMap((root) => document.nameRootTokens.get(root) ?? []);
				const textTokens = queryRoots.flatMap((root) => document.textRootTokens.get(root) ?? []);
				if (nameTokens.length === 0 && textTokens.length === 0) continue;
				// A match on `form` also consumes `format` if both come from the same `formation` token.
				const roots = [...queryRoots];
				for (const token of new Set([...nameTokens, ...textTokens])) roots.push(...inflectionRoots(token));
				if (!roots.some((root) => seenRoots.has(root))) own++;
				for (const root of roots) seenRoots.add(root);
				// The protocol prefix alone cannot identify a tool or server on partial matches.
				if (!nameTokens.some((token) => token !== "mcp" || document.hasMcpNameTerm)) continue;
				hasNameMatch = true;
				hasLocalNameMatch ||= queryRoots.some((root) => document.localNameRoots.has(root));
			}
			// Filter-only queries like +at and inflection-only hits have no literal terms to score.
			if (score === 0 && own === 0 && queryTerms.size > 0) continue;
			if (local.length > 0 && local.every((term) => queryTerms.has(term))) score += fullNameBonus;
			const exact = named.includes(document);
			const strong =
				exact ||
				(!onlyNames &&
					(own === queryTerms.size ||
						(hasNameMatch && own * 2 > queryTerms.size) ||
						(hasLocalNameMatch && own >= 4 && own * 3 >= queryTerms.size)));
			matches.push({ name: document.name, score, covered, exact, strong });
		}
		return matches
			.sort(
				(a, b) =>
					Number(b.exact) - Number(a.exact) ||
					Number(b.strong) - Number(a.strong) ||
					b.covered - a.covered ||
					b.score - a.score,
			)
			.slice(0, limit)
			.map(({ name, score, strong }) => ({ name, score, strong }));
	}
}

export const toolSearchSchema = Type.Object({
	query: Type.String({
		description:
			'Short 1–3 word query or an exact tool name. Prefix a server or tool name with + to search only there, for example "+github create issue".',
	}),
	limit: Type.Optional(
		Type.Number({ description: `Maximum number of tools to return. Defaults to ${DEFAULT_TOOL_SEARCH_LIMIT}.` }),
	),
});

export type ToolSearchInput = Static<typeof toolSearchSchema>;

export interface ToolSearchToolDetails {
	/** Tools loaded by this call. */
	loaded: string[];
	/** Matching tools returned with inline `codemode` declarations without mutating active tools. */
	inline?: string[];
	/** The closest matches that the result lists when none is good. Not loaded. */
	listed?: string[];
	/** Tools already declared to the model: good matches, and tools named in the query. */
	active?: string[];
	/** Names in the query that `tool_search` cannot load: a tool it does not search, or no tool or server at all. */
	unavailable?: string[];
}

export interface ToolSearchToolOptions {
	/**
	 * The session's tools. `tool_search` searches the tools that are declared to the model only once
	 * loaded and activates the good matches. Without it, the tool finds nothing. An `ExtensionAPI` fits.
	 */
	tools?: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">;
}

/** A matched tool returned inline for `codemode` without mutating top-level declarations. */
interface InlineCodemodeTool {
	info: ToolInfo;
	callable: AgentTool<any>;
}

/** What one search found. */
interface ToolSearchOutcome {
	/** Good matches that were not active, best first: loaded by this call. */
	loaded: ToolInfo[];
	/** Good matches returned inline for `codemode` to avoid invalidating the prompt cache. */
	inline: InlineCodemodeTool[];
	/** The best matches when none is good, with whether each is declared. Not loaded. */
	closest: { tool: ToolInfo; active: boolean }[];
	/** Tools already declared to the model: good matches, and tools named in the query. */
	active: string[];
	/** Tools named in the query that are registered but that `tool_search` does not search. */
	notOffered: string[];
	/** Name words of the query that no tool name and no namespace name of the session contains. */
	unknown: string[];
}

/**
 * A full MCP name alone asks to load that tool, even when its server has not registered yet.
 * Keep fuzzy ranking for discovery, but never activate another server's tool as a substitute.
 */
function searchCandidates(tools: ToolInfo[], query: string): ToolInfo[] {
	const name = query.trim().replace(SERVER_EDGES, "");
	const qualified = /^mcp__[a-z0-9_-]+__[a-z0-9_-]+$/i.test(name);
	// createMcpToolName can truncate a long server name before the second `__`.
	const shortened = name.length === 64 && /^mcp__[a-z0-9_-]+_[0-9a-f]{8}$/i.test(name);
	if (!qualified && !shortened) return tools;
	const exact = tools.find((tool) => tool.name === name);
	if (exact) return [exact];
	// Script identifiers use `_` for `-`, but server and tool names are case-sensitive.
	const identifier = toCodemodeIdentifier(name);
	const aliases = tools.filter((tool) => toCodemodeIdentifier(tool.name) === identifier);
	return aliases.length === 1 ? aliases : [];
}

/**
 * Rank the searchable tools and offer good inactive matches inline or activate them for the next
 * model call. Activation is recorded in the transcript like any tool change.
 *
 * Active tools are ranked too. Otherwise a search for a tool that is already loaded would find the
 * next best tool instead and load it. For the same reason the ranker gets the names of the tools that
 * are not searched: without them, the name of a tool that was declared from the start would be read as
 * a description, and every tool that mentions its words would be loaded.
 */
async function searchAndLoad(
	tools: NonNullable<ToolSearchToolOptions["tools"]>,
	query: string,
	limit: number,
	ctx?: ExtensionToolContext,
): Promise<ToolSearchOutcome> {
	const requestModel = ctx?.model && (await resolveRequestModel(ctx.model, ctx.agentDir, ctx.signal));
	const activeNames = tools.getActiveTools();
	// prepareLoadout can hide active tools from requests without removing them from the executable set.
	// Use its effective projection, including tools activated since the last codemode section was written.
	const hidden = new Set(ctx?.getEffectiveSystemPromptOptions?.().hiddenTools);
	const declared = new Set(activeNames.filter((name) => !hidden.has(name)));
	const callableByName = declared.has(CODEMODE_TOOL_NAME)
		? new Map((ctx?.tools ?? []).map((callable) => [callable.name, callable]))
		: undefined;
	const preferInlineCodemode =
		callableByName !== undefined && requestModel !== undefined && getMidConvoToolSupport(requestModel) === "none";
	const all = searchCandidates(tools.getAllTools(), query);
	const modelAllowed = new Set(
		all
			.filter(
				(tool) =>
					!hidden.has(tool.name) &&
					allowsModelCaller(tool.callers, tool.exposure) &&
					isMcpInputSchemaDeclarable(tool.parameters),
			)
			.map((tool) => tool.name),
	);
	const isSearchable = (tool: ToolInfo) =>
		modelAllowed.has(tool.name)
			? tool.exposure === "codemode" || tool.exposure === "deferred"
			: callableByName?.has(tool.name) === true;
	const searchable = all.filter(isSearchable);
	const others = all.filter((tool) => !isSearchable(tool));
	const documents = searchable.map((tool) => createToolSearchDocument(tool, tool.namespace));
	const otherNames = others.map((tool) => tool.name);
	const matches = new Bm25Ranker().rank(query, documents, documents.length, otherNames).flatMap((match) => {
		const tool = searchable.find((candidate) => candidate.name === match.name);
		return tool ? [{ tool, strong: match.strong }] : [];
	});
	const loaded: ToolInfo[] = [];
	const inline: InlineCodemodeTool[] = [];
	const active: string[] = [];
	// Good matches already declared are reported when they rank above a tool this call loads, or
	// when it loads none: the tool the model wants may be one of them.
	let passed: string[] = [];
	for (const { tool, strong } of matches) {
		if (!strong || loaded.length + inline.length === limit) break;
		if (declared.has(tool.name)) {
			passed.push(tool.name);
		} else {
			const canDeclare = modelAllowed.has(tool.name);
			const callable = !canDeclare || preferInlineCodemode ? callableByName?.get(tool.name) : undefined;
			if (callable) {
				inline.push({ info: tool, callable });
			} else if (canDeclare) {
				loaded.push(tool);
			}
			active.push(...passed);
			passed = [];
		}
	}
	const foundCount = loaded.length + inline.length;
	if (foundCount === 0) active.push(...passed);
	// `limit` bounds what one call returns, also for names.
	active.splice(limit);
	// Names in the query that the ranking does not answer for: tools it does not search, and names that
	// nothing in the session has.
	const notOffered: string[] = [];
	const unknown: string[] = [];
	const names = nameWords(query);
	for (const tool of others) {
		if (namesTool(query, names, tool.name)) (declared.has(tool.name) ? active : notOffered).push(tool.name);
	}
	for (const word of names) {
		const known = all.some((tool) => {
			const terms = new Set([...nameTerms(tool.name), ...nameTerms(tool.namespace?.name ?? "")]);
			return word.terms.every((term) => terms.has(term));
		});
		if (!known && foundCount === 0) unknown.push(word.text);
	}
	const closest =
		foundCount > 0 || active.length > 0
			? []
			: matches.slice(0, limit).map(({ tool }) => ({ tool, active: declared.has(tool.name) }));
	if (loaded.length > 0) tools.setActiveTools([...activeNames, ...loaded.map((tool) => tool.name)]);
	return { loaded, inline, closest, active: [...new Set(active)], notOffered, unknown: [...new Set(unknown)] };
}

/** Only loaded tools get a full declaration in the next request. Keep the first line for other matches. */
function summary(tool: ToolInfo, status: "loaded" | "listed"): string {
	const line = tool.description.trim().split(/\r?\n/, 1)[0];
	if (status === "listed") return line;
	const first = firstSentence(line);
	return first.length > HIT_DESCRIPTION_CHARS ? `${sliceHead(first, HIT_DESCRIPTION_CHARS - 1).trimEnd()}…` : first;
}

/** Render a matched tool's description and TypeScript `tools.<name>` declaration for `codemode`. */
function formatInlineCodemodeTool({ info, callable }: InlineCodemodeTool): string {
	const id = toCodemodeIdentifier(callable.name);
	const heading = id === callable.name ? `### \`${id}\`` : `### \`${id}\` (\`${callable.name}\`)`;
	const bullets = (info.promptGuidelines ?? []).flatMap((guideline) =>
		guideline.trim() ? [`- ${guideline.trim()}`] : [],
	);
	const description =
		bullets.length > 0 ? `${callable.description.trim()}\n\n${bullets.join("\n")}` : callable.description;
	const sample = renderToolSample({
		name: callable.name,
		description,
		inputSchema: callable.parameters as CodemodeJsonSchema,
		outputSchema: (callable.outputSchema as CodemodeJsonSchema | undefined) ?? TEXT_OUTPUT_SCHEMA,
	}).trim();
	return `${heading}\n${sample}`;
}

/**
 * The result text: first what the query named or matched that needs no loading or cannot be loaded, then the
 * loaded or inline `codemode` tools or, when there is no good match, the closest ones.
 */
function describeOutcome(
	{ loaded, inline, closest, active, notOffered, unknown }: ToolSearchOutcome,
	callable: Iterable<{ name: string }>,
): string {
	const lines: string[] = [];
	const declared = "already declared; call directly.";
	if (active.length > 0) {
		lines.push(`${active.join(", ")} ${active.length === 1 ? "is" : "are"} ${declared}`);
	}
	if (notOffered.length > 0) {
		lines.push(
			`${notOffered.join(", ")} ${notOffered.length === 1 ? "is" : "are"} not available in this session; ${TOOL_SEARCH_TOOL_NAME} cannot load ${notOffered.length === 1 ? "it" : "them"}.`,
		);
	}
	if (unknown.length > 0) lines.push(`No tool or server in this session has ${unknown.join(" or ")} in its name.`);
	if (inline.length > 0) {
		const unchanged = loaded.length === 0 ? " (top-level tool declarations were not modified)" : "";
		const call =
			inline.length === 1
				? codemodeToolCall(inline[0].callable.name, callable)
				: "return await tools.<name>({ ... })";
		lines.push(
			`Found ${inline.length} tool${inline.length === 1 ? "" : "s"}. Call ${inline.length === 1 ? "it" : "them"} through \`${CODEMODE_TOOL_NAME}\` (\`${call}\`)${unchanged}:`,
			"",
			inline.map(formatInlineCodemodeTool).join("\n\n"),
		);
	}
	if (loaded.length > 0) {
		lines.push(
			`Loaded ${loaded.length} tool${loaded.length === 1 ? "" : "s"}. They are available from your next call:`,
			...loaded.map((tool) => `- ${tool.name}: ${summary(tool, "loaded")}`),
		);
	} else if (inline.length === 0 && closest.length > 0) {
		const firstInactive = closest.find((entry) => !entry.active);
		lines.push(
			firstInactive
				? `No tool was loaded. To use one of these, call \`${toolSearchRetry(firstInactive.tool.name)}\`:`
				: "Closest matches (all already declared):",
			...closest.map(({ tool, active }) => `- ${tool.name}: ${active ? declared : summary(tool, "listed")}`),
		);
	} else if (inline.length === 0 && lines.length === 0) {
		lines.push("No matching tools found.");
	}
	return lines.join("\n");
}

/**
 * The `tool_search` description. It does not list the searchable tools or their namespaces, so it
 * stays the same while tools are registered, for example when MCP servers connect.
 */
export const TOOL_SEARCH_DESCRIPTION = `# Tool discovery\n\nFind deferred tools that were not declared upfront. Use a short 1–3 word query or an exact tool name. For MCP tool discovery, always use \`${TOOL_SEARCH_TOOL_NAME}\`. Loaded tools can be called directly on your next turn; inline declarations are called through \`codemode\`. Script-only tools require \`codemode\` to be declared to the model.`;

export function createToolSearchToolDefinition(
	options: ToolSearchToolOptions = {},
): ToolDefinition<typeof toolSearchSchema, ToolSearchToolDetails> {
	return {
		name: TOOL_SEARCH_TOOL_NAME,
		label: TOOL_SEARCH_TOOL_NAME,
		description: TOOL_SEARCH_DESCRIPTION,
		promptSnippet: "Search for undeclared tools and load them or return inline codemode declarations",
		parameters: toolSearchSchema,
		// Direct model-only loader; codemode scripts use their own local search alias instead.
		exposure: "model-only",
		callers: ["model"],
		// A query can match any tool that is not declared yet.
		reachesTools: () => "all",
		async execute(_toolCallId, { query, limit }, _signal, _onUpdate, ctx) {
			if (query.trim() === "") throw new Error("query must not be empty");
			const max = limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
			if (!Number.isInteger(max) || max <= 0) throw new Error("limit must be a positive integer");
			if (!options.tools)
				return { content: [{ type: "text", text: "No matching tools found." }], details: { loaded: [] } };
			const outcome = await searchAndLoad(options.tools, query, max, ctx);
			const unavailable = [...outcome.notOffered, ...outcome.unknown];
			return {
				content: [{ type: "text", text: describeOutcome(outcome, ctx?.tools ?? []) }],
				details: {
					loaded: outcome.loaded.map((tool) => tool.name),
					...(outcome.inline.length > 0 ? { inline: outcome.inline.map(({ info }) => info.name) } : {}),
					...(outcome.closest.length > 0 ? { listed: outcome.closest.map((match) => match.tool.name) } : {}),
					...(outcome.active.length > 0 ? { active: outcome.active } : {}),
					...(unavailable.length > 0 ? { unavailable } : {}),
				},
			};
		},
	};
}
