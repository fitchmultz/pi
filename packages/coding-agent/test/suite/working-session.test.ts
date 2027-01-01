import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Text, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { AgentSession, AgentSessionEvent } from "../../src/core/agent-session.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { createAgentSessionServices } from "../../src/core/agent-session-services.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	SessionStartEvent,
} from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { copyWorkingSession, openWorkingSession, parseWorkingSession } from "../../src/core/working-session.ts";
import { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";
import { createHarnessPool, isRecord, readReflect } from "./working-session.test-support.ts";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function nextImmediate(): Promise<void> {
	return new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

function createSessionRuntime(session: AgentSession, cwd: string): AgentSessionRuntime {
	return new AgentSessionRuntime(
		session,
		{
			cwd,
			agentDir: cwd,
			modelRuntime: session.modelRuntime,
			settingsManager: session.settingsManager,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("runtime replacement is not used in this test");
		},
	);
}

interface InteractiveWorkingSessionView {
	isInitialized: boolean;
	isShuttingDown: boolean;
	defaultEditor: CustomEditor;
	ui: TUI;
	editorContainer: { children: Array<{ handleInput?: (data: string) => void }> };
	showOAuthSelector: (mode: "logout") => Promise<void>;
	setupEditorSubmitHandler: () => void;
	rebindCurrentSession: () => Promise<void>;
}

function assertInteractiveWorkingSessionView(value: unknown): asserts value is InteractiveWorkingSessionView {
	if (
		!isRecord(value) ||
		typeof value.isInitialized !== "boolean" ||
		typeof value.isShuttingDown !== "boolean" ||
		!(value.defaultEditor instanceof CustomEditor) ||
		!isRecord(value.ui) ||
		!isRecord(value.editorContainer) ||
		!Array.isArray(value.editorContainer.children) ||
		typeof value.showOAuthSelector !== "function" ||
		typeof value.setupEditorSubmitHandler !== "function" ||
		typeof value.rebindCurrentSession !== "function"
	) {
		throw new Error("InteractiveMode instance did not expose expected working-session view state");
	}
}

interface RestoredStartupView {
	isInitialized: boolean;
	restoredInputPaused: boolean;
	pendingUserInputs: unknown[];
	chatContainer: { render: (width: number) => string[] };
	rebindCurrentSession: () => Promise<void>;
	showStatus: (message: string) => void;
	submitUserInput: (input: unknown) => Promise<void>;
}

function assertRestoredStartupView(value: unknown): asserts value is RestoredStartupView {
	if (
		!isRecord(value) ||
		typeof value.isInitialized !== "boolean" ||
		typeof value.restoredInputPaused !== "boolean" ||
		!Array.isArray(value.pendingUserInputs) ||
		!isRecord(value.chatContainer) ||
		typeof value.chatContainer.render !== "function" ||
		typeof value.rebindCurrentSession !== "function" ||
		typeof value.showStatus !== "function" ||
		typeof value.submitUserInput !== "function"
	) {
		throw new Error("InteractiveMode instance did not expose expected restored startup view state");
	}
}

// These tests own complete SDK state and the awaited native admission/turn boundary.
// The existing boundary suite protects scheduling but cannot protect a held save.
describe("Native working sessions", () => {
	const { harnesses, cleanup } = createHarnessPool();
	afterEach(cleanup);

	it("restores mixed origins and normalizes queued media in place (PIF-378, PIF-405, PIF-494)", async () => {
		const h = await createHarness({ models: [{ id: "media", input: ["text", "image", "audio"] }] });
		harnesses.push(h);
		await h.session.bindExtensions({});
		const image = {
			type: "image" as const,
			mimeType: "image/bmp",
			data: "Qk1OAAAAAAAAADYAAAAoAAAAAgAAAAMAAAABABgAAAAAABgAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAAAAP8AAP8AAAAA/wAA/wAA",
		};
		const audio = { type: "audio" as const, mimeType: "audio/wav", data: "YXVk" };
		const reportOrigin = { kind: "agent", name: "reviewer" } as const;
		await h.session.sendCustomMessage({
			customType: "review",
			content: "persisted report",
			display: true,
			origin: reportOrigin,
		});
		await h.session.steer("steering", [audio, image, audio]);
		await h.session.followUp("follow-up", [audio, image, audio]);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		expect(hold.state.entries.find((entry) => entry.type === "custom_message")).toMatchObject({
			content: "persisted report",
			origin: reportOrigin,
		});
		expect(hold.state.steering[0]).toMatchObject({ origin: { kind: "human" } });
		const capture = async (session: Harness["session"]) => {
			const requests: Array<Array<Extract<AgentMessage, { role: "user" }>["content"]>> = [];
			h.setResponses(
				["one", "two", "three"].map((reply) => (context) => {
					requests.push(context.messages.filter((m) => m.role === "user").map((m) => m.content));
					return fauxAssistantMessage(reply);
				}),
			);
			await session.prompt("start");
			return requests;
		};
		const live = await capture(h.session);
		expect(live[0]?.map((content) => getMessageText({ content }))).toContain(
			"[agent:reviewer] persisted report [/agent]",
		);
		const finalUserContents = live.at(-1) ?? [];
		const isExactAudio = (block: (typeof finalUserContents)[number] extends string | Array<infer B> ? B : never) =>
			block.type === "audio" &&
			block.mimeType === audio.mimeType &&
			block.data === audio.data &&
			Object.keys(block).length === 3;
		const isExactPngImage = (block: (typeof finalUserContents)[number] extends string | Array<infer B> ? B : never) =>
			block.type === "image" &&
			block.mimeType === "image/png" &&
			!block.data.startsWith("Qk") &&
			Object.keys(block).length === 3;
		const isExactCaption = (
			block: (typeof finalUserContents)[number] extends string | Array<infer B> ? B : never,
			label: string,
		) =>
			block.type === "text" && new RegExp(`${label}.*BMP`, "is").test(block.text) && Object.keys(block).length === 2;
		for (const label of ["steering", "follow-up"]) {
			expect(
				finalUserContents.some(
					(content) =>
						Array.isArray(content) &&
						content.length === 4 &&
						isExactCaption(content[0], label) &&
						isExactAudio(content[1]) &&
						isExactPngImage(content[2]) &&
						isExactAudio(content[3]),
				),
			).toBe(true);
		}
		const { session } = await createAgentSession({
			workingSession: parseWorkingSession(JSON.stringify(hold.state)),
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			await session.bindExtensions({});
			expect(await capture(session)).toEqual(live);
		} finally {
			await session.dispose();
		}
	});

	it("gives queued legacy input unknown origin without losing a saved human sender (PIF-494)", async () => {
		const h = await createHarness();
		harnesses.push(h);
		await h.session.steer("legacy steering");
		await h.session.followUp("known human");
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const legacy = hold.state.steering.at(0);
		if (legacy?.role !== "user") {
			throw new Error("Expected saved steering");
		}
		expect(() =>
			parseWorkingSession(
				JSON.stringify({ ...hold.state, steering: [{ ...legacy, origin: { kind: "human", name: 1 } }] }),
			),
		).toThrow("steering[0].origin");
		delete legacy.origin;
		h.session.restoreWorkingSession(parseWorkingSession(JSON.stringify(hold.state)));

		expect(h.session.getQueuedUserPrompts()).toEqual({
			steering: [{ text: "legacy steering", images: [], origin: { kind: "unknown" } }],
			followUp: [{ text: "known human", images: [], origin: { kind: "human" } }],
		});
		const request: string[] = [];
		h.setResponses([
			(context) => {
				request.push(...context.messages.filter((message) => message.role === "user").map(getMessageText));
				return fauxAssistantMessage("answered");
			},
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("start");
		expect(request).toEqual(["start", "[unknown] legacy steering [/unknown]"]);
	});

	it("marks only the first start after restore and preserves the SDK host's event (PIF-362)", async () => {
		const starts: SessionStartEvent[] = [];
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (event) => {
						starts.push(event);
					});
				},
			],
		});
		harnesses.push(h);
		await h.session.bindExtensions({});
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const sessionStartEvent: SessionStartEvent = {
			type: "session_start",
			reason: "resume",
			previousSessionFile: join(h.tempDir, "previous.jsonl"),
		};
		const { session } = await createAgentSession({
			workingSession: hold.state,
			sessionStartEvent,
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			await session.bindExtensions({});
			await session.bindExtensions({});
			await session.reload();
			expect(sessionStartEvent).not.toHaveProperty("restoredFromWorkingSession");
			expect(starts).toStrictEqual([
				{ type: "session_start", reason: "startup" },
				{ ...sessionStartEvent, restoredFromWorkingSession: true },
				sessionStartEvent,
				{ type: "session_start", reason: "reload" },
			]);
		} finally {
			await session.dispose();
		}
	});

	it("joins detached nested execution and its sequential queue before granting sleep", async () => {
		const execution = deferred();
		let ctx!: ExtensionToolContext;
		const calls: ReturnType<ExtensionToolContext["executeTool"]>[] = [];
		const executed: string[] = [];
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "nested",
						label: "Nested",
						description: "Detached work",
						exposure: "deferred",
						executionMode: "sequential",
						parameters: Type.Object({ value: Type.String() }),
						execute: async (_id, args) => {
							executed.push(args.value);
							await execution.promise;
							return { content: [{ type: "text", text: args.value }], details: {} };
						},
					});
					pi.registerTool({
						name: "launch",
						label: "Launch",
						description: "Launch detached work",
						parameters: Type.Object({}),
						execute: async (_id, _args, _signal, _update, context) => {
							ctx = context;
							calls.push(ctx.executeTool("nested", { value: "first" }));
							calls.push(ctx.executeTool("nested", { value: "second" }));
							return { content: [], details: {} };
						},
					});
				},
			],
		});
		harnesses.push(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("launch", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("outer complete"),
		]);
		await h.session.prompt("start");
		await vi.waitFor(() => expect(executed).toEqual(["first"]));
		const state = { acquired: false };
		const acquisition = h.session.acquireWorkingSession().then((hold) => {
			state.acquired = true;
			return hold;
		});
		await nextImmediate();
		const grantedWhileExecuting = state.acquired;
		execution.resolve();
		// Release a baseline's incorrectly early hold before nested result events run.
		if (grantedWhileExecuting) {
			await (await acquisition).release();
		}
		const results = await Promise.all(calls);
		const hold = await acquisition;
		try {
			expect(grantedWhileExecuting).toBe(false);
			expect(executed).toEqual(["first", "second"]);
			expect(results.map((result) => result.result.content)).toEqual([
				[{ type: "text", text: "first" }],
				[{ type: "text", text: "second" }],
			]);
			expect(hold.sleepReady).toBe(true);
			await expect(ctx.executeTool("nested", { value: "held" })).rejects.toThrow("reserved for saving");
			expect(executed).toEqual(["first", "second"]);
		} finally {
			await hold.release();
		}
	});

	it("allows display-only extension updates during a hold while refusing editor mutation", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const status = vi.fn<ExtensionUIContext["setStatus"]>();
		const title = vi.fn<ExtensionUIContext["setTitle"]>();
		const widget = vi.fn<(key: string, content: unknown, options?: unknown) => void>();
		await h.session.bindExtensions({
			uiContext: createTestUiContext({ setStatus: status, setTitle: title, setWidget: widget }),
		});
		const hold = await h.session.acquireWorkingSession();
		try {
			const ui = h.session.extensionRunner.getUIContext();
			ui.setStatus("timer", "working");
			ui.setTitle("same session");
			ui.setWidget("progress", ["1/2"]);
			expect(status).toHaveBeenCalledWith("timer", "working");
			expect(title).toHaveBeenCalledWith("same session");
			expect(widget).toHaveBeenCalledWith("progress", ["1/2"]);
			expect(hold.invalidated.aborted).toBe(false);
			expect(() => ui.setEditorText("new draft")).toThrow("reserved");
			expect(hold.invalidated.aborted).toBe(true);
		} finally {
			await hold.release();
		}
	});

	it.each([false, true].flatMap((nullLeaf) => [false, true].map((native) => ({ nullLeaf, native }))))(
		"restores all branches, context edits, full queues and loadout without replay; null leaf=$nullLeaf, native=$native",
		async ({ nullLeaf, native }) => {
			const h = await createHarness({
				allowedToolNames: ["read", "bash"],
				excludedToolNames: ["bash"],
				extensionFactories: native ? undefined : [(pi) => pi.registerFlag("saved-flag", { type: "string" })],
			});
			harnesses.push(h);
			const selected = h.sessionManager.appendMessage({ role: "user", content: "selected branch", timestamp: 10 });
			const abandoned = h.sessionManager.appendMessage({ role: "user", content: "abandoned branch", timestamp: 11 });
			h.sessionManager.branch(selected);
			const selectedLeaf = h.sessionManager.appendContextEdit(selected, { content: "edited selected branch" });
			if (nullLeaf) {
				h.sessionManager.resetLeaf();
			}
			h.session.refreshContext();
			h.session.setActiveToolsByName(["read"]);
			h.settingsManager.applyOverrides({ shellCommandPrefix: "native unsent setting" });
			h.session.setScopedModels([{ model: h.getModel(), thinkingLevel: "high" }]);
			const steering: AgentMessage[] = [
				{
					role: "user",
					content: [
						{ type: "text", text: "first" },
						{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
					],
					origin: { kind: "human" },
					timestamp: 20,
				},
				{
					role: "custom",
					customType: "steer-tail",
					content: "second",
					display: false,
					details: { opaque: [1, 2] },
					origin: { kind: "extension" },
					timestamp: 21,
				},
			];
			const followUp: AgentMessage[] = [
				{
					role: "custom",
					customType: "follow-first",
					followUpKey: "keep-through-handoff",
					content: "third",
					display: true,
					details: { owned: "extension" },
					origin: { kind: "extension" },
					timestamp: 22,
				},
				{ role: "user", content: "fourth", origin: { kind: "human" }, timestamp: 23 },
			];
			for (const message of steering) {
				h.session.agent.steer(message);
			}
			for (const message of followUp) {
				h.session.agent.followUp(message);
			}
			await h.session.sendCustomMessage(
				{ customType: "aside", content: "next prompt only", display: false, details: { nested: true } },
				{ deliverAs: "nextTurn" },
			);
			const hold = await h.session.acquireWorkingSession();
			expect(hold.sleepReady).toBe(true);
			expect(hold.state.steering).toEqual(steering);
			expect(hold.state.followUp).toEqual(followUp);
			const state = parseWorkingSession(JSON.stringify(hold.state));
			await hold.release();
			if (native) {
				if (!state.launch) {
					throw new Error("Expected saved launch");
				}
				const flagExtension = join(h.tempDir, "saved-flag.ts");
				writeFileSync(flagExtension, `export default (pi) => pi.registerFlag("saved-flag", { type: "string" });`);
				state.launch.extensions.push(flagExtension);
			}
			const { session } = await createAgentSession({
				workingSession: state,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: native ? undefined : h.session.resourceLoader,
			});
			try {
				expect(session.sessionId).toBe(h.session.sessionId);
				expect(session.sessionManager.getLeafId()).toBe(nullLeaf ? null : selectedLeaf);
				expect(session.sessionManager.getEntries()).toEqual(state.entries);
				expect(session.messages.length === 0).toBe(nullLeaf);
				expect(
					session.messages.some(
						(message) => message.role === "user" && message.content === "edited selected branch",
					),
				).toBe(!nullLeaf);
				expect(session.sessionManager.getEntry(abandoned)).toMatchObject({
					message: { content: "abandoned branch" },
				});
				expect(
					session.messages.some((message) => "content" in message && message.content === "abandoned branch"),
				).toBe(false);
				expect(session.agent.getQueuedMessages()).toEqual({ steering, followUp });
				expect(session.getActiveToolNames()).toEqual(["read"]);
				expect(session.settingsManager.getShellCommandPrefix()).toBe("native unsent setting");
				expect(session.scopedModels).toMatchObject([{ model: { id: h.getModel().id }, thinkingLevel: "high" }]);
				expect(session.hasPendingNextTurnMessages).toBe(true);
				// Public restore validates the whole input but owns only its retained memory.
				const source = structuredClone(state);
				source.defaultToolModifiers = ["-bash"];
				source.steeringText = ["saved steering text"];
				source.followUpText = ["saved follow-up text"];
				source.pendingTools = ["not-yet-registered"];
				source.pendingCustom = [
					{
						role: "custom",
						customType: "pending",
						content: "saved custom",
						display: false,
						details: { nested: ["kept"] },
						origin: { kind: "extension" },
						timestamp: 24,
					},
				];
				source.pendingBash = [
					{
						role: "bashExecution",
						command: "saved bash",
						output: "kept",
						exitCode: undefined,
						cancelled: false,
						truncated: false,
						timestamp: 25,
					},
				];
				source.flags = [["saved-flag", "kept"]];
				source.prompt.toolSnippets = { read: "saved snippet" };
				source.prompt.toolGuidelines = { read: ["saved guideline"] };
				source.prompt.contextFiles = [{ path: "owned.md", content: "saved context" }];
				source.runPrompt = { ...structuredClone(source.prompt), sections: { owner: "saved run section" } };
				source.mode = { kind: "host", data: { nested: ["saved mode"] } };
				Object.assign(source.prompt.toolSnippets, { omitted: undefined });
				Object.assign(source.prompt.toolGuidelines, { omitted: undefined });
				Object.assign(source.prompt.sections, { omitted: undefined });
				Object.assign(source, { unused: undefined });
				if (native) {
					source.flags[0] = new Proxy(source.flags[0], {
						get: (target, key, receiver) => (key === "1" ? 42 : readReflect(target, key, receiver)),
					});
				}
				const input =
					native && nullLeaf
						? new Proxy(source, {
								get: (target, key, receiver) => (key === "version" ? 2 : readReflect(target, key, receiver)),
							})
						: source;
				const owned = native ? copyWorkingSession(input) : undefined;
				expect(owned ? { version: owned.version, flags: owned.flags } : {}).toEqual(
					native ? { version: 1, flags: [["saved-flag", "kept"]] } : {},
				);
				session.restoreWorkingSession(input);
				const mutateQueuedMessages = () => {
					const steering0 = source.steering[0];
					if (
						steering0.role !== "user" ||
						!Array.isArray(steering0.content) ||
						steering0.content[0]?.type !== "text"
					) {
						throw new Error("Expected steering text block");
					}
					steering0.content[0].text = "changed";
					const followUp0 = source.followUp[0];
					if (followUp0.role !== "custom" || !isRecord(followUp0.details)) {
						throw new Error("Expected custom follow-up details");
					}
					followUp0.details.owned = "changed";
					const nextTurn0 = source.nextTurn[0];
					if (!isRecord(nextTurn0.details)) {
						throw new Error("Expected nextTurn details");
					}
					nextTurn0.details.nested = false;
					const pendingCustom0 = source.pendingCustom[0];
					if (!isRecord(pendingCustom0.details) || !Array.isArray(pendingCustom0.details.nested)) {
						throw new Error("Expected pendingCustom nested details");
					}
					pendingCustom0.details.nested[0] = "changed";
				};
				const mutateSource = () => {
					mutateQueuedMessages();
					source.pendingBash[0].output = "changed";
					source.steeringText[0] = "changed";
					source.followUpText[0] = "changed";
					if (!source.allowedTools) {
						throw new Error("Expected allowedTools");
					}
					source.allowedTools.push("ls");
					if (!source.excludedTools) {
						throw new Error("Expected excludedTools");
					}
					source.excludedTools.length = 0;
					source.defaultToolModifiers.push("+ls");
					source.activeTools.push("bash");
					source.pendingTools.length = 0;
					source.prompt.toolSnippets.read = "changed";
					source.prompt.toolGuidelines.read[0] = "changed";
					source.prompt.contextFiles[0].content = "changed";
					if (!source.runPrompt) {
						throw new Error("Expected runPrompt");
					}
					source.runPrompt.sections.owner = "changed";
					source.flags[0][1] = "changed";
					if (!source.launch) {
						throw new Error("Expected launch");
					}
					source.launch.extensions.push("changed");
					if (!source.mode || !isRecord(source.mode.data) || !Array.isArray(source.mode.data.nested)) {
						throw new Error("Expected nested mode data");
					}
					source.mode.data.nested[0] = "changed";
				};
				mutateSource();
				if (!state.launch) {
					throw new Error("Expected saved launch");
				}
				expect(session.workingSessionLaunch?.extensions).toEqual(state.launch.extensions);
				expect(session.getActiveToolNames()).toEqual(["read"]);
				expect(session.agent.getQueuedMessages()).toEqual({ steering, followUp });
				const restored = await session.acquireWorkingSession();
				expect(restored.state.header).toEqual(state.header);
				expect(restored.state.entries).toEqual(state.entries);
				expect(restored.state.leafId).toBe(state.leafId);
				expect(restored.state.steeringText).toEqual(["saved steering text"]);
				expect(restored.state.followUpText).toEqual(["saved follow-up text"]);
				expect(restored.state.pendingTools).toEqual(["not-yet-registered"]);
				expect(restored.state.defaultToolModifiers).toEqual(["-bash"]);
				expect(restored.state.pendingCustom).toMatchObject([{ details: { nested: ["kept"] } }]);
				expect(restored.state.pendingBash).toMatchObject([{ command: "saved bash", output: "kept" }]);
				expect(Object.hasOwn(restored.state.pendingBash[0], "exitCode")).toBe(false);
				expect(restored.state.prompt.toolSnippets).toEqual({ read: "saved snippet" });
				expect(restored.state.prompt.toolGuidelines).toEqual({ read: ["saved guideline"] });
				expect(Object.hasOwn(restored.state.prompt.sections, "omitted")).toBe(false);
				expect(restored.state.prompt.contextFiles).toEqual([{ path: "owned.md", content: "saved context" }]);
				expect(restored.state.runPrompt?.sections).toEqual({ owner: "saved run section" });
				expect(restored.state.flags).toEqual([["saved-flag", "kept"]]);
				expect(restored.state.mode).toEqual({ kind: "host", data: { nested: ["saved mode"] } });
				expect(restored.state.nextTurn).toEqual([
					expect.objectContaining({
						role: "custom",
						customType: "aside",
						content: "next prompt only",
						display: false,
						details: { nested: true },
					}),
				]);
				expect(restored.state.allowedTools).toEqual(["read", "bash"]);
				expect(restored.state.excludedTools).toEqual(["bash"]);
				await restored.release();
				expect(h.faux.state.callCount).toBe(0);
			} finally {
				await session.dispose();
			}
		},
	);

	it.each(["retain-none compaction", "root branch summary", "extracted branch summary"])(
		"restores native %s records without replay and still rejects broken journal references",
		async (kind) => {
			const h = await createHarness();
			harnesses.push(h);
			const selected = h.sessionManager.appendMessage({ role: "user", content: "retained", timestamp: 1 });
			if (kind === "retain-none compaction") {
				h.sessionManager.appendCompaction("native summary", null, 100);
			} else if (kind === "root branch summary") {
				h.sessionManager.resetLeaf();
				h.sessionManager.branchWithSummary(null, "native summary");
			} else {
				h.sessionManager.appendMessage({ role: "user", content: "abandoned", timestamp: 2 });
				const summary = h.sessionManager.branchWithSummary(selected, "native summary");
				h.sessionManager.createBranchedSession(summary);
			}
			h.session.refreshContext();
			const hold = await h.session.acquireWorkingSession();
			try {
				const invalidEntries = [
					[...hold.state.entries, hold.state.entries[0]],
					hold.state.entries.map((entry, index) => (index === 0 ? { ...entry, parentId: "missing" } : entry)),
				];
				if (kind === "retain-none compaction") {
					invalidEntries.push(
						hold.state.entries.map((entry) =>
							entry.type === "compaction" ? { ...entry, firstKeptEntryId: "missing" } : entry,
						),
					);
				}
				for (const entries of invalidEntries) {
					expect(() => parseWorkingSession(JSON.stringify({ ...hold.state, entries }))).toThrow(
						"Invalid native working session",
					);
				}
				const state = parseWorkingSession(JSON.stringify(hold.state));
				const { session } = await createAgentSession({
					workingSession: state,
					modelRuntime: h.session.modelRuntime,
					resourceLoader: h.session.resourceLoader,
				});
				try {
					expect(session.sessionManager.getEntries()).toEqual(hold.state.entries);
					expect(session.sessionManager.getLeafId()).toBe(hold.state.leafId);
					expect(session.messages).toEqual(
						expect.arrayContaining([expect.objectContaining({ summary: "native summary" })]),
					);
					expect(h.faux.state.callCount).toBe(0);
				} finally {
					await session.dispose();
				}
			} finally {
				await hold.release();
			}
		},
	);

	it("holds a real completed turn before either queue is consumed and resumes on release", async () => {
		const response = deferred();
		const h = await createHarness();
		harnesses.push(h);
		h.setResponses([
			async () => {
				await response.promise;
				return fauxAssistantMessage("first response");
			},
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("followed"),
		]);
		const run = h.session.prompt("start");
		await vi.waitFor(() => expect(h.faux.state.callCount).toBe(1));
		await h.session.steer("accepted steering");
		await h.session.followUp("accepted follow-up");
		const acquisition = h.session.acquireWorkingSession({ boundary: "turn" });
		response.resolve();
		const hold = await acquisition;
		expect(hold.boundary).toBe("turn");
		expect(hold.sleepReady).toBe(false);
		expect(hold.state.steeringText).toEqual(["accepted steering"]);
		expect(hold.state.followUpText).toEqual(["accepted follow-up"]);
		expect(h.faux.state.callCount).toBe(1);
		await hold.release();
		await run;
		expect(h.faux.state.callCount).toBe(3);
	});

	it("counts input preflight from invocation and waits for deferred settled work", async () => {
		const input = deferred();
		let inputStarted = false;
		let continued = false;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async () => {
						inputStarted = true;
						await input.promise;
						return { action: "continue" };
					});
					pi.on("agent_settled", () => {
						if (continued) {
							return;
						}
						continued = true;
						pi.sendUserMessage("deferred work");
					});
				},
			],
		});
		harnesses.push(h);
		h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("deferred complete")]);
		const run = h.session.prompt("start");
		await vi.waitFor(() => expect(inputStarted).toBe(true));
		expect(h.session.isIdle).toBe(true);
		let acquired = false;
		const acquisition = h.session.acquireWorkingSession().then((hold) => {
			acquired = true;
			return hold;
		});
		await nextImmediate();
		expect(acquired).toBe(false);
		input.resolve();
		await run;
		const hold = await acquisition;
		expect(h.faux.state.callCount).toBe(2);
		expect(
			hold.state.entries.some(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.length === 1 &&
					entry.message.content[0].type === "text" &&
					entry.message.content[0].text === "deferred complete" &&
					Object.keys(entry.message.content[0]).length === 2,
			),
		).toBe(true);
		await hold.release();
	});

	it("joins asynchronous public settled notifications before granting a cut", async () => {
		const callback = deferred();
		let started = false;
		const h = await createHarness();
		harnesses.push(h);
		const listener = (event: AgentSessionEvent): unknown => {
			if (event.type !== "agent_settled") {
				return;
			}
			started = true;
			return callback.promise.then(() => h.session.sessionManager.appendCustomEntry("host callback complete", true));
		};
		h.session.subscribe(listener);
		h.setResponses([fauxAssistantMessage("question")]);
		await h.session.prompt("start");
		expect(started).toBe(true);
		let acquired = false;
		const acquisition = h.session.acquireWorkingSession().then((hold) => {
			acquired = true;
			return hold;
		});
		await nextImmediate();
		expect(acquired).toBe(false);
		callback.resolve();
		const hold = await acquisition;
		expect(hold.state.entries).toEqual(
			expect.arrayContaining([expect.objectContaining({ customType: "host callback complete" })]),
		);
		await hold.release();
	});

	it("counts a real asynchronous TUI factory, buffers held input and captures accepted mode queues", async () => {
		let ctx!: ExtensionContext;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, context) => {
						ctx = context;
					});
				},
			],
		});
		harnesses.push(h);
		initTheme("dark");
		const mode = new InteractiveMode(createSessionRuntime(h.session, h.tempDir), {
			terminal: new VirtualTerminal(80, 40),
			tuiMode: "regular",
		});
		const view: unknown = mode;
		assertInteractiveWorkingSessionView(view);
		view.isInitialized = true;
		// The fixture has no real stdin; keep actual draft/dialog checks active.
		view.isShuttingDown = true;
		view.setupEditorSubmitHandler();
		await view.rebindCurrentSession();
		try {
			const factory = deferred();
			let invoked = false;
			const dialog = ctx.ui.custom<string>(async (_ui, _theme, _keys, done) => {
				invoked = true;
				done("closed before factory settles");
				await factory.promise;
				return new Text("unused component");
			});
			await dialog;
			expect(invoked).toBe(true);
			let acquired = false;
			const acquisition = h.session.acquireWorkingSession().then((hold) => {
				acquired = true;
				return hold;
			});
			await nextImmediate();
			expect(acquired).toBe(false);
			factory.resolve();
			const hold = await acquisition;
			expect(hold.sleepReady).toBe(true);
			view.ui.setFocus(view.defaultEditor);
			view.ui.dispatchInput("preserved keystrokes");
			expect(view.defaultEditor.getText()).toBe("");
			expect(hold.invalidated.aborted).toBe(true);
			await hold.release();
			await vi.waitFor(() => expect(view.defaultEditor.getText()).toBe("preserved keystrokes"));
			const draft = await h.session.acquireWorkingSession();
			expect(draft.sleepReady).toBe(false);
			expect(draft.blockers).toContain("Unsent editor text");
			await draft.release();
			view.defaultEditor.setText("");
			await Promise.resolve(view.defaultEditor.onSubmit?.("raw accepted input"));
			const queued = await h.session.acquireWorkingSession();
			expect(queued.state.mode).toMatchObject({
				kind: "tui",
				data: { pendingUserInputs: [{ text: "raw accepted input", origin: { kind: "human" } }], draft: "" },
			});
			let delivered = false;
			const input = mode.getUserInput().then((text) => {
				delivered = true;
				return text;
			});
			await nextImmediate();
			expect(delivered).toBe(false);
			await queued.release();
			expect(await input).toBe("raw accepted input");
			const { session } = await createAgentSession({
				workingSession: queued.state,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			const restoredMode = new InteractiveMode(createSessionRuntime(session, h.tempDir), {
				terminal: new VirtualTerminal(80, 40),
			});
			const restoredView: unknown = restoredMode;
			assertInteractiveWorkingSessionView(restoredView);
			expect(restoredView.ui.mode).toBe("regular");
			restoredView.isInitialized = true;
			restoredView.isShuttingDown = true;
			restoredView.setupEditorSubmitHandler();
			try {
				await restoredView.rebindCurrentSession();
				const restored = await session.acquireWorkingSession();
				expect(restored.state.mode).toMatchObject({
					kind: "tui",
					data: { pendingUserInputs: [{ text: "raw accepted input", origin: { kind: "human" } }], draft: "" },
				});
				expect(h.faux.state.callCount).toBe(0);
				await restored.release();
			} finally {
				await restoredMode.stop("resume-hint");
				await session.dispose();
			}
			const logout = deferred();
			let loggingOut = false;
			const logoutSpy = vi.spyOn(h.session.modelRuntime, "logout").mockImplementation(async () => {
				loggingOut = true;
				await logout.promise;
			});
			await view.showOAuthSelector("logout");
			view.editorContainer.children[0].handleInput?.("\r");
			await vi.waitFor(() => expect(loggingOut).toBe(true));
			let loggedOutCut = false;
			const logoutCut = h.session.acquireWorkingSession().then((nextHold) => {
				loggedOutCut = true;
				return nextHold;
			});
			await nextImmediate();
			expect(loggedOutCut).toBe(false);
			logout.resolve();
			const loggedOut = await logoutCut;
			await loggedOut.release();
			logoutSpy.mockRestore();
		} finally {
			await mode.stop("resume-hint");
		}
	});

	it("pauses remaining TUI startup messages under a turn save and restores compact tool expansion", async () => {
		const firstTurn = deferred();
		const h = await createHarness({
			settings: { compactView: true },
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						ctx.ui.setToolsExpanded(true);
					});
				},
			],
		});
		harnesses.push(h);
		h.setResponses([
			async () => {
				await firstTurn.promise;
				return fauxAssistantMessage("first startup turn complete");
			},
			fauxAssistantMessage("second startup turn complete"),
		]);
		initTheme("dark");
		const mode = new InteractiveMode(createSessionRuntime(h.session, h.tempDir), {
			terminal: new VirtualTerminal(80, 40),
			tuiMode: "regular",
			initialMessage: "first startup input",
			initialMessages: ["second startup input"],
		});
		// Virtual terminals don't resume process stdin. Keep both TUIs in their normal startup state.
		const stdin = vi.spyOn(process.stdin, "isPaused").mockReturnValue(false);
		const stopInput = new Error("stop startup input loop");
		let stopRequested = false;
		let releaseInput: (() => void) | undefined;
		vi.spyOn(mode, "getUserInput").mockImplementation(() => {
			if (stopRequested) {
				return Promise.reject(stopInput);
			}
			return new Promise<string>((_resolve, reject) => {
				releaseInput = () => {
					reject(stopInput);
				};
			});
		});
		let hold: Awaited<ReturnType<typeof h.session.acquireWorkingSession>> | undefined;
		let runRejection: { reason: unknown } | undefined;
		let runPromise: Promise<void> | undefined;
		try {
			runPromise = mode.run().catch((reason: unknown) => {
				if (reason !== stopInput) {
					runRejection = { reason };
				}
			});
			await vi.waitFor(() => expect(h.faux.state.callCount).toBe(1));
			const acquisition = h.session.acquireWorkingSession({ boundary: "turn" });
			firstTurn.resolve();
			hold = await acquisition;
			expect(hold.state.mode).toMatchObject({
				kind: "tui",
				data: {
					pendingUserInputs: [{ text: "second startup input", origin: { kind: "unknown" } }],
					compactView: true,
					toolOutputExpanded: true,
				},
			});
			expect(h.faux.state.callCount).toBe(1);

			const { session: restoredSession } = await createAgentSession({
				workingSession: hold.state,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			const restoredMode = new InteractiveMode(createSessionRuntime(restoredSession, h.tempDir), {
				terminal: new VirtualTerminal(80, 40),
				initialMessage: "third startup input",
				initialImages: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
			});
			const restoredView: unknown = restoredMode;
			assertRestoredStartupView(restoredView);
			restoredView.isInitialized = true;
			const stopRestoredInput = new Error("stop restored input loop");
			let stopRestoredRequested = false;
			let releaseRestoredInput: (() => void) | undefined;
			let restoredRunRejection: { reason: unknown } | undefined;
			let restoredRunPromise: Promise<void> | undefined;
			try {
				await restoredView.rebindCurrentSession();
				expect(restoredView.pendingUserInputs).toEqual([
					{ text: "third startup input", origin: { kind: "unknown" } },
					{ text: "second startup input", origin: { kind: "unknown" } },
				]);
				expect(restoredView.restoredInputPaused).toBe(true);
				restoredView.showStatus("restored activity detail");
				const rendered = restoredView.chatContainer.render(80).join("\n");
				expect(rendered).toContain("▾ Activity");
				expect(rendered).toContain("restored activity detail");
				const promptSpy = vi.spyOn(restoredSession, "prompt").mockResolvedValue(undefined);
				vi.spyOn(restoredMode, "getUserInput").mockImplementation(() => {
					if (stopRestoredRequested) {
						return Promise.reject(stopRestoredInput);
					}
					return new Promise<string>((_resolve, reject) => {
						releaseRestoredInput = () => {
							reject(stopRestoredInput);
						};
					});
				});
				restoredRunPromise = restoredMode.run().catch((reason: unknown) => {
					if (reason !== stopRestoredInput) {
						restoredRunRejection = { reason };
					}
				});
				await vi.waitFor(() =>
					expect(promptSpy).toHaveBeenCalledWith("third startup input", {
						images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
						origin: { kind: "unknown" },
					}),
				);
				expect(promptSpy).toHaveBeenCalledTimes(1);
				expect(restoredView.pendingUserInputs).toEqual([
					{ text: "second startup input", origin: { kind: "unknown" } },
				]);
				expect(restoredView.restoredInputPaused).toBe(true);

				// Resuming restored startup input through the main loop must keep unknown origin, never promote to human.
				restoredView.restoredInputPaused = false;
				const resumed = await InteractiveMode.prototype.getUserInput.call(restoredMode, "prompt");
				expect(resumed).toEqual({ text: "second startup input", origin: { kind: "unknown" } });
				await restoredView.submitUserInput(resumed);
				expect(promptSpy).toHaveBeenLastCalledWith("second startup input", { origin: { kind: "unknown" } });
			} finally {
				stopRestoredRequested = true;
				releaseRestoredInput?.();
				await restoredRunPromise;
				await restoredMode.stop("resume-hint");
				await restoredSession.dispose();
			}
			if (restoredRunRejection !== undefined) {
				throw restoredRunRejection.reason instanceof Error
					? restoredRunRejection.reason
					: new Error(String(restoredRunRejection.reason));
			}

			await hold.release();
			hold = undefined;
			await vi.waitFor(() => expect(h.faux.state.callCount).toBe(2));
		} finally {
			stdin.mockRestore();
			firstTurn.resolve();
			await hold?.release();
			stopRequested = true;
			releaseInput?.();
			await runPromise;
			await mode.stop("resume-hint");
		}
		if (runRejection !== undefined) {
			throw runRejection.reason instanceof Error ? runRejection.reason : new Error(String(runRejection.reason));
		}
	});

	it("replays terminal input once when save preparation fails before host readiness", async () => {
		const preparation = deferred();
		let preparing = false;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("working_session_save", async () => {
						preparing = true;
						await preparation.promise;
						throw new Error("save preparation failed");
					});
				},
			],
		});
		harnesses.push(h);
		initTheme("dark");
		const mode = new InteractiveMode(createSessionRuntime(h.session, h.tempDir), {
			terminal: new VirtualTerminal(80, 40),
			tuiMode: "regular",
		});
		const view: unknown = mode;
		assertInteractiveWorkingSessionView(view);
		view.isInitialized = true;
		view.isShuttingDown = true;
		view.setupEditorSubmitHandler();
		await view.rebindCurrentSession();
		try {
			const failed = h.session.acquireWorkingSession().then(
				() => undefined,
				(error: unknown) => error,
			);
			await vi.waitFor(() => expect(preparing).toBe(true));
			view.ui.setFocus(view.defaultEditor);
			view.ui.dispatchInput("keys during failed preparation");
			expect(view.defaultEditor.getText()).toBe("");
			preparation.resolve();
			const failure = await failed;
			expect(failure).toBeInstanceOf(Error);
			expect(failure instanceof Error ? failure.message : "").toContain("save preparation failed");
			await vi.waitFor(() => expect(view.defaultEditor.getText()).toBe("keys during failed preparation"));
			await nextImmediate();
			expect(view.defaultEditor.getText()).toBe("keys during failed preparation");
		} finally {
			preparation.resolve();
			await mode.stop("resume-hint");
		}
	});

	it.each(["shell command prefix", "share destination"])(
		"invalidates before synchronous mutation of %s and keeps the reservation until explicit release",
		async (setting) => {
			const lifetime: AbortSignal[] = [];
			const h = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("working_session_save", (event) => {
							lifetime.push(event.signal);
							event.appendEntry("persisted", { version: 1 });
						});
					},
				],
			});
			harnesses.push(h);
			const read = () =>
				setting === "shell command prefix"
					? h.settingsManager.getShellCommandPrefix()
					: h.settingsManager.getSessionShareDestination();
			const mutate = () =>
				setting === "shell command prefix"
					? h.settingsManager.setShellCommandPrefix("updated")
					: h.settingsManager.setSessionShareDestination("gist");
			const initial = setting === "shell command prefix" ? undefined : "auto";
			const hold = await h.session.acquireWorkingSession();
			try {
				expect(hold.state.entries).toEqual(
					expect.arrayContaining([expect.objectContaining({ customType: "persisted", data: { version: 1 } })]),
				);
				expect(read()).toBe(initial);
				expect(mutate).toThrow("reserved");
				expect(read()).toBe(initial);
				expect(hold.invalidated.aborted).toBe(true);
				expect(lifetime[0].aborted).toBe(false);
				expect(() => h.session.sessionManager.appendCustomEntry("timer", true)).toThrow("reserved");
				expect(() => hold.assertHeld()).toThrow(Error);
			} finally {
				await hold.release();
			}
			expect(lifetime[0].aborted).toBe(true);
			mutate();
			await h.settingsManager.flush();
			expect(read()).toBe(setting === "shell command prefix" ? "updated" : "gist");
			h.session.sessionManager.appendCustomEntry("timer", true);
		},
	);

	it("refuses ordinary extension mutation while an asynchronous save handler yields", async () => {
		const handler = deferred();
		let extension: ExtensionAPI | undefined;
		let yielded = false;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					extension = pi;
					pi.on("working_session_save", async () => {
						yielded = true;
						await handler.promise;
					});
				},
			],
		});
		harnesses.push(h);
		const failed = h.session.acquireWorkingSession().then(
			() => undefined,
			(error: unknown) => error,
		);
		try {
			await vi.waitFor(() => expect(yielded).toBe(true));
			if (!extension) {
				throw new Error("Expected extension API");
			}
			const activeExtension = extension;
			expect(() => activeExtension.appendEntry("timer", true)).toThrow("reserved");
		} finally {
			handler.resolve();
		}
		const failure = await failed;
		expect(failure).toBeInstanceOf(Error);
		expect(failure instanceof Error ? failure.message : "").toContain("Native input or mutation during save");
	});

	it("expires a cancelled save's late writer and keeps the next save reserved", async () => {
		const firstHandler = deferred();
		const lateAppends: string[] = [];
		let saves = 0;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("working_session_save", async (event) => {
						if (++saves > 1) {
							return;
						}
						await firstHandler.promise;
						try {
							event.appendEntry("late", true);
						} catch (error) {
							lateAppends.push(error instanceof Error ? error.message : String(error));
						}
					});
				},
			],
		});
		harnesses.push(h);
		const cancel = new AbortController();
		const cancelled = h.session.acquireWorkingSession({ signal: cancel.signal }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await vi.waitFor(() => expect(saves).toBe(1));
		cancel.abort(new Error("caller left"));
		const cancelFailure = await cancelled;
		expect(cancelFailure).toBeInstanceOf(Error);
		expect(cancelFailure instanceof Error ? cancelFailure.message : "").toContain("caller left");
		const hold = await h.session.acquireWorkingSession();
		try {
			firstHandler.resolve();
			await vi.waitFor(() => expect(lateAppends).toEqual(["Working session save writer expired"]));
			// Let the cancelled save finish its failure path before probing the next reservation.
			await nextImmediate();
			expect(() => h.session.sessionManager.appendCustomEntry("during next save", true)).toThrow("reserved");
			expect(hold.invalidated.aborted).toBe(true);
		} finally {
			await hold.release();
		}
	});

	it.each(["default", "custom"] as const)(
		"preserves %s session storage across working-session restore",
		async (kind) => {
			const h = await createHarness();
			harnesses.push(h);
			const dir = realpathSync(h.tempDir);
			const agentDir = join(dir, "original-agent");
			vi.stubEnv(ENV_AGENT_DIR, agentDir);
			try {
				const customDir = kind === "custom" ? join(dir, "custom-sessions") : undefined;
				// --session can open a journal outside the directory where new sessions belong.
				const journal = join(dir, "external.jsonl");
				const { session } = await createAgentSession({
					agentDir,
					sessionManager: SessionManager.open(journal, customDir, dir),
					settingsManager: SettingsManager.inMemory(),
					resourceLoader: createTestResourceLoader(),
					modelRuntime: h.session.modelRuntime,
					model: h.getModel(),
				});
				try {
					const hold = await session.acquireWorkingSession({ entries: "inline" });
					await hold.release();
					const saved = parseWorkingSession(JSON.stringify(hold.state));

					const legacy = parseWorkingSession(JSON.stringify({ ...saved, usesDefaultSessionDir: undefined }));
					expect(openWorkingSession(legacy).getCustomSessionDir()).toBe(customDir);

					const nextAgentDir = join(dir, "next-agent");
					vi.stubEnv(ENV_AGENT_DIR, nextAgentDir);
					const restored = openWorkingSession(saved);
					expect(restored.getSessionFile()).toBe(journal);
					expect(restored.getCustomSessionDir()).toBe(customDir);
					const expectedDir = customDir ?? join(nextAgentDir, "sessions", basename(saved.sessionDir));
					const nextSessionFile = restored.newSession();
					if (nextSessionFile === undefined) {
						throw new Error("Expected new session file path");
					}
					expect(dirname(nextSessionFile)).toBe(expectedDir);
					expect(existsSync(expectedDir)).toBe(false);
					restored.appendMessage({ role: "user", content: "New conversation", timestamp: 1 });
					const activeSessionFile = restored.getSessionFile();
					if (activeSessionFile === undefined) {
						throw new Error("Expected active session file path");
					}
					expect(existsSync(activeSessionFile)).toBe(true);
				} finally {
					await session.dispose();
				}
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("propagates save-hook failures and refuses a newer journal without writes", async () => {
		const broken = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("working_session_save", () => {
						throw new Error("private state flush failed");
					});
				},
			],
		});
		harnesses.push(broken);
		await expect(broken.session.acquireWorkingSession()).rejects.toThrow("private state flush failed");
		broken.session.sessionManager.appendCustomEntry("still usable", true);
		const dir = mkdtempSync(join(tmpdir(), "pi-working-journal-"));
		try {
			const manager = SessionManager.create(dir, dir);
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			const h = await createHarness({ sessionManager: manager });
			harnesses.push(h);
			const hold = await h.session.acquireWorkingSession({ entries: "inline" });
			const saved = hold.state;
			await hold.release();
			const missing = join(dir, "invalid-must-not-be-created.jsonl");
			const malformed = {
				...saved,
				sessionFile: missing,
				entries: saved.entries.map((entry) =>
					entry.type === "message" ? { ...entry, message: undefined } : entry,
				),
			};
			const malformedPath = join(dir, "malformed.json");
			writeFileSync(malformedPath, JSON.stringify(malformed), { mode: 0o600 });
			let factories = 0;
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager: h.settingsManager,
				extensionFactories: [
					() => {
						factories++;
					},
				],
			});
			for (const services of [false, true]) {
				const creation = services
					? createAgentSessionServices({
							cwd: h.tempDir,
							workingSession: malformedPath,
							resourceLoaderOptions: {
								extensionFactories: [
									() => {
										factories++;
									},
								],
							},
						})
					: createAgentSession({ workingSession: malformedPath, resourceLoader: loader });
				await expect(creation).rejects.toThrow("Invalid native working session");
				expect(existsSync(missing)).toBe(false);
			}
			expect(factories).toBe(0);
			const materialized = openWorkingSession({ ...saved, sessionFile: missing });
			expect(materialized.getLeafId()).toBe(saved.leafId);
			expect(readFileSync(missing, "utf8")).toBe(
				`${[saved.header, ...saved.entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			);
			manager.appendCustomEntry("newer", { mustRetain: true });
			const managerSessionFile = manager.getSessionFile();
			if (managerSessionFile === undefined) {
				throw new Error("Expected manager session file");
			}
			const before = readFileSync(managerSessionFile);
			expect(() => openWorkingSession(saved)).toThrow("differs");
			for (const services of [false, true]) {
				const creation = services
					? createAgentSessionServices({
							cwd: h.tempDir,
							workingSession: saved,
							modelRuntime: h.session.modelRuntime,
							resourceLoaderOptions: {
								extensionFactories: [
									() => {
										factories++;
									},
								],
							},
						})
					: createAgentSession({
							workingSession: saved,
							resourceLoader: loader,
							workingSessionResourcesPrepared: saved,
							modelRuntime: h.session.modelRuntime,
						});
				await expect(creation).rejects.toThrow("differs");
				expect(readFileSync(managerSessionFile)).toEqual(before);
			}
			expect(factories).toBe(0);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});
});
