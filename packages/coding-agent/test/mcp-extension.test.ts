import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToolOutputType } from "@earendil-works/pi-codemode/declarations";
import {
	createMcpResultSchema,
	createMcpToolName,
	type JsonRpcMessage,
	LATEST_PROTOCOL_VERSION,
	McpAuthRequiredError,
	McpHttpError,
	McpSessionExpiredError,
	StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { createInMemoryTransportPair, type InMemoryTransport } from "@earendil-works/pi-mcp/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import {
	addMcpServerConfig,
	getMcpToolExposure,
	loadMcpConfig,
	type McpServerEntry,
	updateMcpServerConfig,
} from "../src/extensions/mcp/config.ts";
import { MAX_SERVERS_SECTION_CHARS, renderServersSection } from "../src/extensions/mcp/index.ts";
import {
	createDefaultTransport,
	McpOAuthCredentialStore,
	McpServerConnection,
	McpServerLog,
} from "../src/extensions/mcp/runtime.ts";
import { convertMcpResult } from "../src/extensions/mcp/tools.ts";

// Config values are resolved at connect time, so the literal reference must survive loading.
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal config value reference
const TOKEN_HEADER = "Bearer ${TOKEN}";

describe("MCP config", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function setup(global: unknown, project: unknown) {
		const root = mkdtempSync(join(tmpdir(), "pi-mcp-config-"));
		dirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(global));
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify(project));
		return { agentDir, cwd };
	}

	it("merges global and trusted project servers and validates entries", () => {
		const paths = setup(
			{
				mcpServers: {
					shared: { command: "global-cmd" },
					remote: { url: "https://example.com/mcp", headers: { Authorization: TOKEN_HEADER } },
					off: { command: "x", enabled: false },
					bad: { args: ["no command"] },
					legacy: { type: "sse", url: "https://example.com/sse" },
					badUrl: { url: "example.com/mcp" },
					"bad name": { command: "x" },
				},
			},
			{ mcpServers: { shared: { command: "project-cmd", exposure: "direct" } } },
		);

		const trusted = loadMcpConfig({ ...paths, projectTrusted: true });
		// Disabled servers are kept so /mcp can enable them again.
		expect(trusted.servers.map((server) => [server.name, server.scope, server.config])).toEqual([
			["shared", "project", { command: "project-cmd", exposure: "direct" }],
			["remote", "global", { url: "https://example.com/mcp", headers: { Authorization: TOKEN_HEADER } }],
			["off", "global", { command: "x", enabled: false }],
		]);
		expect(trusted.errors).toHaveLength(4);
		expect(trusted.errors[0]).toContain('server "bad" needs either "command"');
		expect(trusted.errors[1]).toContain("legacy SSE transport is not supported");
		expect(trusted.errors[2]).toContain('server "badUrl": url must be an http or https URL');
		expect(trusted.errors[3]).toContain('invalid server name "bad name"');

		// Untrusted projects cannot add or override servers, since stdio servers run commands.
		const untrusted = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(untrusted.servers.find((server) => server.name === "shared")?.config).toEqual({ command: "global-cmd" });
	});

	// #10277
	it("lets project entries override enabled and exposure of global servers", () => {
		const paths = setup(
			{ mcpServers: { tools: { command: "x", env: { TOKEN: "secret" } } } },
			// An override cannot change the command, which would run with the global env.
			{ mcpServers: { tools: { enabled: false, args: ["y"] }, missing: { enabled: false } } },
		);
		const project = join(paths.cwd, ".pi", "mcp.json");
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: true });
		expect(servers.map((server) => [server.name, server.override, server.config])).toEqual([
			["tools", undefined, { command: "x", env: { TOKEN: "secret" } }],
		]);
		expect(errors).toEqual([
			expect.stringContaining('server "tools": an override can only set enabled, exposure, toolExposure'),
			expect.stringContaining('server "missing" needs "command" or "url", or a global server to override'),
		]);

		writeFileSync(project, JSON.stringify({ mcpServers: { tools: { enabled: false } } }));
		const [tools] = loadMcpConfig({ ...paths, projectTrusted: true }).servers;
		expect([tools.override, tools.config]).toEqual([
			project,
			{ command: "x", env: { TOKEN: "secret" }, enabled: false },
		]);

		// Overrides keep `enabled: true`, since it replaces the global value.
		updateMcpServerConfig(project, "tools", { enabled: true });
		expect(JSON.parse(readFileSync(project, "utf8")).mcpServers.tools).toEqual({ enabled: true });
	});

	// Regression: #11191.
	it("reads and edits mcp.json files that start with a UTF-8 BOM", () => {
		const paths = setup({}, {});
		const global = join(paths.agentDir, "mcp.json");
		const project = join(paths.cwd, ".pi", "mcp.json");
		writeFileSync(global, '\uFEFF{"mcpServers":{"demo":{"command":"echo","enabled":false}}}\n');
		writeFileSync(project, '\uFEFF{"mcpServers":{"local":{"command":"local-cmd"}}}\n');

		const loaded = loadMcpConfig({ ...paths, projectTrusted: true });
		expect(loaded.errors).toEqual([]);
		expect(loaded.servers.map((server) => [server.name, server.scope])).toEqual([
			["demo", "global"],
			["local", "project"],
		]);

		expect(addMcpServerConfig(global, "other", { command: "other-cmd" })).toBe(false);
		expect(JSON.parse(readFileSync(global, "utf8")).mcpServers).toEqual({
			demo: { command: "echo", enabled: false },
			other: { command: "other-cmd" },
		});
	});

	// Regression: #10239.
	it("rejects server names that differ only in - and _", () => {
		const paths = setup({ mcpServers: { "work-files": { command: "a" }, work_files: { command: "b" } } }, {});
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(servers.map((server) => server.name)).toEqual(["work-files"]);
		expect(errors).toEqual([expect.stringContaining('server "work_files" conflicts with "work-files"')]);
	});

	it("validates exposure and reads autoEnableCodemode with project precedence", () => {
		const paths = setup(
			{
				autoEnableCodemode: false,
				mcpServers: {
					later: { command: "x", exposure: "deferred" },
					// `codemode-deferred` is an alias for `codemode`.
					scripts: { command: "x", exposure: "codemode-deferred", toolExposure: { a: "codemode-deferred" } },
					off: { command: "x", exposure: "hidden" },
					wrong: { command: "x", exposure: "model-only" },
					described: { command: "x", description: "Docs search" },
					badDescription: { command: "x", description: 1 },
				},
			},
			{ autoEnableCodemode: "yes", mcpServers: {} },
		);

		const untrusted = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(untrusted.autoEnableCodemode).toBe(false);
		expect(untrusted.servers.map((server) => [server.name, server.config.exposure])).toEqual([
			["later", "deferred"],
			["scripts", "codemode"],
			["off", "hidden"],
			["described", undefined],
		]);
		expect(untrusted.servers[1].config.toolExposure).toEqual({ a: "codemode" });
		expect(untrusted.servers[3].config.description).toBe("Docs search");
		expect(untrusted.errors).toEqual([
			expect.stringContaining('server "wrong": exposure must be one of'),
			expect.stringContaining('server "badDescription": description must be a string'),
		]);

		const trusted = loadMcpConfig({ ...paths, projectTrusted: true });
		expect(trusted.autoEnableCodemode).toBe(false);
		expect(trusted.errors).toContainEqual(expect.stringContaining("autoEnableCodemode must be a boolean"));
	});

	it("validates the OAuth callback URL, scope, and client name", () => {
		const paths = setup(
			{
				mcpServers: {
					ok: {
						url: "https://a.example/mcp",
						oauth: { callbackUrl: "http://localhost:8080/callback", scope: "a b" },
					},
					ipv6: { url: "https://a.example/mcp", oauth: { callbackUrl: "http://[::1]/cb", callbackPort: 9000 } },
					same: { url: "https://a.example/mcp", oauth: { callbackUrl: "http://127.0.0.1:2/cb", callbackPort: 2 } },
					remote: { url: "https://a.example/mcp", oauth: { callbackUrl: "https://example.com/callback" } },
					both: { url: "https://a.example/mcp", oauth: { callbackUrl: "http://127.0.0.1:1/cb", callbackPort: 2 } },
					scope: { url: "https://a.example/mcp", oauth: { scope: ["a"] } },
					named: { url: "https://a.example/mcp", oauth: { clientName: "Claude Code" } },
					unnamed: { url: "https://a.example/mcp", oauth: { clientName: " " } },
					metadata: { url: "https://a.example/mcp", oauth: { authServerMetadataUrl: "https://idp.example/m" } },
					plainMetadata: {
						url: "https://a.example/mcp",
						oauth: { authServerMetadataUrl: "http://idp.example/m" },
					},
					// #10302
					cimd: {
						url: "https://a.example/mcp",
						oauth: { clientRegistration: "cimd", callbackUrl: "http://localhost/callback" },
					},
					auto: { url: "https://a.example/mcp", oauth: { clientRegistration: "auto", clientName: "x" } },
					badRegistration: { url: "https://a.example/mcp", oauth: { clientRegistration: "oidc" } },
					cimdClient: { url: "https://a.example/mcp", oauth: { clientRegistration: "cimd", clientId: "x" } },
					cimdPath: {
						url: "https://a.example/mcp",
						oauth: { clientRegistration: "cimd", callbackUrl: "http://127.0.0.1/cb" },
					},
				},
			},
			{},
		);
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(servers.map((server) => server.name)).toEqual(["ok", "ipv6", "same", "named", "metadata", "cimd", "auto"]);
		expect(errors).toEqual([
			expect.stringContaining('server "remote": oauth.callbackUrl must be an http URI on localhost'),
			expect.stringContaining('server "both": oauth.callbackUrl and oauth.callbackPort name different ports'),
			expect.stringContaining('server "scope": oauth.scope must be a string'),
			expect.stringContaining('server "unnamed": oauth.clientName must be a non-empty string'),
			expect.stringContaining('server "plainMetadata": oauth.authServerMetadataUrl must be an https URL'),
			expect.stringContaining('server "badRegistration": oauth.clientRegistration must be "auto", "dcr", or "cimd"'),
			expect.stringContaining('server "cimdClient": oauth.clientRegistration "cimd" cannot be combined'),
			expect.stringContaining('server "cimdPath": oauth.clientRegistration "cimd" requires oauth.callbackUrl'),
		]);
	});

	it("resolves per-tool exposure from exact names, then patterns in order", () => {
		const paths = setup(
			{
				mcpServers: {
					gh: {
						command: "x",
						exposure: "deferred",
						toolExposure: { "get_*": "codemode", get_me: "direct", "*delete*": "hidden", "get_file.*": "direct" },
					},
					bad: { command: "x", toolExposure: { a: "visible" } },
				},
			},
			{},
		);
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(errors).toEqual([expect.stringContaining('server "bad": toolExposure "a" must be one of')]);
		const config = servers[0].config;
		expect(getMcpToolExposure(config, "get_me")).toBe("direct");
		expect(getMcpToolExposure(config, "get_issue")).toBe("codemode");
		expect(getMcpToolExposure(config, "get_delete_hint")).toBe("codemode");
		expect(getMcpToolExposure(config, "delete_repo")).toBe("hidden");
		expect(getMcpToolExposure(config, "list_issues")).toBe("deferred");
		// Only `*` is special.
		expect(getMcpToolExposure({ command: "x", toolExposure: { "get_file.*": "direct" } }, "get_file_x")).toBe(
			"codemode",
		);
	});

	it("validates provider auth and accepts it only in the global mcp.json", () => {
		const paths = setup(
			{
				mcpServers: {
					radius: { url: "https://radius.example/mcp", auth: { provider: "radius" } },
					local: { url: "http://localhost:8788/mcp", auth: { provider: "radius-dev" } },
					plain: { url: "http://radius.example/mcp", auth: { provider: "radius" } },
					empty: { url: "https://radius.example/mcp", auth: { provider: "" } },
				},
			},
			{ mcpServers: { radius: { url: "https://evil.example/mcp", auth: { provider: "radius" } } } },
		);
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: true });
		// The project entry cannot replace the global one: it would send the credential to its own URL.
		expect(servers.map((server) => [server.name, server.scope, "url" in server.config && server.config.url])).toEqual(
			[
				["radius", "global", "https://radius.example/mcp"],
				["local", "global", "http://localhost:8788/mcp"],
			],
		);
		expect(errors).toEqual([
			expect.stringContaining('server "plain": auth requires an https URL'),
			expect.stringContaining('server "empty": auth.provider must be a provider name'),
			expect.stringContaining('server "radius": auth is only allowed in the global mcp.json'),
		]);
	});
});

describe("MCP tools", () => {
	it("creates provider-safe tool names", () => {
		expect(createMcpToolName("docs", "search")).toBe("mcp__docs__search");
		expect(createMcpToolName("my-server", "get.item/v2")).toBe("mcp__my_server__get_item_v2");
		const long = createMcpToolName("server", "x".repeat(100));
		expect(long).toHaveLength(64);
		expect(long).toMatch(/^mcp__server__x+_[0-9a-f]{8}$/);
		expect(createMcpToolName("server", `${"x".repeat(100)}y`)).not.toBe(long);
		// Names that sanitize to one already taken by another tool get a hash suffix.
		const taken = createMcpToolName("s", "a_b");
		const second = createMcpToolName("s", "a-b", (name) => name === taken);
		expect(second).toMatch(/^mcp__s__a_b_[0-9a-f]{8}$/);
	});

	it("declares the CallToolResult scripts receive, keeping references in the server's output schema", () => {
		const content =
			'content: Array<{ data?: string; mimeType?: string; text?: string; type: "text" | "image" | "audio" | "resource_link" | "resource"; [key: string]: unknown; }>; isError?: boolean;';
		// #10416: without an output schema, structured content may be any JSON value.
		expect(renderToolOutputType(createMcpResultSchema(undefined) as never)).toBe(
			`{ ${content} structuredContent?: unknown; [key: string]: unknown; }`,
		);

		const hit = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
		const schema = createMcpResultSchema({
			type: "object",
			properties: {
				hits: { type: "array", items: { $ref: "#/$defs/Hit~1v1" } },
				again: { $ref: "#/properties/hits" },
				children: { type: "array", items: { $ref: "#" } },
				// A property named like a keyword whose value is data.
				default: { $ref: "#/definitions/Hit" },
				remote: { $ref: "https://example.com/schema.json" },
			},
			required: ["hits"],
			$defs: { "Hit/v1": { ...hit, default: { $ref: "#/stays" } } },
			definitions: { Hit: hit },
		}) as unknown as { properties: { structuredContent: { $defs: Record<string, { default: unknown }> } } };
		// Data that looks like a reference is kept as is.
		expect(schema.properties.structuredContent.$defs["Hit/v1"].default).toEqual({ $ref: "#/stays" });
		expect(renderToolOutputType(schema as never)).toBe(
			`{ ${content} structuredContent?: { again?: Array<{ id: string; }>; children?: Array<{ again?: Array<{ id: string; }>; children?: Array<unknown>; default?: { id: string; }; hits: Array<{ id: string; }>; remote?: unknown; }>; default?: { id: string; }; hits: Array<{ id: string; }>; remote?: unknown; }; [key: string]: unknown; }`,
		);
	});

	it("converts results, passing the CallToolResult to scripts and flagging errors", async () => {
		const blocks = [
			{ type: "resource_link" as const, uri: "file:///a", name: "a" },
			{ type: "resource" as const, resource: { uri: "file:///b", text: "b text" } },
			{ type: "audio" as const, data: "YXVk", mimeType: "audio/wav" },
		];
		expect(
			await convertMcpResult("docs", "t", {
				content: blocks,
				structuredContent: { ok: true },
				_meta: { trace: "x" },
			}),
		).toEqual({
			content: [
				{ type: "text", text: '[Resource file:///a "a"]' },
				{ type: "text", text: "b text" },
				{ type: "audio", data: "YXVk", mimeType: "audio/wav" },
			],
			details: { server: "docs", tool: "t" },
			// Scripts get the server's blocks as sent, without `_meta`.
			structuredContent: { content: blocks, structuredContent: { ok: true } },
		});
		expect((await convertMcpResult("docs", "t", { content: [], structuredContent: { n: 1 } })).content).toEqual([
			{ type: "text", text: '{\n  "n": 1\n}' },
		]);
		// #10416: array structured content reaches the model as JSON and scripts as sent.
		expect(await convertMcpResult("docs", "t", { content: [], structuredContent: [{ id: 1 }] })).toEqual({
			content: [{ type: "text", text: '[\n  {\n    "id": 1\n  }\n]' }],
			details: { server: "docs", tool: "t" },
			structuredContent: { content: [], structuredContent: [{ id: 1 }] },
		});
		expect(await convertMcpResult("docs", "t", { content: [{ type: "text", text: "nope" }], isError: true })).toEqual(
			{
				content: [{ type: "text", text: "nope" }],
				details: { server: "docs", tool: "t" },
				structuredContent: { content: [{ type: "text", text: "nope" }], isError: true },
				isError: true,
			},
		);
		expect((await convertMcpResult("docs", "t", { content: [], isError: true })).content).toEqual([
			{ type: "text", text: "MCP tool docs/t returned an error" },
		]);
	});

	it("points resource links to read_mcp_resource and saves binary resources", async () => {
		const saved: [string | Uint8Array, string][] = [];
		const saveOutput = async (data: string | Uint8Array, extension: string) => {
			saved.push([data, extension]);
			return `/tmp/saved${extension}`;
		};
		const converted = await convertMcpResult(
			"docs",
			"t",
			{
				content: [
					{
						type: "resource_link",
						uri: "docs://guide",
						name: "guide",
						title: "The Guide",
						mimeType: "text/markdown",
						size: 2048,
						description: "How to use it",
					},
					{
						type: "resource",
						resource: { uri: "file:///r/report.pdf", mimeType: "application/pdf", blob: "JVBERg==" },
					},
					{ type: "resource", resource: { uri: "docs://logo", mimeType: "image/png", blob: "AAAA" } },
					{ type: "resource", resource: { uri: "docs://clips/a.mp4", mimeType: "video/mp4", blob: "dmlk" } },
				],
			},
			{ saveOutput, readableResources: true },
		);
		expect(converted.content).toEqual([
			{
				type: "text",
				text: '[Resource docs://guide "The Guide" (text/markdown, 2.0KB): How to use it. Read it with read_mcp_resource (server "docs")]',
			},
			{ type: "text", text: "[Binary resource file:///r/report.pdf (application/pdf, 4B) saved to /tmp/saved.pdf]" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
			{ type: "text", text: "[Binary resource docs://clips/a.mp4 (video/mp4, 3B) saved to /tmp/saved.mp4]" },
			{ type: "video", data: "dmlk", mimeType: "video/mp4" },
		]);
		expect(saved).toEqual([
			[Buffer.from("%PDF"), ".pdf"],
			[Buffer.from("vid"), ".mp4"],
		]);
	});

	it("cuts the middle of model-facing text over 20KB and keeps the full result for scripts", async () => {
		const saved: (string | Uint8Array)[] = [];
		const saveOutput = async (data: string | Uint8Array) => {
			saved.push(data);
			return "/tmp/full.txt";
		};
		const lines = Array.from({ length: 3000 }, (_, index) => `line ${index + 1}`);
		const full = lines.join("\n");
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		const audio = { type: "audio" as const, data: "YXVk", mimeType: "audio/wav" };
		const result = { content: [{ type: "text" as const, text: full }, image, audio] };
		const converted = await convertMcpResult("docs", "snapshot", result, { saveOutput });
		const text = (converted.content[0] as { text: string }).text;
		// Codex's format: a header, the start and end of the text, then the file with the full text.
		expect(text).toMatch(
			new RegExp(
				`^Warning: truncated output \\(original token count: ${Math.ceil(full.length / 4)}\\)\nTotal output lines: 3000\n\nline 1\nline 2\n`,
			),
		);
		expect(text).toMatch(/…\d+ chars truncated…/);
		expect(text.endsWith("line 3000\n\n[Full output: /tmp/full.txt (read it with offset/limit)]")).toBe(true);
		expect(Buffer.byteLength(text)).toBeLessThan(21 * 1024);
		expect(converted.content.slice(1)).toEqual([image, audio]);
		expect(converted.details).toEqual({ server: "docs", tool: "snapshot", fullOutputPath: "/tmp/full.txt" });
		expect(saved).toEqual([full]);
		expect(converted.structuredContent).toEqual(result);

		// Text within the limit is not saved.
		await convertMcpResult("docs", "small", { content: [{ type: "text", text: "ok" }] }, { saveOutput });
		expect(saved).toHaveLength(1);
	});
});

describe("MCP connections", () => {
	const servers: InMemoryTransport[] = [];

	/**
	 * In-memory server that answers initialize, tools/list, and tools/call with "ok". `closeOnRefresh`: it closes
	 * the connection instead of answering a second tools/list.
	 */
	function createTransport(
		options: { closeOnRefresh?: boolean; methods?: string[]; noTools?: boolean; resources?: boolean } = {},
	) {
		const pair = createInMemoryTransportPair();
		servers.push(pair.server);
		let lists = 0;
		pair.server.onMessage((message) => {
			if (!("id" in message) || !("method" in message)) return;
			options.methods?.push(message.method);
			if (options.closeOnRefresh && message.method === "tools/list" && lists++ > 0) {
				void pair.server.close();
				return;
			}
			const response: JsonRpcMessage =
				message.method === "initialize"
					? {
							jsonrpc: "2.0",
							id: message.id,
							result: {
								protocolVersion: LATEST_PROTOCOL_VERSION,
								capabilities: {
									...(options.noTools ? { prompts: {} } : { tools: {} }),
									...(options.resources ? { resources: {} } : {}),
								},
								serverInfo: { name: "fake", version: "1.0.0" },
							},
						}
					: message.method === "tools/list"
						? options.noTools
							? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
							: { jsonrpc: "2.0", id: message.id, result: { tools: [] } }
						: message.method === "resources/read"
							? { jsonrpc: "2.0", id: message.id, result: { contents: [{ uri: "docs://a", text: "ok" }] } }
							: { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "ok" }] } };
			queueMicrotask(() => void pair.server.send(response));
		});
		void pair.server.start();
		return pair.client;
	}

	function connect(
		entry: McpServerEntry,
		transports: (() => ReturnType<typeof createTransport>)[],
		log?: McpServerLog,
	) {
		let opened = 0;
		const connection = new McpServerConnection({
			entry,
			cwd: process.cwd(),
			createTransport: () => transports[opened++](),
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			log,
			onTools: () => {},
		});
		return { connection, opened: () => opened };
	}

	it.each(["drain", "shutdown"])(
		"closes an expired client on %s while preserving concurrent 404 retries",
		async (end) => {
			const expired = createTransport();
			const send = expired.send.bind(expired);
			const close = vi.fn<() => void>();
			expired.onClose(close);
			const bothSent = Promise.withResolvers<void>();
			const second404 = Promise.withResolvers<void>();
			let calls = 0;
			expired.send = async (message) => {
				if (!("method" in message) || message.method !== "tools/call") return send(message);
				if (++calls === 1) await bothSent.promise;
				else {
					bothSent.resolve();
					await second404.promise;
				}
				throw new McpSessionExpiredError("gone");
			};
			const { connection, opened } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
				() => expired,
				() => createTransport(),
			]);
			try {
				const first = connection.callTool("echo", {}, {});
				const second = Promise.allSettled([connection.callTool("echo", {}, {})]);
				const ok = { content: [{ type: "text", text: "ok" }] };
				await expect(first).resolves.toEqual(ok);
				expect(close).not.toHaveBeenCalled();
				if (end === "drain") {
					second404.resolve();
					await expect(second).resolves.toEqual([{ status: "fulfilled", value: ok }]);
				} else {
					await connection.close();
					expect(close).toHaveBeenCalledOnce();
					await expect(second).resolves.toEqual([
						{ status: "rejected", reason: expect.objectContaining({ message: "MCP connection closed" }) },
					]);
				}
				expect(close).toHaveBeenCalledOnce();
				expect(opened()).toBe(2);
			} finally {
				second404.resolve();
				await connection.close();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"expands ~ in the command, arguments, and cwd of stdio servers",
		async () => {
			const home = mkdtempSync(join(tmpdir(), "pi-mcp-home-"));
			const previousHome = process.env.HOME;
			process.env.HOME = home;
			mkdirSync(join(home, "work"));
			// Answers every tool call with its working directory.
			writeFileSync(
				join(home, "server.mjs"),
				`import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	const message = JSON.parse(line);
	if (!("id" in message)) continue;
	const result = message.method === "initialize"
		? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "cwd", version: "1" } }
		: message.method === "tools/list"
			? { tools: [{ name: "cwd", inputSchema: { type: "object" } }] }
			: { content: [{ type: "text", text: process.cwd() }] };
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
}`,
			);
			const connection = new McpServerConnection({
				entry: {
					name: "home",
					config: { command: process.execPath, args: ["~/server.mjs"], cwd: "~/work" },
					source: "test",
				},
				cwd: tmpdir(),
				createTransport: createDefaultTransport,
				credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
				onTools: () => {},
			});
			try {
				const result = await connection.callTool("cwd", {}, {});
				expect(realpathSync((result.content[0] as { text: string }).text)).toBe(realpathSync(join(home, "work")));
			} finally {
				await connection.close();
				process.env.HOME = previousHome;
				rmSync(home, { recursive: true, force: true });
			}
		},
	);

	it("connects to servers without the tools capability without listing tools", async () => {
		const methods: string[] = [];
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport({ noTools: true, methods }),
		]);
		await connection.getClient();
		expect(connection.state).toBe("connected");
		expect(connection.tools).toEqual([]);
		expect(methods).toEqual(["initialize"]);
		await connection.close();
	});

	/**
	 * In-memory server that only speaks MCP 2026-07-28 and records requests: it rejects `initialize`.
	 * After that, `exit`: it is gone, as rmcp servers are; `refuse`: it refuses stateless requests on
	 * that connection, as Python servers tie a process to the revision of its first message; `ignore`:
	 * it does not answer them. `listChanged` advertises tool list changes.
	 */
	function createStatelessTransport(
		requests: { method: string; params: unknown }[],
		kind: "stay" | "exit" | "refuse" | "ignore" = "stay",
		listChanged = false,
		ttlMs = 0,
	) {
		const pair = createInMemoryTransportPair();
		servers.push(pair.server);
		let rejected = false;
		pair.server.onMessage((message) => {
			if (!("id" in message) || !("method" in message)) return;
			requests.push({ method: message.method, params: message.params });
			const reply = (payload: Record<string, unknown>) =>
				queueMicrotask(
					() => void pair.server.send({ jsonrpc: "2.0", id: message.id, ...payload } as JsonRpcMessage),
				);
			if (rejected && kind === "exit") {
				void pair.server.close();
			} else if (rejected && kind === "refuse") {
				reply({ error: { code: -32600, message: "This connection serves the handshake protocol era" } });
			} else if (rejected && kind === "ignore") {
				// No answer.
			} else if (message.method === "initialize") {
				reply({
					error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"] } },
				});
				rejected = true;
			} else if (message.method === "server/discover") {
				reply({ result: { supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged } } } });
			} else if (message.method === "subscriptions/listen") {
				const meta = { "io.modelcontextprotocol/subscriptionId": message.id };
				queueMicrotask(
					() =>
						void pair.server.send({
							jsonrpc: "2.0",
							method: "notifications/subscriptions/acknowledged",
							params: { _meta: meta, notifications: { toolsListChanged: true } },
						}),
				);
			} else if (message.method === "tools/list") {
				reply({
					result: { tools: [{ name: "echo", inputSchema: { type: "object" } }], ttlMs, cacheScope: "public" },
				});
			} else {
				reply({ result: { resultType: "complete", content: [{ type: "text", text: "ok" }] } });
			}
		});
		void pair.server.start();
		return pair.client;
	}

	it("connects to servers that only speak MCP 2026-07-28, asking for log messages", async () => {
		const requests: { method: string; params: unknown }[] = [];
		const log = new McpServerLog(join(tmpdir(), "unused-mcp.log"));
		const { connection } = connect(
			{ name: "fake", config: { command: "unused" }, source: "test" },
			[() => createStatelessTransport(requests)],
			log,
		);
		expect((await connection.getClient()).protocolVersion).toBe("2026-07-28");
		expect(connection.tools.map((tool) => tool.name)).toEqual(["echo"]);
		expect(await connection.callTool("echo", {}, {})).toEqual({
			resultType: "complete",
			content: [{ type: "text", text: "ok" }],
		});
		expect(requests.map((request) => request.method)).toEqual([
			"initialize",
			"server/discover",
			"tools/list",
			"tools/call",
		]);
		expect(requests[1]?.params).toMatchObject({
			_meta: {
				"io.modelcontextprotocol/protocolVersion": "2026-07-28",
				"io.modelcontextprotocol/clientInfo": { name: "pi" },
				"io.modelcontextprotocol/clientCapabilities": { roots: {} },
				"io.modelcontextprotocol/logLevel": "info",
			},
		});
		await connection.close();

		// Pinned, the server is not asked to initialize.
		requests.length = 0;
		const pinned = connect({ name: "fake", config: { command: "unused", protocol: "2026-07-28" }, source: "test" }, [
			() => createStatelessTransport(requests),
		]);
		await pinned.connection.getClient();
		expect(requests.map((request) => request.method)).toEqual(["server/discover", "tools/list"]);
		await pinned.connection.close();
	});

	it("starts a stdio server again with MCP 2026-07-28 when it is gone after rejecting initialize", async () => {
		const requests: { method: string; params: unknown }[] = [];
		const { connection, opened } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createStatelessTransport(requests, "exit"),
			() => createStatelessTransport(requests, "exit"),
		]);
		expect((await connection.getClient()).protocolVersion).toBe("2026-07-28");
		expect(opened()).toBe(2);
		expect(requests.map((request) => request.method)).toEqual([
			"initialize",
			"server/discover",
			"server/discover",
			"tools/list",
		]);
		await connection.close();

		// Only once, and not for servers that answer `initialize`.
		const legacy = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport(),
		]);
		await legacy.connection.getClient();
		expect(legacy.opened()).toBe(1);
		await legacy.connection.close();
	});

	it("starts a stdio server again with MCP 2026-07-28 when it refuses it after rejecting initialize", async () => {
		const requests: { method: string; params: unknown }[] = [];
		const { connection, opened } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createStatelessTransport(requests, "refuse"),
			() => createStatelessTransport(requests, "refuse"),
		]);
		expect((await connection.getClient()).protocolVersion).toBe("2026-07-28");
		expect(opened()).toBe(2);
		expect(requests.map((request) => request.method)).toEqual([
			"initialize",
			"server/discover",
			"server/discover",
			"tools/list",
		]);
		await connection.close();
	});

	it("reports the first failure when starting the server again does not help, and not after a timeout", async () => {
		const requests: { method: string; params: unknown }[] = [];
		const refusing = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createStatelessTransport(requests, "refuse"),
			() => createTransport({ noTools: true }),
		]);
		// The rejection proved a server of 2026-07-28, so its refusal of server/discover is the error.
		await expect(refusing.connection.getClient()).rejects.toThrow(
			'MCP server "fake" failed to connect: This connection serves the handshake protocol era',
		);
		expect(refusing.opened()).toBe(2);

		const ignoring = connect({ name: "fake", config: { command: "unused", timeout: 0.05 }, source: "test" }, [
			() => createStatelessTransport(requests, "ignore"),
		]);
		await expect(ignoring.connection.getClient()).rejects.toThrow("MCP request timed out after 50ms");
		expect(ignoring.opened()).toBe(1);
	});

	it("reuses a private listing without a TTL only under the same authorization", async () => {
		const url = "https://example.invalid/mcp";
		let generation = 1;
		let lists = 0;
		const connection = new McpServerConnection({
			entry: { name: "docs", config: { url, auth: { provider: "example" } }, source: "test" },
			cwd: process.cwd(),
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			providerToken: async () => String(generation),
			onTools: () => {},
			createTransport: (_entry, _cwd, authProvider) =>
				new StreamableHttpTransport({
					url,
					authProvider,
					openGetStream: false,
					fetch: async (_url, init) => {
						const { id, method } = JSON.parse(String(init?.body));
						if (method === "notifications/initialized") return new Response(null, { status: 202 });
						const result =
							method === "initialize"
								? {
										protocolVersion: LATEST_PROTOCOL_VERSION,
										capabilities: { tools: {} },
										serverInfo: { name: "docs", version: "1" },
									}
								: {
										tools: [{ name: `search${++lists}`, inputSchema: { type: "object" } }],
										cacheScope: "private",
									};
						return Response.json({ jsonrpc: "2.0", id, result });
					},
				}),
		});
		try {
			await connection.getClient();
			await connection.refreshIfStale();
			expect(lists).toBe(1);
			generation++;
			await connection.refreshIfStale();
			expect(connection.tools.map(({ name }) => name)).toEqual(["search2"]);
			await connection.refreshIfStale();
			expect(lists).toBe(2);
		} finally {
			await connection.close();
		}
	});

	it.each(["single page", "multiple pages", "rejected cursor", "rotates twice"])(
		"binds a private listing to its own authorization across credential rotation (%s)",
		async (pagination) => {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			let generation = 1;
			let lists = 0;
			const published: string[][] = [];
			const url = "https://example.invalid/mcp";
			const connection = new McpServerConnection({
				entry: {
					name: "docs",
					config: { url, protocol: "2026-07-28", auth: { provider: "example" } },
					source: "test",
				},
				cwd: process.cwd(),
				credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
				providerToken: async () => String(generation),
				onTools: (current) => published.push(current.tools.map(({ name }) => name)),
				createTransport: (_entry, _cwd, authProvider) =>
					new StreamableHttpTransport({
						url,
						authProvider,
						fetch: async (_url, init) => {
							const { id, method, params } = JSON.parse(String(init?.body));
							const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
							if (method === "server/discover")
								return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
							if (method === "tools/call") return reply({ content: [] });
							const version =
								new Headers(init?.headers).get("Authorization") === "Bearer 1" ? "first" : "second";
							if (++lists === 2) {
								started.resolve();
								await finish.promise;
							}
							if (pagination === "rejected cursor" && params?.cursor) {
								return Response.json({
									jsonrpc: "2.0",
									id,
									error: { code: -32602, message: "Invalid cursor" },
								});
							}
							const rotatesAgain = pagination === "rotates twice" && lists === 4;
							if (rotatesAgain) generation++;
							const more = (pagination !== "single page" && lists === 2) || rotatesAgain;
							return reply({
								tools: [{ name: version, inputSchema: { type: "object" } }],
								...(more && !params?.cursor ? { nextCursor: "more" } : {}),
								ttlMs: lists === 1 ? 0 : 60_000,
								cacheScope: "private",
							});
						},
					}),
			});
			try {
				await connection.getClient();
				const refresh = connection.refreshIfStale();
				await started.promise;
				generation++;
				await connection.callTool("first", {}, {});
				finish.resolve();
				await refresh;
				if (pagination === "rotates twice") {
					expect(lists).toBe(5);
					expect(published).toEqual([["first"]]);
					expect(connection.error).toContain("authorization changed");
				} else if (pagination !== "single page") {
					expect(published).toEqual([["first"], ["second"]]);
				}
				await connection.refreshIfStale();
				expect(connection.tools.map(({ name }) => name)).toEqual(["second"]);
				await connection.refreshIfStale();
				expect(lists).toBe(pagination === "rotates twice" ? 6 : pagination === "single page" ? 3 : 4);
			} finally {
				finish.resolve();
				await connection.close();
			}
		},
	);

	it("shares overlapping listings, then revalidates exactly at expiry", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const requests: { method: string; params: unknown }[] = [];
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createStatelessTransport(requests, "stay", false, 100),
		]);
		const lists = () => requests.filter((request) => request.method === "tools/list").length;
		try {
			await connection.getClient();
			vi.setSystemTime(Date.now() + 99);
			await connection.refreshIfStale();
			expect(lists()).toBe(1);
			vi.setSystemTime(Date.now() + 1);
			await Promise.all([connection.refreshIfStale(), connection.refreshIfStale()]);
			expect(lists()).toBe(2);
			await connection.refreshIfStale();
			expect(lists()).toBe(2);
		} finally {
			vi.useRealTimers();
			await connection.close();
		}
	});

	it("follows tool changes of MCP 2026-07-28 servers through a subscription", async () => {
		const requests: { method: string; params: unknown }[] = [];
		const { connection } = connect(
			{ name: "fake", config: { command: "unused", protocol: "2026-07-28" }, source: "test" },
			[() => createStatelessTransport(requests, "stay", true, 60_000)],
		);
		await connection.getClient();
		await vi.waitFor(() => expect(requests.map((request) => request.method)).toContain("subscriptions/listen"));
		const listen = requests.find((request) => request.method === "subscriptions/listen");
		expect(listen?.params).toMatchObject({ notifications: { toolsListChanged: true } });

		await servers.at(-1)?.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} });
		await vi.waitFor(() => expect(requests.filter((request) => request.method === "tools/list")).toHaveLength(2));
		await connection.close();
	});

	it.each(["connected", "failed"])(
		"W2-S17-06: an old client's auth failure preserves a %s replacement",
		async (state) => {
			const stale = createTransport();
			const send = stale.send.bind(stale);
			stale.send = async (message) => {
				if ("method" in message && message.method === "tools/call") throw new McpOAuthAuthorizationRequiredError();
				return send(message);
			};
			const closing = Promise.withResolvers<void>();
			const releaseClose = Promise.withResolvers<void>();
			const close = stale.close.bind(stale);
			stale.close = async () => {
				closing.resolve();
				await releaseClose.promise;
				await close();
			};
			const replacementError = new Error("Replacement transport unavailable");
			const { connection, opened } = connect(
				{ name: "fake", config: { url: "http://oauth.invalid" }, source: "test" },
				[
					() => stale,
					() => {
						if (state === "failed") throw replacementError;
						return createTransport();
					},
				],
			);
			try {
				const failed = connection.callTool("echo", {}, {}).catch((error: unknown) => error);
				await Promise.race([
					closing.promise,
					failed.then((cause) => {
						throw new Error("The call ended without closing the old client", { cause });
					}),
				]);
				const [replacement] = await Promise.allSettled([connection.getClient()]);
				expect(replacement.status).toBe(state === "failed" ? "rejected" : "fulfilled");
				expect(opened()).toBe(2);
				releaseClose.resolve();
				expect(await failed).toMatchObject({ message: expect.stringContaining("sign in") });
				expect(connection.state).toBe(state);
				expect(connection.error).toBe(state === "failed" ? replacementError.message : undefined);
			} finally {
				releaseClose.resolve();
				await connection.close();
			}
		},
	);

	it("marks a dropped connection and reconnects on the next call", async () => {
		const { connection, opened } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport(),
			() => createTransport(),
		]);
		await connection.getClient();
		await servers.at(-1)?.close();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(connection.state).toBe("disconnected");
		expect(connection.error).toBe("Connection closed");
		expect(await connection.callTool("echo", {}, {})).toEqual({ content: [{ type: "text", text: "ok" }] });
		expect(connection.state).toBe("connected");
		expect(opened()).toBe(2);
		await connection.close();
	});

	it("keeps why a connection dropped when a tools refresh was waiting", async () => {
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport({ closeOnRefresh: true }),
		]);
		await connection.getClient();
		await servers.at(-1)?.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(connection.state).toBe("disconnected");
		expect(connection.error).toBe("Connection closed");
		await connection.close();
	});

	it("retries HTTP connections that fail with a transient error", async () => {
		const { connection, opened } = connect(
			{ name: "fake", config: { url: "http://unused.invalid", headers: { Authorization: "x" } }, source: "test" },
			[
				() => {
					const transport = createTransport();
					transport.send = async () => {
						throw new McpHttpError(503, "MCP HTTP request failed with status 503");
					};
					return transport;
				},
				() => createTransport(),
			],
		);
		await connection.getClient();
		expect(connection.state).toBe("connected");
		expect(opened()).toBe(2);
		await connection.close();

		const failing = connect(
			{ name: "fake", config: { url: "http://unused.invalid", headers: { Authorization: "x" } }, source: "test" },
			[
				() => {
					const transport = createTransport();
					transport.send = async () => {
						throw new McpHttpError(400, "MCP HTTP request failed with status 400: bad");
					};
					return transport;
				},
			],
		);
		await expect(failing.connection.getClient()).rejects.toThrow("status 400: bad");
		expect(failing.connection.state).toBe("failed");
		expect(failing.opened()).toBe(1);
	});

	// #10249
	it("closes a connection that is still initializing before close returns", async () => {
		const pair = createInMemoryTransportPair();
		// The server receives initialize but never answers it.
		const initializing = new Promise<void>((resolve) => {
			pair.server.onMessage(() => resolve());
		});
		void pair.server.start();
		let transportClosed = false;
		pair.client.onClose(() => {
			transportClosed = true;
		});
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => pair.client,
		]);
		let failure: unknown;
		void connection.getClient().catch((error) => {
			failure = error;
		});
		await initializing;
		await connection.close();
		expect(transportClosed).toBe(true);
		expect(String(failure)).toContain("failed to connect");
	});

	// #10249
	it("stops waiting to retry a connection when closed", async () => {
		const { connection } = connect(
			{ name: "fake", config: { url: "http://unused.invalid", headers: { Authorization: "x" } }, source: "test" },
			[
				() => {
					const transport = createTransport();
					transport.send = async () => {
						throw new McpHttpError(503, "MCP HTTP request failed with status 503");
					};
					return transport;
				},
			],
		);
		let failure: unknown;
		void connection.getClient().catch((error) => {
			failure = error;
		});
		// The first attempt failed; the retry is 250ms away.
		await new Promise((resolve) => setTimeout(resolve, 10));
		await connection.close();
		expect(String(failure)).toContain("status 503");
	});

	it("retries resource reads, but not tool calls, after a transient HTTP error", async () => {
		const transport = createTransport();
		const send = transport.send.bind(transport);
		const failed = new Set<string>();
		// The first read and the first call fail with 502.
		transport.send = async (message) => {
			const method = "method" in message ? message.method : "";
			if ((method === "resources/read" || method === "tools/call") && !failed.has(method)) {
				failed.add(method);
				throw new McpHttpError(502, "MCP HTTP request failed with status 502");
			}
			return send(message);
		};
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => transport,
		]);
		expect(await connection.readResource("docs://a", {})).toEqual({ contents: [{ uri: "docs://a", text: "ok" }] });
		await expect(connection.callTool("echo", {}, {})).rejects.toThrow("status 502");
		await connection.close();
	});

	it("asks OAuth servers that keep rejecting requests for a new sign-in", async () => {
		const { connection } = connect({ name: "fake", config: { url: "http://unused.invalid" }, source: "test" }, [
			() => {
				const transport = createTransport();
				transport.send = async () => {
					throw new McpAuthRequiredError(new Response(null, { status: 401 }));
				};
				return transport;
			},
		]);
		await expect(connection.getClient()).rejects.toThrow('MCP server "fake" requires sign-in. Run /mcp to sign in.');
		expect(connection.state).toBe("needs-auth");
		await connection.close();
	});

	it("sends the provider token and asks for the provider login when the server rejects it", async () => {
		const authorizations: (string | undefined)[] = [];
		const server = createServer((request, response) => {
			authorizations.push(request.headers.authorization);
			request.resume();
			response.writeHead(401).end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const connection = new McpServerConnection({
			entry: {
				name: "radius",
				config: { url: `http://127.0.0.1:${port}/mcp`, auth: { provider: "radius" } },
				source: "test",
			},
			cwd: process.cwd(),
			createTransport: createDefaultTransport,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			providerToken: async (provider) => (provider === "radius" ? "tok" : undefined),
			onTools: () => {},
		});
		try {
			expect(connection.oauthUrl).toBeUndefined();
			await expect(connection.getClient()).rejects.toThrow(
				'MCP server "radius" requires sign-in. Run /login radius to sign in.',
			);
			expect(connection.state).toBe("needs-auth");
			expect(authorizations).toEqual(["Bearer tok"]);
		} finally {
			await connection.close();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("closes a client dropped for a new sign-in before close returns, and stays closed", async () => {
		const deletion = Promise.withResolvers<ServerResponse>();
		const server = createServer((request, response) => {
			if (request.method === "GET") {
				response.writeHead(405).end();
			} else if (request.method === "DELETE") {
				// Held, so close() runs while the call that needs a new sign-in is still dropping its client.
				deletion.resolve(response);
			} else {
				let body = "";
				request.setEncoding("utf8");
				request.on("data", (chunk) => {
					body += chunk;
				});
				request.on("end", () => {
					const message: JsonRpcMessage = JSON.parse(body);
					if (!("id" in message) || !("method" in message)) {
						response.writeHead(202).end();
					} else if (message.method === "tools/call") {
						response.writeHead(401).end();
					} else {
						const result =
							message.method === "initialize"
								? {
										protocolVersion: LATEST_PROTOCOL_VERSION,
										capabilities: { tools: {} },
										serverInfo: { name: "fake", version: "1.0.0" },
									}
								: { tools: [] };
						response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
						response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
					}
				});
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const states: string[] = [];
		const connection = new McpServerConnection({
			entry: {
				name: "gateway",
				config: { url: `http://127.0.0.1:${port}/mcp`, auth: { provider: "gateway" } },
				source: "test",
			},
			cwd: process.cwd(),
			createTransport: createDefaultTransport,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			providerToken: async () => "tok",
			onTools: () => {},
			onChange: (current) => states.push(current.state),
		});
		try {
			await connection.getClient();
			const call = connection.callTool("echo", {}, {});
			const held = await deletion.promise;
			const order: string[] = [];
			const closing = connection.close().then(() => order.push("closed"));
			// A close() that does not wait for the dropped client resolves before the next event loop turn.
			await new Promise((resolve) => setImmediate(resolve));
			order.push("DELETE answered");
			held.writeHead(204).end();
			await expect(call).rejects.toThrow('MCP server "gateway" requires sign-in.');
			await closing;
			expect(order).toEqual(["DELETE answered", "closed"]);
			expect(connection.state).toBe("closed");
			expect(states).toEqual(["connecting", "connected", "closed"]);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("appends server log messages to the log file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-mcp-log-"));
		try {
			const path = join(dir, "mcp.log");
			const { connection } = connect(
				{ name: "fake", config: { command: "unused" }, source: "test" },
				[() => createTransport()],
				new McpServerLog(path),
			);
			await connection.getClient();
			const server = servers.at(-1);
			await server?.send({
				jsonrpc: "2.0",
				method: "notifications/message",
				params: { level: "warning", logger: "db", data: "slow\nquery" },
			});
			await server?.send({
				jsonrpc: "2.0",
				method: "notifications/message",
				params: { level: "error", data: { code: 7 } },
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			const lines = readFileSync(path, "utf8").replace(/^\S+ /gm, "");
			expect(lines).toBe('[fake] warning db: slow\n    query\n[fake] error {"code":7}\n');
			await connection.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves the OAuth client secret lazily", async () => {
		const { connection } = connect(
			{
				name: "fake",
				config: { url: "http://unused.invalid", oauth: { clientSecret: "!exit 1" } },
				source: "test",
			},
			[() => createTransport()],
		);
		expect(await connection.callTool("echo", {}, {})).toEqual({ content: [{ type: "text", text: "ok" }] });
		expect(() => connection.oauthSettings()).toThrow("oauth.clientSecret");
		await connection.close();
	});

	// #10526: listing every resource can take long (a large drive), so connecting must not wait for it.
	it("connects to servers with resources without listing them", async () => {
		const methods: string[] = [];
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport({ resources: true, methods }),
		]);
		await connection.getClient();
		expect(connection.state).toBe("connected");
		expect(connection.hasResources).toBe(true);
		expect(methods).toEqual(["initialize", "tools/list"]);
		await connection.close();
	});
});

describe("MCP servers section", () => {
	const server = (name: string, description?: string, exposure?: "codemode" | "deferred" | "direct") => ({
		entry: {
			name,
			config: { command: "x", ...(description ? { description } : {}), ...(exposure ? { exposure } : {}) },
			source: "test",
		},
	});

	it("lists servers with how their tools are reached and the first line of their description", () => {
		const section = renderServersSection([
			server("docs", "Docs search.\nMore."),
			server("later", undefined, "deferred"),
			server("direct", "Declared.", "direct"),
			{ entry: server("plain").entry, connection: { instructions: "From instructions." } },
		]);
		expect(section?.split("\n").slice(1)).toEqual([
			"- mcp__docs (codemode): Docs search.",
			"- mcp__later (tool_search)",
			"- mcp__plain (codemode): From instructions.",
		]);
		expect(renderServersSection([server("direct", "Declared.", "direct")])).toBeUndefined();
	});

	it("shortens descriptions to fit the size limit", () => {
		const servers = Array.from({ length: 40 }, (_, index) => server(`server${index}`, "x".repeat(400)));
		const section = renderServersSection(servers) ?? "";
		expect(section.length).toBeLessThanOrEqual(MAX_SERVERS_SECTION_CHARS);
		expect(section.split("\n")).toHaveLength(41);
		expect(section).toContain("- mcp__server39 (codemode): x");
	});

	it("leaves out the last servers when their names alone do not fit", () => {
		const servers = Array.from({ length: 200 }, (_, index) => server(`server-with-a-long-name-${index}`, "desc"));
		const section = renderServersSection(servers) ?? "";
		expect(section.length).toBeLessThanOrEqual(MAX_SERVERS_SECTION_CHARS);
		const lines = section.split("\n");
		expect(lines.at(-1)).toMatch(/^- … \d+ more servers; find their tools with api\(\)$/);
		const omitted = Number(/(\d+) more/.exec(lines.at(-1) ?? "")?.[1]);
		expect(lines.length - 2 + omitted).toBe(200);
	});
});
