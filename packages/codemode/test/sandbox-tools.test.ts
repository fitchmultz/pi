import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { CodemodeTool } from "../src/index.ts";
import { echo, sandboxBackends, sandboxFactory } from "./sandbox-fixture.ts";

describe.each(sandboxBackends)("%s backend", (backend) => {
	const { createSandbox, newSandbox } = sandboxFactory(backend);

	describe("tools", () => {
		it("exposes tools as async functions and records calls", async () => {
			const seen: unknown[] = [];
			const sandbox = createSandbox([
				{
					name: "add",
					execute: (args) => {
						seen.push(args);
						return { sum: seen.length === 1 ? 3 : 13 };
					},
				},
			]);
			const result = await sandbox.execute(`
				const first = await tools.add({ a: 1, b: 2 });
				const second = await tools.add({ a: first.sum, b: 10 });
				return second.sum;
			`);
			expect(result).toMatchObject({ ok: true, value: 13 });
			expect(seen).toEqual([
				{ a: 1, b: 2 },
				{ a: 3, b: 10 },
			]);
			expect(result.calls.map((call) => [call.name, call.status])).toEqual([
				["add", "ok"],
				["add", "ok"],
			]);
		});

		it("runs concurrent calls and lists tool names", async () => {
			const sandbox = createSandbox([echo, { name: "delay", execute: (args) => delay(20, args) }]);
			const result = await sandbox.execute(`
				const [a, b, c] = await Promise.all([tools.delay(1), tools.delay(2), tools.echo(3)]);
				return { values: [a, b, c], names: Object.keys(tools) };
			`);
			expect(result).toMatchObject({ ok: true, value: { values: [1, 2, 3], names: ["echo", "delay"] } });
		});

		it("reserves exact keys, then gives a shared alias to the first tool (PIF-401)", async () => {
			const sandbox = createSandbox([
				{ name: "my-tool", description: "Dashes", execute: () => "dash" },
				{ name: "my_tool", description: "Underscores", execute: () => "underscore" },
				{ name: "other-tool", execute: () => "first" },
				{ name: "other.tool", execute: () => "second" },
				{ name: "mcp__docs__search", execute: () => "mcp" },
			]);
			const result = await sandbox.execute(`
				try { ALL_TOOLS.push({}); } catch {}
				return {
					all: ALL_TOOLS,
					calls: [await tools.my_tool(), await tools["my-tool"](), await tools.other_tool(), await tools["other.tool"](), await tools.mcp__docs__search()],
				};
			`);
			expect(result).toMatchObject({
				ok: true,
				value: {
					all: [
						{ name: "my-tool", description: "Dashes" },
						{ name: "my_tool", description: "Underscores" },
						{ name: "other_tool", description: "" },
						{ name: "other.tool", description: "" },
						{ name: "mcp__docs__search", description: "" },
					],
					calls: ["underscore", "dash", "first", "second", "mcp"],
				},
			});
		});

		it("resolves exact namespace prefixes like flat keys and suggests callable spellings (PIF-401)", async () => {
			const sandbox = createSandbox([
				{ name: "mcp__dev-app__find", execute: () => "dash" },
				{ name: "mcp__dev_app__find", execute: () => "underscore" },
			]);
			const result = await sandbox.execute(`
				let hint;
				try { await tools.mcpDevAppFind(); } catch (error) { hint = error.message; }
				return [await tools.mcp.dev_app.find(), await tools.mcp["dev-app"].find(), hint];
			`);
			const suggested: unknown = expect.stringContaining('tools["mcp__dev-app__find"]');
			expect(result).toMatchObject({
				ok: true,
				value: ["underscore", "dash", suggested],
			});
		});

		it("passes undefined arguments and results through", async () => {
			const sandbox = createSandbox([echo]);
			const result = await sandbox.execute("return [typeof await tools.echo(), typeof await tools.echo(null)]");
			expect(result).toMatchObject({ ok: true, value: ["undefined", "object"] });
		});

		it("turns tool errors into catchable Errors in the script", async () => {
			const sandbox = createSandbox([
				{
					name: "fail",
					execute: () => {
						throw new Error("tool exploded");
					},
				},
			]);
			const result = await sandbox.execute(`
				try {
					await tools.fail();
					return "no error";
				} catch (error) {
					return { isError: error instanceof Error, message: error.message };
				}
			`);
			expect(result).toMatchObject({ ok: true, value: { isError: true, message: "tool exploded" } });
			expect(result.calls).toMatchObject([{ name: "fail", status: "error" }]);
		});

		it("aborts unawaited calls when the script returns", async () => {
			let aborted = false;
			const sandbox = createSandbox([
				{
					name: "slow",
					execute: (_args, { signal }) =>
						new Promise((_resolve, reject) => {
							signal.addEventListener("abort", () => {
								aborted = true;
								reject(new Error("aborted"));
							});
						}),
				},
			]);
			const result = await sandbox.execute("tools.slow(); return 'early'");
			expect(result).toMatchObject({ ok: true, value: "early" });
			expect(result.calls).toMatchObject([{ name: "slow", status: "cancelled" }]);
			expect(aborted).toBe(true);
		});

		it("calls the one tool a member names but for case and punctuation, as models trained on other harnesses write", async () => {
			const sandbox = createSandbox([echo, { name: "web-search", execute: () => "found" }]);
			const resolved = await sandbox.execute("return [tools.Echo === tools.echo, await tools.WebSearch({})];");
			expect(resolved).toMatchObject({ ok: true, value: [true, "found"] });
			const namespaced = createSandbox([{ name: "mcp__radius__members_list", execute: () => "members" }]);
			const member = await namespaced.execute("return await tools.mcp__radius.MembersList();");
			expect(member).toMatchObject({ ok: true, value: "members" });
			const models = newSandbox({ globals: [{ name: "models.classify", execute: () => "classified" }] });
			expect(await models.execute("return await models.Classify();")).toMatchObject({
				ok: true,
				value: "classified",
			});
		});

		it("names close matches when a script reads a tool that does not exist", async () => {
			const sandbox = createSandbox([
				echo,
				{ name: "e-cho", execute: () => "" },
				{ name: "web-search", execute: () => "" },
			]);
			const attempt = async (expression: string) => {
				const result = await sandbox.execute(`return ${expression};`);
				return result.ok ? result.value : result.error.message;
			};
			// Two tools are spelled `echo` but for punctuation: neither is called.
			expect(await attempt("tools.Echo")).toBe(
				'tools.Echo does not exist. Did you mean tools.echo, tools.e_cho? ALL_TOOLS lists every tool. Check for a member with "Echo" in tools.',
			);
			expect(await attempt("tools.search")).toContain("Did you mean tools.web_search?");
			const withApi = newSandbox({ tools: [echo], globals: [{ name: "api", spread: true, execute: () => "" }] });
			const missing = await withApi.execute("return tools.billing;");
			expect(missing.ok ? "" : missing.error.message).toContain('await api("billing") shows the APIs it may mean.');
			const unknown = await sandbox.execute("return await tools.nothing()");
			expect(unknown).toMatchObject({ ok: false, error: { kind: "script", name: "TypeError" }, calls: [] });
			expect(unknown.ok ? "" : unknown.error.message).toContain("Available: echo, e_cho, web_search.");
			expect(
				await attempt("['echo' in tools, 'nothing' in tools, String(tools.toString), JSON.stringify(tools)]"),
			).toEqual([true, false, "undefined", "{}"]);
		});

		it("explains non-callable tools without exposing them", async () => {
			const sandbox = newSandbox({
				tools: [echo],
				nonCallable: [
					{ name: "direct-query", reason: "model-only" },
					{ name: "disabled-query", jsName: "disabled", reason: "inactive" },
					{ name: "__proto__", reason: "inactive" },
					{ name: "echo", reason: "inactive" },
				],
			});
			const result = await sandbox.execute(`
				const names = ["direct-query", "direct_query", "disabled-query", "disabled", "__proto__"];
				const errors = names.map((name) => {
					try { tools[name](); } catch (error) { return error.name + ": " + error.message; }
				});
				return { errors, has: names.map((name) => name in tools), all: ALL_TOOLS, echo: await tools.Echo(7) };
			`);
			expect(result).toMatchObject({
				ok: true,
				value: {
					errors: [
						...["direct-query", "direct_query"].map(
							(name) =>
								`TypeError: tools.${name} cannot be called from a codemode script (direct-query is a direct model-only tool). Call direct-query directly outside codemode.`,
						),
						...["disabled-query", "disabled"].map(
							(name) =>
								`TypeError: tools.${name} cannot be called because disabled-query is inactive in this session.`,
						),
						"TypeError: tools.__proto__ cannot be called because __proto__ is inactive in this session.",
					],
					has: [false, false, false, false, false],
					all: [{ name: "echo", description: "" }],
					echo: 7,
				},
				calls: [{ name: "echo", status: "ok" }],
			});
		});

		it("says when the script's own declaration hides a global", async () => {
			const result = await createSandbox().execute('const text = text("a"); return text;');
			expect(result.ok ? "" : result.error.message).toBe(
				"text is not initialized: the script declares its own text, which hides the global text; name the variable differently",
			);
			const local = await createSandbox().execute("const value = later; const later = 1; return value;");
			expect(local.ok ? "" : local.error.message).toBe("later is not initialized");
		});

		it("respects exact inactive names in both flat and dotted tool lookups", async () => {
			const sandbox = newSandbox({
				tools: [{ name: "Lab__search", execute: () => "found" }],
				nonCallable: [{ name: "lab__search", reason: "inactive" }],
			});
			expect(await sandbox.execute("return [await tools.LAB__search(), await tools.Lab.search()];")).toMatchObject({
				ok: true,
				value: ["found", "found"],
			});
			for (const name of ["lab__search", "lab.search"]) {
				const result = await sandbox.execute(`return await tools.${name}();`);
				expect(result.ok ? "" : result.error.message).toContain("lab__search is inactive in this session");
				expect(result.calls).toHaveLength(0);
			}
		});

		it("reports an inactive namespace name on call without hiding its tools", async () => {
			const sandbox = newSandbox({
				tools: [{ name: "docs__search", execute: () => "found" }],
				nonCallable: [{ name: "docs", reason: "inactive" }],
			});
			const result = await sandbox.execute("return tools.docs();");
			expect(result.ok ? "" : result.error.message).toBe(
				"tools.docs cannot be called because docs is inactive in this session.",
			);
			expect(await sandbox.execute("return [await tools.docs__search(), await tools.docs.search()];")).toMatchObject(
				{
					ok: true,
					value: ["found", "found"],
				},
			);
			const pending = newSandbox({ nonCallable: [{ name: "docs", reason: "inactive" }] });
			expect(
				await pending.execute("return await tools.docs.search();", {
					pendingNamespaces: ["docs"],
					executePending: async (name) => name,
				}),
			).toMatchObject({ ok: true, value: "docs__search" });
		});

		it("reads a dotted namespace as the flat tool names below it", async () => {
			const sandbox = createSandbox([
				{ name: "mcp__radius__members_list", execute: () => "members" },
				{ name: "mcp__radius__orgs_list", execute: () => "orgs" },
			]);
			const result = await sandbox.execute(`
				return {
					calls: [await tools.mcp__radius.members_list(), await tools.mcp.radius.orgs_list(), await tools.mcp.radius__orgs_list()],
					truthy: Boolean(tools.mcp__radius),
					same: tools.mcp__radius === tools.mcp.radius,
					listed: ['mcp__radius' in tools, Object.keys(tools)],
					members: Object.keys(tools.mcp__radius),
				};
			`);
			expect(result).toMatchObject({
				ok: true,
				value: {
					calls: ["members", "orgs", "orgs"],
					truthy: true,
					same: true,
					listed: [false, ["mcp__radius__members_list", "mcp__radius__orgs_list"]],
					members: ["members_list", "orgs_list"],
				},
			});
			const typo = await sandbox.execute("return tools.mcp__radius.member_list;");
			expect(typo.ok ? "" : typo.error.message).toBe(
				'tools.mcp__radius.member_list does not exist. Available: members_list, orgs_list. ALL_TOOLS lists every tool. Check for a member with "member_list" in tools.mcp__radius.',
			);
			const called = await sandbox.execute('return await tools.mcp__radius({ query: "members" });');
			expect(called.ok ? "" : called.error.message).toBe(
				"tools.mcp__radius is a namespace, not a tool: call one of its tools, tools.mcp__radius.members_list(args). ALL_TOOLS lists every tool.",
			);
			const none = await sandbox.execute("return tools.mcp__radiu;");
			expect(none.ok ? "" : none.error.message).toContain("tools.mcp__radiu does not exist.");
		});

		it("calls a pending namespace's tools by name, however the script spells them", async () => {
			const sandbox = createSandbox([
				{ name: "mcp__radius__members_list", execute: () => "members" },
				{ name: "mcp__docs__list", execute: () => "listed" },
			]);
			const called: string[] = [];
			const pending = {
				pendingNamespaces: ["mcp__docs", "mcp__docs__deep"],
				executePending: async (name: string, args: unknown) => {
					called.push(name);
					return { name, args };
				},
			};
			const result = await sandbox.execute(
				`
				return [
					await tools.mcp__docs__search({ q: 1 }),
					await tools.mcp__docs.search({ q: 2 }),
					await tools.mcp.docs.search({ q: 3 }),
					await tools.MCP.Docs.Search({ q: 4 }),
					await tools.MCP__Docs__Search({ q: 5 }),
					// A tool already there wins over a pending call, also spelled otherwise.
					await tools.mcp.docs.List(),
					await tools.MCP.Radius.members_list(),
					// The longest pending namespace, and names below a pending tool's.
					await tools.mcp.docs.deep.x({ q: 6 }),
					await tools.mcp.docs.a.b({ q: 7 }),
					"mcp__docs__search" in tools,
				];
			`,
				pending,
			);
			expect(result).toMatchObject({
				ok: true,
				value: [
					{ name: "mcp__docs__search", args: { q: 1 } },
					{ name: "mcp__docs__search", args: { q: 2 } },
					{ name: "mcp__docs__search", args: { q: 3 } },
					// The namespace's name, the rest as written: the host matches it to a tool.
					{ name: "mcp__docs__Search", args: { q: 4 } },
					{ name: "mcp__docs__Search", args: { q: 5 } },
					"listed",
					"members",
					{ name: "mcp__docs__deep__x", args: { q: 6 } },
					{ name: "mcp__docs__a__b", args: { q: 7 } },
					false,
				],
			});
			expect(called).toHaveLength(7);
			const namespace = await sandbox.execute("return await tools.mcp__docs__deep({});", pending);
			expect(namespace).toMatchObject({ ok: true, value: { name: "mcp__docs__deep" } });
			const mcp = await sandbox.execute("return await tools.mcp({});", pending);
			expect(mcp.ok ? "" : mcp.error.message).toContain("tools.mcp is a namespace, not a tool");
			const other = await sandbox.execute("return tools.mcp__other__search;", pending);
			expect(other.ok ? "" : other.error.message).toContain("tools.mcp__other__search does not exist.");
			const without = await sandbox.execute("return tools.mcp__docs__search;");
			expect(without.ok ? "" : without.error.message).toContain("tools.mcp__docs__search does not exist.");
		});

		it("preserves function methods on pending tools and tool names on pending namespaces", async () => {
			const result = await createSandbox().execute(
				`return [
					await tools.mcp.docs.search.call(null, { q: 1 }),
					await tools.mcp.docs.search.apply(null, [{ q: 2 }]),
					await tools.mcp.docs.search.bind(null)({ q: 3 }),
					await tools.mcp.docs.apply({}),
				];`,
				{
					pendingNamespaces: ["mcp__docs"],
					executePending: async (name, args) => ({ name, args }),
				},
			);
			expect(result).toMatchObject({
				ok: true,
				value: [
					{ name: "mcp__docs__search", args: { q: 1 } },
					{ name: "mcp__docs__search", args: { q: 2 } },
					{ name: "mcp__docs__search", args: { q: 3 } },
					{ name: "mcp__docs__apply", args: {} },
				],
			});
		});

		it("matches a namespace's members in any spelling once its tools are there", async () => {
			const sandbox = createSandbox([{ name: "mcp__docs__search", execute: () => "found" }]);
			const result = await sandbox.execute("return [await tools.MCP.Docs.Search(), await tools.mcp.DOCS.search()];");
			expect(result).toMatchObject({ ok: true, value: ["found", "found"] });
		});

		it("supports register and unregister between executions", async () => {
			const sandbox = createSandbox();
			sandbox.registerTool(echo);
			expect(() => sandbox.registerTool(echo)).toThrow(/already registered/);
			expect(sandbox.tools.map((tool) => tool.name)).toEqual(["echo"]);
			expect(await sandbox.execute("return await tools.echo('a')")).toMatchObject({ ok: true, value: "a" });
			expect(sandbox.unregisterTool("echo")).toBe(true);
			expect(await sandbox.execute("return 'echo' in tools")).toMatchObject({ ok: true, value: false });
		});

		it("reflects mutable tool metadata changes on the next execution", async () => {
			const mutable: CodemodeTool = {
				name: "dynamic",
				description: "initial description",
				execute: () => "ok",
			};
			const sandbox = createSandbox([mutable]);
			expect(await sandbox.execute("return ALL_TOOLS.find((t) => t.name === 'dynamic')?.description")).toMatchObject(
				{
					ok: true,
					value: "initial description",
				},
			);
			mutable.description = "updated description";
			expect(
				await sandbox.execute(
					"return { name: ALL_TOOLS[0]?.name, desc: ALL_TOOLS[0]?.description, ok: await tools.dynamic() }",
				),
			).toMatchObject({
				ok: true,
				value: { name: "dynamic", desc: "updated description", ok: "ok" },
			});
		});
	});

	describe("globals", () => {
		it("exposes globals as top-level functions without recording them as calls", async () => {
			const seen: unknown[] = [];
			const sandbox = newSandbox({
				tools: [echo],
				globals: [
					{
						name: "attach",
						execute: (args) => {
							seen.push(args);
						},
					},
				],
			});
			const result = await sandbox.execute(`
				await attach({ ref: 1 });
				attach("not awaited");
				return [typeof attach, typeof globalThis.attach, await tools.echo(2)];
			`);
			expect(result).toMatchObject({ ok: true, value: ["function", "function", 2] });
			expect(result.calls.map((call) => call.name)).toEqual(["echo"]);
			// Messages are handled in order, so an unawaited global still runs before the script settles.
			expect(seen).toEqual([{ ref: 1 }, "not awaited"]);
		});

		it("groups namespaced globals and spreads arguments on request", async () => {
			const seen: unknown[] = [];
			const sandbox = newSandbox({
				globals: [
					{
						name: "models.list",
						spread: true,
						execute: (args) => {
							seen.push(args);
						},
					},
					{ name: "models.first", execute: (args) => args },
				],
			});
			const result = await sandbox.execute(`
				await models.list("classifier", undefined, 3);
				await models.list();
				try { models.extra = 1; } catch {}
				return [Object.keys(models), await models.first("a", "ignored"), "extra" in models];
			`);
			expect(result).toMatchObject({ ok: true, value: [["list", "first"], "a", false] });
			// undefined array elements become null in the JSON round trip.
			expect(seen).toEqual([["classifier", null, 3], []]);
		});

		it("names the members of a namespace when a script reads one that does not exist", async () => {
			const execute = () => undefined;
			const sandbox = newSandbox({
				globals: [
					{ name: "models.classify", execute },
					{ name: "models.generateImages", execute },
				],
			});
			const result = await sandbox.execute("await models.generateImage();");
			expect(result.ok).toBe(false);
			if (result.ok) {
				return;
			}
			expect(result.error.message).toBe(
				'models.generateImage does not exist. Did you mean models.generateImages? Check for a member with "generateImage" in models.',
			);
		});

		it("rejects invalid and reserved global names", () => {
			const execute = () => undefined;
			expect(() =>
				newSandbox({
					globals: [
						{ name: "models", execute },
						{ name: "models.list", execute },
					],
				}),
			).toThrow(/conflicts with the namespace/);
			for (const name of [
				"a.b.c",
				"a.",
				".a",
				"a.not-valid",
				"not-valid",
				"tools",
				"tools.x",
				"console",
				"show",
				"store",
				"store.x",
				"load",
				// QuickJS built-ins are reserved as globals and namespace roots (W2-S25-13).
				"Math",
				"Math.x",
				"Object",
				"Object.keys",
				"performance",
				"performance.mark",
				"JSON",
				"Promise",
				"queueMicrotask",
				"undefined",
			]) {
				expect(() => newSandbox({ globals: [{ name, execute }] }), name).toThrow(/Invalid global/);
			}
			expect(() =>
				newSandbox({
					globals: [
						{ name: "fetch", execute },
						{ name: "setTimeout", execute },
					],
				}),
			).not.toThrow();
		});
	});
});
