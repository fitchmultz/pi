import { readFileSync, rmSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { SystemMessage, ToolResultMessage } from "@earendil-works/pi-ai/compat";
import {
	createMcpToolName,
	type JsonRpcRequest,
	LATEST_PROTOCOL_VERSION,
	STATELESS_PROTOCOL_VERSION,
} from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import type { SessionManager } from "../../src/core/session-manager.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import type { CodemodeToolDetails } from "../../src/extensions/codemode/tool.ts";
import type { McpExposure, McpServerEntry } from "../../src/extensions/mcp/config.ts";
import { createMcpExtension, MCP_SERVERS_SECTION } from "../../src/extensions/mcp/index.ts";
import { McpServerConnection } from "../../src/extensions/mcp/runtime.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import { TOOL_SEARCH_DESCRIPTION } from "../../src/extensions/tool-search/tool.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import {
	createHarness,
	createTestUiContext,
	getAssistantTexts,
	getMessageText,
	type Harness,
	getToolResult as toolResult,
} from "./harness.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const SERVER_TOOLS = [
	{
		name: "search",
		description: "Search the docs.",
		inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		outputSchema: {
			type: "object",
			properties: { hits: { type: "array", items: { type: "string" } } },
			required: ["hits"],
		},
	},
	{
		name: "fail",
		description: "Always fails.",
		inputSchema: { type: "object", properties: {} },
		annotations: { title: "Fail", destructiveHint: true, readOnlyHint: false, idempotentHint: "yes" },
	},
	{ name: "shot", description: "Returns an image.", inputSchema: { type: "object", properties: {} } },
];

/**
 * Minimal MCP server over an in-memory transport. Records the tool calls it receives.
 * `initializeDelayMs` delays the answer to `initialize`; `Infinity` never answers.
 */
function createFakeServer(
	calls: string[],
	options: {
		listTools?: () => unknown[];
		ttlMs?: number;
		headerMismatch?: boolean;
		resources?: boolean;
		instructions?: string;
		initializeDelayMs?: number;
	} = {},
) {
	const { listTools = () => SERVER_TOOLS, resources = false, instructions, initializeDelayMs = 0 } = options;
	const pair = createInMemoryTransportPair();
	const respond = (request: JsonRpcRequest): unknown => {
		switch (request.method) {
			case "server/discover":
				return {
					supportedVersions: [STATELESS_PROTOCOL_VERSION],
					capabilities: { tools: {} },
					resultType: "complete",
					_meta: { "io.modelcontextprotocol/serverInfo": { name: "docs", version: "1.0.0" } },
				};
			case "initialize":
				return {
					protocolVersion: LATEST_PROTOCOL_VERSION,
					capabilities: { tools: {}, ...(resources ? { resources: {} } : {}) },
					serverInfo: { name: "docs", version: "1.0.0" },
					...(instructions ? { instructions } : {}),
				};
			case "tools/list":
				return options.ttlMs === undefined
					? { tools: listTools() }
					: { tools: listTools(), resultType: "complete", ttlMs: options.ttlMs, cacheScope: "private" };
			case "resources/list":
				return {
					resources: [
						{ uri: "docs://intro", name: "intro", mimeType: "text/markdown", _meta: { x: 1 } },
						// MCP App user interfaces are left out.
						{ uri: "ui://docs/viewer", name: "viewer", mimeType: "text/html;profile=mcp-app" },
					],
				};
			case "resources/templates/list":
				return {
					resourceTemplates: [
						{ uriTemplate: "docs://pages/{slug}", name: "page", icons: [{ src: "data:image/png;base64,AAAA" }] },
					],
				};
			case "resources/read": {
				const { uri } = request.params as { uri: string };
				calls.push(`read:${uri}`);
				return { contents: [{ uri, mimeType: "text/markdown", text: `# ${uri}` }] };
			}
			case "tools/call": {
				const params = request.params as { name: string; arguments?: { query?: string } };
				calls.push(`${params.name}:${JSON.stringify(params.arguments ?? {})}`);
				if (params.name === "search") {
					const hits = [`${params.arguments?.query} guide`, `${params.arguments?.query} faq`];
					return { content: [{ type: "text", text: hits.join("\n") }], structuredContent: { hits } };
				}
				if (params.name === "shot") {
					return { content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] };
				}
				return { content: [{ type: "text", text: "server exploded" }], isError: true };
			}
			default:
				return {};
		}
	};
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		if (request.method === "tools/call" && options.headerMismatch) {
			options.headerMismatch = false;
			void pair.server.send({ jsonrpc: "2.0", id: request.id, error: { code: -32020, message: "Header mismatch" } });
			return;
		}
		const send = () => void pair.server.send({ jsonrpc: "2.0", id: request.id, result: respond(request) });
		if (request.method !== "initialize" || initializeDelayMs === 0) queueMicrotask(send);
		else if (Number.isFinite(initializeDelayMs)) setTimeout(send, initializeDelayMs);
	});
	return pair;
}

describe("AgentSession MCP integration", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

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
		const harness = await createHarness({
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
						void pair.server.start();
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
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

	function declaredToolNames(harness: Harness): string[] {
		return harness.session.messages
			.filter((message): message is SystemMessage => message.role === "system")
			.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name));
	}

	/** A prompt section as the model currently has it: `mcp_servers` unless `name` says otherwise. */
	function serversSection(harness: Harness, name = MCP_SERVERS_SECTION): string | null | undefined {
		let section: string | null | undefined;
		for (const message of harness.session.messages) {
			if (message.role === "system" && message.sections && name in message.sections) {
				section = message.sections[name];
			}
		}
		return section;
	}

	function nestedToolNames(harness: Harness): string[] {
		return harness.session.getCallableToolNames();
	}

	it("keeps MCP tools when --tools names no MCP tool", async () => {
		for (const exposure of ["codemode", "deferred"] as const) {
			const { harness } = await setup(exposure, undefined, {
				allowedToolNames: ["read", "codemode"],
				resources: true,
			});
			expect(harness.session.getActiveToolNames()).toEqual(["read", "codemode"]);
			expect(nestedToolNames(harness)).toEqual(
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
			const harness = await createHarness({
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
			harnesses.push(harness);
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
		expect(nestedToolNames(harness)).toEqual([searchName, "mcp__docs__fail", "mcp__docs__shot"]);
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
		expect(nestedToolNames(harness)).toContain(searchName);

		const firstAssistant = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!firstAssistant) throw new Error("No assistant entry");
		await harness.session.navigateTree(firstAssistant.id);

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(nestedToolNames(harness)).toContain(searchName);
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
		expect(nestedToolNames(harness)).toContain(name);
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
		expect(nestedToolNames(harness)).not.toContain(name);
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
				exposure === "direct" ? harness.session.getActiveToolNames() : nestedToolNames(harness);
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
		const harness = await createHarness({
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
						void pair.server.start();
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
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
		expect(nestedToolNames(harness)).toEqual(["mcp__docs__search", "mcp__docs__shot"]);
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
		expect(description("tool_search")).toBe(TOOL_SEARCH_DESCRIPTION);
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
		expect(nestedToolNames(harness)).toContain("mcp__docs__search");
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
		expect(nestedToolNames(harness)).toContain("mcp__docs__search");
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

	it("activates another extension's codemode tool when it reaches other tools", async () => {
		const otherExec: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "codemode",
				label: "codemode",
				description: "Another extension's codemode tool.",
				parameters: Type.Object({}),
				defaultActive: false,
				reachesTools: () => "all",
				execute: async () => ({ content: [], details: undefined }),
			});
		};
		const { harness } = await setup("codemode", undefined, { extensionFactories: [otherExec] });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
	});

	it("does not activate another extension's tool named codemode", async () => {
		// Registered first, so it wins over the codemode extension's codemode.
		const otherExec: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "codemode",
				label: "codemode",
				description: "Another extension's codemode tool.",
				parameters: Type.Object({}),
				defaultActive: false,
				execute: async () => ({ content: [], details: undefined }),
			});
		};
		const { harness } = await setup("codemode", undefined, { extensionFactories: [otherExec] });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual([]);
	});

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
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [] }),
					createTransport: () => {
						if (failWith !== undefined) throw new Error(failWith);
						const pair = createFakeServer(calls, { initializeDelayMs, instructions });
						void pair.server.start();
						return pair.client;
					},
					...(startupWaitMs === undefined ? {} : { startupWaitMs }),
				}),
			],
		});
		harnesses.push(harness);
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

	it("keeps the codemode description unchanged when the server connects", async () => {
		const { harness } = await setupSlow({}, 20);
		const description = () => harness.session.agent.state.tools.find((tool) => tool.name === "codemode")?.description;
		const before = description();
		expect(before).toBeDefined();
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search"));
		expect(description()).toBe(before);
	});

	it("defers reconnectable MCP tool publication while saving and publishes after release", async () => {
		const { harness } = await setupSlow({}, 60);
		const slowPending = harness.session.resourceLoader.getExtensions().runtime.pendingNamespaces.get("mcp__slow");
		expect(slowPending).toBeDefined();
		let readySettled = false;
		void slowPending!.ready.then(() => {
			readySettled = true;
		});
		const controller = new AbortController();
		const hold = await harness.session.acquireWorkingSession({ signal: controller.signal });
		expect(hold.sleepReady).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(harness.session.getCallableToolNames()).not.toContain("mcp__slow__search");
		expect(readySettled).toBe(false);
		expect(hold.invalidated.aborted).toBe(false);
		controller.abort();
		await slowPending!.ready;
		expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search");
	});

	it("lists a server as connecting before it connects and appends its summary with the next prompt", async () => {
		const { harness } = await setupSlow({ instructions: "Slow docs.\nMore." }, 30);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

		await harness.session.prompt("first");
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search"));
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
		expect(systemMessages[1].sections).toEqual({
			codemode: expect.stringContaining("\n- mcp__slow: Slow docs.\n"),
		});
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
		expect((result.details as unknown as CodemodeToolDetails).calls).toMatchObject([
			{ name: "mcp__slow__search", status: "ok" },
		]);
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
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers, errors: [] }),
					createTransport: (entry) => {
						const pair = createFakeServer(calls, {
							initializeDelayMs: entry.name === "slow" ? Number.POSITIVE_INFINITY : 0,
						});
						void pair.server.start();
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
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
		const parsed = JSON.parse(text.split("\n").at(-1) ?? "");
		expect(parsed.docs).toContain("mcp__docs__search");
		expect(parsed.scoped).toEqual([]);
		expect(parsed.viaTool).toEqual([]);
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
		const finished = vi.fn();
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

	it("does not let codemode call itself or inactive direct tools", async () => {
		const { harness } = await setup("direct");
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");
		harness.session.setActiveToolsByName(["codemode", "mcp__docs__search"]);

		expect(nestedToolNames(harness)).toEqual(["mcp__docs__search"]);
	});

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
		// The description does not depend on the connected servers.
		const toolSearch = harness.session.agent.state.tools.find((tool) => tool.name === "tool_search");
		expect(toolSearch?.description).toBe(TOOL_SEARCH_DESCRIPTION);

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
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/** `configured` are the mcp.json servers; `plugins` register servers through the extension API. */
	async function setup(
		plugins: ExtensionFactory | ExtensionFactory[],
		configured: McpServerEntry[] = [],
		initializeDelayMs?: (entry: McpServerEntry) => number,
	) {
		const connected: McpServerEntry[] = [];
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				...(Array.isArray(plugins) ? plugins : [plugins]),
				createCodemodeExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: configured, errors: [] }),
					createTransport: (entry) => {
						connected.push(entry);
						const pair = createFakeServer([], { initializeDelayMs: initializeDelayMs?.(entry) });
						void pair.server.start();
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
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
		const harness = await createHarness({
			extensionFactories: [(pi) => pi.registerMcpServer("orphan", { url: "http://orphan.invalid" })],
		});
		harnesses.push(harness);
		const errors: string[] = [];
		await harness.session.bindExtensions({ onError: (error) => errors.push(error.error) });

		expect(errors).toEqual([expect.stringContaining('MCP server "orphan" is registered, but no loaded extension')]);
	});
});

describe("AgentSession MCP tools after resume and reload", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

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
					void pair.server.start();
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
		const harness = await createHarness({ resourceLoader, sessionManager, settings });
		harnesses.push(harness);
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
		const fresh = await createHarness({ extensionFactories: [createToolSearchExtension()] });
		harnesses.push(fresh);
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

	it("keeps tools tool_search loaded after /reload when an extension deactivates only its own tool", async () => {
		const { harness, connected } = await setup(undefined, [dropLoader]);
		await loadDocsSearch(harness);
		await harness.session.reload();
		await vi.waitFor(() => expect(connected).toEqual(["docs", "docs"]));
		await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		expect(harness.session.getActiveToolNames()).not.toContain("loader");
	});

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

	it("declares tools tool_search loaded again after /reload", async () => {
		const { harness, connected } = await setup();
		await loadDocsSearch(harness);

		await harness.session.reload();

		await vi.waitFor(() => expect(connected).toEqual(["docs", "docs"]));
		await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
	});
});
