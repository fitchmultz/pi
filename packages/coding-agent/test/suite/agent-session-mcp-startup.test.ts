import assert from "node:assert/strict";
import { setImmediate, setTimeout as wait } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { SystemMessage } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import type { McpExposure, McpServerEntry } from "../../src/extensions/mcp/config.ts";
import { createMcpExtension, MCP_SERVERS_SECTION } from "../../src/extensions/mcp/index.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import {
	createFakeServer,
	createMcpHarness,
	declaredToolNames,
	serversSection,
} from "./agent-session-mcp.test-support.ts";
import { createTestUiContext, getAssistantTexts, getMessageText, getToolResult as toolResult } from "./harness.ts";

describe("AgentSession MCP connection and startup", () => {
	/** A server named `slow` whose answer to `initialize` takes `initializeDelayMs`, without waiting for it. */
	async function setupSlow(
		config: {
			exposure?: McpExposure;
			toolExposure?: Record<string, McpExposure>;
			name?: string;
			instructions?: string;
			/** The transport fails to open with this error. */
			failWith?: string;
		},
		initializeDelayMs: number,
		startupWaitMs?: number,
	) {
		const calls: string[] = [];
		const notifications: string[] = [];
		const { name = "slow", instructions, failWith, ...serverConfig } = config;
		const entry: McpServerEntry = { name, config: { url: "http://unused.invalid", ...serverConfig }, source: "test" };
		const harness = await createMcpHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [] }),
					createTransport: () => {
						if (failWith !== undefined) {
							throw new Error(failWith);
						}
						return createFakeServer(calls, { initializeDelayMs, instructions }).client;
					},
					...(startupWaitMs === undefined ? {} : { startupWaitMs }),
				}),
			],
		});
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		return { harness, calls, notifications };
	}

	it("does not hold the first prompt for codemode servers that are still connecting", async () => {
		// The server never answers `initialize`.
		const { harness } = await setupSlow({}, Number.POSITIVE_INFINITY);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(getAssistantTexts(harness)).toEqual(["ready"]);
		// Codemode is activated from the config, before the server connects.
		expect(declaredToolNames(harness)).toEqual(["codemode"]);
	});

	it.each([
		{ server: "healthy", delay: 30, expected: true },
		{ server: "unresponsive", delay: Number.POSITIVE_INFINITY, expected: false },
	])("restores a run with a $server MCP server that provides saved deferred tools", async ({ delay, expected }) => {
		const { harness, notifications } = await setupSlow({ exposure: "deferred" }, delay, expected ? undefined : 20);
		const hold = await harness.session.acquireWorkingSession();
		await hold.release();
		const name = "mcp__slow__search";
		harness.session.restoreWorkingSession({ ...hold.state, pendingTools: [name] });

		const declared: string[][] = [];
		harness.setResponses([
			({ messages }) => {
				declared.push(getCurrentTools(messages).map((tool) => tool.name));
				return fauxAssistantMessage("ready");
			},
		]);
		await harness.session.prompt("continue");

		expect(declared[0]?.includes(name)).toBe(expected);
		expect(notifications.some((message) => message.startsWith("Saved MCP tools unavailable:"))).toBe(!expected);
	});

	it("defers reconnectable MCP tool publication while saving and publishes after release", async () => {
		const { harness } = await setupSlow({}, 60);
		const slowPending = harness.session.resourceLoader.getExtensions().runtime.pendingNamespaces.get("mcp__slow");
		assert(slowPending, "MCP connection should be pending");
		const readySettled = vi.fn<() => void>();
		const settled = slowPending.ready.finally(readySettled);
		const controller = new AbortController();
		const hold = await harness.session.acquireWorkingSession({ signal: controller.signal });
		try {
			expect(hold.sleepReady).toBe(true);
			await wait(150);
			expect(harness.session.getCallableToolNames()).not.toContain("mcp__slow__search");
			expect(readySettled).not.toHaveBeenCalled();
			expect(hold.invalidated.aborted).toBe(false);
		} finally {
			controller.abort();
			await settled;
		}
		expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search");
	});

	it("lists a server as connecting before it connects and appends its summary with the next prompt", async () => {
		const { harness } = await setupSlow({ instructions: "Slow docs.\nMore." }, 30);
		const codemodeDescription = () =>
			harness.session.agent.state.tools.find(({ name }) => name === "codemode")?.description;
		const beforeConnection = codemodeDescription();
		expect(beforeConnection).toBeDefined();
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

		await harness.session.prompt("first");
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search"));
		expect(codemodeDescription()).toBe(beforeConnection);
		await harness.session.prompt("second");

		const systemMessages = harness.session.messages.filter(
			(message): message is SystemMessage => message.role === "system",
		);
		// The first request lists the server as connecting; once connected, the codemode section lists it with its
		// summary, as an appended patch.
		expect(systemMessages).toHaveLength(2);
		expect(systemMessages[0].sections?.[MCP_SERVERS_SECTION]).toBeUndefined();
		expect(systemMessages[0].sections?.codemode).toContain(
			"\n- mcp__slow (connecting: its tools are not listed yet; a call to one by name waits for it)",
		);
		expect(Object.keys(systemMessages[1].sections ?? {})).toEqual(["codemode"]);
		expect(systemMessages[1].sections?.codemode).toContain("\n- mcp__slow: Slow docs.\n");
		expect(harness.session.messages.indexOf(systemMessages[1])).toBeGreaterThan(
			harness.session.messages.findIndex((message) => message.role === "assistant"),
		);
	});

	it("lists a server with direct tools as connecting while the first prompt waits for it", async () => {
		const { harness } = await setupSlow(
			{ exposure: "direct", toolExposure: { shot: "codemode" }, instructions: "Slow docs." },
			30,
		);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		// The sections are taken before the wait; the server connected meanwhile shows with the next prompt.
		expect(serversSection(harness)).toBeUndefined();
		expect(serversSection(harness, "codemode")).toContain(
			"- mcp__slow (connecting: its tools are not listed yet; a call to one by name waits for it)",
		);
		expect(declaredToolNames(harness)).toContain("mcp__slow__search");
	});

	it("keeps direct tools declared in mode only until a codemode section lists them", async () => {
		const { harness } = await setupSlow({ exposure: "direct", toolExposure: { shot: "codemode" } }, 30);
		harness.settingsManager.applyOverrides({ codemode: { mode: "only" } });
		const requestTools: string[][] = [];
		const record = (context: TranscriptContext) => {
			requestTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
			return fauxAssistantMessage("ok");
		};
		harness.setResponses([record, record]);

		// The server connects while the first prompt waits, after the codemode section was written.
		await harness.session.prompt("first");
		expect(requestTools[0]).toContain("mcp__slow__search");
		expect(serversSection(harness, "codemode") ?? "").not.toContain("mcp__slow__search");

		// The next prompt's section lists it, and the request leaves it out.
		await harness.session.prompt("second");
		expect(requestTools[1]).not.toContain("mcp__slow__search");
		expect(serversSection(harness, "codemode")).toContain("### `mcp__slow__search`");
	});

	it("leaves servers with only direct tools out of the servers section", async () => {
		const { harness } = await setupSlow({ exposure: "direct" }, 0);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(serversSection(harness)).toBeUndefined();
	});

	it.each([
		"tools.mcp__slow__search",
		"tools.mcp.slow.search",
		"tools.mcp__slow.search",
		"tools.MCP__Slow__Search",
		"tools.MCP.Slow.Search",
	])("calls a connecting server's tool from a codemode script once it is there (%s)", async (call) => {
		const { harness, calls } = await setupSlow({}, 30);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return (await ${call}({ query: "q" })).structuredContent;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		expect(JSON.parse(getMessageText(result).split("\n").at(-1) ?? "")).toEqual({ hits: ["q guide", "q faq"] });
		expect(calls).toEqual(['search:{"query":"q"}']);
		expect(result.details).toMatchObject({ calls: [{ name: "mcp__slow__search", status: "ok" }] });
	});

	it.each([
		[
			"namespace option",
			'const [match] = await tools.tool_search({ query: "search the docs", namespace: "mcp__slow" }); return (await tools[match.name]({ query: "q" })).structuredContent;',
		],
		[
			"+namespace filter",
			'const [match] = await tools.tool_search({ query: "+slow search" }); return (await tools[match.name]({ query: "q" })).structuredContent;',
		],
	])("waits for a connecting server when scoped tools.tool_search() uses %s", async (_label, code) => {
		const { harness, calls } = await setupSlow({}, 30);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		expect(JSON.parse(getMessageText(result).split("\n").at(-1) ?? "")).toEqual({ hits: ["q guide", "q faq"] });
		expect(calls).toEqual(['search:{"query":"q"}']);
	});

	it("keeps unscoped tools.tool_search() non-blocking and notes skipped connecting servers in show()", async () => {
		const { harness } = await setupSlow({}, Number.POSITIVE_INFINITY);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: 'const [res] = await show(tools.tool_search({ query: "search" })); return Array.isArray(res.value);',
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const text = getMessageText(toolResult(harness, "codemode"));
		expect(text).toContain("// not searched, still connecting: mcp__slow");
		expect(text.trim().endsWith("true")).toBe(true);
	});

	it("does not wait on a connecting server outside an explicit namespace scope even when query has +server", async () => {
		const calls: string[] = [];
		const servers: McpServerEntry[] = [
			{ name: "docs", config: { url: "http://unused.invalid" }, source: "test" },
			{ name: "slow", config: { url: "http://unused.invalid" }, source: "test" },
		];
		const harness = await createMcpHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers, errors: [] }),
					createTransport: (entry) => {
						return createFakeServer(calls, {
							initializeDelayMs: entry.name === "slow" ? Number.POSITIVE_INFINITY : 0,
						}).client;
					},
				}),
			],
		});
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__docs__search"));

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: [
							'const docs = await searchTools("search", { namespace: "docs" });',
							'const scoped = await searchTools("+slow search", { namespace: "docs" });',
							'const [shown] = await show(tools.tool_search({ query: "+slow search", namespace: "docs" }));',
							"return { docs: docs.map((hit) => hit.name), scoped, viaTool: shown.value };",
						].join("\n"),
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		const text = getMessageText(result);
		expect(text).not.toContain("not searched, still connecting");
		const parsed: unknown = JSON.parse(text.split("\n").at(-1) ?? "");
		expect(parsed).toHaveProperty("docs", expect.arrayContaining(["mcp__docs__search"]));
		expect(parsed).toHaveProperty("scoped", []);
		expect(parsed).toHaveProperty("viaTool", []);
	});

	it("fails a script's call to a tool the connecting server does not bring", async () => {
		const { harness, calls } = await setupSlow({}, 30);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.mcp__slow__nope({});" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain(
			'Tool "mcp__slow__nope" is not available: mcp__slow has no such tool. Its tools: mcp__slow__search, mcp__slow__fail, mcp__slow__shot',
		);
		expect(calls).toEqual([]);
	});

	it("waits for a connecting server before a script looks up tools", async () => {
		const { harness } = await setupSlow({}, 30);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: 'return await api("mcp__slow");' })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain("mcp__slow__search");
	});

	it("fails a script's call to a server that failed to connect, with why", async () => {
		const { harness } = await setupSlow({ failWith: "spawn blender ENOENT" }, 0);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.mcp__slow__search({});" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getMessageText(toolResult(harness, "codemode"))).toContain(
			'Tool "mcp__slow__search" is not available: mcp__slow failed to connect: spawn blender ENOENT',
		);
	});

	it("answers a search across namespaces without waiting for a connecting server, and says so", async () => {
		const { harness } = await setupSlow({}, Number.POSITIVE_INFINITY);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: 'return await api({ query: "search" });' })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getMessageText(toolResult(harness, "codemode"))).toContain(
			"// not searched, still connecting: mcp__slow; look again in a later script, or call a tool by name",
		);
	});

	it("waits for servers whose script identifiers differ from their names", async () => {
		const { harness, calls } = await setupSlow({ name: "slow-docs" }, 30);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `await tools.mcp__slow_docs__search({ query: "q" });
const names = ["slow-docs", "slow_docs", "mcp__slow-docs", "mcp__slow_docs"];
return [...new Set(await Promise.all(names.map(async (name) => (await describeNamespace(name))?.name)))];`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(toolResult(harness, "codemode").isError).toBe(false);
		expect(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1)).toBe('["mcp__slow_docs"]');
		expect(calls).toEqual(['search:{"query":"q"}']);
	});

	it("does not wait for servers a codemode script does not name", async () => {
		const { harness } = await setupSlow({}, Number.POSITIVE_INFINITY);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return 1 + 1;" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1)).toBe("2");
	});

	it("waits for servers before tool_search searches", async () => {
		const { harness } = await setupSlow({ exposure: "deferred" }, 30);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("mcp__slow__search", { query: "late" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getMessageText(toolResult(harness, "mcp__slow__search"))).toBe("late guide\nlate faq");
	});

	it("holds the first prompt for servers with direct tools", async () => {
		const { harness } = await setupSlow({ exposure: "direct" }, 30);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(declaredToolNames(harness)).toContain("mcp__slow__search");
	});

	it("holds the first prompt for servers with direct tools only up to startupWaitMs", async () => {
		const { harness, notifications } = await setupSlow({ exposure: "direct" }, Number.POSITIVE_INFINITY, 20);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(getAssistantTexts(harness)).toEqual(["ready"]);
		expect(harness.session.getActiveToolNames()).toEqual([]);
		expect(notifications).toEqual(["MCP servers are still connecting; their tools become available once connected."]);
	});

	it("W2-S17-08: aborts the first prompt's wait for a connecting direct server without a notification", async () => {
		const waitMs = 10_000;
		const { harness, notifications } = await setupSlow({ exposure: "direct" }, Number.POSITIVE_INFINITY, waitMs);
		harness.setResponses([fauxAssistantMessage("ready")]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const timeouts = vi.spyOn(globalThis, "setTimeout");
		const finished = vi.fn<() => void>();
		const prompt = harness.session.prompt("start").then(finished);
		try {
			await vi.waitFor(() => expect(timeouts.mock.calls).toContainEqual([expect.any(Function), waitMs]));
			const aborting = harness.session.abort();
			await setImmediate();
			expect(finished).toHaveBeenCalledOnce();
			expect(notifications).toEqual([]);
			await aborting;
		} finally {
			await vi.advanceTimersByTimeAsync(waitMs);
			// Clear Vitest's restore registry before putting the real timers back.
			vi.restoreAllMocks();
			vi.useRealTimers();
			await prompt;
		}
	});
});
