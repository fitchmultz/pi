/**
 * The ranker behind tool discovery: Okapi BM25 over a tool's name, its description and parameters, and its
 * namespace's text, with Unicode word segmentation. Hosts can use `searchCatalog()` or share its text helpers.
 */

import { resolveSchemaRef } from "./declarations.ts";

/** A tool as the ranker sees it: its name, its text, and the text of its namespace. */
export type SearchDocument = {
	readonly name: string;
	/** Description and parameter names and descriptions; not the name, which the ranker reads from `name`. */
	readonly text: string;
	/** Name, description, and instructions of the tool's namespace. */
	readonly namespaceText?: string;
};

/**
 * Okapi BM25 (k1 1.2, b 0.75) over `text`, with the name and the namespace as separate fields: the names of the best
 * matches, best first; ties keep document order.
 * - A tool that matches more of the query's terms, in any field, ranks above one that matches fewer, whatever their
 *   scores: for `screenshot window`, a tool whose description has both words beats `window` whose name has one.
 * - A query term in the name scores more than any number of mentions in the text.
 * - A tool whose whole local name (after the last `__`) is in the query gets a bonus worth one more match of every
 *   query term, so among tools matching as many terms, `peekaboo app` finds `mcp__peekaboo__app` over tools that
 *   only mention the words.
 * - A query that is exactly a tool's name, or its name after a `__`, ranks that tool first, before coverage.
 *
 * Only `text` is length-normalized, so a long name or long namespace instructions do not lower a tool's score.
 * Leave `namespaceText` out when every document shares one namespace: its words would then match every document.
 */
export function rankDocuments(query: string, documents: readonly SearchDocument[], limit: number): string[] {
	const queryTerms = new Set(tokenize(query));
	if (queryTerms.size === 0 || documents.length === 0 || limit <= 0) return [];
	const namespaces = new Map<string, ReadonlySet<string>>();
	const indexed: IndexedDocument[] = [];
	let length = 0;
	for (const document of documents) {
		const entry = indexDocument(document, namespaces);
		indexed.push(entry);
		length += entry.textLength;
	}
	const averageLength = length / indexed.length || 1;
	const idf = new Map<string, number>();
	let fullNameBonus = 0;
	for (const term of queryTerms) {
		let frequency = 0;
		for (const document of indexed) {
			if (document.nameTerms.has(term) || document.textCounts.has(term) || document.namespaceTerms.has(term)) {
				frequency++;
			}
		}
		const value = Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5));
		idf.set(term, value);
		fullNameBonus += value;
	}
	const literal = query.trim();
	const exactQuery = normalizeName(query);
	const matches: { name: string; score: number; covered: number; exact: boolean }[] = [];
	for (const document of indexed) {
		const norm = K1 * (1 - B + (B * document.textLength) / averageLength);
		let score = 0;
		let covered = 0;
		for (const term of queryTerms) {
			const count = document.textCounts.get(term) ?? 0;
			const weight =
				(document.nameTerms.has(term) ? NAME_WEIGHT : 0) +
				(document.namespaceTerms.has(term) ? NAMESPACE_WEIGHT : 0) +
				(count * (K1 + 1)) / (count + norm);
			if (weight > 0) covered++;
			score += idf.get(term)! * weight;
		}
		if (score === 0) continue;
		const local = document.localNameTerms;
		if (local.length > 0 && local.every((term) => queryTerms.has(term))) score += fullNameBonus;
		matches.push({ name: document.name, score, covered, exact: isExactNameQuery(exactQuery, document.name) });
	}
	return matches
		.sort(
			(left, right) =>
				Number(right.name === literal) - Number(left.name === literal) ||
				Number(right.exact) - Number(left.exact) ||
				right.covered - left.covered ||
				right.score - left.score,
		)
		.slice(0, limit)
		.map((match) => match.name);
}

const K1 = 1.2;

const B = 0.75;

/**
 * A query term in the name counts this many times its IDF. The text part of a term is at most `K1 + 1` (2.2) times
 * its IDF and about 1 for a single mention, so a name match beats any number of mentions in the text.
 */
const NAME_WEIGHT = 3;

/**
 * A query term in the namespace text counts this many times its IDF. Every tool of the namespace shares it, so it helps
 * find the namespace but not the tool in it.
 */
const NAMESPACE_WEIGHT = 0.5;

/** A document split into the fields the ranker weighs differently. */
type IndexedDocument = SearchDocument & {
	/** Terms of the name: `mcp`, `app`, `thread`, `read` for `mcp__app__thread_read`. */
	nameTerms: ReadonlySet<string>;
	/** Terms of the name after its last `__`, the part models say: `thread`, `read`. */
	localNameTerms: readonly string[];
	textCounts: ReadonlyMap<string, number>;
	textLength: number;
	namespaceTerms: ReadonlySet<string>;
};

// A readonly search view can still have a mutable owner. Keep the indexed fields for comparison.
const indexedDocuments = new WeakMap<SearchDocument, IndexedDocument>();

function indexDocument(document: SearchDocument, namespaces: Map<string, ReadonlySet<string>>): IndexedDocument {
	const cached = indexedDocuments.get(document);
	if (
		cached &&
		cached.name === document.name &&
		cached.text === document.text &&
		cached.namespaceText === document.namespaceText
	) {
		return cached;
	}
	const namespace = document.namespaceText ?? "";
	let namespaceTerms = namespaces.get(namespace);
	if (!namespaceTerms) {
		namespaceTerms = new Set(tokenize(namespace));
		namespaces.set(namespace, namespaceTerms);
	}
	const text = tokenize(document.text);
	const textCounts = new Map<string, number>();
	for (const term of text) textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
	const nameTerms = new Set(tokenize(document.name));
	const local = document.name.split("__").at(-1)!;
	const indexed = {
		name: document.name,
		text: document.text,
		namespaceText: document.namespaceText,
		nameTerms,
		localNameTerms: local === document.name ? [...nameTerms] : [...new Set(tokenize(local))],
		textCounts,
		textLength: text.length,
		namespaceTerms,
	};
	indexedDocuments.set(document, indexed);
	return indexed;
}

let wordSegmenter: Intl.Segmenter | undefined;

const STOP_WORDS: ReadonlySet<string> = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"in",
	"is",
	"it",
	"of",
	"on",
	"or",
	"that",
	"the",
	"this",
	"to",
	"with",
]);

/** Split identifiers and fold plurals. Keep stop words for name filters, never for relevance scoring. */
export function tokenize(text: string, field: "text" | "name" = "text"): string[] {
	// ASCII is already NFC. Match runs directly, ending an acronym before the capital in e.g. HTMLParser.
	const ascii = !/[\x80-\uFFFF]/.test(text);
	const words = ascii ? (text.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]*[a-z0-9]+|[A-Z]+/g) ?? []) : unicodeWords(text);
	const terms: string[] = [];
	for (const token of words) {
		if (token.length === 0) continue;
		const word = ascii ? token.toLowerCase() : token;
		if (STOP_WORDS.has(word)) {
			if (field === "name") terms.push(word);
		} else {
			terms.push(ascii || /^[a-z0-9]+$/.test(word) ? stem(word) : word);
		}
	}
	return terms;
}

function unicodeWords(text: string): string[] {
	const normalized = text
		.normalize("NFC")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
	// The segmenter costs about 15 times a split. Plain ASCII splits into the same words at spaces, so only other
	// text, such as Chinese written without spaces, goes through it.
	if (/^[a-z0-9 ]*$/.test(normalized)) return normalized.split(" ");
	wordSegmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
	return Array.from(wordSegmenter.segment(normalized), (segment) => (segment.isWordLike ? segment.segment : ""));
}

/** Naive singular form, so `issues` matches `issue` and `searches` matches `search`. */
function stem(term: string): string {
	if (term.length <= 3 || !term.endsWith("s")) return term;
	if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
	if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) return term.slice(0, -2);
	return term.endsWith("ss") ? term : term.slice(0, -1);
}

/** Lowercase with characters invalid in script identifiers as `_`, so `dev-radius` matches `dev_radius`. */
function normalizeName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_$]/g, "_");
}

/**
 * Whether the whole query is the tool's name: its full name or a suffix after a `__` separator, so `thread_read` and
 * `app__thread_read` both name `mcp__app__thread_read`.
 */
function isExactNameQuery(query: string, name: string): boolean {
	const normalized = normalizeName(name);
	return normalized === query || normalized.endsWith(`__${query}`);
}

/**
 * Search text of a tool: its description and its parameters' names and descriptions, following local `$ref`s. The
 * ranker reads the name from the document's `name`.
 */
export function toolSearchText(tool: { readonly description?: string; readonly inputSchema?: unknown }): string {
	const parts = [tool.description ?? ""];
	schemaText(tool.inputSchema, tool.inputSchema, parts, new Set([tool.inputSchema]));
	return parts.filter((part) => part.trim() !== "").join(" ");
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Schema descriptions and property names, recursively, following local `$ref`s into `root`. `seen` holds the
 * subschemas already reached through a reference, so recursive and shared definitions are read once, and
 * definitions no property references are not read.
 */
function schemaText(schema: unknown, root: unknown, parts: string[], seen: Set<unknown>): void {
	if (!isObject(schema)) return;
	if (typeof schema.$ref === "string") {
		const target = resolveSchemaRef(schema.$ref, root);
		if (isObject(target) && !seen.has(target)) {
			seen.add(target);
			schemaText(target, root, parts, seen);
		}
	}
	if (typeof schema.description === "string") parts.push(schema.description);
	if (isObject(schema.properties)) {
		for (const [name, property] of Object.entries(schema.properties)) {
			parts.push(name);
			schemaText(property, root, parts, seen);
		}
	}
	schemaText(schema.items, root, parts, seen);
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		const variants = schema[key];
		if (Array.isArray(variants)) for (const variant of variants) schemaText(variant, root, parts, seen);
	}
}
