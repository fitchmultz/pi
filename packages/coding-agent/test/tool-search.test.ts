import { setImmediate } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createMcpToolName } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import type { ToolInfo } from "../src/core/extensions/types.ts";
import { createToolDefinitionFromAgentTool } from "../src/core/tools/tool-definition-wrapper.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createToolSearchExtension } from "../src/extensions/tool-search/index.ts";
import {
	Bm25Ranker,
	createToolSearchDocument,
	createToolSearchToolDefinition,
} from "../src/extensions/tool-search/tool.ts";
import { createHarness, getMessageText, getToolResult } from "./suite/harness.ts";

function tool(name: string, description: string, properties: Record<string, unknown> = {}): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Unsafe({ type: "object", properties }),
		execute: async () => ({ content: [], details: undefined }),
	};
}

it.each(["entry", "loadout", "context"])("W2-S17-20: aborted tool searches cannot load tools (%s)", async (when) => {
	const harness = await createHarness();
	try {
		const searchAbort = new AbortController();
		const contextAbort = new AbortController();
		const reason = new Error("Search cancelled");
		const getAllTools = vi.fn<() => ToolInfo[]>(() => {
			if (when === "loadout") {
				searchAbort.abort(reason);
			}
			return [
				{
					...tool("weather", "Look up the weather."),
					exposure: "deferred",
					sourceInfo: { source: "builtin", path: "builtin:weather", scope: "temporary", origin: "top-level" },
				},
			];
		});
		const setActiveTools = vi.fn<(tools: string[]) => void>();
		const definition = createToolSearchToolDefinition({
			tools: { getAllTools, setActiveTools, getActiveTools: () => [] },
		});
		const ctx = harness.session.extensionRunner.createToolContext("search", contextAbort.signal);
		if (when === "entry") {
			searchAbort.abort(reason);
		}
		if (when === "context") {
			contextAbort.abort(reason);
		}

		await expect(definition.execute("search", { query: "weather" }, searchAbort.signal, undefined, ctx)).rejects.toBe(
			reason,
		);
		expect(setActiveTools).not.toHaveBeenCalled();
		expect(getAllTools).toHaveBeenCalledTimes(when === "loadout" ? 1 : 0);
	} finally {
		harness.cleanup();
	}
});

describe("search index lifetime", () => {
	it("tracks edits to documents sharing namespace text without changing their peers", () => {
		const ranker = new Bm25Ranker();
		const first = { name: "first", text: "harvest", namespaceName: "farm", namespaceText: "weather" };
		const second = { ...first, name: "second" };
		const hits = (query: string) => ranker.rank(query, [first, second], 2).map((match) => match.name);
		expect(hits("weather")).toEqual(["first", "second"]);
		first.namespaceText = "irrigation";
		expect(hits("weather")).toEqual(["second"]);
		first.namespaceName = "market";
		expect(hits("+market harvest")).toEqual(["first"]);
		first.text = "produce";
		expect(hits("harvest")).toEqual(["second"]);
		first.name = "renamed";
		expect(hits("produce")).toEqual(["renamed"]);
	});

	it("shares both views across wrappers and invalidates changed tool and namespace fields", () => {
		const entry = tool("fruit", "Harvest", { field: { type: "string", description: "orchards" } });
		const namespace = { name: "farm", description: "irrigation", instructions: "weather" };
		const doc = (scoped = false) => createToolSearchDocument({ ...entry }, { ...namespace }, scoped);
		const first = doc();
		const scoped = doc(true);
		expect(doc()).toBe(first);
		expect(doc(true)).toBe(scoped);
		const ranker = new Bm25Ranker();
		expect(ranker.rank("weather", [first], 1)).toHaveLength(1);
		expect(ranker.rank("weather", [scoped], 1)).toEqual([]);
		expect(ranker.rank("+farm harvest", [scoped], 1)).toHaveLength(1);
		entry.parameters = Type.Object({ field: Type.String({ description: "greenhouse" }) });
		expect(ranker.rank("greenhouse", [doc(true)], 1)).toHaveLength(1);
		expect(ranker.rank("orchards", [doc()], 1)).toEqual([]);
		namespace.instructions = "forecast";
		expect(doc().namespaceText).toContain("forecast");
		namespace.description = "drainage";
		expect(doc().namespaceText).toContain("drainage");
		namespace.name = "market";
		expect(doc(true).namespaceName).toBe("market");
		entry.description = "Produce";
		expect(doc().text).toContain("Produce");
		entry.name = "vegetables";
		expect(doc().name).toBe("vegetables");
	});

	it("releases both document views and the schema when its last tool goes away", async () => {
		function register() {
			const entry = tool("temporary", "Harvest");
			return [
				entry.parameters,
				createToolSearchDocument(entry),
				createToolSearchDocument(entry, undefined, true),
			].map((value) => new WeakRef(value));
		}
		setFlagsFromString("--expose-gc");
		const gc: unknown = runInNewContext("gc");
		if (typeof gc !== "function") {
			throw new Error("Expected gc function");
		}
		const refs = register();
		await setImmediate();
		Reflect.apply(gc, undefined, []);
		expect(refs.map((ref) => ref.deref())).toEqual([undefined, undefined, undefined]);
	});
});

describe("Bm25Ranker", () => {
	const tools = [
		tool("mcp__github__list_issues", "List issues in a repository.", {
			state: { type: "string", description: "open or closed" },
		}),
		tool("mcp__github__create_pull_request", "Open a pull request."),
		tool("mcp__linear__search_issues", "Search Linear issues by text."),
		tool("mcp__docs__search", "Search the documentation."),
	];
	const documents = tools.map((entry) => createToolSearchDocument(entry));

	it("ranks by term relevance and respects the limit", () => {
		const ranker = new Bm25Ranker();
		expect(ranker.rank("issue", documents, 8).map((match) => match.name)).toEqual([
			"mcp__linear__search_issues",
			"mcp__github__list_issues",
		]);
		expect(ranker.rank("pull requests", documents, 8)[0].name).toBe("mcp__github__create_pull_request");
		expect(ranker.rank("search", documents, 1)).toHaveLength(1);
		// Property names and descriptions are searchable.
		expect(ranker.rank("closed", documents, 8).map((match) => match.name)).toEqual(["mcp__github__list_issues"]);
	});

	it.each([
		["搜索仓库问题", "问题"],
		["文書を検索", "検索"],
		["문서 검색", "검색"],
		["ค้นหาเอกสาร", "เอกสาร"],
		["Поиск документов", "документов"],
		["البحث عن الملفات", "الملفات"],
		["फ़ाइल खोजें", "खोजें"],
		["Rechercher un café", "cafe\u0301"],
	])("matches Unicode queries against %s", (description, query) => {
		const localized = createToolSearchDocument(tool("localized", description));
		const matches = new Bm25Ranker().rank(query, [...documents, localized], 8);
		expect(matches).toHaveLength(1);
		expect(Object.keys(matches[0]).toSorted()).toEqual(["name", "score", "strong"]);
		expect(matches[0]).toMatchObject({ name: "localized", strong: true });
		expect(typeof matches[0].score).toBe("number");
	});

	it("returns nothing for unknown or empty queries", () => {
		const ranker = new Bm25Ranker();
		expect(ranker.rank("kubernetes", documents, 8)).toEqual([]);
		expect(ranker.rank("the", documents, 8)).toEqual([]);
		// Known v1 limit: no synonyms, so "tickets" does not find "issues".
		expect(ranker.rank("tickets", documents, 8)).toEqual([]);
	});

	it("does not match a state parameter when searching for stats", () => {
		const monitor = createToolSearchDocument(tool("mcp__monitor__get_stats", "Read statistics."));
		const matches = new Bm25Ranker().rank("stats", [...documents, monitor], 8);
		expect(matches.filter((match) => match.strong).map((match) => match.name)).toEqual([monitor.name]);
	});

	it("filters on literal +names without scoring stop words", () => {
		const ranker = new Bm25Ranker();
		const entries = [
			createToolSearchDocument(tool("echo", "Echo text."), { name: "mcp__at" }),
			createToolSearchDocument(tool("a__echo", "Echo text.")),
			createToolSearchDocument(tool("mcp__for_docs__echo", "Echo text.")),
			createToolSearchDocument(tool("mcp__docs__echo", "Echo a text at home.")),
			createToolSearchDocument(tool("other", "Echo text."), { name: "mcp___" }),
		];
		const hits = (query: string) => ranker.rank(query, entries, 8).map((hit) => hit.name);
		expect(hits("+at echo")).toEqual(["echo"]);
		expect(hits("+a +echo")).toEqual(["a__echo"]);
		expect(hits("+for-docs echo")).toEqual(["mcp__for_docs__echo"]);
		for (const name of ["_", "-", "-,", "mcp___", "mcp__-", "MCP__-", "mcp__-,", '"mcp__-".']) {
			expect(hits(`+${name} echo`), name).toEqual(["other"]);
		}
		expect(hits("+at")).toEqual(["echo"]);
		expect(hits("+a")).toEqual(["a__echo"]);
		expect(hits("at")).toEqual([]);
		expect(ranker.rank("+at echo", entries, 8)).toEqual(ranker.rank("echo", entries, 8).slice(0, 1));
	});

	// https://github.com/earendil-works/pi/issues/11331
	it("ranks a tool first when the query is its name", () => {
		const named = [
			tool("mcp__app__queue_read", "Read a queued message of this thread."),
			tool(
				"mcp__dev-app__thread_read",
				"Read durable state and a paginated timeline from any thread. The default view returns user messages, assistant messages and plans. Continue with afterPosition until hasMore is false.",
			),
		].map((entry) => createToolSearchDocument(entry));
		const ranker = new Bm25Ranker();
		for (const query of [
			"thread_read",
			"thread_read-",
			'"thread_read-",',
			"-thread_read",
			"thread_read- read",
			"dev_app__thread_read",
			"mcp__dev-app__thread_read",
			"Thread_Read",
			"thread read",
		]) {
			const matches = ranker.rank(query, named, named.length);
			expect(matches[0].name, query).toBe("mcp__dev-app__thread_read");
			expect(
				matches.filter((match) => match.strong).map((match) => match.name),
				query,
			).toEqual(["mcp__dev-app__thread_read"]);
		}
		// Partial names still rank by BM25.
		expect(ranker.rank("read", named, 1).map((match) => match.name)).toEqual(["mcp__app__queue_read"]);
	});

	// https://github.com/earendil-works/pi/issues/11331
	it("ranks a name match above mentions in descriptions", () => {
		const ciDocuments = [
			tool("mcp__ci__status", "Deploy status: last deploy, deploy log, deploy errors."),
			tool(
				"mcp__ci__deploy_release",
				"Start a release of the current branch to an environment, run the migrations, switch traffic over, and wait until the new version is live and healthy.",
			),
		].map((entry) => createToolSearchDocument(entry));
		expect(new Bm25Ranker().rank("deploy", ciDocuments, 1).map((match) => match.name)).toEqual([
			"mcp__ci__deploy_release",
		]);
	});

	// https://github.com/earendil-works/pi/issues/11331
	it("ranks a tool first when the query contains its whole name", () => {
		const peekaboo = { name: "mcp__peekaboo", instructions: "Peekaboo controls macOS apps by app name." };
		const peekabooDocuments = [
			tool("mcp__peekaboo__see", "Capture the app window of the peekaboo app and describe the app."),
			tool("mcp__peekaboo__menu", "Click a menu item of an app."),
			tool(
				"mcp__peekaboo__app",
				"Launch, quit, relaunch, focus, hide, or switch applications. Targets an application by name, bundle identifier, or process ID, and can wait until it is ready.",
			),
			tool("mcp__app__queue_read", "Read a queued message of this thread."),
			tool(
				"mcp__dev-app__thread_read",
				"Read durable state and a paginated timeline from any thread. The default view returns user messages, assistant messages and plans.",
			),
		].map((entry) =>
			createToolSearchDocument(entry, entry.name.startsWith("mcp__peekaboo__") ? peekaboo : undefined),
		);
		const ranker = new Bm25Ranker();
		const first = (query: string) => ranker.rank(query, peekabooDocuments, 1).map((match) => match.name);
		expect(first("peekaboo app")).toEqual(["mcp__peekaboo__app"]);
		expect(first("open the peekaboo app tool")).toEqual(["mcp__peekaboo__app"]);
		expect(first("read thread_read state")).toEqual(["mcp__dev-app__thread_read"]);
		// Without the whole name, mentions in descriptions decide.
		expect(first("describe window")).toEqual(["mcp__peekaboo__see"]);
	});

	// https://github.com/earendil-works/pi/issues/11331
	it("ranks a tool matching more query terms first, whatever the scores", () => {
		const termDocuments = [
			tool("mcp__peekaboo__app", "Launch, quit, focus, or switch applications by name or bundle identifier."),
			tool("mcp__peekaboo__see", "Capture the app window and describe the UI elements of the app."),
			tool("mcp__peekaboo__window", "Move, resize, or close a window of an app."),
			tool("mcp__peekaboo__image", "Take a screenshot of the screen, an app, or a window."),
		].map((entry) => createToolSearchDocument(entry));
		const ranker = new Bm25Ranker();
		const first = (query: string) => ranker.rank(query, termDocuments, 1).map((match) => match.name);
		// `window` and `app` are whole names, but each covers one of the two terms.
		expect(first("screenshot window")).toEqual(["mcp__peekaboo__image"]);
		expect(first("describe app")).toEqual(["mcp__peekaboo__see"]);
		// An exact name still ranks first.
		expect(first("window")).toEqual(["mcp__peekaboo__window"]);
	});

	it("includes the namespace in the search text", () => {
		const document = createToolSearchDocument(tool("mcp__x__run", "Run it."), {
			name: "mcp__x",
			description: "Kubernetes cluster tools",
		});
		const matches = new Bm25Ranker().rank("kubernetes", [document], 8);
		expect(matches).toHaveLength(1);
		expect(Object.keys(matches[0]).toSorted()).toEqual(["name", "score", "strong"]);
		expect(matches[0]).toMatchObject({ name: "mcp__x__run", strong: false });
		expect(typeof matches[0].score).toBe("number");
	});

	describe("good matches", () => {
		const datadog = { name: "mcp__datadog", instructions: "Load a skill before you list issues or query." };
		const goodDocuments = [
			tool("mcp__tracker__list_issues", "List the issues of a project."),
			tool("mcp__tracker__save_issue", "Create or update an issue."),
			tool("mcp__datadog__get_metric", "Query metrics. Set start and end to choose the command interval."),
		].map((entry) => createToolSearchDocument(entry, entry.name.startsWith("mcp__datadog__") ? datadog : undefined));
		const ranker = new Bm25Ranker();
		const strong = (query: string) =>
			ranker
				.rank(query, goodDocuments, 8)
				.filter((match) => match.strong)
				.map((match) => match.name);
		const all = (query: string) => ranker.rank(query, goodDocuments, 8).map((match) => match.name);

		it("needs more than half of the query's terms in the tool, one of them in a name", () => {
			expect(strong("tracker issues list")).toEqual(["mcp__tracker__list_issues", "mcp__tracker__save_issue"]);
			// Two of four terms is not more than half.
			expect(strong("tracker issue comment thread")).toEqual([]);
			// A local name and four matches still aren't enough for an eight-term query.
			expect(strong("metric start command interval browser auth logs console")).toEqual([]);
			// Server instructions are shared by every tool of the server and do not count.
			expect(all("load skill metric")).toEqual(["mcp__datadog__get_metric"]);
			expect(strong("load skill metric")).toEqual([]);
		});

		it("matches Porter stems and the eval alias in both directions, even without a literal match", () => {
			for (const [root, inflected] of [
				["eval", "evaluate"],
				["eval", "evaluated"],
				["eval", "evaluating"],
				["evaluate", "evaluating"],
				["eval", "evaluation"],
				["click", "clicking"],
				["click", "clicked"],
				["list", "listing"],
				["navigate", "navigation"],
				["navigating", "navigation"],
				["execute", "executing"],
				["execute", "execution"],
				["save", "saved"],
				["filter", "filtering"],
				["format", "formatting"],
				["classify", "classified"],
			]) {
				for (const [query, text] of [
					[root, inflected],
					[inflected, root],
				]) {
					expect(ranker.rank(query, [{ name: "helper", text }], 1)[0]?.strong, `${query} vs ${text}`).toBe(true);
				}
			}
		});

		it("keeps inflections out of name filters, exact names and server instructions", () => {
			expect(strong("tracker listing")).toEqual(["mcp__tracker__list_issues"]);
			expect(all("+listing tracker")).toEqual([]);
			expect(strong("listing_issues missing unrelated")).toEqual([]);
			expect(strong("listing metric")).toEqual([]);
			expect(strong("tracker listen")).toEqual([]);
			expect(strong("data query")).toEqual([]);
			for (const query of ["tracker list listing missing", "tracker listing list missing"]) {
				expect(strong(query)).toEqual([]);
			}
			for (const text of ["run", "café", "mp33"]) {
				expect(ranker.rank(`${text}ing`, [{ name: "helper", text }], 1)).toEqual([]);
			}
		});

		it("credits each Porter stem only once regardless of query order", () => {
			const formation = { name: "mcp__sports__get_formation", text: "Show team formation." };
			for (const query of ["form format formation", "formation form format"]) {
				expect(ranker.rank(query, [formation], 1)[0].strong, query).toBe(false);
			}
			const entry = { name: "tracker_listing", text: "Listed projects." };
			for (const query of ["tracker listing listed missing", "tracker listed listing missing"]) {
				expect(ranker.rank(query, [entry], 1)[0].strong, query).toBe(false);
			}
		});

		it("keeps distinct name matches when a description adds an inflected word", () => {
			const name = "mcp__form__format";
			for (const text of ["", "Formation"]) {
				// Include a partial query so exact-name matching cannot mask a lost stem.
				for (const query of ["form format", "form format missing"]) {
					expect(ranker.rank(query, [{ name, text }], 1)[0].strong, `${query} / ${text}`).toBe(true);
				}
			}
		});

		it("needs every term when none is in a name", () => {
			expect(strong("start end interval")).toEqual(["mcp__datadog__get_metric"]);
			// Three of four terms, only in the description: a long description mentions many words.
			expect(all("background_command start command interval")).toEqual(["mcp__datadog__get_metric"]);
			expect(strong("background_command start command interval")).toEqual([]);
		});

		it("takes a tool named in the query as a good match, whatever the other words", () => {
			for (const query of [
				"+save_issue attach a screenshot to it",
				'"save_issue" attach a screenshot to it',
				"Save_Issue attach a screenshot to it",
			]) {
				expect(strong(query)).toEqual(["mcp__tracker__save_issue"]);
			}
			// A plain word is a search term, not a name.
			expect(strong("metric attach a screenshot to it")).toEqual([]);
		});

		it("takes only the named tools when the query is nothing but names", () => {
			// `list_issues` has three of the four terms of the first query, in its name.
			for (const query of [
				"mcp__tracker__save_issue",
				"tracker__save_issue",
				"save issue",
				// A `__` separator written as models write it.
				"tracker_save_issue",
				"tracker save issue",
			]) {
				expect(strong(query)).toEqual(["mcp__tracker__save_issue"]);
			}
			expect(strong("save_issue get_metric").sort()).toEqual([
				"mcp__datadog__get_metric",
				"mcp__tracker__save_issue",
			]);
		});

		// PIF-203
		it("reads the name of a tool it does not rank as a name, not as a description", () => {
			const other = "mcp__board__issue_list";
			const strongWith = (query: string) =>
				ranker
					.rank(query, goodDocuments, 8, [other])
					.filter((match) => match.strong)
					.map((match) => match.name);
			// `list_issues` has both words of `issue_list` in its name.
			for (const query of [
				"issue_list",
				"issue list",
				"+issue_list",
				"board_issue_list",
				"mcp__board__issue_list",
			]) {
				// A name that no tool has is a description.
				expect(strong(query)).toEqual(["mcp__tracker__list_issues"]);
				expect(strongWith(query)).toEqual([]);
			}
			// Named next to a ranked tool, it still leaves the query nothing but names.
			expect(strong("save_issue issue_list")).toEqual(["mcp__tracker__save_issue", "mcp__tracker__list_issues"]);
			expect(strongWith("save_issue issue_list")).toEqual(["mcp__tracker__save_issue"]);
			// Other words still describe a tool.
			expect(strongWith("issue_list project")).toEqual(["mcp__tracker__list_issues"]);
		});

		it("ranks good matches first", () => {
			// `get_metric` matches four terms, two of them through its server's instructions; `list_issues` three.
			expect(all("tracker list issues query start")).toEqual([
				"mcp__tracker__list_issues",
				"mcp__datadog__get_metric",
				"mcp__tracker__save_issue",
			]);
			expect(strong("tracker list issues query start")).toEqual(["mcp__tracker__list_issues"]);
		});

		it("keeps only tools whose name or namespace name has every +word", () => {
			// Without the plus, the word is a search term like any other: `get_metric` has `query`.
			expect(all("tracker query").sort()).toEqual([
				"mcp__datadog__get_metric",
				"mcp__tracker__list_issues",
				"mcp__tracker__save_issue",
			]);
			expect(all("+tracker query").sort()).toEqual(["mcp__tracker__list_issues", "mcp__tracker__save_issue"]);
			expect(all("+tracker +save query")).toEqual(["mcp__tracker__save_issue"]);
			// The namespace name counts, the namespace instructions do not.
			expect(all("+datadog query")).toEqual(["mcp__datadog__get_metric"]);
			expect(all("+skill query")).toEqual([]);
			// A word in another script is a requirement too: no name has it.
			expect(all("+文档 query")).toEqual([]);
		});
	});
});

describe("tool_search discovery", () => {
	const browser = tool(
		"agent_browser",
		"Run native agent-browser commands (open, snapshot -i, click, fill, get, eval --stdin, screenshot, batch, tab, network, cookies, close) in an isolated pinned tab with shared logins by default.",
	);
	const catalog = [
		browser,
		tool("mcp__linear__list_issues", "List issues by project or delegate."),
		tool("mcp__datadog__get_metric", "Query metrics and inspect data."),
		tool("mcp__atlas__open_page", "Open a web page and inspect its data."),
	];

	it("only ranks the browser as a strong match when evaluate matches eval", () => {
		const query = "browser open page screenshot click evaluate javascript web page";
		const documents = catalog.map((entry) => createToolSearchDocument(entry));
		const matches = new Bm25Ranker().rank(query, documents, 8);
		expect(matches.filter((match) => match.strong).map((match) => match.name)).toEqual([browser.name]);
	});

	it("does not load unrelated tools for audio or delegation searches", () => {
		const documents = catalog.slice(1).map((entry) => createToolSearchDocument(entry));
		for (const query of [
			"listen to an audio or play mp3 waveform stereo wav inspect audio data music spectrogram",
			"delegate subagent",
		]) {
			const matches = new Bm25Ranker().rank(query, documents, 8, ["delegate"]);
			expect(matches.filter((match) => match.strong)).toEqual([]);
		}
	});

	it("suggests the first inactive candidate and shows how to call inline tools", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["tool_search", "codemode", "metrics_report"],
			extensionFactories: [
				createToolSearchExtension(),
				createCodemodeExtension(),
				(pi) => {
					for (const name of ["metrics_report", "metrics-query", "metrics_history"]) {
						pi.registerTool({
							...createToolDefinitionFromAgentTool(tool(name, "Query metrics.")),
							exposure: "deferred",
							...(name !== "metrics_report" && { callers: ["tools"] }),
						});
					}
				},
			],
		});
		try {
			const searches: { query: string; limit?: number }[] = [
				{ query: "metrics unknown", limit: 1 },
				{ query: "metrics unknown" },
				{ query: "metrics-query" },
				{ query: "metrics" },
			];
			harness.setResponses([
				...searches.map((args) =>
					fauxAssistantMessage([fauxToolCall("tool_search", args)], { stopReason: "toolUse" }),
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("find metrics tools");
			const results = harness.session.messages
				.filter((message) => message.role === "toolResult")
				.map(getMessageText);
			expect(results[0]).toBe(
				"Closest matches (all already declared):\n- metrics_report: already declared; call directly.",
			);
			expect(results[1]).toContain(
				'No tool was loaded. To use one of these, call `tool_search({ query: "metrics-query" })`:',
			);
			expect(results[2]).toContain("Call it through `codemode` (`return await tools.metrics_query({ ... })`)");
			expect(results[2]).toContain("(top-level tool declarations were not modified)");
			expect(results[3]).toContain("Call them through `codemode` (`return await tools.<name>({ ... })`)");
		} finally {
			harness.cleanup();
		}
	});
});

// #11803
describe("schema references in the search text", () => {
	function searchText(parameters: Record<string, unknown>): string {
		const entry = tool("mcp__ledger__inspect", "Inspect records");
		return createToolSearchDocument({ ...entry, parameters: Type.Unsafe(parameters) }).text;
	}

	it("reads names and descriptions behind local references", () => {
		const text = searchText({
			type: "object",
			properties: { options: { $ref: "#/$defs/options" } },
			$defs: {
				options: { type: "object", properties: { mode: { type: "string", description: "reconciliation" } } },
			},
		});
		expect(text).toBe("Inspect records options mode reconciliation");
	});

	it("follows escaped pointer segments", () => {
		const text = searchText({
			type: "object",
			properties: { range: { $ref: "#/$defs/date~1range" } },
			$defs: { "date/range": { description: "fiscal period" } },
		});
		expect(text).toBe("Inspect records range fiscal period");
	});

	it("reads recursive and shared definitions once", () => {
		const text = searchText({
			type: "object",
			properties: { root: { $ref: "#/$defs/node" }, other: { $ref: "#/$defs/node" }, self: { $ref: "#" } },
			$defs: {
				node: {
					description: "tree node",
					properties: { children: { type: "array", items: { $ref: "#/$defs/node" } } },
				},
			},
		});
		expect(text).toBe("Inspect records root tree node children other self");
	});

	it("leaves out unreferenced definitions and remote or missing references", () => {
		const text = searchText({
			type: "object",
			properties: {
				remote: { $ref: "https://example.com/schema.json#/$defs/x" },
				missing: { $ref: "#/$defs/missing" },
				malformed: { $ref: "#/$defs/%E0%A4%A" },
			},
			$defs: { unused: { description: "reconciliation" } },
		});
		expect(text).toBe("Inspect records remote missing malformed");
	});
});

describe("tool_search with a gateway and namespaced tools", () => {
	const gateway = "mcp";
	const unrelated = "mcp__docs__lookup";
	const lookup = tool(unrelated, "Look up a page.", { server: { type: "string" } });

	it("does not activate unrelated tools on a gateway search", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["tool_search"],
			extensionFactories: [
				createToolSearchExtension(),
				(pi) => {
					for (const entry of [tool(gateway, "Connect to a server."), lookup]) {
						pi.registerTool({ ...createToolDefinitionFromAgentTool(entry), exposure: "deferred" });
					}
				},
			],
		});
		try {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("tool_search", { query: "mcp connect server" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("find the gateway");
			expect(harness.session.getActiveToolNames()).toEqual(["tool_search", gateway]);
		} finally {
			harness.cleanup();
		}
	});

	it.each(["mcp_docs", "mcp__docs"])("keeps real name matches and scopes without a gateway (%s)", (name) => {
		const documents = [
			createToolSearchDocument(lookup, { name }),
			createToolSearchDocument(tool("mcp__sync__link", "Connect to a server.")),
			createToolSearchDocument(tool("mcp__backup__mcp_status", "Report server health.")),
			createToolSearchDocument(tool("mcp__mcp__status", "Report server health.")),
		];
		const ranker = new Bm25Ranker();
		const strong = (query: string) =>
			ranker
				.rank(query, documents, 8)
				.filter((hit) => hit.strong)
				.map((hit) => hit.name);
		expect(strong("mcp connect server").sort()).toEqual([
			"mcp__backup__mcp_status",
			"mcp__mcp__status",
			"mcp__sync__link",
		]);
		expect(strong("+docs server connect")).toEqual([unrelated]);
		expect(strong(unrelated)).toEqual([unrelated]);
		expect(strong("+mcp +docs lookup")).toEqual([unrelated]);
	});
});

// PIF-356
describe("tool_search with similarly named MCP servers", () => {
	const requested = "mcp__ledger_east__balance";
	const other = "mcp__ledger_west__balance";
	const differentAccount = "mcp__ledger_East__balance";
	const longPrefix = `ledger_prod_${"a".repeat(38)}`;
	const east = createMcpToolName(`${longPrefix}east`, "balance");
	const west = createMcpToolName(`${longPrefix}west`, "balance");
	it.each([
		{ query: requested, registered: [other], loaded: [] },
		{ query: east, registered: [west], loaded: [] },
		{ query: east, registered: [west, east], loaded: [east] },
		{ query: requested, registered: [], loaded: [] },
		{ query: requested, registered: [other, requested], loaded: [requested] },
		{ query: "mcp__ledger-east__balance", registered: [requested], loaded: [requested] },
		{ query: requested, registered: ["mcp__ledger-east__balance", requested], loaded: [requested] },
		{ query: differentAccount, registered: [requested], loaded: [] },
		{ query: differentAccount, registered: [requested], loaded: [], scriptOnly: true },
		{ query: requested, registered: [requested], loaded: [], scriptOnly: true, inline: [requested] },
		{ query: "ledger balance", registered: [other], loaded: [other] },
		{ query: "mcp__ledger_west", registered: [other], loaded: [other] },
	])(
		"looks up $query with $registered registered (case %#)",
		async ({ query, registered, loaded, scriptOnly, inline }) => {
			const initialActiveToolNames = scriptOnly === true ? ["tool_search", "codemode"] : ["tool_search"];
			const harness = await createHarness({
				initialActiveToolNames,
				extensionFactories: [
					createToolSearchExtension(),
					createCodemodeExtension(),
					(pi) => {
						for (const name of registered) {
							pi.registerTool({
								...createToolDefinitionFromAgentTool(tool(name, "Check the balance.")),
								exposure: "deferred",
								...(scriptOnly === true && { callers: ["tools"] }),
							});
						}
					},
				],
			});
			try {
				harness.setResponses([
					fauxAssistantMessage([fauxToolCall("tool_search", { query, limit: 1 })], { stopReason: "toolUse" }),
					fauxAssistantMessage("done"),
				]);
				await harness.session.prompt("look up the balance tool");
				expect(harness.session.getActiveToolNames()).toEqual([...initialActiveToolNames, ...loaded]);
				let expectedDetails: { loaded: string[]; inline?: string[]; unavailable?: string[] };
				if (inline) {
					expectedDetails = { loaded, inline };
				} else if (loaded.length > 0) {
					expectedDetails = { loaded };
				} else {
					expectedDetails = { loaded, unavailable: [query] };
				}
				expect(getToolResult(harness, "tool_search").details).toEqual(expectedDetails);
			} finally {
				harness.cleanup();
			}
		},
	);
});

describe("tool_search with provider-incompatible input schemas", () => {
	it.each([true, false])("does not promote a non-declarable schema (codemode active: %s)", async (codemodeActive) => {
		const name = "mcp__docs__vector";
		const vector = tool(name, "Vector search.", { $vectorSearch: { type: "string" } });
		const harness = await createHarness({
			initialActiveToolNames: codemodeActive ? ["tool_search", "codemode"] : ["tool_search"],
			extensionFactories: [
				createToolSearchExtension(),
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool({ ...createToolDefinitionFromAgentTool(vector), exposure: "deferred" });
				},
			],
		});
		try {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("tool_search", { query: name })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("find the vector tool");

			const result = getToolResult(harness, "tool_search");
			expect(result.isError).toBe(false);
			expect(result.details).toEqual(
				codemodeActive ? { loaded: [], inline: [name] } : { loaded: [], unavailable: [name] },
			);
			const firstBlock = result.content[0];
			if (firstBlock.type !== "text") {
				throw new Error("Expected text content");
			}
			expect(firstBlock.text).toContain(codemodeActive ? "$vectorSearch" : "cannot load it");
			expect(harness.session.getActiveToolNames()).not.toContain(name);
		} finally {
			harness.cleanup();
		}
	});
});
