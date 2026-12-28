import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { DefaultResourceLoader, type DefaultResourceLoaderOptions } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { createChangeWorkingDirExtension } from "../../src/extensions/change-working-dir/index.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

function requireDefined<T>(value: T | undefined | null, label: string): T {
	if (value === undefined || value === null) {
		throw new Error(`expected ${label}`);
	}
	return value;
}

describe("PIF-363: path-scoped instructions in SDK requests", () => {
	let harness!: Harness;
	let session!: AgentSession;
	const activeHarnesses: Harness[] = [];
	const activeSessions: AgentSession[] = [];
	let root: string;
	let repo: string;
	let sub: string;
	const requests: TranscriptContext[] = [];

	afterEach(async () => {
		while (activeSessions.length > 0) {
			await activeSessions.pop()?.dispose();
		}
		while (activeHarnesses.length > 0) {
			activeHarnesses.pop()?.cleanup();
		}
		requests.length = 0;
	});

	async function setup(options?: Partial<DefaultResourceLoaderOptions>, workspaceInstruction?: string) {
		await prepareWorkspace(workspaceInstruction);
		await startSession(root, options);
	}

	async function prepareWorkspace(workspaceInstruction = "workspace instruction") {
		harness = await createHarness();
		activeHarnesses.push(harness);
		root = join(realpathSync(harness.tempDir), "workspace");
		repo = join(root, "repo");
		sub = join(repo, "sub");
		mkdirSync(sub, { recursive: true });
		if (workspaceInstruction !== "") {
			writeFileSync(join(root, "AGENTS.md"), workspaceInstruction);
		}
		writeFileSync(join(repo, "AGENTS.md"), "shadowed instruction");
		writeFileSync(join(repo, "AGENTS.override.md"), "\uFEFFrepo instruction");
		writeFileSync(join(sub, "CLAUDE.MD"), "child instruction");
		writeFileSync(join(sub, "file"), "file contents");
	}

	async function startSession(
		cwd: string,
		options: Partial<DefaultResourceLoaderOptions> = {},
		sessionManager = SessionManager.inMemory(cwd),
	) {
		const agentDir = join(root, "..", "agent");
		mkdirSync(agentDir);
		writeFileSync(join(agentDir, "AGENTS.md"), "agent instruction");
		const settingsManager = options.settingsManager ?? SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			extensionFactories: [createChangeWorkingDirExtension(), createCodemodeExtension({ models: false })],
			...options,
		});
		await resourceLoader.reload();
		const created = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader,
			settingsManager,
			model: harness.getModel(),
			modelRuntime: harness.session.modelRuntime,
			sessionManager,
		});
		session = created.session;
		activeSessions.push(session);
		await session.bindExtensions({});
		session.setActiveToolsByName(["read", "ls", "grep", "find", "edit", "write", "bash", "change_dir", "codemode"]);
	}

	function capture(response: ReturnType<typeof fauxAssistantMessage>) {
		return (context: TranscriptContext) => {
			requests.push(context);
			return response;
		};
	}

	async function run(...calls: ReturnType<typeof fauxToolCall>[]) {
		harness.setResponses([
			...(calls.length > 0 ? [capture(fauxAssistantMessage(calls, { stopReason: "toolUse" }))] : []),
			capture(fauxAssistantMessage("done")),
		]);
		await session.prompt("go");
		expect(session.getLastAssistantText()).toBe("done");
		return requireDefined(requests.at(-1), "last captured request");
	}

	function instructions(context: TranscriptContext) {
		return context.messages
			.filter((m) => m.role === "user")
			.map(getMessageText)
			.join("\n");
	}

	describe("live global instructions", () => {
		function contextSection(request: TranscriptContext) {
			return getCurrentSystemMessage(request.messages)?.sections?.project_context;
		}

		it("updates the same session before hooks, tool continuations and retries without rewriting the prefix", async () => {
			const starts: string[] = [];
			const effective: string[] = [];
			const projected: string[] = [];
			let review!: () => string;
			await setup({
				settingsManager: SettingsManager.inMemory({ retry: { enabled: true, baseDelayMs: 1 } }),
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
							starts.push(systemPromptOptions.contextFiles[0].content);
							review = () =>
								requireDefined(ctx.getContextFilesForDirectory?.(root), "getContextFilesForDirectory")[0]
									.content;
							systemPromptOptions.sections.extra = "run guidance";
						});
						pi.on(
							"context_with_system",
							({ messages }, ctx) => {
								const contextFiles = requireDefined(
									ctx.getEffectiveSystemPromptOptions?.().contextFiles,
									"effective contextFiles",
								);
								effective.push(contextFiles[0].content);
								projected.push(getCurrentSystemPrompt(messages));
							},
							{ readOnly: true },
						);
					},
				],
			});
			const path = join(session.agentDir, "AGENTS.md");
			const first = await run();
			writeFileSync(path, "new run");
			writeFileSync(join(root, "AGENTS.md"), "not reloaded");
			expect(review()).toBe("agent instruction");
			harness.setResponses([
				(context) => {
					requests.push(context);
					writeFileSync(path, "after tool");
					return fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], { stopReason: "toolUse" });
				},
				(context) => {
					requests.push(context);
					writeFileSync(path, "on retry");
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
				},
				capture(fauxAssistantMessage("done")),
			]);
			await session.prompt("continue");
			expect(review()).toBe("on retry");
			const last = await run();
			expect(starts).toEqual(["agent instruction", "new run", "on retry"]);
			expect(effective).toEqual(["agent instruction", "new run", "after tool", "on retry", "on retry"]);
			expect(projected).toEqual(requests.map(({ messages }) => getCurrentSystemPrompt(messages)));
			for (const [i, prompt] of projected.entries()) {
				expect(contextSection(requests[i])).toContain(effective[i]);
				expect(prompt).toContain("workspace instruction");
				expect(prompt).toContain("run guidance");
			}
			expect(last.messages[0]).toEqual(first.messages[0]);
			const patches = session.messages.flatMap((m) => (m.role === "system" && m.sections ? [m.sections] : []));
			expect(patches.slice(1).map(Object.keys)).toEqual([
				["project_context"],
				["project_context"],
				["project_context"],
			]);
		});

		it("refreshes a restored global file with startup precedence while keeping the saved local snapshot", async () => {
			await setup();
			await run();
			const path = join(session.agentDir, "AGENTS.md");
			const override = join(session.agentDir, "AGENTS.override.md");
			const hold = await session.acquireWorkingSession();
			await hold.release();
			await session.dispose();
			writeFileSync(override, "\uFEFFglobal override");
			writeFileSync(join(root, "AGENTS.md"), "not reloaded");
			({ session } = await createAgentSession({
				workingSession: hold.state,
				modelRuntime: harness.session.modelRuntime,
			}));
			activeSessions.push(session);
			await session.bindExtensions({});
			const contents = async () => {
				await run();
				return requireDefined(session.getEffectiveSystemPromptOptions().contextFiles, "contextFiles").map(
					(file) => file.content,
				);
			};
			expect(await contents()).toEqual(["global override", "workspace instruction"]);
			rmSync(override);
			expect(await contents()).toEqual(["agent instruction", "workspace instruction"]);
			rmSync(path);
			expect(await contents()).toEqual(["workspace instruction"]);
			writeFileSync(path, "recreated");
			expect(await contents()).toEqual(["recreated", "workspace instruction"]);
		});

		async function runEmptyGlobalList(filtered: boolean) {
			await setup(
				{
					extensionFactories: [
						(pi) => {
							pi.on("before_agent_start", ({ systemPromptOptions }) => {
								if (filtered) {
									systemPromptOptions.contextFiles = [];
								}
							});
							pi.on("tool_result", () => {
								writeFileSync(join(session.agentDir, "AGENTS.md"), "new global");
							});
						},
					],
				},
				"",
			);
			rmSync(join(session.agentDir, "AGENTS.md"));
			const continuation = await run(fauxToolCall("ls", {}));
			expect(contextSection(requests[0])).toBeUndefined();
			return continuation;
		}

		it("handles a new global file with an empty filtered list", async () => {
			const continuation = await runEmptyGlobalList(true);
			expect(contextSection(continuation)).toBeUndefined();
		});

		it("handles a new global file with an empty inherited list", async () => {
			const continuation = await runEmptyGlobalList(false);
			expect(contextSection(continuation)).toContain("new global");
		});

		async function runExtensionOverride(kind: "file" | "filter" | "section" | "prompt") {
			await setup({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", (event) => {
							if (event.messageType !== "user" || event.prompt !== "replace") {
								return;
							}
							if (kind === "prompt") {
								return { systemPrompt: "replacement" };
							}
							if (kind === "filter") {
								event.systemPromptOptions.contextFiles = [];
							} else if (kind === "section") {
								event.systemPromptOptions.sections.project_context = "replacement";
							} else {
								event.systemPromptOptions.contextFiles[0].content = "replacement";
							}
						});
					},
				],
			});
			if (kind === "filter") {
				rmSync(join(session.agentDir, "AGENTS.md"));
			}
			harness.setResponses([
				() => {
					writeFileSync(join(session.agentDir, "AGENTS.md"), "new file");
					return fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" });
				},
				capture(fauxAssistantMessage("done")),
			]);
			await session.prompt("replace");
		}

		it("keeps an extension's file override for this run only", async () => {
			await runExtensionOverride("file");
			expect(contextSection(requests[0])).toContain("replacement");
			expect(getCurrentSystemPrompt(requests[0].messages)).not.toContain("\nnew file\n");
			expect(contextSection(await run())).toContain("new file");
		});

		it("keeps an extension's filter override for this run only", async () => {
			await runExtensionOverride("filter");
			expect(contextSection(requests[0])).toBeUndefined();
			expect(getCurrentSystemPrompt(requests[0].messages)).not.toContain("\nnew file\n");
			expect(contextSection(await run())).toContain("new file");
		});

		it("keeps an extension's section override for this run only", async () => {
			await runExtensionOverride("section");
			expect(contextSection(requests[0])).toContain("replacement");
			expect(getCurrentSystemPrompt(requests[0].messages)).not.toContain("\nnew file\n");
			expect(contextSection(await run())).toContain("new file");
		});

		it("keeps an extension's prompt override for this run only", async () => {
			await runExtensionOverride("prompt");
			expect(getCurrentSystemPrompt(requests[0].messages)).toBe("replacement");
			expect(getCurrentSystemPrompt(requests[0].messages)).not.toContain("\nnew file\n");
			expect(contextSection(await run())).toContain("new file");
		});
	});

	describe("PIF-401: visible context files for an extension", () => {
		it("keeps startup order and selects only the requested directory's delivered rules after change_dir", async () => {
			await setup();
			const ctx = session.extensionRunner.createContext();
			const getContextFiles = (dir: string) =>
				requireDefined(ctx.getContextFilesForDirectory?.(dir), "getContextFilesForDirectory");
			const sibling = join(root, "repo-other");
			mkdirSync(sibling);
			writeFileSync(join(sibling, "AGENTS.md"), "sibling rule");
			await run(fauxToolCall("change_dir", { path: sibling }));
			const result = await run(fauxToolCall("change_dir", { path: sub }));
			expect(instructions(result)).toMatch(/sibling rule.*repo instruction.*child instruction/s);
			expect(session.executionCwd).toBe(sub);
			const startup = requireDefined(session.getEffectiveSystemPromptOptions().contextFiles, "startup contextFiles");
			expect(startup.map((file) => file.content)).toEqual(["agent instruction", "workspace instruction"]);
			writeFileSync(join(repo, "AGENTS.override.md"), "not yet delivered");
			expect(getContextFiles(sub).map((file) => file.content)).toEqual([
				"agent instruction",
				"workspace instruction",
				"repo instruction",
				"child instruction",
			]);
			expect(getContextFiles(sibling)).toEqual([
				...startup,
				{ path: join(sibling, "AGENTS.md"), content: "sibling rule" },
			]);
			expect(getContextFiles(root)).toEqual(startup);
		});

		it("uses the stamped full read, then the replacement and removal on the active branch", async () => {
			await setup();
			const ctx = session.extensionRunner.createContext();
			const getContextFiles = (dir: string) =>
				requireDefined(ctx.getContextFilesForDirectory?.(dir), "getContextFilesForDirectory");
			const path = join(sub, "CLAUDE.MD");
			await run(fauxToolCall("read", { path }));
			const before = requireDefined(session.sessionManager.getLeafId(), "leaf id");
			rmSync(path);
			rmSync(join(repo, "AGENTS.override.md"));
			writeFileSync(join(root, "AGENTS.md"), "revised workspace");
			const contents = () => getContextFiles(sub).map((file) => file.content);
			const original = ["agent instruction", "workspace instruction", "repo instruction", "child instruction"];
			expect(contents()).toEqual(original);
			await run(fauxToolCall("ls", { path: sub }));
			expect(contents()).toEqual(["agent instruction", "revised workspace", "shadowed instruction"]);
			expect(getContextFiles(dirname(root))).toEqual(session.getEffectiveSystemPromptOptions().contextFiles);
			await session.navigateTree(before);
			expect(contents()).toEqual(original);
		});

		it("resolves a compact checkout binding to the version visible when it was issued", async () => {
			await setup();
			const worktree = addWorktree();
			const target = join(worktree, "repo");
			mkdirSync(target);
			const path = join(target, "AGENTS.override.md");
			writeFileSync(path, "repo instruction");
			await run(fauxToolCall("ls", { path: repo }));
			const linked = await run(fauxToolCall("ls", { path: target }));
			expect(instructions(linked)).toContain(`for ${JSON.stringify(target)} match ${JSON.stringify(repo)}`);
			writeFileSync(join(repo, "AGENTS.override.md"), "changed source");
			await run(fauxToolCall("ls", { path: repo }));
			const ctx = session.extensionRunner.createContext();
			const getContextFiles = (dir: string) =>
				requireDefined(ctx.getContextFilesForDirectory?.(dir), "getContextFilesForDirectory");
			expect(getContextFiles(target).at(-1)).toEqual({ path, content: "repo instruction" });
			expect(getContextFiles(repo).at(-1)?.content).toBe("changed source");
		});

		it("preserves SDK files sharing a directory and respects the effective prompt", async () => {
			const snapshots: string[][] = [];
			const files = [
				{ path: "virtual/first", content: "first" },
				{ path: "virtual/second", content: "second" },
			];
			await setup({
				agentsFilesOverride: () => ({ agentsFiles: files }),
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", (event, ctx) => {
							event.systemPromptOptions.sections.project_context = "custom project context";
							const found = requireDefined(
								ctx.getContextFilesForDirectory?.(sub),
								"getContextFilesForDirectory",
							);
							snapshots.push(found.map((file) => file.content));
						});
						pi.on("agent_start", (_event, ctx) => {
							const found = requireDefined(
								ctx.getContextFilesForDirectory?.(sub),
								"getContextFilesForDirectory",
							);
							snapshots.push(found.map((file) => file.content));
						});
					},
				],
			});
			const ctx = session.extensionRunner.createContext();
			expect(requireDefined(ctx.getContextFilesForDirectory?.(sub), "getContextFilesForDirectory")).toEqual(files);
			await run();
			expect(snapshots).toEqual([[], []]);
		});
	});

	it.each(["changed", "added", "removed"])(
		"reviews %s launch instructions before editing after restore (PIF-375)",
		async (change) => {
			await setup({}, change === "added" ? "" : "workspace instruction");
			const path = join(root, "AGENTS.md");
			const target = join(root, "target");
			writeFileSync(target, "original");
			const hold = await session.acquireWorkingSession();
			await hold.release();
			await session.dispose();
			if (change === "removed") {
				rmSync(path);
			} else {
				writeFileSync(path, "updated workspace instruction");
			}

			const restored = await createAgentSession({
				workingSession: hold.state,
				modelRuntime: harness.session.modelRuntime,
			});
			session = restored.session;
			activeSessions.push(session);
			await session.bindExtensions({});
			const edit = () => fauxToolCall("edit", { path: target, edits: [{ oldText: "original", newText: "edited" }] });
			const review = await run(edit());
			const prompt = getCurrentSystemPrompt(requests[0].messages);
			expect(prompt.includes("workspace instruction")).toBe(change !== "added");
			expect(prompt).not.toContain("updated workspace instruction");
			expect(readFileSync(target, "utf8")).toBe("original");
			expect(instructions(review)).toContain(
				change === "removed" ? "no longer apply" : "updated workspace instruction",
			);
			await run(edit());
			expect(readFileSync(target, "utf8")).toBe("edited");
		},
	);

	it("uses launch precedence in outer-to-inner order and outside the cached head", async () => {
		await setup();
		const result = await run(fauxToolCall("change_dir", { path: "repo/sub" }), fauxToolCall("ls", {}));
		expect(session.executionCwd).toBe(sub);
		expect(result.messages[0]).toEqual(requests[0].messages[0]);
		const head = getCurrentSystemPrompt(result.messages);
		expect(head).toContain("workspace instruction");
		expect(head).toContain("agent instruction");
		expect(head).not.toContain("repo instruction");
		const text = instructions(result);
		expect(text).toContain(join(repo, "AGENTS.override.md"));
		expect(text.toUpperCase()).toContain(join(sub, "CLAUDE.MD").toUpperCase());
		expect(text).toMatch(/repo instruction.*child instruction/s);
		expect(text).not.toMatch(/shadowed instruction|workspace instruction|agent instruction|\uFEFF/);
		expect(text.match(/child instruction/g)).toHaveLength(1);
		expect(session.settingsManager.isProjectTrusted()).toBe(true);
	});

	it.each([
		fauxToolCall("read", { path: "repo/sub/file" }),
		fauxToolCall("grep", { path: "repo/sub/file", pattern: "contents" }),
		fauxToolCall("ls", { path: "repo/sub" }),
		fauxToolCall("find", { path: "repo/sub", pattern: "*" }),
	])("uses only the explicit $name target without change_dir", async (call) => {
		await setup({ extensionFactories: [] });
		const result = await run(call);
		expect(instructions(result)).toMatch(/repo instruction.*child instruction/s);
		expect(session.executionCwd).toBe(root);
	});

	it.each(["native", "unwrapped"])(
		"checks the selected spelling for %s discovery and edit preflight",
		async (mode) => {
			await setup(mode === "native" ? {} : { extensionFactories: [] });
			const dir = join(repo, "my notes");
			mkdirSync(dir);
			writeFileSync(join(dir, "AGENTS.md"), "notes instruction");
			writeFileSync(join(dir, "file"), "original");
			const path = "repo/my\u00a0notes";
			const result = await run(fauxToolCall("ls", { path }));
			expect(instructions(result)).toContain("notes instruction");
			writeFileSync(join(dir, "AGENTS.md"), "updated rule");
			const edit = () =>
				fauxToolCall("edit", { path: `${path}/file`, edits: [{ oldText: "original", newText: "edited" }] });
			expect(instructions(await run(edit()))).toContain("updated rule");
			expect(readFileSync(join(dir, "file"), "utf8")).toBe("original");
			await run(edit());
			expect(readFileSync(join(dir, "file"), "utf8")).toBe("edited");
		},
	);

	it("observes discarded Codemode calls without changing their typed value, including a later nested directory switch", async () => {
		await setup();
		const result = await run(
			fauxToolCall("codemode", {
				code: `
			await tools.change_dir({path:"repo"});
			const data = await tools.read({path:"sub/file"});
			await tools.change_dir({path:".."});
			return data === "file contents";
		`,
			}),
		);
		expect(
			result.messages
				.filter((m) => m.role === "toolResult")
				.map(getMessageText)
				.join(""),
		).toMatch(/true$/);
		expect(session.executionCwd).toBe(root);
		expect(instructions(result)).toMatch(/repo instruction.*child instruction/s);
	});

	it("redelivers changed instructions, including a revert, without duplicating unchanged ancestors", async () => {
		await setup();
		const read = () => run(fauxToolCall("read", { path: "repo/sub/file" }));
		await read();
		await read();
		writeFileSync(join(sub, "CLAUDE.MD"), "other instruction");
		await read();
		writeFileSync(join(sub, "CLAUDE.MD"), "child instruction");
		const text = instructions(await read());
		expect(text.match(/repo instruction/g)).toHaveLength(1);
		expect(text.match(/child instruction/g)).toHaveLength(2);
		expect(text).toMatch(/child instruction.*other instruction.*child instruction/s);
	});

	it("counts a complete visible instruction read once, but not a partial read or an unseen sibling result", async () => {
		await setup();
		const path = join(sub, "CLAUDE.MD");
		writeFileSync(path, "first rule\nsecond rule");
		session.agent.toolExecution = "sequential";
		const write = () => fauxToolCall("write", { path: "repo/sub/new", content: "ok" });
		const full = await run(fauxToolCall("read", { path }), write());
		expect(existsSync(join(sub, "new"))).toBe(false);
		expect(
			full.messages
				.map(getMessageText)
				.join("")
				.match(/second rule/g),
		).toHaveLength(1);
		await run(write());
		expect(readFileSync(join(sub, "new"), "utf8")).toBe("ok");
		writeFileSync(path, "first rule\ndifferent second rule");
		expect(instructions(await run(fauxToolCall("read", { path, limit: 1 })))).toContain("different second rule");
	});

	it("remembers the version delivered by a direct read after a revert or deletion", async () => {
		await setup();
		const path = join(sub, "CLAUDE.MD");
		await run(fauxToolCall("ls", { path: sub }));
		writeFileSync(path, "direct version");
		await run(fauxToolCall("read", { path }));
		writeFileSync(path, "child instruction");
		const reverted = await run(fauxToolCall("write", { path: join(sub, "new"), content: "no" }));
		expect(existsSync(join(sub, "new"))).toBe(false);
		expect(instructions(reverted).match(/child instruction/g)).toHaveLength(2);
		const sibling = join(root, "other");
		mkdirSync(sibling);
		const other = join(sibling, "AGENTS.md");
		writeFileSync(other, "removed after reading");
		await run(fauxToolCall("read", { path: other }));
		rmSync(other);
		expect(instructions(await run(fauxToolCall("ls", { path: sibling })))).toContain("no longer apply");
	});

	const runSiblingSharedTarget = async (tool: "ls" | "read") => {
		await setup();
		const shared = join(root, "shared");
		writeFileSync(shared, "shared rule");
		for (const name of ["a", "b"]) {
			mkdirSync(join(root, name));
			symlinkSync(shared, join(root, name, "AGENTS.md"));
		}
		const first = tool === "ls" ? "a" : "a/AGENTS.md";
		const result = await run(fauxToolCall(tool, { path: first }), fauxToolCall("ls", { path: "b" }));
		expect(
			result.messages
				.map(getMessageText)
				.join("")
				.match(/shared rule/g),
		).toHaveLength(2);
		return result;
	};

	it("keeps sibling instruction scopes distinct after ls of a shared target", async () => {
		const result = await runSiblingSharedTarget("ls");
		expect(instructions(result)).toContain(join(root, "a", "AGENTS.md"));
		expect(instructions(result)).toContain(join(root, "b", "AGENTS.md"));
	});

	it("keeps sibling instruction scopes distinct after read of a shared target", async () => {
		const result = await runSiblingSharedTarget("read");
		expect(instructions(result)).toContain(join(root, "b", "AGENTS.md"));
	});

	it("withdraws removed files and loads a newly exposed fallback", async () => {
		await setup();
		const list = () => run(fauxToolCall("ls", { path: sub }));
		await list();
		rmSync(join(repo, "AGENTS.override.md"));
		rmSync(join(sub, "CLAUDE.MD"));
		const text = instructions(await list());
		expect(text).toContain("shadowed instruction");
		expect(text).toContain("no longer apply");
		expect(instructions(await list()).match(/no longer apply/g)).toHaveLength(1);
	});

	it("stops edits in the discovering batch, including a caught nested write, and permits a reviewed retry", async () => {
		await setup();
		const path = "repo/sub/new/file";
		const write = () => fauxToolCall("write", { path, content: "created" });
		const result = await run(
			fauxToolCall("read", { path: "repo/sub/file" }),
			write(),
			fauxToolCall("codemode", { code: `try { await tools.write({path:"${path}",content:"nested"}); } catch {}` }),
		);
		expect(existsSync(join(sub, "new"))).toBe(false);
		expect(instructions(result).match(/child instruction/g)).toHaveLength(1);
		expect(
			result.messages
				.filter((m) => m.role === "toolResult" && m.isError)
				.map(getMessageText)
				.join(""),
		).toContain("No files changed");
		await run(write());
		expect(readFileSync(join(root, path), "utf8")).toBe("created");
		writeFileSync(join(sub, "CLAUDE.MD"), "new rule");
		const changed = await run(fauxToolCall("edit", { path, edits: [{ oldText: "created", newText: "edited" }] }));
		expect(instructions(changed)).toContain("new rule");
		expect(readFileSync(join(root, path), "utf8")).toBe("created");
	});

	it("honors noContextFiles for directory changes, discovery and first-touch writes", async () => {
		await setup({ noContextFiles: true });
		const result = await run(
			fauxToolCall("change_dir", { path: "repo/sub" }),
			fauxToolCall("write", { path: "new", content: "ok" }),
			fauxToolCall("read", { path: "file" }),
		);
		expect(readFileSync(join(sub, "new"), "utf8")).toBe("ok");
		expect(instructions(result)).not.toContain("instruction");
		expect(getCurrentSystemPrompt(result.messages)).not.toContain("workspace instruction");
		expect(getCurrentSystemPrompt(result.messages)).not.toContain("agent instruction");
	});

	it("never infers file targets from shell text or failed calls", async () => {
		await setup();
		const result = await run(
			fauxToolCall("bash", { command: "echo repo/sub/file" }),
			fauxToolCall("read", { path: "repo/sub/missing" }),
		);
		expect(instructions(result)).not.toContain("instruction");
	});

	it("preserves startup context but skips new scopes for a declined project", async () => {
		const settingsManager = SettingsManager.inMemory();
		settingsManager.setProjectTrusted(false);
		await setup({ settingsManager });
		const result = await run(fauxToolCall("change_dir", { path: "repo/sub" }));
		expect(getCurrentSystemPrompt(result.messages)).toContain("workspace instruction");
		expect(instructions(result)).not.toContain("child instruction");
	});

	it("does not circumvent an SDK context filter", async () => {
		await setup({ agentsFilesOverride: () => ({ agentsFiles: [] }) });
		const result = await run(fauxToolCall("read", { path: "repo/sub/file" }));
		expect(getCurrentSystemPrompt(result.messages)).not.toContain("workspace instruction");
		expect(getCurrentSystemPrompt(result.messages)).not.toContain("agent instruction");
		expect(instructions(result)).not.toContain("child instruction");
	});

	function addWorktree() {
		const worktree = join(root, "..", "worktrees", "feature");
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", ...args], {
				cwd: root,
				stdio: "pipe",
			});
		writeFileSync(join(root, "file"), "original");
		git("init", "-b", "main");
		git("add", "AGENTS.md", "file");
		git("commit", "-m", "instructions");
		git("worktree", "add", "--detach", worktree);
		return worktree;
	}

	describe.each(["main", "linked"])("from the %s checkout", (from) => {
		it.each(["read", "ls", "find", "grep"] as const)(
			"loads the other checkout's rules on %s before editing",
			async (tool) => {
				await prepareWorkspace();
				const worktree = addWorktree();
				const [cwd, target] = from === "main" ? [root, worktree] : [worktree, root];
				await startSession(cwd);
				const rules = join(target, "AGENTS.md");
				writeFileSync(rules, "target instruction");
				writeFileSync(join(dirname(target), "AGENTS.md"), "outside instruction");
				const path = join(target, "file");
				const alias = join(cwd, "alias");
				symlinkSync(target, alias);
				const args = {
					read: { path: join(alias, "file") },
					ls: { path: target },
					find: { path: target, pattern: "*" },
					grep: { path: target, pattern: "original" },
				};
				const text = instructions(await run(fauxToolCall(tool, args[tool])));
				expect(text).toContain(`${JSON.stringify(rules)}:\ntarget instruction`);
				expect(text).not.toContain("outside instruction");
				await run(fauxToolCall("edit", { path, edits: [{ oldText: "original", newText: "edited" }] }));
				expect(readFileSync(path, "utf8")).toBe("edited");
			},
		);
	});

	it("respects a saved grant narrower than the linked checkout", async () => {
		await prepareWorkspace();
		await startSession(addWorktree());
		new ProjectTrustStore(session.agentDir).set(repo, true);
		const text = instructions(await run(fauxToolCall("ls", { path: repo })));
		expect(text).toContain("repo instruction");
		expect(text).not.toContain(join(root, "AGENTS.md"));
	});

	it("never extends discovery to a denied worktree, a copied gitfile, or an unrelated repository", async () => {
		await setup({ settingsManager: SettingsManager.inMemory({ defaultProjectTrust: "always" }) });
		const worktree = addWorktree();
		writeFileSync(join(worktree, "AGENTS.md"), "denied instruction");
		new ProjectTrustStore(session.agentDir).set(worktree, false);
		const copy = join(root, "..", "copy");
		mkdirSync(copy);
		writeFileSync(join(copy, ".git"), readFileSync(join(worktree, ".git")));
		writeFileSync(join(copy, "AGENTS.md"), "copied instruction");
		const other = join(root, "..", "other");
		execFileSync("git", ["init", "-q", other]);
		writeFileSync(join(other, "AGENTS.md"), "workspace instruction");
		writeFileSync(join(other, "file"), "original");
		const result = await run(
			fauxToolCall("ls", { path: worktree }),
			fauxToolCall("ls", { path: copy }),
			fauxToolCall("read", { path: join(other, "file") }),
		);
		expect(instructions(result)).not.toContain("instruction");
		const path = join(other, "file");
		const review = await run(fauxToolCall("edit", { path, edits: [{ oldText: "original", newText: "edited" }] }));
		expect(instructions(review)).toContain(join(other, "AGENTS.md"));
		expect(readFileSync(path, "utf8")).toBe("original");
	});

	it.each(["changed", "deleted"])("reviews %s worktree rules after discovery", async (change) => {
		await setup();
		const worktree = addWorktree();
		const rules = join(worktree, "AGENTS.md");
		const path = join(worktree, "file");
		const discovery = await run(fauxToolCall("read", { path }));
		expect(getCurrentSystemPrompt(discovery.messages)).toContain("workspace instruction");
		expect(instructions(discovery)).toContain(
			`Repository instructions for ${JSON.stringify(worktree)} match ${JSON.stringify(root)} already in context and apply identically.`,
		);
		expect(instructions(discovery)).not.toContain("workspace instruction");

		if (change === "deleted") {
			rmSync(rules);
		} else {
			writeFileSync(rules, "Workspace instruction");
		}
		const edit = () => fauxToolCall("edit", { path, edits: [{ oldText: "original", newText: "edited" }] });
		const review = instructions(await run(edit()));
		expect(review).toContain(
			change === "deleted"
				? `The instructions at ${JSON.stringify(rules)} no longer apply`
				: "Workspace instruction",
		);
		expect(readFileSync(path, "utf8")).toBe("original");
		await run(edit());
		expect(readFileSync(path, "utf8")).toBe("edited");
	});

	it("passes through a first-touch edit in a linked worktree with identical instructions and emits a compact binding", async () => {
		await setup();
		const worktree = addWorktree();
		const rules = join(worktree, "AGENTS.md");
		const path = join(worktree, "new");
		const bindingLine = `Repository instructions for ${JSON.stringify(worktree)} match ${JSON.stringify(root)} already in context and apply identically.`;

		const first = await run(fauxToolCall("write", { path, content: "ok" }));
		expect(readFileSync(path, "utf8")).toBe("ok");
		expect(instructions(first)).toContain(bindingLine);
		expect(instructions(first)).not.toContain("workspace instruction");

		// A follow-up edit in the same worktree does not duplicate the binding.
		const second = await run(fauxToolCall("edit", { path, edits: [{ oldText: "ok", newText: "v2" }] }));
		expect(readFileSync(path, "utf8")).toBe("v2");
		expect(instructions(second).split(bindingLine).length - 1).toBe(1);

		// Modifying the worktree's AGENTS.md later still blocks and delivers the full review.
		writeFileSync(rules, "diverged worktree rule");
		const edit = () => fauxToolCall("edit", { path, edits: [{ oldText: "v2", newText: "v3" }] });
		const diverged = await run(edit());
		expect(readFileSync(path, "utf8")).toBe("v2");
		expect(instructions(diverged)).toContain(`${JSON.stringify(rules)}:\ndiverged worktree rule`);
		await run(edit());
		expect(readFileSync(path, "utf8")).toBe("v3");
	});

	it("still blocks first-touch edits when linked worktree instructions differ or live at a different repo-relative path", async () => {
		await setup();
		const worktree = addWorktree();
		const subDir = join(worktree, "nested");
		mkdirSync(subDir);
		// Same content as root/AGENTS.md, but at nested/AGENTS.md (different repo-relative path).
		writeFileSync(join(subDir, "AGENTS.md"), "workspace instruction");
		const nestedPath = join(subDir, "new");
		const nestedResult = await run(fauxToolCall("write", { path: nestedPath, content: "no" }));
		expect(existsSync(nestedPath)).toBe(false);
		expect(instructions(nestedResult)).toContain(
			`${JSON.stringify(join(subDir, "AGENTS.md"))}:\nworkspace instruction`,
		);

		// Different content at the same repo-relative path also blocks.
		const wt2 = join(root, "..", "worktrees", "diverged");
		execFileSync("git", ["worktree", "add", "--detach", wt2], { cwd: root, stdio: "pipe" });
		writeFileSync(join(wt2, "AGENTS.md"), "diverged rule");
		const divergedPath = join(wt2, "new");
		const divergedResult = await run(fauxToolCall("write", { path: divergedPath, content: "no" }));
		expect(existsSync(divergedPath)).toBe(false);
		expect(instructions(divergedResult)).toContain(`${JSON.stringify(join(wt2, "AGENTS.md"))}:\ndiverged rule`);
	});

	it("passes through linked worktree edits when the matching checkout was loaded via pi.scoped-instructions", async () => {
		await setup();
		const wt1 = addWorktree();
		const wt2 = join(root, "..", "worktrees", "feature-2");
		execFileSync("git", ["worktree", "add", "--detach", wt2], { cwd: root, stdio: "pipe" });
		for (const wt of [wt1, wt2]) {
			mkdirSync(join(wt, "pkg"));
			writeFileSync(join(wt, "pkg", "AGENTS.md"), "shared pkg rule");
			writeFileSync(join(wt, "pkg", "file"), "original");
		}
		// Load wt1/pkg/AGENTS.md via pi.scoped-instructions (not startup).
		const loaded = await run(fauxToolCall("read", { path: join(wt1, "pkg", "file") }));
		expect(instructions(loaded)).toContain(`${JSON.stringify(join(wt1, "pkg", "AGENTS.md"))}:\nshared pkg rule`);

		// First-touch edit in wt2/pkg matches wt1/pkg's visible pi.scoped-instructions entry.
		const target = join(wt2, "pkg", "file");
		const edited = await run(
			fauxToolCall("edit", { path: target, edits: [{ oldText: "original", newText: "done" }] }),
		);
		expect(readFileSync(target, "utf8")).toBe("done");
		expect(instructions(edited)).toContain(
			`Repository instructions for ${JSON.stringify(join(wt2, "pkg"))} match ${JSON.stringify(join(wt1, "pkg"))} already in context and apply identically.`,
		);
	});

	it("preserves non-startup active worktree scope across compaction without re-gating edits", async () => {
		await setup();
		const worktree = addWorktree();
		const rules = join(worktree, "AGENTS.md");
		const path = join(worktree, "file");
		writeFileSync(rules, "worktree specific rule");

		// Discover worktree without change_dir (executionCwd stays at root).
		const discovered = await run(fauxToolCall("read", { path }));
		expect(session.executionCwd).toBe(root);
		expect(instructions(discovered)).toContain("worktree specific rule");

		// Compact with a clean cut that drops the earlier pi.scoped-instructions entry.
		session.sessionManager.appendCompaction("clean", null, 100);
		session.refreshContext();

		// Immediate edit in the active worktree succeeds without being re-gated.
		const afterRollover = await run(
			fauxToolCall("edit", { path, edits: [{ oldText: "original", newText: "after-rollover" }] }),
		);
		expect(readFileSync(path, "utf8")).toBe("after-rollover");
		expect(instructions(afterRollover)).toContain("worktree specific rule");
	});

	it("restores linked scopes without hydrating deferred reads or instructions after compaction", async () => {
		await prepareWorkspace();
		const worktree = addWorktree();
		const rules = join(worktree, "direct", "AGENTS.md");
		const nested = join(worktree, "nested");
		mkdirSync(dirname(rules));
		mkdirSync(nested);
		writeFileSync(rules, "direct rule\n".repeat(500));
		writeFileSync(join(nested, "AGENTS.md"), "nested rule\n".repeat(500));
		const file = join(root, "file");
		writeFileSync(file, `${"x".repeat(5000)}\nsecond line`);
		const manager = SessionManager.create(root, harness.tempDir);
		await startSession(root, {}, manager);
		await run(fauxToolCall("read", { path: rules }), fauxToolCall("read", { path: file, limit: 1 }));
		await run(fauxToolCall("ls", { path: nested }));
		manager.appendCompaction("clean", null, 100);
		manager.setSessionFile(requireDefined(manager.getSessionFile(), "session file"));
		session.refreshContext();

		const payloads = manager.getBranch({ images: "defer" }).flatMap<object>((entry) => {
			if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "read") {
				return [entry.message];
			}
			if (entry.type === "custom_message" && entry.customType === "pi.scoped-instructions") {
				return [entry];
			}
			return [];
		});
		// Both reads and the nested instruction are deferred; the short root binding is not.
		const deferred = () =>
			payloads.filter((payload) => {
				const descriptor = Object.getOwnPropertyDescriptor(payload, "details");
				return (
					descriptor !== undefined &&
					Object.entries(descriptor).some(([key, value]) => key === "get" && typeof value === "function")
				);
			});
		expect(deferred()).toHaveLength(3);
		const restored = instructions(await run());
		expect(restored).toContain("direct rule");
		expect(restored).toContain("nested rule");
		expect(deferred()).toHaveLength(3);
	});

	function prepareExternalWorktree() {
		const container = join(root, "..", "container");
		const main = join(container, "main");
		const worktree = join(root, "..", "external-wt");
		const denied = join(worktree, "denied");
		mkdirSync(main, { recursive: true });
		writeFileSync(join(main, "AGENTS.md"), "main repo rule");
		writeFileSync(join(main, "file"), "original");
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", ...args], {
				cwd: main,
				stdio: "pipe",
			});
		git("init", "-b", "main");
		git("add", "AGENTS.md", "file");
		git("commit", "-m", "init");
		git("worktree", "add", "--detach", worktree);
		writeFileSync(join(worktree, "AGENTS.md"), "external worktree rule");
		writeFileSync(join(dirname(worktree), "AGENTS.md"), "parent outside rule");
		mkdirSync(denied);
		writeFileSync(join(denied, "AGENTS.md"), "denied subtree rule");
		writeFileSync(join(denied, "file"), "denied");
		return { container, main, worktree, denied };
	}

	it("discovers linked worktree instructions from a non-git container workspace holding the main checkout", async () => {
		await prepareWorkspace();
		const { container, worktree, denied } = prepareExternalWorktree();
		// Copied .git file (no valid backlink) and unrelated repo must stay untrusted.
		const copy = join(root, "..", "copied-wt");
		mkdirSync(copy);
		writeFileSync(join(copy, ".git"), readFileSync(join(worktree, ".git")));
		writeFileSync(join(copy, "AGENTS.md"), "copied gitfile rule");
		const unrelated = join(root, "..", "unrelated-repo");
		execFileSync("git", ["init", "-q", unrelated]);
		writeFileSync(join(unrelated, "AGENTS.md"), "unrelated repo rule");
		writeFileSync(join(unrelated, "file"), "unrelated");

		await startSession(container);
		new ProjectTrustStore(session.agentDir).set(denied, false);
		for (const call of [
			fauxToolCall("read", { path: join(worktree, "file") }),
			fauxToolCall("ls", { path: worktree }),
			fauxToolCall("find", { path: worktree, pattern: "*" }),
			fauxToolCall("grep", { path: worktree, pattern: "original" }),
		]) {
			const res = await run(call);
			expect(instructions(res)).toContain(`${JSON.stringify(join(worktree, "AGENTS.md"))}:\nexternal worktree rule`);
			expect(instructions(res)).not.toContain("parent outside rule");
		}
		const deniedResult = await run(fauxToolCall("ls", { path: denied }));
		expect(instructions(deniedResult)).not.toContain("denied subtree rule");

		const copyResult = await run(fauxToolCall("ls", { path: copy }));
		expect(instructions(copyResult)).not.toContain("copied gitfile rule");

		const unrelatedResult = await run(fauxToolCall("read", { path: join(unrelated, "file") }));
		expect(instructions(unrelatedResult)).not.toContain("unrelated repo rule");
	});

	it("discovers linked worktree instructions from a non-git workspace when the main checkout has a saved trust grant", async () => {
		await prepareWorkspace();
		const { main, worktree } = prepareExternalWorktree();
		const otherWorkspace = join(root, "..", "scratch-workspace");
		mkdirSync(otherWorkspace);
		await startSession(otherWorkspace);
		new ProjectTrustStore(session.agentDir).set(main, true);
		const trustedMain = await run(fauxToolCall("read", { path: join(worktree, "file") }));
		expect(instructions(trustedMain)).toContain(
			`${JSON.stringify(join(worktree, "AGENTS.md"))}:\nexternal worktree rule`,
		);
	});

	it("rejects linked worktree discovery from a non-git container when the main checkout is explicitly denied", async () => {
		await prepareWorkspace();
		const { container, main, worktree } = prepareExternalWorktree();
		await startSession(container);
		new ProjectTrustStore(session.agentDir).set(main, false);
		const blocked = await run(fauxToolCall("read", { path: join(worktree, "file") }));
		expect(instructions(blocked)).not.toContain("external worktree rule");
	});

	it("distinguishes external reads from intentionally selected worktrees and honors saved denials", async () => {
		await setup({ settingsManager: SettingsManager.inMemory({ defaultProjectTrust: "always" }) });
		const external = join(root, "..", "worktrees", "feature");
		const denied = join(external, "denied");
		mkdirSync(denied, { recursive: true });
		writeFileSync(join(external, "AGENTS.md"), "feature instruction");
		writeFileSync(join(denied, "AGENTS.md"), "denied instruction");
		new ProjectTrustStore(session.agentDir).set(denied, false);
		symlinkSync(external, join(root, "external-link"));
		const read = await run(fauxToolCall("ls", { path: "external-link" }));
		expect(instructions(read)).not.toContain("feature instruction");
		const selected = await run(fauxToolCall("change_dir", { path: external }));
		expect(instructions(selected)).toContain("feature instruction");
		const rejected = await run(fauxToolCall("change_dir", { path: "denied" }));
		expect(instructions(rejected)).not.toContain("denied instruction");
	});

	it("does not follow an instruction symlink out of the workspace; reads a separately trusted external scope", async () => {
		await setup();
		const external = join(root, "..", "download");
		mkdirSync(external);
		writeFileSync(join(external, "AGENTS.md"), "download instruction");
		symlinkSync(join(external, "AGENTS.md"), join(sub, "AGENTS.md"));
		const read = await run(fauxToolCall("ls", { path: sub }), fauxToolCall("ls", { path: external }));
		expect(instructions(read)).not.toContain("download instruction");
		new ProjectTrustStore(session.agentDir).set(external, true);
		expect(instructions(await run(fauxToolCall("ls", { path: external })))).toContain("download instruction");
	});

	it("checks all local edit targets after hooks, allows previews, and never executes on relative targets", async () => {
		const executed: boolean[] = [];
		await setup({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "batch",
						label: "Batch",
						description: "Edit or preview local files",
						parameters: Type.Object({ paths: Type.Array(Type.String()), preview: Type.Boolean() }),
						getLocalEditTargets: ({ paths, preview }) => ({ paths, preview }),
						async execute(_id, { preview }) {
							executed.push(preview);
							return { content: [{ type: "text", text: "ok" }], details: undefined };
						},
					});
					pi.on("tool_call", (event) => {
						if (
							event.toolName === "batch" &&
							Array.isArray(event.input.paths) &&
							event.input.paths.length === 0
						) {
							event.input.paths.push(join(root, "original"), join(sub, "moved"));
						}
					});
				},
			],
		});
		session.setActiveToolsByName(["batch"]);
		const batch = () => fauxToolCall("batch", { paths: [], preview: false });
		expect(instructions(await run(batch()))).toContain("child instruction");
		expect(executed).toEqual([]);
		await run(batch());
		writeFileSync(join(sub, "CLAUDE.MD"), "preview rule");
		expect(instructions(await run(fauxToolCall("batch", { paths: [join(sub, "file")], preview: true })))).toContain(
			"preview rule",
		);
		const invalid = await run(fauxToolCall("batch", { paths: ["relative"], preview: false }));
		expect(
			invalid.messages
				.filter((m) => m.role === "toolResult")
				.map(getMessageText)
				.join(""),
		).toContain("absolute local paths");
		expect(executed).toEqual([false, true]);
	});

	it("uses the worktree's scope through a symlink, not its main checkout's shadowed copy", async () => {
		await setup();
		rmSync(join(repo, "AGENTS.override.md"));
		const gitDir = join(repo, ".git", "worktrees", "sub");
		mkdirSync(gitDir, { recursive: true });
		writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/sub\n");
		writeFileSync(join(gitDir, "commondir"), "../..");
		writeFileSync(join(sub, ".git"), `gitdir: ${gitDir}\n`);
		writeFileSync(join(sub, "AGENTS.md"), "worktree instruction");
		symlinkSync(sub, join(root, "alias"));
		const text = instructions(await run(fauxToolCall("read", { path: "alias/file" })));
		expect(text).toContain("worktree instruction");
		expect(text).not.toContain("shadowed instruction");
	});

	it("keeps the retained tail, restores the selected scope after a clean cut, and rediscovers on another branch", async () => {
		await setup();
		await run();
		const manager = session.sessionManager;
		const before = requireDefined(manager.getLeafId(), "leaf id");
		await run(fauxToolCall("change_dir", { path: "repo/sub" }));
		const kept = requireDefined(
			manager
				.getBranch()
				.find((entry) => entry.type === "custom_message" && entry.details === join(repo, "AGENTS.override.md")),
			"kept scoped-instructions entry",
		);
		manager.appendCompaction("tail", kept.id, 100);
		session.refreshContext();
		expect(instructions(await run()).match(/child instruction/g)).toHaveLength(1);
		manager.appendCompaction("clean", null, 100);
		session.refreshContext();
		expect(instructions(await run()).match(/child instruction/g)).toHaveLength(1);
		await session.navigateTree(before);
		expect(session.executionCwd).toBe(root);
		expect(
			instructions(await run(fauxToolCall("ls", { path: "repo/sub" }))).match(/child instruction/g),
		).toHaveLength(1);
	});

	it("delivers the pending tool scope after an extension rolls over at turn_end", async () => {
		await setup({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event) => {
						if (event.toolResults.length > 0) {
							return { entries: [{ type: "compaction", summary: "rollover", firstKeptEntryId: null }] };
						}
					});
				},
			],
		});
		const result = await run(fauxToolCall("ls", { path: "repo/sub" }));
		expect(instructions(result)).toMatch(/rollover.*repo instruction.*child instruction/s);
	});

	it("delivers discarded background Codemode reads with the completion", async () => {
		await setup();
		const code = '// @options: {"background": true}\nawait tools.read({path:"repo/sub/file"}); return 1;';
		harness.setResponses([
			capture(fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" })),
			capture(fauxAssistantMessage("answer")),
			capture(fauxAssistantMessage("completed")),
		]);
		await session.prompt("go");
		await vi.waitFor(() => expect(requests.some((ctx) => instructions(ctx).includes("Background run "))).toBe(true));
		const completion = requireDefined(
			requests.find((ctx) => instructions(ctx).includes("Background run ")),
			"background completion request",
		);
		expect(instructions(completion)).toMatch(/repo instruction.*child instruction/s);
	});
});
