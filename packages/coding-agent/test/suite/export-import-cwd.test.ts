import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { Container, Editor, getKeybindings, setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { BUG_REPORT_CUSTOM_ENTRY_TYPE, bugReportArchiveFileName } from "../../src/core/bug-report.ts";
import { exportFromFile, exportSessionToHtml } from "../../src/core/export-html/index.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { exportSessionToDataFile, exportSessionToJsonl } from "../../src/core/session-export.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { getEditorTheme } from "../../src/core/theme/widgets.ts";
import { isRecord } from "../../src/extensions/change-working-dir/native-paths.ts";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../src/index.ts";
import { reportBug } from "../../src/modes/interactive/bug-report.ts";
import { ExtensionEditorComponent } from "../../src/modes/interactive/components/extension-editor.ts";
import { ExtensionSelectorComponent } from "../../src/modes/interactive/components/extension-selector.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { createHarness } from "./harness.ts";

function requireSessionFile(manager: Pick<SessionManager, "getSessionFile">): string {
	const file = manager.getSessionFile();
	if (file === undefined) {
		throw new Error("Expected session file");
	}
	return file;
}

function createImportCommandFixture(
	runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>>,
	promptForMissingSessionCwd: () => Promise<"fork" | undefined>,
) {
	const handleImportCommand: unknown = Reflect.get(InteractiveMode.prototype, "handleImportCommand");
	if (typeof handleImportCommand !== "function") {
		throw new Error("Expected InteractiveMode.prototype.handleImportCommand");
	}
	const handleRuntimeReplacementError: unknown = Reflect.get(
		InteractiveMode.prototype,
		"handleRuntimeReplacementError",
	);
	if (typeof handleRuntimeReplacementError !== "function") {
		throw new Error("Expected InteractiveMode.prototype.handleRuntimeReplacementError");
	}
	const getPathCommandArgument: unknown = Reflect.get(InteractiveMode.prototype, "getPathCommandArgument");
	const switchToForkedSession: unknown = Reflect.get(InteractiveMode.prototype, "switchToForkedSession");
	const context = {
		clearStatusIndicator: vi.fn<() => void>(),
		runtimeHost: runtime,
		get sessionManager() {
			return runtime.session.sessionManager;
		},
		createProjectTrustContext: vi.fn<() => void>(),
		showError: vi.fn<(message: string) => void>(),
		showStatus: vi.fn<(message: string) => void>(),
		showExtensionConfirm: vi.fn<() => Promise<boolean>>(async () => true),
		handleRuntimeSessionChange: vi.fn<() => Promise<void>>(async () => undefined),
		renderCurrentSessionState: vi.fn<() => void>(),
		handleRuntimeReplacementError: vi.fn<(this: unknown, prefix: string, error: unknown) => unknown>(
			function (prefix, error) {
				return handleRuntimeReplacementError.call(this, prefix, error);
			},
		),
		getCrashExtensionHint: () => undefined,
		recordCrash: () => false,
		stop: async () => {
			throw new Error("unexpected fatal error");
		},
		promptForMissingSessionCwd: vi.fn<() => Promise<"fork" | undefined>>(promptForMissingSessionCwd),
		switchToForkedSession,
		getPathCommandArgument,
	};
	return {
		context,
		run: async (text: string) => {
			const result: unknown = handleImportCommand.call(context, text);
			await result;
		},
	};
}

describe("export and import session cwd resolution (PIF-309)", () => {
	const originalCwd = process.cwd();
	const originalHome = process.env.HOME;
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		process.chdir(originalCwd);
		if (originalHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = originalHome;
		}
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	function createTempRoot(prefix: string): string {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		cleanups.push(() => {
			rmSync(dir, { recursive: true, force: true });
		});
		return dir;
	}

	async function createRuntimeInDirs(
		launchDir: string,
		sessionCwd: string,
		agentDir: string,
		{
			extensionFactory,
			sessionDir = join(agentDir, "sessions"),
		}: {
			extensionFactory?: ExtensionFactory;
			sessionDir?: string;
		} = {},
	) {
		const faux = registerFauxProvider({
			models: [{ id: "faux-1", reasoning: false }],
		});
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));

		const runtime = await createAgentSessionRuntime(
			async ({ cwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
				const services = await createAgentSessionServices({
					cwd,
					agentDir: runtimeAgentDir,
					resourceLoaderOptions: {
						extensionFactories: [
							(pi: ExtensionAPI) => {
								pi.registerProvider(faux.getModel().provider, {
									baseUrl: faux.getModel().baseUrl,
									apiKey: "faux-key",
									api: faux.api,
									models: faux.models.map((m) => ({
										id: m.id,
										name: m.name,
										api: m.api,
										reasoning: m.reasoning,
										input: m.input,
										cost: m.cost,
										contextWindow: m.contextWindow,
										maxTokens: m.maxTokens,
									})),
								});
								return extensionFactory?.(pi);
							},
						],
						noSkills: true,
						noPromptTemplates: true,
						noThemes: true,
					},
				});
				const created = await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				});
				return { ...created, services, diagnostics: services.diagnostics };
			},
			{
				cwd: sessionCwd,
				agentDir,
				sessionManager: SessionManager.create(sessionCwd, sessionDir),
			},
		);

		cleanups.push(async () => {
			await runtime.dispose();
			faux.unregister();
		});

		process.chdir(launchDir);
		return { runtime, faux };
	}

	it("resolves relative, default, and ~/ paths in export methods against session cwd instead of process.cwd()", async () => {
		const root = createTempRoot("pi-pif-309-export-");
		const launchDir = join(root, "launch");
		const projDir = join(root, "proj");
		const homeDir = join(root, "home");
		const agentDir = join(root, "agent");
		mkdirSync(launchDir, { recursive: true });
		mkdirSync(projDir, { recursive: true });
		mkdirSync(homeDir, { recursive: true });
		process.env.HOME = homeDir;

		const { runtime, faux } = await createRuntimeInDirs(launchDir, projDir, agentDir);
		faux.setResponses([fauxAssistantMessage("hello")]);
		await runtime.session.prompt("hi");

		const htmlOut = await runtime.session.exportToHtml("rel/out.html");
		expect(htmlOut).toBe(join(projDir, "rel/out.html"));
		expect(existsSync(join(projDir, "rel/out.html"))).toBe(true);
		expect(existsSync(join(launchDir, "rel/out.html"))).toBe(false);

		const homeHtmlOut = await runtime.session.exportToHtml("~/home-export.html");
		expect(homeHtmlOut).toBe(join(homeDir, "home-export.html"));
		expect(existsSync(join(homeDir, "home-export.html"))).toBe(true);

		const defaultHtmlOut = await runtime.session.exportToHtml();
		expect(dirname(defaultHtmlOut)).toBe(projDir);
		expect(existsSync(defaultHtmlOut)).toBe(true);

		const jsonlOut = runtime.session.exportToJsonl("rel/out.jsonl");
		expect(jsonlOut).toBe(join(projDir, "rel/out.jsonl"));
		expect(existsSync(join(projDir, "rel/out.jsonl"))).toBe(true);
		expect(existsSync(join(launchDir, "rel/out.jsonl"))).toBe(false);

		const fileJsonOut = await runtime.session.exportToFile("rel/out.json");
		expect(fileJsonOut).toBe(join(projDir, "rel/out.json"));
		expect(existsSync(join(projDir, "rel/out.json"))).toBe(true);
		expect(existsSync(join(launchDir, "rel/out.json"))).toBe(false);
	});

	it("resolves direct session-export and export-html helpers against sessionManager.getCwd() or explicit cwd", async () => {
		const root = createTempRoot("pi-pif-309-helpers-");
		const launchDir = join(root, "launch");
		const projDir = join(root, "proj");
		const sessionDir = join(root, "sessions");
		mkdirSync(launchDir, { recursive: true });
		mkdirSync(projDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		process.chdir(launchDir);

		const sm = SessionManager.create(projDir, sessionDir);
		sm.appendMessage({ role: "user", content: "hello", timestamp: 1 });

		const directHtml = await exportSessionToHtml(sm, undefined, "direct/session.html");
		expect(directHtml).toBe(join(projDir, "direct/session.html"));
		expect(existsSync(join(projDir, "direct/session.html"))).toBe(true);
		expect(existsSync(join(launchDir, "direct/session.html"))).toBe(false);

		const directJsonl = exportSessionToJsonl(sm, "direct/session.jsonl");
		expect(directJsonl).toBe(join(projDir, "direct/session.jsonl"));
		expect(existsSync(join(projDir, "direct/session.jsonl"))).toBe(true);
		expect(existsSync(join(launchDir, "direct/session.jsonl"))).toBe(false);

		const directJson = await exportSessionToDataFile(sm, "direct/session.json");
		expect(directJson).toBe(join(projDir, "direct/session.json"));
		expect(existsSync(join(projDir, "direct/session.json"))).toBe(true);
		expect(existsSync(join(launchDir, "direct/session.json"))).toBe(false);

		const explicitCwdHtml = await exportFromFile("direct/session.jsonl", {
			cwd: projDir,
			outputPath: "direct/from-file.html",
		});
		expect(explicitCwdHtml).toBe(join(projDir, "direct/from-file.html"));
		expect(existsSync(join(projDir, "direct/from-file.html"))).toBe(true);

		writeFileSync(join(launchDir, "launch.jsonl"), readFileSync(directJsonl, "utf8"));
		const fallbackCwdHtml = await exportFromFile("launch.jsonl", "launch-out.html");
		expect(fallbackCwdHtml).toBe(join(launchDir, "launch-out.html"));
		expect(existsSync(join(launchDir, "launch-out.html"))).toBe(true);
	});

	it.each(["", '{"event":"not a session"}\n'])(
		"PEA-248 rejects invalid JSONL %j without switching sessions or leaving a copy",
		async (content) => {
			const root = createTempRoot("pi-invalid-import-");
			const source = join(root, "download.jsonl");
			writeFileSync(source, content);
			const { runtime } = await createRuntimeInDirs(root, root, join(root, "agent"));
			const original = runtime.session;
			const destination = join(original.sessionManager.getSessionDir(), "download.jsonl");

			await expect(runtime.importFromJsonl(source)).rejects.toThrow(/session/i);
			expect(runtime.session).toBe(original);
			expect(existsSync(destination)).toBe(false);
			expect(readFileSync(source, "utf8")).toBe(content);
		},
	);

	it("copies blobs from a nested custom journal's ancestor store before switching runtime", async () => {
		const root = createTempRoot("pi-import-blobs-");
		const agentDir = join(root, "agent");
		const sourceDir = join(root, "source");
		const bytes = Buffer.alloc(33 * 1024, 0xa3);
		const image = { type: "image" as const, mimeType: "image/webp", data: bytes.toString("base64") };
		const ref = `${createHash("sha256").update(bytes).digest("hex")}.webp`;
		const sourceFile = join(sourceDir, "runs", "job.jsonl");
		const source = SessionManager.open(sourceFile, sourceDir, root);
		const imageId = source.appendMessage({ role: "user", timestamp: 1, content: [image] });
		const { runtime } = await createRuntimeInDirs(root, root, agentDir);

		expect(await runtime.importFromJsonl(sourceFile)).toEqual({ cancelled: false });
		const imported = runtime.session.sessionManager;
		expect(imported.getSessionId()).toBe(source.getSessionId());
		const importedFile = requireSessionFile(imported);
		expect(readFileSync(importedFile, "utf8")).toContain(`"blobRef":"${ref}"`);
		expect(readFileSync(join(agentDir, "sessions", "blobs", ref))).toEqual(bytes);
		rmSync(join(sourceDir, "blobs", ref));
		expect(SessionManager.open(importedFile, undefined, root, { agentDir }).getEntry(imageId)).toMatchObject({
			message: { content: [image] },
		});
	});

	it("copies a nested custom journal's blobs when importing into its parent custom root", async () => {
		const root = createTempRoot("pi-import-parent-blobs-");
		const agentDir = join(root, "agent");
		const archive = join(root, "archive");
		const team = join(archive, "team");
		const path = join(team, "run.jsonl");
		const bytes = Buffer.alloc(33 * 1024, 0xa3);
		const image = { type: "image" as const, mimeType: "image/webp", data: bytes.toString("base64") };
		const ref = `${createHash("sha256").update(bytes).digest("hex")}.webp`;
		const source = SessionManager.open(path, team, root);
		const imageId = source.appendMessage({ role: "user", timestamp: 1, content: [image] });
		const sourceBlob = join(team, "blobs", ref);
		const targetBlob = join(archive, "blobs", ref);
		expect(readFileSync(sourceBlob)).toEqual(bytes);
		expect(existsSync(targetBlob)).toBe(false);
		const { runtime } = await createRuntimeInDirs(root, root, agentDir, { sessionDir: archive });

		expect(await runtime.importFromJsonl(path)).toEqual({ cancelled: false });
		const imported = requireSessionFile(runtime.session.sessionManager);
		expect(imported).toBe(join(archive, "run.jsonl"));
		expect(readFileSync(targetBlob)).toEqual(bytes);
		rmSync(sourceBlob);
		expect(SessionManager.open(imported, archive).getEntry(imageId)).toMatchObject({
			message: { content: [image] },
		});
	});

	it("resolves relative and ~/ paths in importFromJsonl against session cwd instead of process.cwd()", async () => {
		const root = createTempRoot("pi-pif-309-import-");
		const launchDir = join(root, "launch");
		const projDir = join(root, "proj");
		const homeDir = join(root, "home");
		const agentDir = join(root, "agent");
		mkdirSync(join(projDir, "rel"), { recursive: true });
		mkdirSync(launchDir, { recursive: true });
		mkdirSync(homeDir, { recursive: true });
		process.env.HOME = homeDir;

		const source = SessionManager.create(projDir, join(root, "source-sessions"));
		source.appendMessage({ role: "user", content: "imported from proj", timestamp: 1 });
		const relImportFile = join(projDir, "rel/chat.jsonl");
		writeFileSync(relImportFile, readFileSync(requireSessionFile(source), "utf8"));

		const homeSource = SessionManager.create(projDir, join(root, "home-source-sessions"));
		homeSource.appendMessage({ role: "user", content: "imported from home", timestamp: 2 });
		writeFileSync(join(homeDir, "chat.jsonl"), readFileSync(requireSessionFile(homeSource), "utf8"));

		const { runtime } = await createRuntimeInDirs(launchDir, projDir, agentDir);

		const relResult = await runtime.importFromJsonl("rel/chat.jsonl");
		expect(relResult.cancelled).toBe(false);
		expect(
			runtime.session.sessionManager
				.getEntries()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "imported from proj",
				),
		).toBe(true);

		const homeResult = await runtime.importFromJsonl("~/chat.jsonl");
		expect(homeResult.cancelled).toBe(false);
		expect(
			runtime.session.sessionManager
				.getEntries()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "imported from home",
				),
		).toBe(true);
	});

	it("follows change_dir (pi-change-working-dir) for export and import after directory changes", async () => {
		const root = createTempRoot("pi-pif-309-changedir-");
		const launchDir = join(root, "launch");
		const projDir = join(root, "proj");
		const agentDir = join(root, "agent");
		mkdirSync(launchDir, { recursive: true });
		mkdirSync(join(projDir, "imports"), { recursive: true });

		let activeDir = launchDir;
		let ownerError: string | undefined;
		let activeSessionManager: ExtensionContext["sessionManager"] | undefined;
		const createChangeDirExtension = (): ExtensionFactory => {
			let currentDir = launchDir;
			return (pi) => {
				pi.on("session_start", (_event, ctx) => {
					activeSessionManager = ctx.sessionManager;
				});
				pi.registerTool({
					name: "change_dir",
					label: "Change Directory",
					description: "Switch active directory",
					parameters: Type.Object({ path: Type.String() }),
					async execute(_id, params) {
						currentDir = params.path;
						activeDir = currentDir;
						return { content: [{ type: "text", text: currentDir }], details: { cwd: currentDir } };
					},
				});
				pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
					if (!isRecord(value) || value.sessionManager !== activeSessionManager) {
						return;
					}
					value.result =
						ownerError !== undefined && ownerError !== ""
							? { cwd: activeDir, error: ownerError }
							: { cwd: currentDir };
				});
			};
		};

		const harness = await createHarness({
			extensionFactories: [createChangeDirExtension()],
		});
		cleanups.push(() => harness.cleanup());
		await harness.session.bindExtensions({ mode: "rpc" });
		process.chdir(launchDir);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("change_dir", { path: projDir })], { stopReason: "toolUse" }),
			fauxAssistantMessage("switched"),
		]);
		await harness.session.prompt("switch dir");

		const jsonlPath = harness.session.exportToJsonl("after-cd.jsonl");
		expect(jsonlPath).toBe(join(projDir, "after-cd.jsonl"));
		expect(existsSync(join(projDir, "after-cd.jsonl"))).toBe(true);
		expect(existsSync(join(launchDir, "after-cd.jsonl"))).toBe(false);

		const jsonPath = await harness.session.exportToFile("after-cd.json");
		expect(jsonPath).toBe(join(projDir, "after-cd.json"));
		expect(existsSync(join(projDir, "after-cd.json"))).toBe(true);

		initTheme("dark");
		const runExportBugZip = async () => {
			const previousKeybindings = getKeybindings();
			const keybindings = new KeybindingsManager();
			setKeybindings(keybindings);
			const ui = new TuiMainScreen(new VirtualTerminal());
			const editorContainer = new Container();
			const editor = new Editor(ui, getEditorTheme());
			const showStatus = vi.fn<(message: string) => void>();
			const showError = vi.fn<(message: string) => void>();
			try {
				const pending = reportBug({
					session: harness.session,
					ui,
					editorContainer,
					editor,
					keybindings,
					showStatus,
					showError,
				});
				const descriptionEditor = editorContainer.children[0];
				if (!(descriptionEditor instanceof ExtensionEditorComponent)) {
					throw new Error("Missing description editor");
				}
				descriptionEditor.handleInput("\r");

				await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
				const firstSelector = editorContainer.children[0];
				if (!(firstSelector instanceof ExtensionSelectorComponent)) {
					throw new Error("Missing first selector");
				}
				firstSelector.handleInput("\r");

				await vi.waitFor(() => expect(editorContainer.children[0]).toBeInstanceOf(ExtensionSelectorComponent));
				const deliverySelector = editorContainer.children[0];
				if (!(deliverySelector instanceof ExtensionSelectorComponent)) {
					throw new Error("Missing delivery selector");
				}
				deliverySelector.handleInput("j");
				deliverySelector.handleInput("\r");
				await pending;
				return { showStatus, showError };
			} finally {
				setKeybindings(previousKeybindings);
			}
		};

		const zipOutcome = await runExportBugZip();
		expect(zipOutcome.showError).not.toHaveBeenCalled();
		const bugEntry = harness.sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "custom" && entry.customType === BUG_REPORT_CUSTOM_ENTRY_TYPE);
		if (bugEntry?.type !== "custom") {
			throw new Error("Expected custom bug report entry");
		}
		const rawBugData: unknown = bugEntry.data;
		if (
			typeof rawBugData !== "object" ||
			rawBugData === null ||
			!("id" in rawBugData) ||
			typeof rawBugData.id !== "string"
		) {
			throw new Error("Expected bug report data with id");
		}
		const bugPath = "path" in rawBugData && typeof rawBugData.path === "string" ? rawBugData.path : undefined;
		if (bugPath === undefined) {
			throw new Error("Expected bug report archive path");
		}
		expect(bugPath).toBe(join(projDir, bugReportArchiveFileName(rawBugData.id)));
		expect(existsSync(bugPath)).toBe(true);
		expect(existsSync(join(launchDir, bugReportArchiveFileName(rawBugData.id)))).toBe(false);

		const bashInChangedDir = await harness.session.executeBash("pwd");
		expect(realpathSync(bashInChangedDir.output.trim())).toBe(realpathSync(projDir));

		ownerError = "Selected directory is unavailable";
		await expect(harness.session.executeBash("pwd")).rejects.toThrow("Selected directory is unavailable");
		const blockedZip = await runExportBugZip();
		expect(blockedZip.showError).toHaveBeenCalledWith(
			"Failed to write bug report: Selected directory is unavailable",
		);
		ownerError = undefined;

		// Also verify runtime importFromJsonl + exportToHtml after change_dir
		const { runtime, faux } = await createRuntimeInDirs(launchDir, launchDir, agentDir, {
			extensionFactory: createChangeDirExtension(),
		});
		runtime.setRebindSession(async (session) => {
			await session.bindExtensions({ mode: "rpc" });
		});
		await runtime.session.bindExtensions({ mode: "rpc" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("change_dir", { path: projDir })], { stopReason: "toolUse" }),
			fauxAssistantMessage("switched runtime"),
		]);
		await runtime.session.prompt("switch dir in runtime");

		const htmlOut = await runtime.session.exportToHtml("after-cd.html");
		expect(htmlOut).toBe(join(projDir, "after-cd.html"));
		expect(existsSync(join(projDir, "after-cd.html"))).toBe(true);
		expect(existsSync(join(launchDir, "after-cd.html"))).toBe(false);

		const importSource = SessionManager.create(projDir, join(root, "import-src"));
		importSource.appendMessage({ role: "user", content: "from changed dir", timestamp: 3 });
		writeFileSync(join(projDir, "imports/moved.jsonl"), readFileSync(requireSessionFile(importSource), "utf8"));

		const imported = await runtime.importFromJsonl("imports/moved.jsonl");
		expect(imported.cancelled).toBe(false);
		expect(
			runtime.session.sessionManager
				.getEntries()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "from changed dir",
				),
		).toBe(true);

		// Re-bind owner to the newly imported session and verify error propagation
		ownerError = "Selected directory is unavailable";
		await expect(runtime.session.exportToHtml("blocked.html")).rejects.toThrow("Selected directory is unavailable");
		await expect(runtime.importFromJsonl("imports/moved.jsonl")).rejects.toThrow("Selected directory is unavailable");

		// Interactive /import surfaces owner cwd errors non-fatally and still imports absolute paths
		const { context: interactiveCtx, run: runInteractiveImport } = createImportCommandFixture(
			runtime,
			async () => undefined,
		);

		await runInteractiveImport("/import imports/moved.jsonl");
		expect(interactiveCtx.showError).toHaveBeenCalledWith(
			"Failed to import session: Selected directory is unavailable",
		);
		expect(interactiveCtx.handleRuntimeReplacementError).not.toHaveBeenCalled();

		interactiveCtx.showError.mockClear();
		const absSource = SessionManager.create(projDir, join(root, "abs-import-src"));
		absSource.appendMessage({ role: "user", content: "from absolute import", timestamp: 4 });
		const absImportPath = join(root, "abs-session.jsonl");
		writeFileSync(absImportPath, readFileSync(requireSessionFile(absSource), "utf8"));

		await runInteractiveImport(`/import ${absImportPath}`);
		expect(interactiveCtx.showError).not.toHaveBeenCalled();
		expect(interactiveCtx.handleRuntimeReplacementError).not.toHaveBeenCalled();
		expect(
			runtime.session.sessionManager
				.getEntries()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "from absolute import",
				),
		).toBe(true);
	});

	it("resolves relative paths when interactive /import forks a missing-cwd session", async () => {
		const root = createTempRoot("pi-pif-309-interactive-fork-");
		const launchDir = join(root, "launch");
		const projDir = join(root, "proj");
		const missingCwd = join(root, "gone-proj");
		const agentDir = join(root, "agent");
		mkdirSync(launchDir, { recursive: true });
		mkdirSync(join(projDir, "exports"), { recursive: true });

		const orphan = SessionManager.create(missingCwd, join(root, "orphan-sessions"));
		orphan.appendMessage({ role: "user", content: "orphan message", timestamp: 1 });
		writeFileSync(join(projDir, "exports/orphan.jsonl"), readFileSync(requireSessionFile(orphan), "utf8"));

		const { runtime } = await createRuntimeInDirs(launchDir, projDir, agentDir);
		const { context, run: runImport } = createImportCommandFixture(runtime, async () => "fork");

		await runImport("/import exports/orphan.jsonl");

		expect(context.showError).not.toHaveBeenCalled();
		expect(runtime.session.sessionManager.getCwd()).toBe(projDir);
		expect(
			runtime.session.sessionManager
				.getEntries()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "orphan message",
				),
		).toBe(true);
	});
});
