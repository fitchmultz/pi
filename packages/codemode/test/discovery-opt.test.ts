import { describe, expect, it } from "vitest";
import { type DiscoveryCatalog, discover, searchCatalog } from "../src/discovery.ts";
import { rankDocuments, type SearchDocument, tokenize } from "../src/ranking.ts";

// Keep the original split and scoring rules independent of the optimized paths.
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const stops = new Set("a an and are as at be by for from in is it of on or that the this to with".split(" "));

function referenceTerms(text: string, field: "text" | "name" = "text"): string[] {
	const normalized = text
		.normalize("NFC")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
	const words = /^[a-z0-9 ]*$/.test(normalized)
		? normalized.split(" ")
		: Array.from(segmenter.segment(normalized), (part) => (part.isWordLike === true ? part.segment : ""));
	return words
		.filter((word) => word !== "" && (field === "name" || !stops.has(word)))
		.map((word) => {
			if (!/^[a-z0-9]+$/.test(word) || stops.has(word)) {
				return word;
			}
			if (word.length > 4 && word.endsWith("ies")) {
				return `${word.slice(0, -3)}y`;
			}
			if (word.length > 4 && /(ches|shes|sses|xes|zes)$/.test(word)) {
				return word.slice(0, -2);
			}
			if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) {
				return word.slice(0, -1);
			}
			return word;
		});
}

function referenceRank(query: string, documents: readonly SearchDocument[], limit: number): string[] {
	const terms = [...new Set(referenceTerms(query))];
	const indexed = documents.map(({ name, text, namespaceText }) => ({
		name,
		identifier: referenceTerms(name),
		local: referenceTerms(name.split("__").at(-1) ?? ""),
		text: referenceTerms(text),
		namespace: referenceTerms(namespaceText ?? ""),
	}));
	const meanLength = indexed.reduce((sum, doc) => sum + doc.text.length, 0) / indexed.length;
	const average = meanLength === 0 || Number.isNaN(meanLength) ? 1 : meanLength;
	const idf = terms.map((term) => {
		const frequency = indexed.filter(
			(doc) => doc.identifier.includes(term) || doc.text.includes(term) || doc.namespace.includes(term),
		).length;
		return Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5));
	});
	const normalize = (name: string) =>
		name
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_$]/g, "_");
	const exactQuery = normalize(query);
	const matches = indexed.map((doc) => {
		const norm = 1.2 * (1 - 0.75 + (0.75 * doc.text.length) / average);
		let score = 0;
		let covered = 0;
		terms.forEach((term, index) => {
			const count = doc.text.filter((word) => word === term).length;
			const weight =
				(doc.identifier.includes(term) ? 3 : 0) +
				(doc.namespace.includes(term) ? 0.5 : 0) +
				(count * 2.2) / (count + norm);
			if (weight > 0) {
				covered++;
			}
			score += idf[index] * weight;
		});
		if (doc.local.length > 0 && doc.local.every((word) => terms.includes(word))) {
			score += idf.reduce((sum, value) => sum + value, 0);
		}
		const name = normalize(doc.name);
		const exact = Number(name === exactQuery || name.endsWith(`__${exactQuery}`));
		return { name: doc.name, score, covered, exact };
	});
	return matches
		.filter((match) => match.score > 0)
		.sort((a, b) => {
			if (b.exact !== a.exact) {
				return b.exact - a.exact;
			}
			if (b.covered !== a.covered) {
				return b.covered - a.covered;
			}
			return b.score - a.score;
		})
		.slice(0, limit)
		.map((match) => match.name);
}

describe("discovery ranking equivalence", () => {
	it("preserves identifier boundaries, stop words, stemming and Unicode segmentation in both fields", () => {
		const cases = [
			"",
			Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).join(""),
			"listItems PascalCase HTMLParser getURLPath JSON2XMLReader XML3abc42HTTP2 file9Id foo_bar__baz",
			"api/v1.2:repo?...$name=read-user's#id\t\n",
			[...stops].join(" "),
			"pies queries watches dishes classes boxes quizzes users bus glass status",
			"CAFÉ cafe\u0301 éléments déployés 中文搜索 文書を検索 फ़ाइल खोजें",
			"搜索GitHub_issues 😀🚀 fetchURLs… CJK文書を検索",
		];
		// Exercise adjacent runs of capitals, lowercase letters, digits and separators.
		const pieces = ["A", "BC", "d", "ef", "0", "_"];
		cases.push(
			pieces
				.flatMap((a) => pieces.flatMap((b) => pieces.flatMap((c) => pieces.map((d) => a + b + c + d))))
				.join(" "),
		);
		for (const field of ["text", "name"] as const) {
			for (const text of cases) {
				expect(tokenize(text, field)).toEqual(referenceTerms(text, field));
			}
		}
	});

	it("ranks cold, repeated and reordered documents identically to the original BM25", () => {
		const namespaceText = "dev-app: Kubernetes deployments and cluster logs";
		const documents: SearchDocument[] = [
			{ name: "mcp__dev-app__thread_read", text: "Read log entries for a thread.", namespaceText },
			{ name: "mcp__dev-app__deploy", text: "Deploy deploy deploy HTMLParser", namespaceText },
			{ name: "mcp__dev-app__status", text: "Read the deployment status", namespaceText },
			{ name: "mcp__docs__read", text: "Search thread logs and café 中文搜索" },
			{ name: "listIssues", text: "Issues issues queries searches" },
			{ name: "first", text: "tie" },
			{ name: "last", text: "tie" },
			{ name: "getURLPath", text: "" },
		];
		for (const query of [
			"thread_read",
			"DEV_APP__thread_read",
			"mcp__dev-app__deploy",
			"read",
			"thread read status",
			"deploy clusters",
			"Kubernetes",
			"logs log logs",
			"deploy unknown",
			"HTMLParser",
			"getURLPath",
			"issues search",
			"cafe\u0301",
			"中文搜索",
			"tie",
			"the",
			"unrelated",
		]) {
			for (const limit of [8, 1]) {
				expect(rankDocuments(query, documents, limit)).toEqual(referenceRank(query, documents, limit));
			}
		}
		documents.reverse();
		expect(rankDocuments("tie", documents, 8)).toEqual(["last", "first"]);
		expect(rankDocuments("read logs", documents.slice(3), 8)).toEqual(
			referenceRank("read logs", documents.slice(3), 8),
		);
	});

	it("keeps namespace terms out of scoped searches and respects catalog order across scopes", () => {
		const namespaces = [{ name: "one", instructions: "blue" }, { name: "two" }];
		const tools = [
			{ name: "first", namespace: "one", description: "Open" },
			{ name: "second", namespace: "two", description: "Open" },
			{ name: "third", namespace: "one", description: "Open" },
		];
		const catalog = { namespaces, tools };
		expect(searchCatalog(catalog, "blue", 6)).toEqual([tools[0], tools[2]]);
		expect(searchCatalog(catalog, "blue", 6, namespaces.slice(0, 1))).toEqual([]);
		expect(searchCatalog(catalog, "open", 6, [...namespaces].reverse())).toEqual(tools);
		expect(searchCatalog(catalog, "blue", 6)).toEqual([tools[0], tools[2]]);
		expect(searchCatalog({ tools, namespaces: [] }, "blue", 6)).toEqual([]);
	});
});

describe("discovery after in-place edits", () => {
	it("refreshes descriptions and replaced input schemas in global and scoped searches", () => {
		const namespaces = [{ name: "docs" }];
		const tool = { name: "t", namespace: "docs", description: "blue", inputSchema: { description: "small" } };
		const catalog = { tools: [tool], namespaces };
		expect(searchCatalog(catalog, "blue", 1)).toEqual([tool]);
		expect(searchCatalog(catalog, "blue", 1, namespaces)).toEqual([tool]);
		tool.description = "red";
		expect(searchCatalog(catalog, "red", 1)).toEqual([tool]);
		expect(searchCatalog(catalog, "blue", 1)).toEqual([]);
		expect(searchCatalog(catalog, "red", 1, namespaces)).toEqual([tool]);
		tool.inputSchema = { description: "large" };
		expect(searchCatalog(catalog, "small", 1, namespaces)).toEqual([]);
		expect(searchCatalog(catalog, "large", 1)).toEqual([tool]);
	});

	it("returns the renamed tool rather than an undefined search hit in api()", () => {
		const tool = { name: "t", description: "blue" };
		const catalog = { tools: [tool], namespaces: [] };
		expect(searchCatalog(catalog, "blue", 1)).toEqual([tool]);
		tool.name = "u";
		expect(discover(catalog, "api", [{ query: "blue" }])).toContain("tools.u(");
		expect(searchCatalog(catalog, "blue", 1)).toEqual([tool]);
		expect(searchCatalog(catalog, "t", 1)).toEqual([]);
	});

	it("refreshes namespace groups and tie order when tools are added, reordered or moved", () => {
		const first = { name: "first", namespace: "docs", description: "open" };
		const second = { name: "second", namespace: "docs", description: "open" };
		const catalog = { tools: [first], namespaces: [{ name: "docs" }, { name: "other" }] };
		expect(discover(catalog, "api", ["docs"])).toContain("tools.first(");
		catalog.tools.push(second);
		expect(discover(catalog, "api", ["docs"])).toContain("tools.second(");
		expect(searchCatalog(catalog, "open", 2)).toEqual([first, second]);
		catalog.tools.reverse();
		expect(searchCatalog(catalog, "open", 2)).toEqual([second, first]);
		first.namespace = "other";
		expect(discover(catalog, "api", ["docs"])).not.toContain("tools.first(");
		expect(discover(catalog, "api", ["other"])).toContain("tools.first(");
	});

	it("refreshes namespace text when instructions change or namespaces are added or removed", () => {
		const namespace = { name: "docs", instructions: "blue" };
		const tool = { name: "read", namespace: "docs" };
		const catalog = { tools: [tool], namespaces: [namespace] };
		expect(searchCatalog(catalog, "blue", 1)).toEqual([tool]);
		namespace.instructions = "red";
		expect(searchCatalog(catalog, "blue", 1)).toEqual([]);
		expect(searchCatalog(catalog, "red", 1)).toEqual([tool]);
		catalog.namespaces.pop();
		expect(searchCatalog(catalog, "red", 1)).toEqual([]);
		catalog.namespaces.push(namespace);
		expect(searchCatalog(catalog, "red", 1)).toEqual([tool]);
	});

	it("refreshes global and scoped search results when nested inputSchema fields mutate in place", () => {
		const namespace = { name: "docs" };
		const schema = {
			type: "object",
			properties: { foo: { type: "string", description: "cerulean" } },
		};
		const tool = { name: "docs__find", namespace: "docs", inputSchema: schema };
		const catalog: DiscoveryCatalog = { tools: [tool], namespaces: [namespace] };
		expect(searchCatalog(catalog, "cerulean", 1)).toEqual([tool]);
		expect(searchCatalog(catalog, "cerulean", 1, [namespace])).toEqual([tool]);
		schema.properties.foo.description = "vermilion";
		expect(searchCatalog(catalog, "cerulean", 1)).toEqual([]);
		expect(searchCatalog(catalog, "vermilion", 1)).toEqual([tool]);
		expect(searchCatalog(catalog, "cerulean", 1, [namespace])).toEqual([]);
		expect(searchCatalog(catalog, "vermilion", 1, [namespace])).toEqual([tool]);
	});

	it("reindexes each changed search document field without replacing the document", () => {
		const doc = { name: "first", text: "blue", namespaceText: "small" };
		const docs = [doc];
		expect(rankDocuments("blue", docs, 1)).toEqual(["first"]);
		doc.text = "red";
		expect(rankDocuments("blue", docs, 1)).toEqual([]);
		expect(rankDocuments("red", docs, 1)).toEqual(["first"]);
		doc.name = "second";
		expect(rankDocuments("second", docs, 1)).toEqual(["second"]);
		doc.namespaceText = "large";
		expect(rankDocuments("small", docs, 1)).toEqual([]);
		expect(rankDocuments("large", docs, 1)).toEqual(["second"]);
	});
});

describe("full declarations within one api() answer", () => {
	const catalog: DiscoveryCatalog = {
		namespaces: [{ name: "docs", instructions: "Use paths." }],
		tools: [
			{
				name: "read",
				description: "Read files.",
				outputSchema: { properties: { body: { type: "string", description: "Contents." } } },
			},
			{ name: "docs__open", namespace: "docs", description: "Open documents." },
			{ name: "docs__save", namespace: "docs", description: "Save documents." },
		],
	};
	const api = (...args: unknown[]): string => {
		const result = discover(catalog, "api", args);
		if (typeof result !== "string") {
			throw new Error("Expected api() to return a string");
		}
		return result;
	};

	it("emits a repeated full declaration once, without empty blocks", () => {
		expect(api("read", "read")).toBe(api("read"));
		expect(api("read", "read", "docs.open")).toBe(`${api("read")}\n\n${api("docs.open")}`);
	});

	it("deduplicates full declarations shared by names, namespaces and scoped searches", () => {
		expect(api("docs", "open", "docs.save", "docs")).toBe(api("docs"));
		expect(api("open", "docs", "docs.open")).toBe(
			`${api("open")}\n\n// Save documents.\ntools.docs__save(args: unknown): Promise<unknown>;`,
		);
		expect(api({ query: "open", namespace: "docs" }, "docs.open")).toBe(api("docs"));
	});

	it("retains each search context and upgrades hits to whole documentation", () => {
		const first = { query: "read" };
		const second = { query: "files" };
		expect(api(first)).not.toContain("/* Contents */");
		expect(api("read")).toContain("/* Contents */");
		expect(api(first, second, "read", "read")).toBe(`${api(first)}\n\n${api(second)}\n\n${api("read")}`);
		expect(api("read", first)).toBe(`${api("read")}\n\n${api(first)}`);
	});

	it("does not mark a failed full namespace rendering or its summary as a full declaration", () => {
		const large = {
			namespaces: [{ name: "docs" }],
			tools: [{ name: "docs__read", namespace: "docs", description: `Read. ${"detail ".repeat(900)}End.` }],
		};
		const text = discover(large, "api", ["docs", "docs.read", "docs.read"]);
		if (typeof text !== "string") {
			throw new Error("Expected api() to return a string");
		}
		expect(text).toContain("// Read. …");
		expect(text.match(/End\./g)).toHaveLength(1);
		expect(text.match(/tools\.docs__read\(/g)).toHaveLength(2);
	});
});
