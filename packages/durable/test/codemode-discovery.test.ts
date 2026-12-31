import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	defineExtension,
	defineTool,
	type JsonObject,
	MemoryStorage,
	type ToolRegistration,
	ToolResultEntry,
	ToolTask,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { createCodemodeExtension } from "../src/codemode/codemode.ts";
import { resolveAgent, resolveSettings } from "../src/harness/agent.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { allEntries, type ChatSetup, chatSetup, openChat } from "./chat-support.ts";
import {
	codemodeChat,
	DONE,
	resultObject,
	resultText,
	runScript,
	script,
	sqlitePath,
	tool,
} from "./codemode-support.ts";
import { addHooks, addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { eventually, required } from "./task-support.ts";

describe("durable code mode tool discovery", () => {
	it("calls a deferred tool the model is not offered, and finds it in ALL_TOOLS", async () => {
		const chat = codemodeChat();
		addTool(
			chat.setup.registry,
			defineTool({
				name: "later",
				description: "A deferred tool",
				parameters: obj({}),
				deferred: true,
				execute: async () => ({ output: [{ type: "text", text: "later ran" }] }),
			}),
		);
		const { text } = await runScript(
			`return [await tools.later({}), ALL_TOOLS.some((tool) => tool.name === "later")];`,
			chat,
		);
		expect(text).toContain('["later ran",true]');
	});

	it("waits for a pending namespace's tool, runs it once installed, and fails one the namespace never brings", async () => {
		const chat = codemodeChat();
		chat.holds.block = false;
		const docs = { name: "docs", description: "Docs", pending: true };
		chat.setup.registry.install(defineExtension({ name: "docs", namespace: docs }));
		chat.setup.faux.setResponses([
			script(
				// Spelled differently: the call names the namespace and the rest as written, which resolves once installed.
				`return [await tools.Docs.Search({ text: "a" }), await tools.docs__missing({}).catch((error) => error.message)];`,
			),
			DONE,
		]);
		// Hooks see the call under the tool's name, not as the script spelled it.
		const hooked: string[] = [];
		addHooks(chat.setup.registry, ToolTask, {
			beforeTool: async (call) => {
				if (call.parent !== undefined) {
					hooked.push(call.name);
				}
				return;
			},
		});
		const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), chat.setup);
		const submission = await root.submit({ type: "input", content: "go" }, context);
		/** Waits until the nested call to `name` sleeps, waiting for its tool. */
		const parked = (name: string) =>
			eventually(async () =>
				(await harness.inspect(context)).tasks.some((task) => {
					if (task.state.kind !== "sleeping" || task.record.kind !== ToolTask.definition.name) {
						return false;
					}
					const input = resultObject(task.record.input);
					return input.kind === "nested" && resultObject(input.call).name === name;
				}),
			);
		await parked("docs__Search");
		const search = tool("docs__search", async (args) => ({
			output: [{ type: "text", text: `found ${args.text ?? ""}` }],
		}));
		chat.setup.registry.install(defineExtension({ name: "docs", namespace: docs, tools: [search] }));
		await parked("docs__missing");
		chat.setup.registry.install(
			defineExtension({ name: "docs", namespace: { ...docs, pending: false }, tools: [search] }),
		);
		await submission.wait(context);
		expect(await resultText(root)).toEqual({
			text: '["found a","Tool docs__missing is not available: docs has no such tool. Its tools: docs__search"]',
			isError: false,
		});
		expect(hooked).toEqual(["docs__search"]);
		await harness.close(context);
	});

	it("fails a call to a namespace still connecting after a minute, saying so", async () => {
		const chat = codemodeChat();
		chat.holds.block = false;
		let now = Date.now();
		chat.setup.now = () => now;
		const blender = { name: "blender", description: "Blender", pending: true };
		chat.setup.registry.install(defineExtension({ name: "blender", namespace: blender }));
		chat.setup.faux.setResponses([
			script(`return await tools.blender.render({}).catch((error) => error.message);`),
			DONE,
		]);
		const { harness, root } = await openChat(await openNodeSqliteStorage(await sqlitePath()), chat.setup);
		const submission = await root.submit({ type: "input", content: "go" }, context);
		await eventually(async () =>
			(await harness.inspect(context)).tasks.some((task) => {
				if (task.state.kind !== "sleeping" || task.record.kind !== ToolTask.definition.name) {
					return false;
				}
				const input = resultObject(task.record.input);
				return input.kind === "nested" && resultObject(input.call).name === "blender__render";
			}),
		);
		now += 61_000;
		// Any registry change wakes the parked call to look again.
		chat.setup.registry.install(defineExtension({ name: "other" }));
		await submission.wait(context);
		expect(await resultText(root)).toEqual({
			text: "Tool blender__render is not available: blender is still connecting after a minute",
			isError: false,
		});
		await harness.close(context);
	});

	it("names tools.tool_search in errors for invalid search arguments", async () => {
		const { text, message } = await runScript(`
			const errors = [];
			for (const args of ["echo", {}, { query: "echo", limit: 0 }, { query: "echo", namespace: 1 }]) {
				try { await tools.tool_search(args); } catch (error) { errors.push(error.message); }
			}
			return errors;`);
		expect(message.isError).toBe(false);
		expect(text).toContain(
			JSON.stringify([
				"tools.tool_search() expects an object with a query string",
				"tools.tool_search() expects a query string",
				"tools.tool_search() limit must be a positive integer",
				"tools.tool_search() namespace must be a string",
			]),
		);
	});

	it("finds tools with api(), searchTools(), describeTool(), and describeNamespace(), and lists them in ALL_TOOLS", async () => {
		const chat = codemodeChat();
		addTool(
			chat.setup.registry,
			tool("tool_search", async () => ({})),
		);
		addTool(
			chat.setup.registry,
			tool("tool-search", async () => ({})),
		);
		// The namespace is the extension's: its tools belong to it whatever their names.
		chat.setup.registry.install(
			defineExtension({
				name: "mcp:github",
				namespace: {
					name: "github",
					description: "GitHub MCP server",
					instructions: "Pass the repository as owner/name.",
				},
				tools: [tool("list_issues", async () => ({ output: [] }))],
			}),
		);
		// A namespace without tools yet (a server waiting for sign-in) is described too.
		chat.setup.registry.install(
			defineExtension({ name: "mcp:linear", namespace: { name: "linear", description: "Linear: sign in first." } }),
		);
		const { text } = await runScript(
			`const found = await searchTools("issues");
			const byInstructions = await searchTools("repository owner");
			const inNamespace = await searchTools("echo", { namespace: "github" });
			return {
				found: found.map((tool) => tool.name),
				byInstructions: byInstructions.map((tool) => tool.name),
				inNamespace,
				described: (await describeTool("echo")).includes("echo(args:"),
				searchDescription: await describeTool("tool_search"),
				foundSearchItself: (await tools.tool_search({ query: "tool_search" })).some((tool) => tool.name === "tool_search"),
				missing: (await describeTool("nope")) ?? null,
				namespace: await describeNamespace("github"),
				empty: await describeNamespace("linear"),
				all: ALL_TOOLS.map((tool) => tool.name).includes("list_issues"),
				api: await api("GitHub", { query: "issues" }),
			};`,
			chat,
		);
		expect(JSON.parse(text.replace(/^Script completed\nWall time [\d.]+ seconds\nOutput:\n/, ""))).toEqual({
			found: ["list_issues"],
			byInstructions: ["list_issues"],
			inNamespace: [],
			described: true,
			searchDescription: expect.stringContaining("finds callable tools without loading them") as unknown,
			foundSearchItself: false,
			missing: null,
			namespace: {
				name: "github",
				description: "GitHub MCP server",
				instructions: "Pass the repository as owner/name.",
				tools: ["list_issues"],
			},
			empty: { name: "linear", description: "Linear: sign in first.", tools: [] },
			all: true,
			api: [
				"// github\n// Pass the repository as owner/name.\n// list_issues\ntools.list_issues(args: { text?: string; id?: number }): Promise<string>;",
				'// best matches for "issues"\n// list_issues\ntools.list_issues(args: { text?: string; id?: number }): Promise<string>;',
			].join("\n\n"),
		});
	});

	it("enforces per-tool toolExposure across model tools, script callables, deferred tools, and nonCallable reasons", async () => {
		const setup = chatSetup();
		const sandbox = new CodemodeSandbox();
		setup.registry.install(createCodemodeExtension({ sandbox, models: false }));
		const mk = (name: string, toolExposure: "direct" | "model-only" | "codemode" | "deferred" | "hidden") =>
			defineTool({
				name,
				description: name,
				parameters: obj({}),
				toolExposure,
				execute: async () => ({ output: [{ type: "text", text: name }] }),
			});
		setup.registry.install(
			defineExtension({
				name: "exposures",
				tools: [
					mk("exp_direct", "direct"),
					mk("exp_model_only", "model-only"),
					mk("exp_codemode", "codemode"),
					mk("exp_deferred", "deferred"),
					mk("exp_hidden", "hidden"),
				],
			}),
		);
		const agent = resolveAgent(undefined, setup.registry.snapshot(), resolveSettings(setup.settings), () => {});
		const offeredNames = agent.tools.map((t) => t.name);
		const callableNames = agent.callable.map((t) => t.name);
		const deferredNames = agent.deferred.map((t) => t.name);
		expect(offeredNames).toContain("exp_direct");
		expect(offeredNames).toContain("exp_model_only");
		expect(offeredNames).not.toContain("exp_codemode");
		expect(offeredNames).not.toContain("exp_deferred");
		expect(offeredNames).not.toContain("exp_hidden");

		expect(callableNames).toContain("exp_direct");
		expect(callableNames).toContain("exp_codemode");
		expect(callableNames).toContain("exp_deferred");
		expect(callableNames).not.toContain("exp_model_only");
		expect(callableNames).not.toContain("exp_hidden");
		expect(deferredNames).toEqual(["exp_deferred"]);
	});
});

describe("durable code mode's hint on direct calls of script-only tools", () => {
	const HINT =
		"Tool grep is not available as a direct tool call: call it from a codemode script, as `await tools.grep(args)`";

	/**
	 * What the model gets for its call `call`, in a chat with the `codemode` extension and `grep`, which only scripts
	 * may call: the text of its result and its diagnostics. `modelTools` filters what the model is offered; `respond`
	 * runs as the model answers.
	 */
	async function modelCall(
		call: { name: string; arguments?: JsonObject },
		options: { modelTools?: readonly ToolRegistration[]; respond?: (setup: ChatSetup) => void } = {},
	) {
		const setup = chatSetup();
		setup.registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }));
		addTool(setup.registry, { ...tool("grep", async () => ({ output: [] })), callers: ["tools"] });
		setup.faux.setResponses([
			() => {
				options.respond?.(setup);
				return fauxAssistantMessage([fauxToolCall(call.name, call.arguments ?? {}, { id: "d1" })], {
					stopReason: "toolUse",
				});
			},
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		if (options.modelTools !== undefined) {
			await root.configure({ modelTools: options.modelTools }, context);
		}
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const entry = required((await allEntries(root)).find((candidate) => ToolResultEntry.is(candidate)));
		await harness.close(context);
		const message = required(entry.model)[0];
		return {
			text:
				message.role === "toolResult"
					? message.content.map((item) => (item.type === "text" ? item.text : "")).join("")
					: "",
			diagnostics: entry.data.diagnostics.map((diagnostic) => diagnostic.message),
		};
	}

	it("tells the model to call a tool only scripts may call from a code mode script", async () => {
		expect(await modelCall({ name: "grep" })).toEqual({
			text: `<harness>\n[error] ${HINT}\n</harness>`,
			diagnostics: [HINT],
		});
	});

	it("leaves a tool no one may call as it was", async () => {
		expect((await modelCall({ name: "nope" })).diagnostics).toEqual(["Tool nope is not available"]);
	});

	it("leaves a script-only tool as it was where the model is not offered code mode", async () => {
		expect((await modelCall({ name: "grep" }, { modelTools: [] })).diagnostics).toEqual([
			"Tool grep is not available",
		]);
	});

	it("leaves a tool installed during the run as it was: the next request offers it", async () => {
		const late = tool("late", async () => ({ output: [] }));
		const { diagnostics } = await modelCall({ name: "late" }, { respond: (setup) => addTool(setup.registry, late) });
		expect(diagnostics).toEqual(["Tool late is not available"]);
	});

	it("leaves a script's call that fails tool_unavailable as it was", async () => {
		// A script-only tool answering as an unavailable one would: only the call being nested keeps the hint away.
		const unavailable = {
			severity: "error",
			code: "tool_unavailable",
			message: "Tool proxied is not available",
		} as const;
		const respond = (setup: ChatSetup) =>
			addTool(setup.registry, {
				...tool("proxy", async () => ({ output: [], isError: true, diagnostics: [unavailable] })),
				callers: ["tools"],
			});
		const code = "return await tools.proxy({}).catch((error) => error.message);";
		const { text } = await modelCall({ name: "codemode", arguments: { code } }, { respond });
		expect(text).toContain("Tool proxied is not available");
		expect(text).not.toContain("direct tool call");
	});
});
