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
	/** Namespace name, kept even when a scoped search omits the shared namespace text. */
	readonly namespaceName?: string;
	/** Name, description, and instructions of the tool's namespace. */
	readonly namespaceText?: string;
};

export type SearchName = Pick<SearchDocument, "name" | "namespaceName">;

export type SearchMatch = { readonly name: string; readonly strong: boolean };

type NameWord = { readonly text: string; readonly terms: readonly string[]; readonly required: boolean };

const NAME_EDGES = /^[^\p{L}\p{M}\p{N}_$]+|[^\p{L}\p{M}\p{N}_$]+$/gu;
const SERVER_EDGES = /^[^\p{L}\p{M}\p{N}_$-]+|[^\p{L}\p{M}\p{N}_$-]+$/gu;
const SEPARATOR_NAME = /^(?:mcp__)?([-_]+)$/i;
// Pi accepts separator-only MCP aliases, e.g. `---` becomes `mcp_____` in generated names.
const SEPARATOR_MCP_PREFIX = /^mcp__([-_]+)__./i;

function nameTerms(name: string, inferNamespace = false): string[] {
	const terms = tokenize(name, "name");
	const separators =
		SEPARATOR_NAME.exec(name)?.[1] ?? (inferNamespace ? SEPARATOR_MCP_PREFIX.exec(name)?.[1] : undefined);
	if (separators !== undefined) terms.push(separators.replaceAll("-", "_"));
	return terms;
}

function nameTermsOf({ name, namespaceName }: SearchName): ReadonlySet<string> {
	return new Set([...nameTerms(name, namespaceName === undefined), ...nameTerms(namespaceName ?? "")]);
}

export function searchQuery(query: string) {
	const literal = query.trim();
	const words = literal.split(/\s+/);
	const names: NameWord[] = words.flatMap((word) => {
		const required = word.startsWith("+");
		const server = required ? word.replace(SERVER_EDGES, "") : "";
		const text = SEPARATOR_NAME.test(server) ? server : word.replace(NAME_EDGES, "");
		if (!required && !text.includes("_") && words.length > 1) return [];
		const terms = required ? nameTerms(text) : tokenize(text);
		return terms.length === 0 ? [] : [{ text, terms, required }];
	});
	const required = names.flatMap((word) => (word.required ? word.terms : []));
	// A +word can name a tool on its own. In a multiword query it qualifies the actual request.
	const intent =
		words.length === 1 || required.length === 0 ? literal : words.filter((word) => !word.startsWith("+")).join(" ");
	const wanted = new Set(
		[
			intent.replace(NAME_EDGES, ""),
			...names.filter((word) => !word.required || words.length === 1).map(({ text }) => text),
		].filter((name) => name !== ""),
	);
	const terms = new Set(tokenize(query));
	return {
		literal,
		terms,
		intentTerms: intent === literal ? terms : new Set(tokenize(intent)),
		names,
		required,
		wanted,
	};
}

/** Try literal, case-folded, then normalized spellings, with full names before suffixes at each level. */
export function namedByQuery(query: ReturnType<typeof searchQuery>, tools: readonly SearchName[]): string[] {
	if (query.wanted.size === 0) return [];
	const eligible =
		query.required.length === 0
			? tools
			: tools.filter((tool) => {
					const terms = nameTermsOf(tool);
					return query.required.every((term) => terms.has(term));
				});
	const entries = eligible.map(({ name }) => {
		const suffixes = nameSuffixes(name);
		return {
			name,
			folded: name.toLowerCase(),
			suffixes,
			full: normalizeName(name),
			aliases: suffixes.map(normalizeName),
		};
	});
	const named = new Set<string>();
	for (const spelling of query.wanted) {
		const folded = spelling.toLowerCase();
		const normalized = normalizeName(spelling);
		const tiers: ((entry: (typeof entries)[number]) => boolean)[] = [
			(entry) => entry.name === spelling,
			(entry) => entry.suffixes.includes(spelling),
			(entry) => entry.folded === folded,
			(entry) => entry.suffixes.some((suffix) => suffix.toLowerCase() === folded),
			(entry) => entry.full === normalized,
			(entry) => entry.aliases.includes(normalized),
		];
		for (const tier of tiers) {
			const matches = entries.filter(tier);
			if (matches.length === 0) continue;
			for (const { name } of matches) named.add(name);
			break;
		}
	}
	return entries.filter(({ name }) => named.has(name)).map(({ name }) => name);
}

export function unknownQueryNames(
	query: ReturnType<typeof searchQuery>,
	tools: readonly SearchName[],
	namespaces: readonly string[],
): string[] {
	if (query.names.length === 0) return [];
	const names = [...tools.map(nameTermsOf), ...namespaces.map((name) => new Set(nameTerms(name)))];
	return [
		...new Set(
			query.names
				.filter((word) => !names.some((terms) => word.terms.every((term) => terms.has(term))))
				.map(({ text }) => text),
		),
	];
}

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
	return rankSearch(searchQuery(query), documents, limit).map(({ name }) => name);
}

/**
 * Rank the same search for a loader, which may only activate strong matches. Its exact matches include
 * already-declared or unavailable tools, so a query that only names one never loads a similar tool instead.
 */
export function rankSearch(
	query: ReturnType<typeof searchQuery>,
	documents: readonly SearchDocument[],
	limit: number,
	modelNames?: ReadonlySet<string>,
): SearchMatch[] {
	const { terms: queryTerms, intentTerms, required, literal } = query;
	if ((queryTerms.size === 0 && required.length === 0) || documents.length === 0 || limit <= 0) return [];
	const namespaces = new Map<string, ReadonlySet<string>>();
	const namespaceNames = new Map<string, ReadonlySet<string>>();
	const stems = new Map<string, string>();
	const stemmed = (term: string) => {
		let stem = stems.get(term);
		if (stem === undefined) {
			stem = relevanceStem(term);
			stems.set(term, stem);
		}
		return stem;
	};
	const indexed: IndexedDocument[] = [];
	let length = 0;
	for (const document of documents) {
		const entry = indexDocument(document, namespaces, namespaceNames);
		indexed.push(entry);
		length += entry.textLength;
	}
	const exact = modelNames ?? new Set(namedByQuery(query, documents));
	const namedTerms = [...exact].map((name) => new Set(tokenize(name)));
	const onlyNames =
		namedTerms.length > 0 && [...intentTerms].every((term) => namedTerms.some((terms) => terms.has(term)));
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
	const modelSearch = modelNames !== undefined;
	const relevance = modelSearch ? new Set([...queryTerms].map(stemmed)) : queryTerms;
	const matches: (SearchMatch & { score: number; covered: number; exact: boolean })[] = [];
	for (const document of indexed) {
		const inName = (term: string) => document.nameTerms.has(term) || document.namespaceNameTerms.has(term);
		if (!required.every(inName)) continue;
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
		const stemIndex = modelSearch ? indexStems(document, stemmed) : undefined;
		let own = 0;
		let hasNameMatch = false;
		for (const term of relevance) {
			const named = stemIndex === undefined ? inName(term) : stemIndex.names.has(term);
			if (named || (stemIndex === undefined ? document.textCounts.has(term) : stemIndex.text.has(term))) own++;
			if (named && (term !== "mcp" || document.hasMcpNameTerm)) hasNameMatch = true;
		}
		if (score === 0 && own === 0 && queryTerms.size > 0) continue;
		const local = document.localNameTerms;
		if (local.length > 0 && local.every((term) => queryTerms.has(term))) score += fullNameBonus;
		const exactName = exact.has(document.name);
		const most = own === relevance.size || (hasNameMatch && own * 2 > relevance.size);
		matches.push({
			name: document.name,
			score,
			covered,
			exact: exactName,
			strong: exactName || (!onlyNames && most),
		});
	}
	return matches
		.sort(
			(left, right) =>
				Number(right.name === literal) - Number(left.name === literal) ||
				Number(right.exact) - Number(left.exact) ||
				(modelSearch ? Number(right.strong) - Number(left.strong) : 0) ||
				right.covered - left.covered ||
				right.score - left.score,
		)
		.slice(0, limit)
		.map(({ name, strong }) => ({ name, strong }));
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
	/** Whether `mcp` occurs beyond the naming protocol's prefix. */
	hasMcpNameTerm: boolean;
	namespaceNameTerms: ReadonlySet<string>;
	/** Terms of the name after its last `__`, the part models say: `thread`, `read`. */
	localNameTerms: readonly string[];
	textCounts: ReadonlyMap<string, number>;
	textLength: number;
	namespaceTerms: ReadonlySet<string>;
};

// A readonly search view can still have a mutable owner. Keep the indexed fields for comparison.
const indexedDocuments = new WeakMap<SearchDocument, IndexedDocument>();

function indexDocument(
	document: SearchDocument,
	namespaces: Map<string, ReadonlySet<string>>,
	namespaceNames: Map<string, ReadonlySet<string>>,
): IndexedDocument {
	const cached = indexedDocuments.get(document);
	if (
		cached &&
		cached.name === document.name &&
		cached.text === document.text &&
		cached.namespaceName === document.namespaceName &&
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
	const namespaceName = document.namespaceName ?? "";
	let namespaceNameTerms = namespaceNames.get(namespaceName);
	if (!namespaceNameTerms) {
		namespaceNameTerms = new Set(nameTerms(namespaceName));
		namespaceNames.set(namespaceName, namespaceNameTerms);
	}
	const terms = nameTerms(document.name, document.namespaceName === undefined);
	const local = document.name.split("__").at(-1)!;
	const indexed = {
		name: document.name,
		text: document.text,
		namespaceName: document.namespaceName,
		namespaceText: document.namespaceText,
		nameTerms: new Set(terms),
		hasMcpNameTerm:
			terms.includes("mcp", /^mcp__/i.test(document.name) ? 1 : 0) ||
			(/^mcp_/i.test(namespaceName) ? nameTerms(namespaceName).includes("mcp", 1) : namespaceNameTerms.has("mcp")),
		namespaceNameTerms,
		localNameTerms: [...new Set(tokenize(local))],
		textCounts,
		textLength: text.length,
		namespaceTerms,
	};
	indexedDocuments.set(document, indexed);
	return indexed;
}

// Inflections affect model-search relevance only: never literal scores, exact names, or +requirements.
type StemIndex = { readonly names: ReadonlySet<string>; readonly text: ReadonlySet<string> };
const stemIndexes = new WeakMap<IndexedDocument, StemIndex>();

function indexStems(document: IndexedDocument, stem: (term: string) => string): StemIndex {
	let index = stemIndexes.get(document);
	if (index === undefined) {
		index = {
			names: new Set([...document.nameTerms, ...document.namespaceNameTerms].map(stem)),
			text: new Set([...document.textCounts.keys()].map(stem)),
		};
		stemIndexes.set(document, index);
	}
	return index;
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

// Porter suffix rules (https://snowballstem.org/algorithms/porter/stemmer.html), used by Fitch Pi's model search.
const PORTER_REPLACE: readonly (readonly [string, string])[] = [
	["ational", "ate"],
	["tional", "tion"],
	["enci", "ence"],
	["anci", "ance"],
	["izer", "ize"],
	["bli", "ble"],
	["alli", "al"],
	["entli", "ent"],
	["eli", "e"],
	["ousli", "ous"],
	["ization", "ize"],
	["ation", "ate"],
	["ator", "ate"],
	["alism", "al"],
	["iveness", "ive"],
	["fulness", "ful"],
	["ousness", "ous"],
	["aliti", "al"],
	["iviti", "ive"],
	["biliti", "ble"],
	["logi", "log"],
];
const PORTER_SHORTEN: readonly (readonly [string, string])[] = [
	["icate", "ic"],
	["ative", ""],
	["alize", "al"],
	["iciti", "ic"],
	["ical", "ic"],
	["ful", ""],
	["ness", ""],
];

/** Porter measures a stem by its vowel-to-consonant transitions. Initial `y` is a consonant. */
function porterMeasure(word: string): number {
	let count = 0;
	let vowel = false;
	for (let position = 0; position < word.length; position++) {
		const letter = word[position]!;
		const next: boolean = "aeiou".includes(letter) || (position > 0 && letter === "y" && !vowel);
		if (vowel && !next) count++;
		vowel = next;
	}
	return count;
}

function porterReplace(word: string, rules: readonly (readonly [string, string])[]): string {
	for (const [suffix, replacement] of rules) {
		if (!word.endsWith(suffix) || word.length <= suffix.length) continue;
		const root = word.slice(0, -suffix.length);
		return porterMeasure(root) > 0 ? root + replacement : word;
	}
	return word;
}

const PORTER_SHORT_VOWEL = /^[^aeiou][^aeiouy]*[aeiouy][^aeiouwxy]$/;
const PORTER_VOWEL = /[aeiou]|.y/;

function relevanceStem(term: string): string {
	if (!/^[a-z]{4,}$/.test(term)) return term;
	let word = term.replace(/(?:sses|ies)$/, (suffix) => suffix.slice(0, -2)).replace(/([^s])s$/, "$1");
	if (word.endsWith("eed")) {
		if (porterMeasure(word.slice(0, -3)) > 0) word = word.slice(0, -1);
	} else {
		const root = word.replace(/(?:ed|ing)$/, "");
		if (root !== word && PORTER_VOWEL.test(root)) {
			word = root;
			if (/(?:at|bl|iz)$/.test(root) || PORTER_SHORT_VOWEL.test(root)) word += "e";
			else if (/([^aeiouylsz])\1$/.test(root)) word = root.slice(0, -1);
		}
	}
	if (word.endsWith("y") && PORTER_VOWEL.test(word.slice(0, -1))) word = `${word.slice(0, -1)}i`;
	word = porterReplace(porterReplace(word, PORTER_REPLACE), PORTER_SHORTEN);
	const root =
		/^(.*?)(?:al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|(?<=[st])ion|ou|ism|ate|iti|ous|ive|ize)$/.exec(
			word,
		)?.[1];
	if (root !== undefined && porterMeasure(root) > 1) word = root;
	if (word.endsWith("e")) {
		const root = word.slice(0, -1);
		const measure = porterMeasure(root);
		if (measure > 1 || (measure === 1 && !PORTER_SHORT_VOWEL.test(root))) word = root;
	}
	if (word.endsWith("ll") && porterMeasure(word) > 1) word = word.slice(0, -1);
	return word === "evalu" ? "eval" : word;
}

/** Lowercase with characters invalid in script identifiers as `_`, so `dev-radius` matches `dev_radius`. */
function normalizeName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_$]/g, "_")
		.replace(/_+/g, "_");
}

/** `thread_read`, `app__thread_read`, and `app thread read` all name `mcp__app__thread_read`. */
function nameSuffixes(name: string): string[] {
	const segments = name.split("__");
	return segments.slice(1).map((_, index) => segments.slice(index + 1).join("__"));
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
	if (isObject(schema.additionalProperties)) schemaText(schema.additionalProperties, root, parts, seen);
	if (Array.isArray(schema.prefixItems)) {
		for (const item of schema.prefixItems) schemaText(item, root, parts, seen);
	}
	if (Array.isArray(schema.items)) {
		for (const item of schema.items) schemaText(item, root, parts, seen);
		schemaText(schema.additionalItems, root, parts, seen);
	} else {
		schemaText(schema.items, root, parts, seen);
	}
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		const variants = schema[key];
		if (Array.isArray(variants)) for (const variant of variants) schemaText(variant, root, parts, seen);
	}
}
