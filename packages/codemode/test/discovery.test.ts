import { describe, expect, it } from "vitest";
import { renderDeclarations } from "../src/declarations.ts";
import {
	codemodeSection,
	type DiscoveryCatalog,
	type DiscoveryGlobal,
	type DiscoveryTool,
	discover,
	namedNamespaces,
	offeredToolsLine,
	scopedNamespaces,
	searchToolCatalog,
} from "../src/discovery.ts";

describe("discover", () => {
	const content = {
		title: "McpContent",
		type: "object",
		properties: { type: { enum: ["text", "image"] }, text: { type: "string" } },
		required: ["type"],
	};
	const result = (structured: Record<string, unknown>) => ({
		type: "object",
		properties: { content: { type: "array", items: content }, structuredContent: structured },
		required: ["content"],
	});
	const catalog: DiscoveryCatalog = {
		namespaces: [
			{ name: "mcp__github", description: "GitHub", instructions: "Repositories are owner/name." },
			{ name: "billing", description: "Invoices", aliases: ["money"] },
		],
		tools: [
			{
				name: "mcp__github__get_release",
				namespace: "mcp__github",
				description: "Get the latest release of a repository. Drafts are left out.",
				inputSchema: {
					type: "object",
					properties: { repo: { type: "string", description: "Repository, e.g. octo/cat." } },
					required: ["repo"],
				},
				outputSchema: result({
					type: "object",
					properties: {
						tag: { type: "string" },
						author: { type: "object", properties: { login: { type: "string" } } },
					},
				}),
			},
			{
				name: "mcp__github__list_issues",
				namespace: "mcp__github",
				description: "List issues of a repository.",
				inputSchema: {
					type: "object",
					properties: { repo: { type: "string" }, state: { enum: ["open", "closed"] } },
				},
				outputSchema: result({}),
			},
			{
				name: "list_invoices",
				namespace: "billing",
				description: "List invoices of an account.\nPages hold 10; pass next_cursor for the next page.",
				inputSchema: {
					type: "object",
					properties: { account: { type: "string", description: "Account slug" } },
					required: ["account"],
				},
				outputSchema: { type: "object", properties: { amount: { type: "integer", description: "Cents" } } },
			},
			{
				name: "read",
				description: "Read a file.",
				inputSchema: { type: "object", properties: { path: { type: "string" } } },
			},
		],
	};
	const api = (...args: unknown[]) => discover(catalog, "api", args) as string;

	it("keeps script and model search inside the requested namespace and requires terms in names", () => {
		const scope = scopedNamespaces(catalog, "money");
		expect(discover(catalog, "searchTools", ["+billing list", { namespace: "money" }])).toMatchObject([
			{ name: "list_invoices" },
		]);
		expect(searchToolCatalog(catalog, "+github list", [], scope)).toMatchObject({ matches: [], unknown: ["github"] });
		expect(searchToolCatalog(catalog, "+repositories list", []).matches).toEqual([]);
		const missing = "mcp__github__list_releases";
		expect(searchToolCatalog(catalog, missing, [])).toMatchObject({ matches: [], unknown: [missing] });
	});

	it("applies required name terms to already-active and unavailable tools", () => {
		const local = { name: "read_file" };
		const remote = { name: "repo__read_file", namespace: "mcp__github" };
		const related = { name: "repo__read_file_excerpt", namespace: "mcp__github" };
		const namespaces = [{ name: "mcp__github" }];
		const query = "+github read_file";
		expect(searchToolCatalog({ tools: [remote, related], namespaces }, query, [local])).toEqual({
			matches: [
				{ tool: remote, name: remote.name, strong: true },
				{ tool: related, name: related.name, strong: false },
			],
			named: [],
			unknown: [],
		});
		expect(searchToolCatalog({ tools: [], namespaces }, query, [local, remote]).named).toEqual([remote.name]);
	});

	it("does not treat a multiword query's required term as an exact tool name", () => {
		const search = { name: "mcp__docs__search", namespace: "mcp__docs", description: "Find a page." };
		const namespaces = [{ name: "mcp__docs" }];
		const tools = { tools: [search], namespaces };
		const query = "+search export records";
		expect(searchToolCatalog(tools, query, []).matches).toEqual([{ tool: search, name: search.name, strong: false }]);
		expect(searchToolCatalog({ tools: [], namespaces }, query, [search]).named).toEqual([]);
		expect(searchToolCatalog(tools, "+search", []).matches[0]?.strong).toBe(true);
	});

	it("uses inflections for model relevance, not for exact names or +requirements", () => {
		const navigate = {
			name: "mcp__browser__navigation",
			namespace: "mcp__browser",
			description: "Evaluate scripts.",
		};
		const browser = { tools: [navigate], namespaces: [{ name: "mcp__browser", description: "Records network." }] };
		for (const query of ["browser navigate", "eval", "evaluated"]) {
			expect(searchToolCatalog(browser, query, []).matches).toEqual([
				expect.objectContaining({ tool: navigate, strong: true }),
			]);
		}
		expect(searchToolCatalog(browser, "+navigating browser", []).matches).toEqual([]);
		expect(searchToolCatalog(browser, "navigating navigation history tabs", []).matches[0]?.strong).toBe(false);
		expect(searchToolCatalog(browser, "record", []).matches[0]?.strong).toBe(false);
		expect(searchToolCatalog(browser, "recorded", []).matches).toEqual([]);
	});

	it.each([
		["navigate navigation", "Plan navigation routes."],
		["list all listings", "List all collections."],
	])("counts distinct stems in both matched terms and the query (%s)", (query, description) => {
		const tool = { name: "mcp__portal__browse", description };
		expect(searchToolCatalog({ tools: [tool], namespaces: [] }, query, []).matches).toEqual([
			{ name: tool.name, tool, strong: true },
		]);
	});

	it.each([
		["foo__bar", "mcp__github__foo__bar"],
		["+github foo_bar", "mcp__github__foo_bar"],
	])("prefers the literal suffix to normalized aliases for %s", (query, expected) => {
		const namespace = "mcp__github";
		const tools = ["mcp__github__foo__bar", "mcp__github__foo_bar"].map((name) => ({ name, namespace }));
		const namespaces = [{ name: namespace }];
		const { matches } = searchToolCatalog({ tools, namespaces }, query, []);
		expect(matches.filter(({ strong }) => strong).map(({ name }) => name)).toEqual([expected]);
		expect(searchToolCatalog({ tools: [], namespaces }, query, tools).named).toEqual([expected]);
	});

	it.each(["", "docs__"])("prefers the declared tool's literal case with prefix %j", (prefix) => {
		const active = { name: `${prefix}ReadFile` };
		const deferred = { name: `${prefix}readfile`, description: "Read a file." };
		const catalog = { tools: [deferred], namespaces: [] };
		expect(searchToolCatalog(catalog, "ReadFile", [active])).toEqual({
			matches: [{ name: deferred.name, tool: deferred, strong: false }],
			named: [active.name],
			unknown: [],
		});
		expect(searchToolCatalog(catalog, "READFILE", []).matches[0]?.strong).toBe(true);
	});

	it("keeps case-distinct MCP names unless a literal spelling selects one", () => {
		const names = ["mcp__App__Read", "mcp__app__read"];
		const tools = [...names, "mcp__app__read_all"].map((name) => ({ name }));
		const catalog = { tools, namespaces: [] };
		for (const name of names) {
			expect(searchToolCatalog(catalog, name, []).matches.map((match) => match.name)).toEqual([name]);
		}
		expect(searchToolCatalog(catalog, "MCP__APP__READ", []).matches.map(({ name }) => name)).toEqual(names);
	});

	it.each([
		["read_page", "mcp__docs"],
		["mcp__github__read", "mcp__proxy"],
	])("finds %s by its fully qualified name in %s", (name, namespace) => {
		const tool = { name, namespace };
		const namespaces = [{ name: namespace }];
		const query = `${namespace}__${name}`;
		expect(searchToolCatalog({ tools: [tool], namespaces }, query, [])).toEqual({
			matches: [{ name, tool, strong: true }],
			named: [],
			unknown: [],
		});
		expect(searchToolCatalog({ tools: [], namespaces }, query, [tool]).named).toEqual([name]);
	});

	it.each(["---", "___"])("matches a separator-only MCP server (%s) without a separate namespace", (server) => {
		const tool = { name: `mcp__${server}__list` };
		const other = { name: "mcp__docs__list" };
		expect(searchToolCatalog({ tools: [tool, other], namespaces: [] }, "+--- list", [])).toEqual({
			matches: [{ name: tool.name, tool, strong: true }],
			named: [],
			unknown: [],
		});
	});

	it("prefers literal names over another tool whose separators normalize the same way", () => {
		const tools = [{ name: "test__shelf__list" }, { name: "test_shelf_list" }];
		const shelf = { tools, namespaces: [] };
		for (const { name } of tools) {
			const { matches } = searchToolCatalog(shelf, name.toUpperCase(), []);
			expect(matches.filter(({ strong }) => strong).map(({ tool }) => tool.name)).toEqual([name]);
		}
	});

	it.each([true, false])(
		"keeps the exact tool key across scoped and global lookups (dash first: %s, PIF-401)",
		(dashFirst) => {
			const names = ["docs__read-page", "docs__read_page"];
			const tools = (dashFirst ? names : names.toReversed()).map((name) => ({
				name,
				description: name,
				namespace: "docs",
				execute: () => name,
			}));
			const both = { tools, namespaces: [{ name: "docs" }] };
			expect(discover(both, "describeNamespace", ["docs"])).toMatchObject({ tools: tools.map((t) => t.name) });
			expect(discover(both, "describeTool", [names[1]])).toContain("docs__read_page(args:");
			expect(discover(both, "api", ["docs"])).toContain('tools["docs__read-page"](args:');
			for (const name of names) {
				expect(discover(both, "searchTools", [name, { limit: 1 }])).toMatchObject([{ name }]);
				expect(discover(both, "api", [name])).toContain(`// docs\n// ${name}\n`);
			}
			expect(renderDeclarations({ tools })).toContain('["docs__read-page"](args:');
			expect(codemodeSection(both, 1000)).toContain('["docs__read-page"](args:');
		},
	);

	it("shows a small namespace whole, under its header, in any spelling", () => {
		const text = api("GitHub");
		expect(text).toBe(api("mcp__github"));
		expect(text).toContain("// mcp__github\n// Repositories are owner/name.");
		expect(text).toContain("// Get the latest release of a repository. Drafts are left out.");
		expect(text).toContain(
			"tools.mcp__github__get_release(args: { repo: string /* Repository, e.g. octo/cat */ }): Promise<{ content: McpContent[]; structuredContent?: { tag?: string; author?: { login?: string } } }>;",
		);
		// A titled type is declared once per answer.
		expect(text.match(/type McpContent = /g)).toHaveLength(1);
		expect(api("money")).toContain("tools.list_invoices(");
	});

	it("shows a namespace summary once without suppressing a requested full signature", () => {
		const docs: DiscoveryCatalog = {
			namespaces: [{ name: "docs" }],
			tools: [{ name: "docs__read", namespace: "docs", description: `Read. ${"detail ".repeat(900)}End.` }],
		};
		const summary = discover(docs, "api", ["docs"]);
		expect(summary).toContain("// Read. …");
		expect(discover(docs, "api", ["docs", "docs"])).toBe(summary);
		const text = discover(docs, "api", ["docs", "docs.read"]) as string;
		expect(text.match(/tools\.docs__read\(/g)).toHaveLength(2);
		expect(text).toContain("End.");
	});

	it("shows a large namespace as an index of its tool names only once", () => {
		const many: DiscoveryCatalog = {
			namespaces: [{ name: "big" }],
			tools: Array.from({ length: 300 }, (_, index) => ({
				name: `big__tool_${index}`,
				namespace: "big",
				description: `Tool number ${index} does a thing with a long description of what exactly it does.`,
				inputSchema: { type: "object", properties: { id: { type: "string" } } },
			})),
		};
		const text = discover(many, "api", ["big"]) as string;
		expect(text).toMatch(
			/^\/\/ big\n\/\/ 300 tools, called as tools\.big__<name>\(args\)\. Signatures, several names at once: api\("tool_0", "tool_1"\); search: api\(\{ query: "what you want to do", namespace: "big" \}\)\.\ntool_0, tool_1, /,
		);
		expect(discover(many, "api", ["big", "big"])).toBe(text);
		// An object that is neither a search nor a namespace says what api() takes.
		expect(discover(many, "api", [{ tool: "tool_7" }])).toBe(
			"// api() takes tool and namespace names, { query, namespace?, limit? } and { namespace }",
		);
		expect(discover(many, "api", ["tool_7"])).toContain("tools.big__tool_7(");
	});

	it("shows tools by name with their whole description and field notes", () => {
		const text = api("billing.list_invoices");
		expect(text).toBe(api("list_invoices"));
		expect(text).toContain("// List invoices of an account.\n// Pages hold 10; pass next_cursor for the next page.");
		expect(text).toContain("Promise<{ amount?: number /* Cents */ }>");
	});

	it("never shows a titled type with less detail than a use asks for", () => {
		const note = `The item's name, ${"long ".repeat(40)}end.`;
		const item = { title: "Item", type: "object", properties: { name: { type: "string", description: note } } };
		const shop: DiscoveryCatalog = {
			namespaces: [],
			tools: [
				{
					name: "shop_create",
					description: "Create an item.",
					inputSchema: { type: "object", properties: { item } },
				},
			],
		};
		// The search hit shows short notes; the tool asked for by name in the same answer shows them whole.
		const text = discover(shop, "api", [{ query: "create item" }, "shop_create"]) as string;
		expect(text).toContain(`${note.slice(0, -1)} */`);
	});

	it("renders prefix items and legacy array-valued items as tuples", () => {
		const tuple = [{ type: "string" }, { type: "number" }];
		const tools: DiscoveryTool[] = [
			{
				name: "coordinates",
				inputSchema: { prefixItems: tuple },
				outputSchema: { type: "array", prefixItems: tuple, items: false },
			},
			{ name: "legacy", outputSchema: { items: tuple, additionalItems: false } },
		];
		expect(discover({ tools, namespaces: [] }, "api", ["coordinates", "legacy"])).toBe(
			"tools.coordinates(args: [string, number]): Promise<[string, number]>;\n\n" +
				"tools.legacy(args: unknown): Promise<[string, number]>;",
		);
	});

	it.each([
		[
			"modern",
			{ type: "array", minItems: 1, prefixItems: [{ type: "string" }], items: { type: "number" } },
			"[string, ...number[]]",
		],
		[
			"legacy",
			{
				items: [{ type: "string" }],
				additionalItems: { $ref: "#/definitions/Value" },
				definitions: { Value: { type: ["number", "null"] } },
			},
			"[string, ...(number | null)[]]",
		],
	] as const)("renders the typed tail of a %s tuple", (_dialect, schema, expected) => {
		const tools = [{ name: "coordinates", inputSchema: schema }];
		expect(discover({ tools, namespaces: [] }, "api", ["coordinates"])).toBe(
			`tools.coordinates(args: ${expected}): Promise<unknown>;`,
		);
	});

	it("renders boolean tuple tails and empty tuple prefixes accurately (W2-S25-09)", () => {
		const tools: DiscoveryTool[] = [
			{
				name: "open_modern",
				inputSchema: { prefixItems: [{ type: "string" }], items: true },
				outputSchema: { prefixItems: [], items: false },
			},
			{
				name: "open_legacy",
				inputSchema: { items: [{ type: "string" }], additionalItems: true },
				outputSchema: { items: [], additionalItems: false },
			},
			{
				name: "empty_typed",
				inputSchema: { prefixItems: [], items: { type: "number" } },
				outputSchema: { items: [], additionalItems: { type: "boolean" } },
			},
			{
				name: "empty_open",
				inputSchema: { prefixItems: [], items: true },
				outputSchema: { items: [] },
			},
		];
		expect(
			discover({ tools, namespaces: [] }, "api", ["open_modern", "open_legacy", "empty_typed", "empty_open"]),
		).toBe(
			[
				"tools.open_modern(args: [string, ...unknown[]]): Promise<[]>;",
				"tools.open_legacy(args: [string, ...unknown[]]): Promise<[]>;",
				"tools.empty_typed(args: number[]): Promise<boolean[]>;",
				"tools.empty_open(args: unknown[]): Promise<unknown[]>;",
			].join("\n\n"),
		);
	});

	it("falls back to ranked hits when an earlier hit makes a scoped namespace too large", () => {
		const inputSchema = {
			properties: {
				item: {
					title: "Item",
					properties: { name: { type: "string", description: "Detailed parameter note. ".repeat(140) } },
				},
			},
		};
		const catalogs: DiscoveryCatalog = {
			namespaces: [{ name: "docs" }],
			tools: [
				{ name: "create", inputSchema },
				{ name: "docs__read", namespace: "docs", inputSchema },
				{ name: "docs__edit", namespace: "docs", inputSchema },
				{ name: "docs__save", namespace: "docs" },
			],
		};
		const scoped = { query: "read", namespace: "docs", limit: 1 };
		expect(discover(catalogs, "api", [scoped])).toContain("tools.docs__save(");

		const text = discover(catalogs, "api", [{ query: "create" }, scoped]) as string;
		expect(text).toContain("tools.create(");
		expect(text).toContain('// best matches for "read" in docs\n// docs\ntools.docs__read(');
		expect(text).not.toContain("tools.docs__save(");
	});

	it("counts newly hoisted type declarations and separators toward the namespace budget (W2-S25-10)", () => {
		const oversizedSchema = {
			properties: {
				payload: {
					title: "OversizedPayload",
					properties: Object.fromEntries(
						Array.from({ length: 310 }, (_, i) => [`field_${String(i).padStart(3, "0")}`, { type: "string" }]),
					),
				},
			},
		};
		const catalog: DiscoveryCatalog = {
			namespaces: [{ name: "huge" }, { name: "reuse" }],
			tools: [
				{ name: "huge__run", namespace: "huge", inputSchema: oversizedSchema },
				{ name: "reuse__first", namespace: "reuse", inputSchema: oversizedSchema },
			],
		};
		const indexed = discover(catalog, "api", ["huge"]) as string;
		expect(indexed).toContain("// 1 tools, called as tools.huge__<name>(args).");
		expect(indexed).not.toContain("type OversizedPayload =");

		// When an earlier explicit tool call already hoisted the type, a later namespace does not pay for it again.
		const reused = discover(catalog, "api", ["reuse__first", "huge"]) as string;
		expect(reused).toContain("type OversizedPayload =");
		expect(reused).toContain("tools.huge__run(args: { payload?: OversizedPayload }): Promise<unknown>;");

		// Separator length ("\n\n") between newly hoisted declarations and the namespace block counts toward the 6000-char budget.
		const sig = "// exact\ntools.exact__run(args: { p?: Boundary }): Promise<unknown>;";
		const prefix = "type Boundary = { a?: string /* ";
		const suffix = " */ };";
		// Exact 6000 chars total: decl + "\n\n" (2) + sig === 6000 fits; +1 char (6001) overflows to summary.
		const exactNote = "x".repeat(6000 - sig.length - 2 - prefix.length - suffix.length);
		const makeCatalog = (note: string): DiscoveryCatalog => ({
			namespaces: [{ name: "exact" }],
			tools: [
				{
					name: "exact__run",
					namespace: "exact",
					inputSchema: {
						properties: {
							p: { title: "Boundary", properties: { a: { type: "string", description: note } } },
						},
					},
				},
			],
		});
		const fits = discover(makeCatalog(exactNote), "api", ["exact"]) as string;
		expect(fits.length).toBe(6000);
		expect(fits).toContain(exactNote);
		const overflows = discover(makeCatalog(`${exactNote}y`), "api", ["exact"]) as string;
		expect(overflows.length).toBeLessThan(6000);
		expect(overflows).not.toContain(`${exactNote}y`);
	});

	it("finds a tool by its name within its namespace, and every tool a spelling fits", () => {
		const tool = (name: string) => ({ name, namespace: "notes", description: `${name}.` });
		const notes: DiscoveryCatalog = {
			namespaces: [{ name: "notes" }],
			tools: [tool("notes__list"), tool("notes__read")],
		};
		const find = (name: string) => discover(notes, "api", [name]) as string;
		for (const name of ["notes.list", "Notes/list", "notes__list", "list"]) {
			expect(find(name)).toBe("// notes\n// notes__list.\ntools.notes__list(args: unknown): Promise<unknown>;");
		}
		// The tool a spelling names by its full name wins: `tools.notes.list()` calls `notes__list`, not `list`.
		const withList = discover({ ...notes, tools: [...notes.tools, tool("list")] }, "api", ["notes.list"]) as string;
		expect(withList).toContain("tools.notes__list(");
		expect(withList).not.toContain("tools.list(");
		// A bare name that fits tools of several namespaces shows them all.
		const books = { name: "books__list", namespace: "books", description: "books__list." };
		const shelves: DiscoveryCatalog = {
			namespaces: [...notes.namespaces, { name: "books" }],
			tools: [...notes.tools, books],
		};
		const both = discover(shelves, "api", ["list"]) as string;
		expect(both).toContain("tools.notes__list(");
		expect(both).toContain("tools.books__list(");
		// `_` is no separator: `notes.list` does not name `notes_list`.
		const single = { ...notes, tools: [tool("notes_list")] };
		expect(discover(single, "api", ["notes.list"])).toContain('// no namespace or tool named "notes.list"');
	});

	it("searches, showing the first hits as signatures and the rest one line each", () => {
		const text = api({ query: "repository issues release invoices file" });
		expect(text).toContain('// best matches for "repository issues release invoices file"');
		expect(text).toContain('// full signatures: api("<name>")');
		expect(text).toMatch(/\n\w+\([a-z?, ]*\) — /);
		expect(api("latest release")).toContain('// no namespace or tool named "latest release"; searching instead');
		expect(api({ namespace: "billing" })).toBe(api("billing"));
		// A search within a namespace small enough to show whole shows it whole.
		expect(api({ query: "invoices", namespace: "billing" })).toBe(api("billing"));
		expect(api({ query: "x", namespace: "nope" })).toBe('// no namespace named "nope"');
	});

	it("waits for and shows only the explicit api() scope, including identifier spellings", () => {
		const docs = { name: "docs", aliases: ["reference.docs", "book_index"] };
		const mcp = { name: "mcp__docs", aliases: ["docs"], pending: true };
		const both: DiscoveryCatalog = {
			namespaces: [mcp, docs],
			tools: [
				{ namespace: docs.name, name: "docs__echo" },
				{ namespace: mcp.name, name: "mcp__docs__echo" },
			],
		};
		for (const namespace of ["docs", "Reference.Docs", "reference_docs", "reference-docs", "book.index"]) {
			for (const arg of [{ namespace }, { namespace, query: "echo" }]) {
				expect(namedNamespaces(both, "api", [arg])).toEqual([docs]);
				const answer = discover(both, "api", [arg]);
				expect(answer).toContain("tools.docs__echo(");
				expect(answer).not.toContain("mcp__docs");
			}
		}
		expect(namedNamespaces(both, "api", ["docs.echo"])).toEqual([mcp, docs]);
	});

	it("shows a search hit's short description whole", () => {
		expect(api({ query: "invoices account", limit: 1 })).toContain(
			"// List invoices of an account.\n// Pages hold 10; pass next_cursor for the next page.",
		);
	});

	it("outlines outputs in search hits", () => {
		const text = api({ query: "latest release", limit: 1 });
		expect(text).toContain("structuredContent?: { tag?: string; author?: {…} }");
	});

	it("leaves the namespace's own text out when searching within it", () => {
		// Every github tool shares the word "repositories" of the instructions; within the namespace it decides nothing.
		const found = discover(catalog, "searchTools", ["drafts", { namespace: "github" }]) as { name: string }[];
		expect(found.map((tool) => tool.name)).toEqual(["mcp__github__get_release"]);
		expect(discover(catalog, "searchTools", ["owner name", { namespace: "github" }])).toEqual([]);
	});

	it("keeps answering searchTools(), describeTool() and describeNamespace()", () => {
		expect(discover(catalog, "describeTool", ["read"])).toContain("codemode tool declaration:");
		expect(discover(catalog, "describeTool", ["nope"])).toBeUndefined();
		expect(discover(catalog, "describeNamespace", ["money"])).toEqual({
			name: "billing",
			description: "Invoices",
			tools: ["list_invoices"],
		});
		expect(() => discover(catalog, "searchTools", [1])).toThrow("searchTools() expects a query string");
	});
});

describe("codemodeSection", () => {
	const tool = (name: string, description: string, namespace?: string): DiscoveryTool => ({
		name,
		description,
		inputSchema: { type: "object", properties: {} },
		outputSchema: { type: "string" },
		...(namespace ? { namespace } : {}),
	});
	const catalog: DiscoveryCatalog = {
		tools: [
			tool("read_notes", "Read notes."),
			...["a", "b", "c"].map((suffix) => tool(`mcp__github__${suffix}`, `GitHub ${suffix}.`, "mcp__github")),
			tool("mcp__docs__search", "Search docs.", "mcp__docs"),
			tool("mcp__docs__long", "Long ".repeat(200), "mcp__docs"),
		],
		namespaces: [
			{ name: "mcp__github", description: "GitHub server", instructions: "Long usage guide." },
			{ name: "mcp__docs" },
		],
	};

	it("lists tool names and namespaces, without instructions, with a zero budget", () => {
		expect(codemodeSection(catalog, 0)).toBe(
			'Tools scripts can call: read_notes\nNamespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:\n- mcp__docs\n- mcp__github: GitHub server',
		);
	});

	it("fills the budget round-robin, cheapest first", () => {
		// Each small declaration costs about 42 tokens: one tool per group, then one more.
		const section = codemodeSection(catalog, 170) ?? "";
		expect(section).toContain("### `read_notes`");
		expect(section).not.toContain("Tools scripts can call:");
		expect(section).toContain("- mcp__docs\n\n### `mcp__docs__search`");
		expect(section).not.toContain("### `mcp__docs__long`");
		expect(section).toContain("- mcp__github: GitHub server\n\n### `mcp__github");
		expect(codemodeSection(catalog, 170)).toBe(section);
	});

	it("shortens namespace descriptions to fit, keeping every name", () => {
		const many: DiscoveryCatalog = {
			tools: [],
			namespaces: Array.from({ length: 100 }, (_, index) => ({ name: `ns${index}`, description: "x".repeat(400) })),
		};
		const lines = (codemodeSection(many, 0) ?? "").split("\n").slice(1);
		expect(lines).toHaveLength(100);
		expect(lines.join("\n").length).toBeLessThanOrEqual(4096);
		expect(lines[99]).toMatch(/^- ns99: x+…$/);
	});

	it("marks a pending namespace without tools as connecting, in the section, api() and searches", () => {
		const note = "connecting: its tools are not listed yet; a call to one by name waits for it";
		const pending: DiscoveryCatalog = {
			tools: [tool("mcp__docs__search", "Search.", "mcp__docs")],
			namespaces: [
				{ name: "mcp__blender", description: "Blender", pending: true },
				// Pending with a tool already there: not marked.
				{ name: "mcp__docs", pending: true },
			],
		};
		const section = codemodeSection(pending, 0) ?? "";
		expect(section).toContain(`- mcp__blender (${note}): Blender`);
		expect(section).toMatch(/^- mcp__docs$/m);
		expect(discover(pending, "api", ["mcp__blender"])).toBe(`// mcp__blender (${note})`);
		expect(discover(pending, "api", [{ query: "search" }])).toContain(
			"// not searched, still connecting: mcp__blender; look again in a later script, or call a tool by name",
		);
	});

	it("names the namespaces a lookup reads, not those a search across namespaces would", () => {
		const named = (global: DiscoveryGlobal, args: unknown[]) =>
			namedNamespaces(catalog, global, args).map((namespace) => namespace.name);
		expect(named("api", ["docs", "mcp__docs__search", { query: "q" }])).toEqual(["mcp__docs"]);
		expect(named("api", [{ query: "q", namespace: "github" }])).toEqual(["mcp__github"]);
		expect(named("api", ["Docs.Search"])).toEqual(["mcp__docs"]);
		expect(named("api", ["search the docs"])).toEqual([]);
		expect(named("searchTools", ["q"])).toEqual([]);
		expect(named("searchTools", ["q", { namespace: "docs" }])).toEqual(["mcp__docs"]);
		expect(named("describeTool", ["mcp__docs__search"])).toEqual(["mcp__docs"]);
		expect(named("describeNamespace", ["GitHub"])).toEqual(["mcp__github"]);
	});

	it("shows inline tools whatever the budget, and nothing for an empty catalog", () => {
		const section = codemodeSection(catalog, 0, new Set(["mcp__docs__long"])) ?? "";
		expect(section).toContain("- mcp__docs\n\n### `mcp__docs__long`");
		expect(section).not.toContain("### `mcp__docs__search`");
		expect(codemodeSection({ tools: [], namespaces: [] }, 1000)).toBeUndefined();
	});
});

describe("offeredToolsLine", () => {
	const mcpResult = {
		type: "object",
		properties: { content: { type: "array" }, structuredContent: {}, isError: { type: "boolean" } },
		required: ["content"],
	};

	it("names the script call and result of tools that do not resolve to text, sharing entries of the same shape", () => {
		const line = offeredToolsLine([
			{ name: "read", outputSchema: { type: "string" } },
			{
				name: "bash",
				outputSchema: {
					type: "object",
					properties: { output: { type: "string" }, exitCode: { type: "number" } },
					required: ["output", "exitCode"],
				},
			},
			{ name: "mcp__billing__list_invoices", outputSchema: mcpResult },
			{ name: "mcp__dev-radius__search", outputSchema: mcpResult },
		]);
		expect(line).toBe(
			"In scripts, the tools you are offered resolve to text, except: `tools.bash()` to `{ output, exitCode }`; `tools.mcp__billing__list_invoices()`, `tools.mcp__dev_radius__search()` to `{ content, structuredContent?, isError? }`.",
		);
	});

	it("says nothing when every tool resolves to text", () => {
		expect(offeredToolsLine([{ name: "edit", outputSchema: { type: "string" } }])).toBeUndefined();
		expect(offeredToolsLine([])).toBeUndefined();
	});
});
