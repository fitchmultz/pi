import { readFileSync, rmSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { SystemMessage, ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { createMcpToolName, STATELESS_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import type { SessionManager } from "../../src/core/session-manager.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import type { McpExposure, McpServerEntry } from "../../src/extensions/mcp/config.ts";
import { createMcpExtension } from "../../src/extensions/mcp/index.ts";
import { McpServerConnection } from "../../src/extensions/mcp/runtime.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import {
	createFakeServer,
	createMcpHarness,
	declaredToolNames,
	SERVER_TOOLS,
	serversSection,
	TINY_PNG_BASE64,
} from "./agent-session-mcp.test-support.ts";
import {
	createTestUiContext,
	getAssistantTexts,
	getMessageText,
	type Harness,
	getToolResult as toolResult,
} from "./harness.ts";

describe("AgentSession MCP integration", () => {
	async function setup(
		exposure: McpExposure,
		listTools?: () => unknown[],
		options: {
			autoEnableCodemode?: boolean;
			builtInTools?: string[];
			/** `--tools` and `--exclude-tools`. */
			allowedToolNames?: string[];
			excludedToolNames?: string[];
			/** Session to continue. */
			sessionManager?: SessionManager;
			/** Whether to wait for `mcp__docs__search` to register. Default: true. */
			waitForTools?: boolean;
			ttlMs?: number;
			headerMismatch?: boolean;
			extensionFactories?: ExtensionFactory[];
			toolExposure?: Record<string, McpExposure>;
			resources?: boolean;
			withoutToolSearch?: boolean;
			description?: string;
			instructions?: string;
			settings?: Partial<Settings>;
		} = {},
	) {
		const {
			builtInTools,
			settings,
			allowedToolNames,
			excludedToolNames,
			sessionManager,
			waitForTools = true,
			ttlMs,
			headerMismatch,
			extensionFactories = [],
			toolExposure,
			resources,
			withoutToolSearch,
			description,
			instructions,
			...configOptions
		} = options;
		const calls: string[] = [];
		const notifications: string[] = [];
		const servers: ReturnType<typeof createFakeServer>["server"][] = [];
		const entry: McpServerEntry = {
			name: "docs",
			config: {
				url: "http://unused.invalid",
				...(ttlMs === undefined ? {} : { protocol: STATELESS_PROTOCOL_VERSION }),
				exposure,
				...(toolExposure ? { toolExposure } : {}),
				...(description ? { description } : {}),
			},
			source: "test",
		};
		// `builtInTools` are the built-in tools active at the start. The MCP extension activates codemode
		// or tool_search.
		const harness = await createMcpHarness({
			settings,
			initialActiveToolNames: allowedToolNames ?? builtInTools ?? [],
			allowedToolNames,
			excludedToolNames,
			sessionManager,
			extensionFactories: [
				...extensionFactories,
				createCodemodeExtension(),
				...(withoutToolSearch ? [] : [createToolSearchExtension()]),
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [], ...configOptions }),
					createTransport: () => {
						const pair = createFakeServer(calls, { listTools, resources, instructions, ttlMs, headerMismatch });
						servers.push(pair.server);
						return pair.client;
					},
				}),
			],
		});
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		// The first prompt waits only for servers with direct tools; wait for the others here.
		if (waitForTools) {
			await vi.waitFor(
				() => expect(harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
				{ timeout: 5_000 },
			);
		}
		return { harness, calls, servers, notifications };
	}

	it("keeps MCP tools when --tools names no MCP tool", async () => {
		for (const exposure of ["codemode", "deferred"] as const) {
			const { harness } = await setup(exposure, undefined, {
				allowedToolNames: ["read", "codemode"],
				resources: true,
			});
			expect(harness.session.getActiveToolNames()).toEqual(["read", "codemode"]);
			expect(harness.session.getCallableToolNames()).toEqual(
				expect.arrayContaining(["mcp__docs__search", "mcp__docs__fail", "list_mcp_resources", "read_mcp_resource"]),
			);
			expect(harness.session.getAllTools().map((tool) => tool.name)).not.toContain("bash");
		}

		// A direct MCP tool stays registered but is declared only when --tools names it.
		const { harness } = await setup("codemode", undefined, {
			allowedToolNames: ["codemode"],
			toolExposure: { fail: "direct" },
		});
		await vi.waitFor(() =>
			expect(harness.session.getAllTools().map((tool) => tool.name)).toContain("mcp__docs__fail"),
		);
		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
	});

	// `docs/cli.md`: an MCP tool that no `--tools` entry names or matches is never declared directly.
	describe("MCP tools that --tools does not name", () => {
		const allowedToolNames = ["read", "tool_search"];

		/** Two turns, then back to the first one, as /tree does. */
		async function navigateToFirstTurn(harness: Harness) {
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			await harness.session.prompt("first");
			await harness.session.prompt("second");
			const firstAssistant = harness.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "assistant");
			if (!firstAssistant) throw new Error("No assistant entry");
			await harness.session.navigateTree(firstAssistant.id);
		}

		it("does not declare tools the toolExposure setting makes model-only after tree navigation", async () => {
			const { harness } = await setup("codemode", undefined, {
				allowedToolNames,
				resources: true,
				settings: { toolExposure: { mcp__docs__search: "model-only", read_mcp_resource: "model-only" } },
			});
			await vi.waitFor(() =>
				expect(harness.session.getAllTools().map((tool) => tool.name)).toContain("read_mcp_resource"),
			);
			expect(harness.session.getActiveToolNames()).toEqual(allowedToolNames);

			await navigateToFirstTurn(harness);
			expect(harness.session.getActiveToolNames()).toEqual(allowedToolNames);
			// The server's other tools are still what tool_search loads.
			harness.session.setActiveToolsByName([...allowedToolNames, "mcp__docs__fail", "mcp__docs__search"]);
			expect(harness.session.getActiveToolNames()).toEqual([...allowedToolNames, "mcp__docs__fail"]);
		});

		it("does not declare a tool an extension registers as model-only after tree navigation or /reload", async () => {
			const harness = await createMcpHarness({
				initialActiveToolNames: allowedToolNames,
				allowedToolNames,
				extensionFactories: [
					(pi) =>
						pi.registerTool({
							name: "mcp__docs__ask",
							label: "Ask",
							description: "Ask the docs owner.",
							exposure: "model-only",
							parameters: Type.Object({}),
							execute: async () => ({ content: [{ type: "text", text: "asked" }], details: {} }),
						}),
					createToolSearchExtension(),
				],
			});
			await harness.session.bindExtensions({});
			expect(harness.session.getActiveToolNames()).toEqual(allowedToolNames);

			await navigateToFirstTurn(harness);
			expect(harness.session.getActiveToolNames()).toEqual(allowedToolNames);
			await harness.session.reload();
			expect(harness.session.getActiveToolNames()).toEqual(allowedToolNames);
		});
	});

	it("removes MCP tools with --no-tools", async () => {
		// The first prompt waits for servers with direct tools, so their tools would be registered by then.
		const { harness, servers } = await setup("direct", undefined, { allowedToolNames: [], waitForTools: false });
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("go");

		expect(servers).toHaveLength(1);
		expect(harness.session.getAllTools()).toEqual([]);
		expect(harness.session.getActiveToolNames()).toEqual([]);
	});

	// Regression: fitchmultz/pi#189.
	it.each(["direct", "codemode"] as const)(
		"keeps restored sessions usable without declaring unnamed %s MCP tools from the transcript",
		async (exposure) => {
			const first = await setup("direct");
			first.harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			await first.harness.session.prompt("first");
			await first.harness.session.prompt("second");
			expect(declaredToolNames(first.harness)).toContain("mcp__docs__search");

			// Like `pi --tools read,codemode -c` followed by /tree.
			const second = await setup(exposure, undefined, {
				allowedToolNames: ["read", "codemode"],
				sessionManager: first.harness.sessionManager,
			});
			const hold = await second.harness.session.acquireWorkingSession();
			await hold.release();
			second.harness.session.restoreWorkingSession(hold.state);
			const firstAssistant = second.harness.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "assistant");
			if (!firstAssistant) throw new Error("No assistant entry");
			await second.harness.session.navigateTree(firstAssistant.id);

			// The transcript's loadout is restored without the MCP tools it declared.
			expect(second.harness.session.getActiveToolNames()).toEqual([]);
			expect(second.harness.session.getAllTools().map((tool) => tool.name)).toContain("mcp__docs__search");
			second.harness.setResponses([fauxAssistantMessage("resumed")]);
			await second.harness.session.prompt("continue after navigation");
			expect(getAssistantTexts(second.harness).at(-1)).toBe("resumed");
			const saved = await second.harness.session.acquireWorkingSession();
			try {
				expect(saved.state.pendingTools).toEqual([]);
			} finally {
				await saved.release();
			}
		},
	);

	it("lets tool_search declare unnamed MCP tools when --tools names it", async () => {
		const { harness } = await setup("deferred", undefined, { allowedToolNames: ["tool_search"] });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("loaded"),
		]);
		await harness.session.prompt("load");

		expect(harness.session.getActiveToolNames()).toEqual(["tool_search", "mcp__docs__search"]);
	});

	it("filters MCP tools by the mcp__ entries of --tools", async () => {
		const { harness } = await setup("codemode", undefined, {
			allowedToolNames: ["codemode", "mcp__docs__s*"],
			resources: true,
			toolExposure: { shot: "direct" },
		});
		await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toEqual(["codemode", "mcp__docs__shot"]));
		const registered = harness.session.getAllTools().map((tool) => tool.name);
		expect(registered).toEqual(expect.arrayContaining(["mcp__docs__search", "mcp__docs__shot"]));
		expect(registered).not.toContain("mcp__docs__fail");
		expect(registered).not.toContain("list_mcp_resources");
	});

	it("removes MCP tools matching --exclude-tools patterns", async () => {
		const { harness } = await setup("codemode", undefined, {
			allowedToolNames: ["codemode"],
			excludedToolNames: ["mcp__docs__f*"],
		});
		const registered = harness.session.getAllTools().map((tool) => tool.name);
		expect(registered).toContain("mcp__docs__search");
		expect(registered).not.toContain("mcp__docs__fail");
	});

	it("exposes codemode-only MCP tools through codemode and hides them from the model", async () => {
		const { harness, calls } = await setup("codemode");
		const searchName = createMcpToolName("docs", "search");
		// MCP tools resolve to their CallToolResult, errors included.
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const [a, b] = await Promise.allSettled([
								tools.${searchName}({ query: "mcp" }),
								tools.${searchName}({ query: "pi" }),
							]);
							const failure = await tools.mcp__docs__fail({});
							const shot = await tools.mcp__docs__shot({});
							image(shot.content[0]);
							text(JSON.stringify({
								hits: [...a.value.structuredContent.hits, ...b.value.structuredContent.hits],
								failed: failure.isError,
								failure: failure.content[0].text,
								found: ALL_TOOLS.filter((tool) => tool.name.includes("search")).map((tool) => tool.name).sort(),
							}));
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("search the docs");

		// Exec was activated for the codemode-exposed server; MCP tools are never declared.
		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(declaredToolNames(harness)).toEqual(["codemode"]);
		expect(harness.session.getCallableToolNames()).toEqual([searchName, "mcp__docs__fail", "mcp__docs__shot"]);
		// The description lists neither the server nor its tools; scripts search for them.
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(codemode?.description).not.toContain("mcp__docs");
		expect(codemode?.description).not.toContain("Shared MCP Types:");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		// Output items keep the order the script produced them in; each image follows the path it was saved to.
		const savedPath = /^\[Image saved to (\S+\.png) \(image\/png, \d+B\)\]$/.exec(
			(result.content[1] as { text: string }).text,
		)?.[1];
		expect(savedPath).toBeDefined();
		try {
			expect(readFileSync(savedPath!).toString("base64")).toBe(TINY_PNG_BASE64);
		} finally {
			if (savedPath) rmSync(savedPath, { force: true });
		}
		expect(result.content[2]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
		expect(JSON.parse((result.content[3] as { text: string }).text)).toEqual({
			hits: ["mcp guide", "mcp faq", "pi guide", "pi faq"],
			failed: true,
			failure: "server exploded",
			found: [searchName, "tool_search"],
		});
		expect(result.content).toHaveLength(4);
		expect(calls).toEqual(['search:{"query":"mcp"}', 'search:{"query":"pi"}', "fail:{}", "shot:{}"]);
	});

	it("keeps codemode-only MCP tools callable across tree navigation", async () => {
		const { harness } = await setup("codemode");
		const searchName = createMcpToolName("docs", "search");
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(harness.session.getCallableToolNames()).toContain(searchName);

		const firstAssistant = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!firstAssistant) throw new Error("No assistant entry");
		await harness.session.navigateTree(firstAssistant.id);

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(harness.session.getCallableToolNames()).toContain(searchName);
	});

	// Regression: #10239.
	it.each([false, true])("routes tools whose names differ only in - and _ (reverse: %s)", async (reverse) => {
		const tools = [
			{ name: "read-file", description: "dashed", inputSchema: { type: "object", properties: {} } },
			{ name: "read_file", description: "underscored", inputSchema: { type: "object", properties: {} } },
		];
		if (reverse) tools.reverse();
		const { harness, calls } = await setup("codemode", () => [...tools, ...SERVER_TOOLS]);
		const code = `for (const query of ["dashed", "underscored"]) await tools[(await searchTools(query))[0].name]({});`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(calls).toEqual(["read-file:{}", "read_file:{}"]);
	});

	it("suggests codemode when rejecting direct calls to codemode-only MCP tools", async () => {
		const { harness, calls } = await setup("codemode");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall(createMcpToolName("docs", "search"), { query: "x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "mcp__docs__search");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toBe(
			'Tool mcp__docs__search is not directly declared. Call it through codemode with `return await tools.mcp__docs__search({ ... })` (or inspect it with `return await api("mcp__docs__search")`).',
		);
		expect(calls).toEqual([]);
	});

	it("prefers tool_search for deferred tools and gives no hint for hidden tools", async () => {
		const { harness, calls } = await setup("deferred", undefined, {
			builtInTools: ["codemode"],
			toolExposure: { shot: "hidden" },
		});
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("mcp__docs__search", { query: "x" }), fauxToolCall("mcp__docs__shot", {})],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getMessageText(toolResult(harness, "mcp__docs__search"))).toBe(
			'Tool mcp__docs__search is deferred and not loaded yet. Call tool_search({ query: "mcp__docs__search" }) to load it or get its codemode declaration.',
		);
		expect(getMessageText(toolResult(harness, "mcp__docs__shot"))).toBe("Tool mcp__docs__shot not found");
		expect(calls).toEqual([]);
	});

	it("omits loadout-hidden tools and gateways from hints without disabling active tools", async () => {
		const loadout: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "loadout",
				label: "Loadout",
				description: "Hide selected declarations.",
				parameters: Type.Object({}),
				prepareLoadout: () => ({ hiddenDeclarations: ["tool_search", "mcp__docs__fail", "mcp__docs__search"] }),
				execute: async () => ({ content: [], details: undefined }),
			});
		};
		const { harness, calls } = await setup("deferred", undefined, {
			builtInTools: ["loadout", "codemode"],
			extensionFactories: [loadout],
			toolExposure: { search: "direct" },
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("mcp__docs__shot", {}),
					fauxToolCall("mcp__docs__fail", {}),
					fauxToolCall("mcp__docs__search", { query: "active" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(harness.session.getActiveToolNames()).toContain("tool_search");
		expect(getMessageText(toolResult(harness, "mcp__docs__shot"))).toContain("Call it through codemode");
		expect(getMessageText(toolResult(harness, "mcp__docs__fail"))).toBe("Tool mcp__docs__fail not found");
		expect(calls).toEqual(['search:{"query":"active"}']);
	});

	it("declares directly exposed MCP tools to the model", async () => {
		const { harness } = await setup("direct");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp__docs__search", { query: "direct" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(declaredToolNames(harness)).toEqual(["mcp__docs__search", "mcp__docs__fail", "mcp__docs__shot"]);
		expect(harness.session.getActiveToolNames()).not.toContain("codemode");
		// Boolean annotation hints are passed on for permission extensions.
		const annotations = new Map(harness.session.getAllTools().map((tool) => [tool.name, tool.annotations]));
		expect(annotations.get("mcp__docs__fail")).toEqual({ destructiveHint: true, readOnlyHint: false });
		expect(annotations.get("mcp__docs__search")).toBeUndefined();
		const result = toolResult(harness, "mcp__docs__search");
		expect(getMessageText(result)).toBe("direct guide\ndirect faq");

		harness.session.setActiveToolsByName(["codemode", "mcp__docs__search"]);
		expect(harness.session.getCallableToolNames()).toEqual(["mcp__docs__search"]);
	});

	it("reaches a direct MCP tool whose parameter names providers reject from codemode, and says so", async () => {
		const tools = [
			...SERVER_TOOLS,
			{
				name: "vector",
				description: "Vector search.",
				inputSchema: { type: "object", properties: { $vectorSearch: {} } },
			},
		];
		const name = "mcp__docs__vector";
		const { harness, notifications, calls } = await setup("direct", () => tools, {
			builtInTools: ["tool_search"],
			settings: { toolExposure: { [name]: "direct" } },
		});
		expect(harness.session.getActiveToolNames()).not.toContain(name);
		const requestedTools = [...harness.session.getActiveToolNames(), name];
		harness.session.setActiveToolsByName(requestedTools);
		expect(harness.session.getActiveToolNames()).not.toContain(name);
		const hold = await harness.session.acquireWorkingSession();
		await hold.release();
		harness.session.restoreWorkingSession({
			...hold.state,
			activeTools: requestedTools,
			activatedTools: [...(hold.state.activatedTools ?? []), name],
			pendingTools: [name],
		});
		expect(harness.session.getActiveToolNames()).not.toContain(name);
		expect(harness.session.getCallableToolNames()).toContain(name);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "vector" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: 'return await tools.mcp__docs__vector({ $vectorSearch: "query" });' })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		// tool_search cannot declare it, and codemode is activated for it.
		expect(declaredToolNames(harness)).not.toContain(name);
		expect(harness.session.getActiveToolNames()).not.toContain(name);
		expect(harness.session.getActiveToolNames()).toContain("codemode");
		expect(calls).toContain('vector:{"$vectorSearch":"query"}');
		await vi.waitFor(() =>
			expect(notifications.join("\n")).toContain(
				"docs: vector only reachable from codemode (parameter names providers reject)",
			),
		);
	});

	it("preserves model-only script restriction on a non-declarable MCP tool without declaring it", async () => {
		const tools = [
			...SERVER_TOOLS,
			{
				name: "vector",
				description: "Vector search.",
				inputSchema: { type: "object", properties: { $vectorSearch: {} } },
			},
		];
		const name = "mcp__docs__vector";
		const { harness } = await setup("direct", () => tools, {
			builtInTools: ["codemode"],
			settings: { toolExposure: { [name]: "model-only" } },
		});
		expect(harness.session.getActiveToolNames()).not.toContain(name);
		expect(harness.session.getCallableToolNames()).not.toContain(name);
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("go");
		expect(declaredToolNames(harness)).not.toContain(name);
	});

	it.each(["direct", "codemode"] as const)(
		"withdraws and restores %s MCP tools the server changes",
		async (exposure) => {
			let tools = SERVER_TOOLS;
			const { harness, servers } = await setup(exposure, () => tools);
			harness.setResponses([fauxAssistantMessage("ready")]);
			await harness.session.prompt("start");
			// Direct tools are declared to the model, codemode tools are only callable from codemode.
			const reachable = () =>
				exposure === "direct" ? harness.session.getActiveToolNames() : harness.session.getCallableToolNames();
			const listChanged = async () => {
				await servers[0].send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
				await new Promise((resolve) => setTimeout(resolve, 10));
			};
			expect(reachable()).toContain("mcp__docs__fail");

			tools = SERVER_TOOLS.filter((tool) => tool.name !== "fail");
			await listChanged();
			expect(reachable()).not.toContain("mcp__docs__fail");
			expect(reachable()).toContain("mcp__docs__search");
			const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
			expect(codemode?.description ?? "").not.toContain("mcp__docs__fail");

			tools = SERVER_TOOLS;
			await listChanged();
			expect(reachable()).toContain("mcp__docs__fail");
		},
	);

	it("refreshes only named servers and lets broad discovery finish when a connected server stalls", async () => {
		const servers: McpServerEntry[] = ["docs", "other"].map((name) => ({
			name,
			config: { url: "http://unused.invalid", protocol: STATELESS_PROTOCOL_VERSION },
			source: "test",
		}));
		const counts = new Map<string, number>();
		const harness = await createMcpHarness({
			initialActiveToolNames: ["read"],
			extensionFactories: [
				createCodemodeExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers, errors: [] }),
					createTransport: ({ name }) => {
						const pair = createFakeServer([], { ttlMs: 0 });
						const send = pair.client.send.bind(pair.client);
						pair.client.send = async (message) => {
							if ("method" in message && message.method === "tools/list") {
								const count = (counts.get(name) ?? 0) + 1;
								counts.set(name, count);
								if (name === "other" && count > 1) return;
							}
							return send(message);
						};
						return pair.client;
					},
				}),
			],
		});
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__other__search"));
		const run = async (code: string) => {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			const result = toolResult(harness, "codemode");
			expect(result.isError, getMessageText(result)).toBe(false);
		};
		await run(`// @options: {"timeout_ms":1000}
			await api("read");
			await api("mcp__docs__search");
			await describeTool("mcp__docs__search");
			await describeNamespace("docs");
			await api({ query: "search", namespace: "docs" });
			await tools.tool_search({ query: "search", namespace: "mcp__docs" });`);
		expect(Object.fromEntries(counts)).toEqual({ docs: 6, other: 1 });
		// A required query term can also match tools on other servers. Only an explicit namespace scopes the search.
		await run('// @options: {"timeout_ms":1000}\nreturn await tools.tool_search({ query: "+docs search" });');
		expect(Object.fromEntries(counts)).toEqual({ docs: 7, other: 2 });
	});

	it("aborts a tool search without waiting for a stalled catalog refresh", async () => {
		const { harness, servers } = await setup("deferred", undefined, { ttlMs: 0 });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const send = servers[0].send.bind(servers[0]);
		vi.spyOn(servers[0], "send").mockImplementationOnce(async (message) => {
			started.resolve();
			await release.promise;
			await send(message);
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const prompt = harness.session.prompt("go");
		await started.promise;
		const aborted = harness.session.abort();
		try {
			const winner = await Promise.race([
				aborted.then(() => "aborted"),
				new Promise<string>((resolve) => setImmediate(() => resolve("still waiting"))),
			]);
			expect(winner).toBe("aborted");
		} finally {
			release.resolve();
			await Promise.allSettled([prompt, aborted]);
		}
	});

	it("revalidates a zero-TTL server on each discovery in one script without notifications", async () => {
		let lists = 0;
		const { harness } = await setup("codemode", () => [{ ...SERVER_TOOLS[0], description: `Search V${++lists}` }], {
			ttlMs: 0,
		});
		const code = `
			const first = await api("mcp__docs__search");
			const [next] = await tools.tool_search({ query: "search" });
			return [first, next.description];`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = toolResult(harness, "codemode");
		expect(result.isError, getMessageText(result)).toBe(false);
		expect(JSON.parse((result.content[1] as { text: string }).text)).toEqual([
			expect.stringContaining("Search V2"),
			expect.stringContaining("Search V3"),
		]);
		expect(lists).toBe(3);
		expect(harness.session.getAllTools().find((tool) => tool.name === "mcp__docs__search")?.description).toContain(
			"Search V3",
		);
	});

	it("publishes a header-mismatch relist to the running script before the TTL expires", async () => {
		let lists = 0;
		const { harness } = await setup("codemode", () => [{ ...SERVER_TOOLS[0], description: `Search V${++lists}` }], {
			ttlMs: 60_000,
			headerMismatch: true,
		});
		const code = `
			const first = await api("mcp__docs__search");
			await tools.mcp__docs__search({ query: "example" });
			return [first, await api("mcp__docs__search")];`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = toolResult(harness, "codemode");
		expect(result.isError, getMessageText(result)).toBe(false);
		expect(JSON.parse((result.content[1] as { text: string }).text)).toEqual([
			expect.stringContaining("Search V1"),
			expect.stringContaining("Search V2"),
		]);
		expect(lists).toBe(2);
	});

	it("lists and reads resources with Codex's resource tools", async () => {
		const { harness, calls } = await setup("direct", undefined, { resources: true });
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("list_mcp_resources", {}),
					fauxToolCall("list_mcp_resource_templates", { server: "docs" }),
					fauxToolCall("read_mcp_resource", { server: "docs", uri: "docs://pages/setup" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("read_mcp_resource", { server: "nope", uri: "docs://x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("read");

		// The resource tools take the exposure of the servers they reach.
		expect(harness.session.getActiveToolNames()).toEqual(
			expect.arrayContaining(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]),
		);
		expect(JSON.parse(getMessageText(toolResult(harness, "list_mcp_resources")))).toEqual({
			resources: [{ server: "docs", uri: "docs://intro", name: "intro", mimeType: "text/markdown" }],
		});
		expect(JSON.parse(getMessageText(toolResult(harness, "list_mcp_resource_templates")))).toEqual({
			server: "docs",
			resourceTemplates: [{ server: "docs", uriTemplate: "docs://pages/{slug}", name: "page" }],
		});
		const results = harness.session.messages.filter(
			(message): message is ToolResultMessage =>
				message.role === "toolResult" && message.toolName === "read_mcp_resource",
		);
		expect(getMessageText(results[0])).toBe("# docs://pages/setup");
		expect(results[1].isError).toBe(true);
		expect(getMessageText(results[1])).toBe('MCP server "nope" has no resources. Servers with resources: docs');
		expect(calls).toEqual(["read:docs://pages/setup"]);
		const annotations = harness.session.getAllTools().find((tool) => tool.name === "read_mcp_resource");
		expect(annotations?.annotations).toEqual({ readOnlyHint: true });
	});

	it("makes the resource tools callable from codemode for codemode servers", async () => {
		const { harness, calls } = await setup("codemode", undefined, { resources: true });
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const listed = await tools.list_mcp_resources({ server: "docs" });
const read = await tools.read_mcp_resource({ server: "docs", uri: listed.resources[0].uri });
return { uris: listed.resources.map((r) => r.uri), text: read.contents[0].text };`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("read");

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual({
			uris: ["docs://intro"],
			text: "# docs://intro",
		});
		expect(calls).toEqual(["read:docs://intro"]);
	});

	it("applies per-tool exposure overrides", async () => {
		const { harness } = await setup("hidden", undefined, { toolExposure: { search: "direct", "s*": "codemode" } });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		// `search` is declared, `shot` is only callable from codemode, `fail` keeps the server's `hidden`.
		expect(declaredToolNames(harness)).toEqual(["codemode", "mcp__docs__search"]);
		expect(harness.session.getCallableToolNames()).toEqual(["mcp__docs__search", "mcp__docs__shot"]);
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(codemode?.description).not.toContain("mcp__docs__shot");
		expect(codemode?.description).not.toContain("mcp__docs__fail");
	});

	it("describes the server with its configured description and returns its instructions to scripts", async () => {
		const { harness } = await setup("codemode", undefined, {
			description: "Search the product docs",
			instructions: "Always search before reading.",
			builtInTools: ["tool_search"],
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const docs = await describeNamespace("mcp__docs");
const aliases = await Promise.all(["docs", "mcp__docs"].map((name) => describeNamespace(name)));
return { docs, sameForAliases: aliases.every((alias) => JSON.stringify(alias) === JSON.stringify(docs)), none: await describeNamespace("mcp__nope") };`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		// The instructions stay out of every tool description.
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		expect(description("codemode")).not.toContain("mcp__docs");
		for (const name of ["codemode", "tool_search"]) expect(description(name)).not.toContain("Always search");
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual({
			docs: {
				name: "mcp__docs",
				description: "Search the product docs",
				instructions: "Always search before reading.",
				tools: ["mcp__docs__search", "mcp__docs__fail", "mcp__docs__shot"],
			},
			sameForAliases: true,
		});
		// The codemode section lists the connected server with its configured description rather than its instructions.
		expect(serversSection(harness, "codemode")).toContain("- mcp__docs: Search the product docs");
		expect(serversSection(harness)).toBeUndefined();
	});

	it("lists servers by the first line of their instructions without a configured description", async () => {
		const { harness } = await setup("deferred", undefined, { instructions: "Docs search.\nLong guidance." });
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("go");

		const section = serversSection(harness);
		expect(section).toContain("- mcp__docs (tool_search): Docs search.\n");
		expect(section).not.toContain("Long guidance");
	});

	it.each([
		{ exposure: "codemode", tool: "codemode" },
		{ exposure: "deferred", tool: "tool_search" },
	] as const)(
		"respects an explicit $tool deselection across restore and requests (PIF-362)",
		async ({ exposure, tool }) => {
			let api!: ExtensionAPI;
			const { harness } = await setup(exposure, undefined, {
				allowedToolNames: ["read", tool],
				extensionFactories: [
					(pi) => {
						api = pi;
					},
				],
			});
			const { session } = harness;
			expect(api.getActiveTools()).toContain(tool);
			session.setActiveToolsByName(["read"]);
			const hold = await session.acquireWorkingSession();
			await hold.release();
			expect(hold.state.deactivatedTools).toEqual([tool]);
			session.restoreWorkingSession(hold.state);
			await session.bindExtensions({});
			expect(api.getActiveTools()).toEqual(["read"]);
			const requests: string[][] = [];
			harness.setResponses(
				Array.from({ length: 2 }, () => ({ messages }: TranscriptContext) => {
					requests.push(getCurrentTools(messages).map(({ name }) => name));
					return fauxAssistantMessage("done");
				}),
			);
			await session.prompt("still off");
			expect(api.getAllTools().find(({ name }) => name === tool)?.deactivated).toBe(true);
			api.setActiveTools(["read", tool]);
			expect(api.getAllTools().find(({ name }) => name === tool)?.deactivated).toBeUndefined();
			await session.prompt("back on");
			expect(requests).toEqual([["read"], ["read", tool]]);
		},
	);

	it("does not activate codemode when autoEnableCodemode is false", async () => {
		const { harness, notifications } = await setup("codemode", undefined, { autoEnableCodemode: false });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual([]);
		expect(harness.session.getCallableToolNames()).toContain("mcp__docs__search");
		expect(notifications).toEqual([
			"MCP tools are only reachable from the codemode or tool_search tool, but neither is active (autoEnableCodemode is false); they cannot be called.",
		]);
	});

	it("treats codemode MCP tools as reachable through an active tool_search", async () => {
		const { harness, notifications } = await setup("codemode", undefined, {
			autoEnableCodemode: false,
			builtInTools: ["tool_search"],
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("mcp__docs__search", { query: "loaded" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(harness.session.getActiveToolNames()).toEqual(["tool_search", "mcp__docs__search"]);
		expect(getMessageText(toolResult(harness, "mcp__docs__search"))).toBe("loaded guide\nloaded faq");
		expect(notifications).toEqual([]);
	});

	it("reaches deferred MCP tools through codemode when tool_search is not available", async () => {
		const { harness, notifications } = await setup("deferred", undefined, {
			builtInTools: ["codemode"],
			withoutToolSearch: true,
		});
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(harness.session.getCallableToolNames()).toContain("mcp__docs__search");
		expect(notifications).toEqual([]);
	});

	it("warns when deferred MCP tools have neither tool_search nor codemode", async () => {
		const { harness, notifications } = await setup("deferred", undefined, { withoutToolSearch: true });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual([]);
		expect(notifications).toEqual([
			"MCP tools are only reachable from the codemode or tool_search tool, but neither is active; they cannot be called.",
		]);
	});

	it("lets the toolExposure setting replace the exposure a server entry gives a tool", async () => {
		const exposures = (harness: Harness) =>
			Object.fromEntries(
				harness.session
					.getAllTools()
					.filter((tool) => tool.name.startsWith("mcp__docs__"))
					.map((tool) => [tool.name, tool.exposure]),
			);

		// The setting defers one tool of a direct server. A tool the server entry hides stays hidden.
		const direct = await setup("direct", undefined, {
			builtInTools: ["tool_search"],
			toolExposure: { shot: "hidden" },
			settings: { toolExposure: { mcp__docs__search: "deferred", "mcp__docs__*": "direct" } },
		});
		expect(exposures(direct.harness)).toEqual({
			mcp__docs__search: "deferred",
			mcp__docs__fail: "direct",
			mcp__docs__shot: "hidden",
		});
		expect(direct.harness.session.getActiveToolNames()).toEqual(["tool_search", "mcp__docs__fail"]);
		direct.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("mcp__docs__search", { query: "loaded" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await direct.harness.session.prompt("go");
		expect(direct.calls).toEqual(['search:{"query":"loaded"}']);

		// The setting declares one tool of a server whose tools are only reachable from scripts.
		const codemode = await setup("codemode", undefined, {
			settings: { toolExposure: { mcp__docs__search: "direct" } },
		});
		expect(codemode.harness.session.getActiveToolNames()).toEqual(["codemode", "mcp__docs__search"]);
	});

	it("warns once when the toolExposure setting defers a direct server's tools and nothing reaches them", async () => {
		// The server entry is `direct`, so the MCP extension activates neither codemode nor tool_search.
		// The tools register once the server is connected, after `session_start`.
		const { harness, notifications } = await setup("direct", undefined, {
			settings: { toolExposure: { "mcp__docs__*": "deferred" } },
		});
		expect(harness.session.getActiveToolNames()).toEqual([]);
		expect(notifications).toEqual([
			"Tools that the toolExposure setting makes codemode or deferred are only reachable from the codemode or tool_search tool, but neither is active; they cannot be called.",
		]);

		const reached = await setup("direct", undefined, {
			builtInTools: ["tool_search"],
			settings: { toolExposure: { "mcp__docs__*": "deferred" } },
		});
		expect(reached.notifications).toEqual([]);
	});

	it("tells scripts what directly exposed MCP tools resolve to", async () => {
		const { harness } = await setup("direct");
		harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "codemode"]);
		const search = harness.session.agent.state.tools.find((tool) => tool.name === "mcp__docs__search");
		const fail = harness.session.agent.state.tools.find((tool) => tool.name === "mcp__docs__fail");
		expect(search?.description).toContain("Codemode returns `{ content, structuredContent?: { hits }, isError? }`.");
		expect(fail?.description).toContain("Codemode returns `{ content, structuredContent?, isError? }`.");
	});

	// Registered first, so the extension's tool replaces the built-in codemode.
	it.each([true, false])(
		"activates a replacement codemode tool only when it reaches other tools (%s)",
		async (reachesTools) => {
			const otherExec: ExtensionFactory = (pi) => {
				pi.registerTool({
					name: "codemode",
					label: "codemode",
					description: "Another extension's codemode tool.",
					parameters: Type.Object({}),
					defaultActive: false,
					...(reachesTools ? { reachesTools: () => "all" as const } : {}),
					execute: async () => ({ content: [], details: undefined }),
				});
			};
			const { harness } = await setup("codemode", undefined, { extensionFactories: [otherExec] });
			harness.setResponses([fauxAssistantMessage("ready")]);
			await harness.session.prompt("start");

			expect(harness.session.getActiveToolNames()).toEqual(reachesTools ? ["codemode"] : []);
		},
	);

	it("finds tools from scripts with tools.tool_search(), searchTools(), and describeTool()", async () => {
		const { harness, calls } = await setup("codemode");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const matches = await tools.tool_search({ query: "search the docs", limit: 1, namespace: "docs" });
							const legacy = await searchTools("search the docs", { limit: 1, namespace: "docs" });
							const none = await tools.tool_search({ query: "docs", namespace: "mcp__other" });
							const [match] = matches;
							const declaration = await describeTool(match.name);
							const result = await tools[match.name]({ query: "found" });
							text(JSON.stringify({
								name: match.name,
								sameAsLegacy: JSON.stringify(matches) === JSON.stringify(legacy),
								count: matches.length,
								sameAsAllTools: ALL_TOOLS.find((tool) => tool.name === match.name).description === match.description,
								none: none.length,
								declared: declaration.includes("codemode tool declaration:"),
								missing: (await describeTool("nope")) === undefined,
								hits: result.structuredContent.hits,
							}));
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "codemode");
		expect(result.isError, getMessageText(result)).toBe(false);
		expect(JSON.parse((result.content[1] as { text: string }).text)).toEqual({
			name: "mcp__docs__search",
			sameAsLegacy: true,
			count: 1,
			sameAsAllTools: true,
			none: 0,
			declared: true,
			missing: true,
			hits: ["found guide", "found faq"],
		});
		expect(calls).toEqual(['search:{"query":"found"}']);
		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
	});

	it("activates tool_search for deferred MCP tools and keeps loaded tools declared on the branch", async () => {
		// No built-in tools are active; the MCP extension activates tool_search, not codemode.
		const { harness, calls } = await setup("deferred");
		const searchName = createMcpToolName("docs", "search");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall(searchName, { query: "loaded" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("find a docs tool");

		expect(harness.session.getActiveToolNames()).toEqual(["tool_search", searchName]);

		const search = toolResult(harness, "tool_search");
		expect(getMessageText(search)).toBe(
			`Loaded 1 tool. They are available from your next call:\n- ${searchName}: Search the docs.`,
		);
		// Only the loaded tool is added; earlier declarations are not repeated.
		const loadMessages = harness.session.messages.filter(
			(message): message is SystemMessage =>
				message.role === "system" && (message.toolsAdded ?? []).some((tool) => tool.name === searchName),
		);
		expect(loadMessages).toHaveLength(1);
		expect(loadMessages[0].toolsAdded?.map((tool) => tool.name)).toEqual([searchName]);
		expect(getMessageText(toolResult(harness, searchName))).toBe("loaded guide\nloaded faq");
		expect(calls).toEqual(['search:{"query":"loaded"}']);

		// Loads are recorded in the transcript: navigating back before the load drops the tool,
		// navigating to a later entry restores it.
		const branch = harness.sessionManager.getBranch();
		const firstUser = branch.find((entry) => entry.type === "message" && entry.message.role === "user");
		const last = branch.at(-1);
		if (!firstUser || !last) throw new Error("Missing entries");
		await harness.session.navigateTree(firstUser.id);
		expect(harness.session.getActiveToolNames()).not.toContain(searchName);
		await harness.session.navigateTree(last.id);
		expect(harness.session.getActiveToolNames()).toContain(searchName);
	});

	it("finds nothing to load when every matching tool is already declared", async () => {
		const { harness } = await setup("direct", undefined, { builtInTools: ["tool_search"] });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(getMessageText(toolResult(harness, "tool_search"))).toBe("No matching tools found.");
	});
});

describe("AgentSession MCP servers registered by extensions", () => {
	/** `configured` are the mcp.json servers; `plugins` register servers through the extension API. */
	async function setup(
		plugins: ExtensionFactory | ExtensionFactory[],
		configured: McpServerEntry[] = [],
		initializeDelayMs?: (entry: McpServerEntry) => number,
	) {
		const connected: McpServerEntry[] = [];
		const harness = await createMcpHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				...(Array.isArray(plugins) ? plugins : [plugins]),
				createCodemodeExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: configured, errors: [] }),
					createTransport: (entry) => {
						connected.push(entry);
						const pair = createFakeServer([], { initializeDelayMs: initializeDelayMs?.(entry) });
						return pair.client;
					},
				}),
			],
		});
		// `/reload` emits session_start only to bound extensions.
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		return { harness, connected };
	}

	it("connects servers registered while extensions load", async () => {
		const { harness, connected } = await setup((pi) => {
			pi.registerMcpServer("plugin", { url: "http://plugin.invalid", exposure: "direct" });
		});
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(connected.map((entry) => [entry.name, entry.scope])).toEqual([["plugin", "extension"]]);
		expect(harness.session.getActiveToolNames()).toContain("mcp__plugin__search");
	});

	it("connects and disconnects servers registered during the session", async () => {
		let api: ExtensionAPI | undefined;
		const { harness, connected } = await setup((pi) => {
			api = pi;
		});
		if (!api) throw new Error("No extension API");
		const pi = api;

		pi.registerMcpServer("late", { url: "http://late.invalid" });
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__late__search"));
		expect(connected.map((entry) => entry.name)).toEqual(["late"]);
		// Codemode-exposed tools need the codemode tool, which is activated for them.
		expect(harness.session.getActiveToolNames()).toContain("codemode");

		pi.unregisterMcpServer("late");
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).not.toContain("mcp__late__search"));
	});

	it("W2-S17-09: a superseded replacement cannot override the latest pending namespace", async () => {
		const oldUrl = "http://old.invalid";
		const latestUrl = "http://latest.invalid";
		const oldClosing = Promise.withResolvers<void>();
		const releaseOld = Promise.withResolvers<void>();
		const close = McpServerConnection.prototype.close;
		const delayedClose = vi.spyOn(McpServerConnection.prototype, "close").mockImplementation(async function (
			this: McpServerConnection,
		) {
			await close.call(this);
			if ("url" in this.entry.config && this.entry.config.url === oldUrl) {
				oldClosing.resolve();
				await releaseOld.promise;
			}
		});
		try {
			let api: ExtensionAPI | undefined;
			const { harness, connected } = await setup(
				(pi) => {
					api = pi;
					pi.registerMcpServer("late", { url: oldUrl });
				},
				[],
				(entry) => ("url" in entry.config && entry.config.url === latestUrl ? Number.POSITIVE_INFINITY : 0),
			);
			if (!api) throw new Error("No extension API");
			const pi = api;
			await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__late__search"));

			pi.registerMcpServer("late", { url: "http://superseded.invalid" });
			await oldClosing.promise;
			pi.registerMcpServer("late", { url: latestUrl });
			await vi.waitFor(() =>
				expect(connected.map(({ config }) => config)).toEqual([{ url: oldUrl }, { url: latestUrl }]),
			);
			const [newPending] = pi.getPendingNamespaces();
			expect(newPending?.namespace.name).toBe("mcp__late");

			releaseOld.resolve();
			await setImmediate();
			expect(pi.getPendingNamespaces()).toEqual([newPending]);
		} finally {
			releaseOld.resolve();
			delayedClose.mockRestore();
		}
	});

	// "my_docs" shares the namespace of "my-docs" (#10239).
	it.each(["my-docs", "my_docs"])("prefers the mcp.json server over a registered %s", async (name) => {
		const configured: McpServerEntry = {
			name: "my-docs",
			config: { url: "http://config.invalid" },
			source: "mcp.json",
		};
		const { connected } = await setup(
			(pi) => {
				pi.registerMcpServer(name, { url: "http://plugin.invalid" });
			},
			[configured],
		);
		await vi.waitFor(() => expect(connected).toEqual([configured]));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(connected).toEqual([configured]);
	});

	it("rejects names another extension registered", async () => {
		const errors: string[] = [];
		await setup([
			(pi) => {
				pi.registerMcpServer("taken", { url: "http://x.invalid" });
				// Registering again replaces the extension's own registration.
				pi.registerMcpServer("taken", { url: "http://y.invalid" });
				pi.registerMcpServer("my-server", { url: "http://x.invalid" });
			},
			(pi) => {
				for (const name of ["taken", "my_server"]) {
					try {
						pi.registerMcpServer(name, { url: "http://z.invalid" });
					} catch (caught) {
						errors.push(String(caught));
					}
				}
			},
		]);
		expect(errors).toEqual([
			expect.stringMatching(/MCP server "taken" is already registered by extension/),
			// Names that differ only in - and _ share a namespace (#10239).
			'Error: MCP server "my_server" conflicts with registered server "my-server"',
		]);
	});

	it("reports registered servers when no extension connects them", async () => {
		const harness = await createMcpHarness({
			extensionFactories: [(pi) => pi.registerMcpServer("orphan", { url: "http://orphan.invalid" })],
		});
		const errors: string[] = [];
		await harness.session.bindExtensions({ onError: (error) => errors.push(error.error) });

		expect(errors).toEqual([expect.stringContaining('MCP server "orphan" is registered, but no loaded extension')]);
	});
});

describe("AgentSession MCP tools after resume and reload", () => {
	/**
	 * A deferred `docs` server that answers `initialize` after `initializeDelayMs`; `connected` counts
	 * its connections. `/reload` loads the extensions again.
	 */
	async function setup(
		sessionManager?: SessionManager,
		extensionFactories: ExtensionFactory[] = [],
		initializeDelayMs = 0,
		settings?: Partial<Settings>,
	) {
		const connected: string[] = [];
		const servers: McpServerEntry[] = [
			{ name: "docs", config: { url: "http://unused.invalid", exposure: "deferred" }, source: "test" },
		];
		const factories = [
			...extensionFactories,
			createToolSearchExtension(),
			createMcpExtension({
				loadConfig: () => ({ servers, errors: [] }),
				createTransport: (entry) => {
					connected.push(entry.name);
					const pair = createFakeServer([], { initializeDelayMs });
					return pair.client;
				},
			}),
		];
		let extensions = await createTestExtensionsResult(factories);
		const resourceLoader = {
			...createTestResourceLoader(),
			getExtensions: () => extensions,
			reload: async () => {
				extensions = await createTestExtensionsResult(factories);
			},
		};
		const harness = await createMcpHarness({ resourceLoader, sessionManager, settings });
		// `/reload` emits session_start only to bound extensions.
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		return { harness, connected };
	}

	async function loadDocsSearch(harness: Harness) {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("loaded"),
		]);
		await harness.session.prompt("load");
		expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search");
	}

	it("keeps -tool_search off until explicitly selected (PIF-362)", async () => {
		const { harness } = await setup(undefined, [], 0, { defaultTools: ["-tool_search"] });
		expect(harness.session.getActiveToolNames()).not.toContain("tool_search");
		harness.session.setActiveToolsByName(["tool_search"]);
		expect(harness.session.getActiveToolNames()).toEqual(["tool_search"]);
		expect(harness.session.getAllTools().find(({ name }) => name === "tool_search")?.deactivated).toBeUndefined();
	});

	it("reactivates a tool made direct again after an exposure change (PIF-362)", async () => {
		let api!: ExtensionAPI;
		const tool = {
			name: "mcp__other__lookup",
			label: "Lookup",
			description: "Lookup",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		};
		const { harness } = await setup(undefined, [
			(pi) => {
				api = pi;
				pi.on("session_start", () => pi.registerTool(tool));
			},
		]);
		const defer = () => {
			expect(api.getActiveTools()).toContain(tool.name);
			api.registerTool({ ...tool, exposure: "deferred" });
			api.setActiveTools(api.getActiveTools().filter((name) => name !== tool.name));
			expect(api.getActiveTools()).not.toContain(tool.name);
		};
		harness.setResponses([fauxAssistantMessage("direct"), fauxAssistantMessage("deferred")]);
		await harness.session.prompt("direct");
		defer();
		await harness.session.prompt("deferred");
		const resumed = await setup(harness.sessionManager, [
			(pi) => {
				pi.on("session_start", () => pi.registerTool(tool));
			},
		]);
		expect(resumed.harness.session.getActiveToolNames()).toContain(tool.name);
		api.registerTool({ ...tool, exposure: "hidden" });
		api.registerTool(tool);
		defer();
		await harness.session.reload();
		expect(api.getActiveTools()).toContain(tool.name);
	});

	it("respects a before_agent_start selection on the next prompt (PIF-362)", async () => {
		const { harness } = await setup(undefined, [
			(pi) => {
				pi.on("before_agent_start", (event) => {
					if (event.messageType === "user" && event.prompt === "off")
						event.systemPromptOptions.selectedTools = ["read"];
				});
			},
		]);
		harness.setResponses([fauxAssistantMessage("off"), fauxAssistantMessage("still off")]);
		await harness.session.prompt("off");
		await harness.session.prompt("again");
		expect(harness.session.getActiveToolNames()).toEqual(["read"]);
	});

	it("activates tool_search for a new server when the saved session never needed it (PIF-362)", async () => {
		const fresh = await createMcpHarness({ extensionFactories: [createToolSearchExtension()] });
		expect(fresh.session.getActiveToolNames()).not.toContain("tool_search");
		const hold = await fresh.session.acquireWorkingSession();
		await hold.release();
		const { harness } = await setup();
		harness.session.restoreWorkingSession(hold.state);
		expect(harness.session.getActiveToolNames()).not.toContain("tool_search");
		await harness.session.bindExtensions({});
		expect(harness.session.getActiveToolNames()).toContain("tool_search");
	});

	it("keeps tool_search off on reload and on the branch that removed it (PIF-362)", async () => {
		const { harness } = await setup();
		const { session } = harness;
		const blank = harness.sessionManager.appendCustomEntry("blank", {});
		harness.setResponses([fauxAssistantMessage("on"), fauxAssistantMessage("off")]);
		await session.prompt("on");
		const on = harness.sessionManager.getLeafId()!;
		const withoutSearch = session.getActiveToolNames().filter((name) => name !== "tool_search");
		session.setActiveToolsByName(withoutSearch);
		await session.prompt("off");
		expect(session.messages).toContainEqual(expect.objectContaining({ toolsRemoved: [{ name: "tool_search" }] }));
		await session.reload();
		expect(session.getActiveToolNames()).toEqual(withoutSearch);
		const resumed = await setup(harness.sessionManager);
		expect(resumed.harness.session.getActiveToolNames()).toEqual(withoutSearch);
		await resumed.harness.session.navigateTree(blank);
		resumed.harness.setResponses([fauxAssistantMessage("fresh branch")]);
		await resumed.harness.session.prompt("fresh");
		expect(resumed.harness.session.getActiveToolNames()).toContain("tool_search");
		await resumed.harness.session.navigateTree(on);
		expect(resumed.harness.session.getActiveToolNames()).toContain("tool_search");
	});

	it("declares tools tool_search loaded again on resume once their server connects", async () => {
		const first = await setup();
		await loadDocsSearch(first.harness);

		// The session restores its tools before the server connects again.
		const second = await setup(first.harness.sessionManager);
		await vi.waitFor(() => expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		second.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp__docs__search", { query: "again" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await second.harness.session.prompt("use it");

		expect(getMessageText(toolResult(second.harness, "mcp__docs__search"))).toBe("again guide\nagain faq");
		const removals = second.harness.session.messages.filter(
			(message) => message.role === "system" && (message.toolsRemoved ?? []).length > 0,
		);
		expect(removals).toEqual([]);
	});

	it.each([
		["drops", ["read"], false],
		["keeps", undefined, true],
	] as const)(
		"%s restored tools when an extension sets the loadout before they register",
		async (_, loadout, kept) => {
			const first = await setup();
			await loadDocsSearch(first.harness);

			// Like plan mode restoring its tools, or an extension adding one to the current loadout.
			const setLoadout: ExtensionFactory = (pi) => {
				pi.on("session_start", () => pi.setActiveTools(loadout ? [...loadout] : [...pi.getActiveTools(), "read"]));
			};
			const second = await setup(first.harness.sessionManager, [setLoadout]);
			await vi.waitFor(() =>
				expect(second.harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
			);

			expect(second.harness.session.getActiveToolNames().includes("mcp__docs__search")).toBe(kept);
		},
	);

	// Like extensions that register a loader tool and hide it at session_start: the restore or reload
	// activates the loader as a tool the branch never recorded, and the extension deactivates it again.
	const dropLoader: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: "loader",
			label: "loader",
			description: "Loads the extension's tools.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		});
		pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "loader")));
	};

	it("keeps restored tools when an extension deactivates only its own tool before they register", async () => {
		const first = await setup(undefined, [dropLoader]);
		await loadDocsSearch(first.harness);
		const second = await setup(first.harness.sessionManager, [dropLoader]);
		await vi.waitFor(() =>
			expect(second.harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
		);
		expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search");
		expect(second.harness.session.getActiveToolNames()).not.toContain("loader");
	});

	it.each([true, false])(
		"restores tools loaded by tool_search after /reload (self-deactivating loader: %s)",
		async (withLoader) => {
			const { harness, connected } = await setup(undefined, withLoader ? [dropLoader] : []);
			await loadDocsSearch(harness);
			await harness.session.reload();
			await vi.waitFor(() => expect(connected).toEqual(["docs", "docs"]));
			await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
			expect(harness.session.getAllTools().some((tool) => tool.name === "loader")).toBe(withLoader);
			expect(harness.session.getActiveToolNames()).not.toContain("loader");
		},
	);

	it("does not activate restored tools that register after the next prompt starts", async () => {
		const first = await setup();
		await loadDocsSearch(first.harness);

		// The first prompt does not wait for servers without direct tools.
		const second = await setup(first.harness.sessionManager, [], 200);
		second.harness.setResponses([fauxAssistantMessage("done")]);
		await second.harness.session.prompt("go");
		await vi.waitFor(() =>
			expect(second.harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
		);

		expect(second.harness.session.getActiveToolNames()).not.toContain("mcp__docs__search");
	});
});
