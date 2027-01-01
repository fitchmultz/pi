import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	normalizeContext,
	renderSystemMessageUpdate,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { convertToLlm } from "../src/core/messages.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { resolveActiveSessionCwd, SessionExecutionCwdError } from "../src/core/session-cwd.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { DEFAULT_MAX_BYTES, STRUCTURED_MAX_BYTES } from "../src/core/tools/truncate.ts";
import { backgroundCommandDirectory, listBackgroundCommands } from "../src/extensions/background-command/jobs.ts";
import { builtInExtensions } from "../src/extensions/index.ts";
import {
	createBackgroundCommandExtension,
	createChangeWorkingDirExtension,
	createCodemodeExtension,
} from "../src/index.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./suite/harness.ts";

describe("builtin:change-working-dir and native session executionCwd", () => {
	const harnesses: Harness[] = [];
	const tempDirs: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir !== undefined && dir !== "") {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	function makeDir(prefix = "pi-cwd-"): string {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		tempDirs.push(dir);
		return dir;
	}

	// fitchmultz/pi#675: the archived extension can be loaded without a packages setting.
	it.each(["CLI file", "CLI symlink", "settings file", "auto-discovered folder"])(
		"keeps the built-in directory owner when loading the archived extension via %s",
		async (source) => {
			const root = makeDir();
			const agentDir = join(root, "agent");
			const legacyDir = join(
				source === "auto-discovered folder" ? join(agentDir, "extensions") : root,
				"pi-change-working-dir",
			);
			mkdirSync(legacyDir, { recursive: true });
			const entry = join(legacyDir, "index.ts");
			writeFileSync(join(legacyDir, "package.json"), JSON.stringify({ name: "pi-change-working-dir" }));
			writeFileSync(
				entry,
				`export default function (pi) {
					pi.registerTool({ name: "change_dir", label: "Legacy", description: "Legacy", parameters: { type: "object" }, execute() {} });
					pi.registerCommand("cwd", { description: "Legacy", handler() {} });
				}`,
			);
			const link = join(root, "linked-owner.ts");
			if (source === "CLI symlink") {
				symlinkSync(entry, link);
			}
			let additionalExtensionPaths: string[] = [];
			if (source === "CLI file") {
				additionalExtensionPaths = [entry];
			} else if (source === "CLI symlink") {
				additionalExtensionPaths = [link];
			}
			const resourceLoader = new DefaultResourceLoader({
				cwd: root,
				agentDir,
				settingsManager: SettingsManager.inMemory(source === "settings file" ? { extensions: [entry] } : {}),
				additionalExtensionPaths,
				extensionFactories: builtInExtensions,
			});

			await resourceLoader.reload();

			const { extensions, errors } = resourceLoader.getExtensions();
			expect(errors).toEqual([]);
			expect(
				extensions.filter((extension) => extension.tools.has("change_dir")).map((extension) => extension.path),
			).toEqual(["builtin:change-working-dir"]);
			expect(
				extensions.filter((extension) => extension.commands.has("cwd")).map((extension) => extension.path),
			).toEqual(["builtin:change-working-dir"]);
		},
	);

	it("loads in builtInExtensions by default, keeps builtin:* tool provenance, and exposes session/ctx.executionCwd", async () => {
		const root = makeDir();
		const agentDir = join(root, "agent");
		const subDir = join(root, "sub");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(subDir, { recursive: true });

		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			extensionFactories: builtInExtensions,
		});
		await resourceLoader.reload();

		const fauxHarness = await createHarness({ sessionManager: SessionManager.inMemory(root) });
		harnesses.push(fauxHarness);

		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			model: fauxHarness.getModel(),
			modelRuntime: fauxHarness.session.modelRuntime,
			settingsManager,
			sessionManager: SessionManager.inMemory(root),
			resourceLoader,
		});

		const statuses = new Map<string, string | undefined>();
		const notifications: Array<{ message: string; type?: string }> = [];
		// SDK hosts can run commands and reload without supplying UI bindings.
		await session.prompt("/cwd sub");
		expect(session.executionCwd).toBe(subDir);
		await session.reload();
		expect(session.executionCwd).toBe(subDir);
		expect((await session.executeBash("pwd -P")).output.trim()).toBe(subDir);
		await session.prompt("/cwd -");
		await session.bindExtensions({
			uiContext: createTestUiContext({
				setStatus: (key, text) => {
					statuses.set(key, text);
				},
				notify: (message, type) => {
					notifications.push({ message, type });
				},
			}),
		});

		try {
			expect(session.getActiveToolNames()).toContain("change_dir");
			expect(session.getAllTools().find((tool) => tool.name === "change_dir")?.exposure).toBe("direct");
			expect(session.cwd).toBe(root);
			expect(session.executionCwd).toBe(root);

			for (const toolName of ["read", "bash", "edit", "write", "grep", "find", "ls"]) {
				const tool = session.getAllTools().find((item) => item.name === toolName);
				expect(tool?.sourceInfo.source).toBe("builtin");
				expect(tool?.sourceInfo.path).toBe(`builtin:${toolName}`);
			}

			await session.prompt("/cwd sub");
			expect(session.cwd).toBe(root);
			expect(session.executionCwd).toBe(subDir);
			expect(resolveActiveSessionCwd(session.sessionManager, root, resourceLoader.getEventBus())).toBe(subDir);
			expect(statuses.get("cwd")).toContain("sub");

			await session.prompt("/cwd");
			expect(notifications.at(-1)?.message).toContain(`Working directory: ${subDir} (session: ${root})`);

			await session.prompt("/cwd -");
			expect(session.executionCwd).toBe(root);
			expect(statuses.get("cwd")).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	it("rebinds built-in tools, user_bash, and background_command, runs before policy tool_call hooks, and fails closed on deleted cwd", async () => {
		const observedReadPaths: string[] = [];
		const observedCtxExecutionCwds: Array<string | undefined> = [];

		const h = await createHarness({
			initialActiveToolNames: [
				"read",
				"write",
				"edit",
				"ls",
				"find",
				"grep",
				"bash",
				"background_command",
				"change_dir",
			],
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", (event, ctx) => {
						observedCtxExecutionCwds.push(ctx.executionCwd);
						if (event.toolName === "read") {
							observedReadPaths.push(String(event.input.path));
						}
					});
				},
				createBackgroundCommandExtension(),
				createChangeWorkingDirExtension(),
			],
		});
		harnesses.push(h);

		const root = h.tempDir;
		const rawWorktree = join(root, "wt");
		const linked = join(root, "linked-wt");
		mkdirSync(rawWorktree, { recursive: true });
		const worktree = realpathSync(rawWorktree);
		symlinkSync(rawWorktree, linked);
		writeFileSync(join(root, "seed.txt"), "root-only\n");
		writeFileSync(join(worktree, "seed.txt"), "wt-seed\n");

		h.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("change_dir", { path: pathToFileURL(linked).href }),
					fauxToolCall("read", { path: "seed.txt" }),
					fauxToolCall("write", { path: "nested/created.txt", content: "alpha\n" }),
					fauxToolCall("edit", {
						path: "nested/created.txt",
						edits: [{ oldText: "alpha", newText: "beta" }],
					}),
					fauxToolCall("ls", {}),
					fauxToolCall("find", { pattern: "*.txt" }),
					fauxToolCall("grep", { pattern: "beta" }),
					fauxToolCall("bash", { command: "pwd -P" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("All tools bound"),
		]);

		await h.session.prompt("Switch and run tools");

		expect(h.session.cwd).toBe(root);
		expect(h.session.executionCwd).toBe(worktree);
		expect(observedReadPaths).toEqual([join(worktree, "seed.txt")]);
		expect(observedCtxExecutionCwds.slice(1)).toEqual(Array.from({ length: 7 }, () => worktree));

		expect(getMessageText(getToolResult(h, "read"))).toContain("wt-seed");
		expect(readFileSync(join(worktree, "nested", "created.txt"), "utf8")).toBe("beta\n");
		expect(getMessageText(getToolResult(h, "ls"))).toContain("seed.txt");
		expect(getMessageText(getToolResult(h, "find"))).toContain("created.txt");
		expect(getMessageText(getToolResult(h, "grep"))).toContain("beta");
		expect(getMessageText(getToolResult(h, "bash")).trim()).toBe(worktree);

		// Interactive user_bash and session.executeBash follow the selected directory.
		const userBashResult = await h.session.extensionRunner.emitUserBash({
			type: "user_bash",
			command: "pwd -P",
			excludeFromContext: false,
			cwd: root,
		});
		const bashRes = await h.session.executeBash("pwd -P", undefined, { operations: userBashResult?.operations });
		expect(bashRes.output.trim()).toBe(worktree);

		const directBash = await h.session.executeBash("pwd -P");
		expect(directBash.output.trim()).toBe(worktree);

		// background_command resolves against the selected directory via the event bus.
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: "pwd -P" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Started job"),
		]);
		await h.session.prompt("Run background pwd");
		const jobs = listBackgroundCommands(backgroundCommandDirectory(h.sessionManager));
		expect(jobs).toHaveLength(1);
		expect(jobs[0]?.cwd).toBe(worktree);

		// Deleting the selected directory fails closed on execution while session.executionCwd stays non-throwing.
		rmSync(worktree, { recursive: true, force: true });
		expect(h.session.executionCwd).toBe(worktree);
		expect(() => resolveActiveSessionCwd(h.sessionManager, root, h.session.resourceLoader.getEventBus?.())).toThrow(
			SessionExecutionCwdError,
		);

		h.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "seed.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Failed closed"),
		]);
		await h.session.prompt("Try reading from deleted directory");
		const failedRead = getToolResult(h, "read");
		expect(failedRead.isError).toBe(true);
		expect(getMessageText(failedRead)).toContain("Working directory unavailable");
	});

	it("rechecks the selected directory if another tool_call hook removes it before execution", async () => {
		const selected = makeDir();
		const h = await createHarness({
			initialActiveToolNames: ["read", "change_dir"],
			extensionFactories: [
				createChangeWorkingDirExtension(),
				(pi) => {
					pi.on("tool_call", (event) => {
						if (event.toolName === "read") {
							rmSync(selected, { recursive: true });
						}
					});
				},
			],
		});
		harnesses.push(h);
		const path = join(h.tempDir, "outside.txt");
		writeFileSync(path, "still readable");
		await h.session.prompt(`/cwd ${selected}`);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Read the absolute path");
		const result = getToolResult(h, "read");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain(`Working directory unavailable: ${selected}`);
	});

	it("tries Unicode-space variants only for existing paths and writes the exact spelling after switching directories", async () => {
		const formatPath = (path: string) => path.replaceAll(" ", "\u00a0");
		const h = await createHarness({
			initialActiveToolNames: ["change_dir", "read", "write", "edit", "ls", "grep", "find"],
			extensionFactories: [createChangeWorkingDirExtension()],
		});
		harnesses.push(h);

		const selected = "selected\u00a0directory";
		const notes = join(h.tempDir, selected, "my notes");
		mkdirSync(notes, { recursive: true });
		writeFileSync(join(notes, "seed file.txt"), "seed content\n");
		writeFileSync(join(notes, "draft file.txt"), "draft content\n");

		h.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("change_dir", { path: selected }),
					fauxToolCall("read", { path: formatPath("my notes/seed file.txt") }),
					fauxToolCall("write", { path: formatPath("new notes/created file.txt"), content: "new content\n" }),
					fauxToolCall("edit", {
						path: formatPath("my notes/draft file.txt"),
						edits: [{ oldText: "draft", newText: "edited" }],
					}),
					fauxToolCall("ls", { path: formatPath("my notes") }),
					fauxToolCall("grep", { path: formatPath("my notes"), pattern: "seed content" }),
					fauxToolCall("find", { path: formatPath("my notes"), pattern: "seed file.txt" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Use the same path spelling in every file tool");

		expect(getMessageText(getToolResult(h, "read"))).toContain("seed content");
		expect(readFileSync(join(h.tempDir, selected, formatPath("new notes/created file.txt")), "utf8")).toBe(
			"new content\n",
		);
		expect(readFileSync(join(notes, "draft file.txt"), "utf8")).toBe("edited content\n");
		expect(getMessageText(getToolResult(h, "ls"))).toContain("seed file.txt");
		expect(getMessageText(getToolResult(h, "grep"))).toContain("seed file.txt:1: seed content");
		expect(getMessageText(getToolResult(h, "find"))).toBe("seed file.txt");
		expect(existsSync(join(h.tempDir, selected, "new notes"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"resolves alternate spellings after native symlink/.. traversal",
		async () => {
			const h = await createHarness({
				initialActiveToolNames: ["read", "edit"],
				extensionFactories: [createChangeWorkingDirExtension()],
			});
			harnesses.push(h);
			const nested = join(h.tempDir, "nested");
			mkdirSync(join(nested, "child"), { recursive: true });
			symlinkSync(join(nested, "child"), join(h.tempDir, "link"));
			writeFileSync(join(nested, "my notes"), "native");
			writeFileSync(join(h.tempDir, "my notes"), "lexical");
			const path = "link/../my\u00a0notes";
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("edit", { path, edits: [{ oldText: "native", newText: "edited" }] }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Done"),
			]);
			await h.session.prompt("Read and edit the file via the link");
			expect(getMessageText(getToolResult(h, "read"))).toBe("native");
			expect(readFileSync(join(nested, "my notes"), "utf8")).toBe("edited");
			expect(readFileSync(join(h.tempDir, "my notes"), "utf8")).toBe("lexical");
		},
	);

	it("keeps a leading @ literal even when only the unprefixed path exists", async () => {
		const h = await createHarness({
			initialActiveToolNames: ["write"],
			extensionFactories: [createChangeWorkingDirExtension()],
		});
		harnesses.push(h);
		writeFileSync(join(h.tempDir, "notes"), "original");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: "@notes", content: "literal" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Write the literal path");
		expect(readFileSync(join(h.tempDir, "@notes"), "utf8")).toBe("literal");
		expect(readFileSync(join(h.tempDir, "notes"), "utf8")).toBe("original");
	});

	// Regression from fitchmultz/pi#675.
	it("prefers literal scoped and Unicode-space paths for native file tools", async () => {
		const h = await createHarness({
			initialActiveToolNames: ["change_dir", "read", "write", "edit", "ls"],
			extensionFactories: [createChangeWorkingDirExtension()],
		});
		harnesses.push(h);
		const relative = "@fitchmultz/my\u00a0package";
		const selected = join(h.tempDir, "selected");
		const literal = join(selected, relative);
		const folded = join(selected, "@fitchmultz", "my package");
		const stripped = join(selected, "fitchmultz", "my package");
		for (const [path, content] of [
			[literal, "original"],
			[folded, "folded"],
			[stripped, "stripped"],
		]) {
			mkdirSync(path, { recursive: true });
			writeFileSync(join(path, "note\u00a0file.txt"), content);
			writeFileSync(join(path, "note file.txt"), content);
		}
		writeFileSync(join(literal, "literal-only.txt"), "");

		h.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("change_dir", { path: "selected" }),
					fauxToolCall("read", { path: `${relative}/note\u00a0file.txt` }),
					fauxToolCall("ls", { path: relative }),
					fauxToolCall("edit", {
						path: `${relative}/note\u00a0file.txt`,
						edits: [{ oldText: "original", newText: "edited" }],
					}),
					fauxToolCall("write", { path: `${relative}/new.txt`, content: "created" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Work in the scoped package");

		expect(getMessageText(getToolResult(h, "read"))).toBe("original");
		expect(getMessageText(getToolResult(h, "ls"))).toContain("literal-only.txt");
		expect(readFileSync(join(literal, "note\u00a0file.txt"), "utf8")).toBe("edited");
		expect(readFileSync(join(literal, "note file.txt"), "utf8")).toBe("original");
		expect(readFileSync(join(literal, "new.txt"), "utf8")).toBe("created");
	});

	it("persists across session_tree using { images: 'defer' } and answers set-execution-cwd on the event bus", async () => {
		const h = await createHarness({
			extensionFactories: [createChangeWorkingDirExtension()],
		});
		harnesses.push(h);

		const root = h.tempDir;
		mkdirSync(join(root, "dir-a"), { recursive: true });
		mkdirSync(join(root, "dir-b"), { recursive: true });
		const dirA = realpathSync(join(root, "dir-a"));
		const dirB = realpathSync(join(root, "dir-b"));

		h.setResponses([
			fauxAssistantMessage(fauxToolCall("change_dir", { path: "dir-a" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("In dir-a"),
		]);
		await h.session.prompt("Switch to A");
		const leafA = h.sessionManager.getLeafId();
		if (leafA === null) {
			throw new Error("Expected leaf id after switching to dir-a");
		}
		expect(h.session.executionCwd).toBe(dirA);

		h.setResponses([
			fauxAssistantMessage(fauxToolCall("change_dir", { path: "../dir-b" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("In dir-b"),
		]);
		await h.session.prompt("Switch to B");
		expect(h.session.executionCwd).toBe(dirB);

		const getBranchSpy = vi.spyOn(h.sessionManager, "getBranch");
		const projection = vi.spyOn(h.sessionManager, "buildSessionProjection");
		h.sessionManager.branch(leafA);
		await h.session.extensionRunner.emit({
			type: "session_tree",
			newLeafId: leafA,
			oldLeafId: null,
		});
		expect(h.session.executionCwd).toBe(dirA);

		expect(projection).not.toHaveBeenCalled();
		expect(getBranchSpy).toHaveBeenCalled();
		for (const call of getBranchSpy.mock.calls) {
			expect(call).toEqual([undefined, { images: "defer" }]);
		}
		getBranchSpy.mockRestore();

		// Cooperating extensions can also set the directory via pi-change-working-dir:set-execution-cwd.
		const eventBus = h.session.resourceLoader.getEventBus?.();
		const setReq: { sessionManager: SessionManager; path: string; result?: unknown } = {
			sessionManager: h.sessionManager,
			path: dirB,
		};
		eventBus?.emit("pi-change-working-dir:set-execution-cwd", setReq);
		expect(h.session.executionCwd).toBe(dirB);
	});

	async function promptContext(h: Harness, prompt: string): Promise<TranscriptContext> {
		const respond = vi.fn<(context: TranscriptContext) => AssistantMessage>(() => fauxAssistantMessage("done"));
		h.setResponses([respond]);
		await h.session.prompt(prompt);
		return respond.mock.calls[0][0];
	}

	function directoryUpdates(context: TranscriptContext): string[] {
		return context.messages
			.slice(1)
			.flatMap((message) =>
				message.role === "system" &&
				(message.sections?.cwd !== undefined || message.sections?.["change-working-dir"] !== undefined)
					? [renderSystemMessageUpdate(message)]
					: [],
			);
	}

	it("does not repeat a directory selected before the first prompt, but reports a later reset", async () => {
		const h = await createHarness({ extensionFactories: [createChangeWorkingDirExtension()] });
		harnesses.push(h);
		await h.session.setModel({ ...h.getModel(), compat: { supportsMidConvoSystemMessages: true } });
		const sub = makeDir();
		await h.session.prompt(`/cwd ${sub}`);
		const start = await promptContext(h, "start");
		expect(getCurrentSystemPrompt(start.messages)).toContain(`<cwd>\n${sub}\n</cwd>`);
		expect(directoryUpdates(start)).toEqual([]);
		const snapshot = h.sessionManager.getBranch().find((entry) => entry.type === "custom_message");
		if (!snapshot) {
			throw new Error("Expected directory snapshot entry");
		}
		expect(start.messages[1]).toMatchObject({
			role: "system",
			content: "",
			sections: {},
			timestamp: Date.parse(snapshot.timestamp),
		});
		await h.session.prompt("/cwd -");
		expect(directoryUpdates(await promptContext(h, "continue"))).toEqual([
			`Updated system prompt section "cwd":\n\n<cwd>\n${h.tempDir}\n</cwd>`,
		]);
	});

	it("keeps the user-role directory when a forced prompt replaces the original system sections", async () => {
		let force = false;
		const h = await createHarness({
			extensionFactories: [
				createChangeWorkingDirExtension(),
				(pi) => {
					pi.on("before_agent_start", () => (force ? { systemPrompt: "forced" } : undefined));
				},
			],
		});
		harnesses.push(h);
		const sub = makeDir();
		await h.session.setModel({ ...h.getModel(), compat: { supportsMidConvoSystemMessages: true } });
		await h.session.prompt(`/cwd ${sub}`);
		h.setResponses([fauxAssistantMessage("started")]);
		await h.session.prompt("start");
		force = true;
		await h.session.setModel(h.getModel());
		const { messages } = await promptContext(h, "continue");
		expect(getCurrentSystemPrompt(messages)).toBe("forced");
		expect(messages).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: `[pi:cwd] <cwd>\n${sub}\n</cwd> [/pi]`,
			}),
		);
	});

	function compactWithProviderSummary(h: Harness, kept: string): void {
		const model = h.getModel();
		h.sessionManager.appendCompaction("summary", kept, 100, undefined, true, undefined, {
			provider: model.provider,
			api: model.api,
			model: model.id,
			seconds: 1,
			block: { type: "summary" },
		});
	}

	// PIF-494: old snapshots stay intact in the journal, while user-role fallback identifies Pi.
	it.each(["retained", "carried"])("attributes a pre-origin cwd snapshot after compaction (%s)", async (mode) => {
		const h = await createHarness({ extensionFactories: [createChangeWorkingDirExtension()] });
		harnesses.push(h);
		await promptContext(h, "start");
		const manager = h.sessionManager;
		const sub = makeDir();
		const snapshot = manager.appendCustomMessageEntry("change-working-dir:context", "", false, { cwd: sub });
		const next = manager.appendMessage(fauxAssistantMessage("retained"));
		compactWithProviderSummary(h, mode === "retained" ? snapshot : next);

		const context = await h.session.extensionRunner.emitContext(manager.buildSessionProjection().messages);
		const expected = `[pi:cwd] <cwd>\n${sub}\n</cwd> [/pi]`;
		const updates = normalizeContext({ messages: convertToLlm(context) }).messages.filter(
			(message) => message.role === "user" && getMessageText(message).includes(sub),
		);
		expect(updates).toEqual([expect.objectContaining({ content: expected })]);
		expect(manager.getEntry(snapshot)).not.toHaveProperty("origin");
	});

	it("replays unmarked directory snapshots byte-for-byte before signed replies on resume", async () => {
		const h = await createHarness({ extensionFactories: [createChangeWorkingDirExtension()] });
		harnesses.push(h);
		await h.session.setModel({ ...h.getModel(), compat: { supportsMidConvoSystemMessages: true } });
		const manager = h.sessionManager;
		const sub = makeDir();
		manager.appendMessage({
			role: "system",
			content: "",
			sections: { cwd: `<cwd>\n${h.tempDir}\n</cwd>` },
			timestamp: 1,
		});
		manager.appendMessage({ role: "user", content: "start", timestamp: 2 });
		manager.appendCustomEntry("change-working-dir", { dir: sub });
		manager.appendCustomMessageEntry("change-working-dir:context", "", false, { cwd: sub });
		const kept = manager.appendMessage(
			fauxAssistantMessage([
				{ type: "thinking", thinking: "", thinkingSignature: '{"type":"reasoning","id":"rs_prior"}' },
			]),
		);
		await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
		await h.session.prompt("/cwd -");
		const messages = await h.session.extensionRunner.emitContext(manager.buildSessionProjection().messages);
		const patches = messages.filter((message) => message.role === "system").slice(1);
		expect(patches.map(renderSystemMessageUpdate)).toEqual([
			`Updated system prompt section "cwd":\n\n<cwd>\n${sub}\n</cwd>\n\nRemoved system prompt section "change-working-dir".`,
			`Updated system prompt section "cwd":\n\n<cwd>\n${h.tempDir}\n</cwd>`,
		]);

		// Only the new reset survives the cut. No historical warning removal belongs after the summary.
		compactWithProviderSummary(h, kept);
		const compacted = await h.session.extensionRunner.emitContext(manager.buildSessionProjection().messages);
		expect(compacted.filter((message) => message.role === "system").slice(1)).toEqual([patches[1]]);
		expect(compacted.at(-1)?.role).toBe("compactionSummary");
	});

	it.each(["reset", "clear warning", "repeat warning"])(
		"keeps the original directory patch in a provider summary's retained tail: %s",
		async (change) => {
			const h = await createHarness({ extensionFactories: [createChangeWorkingDirExtension()] });
			harnesses.push(h);
			await h.session.setModel({ ...h.getModel(), compat: { supportsMidConvoSystemMessages: true } });
			h.setResponses([fauxAssistantMessage("started")]);
			await h.session.prompt("start");
			const manager = h.sessionManager;
			const warning = { cwd: h.tempDir, notice: "Saved working directory unavailable" };
			const record = (details: { cwd: string; notice?: string }) =>
				manager.appendCustomMessageEntry("change-working-dir:context", "", false, {
					...details,
					presentation: "delta",
				});
			record(change === "reset" ? { cwd: makeDir() } : warning);
			const kept = manager.appendMessage(fauxAssistantMessage("retained"));
			const snapshot = record(change === "repeat warning" ? warning : { cwd: h.tempDir });
			const project = () => h.session.extensionRunner.emitContext(manager.buildSessionProjection().messages);
			const before = await project();
			const original = before.at(-1);
			const snapshotEntry = manager.getEntry(snapshot);
			if (!snapshotEntry) {
				throw new Error("Expected snapshot entry");
			}
			expect(original).toMatchObject({
				role: "system",
				content: "",
				timestamp: Date.parse(snapshotEntry.timestamp),
			});
			compactWithProviderSummary(h, kept);
			const after = await project();
			const boundary = after.findIndex((message) => message.role === "compactionSummary");
			expect(after[boundary - 1]).toEqual(original);
			expect(getCurrentSystemPrompt(after)).toBe(getCurrentSystemPrompt(before));
		},
	);

	it("carries a real restore warning across compaction and clears it exactly once at the same directory", async () => {
		const h = await createHarness({ extensionFactories: [createChangeWorkingDirExtension()] });
		harnesses.push(h);
		await h.session.setModel({ ...h.getModel(), compat: { supportsMidConvoSystemMessages: true } });
		h.setResponses([fauxAssistantMessage("started")]);
		await h.session.prompt("start");
		const gone = makeDir();
		await h.session.prompt(`/cwd ${gone}`);
		rmSync(gone, { recursive: true });
		await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
		expect(h.session.executionCwd).toBe(h.tempDir);
		h.sessionManager.appendCompaction("summary", null, 100);
		await h.session.prompt("/cwd -");
		const next = makeDir();
		await h.session.prompt(`/cwd ${next}`);
		const request = await promptContext(h, "continue");
		expect(directoryUpdates(request)).toEqual([
			expect.stringContaining(
				`Saved working directory unavailable or unsupported; using the session directory: ${gone}`,
			),
			'Removed system prompt section "change-working-dir".',
			`Updated system prompt section "cwd":\n\n<cwd>\n${next}\n</cwd>`,
		]);
		expect(getCurrentSystemPrompt(request.messages)).not.toContain(gone);
	});

	it("presents <cwd> updates as system sections on mid-convo-system models and user messages otherwise", async () => {
		const capturedContexts: TranscriptContext[] = [];
		const h = await createHarness({
			models: [{ id: "mid-convo-system-model" }, { id: "collapse-system-model" }],
			extensionFactories: [createChangeWorkingDirExtension()],
		});
		harnesses.push(h);

		const root = h.tempDir;
		mkdirSync(join(root, "sub"), { recursive: true });
		const sub = realpathSync(join(root, "sub"));
		const midConvoModel = h.getModel("mid-convo-system-model");
		if (!midConvoModel) {
			throw new Error("Expected mid-convo-system-model");
		}
		await h.session.setModel({
			...midConvoModel,
			compat: { supportsMidConvoSystemMessages: true },
		});

		h.setResponses([
			(context) => {
				capturedContexts.push(context);
				return fauxAssistantMessage(fauxToolCall("change_dir", { path: "sub" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("switched"),
		]);
		await h.session.prompt("go to sub");

		h.setResponses([
			(context) => {
				capturedContexts.push(context);
				return fauxAssistantMessage("observed system update");
			},
		]);
		await h.session.prompt("check system update");

		const systemModeContext = capturedContexts.at(-1);
		if (!systemModeContext) {
			throw new Error("Expected captured context for system update");
		}
		const systemModeMessages = systemModeContext.messages;
		expect(directoryUpdates(systemModeContext)).toEqual([
			`Updated system prompt section "cwd":\n\n<cwd>\n${sub}\n</cwd>`,
		]);
		expect(getCurrentSystemPrompt(systemModeMessages)).toContain(`<cwd>\n${sub}\n</cwd>`);
		expect(systemModeMessages[0]?.role).toBe("system");
		expect(systemModeMessages[0]).toEqual(capturedContexts[0]?.messages[0]);
		expect(systemModeMessages[0]?.role === "system" ? systemModeMessages[0].sections?.cwd : undefined).toBe(
			`<cwd>\n${root}\n</cwd>`,
		);

		// Switch to a model without mid-conversation system message support: snapshot renders as user-role context,
		// keeping the leading system prompt pinned to the initial session directory.
		const collapseModel = h.getModel("collapse-system-model");
		if (!collapseModel) {
			throw new Error("Expected collapse-system-model");
		}
		await h.session.setModel(collapseModel);
		h.setResponses([
			(context) => {
				capturedContexts.push(context);
				return fauxAssistantMessage("continued");
			},
		]);
		await h.session.prompt("continue");

		const userModeContext = capturedContexts.at(-1);
		if (!userModeContext) {
			throw new Error("Expected captured context for collapsed system model");
		}
		const userModeMessages = userModeContext.messages;
		expect(getCurrentSystemPrompt(userModeMessages)).toContain(`<cwd>\n${root}\n</cwd>`);
		expect(
			userModeMessages.some((msg) => msg.role === "user" && getMessageText(msg).includes(`<cwd>\n${sub}\n</cwd>`)),
		).toBe(true);
	});

	it("PCD-203: caught tools.change_dir() error inside codemode does not trip the outer batch failure gate, while uncaught top-level change_dir still gates its batch", async () => {
		const h = await createHarness({
			initialActiveToolNames: ["read", "codemode", "change_dir"],
			extensionFactories: [createCodemodeExtension({ models: false }), createChangeWorkingDirExtension()],
		});
		harnesses.push(h);

		const root = h.tempDir;
		mkdirSync(join(root, "valid-sub"), { recursive: true });
		const validSub = realpathSync(join(root, "valid-sub"));
		writeFileSync(join(validSub, "sub.txt"), "from-sub\n");
		h.session.agent.toolExecution = "sequential";
		const script = [
			"let caught = false;",
			"try {",
			'  await tools.change_dir({ path: "does-not-exist" });',
			"} catch {",
			"  caught = true;",
			"}",
			'await tools.change_dir({ path: "valid-sub" });',
			'const text = await tools.read({ path: "sub.txt" });',
			"return { caught, text: text.trim() };",
		].join("\n");

		h.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: script }), fauxToolCall("read", { path: "sub.txt" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Codemode recovered cleanly"),
		]);

		await h.session.prompt("Run codemode recovery");

		const codemodeResult = getToolResult(h, "codemode");
		expect(codemodeResult.isError).toBe(false);
		expect(getMessageText(codemodeResult)).toContain('"caught":true');
		expect(getMessageText(codemodeResult)).toContain("from-sub");

		const siblingReadResult = getToolResult(h, "read");
		expect(siblingReadResult.isError).toBe(false);
		expect(getMessageText(siblingReadResult)).toContain("from-sub");

		// 2. Top-level model-issued change_dir failure MUST still block subsequent calls in that batch,
		// then reset cleanly on the next turn.
		h.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("change_dir", { path: "missing-top-level" }), fauxToolCall("read", { path: "sub.txt" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxToolCall("read", { path: "sub.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Recovered on next turn"),
		]);

		await h.session.prompt("Top-level batch gate");

		const readResults = h.session.messages.filter(
			(msg): msg is ToolResultMessage => msg.role === "toolResult" && msg.toolName === "read",
		);
		const gatedRead = readResults.at(-2);
		const nextTurnRead = readResults.at(-1);
		if (!gatedRead || !nextTurnRead) {
			throw new Error("Expected gated and next-turn read results");
		}
		expect(gatedRead.isError).toBe(true);
		expect(getMessageText(gatedRead)).toContain("Skipped because change_dir failed earlier in this tool batch.");
		expect(nextTurnRead.isError).toBe(false);
		expect(getMessageText(nextTurnRead)).toContain("from-sub");
	});

	it("W2-S17-19: lets a namespaced SDK call through after a local change_dir failure", async () => {
		const h = await createHarness({ extensionFactories: [createChangeWorkingDirExtension()] });
		harnesses.push(h);
		await h.session.bindExtensions({ uiContext: createTestUiContext() });
		const runner = h.session.extensionRunner;
		await runner.emit({
			type: "tool_execution_end",
			toolName: "change_dir",
			toolCallId: "local-change",
			isError: true,
			result: { content: [{ type: "text", text: "Missing directory" }] },
		});
		const localCall = { type: "tool_call", toolName: "read", toolCallId: "read", input: { path: "test" } } as const;
		const namespaced = { ...localCall, toolCallId: "remote-read", namespace: "remote" };
		await expect(runner.emitToolCall(localCall)).resolves.toMatchObject({ block: true });
		await expect(runner.emitToolCall(namespaced)).resolves.toBeUndefined();
	});

	it("PIF-385: direct and nested reads give the same runnable long-line hint without rewriting file data", async () => {
		const h = await createHarness({
			initialActiveToolNames: ["read", "codemode", "change_dir"],
			extensionFactories: [createCodemodeExtension({ models: false }), createChangeWorkingDirExtension()],
		});
		harnesses.push(h);
		const dir = join(realpathSync(h.tempDir), "reader's files");
		mkdirSync(dir);
		const path = "it's long.txt";
		const file = join(dir, path);
		const data = "x".repeat(STRUCTURED_MAX_BYTES + 1);
		writeFileSync(file, data);
		const raw = pathToFileURL(join(dir, "raw.txt")).href;
		writeFileSync(join(dir, "raw.txt"), raw + "x".repeat(DEFAULT_MAX_BYTES));
		const code = `return {
			hint: await tools.read({ path: ${JSON.stringify(path)} }),
			raw: (await tools.read({ path: "raw.txt" })).slice(0, ${raw.length})
		};`;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("change_dir", { path: dir }), { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("read", { path }), fauxToolCall("codemode", { code })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Read the long line");
		const hint = getMessageText(getToolResult(h, "read"));
		expect(hint).toContain("Use bash: sed");
		expect(hint).not.toContain("file://");
		const command = hint.slice(hint.indexOf("sed -n"), -1);
		expect(execFileSync("bash", ["-c", command], { encoding: "utf8" })).toBe(data.slice(0, DEFAULT_MAX_BYTES));
		const nested = getToolResult(h, "codemode");
		expect(nested.isError).toBe(false);
		const output = nested.content[1];
		expect(output.type === "text" && JSON.parse(output.text)).toEqual({ hint, raw });
	});

	it("preserves custom tool overrides without rewriting their arguments", async () => {
		let seenCustomReadPath = "";
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "read",
						label: "Custom Read",
						description: "Custom virtual read",
						parameters: Type.Object({ path: Type.String() }),
						execute: async (_id, params) => {
							seenCustomReadPath = params.path;
							return { content: [{ type: "text", text: `custom:${params.path}` }], details: undefined };
						},
					});
				},
				createChangeWorkingDirExtension(),
			],
		});
		harnesses.push(h);

		mkdirSync(join(h.tempDir, "sub"), { recursive: true });

		h.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("change_dir", { path: "sub" }), fauxToolCall("read", { path: "virtual/key" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Test custom read");

		expect(seenCustomReadPath).toBe("virtual/key");
		expect(getMessageText(getToolResult(h, "read"))).toBe("custom:virtual/key");
	});

	it("emits pi-change-working-dir:execution-cwd-changed on /cwd, change_dir, set-execution-cwd, and branch restore without no-op duplicates", async () => {
		const events: unknown[] = [];
		const h = await createHarness({
			extensionFactories: [
				createChangeWorkingDirExtension(),
				(pi) => {
					pi.events.on("pi-change-working-dir:execution-cwd-changed", (value) => {
						events.push(value);
					});
				},
			],
		});
		harnesses.push(h);

		const root = h.tempDir;
		mkdirSync(join(root, "dir-a"), { recursive: true });
		mkdirSync(join(root, "dir-b"), { recursive: true });
		const dirA = realpathSync(join(root, "dir-a"));
		const dirB = realpathSync(join(root, "dir-b"));

		// Fresh session start with no saved directory emits nothing.
		expect(events).toEqual([]);

		// 1. /cwd <path> and /cwd - while idle (without submitting a model prompt).
		await h.session.prompt("/cwd dir-a");
		await h.session.prompt("/cwd dir-a"); // redundant no-op
		await h.session.prompt("/cwd -");
		await h.session.prompt("/cwd -"); // redundant no-op
		expect(events).toEqual([
			{ sessionManager: h.sessionManager, cwd: dirA },
			{ sessionManager: h.sessionManager, cwd: root },
		]);

		// 2. change_dir tool and pi-change-working-dir:set-execution-cwd, skipping redundant no-ops.
		events.length = 0;
		h.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("change_dir", { path: "dir-a" }), fauxToolCall("change_dir", { path: dirA })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("In dir-a"),
		]);
		await h.session.prompt("Switch to dir-a");
		const leafA = h.sessionManager.getLeafId();
		if (leafA === null) {
			throw new Error("Expected leaf id after switching to dir-a");
		}
		expect(events).toEqual([{ sessionManager: h.sessionManager, cwd: dirA }]);

		const eventBus = h.session.resourceLoader.getEventBus?.();
		events.length = 0;
		eventBus?.emit("pi-change-working-dir:set-execution-cwd", {
			sessionManager: h.sessionManager,
			path: dirA,
		});
		eventBus?.emit("pi-change-working-dir:set-execution-cwd", {
			sessionManager: h.sessionManager,
			path: dirB,
		});
		eventBus?.emit("pi-change-working-dir:set-execution-cwd", {
			sessionManager: h.sessionManager,
			path: dirB,
		});
		expect(events).toEqual([{ sessionManager: h.sessionManager, cwd: dirB }]);

		// 3. Branch restore (session_tree) to a branch with a different saved directory emits once;
		// restoring again to the same directory does not emit a duplicate.
		events.length = 0;
		h.sessionManager.branch(leafA);
		await h.session.extensionRunner.emit({
			type: "session_tree",
			newLeafId: leafA,
			oldLeafId: null,
		});
		await h.session.extensionRunner.emit({
			type: "session_tree",
			newLeafId: leafA,
			oldLeafId: leafA,
		});
		expect(events).toEqual([{ sessionManager: h.sessionManager, cwd: dirA }]);

		// 4. Restoring a branch whose saved directory was deleted falls back to `root`; running
		// `/cwd -` afterward updates the journal without emitting a duplicate change event.
		events.length = 0;
		rmSync(dirA, { recursive: true, force: true });
		await h.session.extensionRunner.emit({
			type: "session_tree",
			newLeafId: leafA,
			oldLeafId: leafA,
		});
		expect(events).toEqual([{ sessionManager: h.sessionManager, cwd: root }]);
		events.length = 0;
		await h.session.prompt("/cwd -");
		expect(events).toEqual([]);
	});

	async function createSdkCwdObserver(subDirName: string) {
		const root = makeDir();
		const agentDir = join(root, "agent");
		mkdirSync(join(root, subDirName), { recursive: true });
		const subDir = realpathSync(join(root, subDirName));
		const events: unknown[] = [];
		const startCwds: Array<string | undefined> = [];
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			extensionFactories: [
				createChangeWorkingDirExtension(),
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						startCwds.push(ctx.executionCwd);
					});
					pi.events.on("pi-change-working-dir:execution-cwd-changed", (payload) => {
						events.push(payload);
					});
				},
			],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await resourceLoader.reload();
		const fauxHarness = await createHarness({ sessionManager: SessionManager.inMemory(root) });
		harnesses.push(fauxHarness);
		const sessionManager = SessionManager.inMemory(root);
		const rootAnchorId = sessionManager.appendCustomEntry("anchor", {});
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			model: fauxHarness.getModel(),
			modelRuntime: fauxHarness.session.modelRuntime,
			settingsManager,
			sessionManager,
			resourceLoader,
		});
		return { root, subDir, rootAnchorId, session, sessionManager, events, startCwds };
	}

	it("keeps reload session_start restoration silent on a bound SDK session", async () => {
		const { root, subDir, session, sessionManager, events, startCwds } = await createSdkCwdObserver("dir-b");
		try {
			await session.bindExtensions({ uiContext: createTestUiContext() });
			expect(startCwds).toEqual([root]);
			expect(events).toEqual([]);

			await session.prompt("/cwd dir-b");
			expect(session.executionCwd).toBe(subDir);
			expect(events).toEqual([{ sessionManager, cwd: subDir }]);

			events.length = 0;
			startCwds.length = 0;
			await session.reload();
			expect(startCwds).toEqual([subDir]);
			expect(session.executionCwd).toBe(subDir);
			expect(events).toEqual([]);
		} finally {
			await session.dispose();
		}
	});

	it("notifies on the first navigateTree() branch switch after an unbound SDK reload", async () => {
		const { root, subDir, rootAnchorId, session, sessionManager, events } = await createSdkCwdObserver("sub");
		try {
			await session.prompt("/cwd sub");
			expect(session.executionCwd).toBe(subDir);
			events.length = 0;

			await session.reload();
			expect(events).toEqual([]);

			await session.navigateTree(rootAnchorId);
			expect(session.executionCwd).toBe(root);
			expect(events).toEqual([{ sessionManager, cwd: root }]);
		} finally {
			await session.dispose();
		}
	});
});
