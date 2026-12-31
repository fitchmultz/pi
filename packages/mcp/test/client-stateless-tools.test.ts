import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { McpClient, McpError, McpTimeoutError } from "../src/index.ts";
import { isObject } from "../src/protocol/jsonrpc.ts";
import { connectStateless, createStatelessServer, requestsOf, STATELESS_META } from "./client-fixture.ts";

describe("McpClient stateless tools (2026-07-28)", () => {
	it("keeps the shortest tools/list TTL and the private scope across pages without changing listTools", async () => {
		const { client, server } = await connectStateless();
		const tools = ["first", "second"].map((name) => ({ name, inputSchema: { type: "object" } }));
		server.setHandler("tools/list", ({ params }) => {
			const secondPage = isObject(params) && params.cursor === "second";
			return {
				tools: [tools[secondPage ? 1 : 0]],
				...(secondPage ? {} : { nextCursor: "second" }),
				ttlMs: secondPage ? 60_000 : 0,
				cacheScope: "private",
				resultType: "complete",
			};
		});
		expect(await client.listToolsWithMetadata()).toMatchObject({ tools, ttlMs: 0, cacheScope: "private" });
		expect(await client.listTools()).toEqual(tools);
	});

	it("publishes the post-rotation restart even when a header retry listed tools in between", async () => {
		const { clientTransport, server } = await createStatelessServer();
		const published: string[] = [];
		let authorization = "first";
		const client = new McpClient({
			name: "test-client",
			version: "1.0.0",
			getToolListAuthorization: () => authorization,
			onToolsListed: ({ tools }) => published.push(tools[0].name),
		});
		const secondPage = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		let lists = 0;
		let calls = 0;
		server.setHandler("tools/list", async () => {
			const number = ++lists;
			if (number === 2) {
				secondPage.resolve(undefined);
				await resume.promise;
			}
			return {
				tools: [{ name: `lookup${number}`, inputSchema: { type: "object" } }],
				...(number === 1 ? { nextCursor: "more" } : {}),
			};
		});
		server.setHandler("tools/call", () => {
			if (++calls === 1) {
				throw new McpError(-32020, "Header mismatch");
			}
			return { content: [] };
		});
		try {
			await client.connect(clientTransport);
			const listing = client.listTools();
			await secondPage.promise;
			authorization = "second";
			await client.callTool("lookup");
			resume.resolve(undefined);
			expect((await listing).map(({ name }) => name)).toEqual(["lookup4"]);
			expect(published).toEqual(["lookup3", "lookup4"]);
		} finally {
			resume.resolve(undefined);
			await client.close();
		}
	});

	it("preserves a rejected cursor error without retrying when authorization has not changed", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("tools/list", ({ params }) => {
			if (isObject(params) && params.cursor === "more") {
				throw new McpError(-32602, "Invalid cursor");
			}
			return { tools: [], nextCursor: "more" };
		});
		await expect(client.listTools()).rejects.toMatchObject({ code: -32602, message: "Invalid cursor" });
		expect(requestsOf(server).filter(({ method }) => method === "tools/list")).toHaveLength(2);
	});

	it("answers input requests and sends the request again until it completes", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("tools/call", (request) => {
			const params = isObject(request.params) ? request.params : {};
			if (params.requestState === undefined) {
				return {
					resultType: "input_required",
					inputRequests: { roots: { method: "roots/list" } },
					requestState: "state-1",
				};
			}
			return { resultType: "complete", content: [{ type: "text", text: JSON.stringify(params.inputResponses) }] };
		});
		const result = await client.callTool("needs-roots", { a: 1 });
		expect(result.content).toEqual([
			{
				type: "text",
				text: JSON.stringify({ roots: { roots: [{ uri: "file:///workspace", name: "workspace" }] } }),
			},
		]);
		const calls = requestsOf(server).filter((request) => request.method === "tools/call");
		expect(calls.map((request) => request.params)).toEqual([
			{ name: "needs-roots", arguments: { a: 1 }, _meta: STATELESS_META },
			{
				name: "needs-roots",
				arguments: { a: 1 },
				inputResponses: { roots: { roots: [{ uri: "file:///workspace", name: "workspace" }] } },
				requestState: "state-1",
				_meta: STATELESS_META,
			},
		]);
		// Every attempt is a new request.
		expect(new Set(calls.map((request) => request.id)).size).toBe(2);
	});

	it("fails requests that ask for input the client does not provide, or that never complete", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("tools/call", (request) =>
			isObject(request.params) && request.params.name === "form"
				? { resultType: "input_required", inputRequests: { form: { method: "elicitation/create", params: {} } } }
				: { resultType: "input_required", requestState: "again" },
		);
		await expect(client.callTool("form")).rejects.toThrow(
			"MCP server asked for input this client does not provide: elicitation/create",
		);
		await expect(client.callTool("loop")).rejects.toThrow("MCP tools/call still asks for input after 16 rounds");
		server.setHandler("tools/list", () => ({ resultType: "input_required", requestState: "x" }));
		await expect(client.listTools()).rejects.toThrow("MCP tools/list result asks for input, which it may not");
		server.setHandler("tools/list", () => ({ resultType: "task", tools: [] }));
		await expect(client.listTools()).rejects.toThrow("Unsupported MCP tools/list result type: task");
		server.setHandler("tools/list", () => ({ resultType: 1, tools: [] }));
		await expect(client.listTools()).rejects.toThrow("Unsupported MCP tools/list result type: 1");
		server.setHandler("tools/call", () => ({ resultType: "upload_required", uploads: [], requestState: "s" }));
		await expect(client.callTool("upload")).rejects.toThrow(
			"Unsupported MCP tools/call result type: upload_required",
		);
	});

	it("answers extension results with onExtensionResult and sends the same request again", async () => {
		const { client, server, sent } = await connectStateless();
		server.setHandler("tools/list", () => ({
			tools: [
				{
					name: "save",
					inputSchema: { type: "object", properties: { folder: { type: "string", "x-mcp-header": "Folder" } } },
				},
			],
		}));
		await client.listTools();
		const upload = { resultType: "upload_required", uploads: [{ fileId: "f1" }], requestState: "uploaded" };
		server.setHandler("tools/call", (request) => {
			const params = isObject(request.params) ? request.params : {};
			if (params.requestState === undefined) {
				return upload;
			}
			// A later round of the same request may still ask for input.
			if (params.requestState === "uploaded") {
				return {
					resultType: "input_required",
					inputRequests: { roots: { method: "roots/list" } },
					requestState: "r",
				};
			}
			return { content: [{ type: "text", text: "saved" }] };
		});
		const args = { folder: "docs", file: { id: "f1", mimeType: "text/plain", size: 3 } };
		const seen: unknown[] = [];
		const result = await client.callTool("save", args, {
			onExtensionResult: async (extensionResult) => {
				seen.push(extensionResult);
				return { requestState: "uploaded" };
			},
		});
		expect(result.content).toEqual([{ type: "text", text: "saved" }]);
		expect(seen).toEqual([upload]);

		const calls = requestsOf(server).filter((request) => request.method === "tools/call");
		expect(calls.map((request) => request.params)).toEqual([
			{ name: "save", arguments: args, _meta: STATELESS_META },
			{ name: "save", arguments: args, requestState: "uploaded", _meta: STATELESS_META },
			{
				name: "save",
				arguments: args,
				inputResponses: { roots: { roots: [{ uri: "file:///workspace", name: "workspace" }] } },
				requestState: "r",
				_meta: STATELESS_META,
			},
		]);
		expect(new Set(calls.map((request) => request.id)).size).toBe(3);
		expect(sent.slice(-3).map((entry) => entry.headers)).toEqual([
			{ "Mcp-Param-Folder": "docs" },
			{ "Mcp-Param-Folder": "docs" },
			{ "Mcp-Param-Folder": "docs" },
		]);
	});

	it("does not send the request again when the handler throws or the next attempt fails", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("tools/call", (request) =>
			isObject(request.params) && request.params.requestState === undefined
				? { resultType: "upload_required", uploads: [], requestState: "s" }
				: new Promise(() => {}),
		);
		const toolCalls = () => requestsOf(server).filter((request) => request.method === "tools/call").length;
		await expect(
			client.callTool("save", {}, { onExtensionResult: () => Promise.reject(new Error("upload failed")) }),
		).rejects.toThrow("upload failed");
		expect(toolCalls()).toBe(1);

		// The outcome of an attempt that gets no answer is unknown: the tool may have run.
		await expect(
			client.callTool("save", {}, { timeoutMs: 20, onExtensionResult: async () => ({ requestState: "s" }) }),
		).rejects.toBeInstanceOf(McpTimeoutError);
		await nextTurn();
		expect(toolCalls()).toBe(3);
	});

	it("mirrors x-mcp-header arguments into headers and leaves out tools with invalid annotations", async () => {
		const { client, server, sent } = await connectStateless();
		const errors: string[] = [];
		client.onError((error) => errors.push(error.message));
		const regionTool = {
			name: "deploy",
			inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } },
		};
		const invalidTool = {
			name: "broken",
			inputSchema: { type: "object", properties: { data: { type: "object", "x-mcp-header": "Data" } } },
		};
		server.setHandler("tools/list", () => ({ tools: [regionTool, invalidTool] }));
		expect((await client.listTools()).map((tool) => tool.name)).toEqual(["deploy"]);
		expect(errors).toEqual([
			'Excluded MCP tool "broken": x-mcp-header "Data" must be on a string, integer, or boolean property',
		]);

		server.setHandler("tools/call", () => ({ content: [] }));
		await client.callTool("deploy", { region: "us-west1" });
		expect(sent.at(-1)).toEqual({ method: "tools/call", headers: { "Mcp-Param-Region": "us-west1" } });
	});

	it("keeps tools with invalid x-mcp-header annotations on transports without headers", async () => {
		const { client, server, sent } = await connectStateless({ sendsHeaders: false });
		const tool = {
			name: "broken",
			inputSchema: { type: "object", properties: { data: { type: "object", "x-mcp-header": "Data" } } },
		};
		server.setHandler("tools/list", () => ({ tools: [tool] }));
		expect((await client.listTools()).map((listed) => listed.name)).toEqual(["broken"]);
		server.setHandler("tools/call", () => ({ content: [] }));
		await client.callTool("broken", { data: {} });
		expect(sent.at(-1)).toEqual({ method: "tools/call", headers: undefined });
	});

	it("lists the tools again and retries once when the server reports mismatching headers", async () => {
		const { client, server, sent } = await connectStateless();
		server.setHandler("tools/list", () => ({
			tools: [
				{
					name: "deploy",
					inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } },
				},
			],
		}));
		let calls = 0;
		server.setHandler("tools/call", () => {
			if (++calls === 1) {
				throw new McpError(-32020, "Header mismatch: Mcp-Param-Region");
			}
			return { content: [{ type: "text", text: "ok" }] };
		});
		// Called before the tools were listed: no bindings yet.
		expect(await client.callTool("deploy", { region: "eu" })).toEqual({ content: [{ type: "text", text: "ok" }] });
		expect(sent.slice(-3)).toEqual([
			{ method: "tools/call", headers: undefined },
			{ method: "tools/list", headers: undefined },
			{ method: "tools/call", headers: { "Mcp-Param-Region": "eu" } },
		]);

		server.setHandler("tools/call", () => {
			throw new McpError(-32020, "Header mismatch");
		});
		await expect(client.callTool("deploy", { region: "eu" })).rejects.toThrow("Header mismatch");
	});

	it("applies the tool call's timeout to the catalog refresh after a header mismatch", async () => {
		vi.useFakeTimers();
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const { client, server, sent } = await connectStateless();
		server.setHandler("tools/call", () => {
			throw new McpError(-32020, "Header mismatch");
		});
		server.setHandler("tools/list", () => new Promise(() => {}));
		try {
			const outcome = client.callTool("deploy", {}, { timeoutMs: 20 }).catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(19);
			expect(sent.slice(-2).map(({ method }) => method)).toEqual(["tools/call", "tools/list"]);
			await vi.advanceTimersByTimeAsync(1);
			// The timeout also cancels the catalog request on the wire.
			const list = requestsOf(server).at(-1);
			expect(server.messages.at(-1)).toMatchObject({
				method: "notifications/cancelled",
				params: { requestId: list?.id, reason: "Request timed out" },
			});
			expect(await outcome).toBeInstanceOf(McpTimeoutError);
		} finally {
			await client.close();
		}
	});
});
