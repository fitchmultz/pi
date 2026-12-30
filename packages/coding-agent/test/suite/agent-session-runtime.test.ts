import { createHash } from "node:crypto";
import { getEventListeners, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { createInterface } from "node:readline";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { startWorkingSessionControl } from "../../src/cli/working-session-control.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	InvalidResumeBranchError,
} from "../../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import * as output from "../../src/core/output-guard.ts";
import { resolveProjectTrusted } from "../../src/core/project-trust.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { MissingSessionCwdError } from "../../src/core/session-cwd.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { readWorkingSession } from "../../src/core/working-session.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { CODEMODE_STORE_ENTRY_TYPE } from "../../src/extensions/codemode/tool.ts";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "../../src/index.ts";
import { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { runPrintMode } from "../../src/modes/print-mode.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, createTestUiContext, getMessageText } from "./harness.ts";
import type { TestInteractiveViewState } from "./ui-harness.ts";

type RecordedSessionEvent =
	| SessionBeforeSwitchEvent
	| SessionBeforeForkEvent
	| SessionShutdownEvent
	| SessionStartEvent;

describe("AgentSessionRuntime characterization", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createRuntimeForTest(
		extensionFactory: ExtensionFactory,
		options?: { cwd?: string; sessionDir?: string; bootstrapModel?: boolean; bootstrapThinkingLevel?: boolean },
	) {
		const tempDir =
			options?.cwd ?? join(tmpdir(), `pi-runtime-suite-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const faux = fauxProvider({
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: false },
			],
		});
		faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));

		const runtimeOptions = {
			agentDir: tempDir,
			authStorage,
			model: options?.bootstrapModel === false ? undefined : faux.getModel(),
			thinkingLevel: options?.bootstrapThinkingLevel === false ? undefined : undefined,
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.provider);
						return extensionFactory(pi);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		let failNextCreation = false;
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			sessionManager,
			sessionStartEvent,
			projectTrustContext,
		}) => {
			if (failNextCreation) {
				failNextCreation = false;
				throw new Error("runtime factory failure");
			}
			const services = await createAgentSessionServices({
				...runtimeOptions,
				cwd,
				resourceLoaderReloadOptions: projectTrustContext && {
					resolveProjectTrust: () =>
						resolveProjectTrusted({
							cwd,
							projectTrustContext,
							trustStore: new ProjectTrustStore(tempDir),
							defaultProjectTrust: "ask",
						}),
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: runtimeOptions.model,
					thinkingLevel: runtimeOptions.thinkingLevel,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir, options?.sessionDir),
		});
		await runtime.session.bindExtensions({});

		cleanups.push(async () => {
			await runtime.dispose();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});

		return {
			runtime,
			faux,
			tempDir,
			failNextCreation: () => {
				failNextCreation = true;
			},
		};
	}

	it.each(["first", "cancel", "retry", "trailing reply", "trailing error"])(
		"prints the final emitted assistant outcome: %s (PIF-376)",
		async (scenario) => {
			const trailing = scenario.startsWith("trailing");
			const compact = vi.fn();
			const { runtime, faux } = await createRuntimeForTest((pi) => {
				if (trailing)
					pi.on("turn_end", () => {
						pi.sendMessage({ customType: "footer", content: "metadata", display: false }, { triggerTurn: false });
					});
				pi.on("session_before_compact", ({ preparation }) => {
					compact();
					if (scenario === "cancel") return { cancel: true };
					return {
						compaction: {
							summary: "summary",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
							details: {},
						},
					};
				});
			});
			const recovery = scenario === "cancel" || scenario === "retry";
			if (recovery) runtime.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 10 } });
			const errorMessage = trailing ? "provider failed" : "prompt is too long";
			faux.setResponses([
				...(recovery ? [fauxAssistantMessage("prior answer ".repeat(100))] : []),
				scenario === "trailing reply"
					? fauxAssistantMessage("answer")
					: fauxAssistantMessage("", { stopReason: "error", errorMessage }),
				fauxAssistantMessage("recovered"),
			]);
			const stdout = vi.spyOn(output, "writeRawStdout").mockImplementation(() => {});
			const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				const code = await runPrintMode(runtime, { mode: "text", messages: recovery ? ["prior", "go"] : ["go"] });
				expect(compact).toHaveBeenCalledTimes(recovery ? 1 : 0);
				const reply = scenario === "retry" ? "recovered" : scenario === "trailing reply" ? "answer" : undefined;
				expect(code).toBe(reply ? 0 : 1);
				expect(stdout.mock.calls).toEqual(reply ? [[`${reply}\n`]] : []);
				expect(stderr.mock.calls).toEqual(reply ? [] : [[errorMessage]]);
			} finally {
				stdout.mockRestore();
				stderr.mockRestore();
			}
		},
	);

	it.each(["text", "json"] as const)(
		"warns before one-shot %s exit cancels a background script (PIF-382)",
		async (mode) => {
			const started = Promise.withResolvers<void>();
			const aborted = vi.fn();
			const { runtime, faux } = await createRuntimeForTest((pi) => {
				createCodemodeExtension()(pi);
				pi.registerTool({
					name: "gated",
					label: "Gated",
					description: "Wait for shutdown",
					parameters: Type.Object({}),
					async execute(_id, _args, signal) {
						started.resolve();
						await new Promise<void>((resolve) =>
							signal!.addEventListener("abort", () => resolve(), { once: true }),
						);
						aborted();
						return { content: [], details: {} };
					},
				});
			});
			runtime.session.setActiveToolsByName(["codemode", "gated"]);
			let prompt = "";
			let receipt = "";
			faux.setResponses([
				(context) => {
					prompt = getCurrentSystemPrompt(context.messages);
					const code = '// @options: {"background": true}\nstore("late", true); await tools.gated({})';
					return fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
				},
				async (context) => {
					await started.promise;
					receipt = context.messages
						.filter((m) => m.role === "toolResult")
						.map(getMessageText)
						.join("");
					return fauxAssistantMessage("done");
				},
			]);
			const stdout = vi.spyOn(output, "writeRawStdout").mockImplementation(() => {});
			try {
				expect(await runPrintMode(runtime, { mode, initialMessage: "go" })).toBe(0);
				expect(aborted).toHaveBeenCalledOnce();
				expect(
					runtime.session.sessionManager
						.getBranch()
						.some((entry) => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE),
				).toBe(false);
				for (const guidance of [prompt, receipt]) {
					expect(guidance).toContain("one-shot");
					expect(guidance).toContain("foreground");
					expect(guidance).toContain("cancel");
				}
				expect(receipt).not.toContain("Its result arrives");
			} finally {
				stdout.mockRestore();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"owns socket tokens, frozen guard, EOF, replacement and final control cleanup",
		async () => {
			const { runtime } = await createRuntimeForTest(() => {});
			const root = realpathSync(mkdtempSync("/tmp/pi-native-"));
			const socketPath = join(root, "native.sock");
			const statePath = join(root, "state.json");
			vi.stubEnv("PI_WORKING_SESSION_SOCKET", socketPath);
			vi.stubEnv("PI_WORKING_SESSION_EXIT_PATH", "");
			const close = await startWorkingSessionControl(runtime);
			try {
				const socket = createConnection(socketPath);
				const reader = createInterface({ input: socket });
				const replies = reader[Symbol.asyncIterator]();
				const read = async () => JSON.parse((await replies.next()).value!) as Record<string, unknown>;
				socket.write(`${JSON.stringify({ action: "acquire", path: statePath, boundary: "settled" })}\n`);
				const granted = await read();
				expect(granted).toMatchObject({
					ok: true,
					pid: process.pid,
					sleepReady: true,
					guardPath: `${socketPath}.guard`,
				});
				const guard = () => JSON.parse(readFileSync(`${socketPath}.guard`, "utf8")) as Record<string, unknown>;
				expect(guard()).toMatchObject({
					version: 1,
					token: granted.token,
					worker: granted.worker,
					pid: process.pid,
					valid: true,
				});
				expect(readWorkingSession(statePath).header.id).toBe(runtime.session.sessionId);
				socket.write(`${JSON.stringify({ action: "release", token: "wrong-token" })}\n`);
				expect(await read()).toMatchObject({ ok: false });
				expect(runtime.session.workingSessionGate.reserved).toBe(true);
				expect(() => runtime.session.settingsManager.setShellCommandPrefix("refused")).toThrow("reserved");
				// Read synchronously, without waiting for the socket invalidation notification.
				expect(guard()).toMatchObject({ token: granted.token, valid: false });
				expect(await read()).toMatchObject({ invalidated: true, token: granted.token });
				socket.destroy();
				reader.close();
				await vi.waitFor(() => expect(runtime.session.workingSessionGate.reserved).toBe(false));
				const oldId = runtime.session.sessionId;
				await runtime.newSession();
				expect(runtime.session.sessionId).not.toBe(oldId);
				const current = createConnection(socketPath);
				const currentReader = createInterface({ input: current });
				const currentReplies = currentReader[Symbol.asyncIterator]();
				current.write(`${JSON.stringify({ action: "acquire", path: statePath, boundary: "settled" })}\n`);
				const currentHold = JSON.parse((await currentReplies.next()).value!);
				expect(currentHold.ok).toBe(true);
				expect(readWorkingSession(statePath).header.id).toBe(runtime.session.sessionId);
				current.write(`${JSON.stringify({ action: "release", token: currentHold.token })}\n`);
				expect(JSON.parse((await currentReplies.next()).value!)).toEqual({ ok: true });
				expect(JSON.parse(readFileSync(`${socketPath}.guard`, "utf8"))).toMatchObject({
					valid: false,
					reason: "released",
				});
				current.destroy();
				currentReader.close();
				await vi.waitFor(() => expect(runtime.session.workingSessionGate.reserved).toBe(false));
				await runtime.dispose();
				expect(existsSync(socketPath)).toBe(false);
				expect(existsSync(`${socketPath}.guard`)).toBe(false);
			} finally {
				await close?.();
				vi.unstubAllEnvs();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("produces current-worker completion evidence only after strict shutdown and full native save", async () => {
		let shutdowns = 0;
		const { runtime, tempDir } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", () => {
				shutdowns++;
			});
			pi.on("working_session_save", (event) => {
				event.appendEntry("final-owner-state", { shutdowns });
			});
		});
		await runtime.session.prompt("completed conversation");
		await runtime.session.steer("accepted tail");
		const sessionId = runtime.session.sessionId;
		const exitPath = join(realpathSync(tempDir), "completed.json");
		const messages: unknown[] = [];
		const descriptors = {
			send: Object.getOwnPropertyDescriptor(process, "send"),
			connected: Object.getOwnPropertyDescriptor(process, "connected"),
		};
		// Only adapt IPC transport; the native producer must generate the state and receipt.
		Object.defineProperty(process, "connected", { configurable: true, value: true });
		Object.defineProperty(process, "send", {
			configurable: true,
			value: (message: unknown, done: (error: Error | null) => void) => {
				messages.push(message);
				done(null);
				return true;
			},
		});
		vi.stubEnv("PI_WORKING_SESSION_SOCKET", "");
		vi.stubEnv("PI_WORKING_SESSION_EXIT_PATH", exitPath);
		vi.stubEnv("PI_WORKING_SESSION_LAUNCH", "current-launch");
		vi.stubEnv("PI_WORKING_SESSION_WORKER", "current-worker");
		let close: (() => Promise<void>) | undefined;
		try {
			close = await startWorkingSessionControl(runtime);
			await runtime.dispose();
			const statePath = `${exitPath}.state`;
			const state = readWorkingSession(statePath);
			expect(state.header.id).toBe(sessionId);
			expect(state.steeringText).toEqual(["accepted tail"]);
			expect(state.entries).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ customType: "final-owner-state", data: { shutdowns: 1 } }),
				]),
			);
			expect(messages).toEqual([
				{
					type: "pi:completed",
					completed: {
						path: statePath,
						digest: createHash("sha256").update(readFileSync(statePath)).digest("hex"),
						sessionId,
						pid: process.pid,
						worker: "current-worker",
						launch: "current-launch",
					},
				},
			]);
			// The whole launcher, not a worker, owns the final attestation file.
			expect(existsSync(exitPath)).toBe(false);
		} finally {
			await close?.();
			vi.unstubAllEnvs();
			for (const key of ["send", "connected"] as const) {
				const descriptor = descriptors[key];
				if (descriptor) Object.defineProperty(process, key, descriptor);
				else Reflect.deleteProperty(process, key);
			}
		}
	});

	it.each([false, true])(
		"ordinary restart finalization retains native shutdown error handling; unready=%s",
		async (unready) => {
			const { runtime } = await createRuntimeForTest((pi) => {
				pi.on("session_shutdown", () => {
					throw new Error("ordinary shutdown error");
				});
			});
			if (unready) runtime.session.setWorkingSessionReady(false);
			vi.stubEnv("PI_WORKING_SESSION_SOCKET", "");
			vi.stubEnv("PI_WORKING_SESSION_EXIT_PATH", "");
			const finalized = vi.fn(async () => false);
			try {
				await startWorkingSessionControl(runtime, finalized);
				await expect(runtime.dispose()).resolves.toBeUndefined();
				expect(finalized).toHaveBeenCalledOnce();
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("does not block ordinary dispose when an active tool ignores abort", async () => {
		let toolStarted!: () => void;
		let releaseTool!: () => void;
		let shutdownEmitted = false;
		const toolStartedPromise = new Promise<void>((resolve) => {
			toolStarted = resolve;
		});
		const { runtime, faux } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_shutdown", () => {
				shutdownEmitted = true;
			});
			pi.registerTool({
				name: "unresponsive",
				label: "Unresponsive",
				description: "Ignores AbortSignal until released",
				parameters: Type.Object({}),
				execute: () =>
					new Promise<AgentToolResult<unknown>>((resolve) => {
						toolStarted();
						releaseTool = () => resolve({ content: [{ type: "text", text: "done" }], details: {} });
					}),
			});
		});
		faux.setResponses([fauxAssistantMessage(fauxToolCall("unresponsive", {}), { stopReason: "toolUse" })]);
		const promptPromise = runtime.session.prompt("run unresponsive tool").catch(() => {});
		await toolStartedPromise;

		await expect(runtime.dispose()).resolves.toBeUndefined();
		expect(shutdownEmitted).toBe(true);
		releaseTool();
		await promptPromise;
	});

	it("keeps compatible flag values and drops removed or retyped values on reload", async () => {
		let updated = false;
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.registerFlag("keep", { type: "string", default: "default" });
			if (updated) {
				pi.registerFlag("retyped", { type: "boolean", default: false });
			} else {
				pi.registerFlag("removed", { type: "boolean", default: true });
				pi.registerFlag("retyped", { type: "string", default: "old" });
			}
		});
		const { session } = runtime;
		session.extensionRunner.setFlagValue("keep", "selected");
		updated = true;
		await session.reload();
		const hold = await session.acquireWorkingSession();
		await hold.release();
		expect(Object.fromEntries(hold.state.flags)).toEqual({ keep: "selected", retyped: false });
	});

	it("aborts and joins bash before running shutdown handlers and capturing a handoff", async () => {
		const release = Promise.withResolvers<{ exitCode: number | null }>();
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const order: string[] = [];
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", (event) => {
				order.push(`shutdown:${event.disposition}`);
			});
		});
		runtime.setFinalization(async (session) => {
			order.push("capture");
			expect(session.sessionManager.getEntries()).toContainEqual(
				expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "bashExecution" }) }),
			);
		});
		const bash = runtime.session.executeBash("held bash", undefined, {
			operations: {
				exec: async (_command, _cwd, options) => {
					started.resolve(options.signal);
					return release.promise;
				},
			},
		});
		const signal = await started.promise;
		expect(signal).toBeDefined();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const closing = runtime.dispose({ disposition: () => "handoff" });
		// Attach a rejection observer before advancing. The old path can reach finalization early.
		const completion = Promise.allSettled([closing, bash]);
		try {
			await vi.advanceTimersByTimeAsync(501);
			expect(signal?.aborted).toBe(true);
			expect(order).toEqual([]);
		} finally {
			vi.useRealTimers();
			release.resolve({ exitCode: null });
			await completion;
		}
		expect(await completion).toEqual([
			{ status: "fulfilled", value: undefined },
			{ status: "fulfilled", value: expect.objectContaining({ cancelled: true }) },
		]);
		expect(order).toEqual(["shutdown:handoff", "capture"]);
	});

	it("waits for replies from consecutive dialog commands (regression from #978)", async () => {
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.registerCommand("cmd", {
				handler: async (_args, ctx) => {
					if (await ctx.ui.confirm("Continue?", "")) {
						pi.sendMessage(
							{ customType: "command", content: "Continue", display: true },
							{ deliverAs: "steer", triggerTurn: true },
						);
					}
				},
			});
			// The handler releases its gate activity before agent_settled finishes dispatching.
			pi.on("agent_settled", vi.fn());
		});
		const { session } = runtime;
		await session.bindExtensions({ uiContext: createTestUiContext({ confirm: async () => true }) });

		for (let i = 0; i < 2; i++) {
			await session.prompt("/cmd");
			await session.waitForIdle();
		}

		const replies = session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "assistant" ? [getMessageText(entry.message)] : [],
			);
		expect(replies).toEqual(["one", "two"]);
	});

	it.each(["agent settlement", "failed compaction"] as const)(
		"waits for %s before capturing a handoff",
		async (phase) => {
			const started = Promise.withResolvers<void>();
			const cancelling = Promise.withResolvers<void>();
			const blocked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { runtime } = await createRuntimeForTest((pi) => {
				if (phase === "agent settlement") {
					pi.on("agent_settled", async () => {
						started.resolve();
						blocked.resolve();
						await release.promise;
					});
				} else {
					pi.on("session_before_compact", async ({ signal }) => {
						signal?.addEventListener("abort", () => cancelling.resolve(), { once: true });
						started.resolve();
						await cancelling.promise;
						return { cancel: true };
					});
					pi.on("session_compact_failed", async () => {
						blocked.resolve();
						await release.promise;
					});
				}
			});
			const { session } = runtime;
			if (phase === "failed compaction") {
				session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
				session.sessionManager.appendMessage({ role: "user", content: "older", timestamp: 1 });
				await session.prompt("latest");
			}
			const capture = vi.fn(async () => {
				const hold = await session.acquireWorkingSession({ requireIdle: true });
				await hold.release();
			});
			runtime.setFinalization(capture);
			const work =
				phase === "agent settlement"
					? session.prompt("work")
					: expect(session.compact()).rejects.toThrow("Compaction cancelled");
			await started.promise;
			const closing = runtime.dispose({ disposition: () => "handoff" });
			const completion = Promise.allSettled([work, closing]);
			await blocked.promise;
			const settled = vi.fn();
			const waiting = session.waitForSettled().then(settled);
			try {
				await new Promise<void>((resolve) => setImmediate(resolve));
				if (phase === "agent settlement") {
					expect(session.isSettling).toBe(true);
					expect(session.isIdle).toBe(true);
				} else {
					expect(session.workingSessionGate.busy).toBe(true);
				}
				expect(settled.mock.calls.length).toBe(0);
				expect(capture.mock.calls.length).toBe(0);
			} finally {
				release.resolve();
				await completion;
			}
			await Promise.all([work, closing, waiting]);
			expect(settled).toHaveBeenCalledOnce();
			expect(capture).toHaveBeenCalledOnce();
		},
	);

	it("saves the result of a tool that a shutdown handler ends during ordinary dispose", async () => {
		// Such a tool ignores the abort itself; it ends when the handler stops the work it waits on. The
		// handlers run while the aborted turn settles, so the result arrives before the session disconnects.
		let toolStarted!: () => void;
		let releaseTool!: () => void;
		const toolStartedPromise = new Promise<void>((resolve) => {
			toolStarted = resolve;
		});
		const { runtime, faux } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_shutdown", () => releaseTool());
			pi.registerTool({
				name: "held",
				label: "Held",
				description: "Runs until a shutdown handler releases it",
				parameters: Type.Object({}),
				execute: () =>
					new Promise<AgentToolResult<unknown>>((resolve) => {
						toolStarted();
						releaseTool = () => resolve({ content: [{ type: "text", text: "released" }], details: {} });
					}),
			});
		});
		faux.setResponses([fauxAssistantMessage(fauxToolCall("held", {}), { stopReason: "toolUse" })]);
		const promptPromise = runtime.session.prompt("run held tool").catch(() => {});
		await toolStartedPromise;

		await runtime.dispose();
		const messages = runtime.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message")
			.map((entry) => entry.message);
		expect(messages.find((message) => message.role === "toolResult")).toMatchObject({
			toolName: "held",
			content: [{ type: "text", text: "released" }],
		});
		await promptPromise;
	});

	it("keeps shutdown persistence but admits no new turn while finally exiting", async () => {
		// A child completion published from a held shutdown hook used to start a turn here. Restart
		// capture then failed with admitted work, and the launcher stopped unfinished children.
		const outcomes: string[] = [];
		let decided!: () => void;
		const bothDecided = new Promise<void>((resolve) => {
			decided = resolve;
		});
		const record = (outcome: string) => {
			outcomes.push(outcome);
			if (outcomes.length === 2) decided();
		};
		const { runtime, faux } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", async () => {
				pi.appendEntry("shutdown-state", { saved: true });
				pi.sendMessage(
					{ customType: "shutdown-note", content: "recorded", display: false },
					{ triggerTurn: false },
				);
				pi.sendMessage(
					{ customType: "late-completion", content: "child finished", display: true },
					{ triggerTurn: true, deliverAs: "steer" },
				);
				pi.sendUserMessage("late follow-up");
				// Join each late admission's actual outcome: a rejection report or a model request.
				await bothDecided;
			});
		});
		runtime.session.extensionRunner.onError((error) => record(`${error.event}: ${error.error}`));
		faux.setResponses([
			() => {
				record("model request");
				return fauxAssistantMessage("late turn");
			},
			() => {
				record("model request");
				return fauxAssistantMessage("late turn");
			},
		]);
		let capture: Record<string, boolean> | undefined;
		// Same preconditions as managed restart capture.
		runtime.setFinalization(async (session) => {
			capture = { idle: session.isIdle, settling: session.isSettling, busy: session.workingSessionGate.busy };
		});

		await runtime.dispose();

		expect(outcomes.sort()).toEqual([
			"send_message: Native runtime is exiting; new turns are not admitted",
			"send_user_message: Native runtime is exiting; new turns are not admitted",
		]);
		expect(faux.state.callCount).toBe(0);
		expect(capture).toEqual({ idle: true, settling: false, busy: false });
		const entries = runtime.session.sessionManager.getEntries();
		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "custom", customType: "shutdown-state", data: { saved: true } }),
				expect.objectContaining({ type: "custom_message", customType: "shutdown-note" }),
			]),
		);
		expect(entries.some((entry) => entry.type === "custom_message" && entry.customType === "late-completion")).toBe(
			false,
		);
		expect(entries.some((entry) => entry.type === "message")).toBe(false);
	});

	it("cancels a held save before shutdown handlers persist state", async () => {
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", () => {
				pi.appendEntry("shutdown-state", { saved: true });
			});
		});
		const hold = await runtime.session.acquireWorkingSession();

		await runtime.dispose();

		expect(hold.invalidated.reason).toMatchObject({ message: "Native runtime is exiting" });
		expect(runtime.session.sessionManager.getEntries()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "custom", customType: "shutdown-state", data: { saved: true } }),
			]),
		);
	});

	it("refuses late steering into a run that ordinary quit has not stopped yet", async () => {
		const outcomes: string[] = [];
		let decided!: () => void;
		const decision = new Promise<void>((resolve) => {
			decided = resolve;
		});
		// Both rejections, or any late admission reaching the model, decide the outcome.
		const record = (outcome: string) => {
			outcomes.push(outcome);
			if (outcomes.length === 2 || outcome.includes("reached the model")) decided();
		};
		let releaseTool!: () => void;
		let toolStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			toolStarted = resolve;
		});
		const { runtime, faux } = await createRuntimeForTest((pi) => {
			pi.registerTool({
				name: "slow",
				label: "Slow",
				description: "Runs until released",
				parameters: Type.Object({}),
				execute: () =>
					new Promise<AgentToolResult<unknown>>((resolve) => {
						toolStarted();
						releaseTool = () => resolve({ content: [{ type: "text", text: "done" }], details: {} });
					}),
			});
			pi.on("session_shutdown", async () => {
				pi.sendMessage({ customType: "late-completion", content: "child finished", display: true });
				pi.sendUserMessage("late steer", { deliverAs: "steer" });
				releaseTool();
				await decision;
			});
		});
		runtime.session.extensionRunner.onError((error) => record(`${error.event}: ${error.error}`));
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" }),
			(context) => {
				const text = JSON.stringify(context.messages);
				if (text.includes("child finished")) record("late completion reached the model");
				if (text.includes("late steer")) record("late steer reached the model");
				return fauxAssistantMessage("tool result answered");
			},
		]);
		const prompt = runtime.session.prompt("run slow tool").catch(() => {});
		await started;

		await runtime.dispose();
		await prompt;

		expect(outcomes.sort()).toEqual([
			"send_message: Native runtime is exiting; new turns are not admitted",
			"send_user_message: Native runtime is exiting; new turns are not admitted",
		]);
	});

	it("does not await readiness or certify an unready final exit", async () => {
		const { runtime, tempDir } = await createRuntimeForTest(() => {});
		runtime.session.setWorkingSessionReady(false);
		const exitPath = join(realpathSync(tempDir), "unready-exit.json");
		vi.stubEnv("PI_WORKING_SESSION_SOCKET", "");
		vi.stubEnv("PI_WORKING_SESSION_EXIT_PATH", exitPath);
		try {
			await startWorkingSessionControl(runtime);
			let finished = false;
			const disposing = runtime
				.dispose()
				.then(() => {
					finished = true;
				})
				.catch(() => {});
			await new Promise<void>((resolve) => setImmediate(resolve));
			const observed = finished;
			await runtime.session.cancelWorkingSession("test cleanup");
			await disposing;
			expect(observed).toBe(true);
			expect(existsSync(`${exitPath}.state`)).toBe(false);
		} finally {
			await runtime.session.cancelWorkingSession("test cleanup");
			vi.unstubAllEnvs();
		}
	});

	it.each(["blocker", "save failure", "shutdown failure"])(
		"withholds completed-exit evidence for %s",
		async (scenario) => {
			let failing = true;
			const listener = vi.fn();
			let veto = scenario === "blocker";
			const { runtime, tempDir } = await createRuntimeForTest((pi) => {
				pi.events.on("probe", listener);
				pi.on("session_shutdown", () => {
					if (failing && scenario === "shutdown failure") throw new Error("shutdown persistence failed");
				});
				pi.on("working_session_save", () => {
					if (failing && scenario === "save failure") throw new Error("save persistence failed");
					return { blockers: veto ? ["Independent native owner still running"] : [] };
				});
			});
			const bus = runtime.services.resourceLoader.getEventBus!();
			bus.emit("probe", null);
			expect(listener).toHaveBeenCalledOnce();
			const dispose = vi.spyOn(runtime.services.modelRuntime, "dispose");
			const exitPath = join(realpathSync(tempDir), "completed.json");
			vi.stubEnv("PI_WORKING_SESSION_SOCKET", "");
			vi.stubEnv("PI_WORKING_SESSION_EXIT_PATH", exitPath);
			const close = await startWorkingSessionControl(runtime);
			try {
				if (scenario === "blocker") await runtime.dispose();
				else
					await expect(runtime.dispose()).rejects.toThrow(
						scenario === "save failure" ? "save persistence failed" : "shutdown persistence failed",
					);
				expect(existsSync(exitPath)).toBe(false);
				expect(existsSync(`${exitPath}.state`)).toBe(false);
				bus.emit("probe", null);
				expect(listener).toHaveBeenCalledOnce();
				expect(dispose).toHaveBeenCalledOnce();
			} finally {
				failing = false;
				veto = true;
				await close?.();
				vi.unstubAllEnvs();
			}
		},
	);

	it("pauses remaining print inputs under a settled save instead of dequeuing or failing them", async () => {
		const { runtime, faux } = await createRuntimeForTest(() => {});
		let finish!: () => void;
		const response = new Promise<void>((resolve) => {
			finish = resolve;
		});
		faux.setResponses([
			async () => {
				await response;
				return fauxAssistantMessage("first complete");
			},
			fauxAssistantMessage("second complete"),
		]);
		const run = runPrintMode(runtime, { mode: "json", messages: ["first input", "second input"] });
		await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
		const acquisition = runtime.session.acquireWorkingSession();
		finish();
		const hold = await acquisition;
		expect(hold.sleepReady).toBe(true);
		expect(hold.state.mode).toEqual({ kind: "json", data: [{ text: "second input" }] });
		expect(faux.state.callCount).toBe(1);
		await hold.release();
		expect(await run).toBe(0);
		expect(faux.state.callCount).toBe(2);
	});

	it("persists message_end assistant replacements to the session manager", async () => {
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("message_end", (event) => {
				if (event.message.role !== "assistant") return;

				return {
					message: {
						...event.message,
						usage: {
							...event.message.usage,
							cost: {
								...event.message.usage.cost,
								total: 0.123,
							},
						},
					},
				};
			});
		});

		await runtime.session.prompt("hello");

		const sessionAssistant = runtime.session.messages.find((message) => message.role === "assistant");
		expect(sessionAssistant?.role).toBe("assistant");
		if (sessionAssistant?.role !== "assistant") {
			throw new Error("missing assistant message");
		}
		expect(sessionAssistant.usage.cost.total).toBe(0.123);

		const persistedAssistant = runtime.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message")
			.map((entry) => entry.message)
			.find((message) => message.role === "assistant");
		expect(persistedAssistant?.role).toBe("assistant");
		if (persistedAssistant?.role !== "assistant") {
			throw new Error("missing persisted assistant message");
		}
		expect(persistedAssistant.usage.cost.total).toBe(0.123);
	});

	it("PEA-248 declines an outgoing session's quit while a later resume hook or rebind is pending", async () => {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const shutdownHandler = vi.fn();
		let ctx!: ExtensionContext;
		const { runtime, tempDir } = await createRuntimeForTest((pi) => {
			pi.on("session_start", (_event, context) => {
				ctx = context;
			});
			pi.on("session_before_switch", () => (shutdownHandler.mock.calls.length ? { cancel: true } : undefined));
			pi.on("session_before_switch", async () => {
				entered.resolve();
				await resume.promise;
			});
		});
		const bind = () => runtime.session.bindExtensions({ mode: "tui", shutdownHandler });
		await bind();
		const previous = ctx;
		const target = SessionManager.create(tempDir);
		target.appendMessage({ role: "user", content: "resume here", timestamp: 1 });
		runtime.setRebindSession(async () => {
			await bind();
			expect(ctx.tryShutdownIfIdle?.()).toBe(false);
		});
		const switching = runtime.switchSession(target.getSessionFile()!);
		await entered.promise;
		expect(previous.isIdle()).toBe(true);
		expect(previous.hasPendingMessages()).toBe(false);
		const accepted = previous.tryShutdownIfIdle?.();
		resume.resolve();
		expect(await switching).toEqual({ cancelled: false });
		expect(accepted).toBe(false);
		expect(runtime.session.sessionId).toBe(target.getSessionId());
		expect(previous.tryShutdownIfIdle?.()).toBe(false);
		expect(shutdownHandler).not.toHaveBeenCalled();
		expect(ctx.tryShutdownIfIdle?.()).toBe(true);
		expect(shutdownHandler).toHaveBeenCalledOnce();
	});

	it("PEA-248 releases quit on veto or error and closes all four replacement paths before shutdown", async () => {
		const before = vi.fn(() => ({ cancel: true }));
		const { runtime, tempDir } = await createRuntimeForTest((pi) => {
			pi.on("session_before_switch", before);
			pi.on("session_before_fork", before);
		});
		const original = runtime.session;
		const shutdownHandler = vi.fn(() => runtime.newSession());
		expect(original.extensionRunner.createContext().tryShutdownIfIdle).toBeUndefined();
		await original.bindExtensions({ mode: "tui", shutdownHandler });
		const ctx = original.extensionRunner.createContext();
		expect(await runtime.fork("vetoed")).toEqual({ cancelled: true });
		await expect(runtime.importFromJsonl(join(tempDir, "missing.jsonl"))).rejects.toThrow("File not found");
		expect(ctx.tryShutdownIfIdle?.()).toBe(true);
		expect(ctx.tryShutdownIfIdle?.()).toBe(false);
		expect(shutdownHandler).toHaveBeenCalledOnce();
		expect(await shutdownHandler.mock.results[0]!.value).toEqual({ cancelled: true });
		expect(await runtime.switchSession("declined")).toEqual({ cancelled: true });
		expect(await runtime.fork("declined")).toEqual({ cancelled: true });
		expect(await runtime.importFromJsonl("declined")).toEqual({ cancelled: true });
		await expect(original.prompt("declined")).rejects.toThrow("Native runtime is exiting");
		expect(before).toHaveBeenCalledOnce();
		expect(runtime.session).toBe(original);
	});

	async function createInteractiveRuntime(extensionFactory: ExtensionFactory) {
		const { runtime, faux } = await createRuntimeForTest(extensionFactory);
		initTheme("dark", false);
		const terminal = new VirtualTerminal(80, 30);
		// Hold a real interactive shutdown at the terminal boundary, before process.exit.
		const drain = vi.spyOn(terminal, "drainInput").mockImplementation(() => new Promise<void>(() => {}));
		const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular" });
		cleanups.push(() => mode.stop());
		const view = mode as unknown as TestInteractiveViewState & {
			shutdown(options: { fromSignal: true }): Promise<void>;
		};
		view.setupEditorSubmitHandler();
		await view.bindCurrentSessionExtensions();
		return { runtime, faux, view, drain, ctx: runtime.session.extensionRunner.createCommandContext() };
	}

	it.each(["/reload", "command", "direct"])(
		"PEA-248 refuses a cancelled prompt's replacement during %s and never runs it later",
		async (source) => {
			const events: string[] = [];
			const opened = Promise.withResolvers<void>();
			const { runtime, view, ctx } = await createInteractiveRuntime((pi) => {
				pi.registerCommand("start-over", {
					description: "Replace after cancellation",
					handler: async (_args, context) => {
						const prompt = context.ui.confirm("Start over?", "?");
						opened.resolve();
						if (!(await prompt)) events.push(`cancelled:${(await context.newSession()).cancelled}`);
					},
				});
				pi.on("session_shutdown", (event) => {
					events.push(`stop:${event.reason}`);
				});
				pi.on("session_start", (event) => {
					if (event.reason !== "startup") events.push(`start:${event.reason}`);
				});
			});
			const original = runtime.session;
			const runner = original.extensionRunner;
			const { newSession } = ctx;
			const pending = original.prompt("/start-over");
			await opened.promise;
			if (source === "/reload") await view.defaultEditor.onSubmit?.("/reload");
			else if (source === "command") await ctx.reload();
			else await original.reload();
			await pending;
			expect(runtime.session).toBe(original);
			expect(original.extensionRunner).not.toBe(runner);
			expect(() => newSession()).toThrow(/stale/);
			expect(events).toEqual(["cancelled:true", "stop:reload", "start:reload"]);
			expect(await original.extensionRunner.createCommandContext().newSession()).toEqual({ cancelled: false });
			expect(events.slice(3)).toEqual(["stop:new", "start:new"]);
		},
	);

	it.each(["reload", "direct", "new"] as const)(
		"PEA-248 refuses compaction and turns from a confirmation cancelled by %s",
		async (change) => {
			const opened = Promise.withResolvers<void>();
			const refused = Promise.withResolvers<Error>();
			const compacting = vi.fn(() => ({ cancel: true }));
			const { runtime, ctx, faux } = await createInteractiveRuntime((pi) => {
				pi.registerCommand("ask", {
					description: "Try to compact on cancellation",
					handler: async (_, context) => {
						const confirmation = context.ui.confirm("Continue?", "");
						opened.resolve();
						if (await confirmation) return;
						context.compact({ onError: refused.resolve });
						pi.sendUserMessage("late turn");
					},
				});
				pi.on("session_before_compact", compacting);
			});
			const session = runtime.session;
			session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
			session.sessionManager.appendMessage({ role: "user", content: "older", timestamp: 1 });
			await session.prompt("latest");
			const waiting = session.prompt("/ask");
			await opened.promise;
			if (change === "new") await ctx.newSession();
			else if (change === "reload") await ctx.reload();
			else await session.reload();
			await waiting;
			expect((await refused.promise).message).toMatch(/Session is changing/);
			expect(compacting).not.toHaveBeenCalled();
			expect(faux.state.callCount).toBe(1);
		},
	);

	it("PEA-248 rechecks compaction after abort and reopens admission for the incoming startup hook", async () => {
		const compacting = vi.fn(() => ({ cancel: true }));
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.on("session_before_compact", compacting);
			pi.on("session_start", async (event) => {
				if (event.reason !== "reload") return;
				runtime.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
				await runtime.session.compact().catch(() => {});
				await runtime.session.steer("incoming");
			});
		});
		const session = runtime.session;
		session.sessionManager.appendMessage({ role: "user", content: "older", timestamp: 1 });
		await session.prompt("latest");
		const pending = expect(session.compact()).rejects.toThrow(/Session is changing/);
		await session.reload();
		await pending;
		expect(compacting).toHaveBeenCalledOnce();
		expect(session.getSteeringMessages()).toEqual(["incoming"]);
	});

	it.each(["staging", "starting", "complete", "failed"] as const)(
		"PEA-250 preserves accepted settled turns across a %s same-session reload",
		async (phase) => {
			const release = Promise.withResolvers<void>();
			const queued = Promise.withResolvers<void>();
			let once = false;
			const { runtime, faux } = await createRuntimeForTest((pi) => {
				pi.on("agent_settled", async () => {
					if (once) return;
					once = true;
					pi.sendMessage({ customType: "recovery", content: "wake", display: true }, { triggerTurn: true });
					pi.sendUserMessage("follow-up");
					queued.resolve();
					await release.promise;
				});
			});
			const session = runtime.session;
			const prompt = session.prompt("first");
			await queued.promise;
			if (phase === "failed") {
				vi.spyOn(session.resourceLoader, "reload").mockRejectedValueOnce(new Error("broken loader"));
			}
			const reload = session.reload({
				beforeSessionStart: async () => {
					if (phase !== "starting") return;
					release.resolve();
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(faux.state.callCount).toBe(1);
					expect(session.extensionRunner.createContext().hasPendingMessages()).toBe(true);
				},
			});
			if (phase === "complete") await reload;
			if (phase !== "starting") release.resolve();
			if (phase === "failed") await expect(reload).rejects.toThrow("broken loader");
			else await reload;
			await prompt;
			expect(faux.state.callCount).toBe(3);
			expect(session.messages.map((message) => message.role)).toEqual([
				"system",
				"user",
				"assistant",
				"custom",
				"assistant",
				"user",
				"assistant",
			]);
		},
	);

	it("PEA-250 lets an incoming startup hook await its own settled continuation", async () => {
		let first = true;
		const { runtime, faux } = await createRuntimeForTest((pi) => {
			pi.on("agent_settled", () => {
				if (!first) return;
				first = false;
				pi.sendUserMessage("follow-up");
			});
		});
		await runtime.session.reload({ beforeSessionStart: () => runtime.session.prompt("startup") });
		expect(faux.state.callCount).toBe(2);
	});

	it("PEA-250 drains an in-flight settled batch without admitting shutdown or unrelated prompts", async () => {
		const started = Promise.withResolvers<void>();
		const draining = Promise.withResolvers<void>();
		const sent = Promise.withResolvers<void>();
		let recovered = false;
		let pending = false;
		const image = {
			type: "image" as const,
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
		};
		const { runtime, faux } = await createRuntimeForTest((pi) => {
			pi.on("agent_settled", async (_, ctx) => {
				if (recovered) return;
				started.resolve();
				await draining.promise;
				pi.sendMessage({ customType: "recovery", content: [image], display: true }, { triggerTurn: true });
				pending = ctx.hasPendingMessages();
				recovered = true;
				sent.resolve();
			});
			pi.on("session_shutdown", async (event) => {
				if (event.reason !== "reload") return;
				pi.sendUserMessage("too late");
				draining.resolve();
				await sent.promise;
			});
		});
		const session = runtime.session;
		const prompt = session.prompt("first");
		await started.promise;
		const reload = session.reload();
		await expect(session.prompt("unrelated")).rejects.toThrow(/Session is changing/);
		await Promise.all([prompt, reload]);
		expect(pending).toBe(true);
		expect(faux.state.callCount).toBe(2);
		expect(session.messages.filter((message) => message.role === "custom")).toMatchObject([
			{ content: [{ type: "image" }] },
		]);
	});

	it("PEA-250 does not lend the publisher's reload admission to a pi.events listener", async () => {
		const listening = Promise.withResolvers<void>();
		const submit = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const { runtime, faux } = await createRuntimeForTest((pi) => {
			pi.events.on("recovery", async () => {
				listening.resolve();
				await submit.promise;
				pi.sendUserMessage("listener");
				finished.resolve();
			});
			pi.on("agent_settled", async () => {
				if (faux.state.callCount !== 1) return;
				pi.events.emit("recovery", undefined);
				await finished.promise;
			});
		});
		const prompt = runtime.session.prompt("first");
		await listening.promise;
		const reload = runtime.session.reload();
		submit.resolve();
		await Promise.all([prompt, reload]);
		expect(faux.state.callCount).toBe(1);
	});

	it("PEA-250 rejects both a settled dialog's observer and its cancelled continuation", async () => {
		const opened = Promise.withResolvers<void>();
		const submitting = Promise.withResolvers<void>();
		let observed = false;
		const { runtime, faux } = await createInteractiveRuntime((pi) => {
			pi.on("ui_prompt_start", async () => {
				opened.resolve();
				await submitting.promise;
				pi.sendUserMessage("observer");
				observed = true;
			});
			pi.on("agent_settled", async (_, ctx) => {
				if (faux.state.callCount !== 1) return;
				const confirmation = ctx.ui.confirm("Continue?", "");
				if (!(await confirmation)) pi.sendUserMessage("late");
			});
		});
		const prompt = runtime.session.prompt("first");
		await opened.promise;
		const reload = runtime.session.reload();
		submitting.resolve();
		await reload;
		await prompt;
		expect(observed).toBe(true);
		expect(faux.state.callCount).toBe(1);
	});

	it("PEA-250 never transfers a deferred turn to a replacement session", async () => {
		const queued = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { runtime, faux } = await createRuntimeForTest((pi) => {
			pi.on("agent_settled", async () => {
				pi.sendUserMessage("outgoing");
				queued.resolve();
				await release.promise;
			});
		});
		const prompt = runtime.session.prompt("first");
		await queued.promise;
		expect(await runtime.newSession()).toEqual({ cancelled: false });
		release.resolve();
		await prompt;
		expect(faux.state.callCount).toBe(1);
	});

	it("PEA-248 rejects outgoing input that finishes preflight after the new runner has started", async () => {
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.on("input", async () => {
				held.resolve();
				await release.promise;
				return { action: "continue" };
			});
		});
		const session = runtime.session;
		const handoff = session.createReplacedSessionContext();
		const prompt = session.prompt("old");
		const steer = session.steer("old");
		await held.promise;
		await session.reload();
		release.resolve();
		await expect(prompt).rejects.toThrow(/Session is changing/);
		await expect(steer).rejects.toThrow(/Session is changing/);
		await expect(handoff.sendUserMessage("late")).rejects.toThrow(/stale/);
		expect(session.getSteeringMessages()).toEqual([]);
	});

	it("PEA-248 rejects competitors from before-switch through startup, rebind and withSession", async () => {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const events: string[] = [];
		const quits: boolean[] = [];
		const { runtime, ctx, drain } = await createInteractiveRuntime((pi) => {
			pi.on("session_before_switch", async () => {
				events.push("before");
				entered.resolve();
				await resume.promise;
				// This callback inherits the switch's async context, not its authority.
				await ctx.reload();
				quits.push(ctx.tryShutdownIfIdle!());
			});
			pi.on("session_start", async (event, context) => {
				if (context.mode !== "tui") return;
				events.push(event.reason);
				quits.push(context.tryShutdownIfIdle!());
				if (event.reason === "new") {
					await refuseCompetitors();
					events.push("rebound");
				}
			});
		});
		const original = runtime.session;
		const refuseCompetitors = async () => {
			const session = runtime.session;
			const runner = session.extensionRunner;
			const command = runner.createCommandContext();
			await command.reload();
			await expect(session.reload()).rejects.toThrow(/transition/);
			expect(await command.switchSession("not-opened")).toEqual({ cancelled: true });
			expect(await command.fork("not-opened")).toEqual({ cancelled: true });
			expect(await runtime.importFromJsonl("not-opened")).toEqual({ cancelled: true });
			expect(await command.newSession()).toEqual({ cancelled: true });
			expect(command.tryShutdownIfIdle?.()).toBe(false);
			expect(session.extensionRunner).toBe(runner);
			expect(runner.uiSignal.aborted).toBe(false);
		};
		const replacement = ctx.newSession({ withSession: refuseCompetitors });
		await entered.promise;
		try {
			await refuseCompetitors();
		} finally {
			resume.resolve();
		}
		expect(await replacement).toEqual({ cancelled: false });
		expect(runtime.session).not.toBe(original);
		await expect(original.reload()).rejects.toThrow(/disposed/);
		expect(events).toEqual(["startup", "before", "new", "rebound"]);
		expect(quits).toEqual([false, false, false]);
		expect(drain).not.toHaveBeenCalled();
		await runtime.session.reload();
		expect(events.at(-1)).toBe("reload");
	});

	it.each([
		["startup", "session_start"],
		["startup", "resources_discover"],
		["new", "session_start"],
		["new", "resources_discover"],
		["reload", "session_start"],
		["reload", "resources_discover"],
	] as const)("PEA-248 lets quit release %s during %s without starting later hooks", async (reason, held) => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const events: string[] = [];
		const { runtime } = await createRuntimeForTest((pi) => {
			let active = false;
			const pause = async () => {
				entered.resolve();
				await release.promise;
			};
			pi.on("session_start", (event, ctx) => {
				active = ctx.mode === "tui" && event.reason === reason;
				if (active && held === "session_start") return pause();
			});
			pi.on("session_start", () => {
				if (active) events.push("started");
			});
			pi.on("resources_discover", () => {
				if (active && held === "resources_discover") return pause();
			});
			pi.on("resources_discover", () => {
				if (active) events.push("discovered");
			});
			pi.on("session_shutdown", async (event) => {
				if (event.reason !== "quit") return;
				events.push(event.reason);
				release.resolve();
				await binding;
			});
		});
		const bind = () => runtime.session.bindExtensions({ mode: "tui", shutdownHandler: vi.fn() });
		runtime.setRebindSession(bind);
		if (reason === "reload") await bind();
		const binding = reason === "new" ? runtime.newSession() : reason === "reload" ? runtime.session.reload() : bind();
		await entered.promise;
		expect(await runtime.newSession()).toEqual({ cancelled: true });
		await expect(runtime.session.reload()).rejects.toThrow(/transition/);
		await runtime.dispose();
		expect(events).toEqual(held === "session_start" ? ["quit"] : ["started", "quit"]);
	});

	it("PEA-248 cancels the destination trust prompt without input before joining resume on exit", async () => {
		const events: string[] = [];
		const { runtime, ctx, view } = await createInteractiveRuntime((pi) => {
			pi.on("session_start", (event) => {
				if (event.reason === "resume") events.push("rebound");
			});
			pi.on("session_shutdown", (event) => {
				events.push(event.reason);
			});
		});
		const agentDir = runtime.services.agentDir;
		const cwd = join(agentDir, "other-project");
		mkdirSync(join(cwd, ".pi", "skills"), { recursive: true });
		const target = SessionManager.create(cwd, undefined, { agentDir });
		target.appendMessage({ role: "user", content: "resume here", timestamp: 1 });
		const withSession = vi.fn();
		const switching = ctx.switchSession(target.getSessionFile()!, { withSession });
		await vi.waitFor(() => expect(view.editorContainer.render(80).join("")).toContain("Trust project folder?"));
		expect(events).toEqual(["resume"]);
		const closing = runtime.dispose();
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
		await Promise.all([switching, closing]);
		expect(events).toEqual(["resume", "quit"]);
		expect(withSession).not.toHaveBeenCalled();
		expect(runtime.session.settingsManager.isProjectTrusted()).toBe(false);
		expect(new ProjectTrustStore(agentDir).get(cwd)).toBeNull();
	});

	it("PEA-248 disposes the installed session on signal without waiting for newSession setup", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const events: string[] = [];
		const { runtime, ctx, view, drain } = await createInteractiveRuntime((pi) => {
			pi.on("session_shutdown", (event) => {
				events.push(event.reason);
			});
		});
		const withSession = vi.fn();
		const changing = ctx.newSession({
			setup: async () => {
				entered.resolve();
				await release.promise;
			},
			withSession,
		});
		await entered.promise;
		const refresh = vi.spyOn(runtime.session, "refreshContext");
		const rebind = vi.spyOn(runtime.session, "bindExtensions");
		const dispose = vi.spyOn(runtime.session, "dispose");
		try {
			expect(await runtime.newSession()).toEqual({ cancelled: true });
			await expect(runtime.session.reload()).rejects.toThrow(/transition/);
			void view.shutdown({ fromSignal: true });
			await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
			expect(dispose).toHaveBeenCalledOnce();
			expect(events).toEqual(["new", "quit"]);
		} finally {
			release.resolve();
		}
		expect(await changing).toEqual({ cancelled: false });
		expect(refresh).not.toHaveBeenCalled();
		expect(rebind).not.toHaveBeenCalled();
		expect(withSession).not.toHaveBeenCalled();
	});

	it("PEA-248 cancels a handoff dialog on signal and lets the quit hook finish before terminal cleanup", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { ctx, drain, view } = await createInteractiveRuntime((pi) => {
			pi.on("session_shutdown", async (event) => {
				if (event.reason !== "quit") return;
				entered.resolve();
				await release.promise;
			});
		});
		const dispose = vi.fn();
		const changing = ctx.newSession({
			withSession: async (replacement) => {
				await replacement.ui.custom(() => ({ render: () => ["handoff"], invalidate() {}, dispose }));
			},
		});
		await vi.waitFor(() => expect(view.editorContainer.render(80).join("")).toContain("handoff"));
		void view.shutdown({ fromSignal: true });
		try {
			await entered.promise;
			expect(await changing).toEqual({ cancelled: false });
			expect(dispose).toHaveBeenCalledOnce();
			expect(drain).not.toHaveBeenCalled();
		} finally {
			release.resolve();
		}
		await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
	});

	it("PEA-248 propagates real handoff errors to the command without terminating the replacement", async () => {
		const { ctx, runtime } = await createInteractiveRuntime(() => {});
		const original = runtime.session;
		const error = new DOMException("unrelated abort", "AbortError");
		await expect(ctx.newSession({ withSession: () => Promise.reject(error) })).rejects.toBe(error);
		expect(runtime.session).not.toBe(original);
		await runtime.session.prompt("still usable");
	});

	it("PEA-248 lets quit take over a switch while a tool is waiting for its shutdown hook", async () => {
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const stopped = Promise.withResolvers<void>();
		const events: string[] = [];
		const { runtime, faux, ctx } = await createInteractiveRuntime((pi) => {
			pi.registerTool({
				name: "block",
				label: "Block",
				description: "Wait for shutdown",
				parameters: Type.Object({}),
				execute: async (_, _params, signal) => {
					started.resolve();
					await once(signal!, "abort");
					aborted.resolve();
					await stopped.promise;
					return { content: [{ type: "text", text: "stopped" }], details: {} };
				},
			});
			pi.on("session_shutdown", (event) => {
				events.push(event.reason);
				if (event.reason === "quit") stopped.resolve();
			});
		});
		const original = runtime.session;
		faux.setResponses([fauxAssistantMessage(fauxToolCall("block", {}), { stopReason: "toolUse" })]);
		const prompt = original.prompt("start blocking tool");
		await started.promise;
		const changing = ctx.newSession();
		await aborted.promise;
		await runtime.dispose();
		expect(await changing).toEqual({ cancelled: true });
		await prompt;
		expect(runtime.session).toBe(original);
		expect(events).toEqual(["quit"]);
	});

	it("PEA-248 aborts the first replacement turn without waiting for withSession to return", async () => {
		const events: string[] = [];
		const { runtime, ctx, faux } = await createInteractiveRuntime((pi) => {
			pi.on("session_shutdown", (event) => {
				events.push(event.reason);
			});
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		faux.setResponses([
			async (_, options) => {
				started.resolve();
				await once(options!.signal!, "abort");
				return fauxAssistantMessage("not delivered");
			},
		]);
		const changing = ctx.newSession({
			withSession: async (replacement) => {
				await replacement.sendUserMessage("kickoff");
				await release.promise;
			},
		});
		await started.promise;
		try {
			await runtime.dispose();
			expect(runtime.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			expect(events).toEqual(["new", "quit"]);
		} finally {
			release.resolve();
			await changing;
		}
	});

	it.each(["reload", "newSession"] as const)(
		"PEA-248 closes both sessions to competing work when exit interrupts %s",
		async (change) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const events: string[] = [];
			const attempts: boolean[] = [];
			const { runtime, ctx } = await createInteractiveRuntime((pi) => {
				pi.on("session_shutdown", async (event, context) => {
					events.push(event.reason);
					attempts.push(context.tryShutdownIfIdle!());
					if (event.reason !== "quit") entered.resolve();
					await release.promise;
					const current = runtime.session.extensionRunner.createCommandContext();
					attempts.push((await current.switchSession("not-opened")).cancelled);
				});
			});
			const changing = ctx[change]();
			await entered.promise;
			// Updating bindings on the outgoing runner cannot make it eligible for a second shutdown.
			await runtime.session.bindExtensions({});
			const quitting = runtime.dispose();
			await runtime.dispose();
			expect(await runtime.newSession()).toEqual({ cancelled: true });
			await expect(runtime.session.reload()).rejects.toThrow(/exiting/);
			expect(events).not.toContain("quit");
			release.resolve();
			await Promise.all([changing, quitting]);
			expect(events).toEqual([change === "reload" ? "reload" : "new", "quit"]);
			expect(attempts).toEqual([false, true, false, true]);
			expect(runtime.session.extensionRunner.uiSignal.aborted).toBe(true);
			expect(await runtime.newSession()).toEqual({ cancelled: true });
		},
	);

	it.each([
		["reload", "end"],
		["reload", "start"],
		["newSession", "both"],
	] as const)("PEA-248 closes one prompt span before %s with %s blocked", async (replace, blocked) => {
		const events: string[] = [];
		const release = Promise.withResolvers<void>();
		const { ctx, runtime } = await createInteractiveRuntime((pi) => {
			if (blocked !== "end") pi.on("ui_prompt_start", () => release.promise);
			pi.on("ui_prompt_start", (event) => {
				events.push(`start:${event.kind}:${event.title}`);
			});
			if (blocked !== "start") pi.on("ui_prompt_end", () => release.promise);
			pi.on("ui_prompt_end", (event, context) => {
				events.push(`end:${event.kind}:${event.title}:${context.mode}`);
			});
			pi.on("session_shutdown", () => {
				events.push("shutdown");
			});
		});
		const previous = runtime.session.extensionRunner;
		const outer = ctx.ui.confirm("Outer", "?");
		const inner = ctx.ui.input("Inner");
		await Promise.resolve();
		try {
			await ctx[replace]();
			expect(await Promise.all([outer, inner])).toEqual([false, undefined]);
			expect(events).toEqual(["start:confirm:Outer", "end:confirm:Outer:tui", "shutdown"]);
			expect(runtime.session.extensionRunner).not.toBe(previous);
			expect(runtime.session.extensionRunner.createContext().tryShutdownIfIdle?.()).toBe(true);
			expect(getEventListeners(previous.uiSignal, "abort")).toHaveLength(0);
		} finally {
			release.resolve();
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(events).toEqual(["start:confirm:Outer", "end:confirm:Outer:tui", "shutdown"]);
	});

	it("PEA-248 releases an observer that initiates reload without swallowing its late error", async () => {
		const reload = Promise.withResolvers<void>();
		const observer = Promise.withResolvers<void>();
		const { ctx, runtime } = await createInteractiveRuntime((pi) => {
			pi.on("ui_prompt_start", () => {
				reload.resolve(ctx.reload());
				return observer.promise;
			});
		});
		const errors: string[] = [];
		runtime.session.extensionRunner.onError((error) => errors.push(error.error));
		const prompt = ctx.ui.input("Reload");
		await reload.promise;
		expect(await prompt).toBeUndefined();
		expect(runtime.session.extensionRunner.createContext().tryShutdownIfIdle?.()).toBe(true);
		observer.reject(new Error("late status failure"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(errors).toEqual(["late status failure"]);
	});

	it("PEA-248 counts a live observer through settlement and removes its lifetime listener", async () => {
		const release = Promise.withResolvers<void>();
		const { ctx, runtime, view } = await createInteractiveRuntime((pi) => {
			pi.on("ui_prompt_end", () => release.promise);
		});
		const runner = runtime.session.extensionRunner;
		const prompt = ctx.ui.confirm("Answered", "?");
		view.editorContainer.children[0]!.handleInput?.("\r");
		await prompt;
		expect(ctx.tryShutdownIfIdle?.()).toBe(false);
		release.resolve();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(getEventListeners(runner.uiSignal, "abort")).toHaveLength(0);
		expect(ctx.tryShutdownIfIdle?.()).toBe(true);
	});

	it("PEA-248 suppresses undispatched prompt spans and never closes a completed span twice", async () => {
		const events: string[] = [];
		const { ctx, view } = await createInteractiveRuntime((pi) => {
			pi.on("ui_prompt_start", (event) => {
				events.push(`start:${event.title}`);
			});
			pi.on("ui_prompt_end", (event) => {
				events.push(`end:${event.title}`);
			});
		});
		const answered = ctx.ui.confirm("Answered", "?");
		view.editorContainer.children[0]!.handleInput?.("\r");
		expect(await answered).toBe(true);
		const undispatched = ctx.ui.confirm("Undispatched", "?");
		await ctx.reload();
		expect(await undispatched).toBe(false);
		expect(events).toEqual(["start:Answered", "end:Answered"]);
	});

	it.each(["reload", "newSession"] as const)("PEA-248 settles an abandoned /import on %s", async (replace) => {
		const { ctx, runtime, view } = await createInteractiveRuntime(() => {});
		const gate = runtime.session.workingSessionGate;
		const { setEditorText, confirm } = ctx.ui;
		const submit = view.defaultEditor.onSubmit?.("/import example.jsonl");
		const confirmation = view.editorContainer.children[0]!;
		expect(confirmation.render(80).join("\n")).toContain("Import session");
		expect(gate.busy).toBe(true);
		expect(gate.lifecycle.available).toBe(true);
		await ctx[replace]();
		await submit;
		expect(gate.busy).toBe(false);
		expect(() => setEditorText("old draft")).toThrow(/stale/);
		expect(() => confirm("stale", "?")).toThrow(/stale/);
		confirmation.handleInput?.("\r");
		expect(view.chatContainer.render(80).join("\n")).not.toContain("Import cancelled");
		expect(runtime.session.extensionRunner.createContext().tryShutdownIfIdle?.()).toBe(true);
	});

	it.each(["clone", "compact"])(
		"PEA-248 respects session ownership while a /%s hook waits for input",
		async (command) => {
			const { ctx, runtime, view } = await createInteractiveRuntime((pi) => {
				pi.on("session_before_fork", async (_event, context) => {
					await context.ui.confirm("Clone?", "Replace this session?");
				});
				pi.on("session_before_compact", async (_event, context) => {
					await context.ui.confirm("Compact?", "Summarize this session?");
					return { cancel: true };
				});
			});
			const old = runtime.session;
			old.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
			old.sessionManager.appendMessage({ role: "user", content: "older message", timestamp: 1 });
			await old.prompt("latest message");
			const submit = view.defaultEditor.onSubmit?.(`/${command}`);
			await vi.waitFor(() => expect(old.extensionRunner.hasPendingUI).toBe(true));
			if (command === "clone") {
				// Fork owns the switch from its first before hook. Compaction does not.
				expect(await ctx.newSession()).toEqual({ cancelled: true });
				await ctx.reload();
				await expect(old.reload()).rejects.toThrow(/transition/);
				expect(old.extensionRunner.hasPendingUI).toBe(true);
				view.editorContainer.children[0]!.handleInput?.("\r");
			} else {
				expect(await ctx.newSession()).toEqual({ cancelled: false });
			}
			await submit;
			expect(old.workingSessionGate.busy).toBe(false);
			expect(runtime.session).not.toBe(old);
			if (command === "compact") expect(runtime.session.messages).toHaveLength(0);
			expect(runtime.session.extensionRunner.createContext().tryShutdownIfIdle?.()).toBe(true);
		},
	);

	it.each(["newSession", "reload", "direct reload"] as const)(
		"PEA-248 rejects custom dialogs opened during %s shutdown",
		async (replace) => {
			const factory = vi.fn(() => ({ render: () => [], invalidate() {} }));
			const dialogs: Promise<string>[] = [];
			const reads: string[] = [];
			const { ctx, runtime } = await createInteractiveRuntime((pi) => {
				pi.on("session_shutdown", (event, context) => {
					if (event.reason === "quit") return;
					context.ui.setEditorText("late");
					context.ui.setWidget("late", factory);
					reads.push(context.ui.getEditorText());
					void context.ui.custom(factory, { overlay: true });
					dialogs.push(context.ui.custom<string>(factory), custom<string>(factory));
				});
			});
			const { custom } = ctx.ui;
			const signal = runtime.session.extensionRunner.uiSignal;
			ctx.ui.setEditorText("draft");
			if (replace === "direct reload") await runtime.session.reload();
			else await ctx[replace]();
			expect(reads).toEqual(["draft"]);
			expect(factory).not.toHaveBeenCalled();
			expect(signal.reason).toMatchObject({ name: "AbortError" });
			expect(dialogs).toHaveLength(2);
			for (const dialog of dialogs) await expect(dialog).rejects.toBe(signal.reason);
			expect(() => custom(factory)).toThrow(/stale/);
		},
	);

	it("PEA-248 rejects a sibling dialog's done callback during teardown and skips a retiring overlay", async () => {
		const { ctx, runtime } = await createInteractiveRuntime(() => {});
		const signal = runtime.session.extensionRunner.uiSignal;
		let finish!: (value: string) => void;
		const component = { render: () => [], invalidate() {} };
		void ctx.ui.custom(() => ({ ...component, dispose: () => finish("late") }), { overlay: true });
		const sibling = ctx.ui.custom<string>((_tui, _theme, _keys, done) => {
			finish = done;
			return component;
		});
		const reload = Promise.withResolvers<void>();
		const onHandle = vi.fn();
		const last = ctx.ui.custom(() => ({ ...component }), {
			overlay: true,
			overlayOptions: () => {
				reload.resolve(ctx.reload());
				return {};
			},
			onHandle,
		});
		await reload.promise;
		await expect(sibling).rejects.toBe(signal.reason);
		await expect(last).rejects.toBe(signal.reason);
		expect(onHandle).not.toHaveBeenCalled();
	});

	it("PEA-248 retires stacked prompts and late custom callbacks without overwriting the new draft", async () => {
		const { ctx, runtime, view } = await createInteractiveRuntime(() => {});
		ctx.ui.setEditorText("original draft");
		const confirmed = ctx.ui.confirm("Confirm", "?").then((answer) => {
			ctx.ui.setEditorText("cancelled prompt");
			return answer;
		});
		const prompts = [confirmed, ctx.ui.input("Input"), ctx.ui.editor("Edit")];
		const dispose = vi.fn();
		let finish!: (result: string) => void;
		const custom = ctx.ui.custom<string>((_tui, _theme, _keys, done) => {
			finish = done;
			return { render: () => ["custom"], invalidate() {}, dispose };
		});
		await vi.waitFor(() => expect(view.editorContainer.render(80)).toContain("custom"));
		const factory = Promise.withResolvers<void>();
		const lateDispose = vi.fn();
		const late = ctx.ui.custom(async () => {
			await factory.promise;
			return { render: () => ["late"], invalidate() {}, dispose: lateDispose };
		});
		// Start outside a promise continuation, as terminal input does. nextTick alone can
		// run before the cancelled confirm's continuation gets a chance to unwind.
		await new Promise<void>((resolve, reject) => setImmediate(() => ctx.reload().then(resolve, reject)));
		expect(await Promise.all(prompts)).toEqual([false, undefined, undefined]);
		expect(view.defaultEditor.getText()).toBe("original draft");
		await expect(custom).rejects.toMatchObject({ name: "AbortError" });
		await expect(late).rejects.toMatchObject({ name: "AbortError" });
		expect(runtime.session.workingSessionGate.busy).toBe(false);
		view.defaultEditor.setText("fresh draft");
		finish("late");
		factory.resolve();
		await vi.waitFor(() => expect(lateDispose).toHaveBeenCalledOnce());
		expect(dispose).toHaveBeenCalledOnce();
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
		expect(view.defaultEditor.getText()).toBe("fresh draft");
		expect(runtime.session.extensionRunner.createContext().tryShutdownIfIdle?.()).toBe(true);
	});

	it("PEA-248 keeps prompts, settings and extensions live after a failed /reload and commits a repaired retry", async () => {
		const events: string[] = [];
		let instances = 0;
		const { runtime, ctx, view } = await createInteractiveRuntime((pi) => {
			const instance = ++instances;
			pi.events.on("probe", () => events.push(`listener:${instance}`));
			pi.on("session_shutdown", (event) => {
				events.push(`stop:${instance}:${event.reason}`);
				pi.events.emit("probe", undefined);
			});
			pi.on("session_start", (event) => {
				if (event.reason === "reload") events.push(`start:${instance}`);
			});
		});
		const session = runtime.session;
		const runner = session.extensionRunner;
		const resources = session.resourceLoader.getExtensions();
		const settings = join(runtime.services.agentDir, "settings.json");
		const dispose = vi.fn();
		ctx.ui.setFooter(() => ({ render: () => [], invalidate() {}, dispose }));
		const prompt = ctx.ui.confirm("Keep this open?", "?");
		writeFileSync(settings, JSON.stringify({ packages: {}, steeringMode: "all" }));
		await view.defaultEditor.onSubmit?.("/reload");
		expect(view.chatContainer.render(100).join("")).toContain("Reload failed");
		expect(view.editorContainer.render(80).join("")).toContain("Keep this open?");
		expect(dispose).not.toHaveBeenCalled();
		expect(session.extensionRunner).toBe(runner);
		expect(runner.uiSignal.aborted).toBe(false);
		expect(session.resourceLoader.getExtensions()).toBe(resources);
		expect(session.settingsManager.getSteeringMode()).toBe("one-at-a-time");
		expect(events).toEqual([]);
		view.editorContainer.children[0]!.handleInput?.("\r");
		expect(await prompt).toBe(true);
		await session.prompt("after failed reload");
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });

		writeFileSync(settings, JSON.stringify({ steeringMode: "all" }));
		await ctx.reload();
		expect(dispose).toHaveBeenCalledOnce();
		expect(runner.uiSignal.aborted).toBe(true);
		expect(session.settingsManager.getSteeringMode()).toBe("all");
		session.resourceLoader.getEventBus!().emit("probe", undefined);
		expect(events).toEqual(["stop:1:reload", "listener:1", "start:2", "listener:2"]);
		await session.prompt("after retry");
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("PEA-248 reloads shared settings before calling an SDK resource loader", async () => {
		const loader = createTestResourceLoader();
		const h = await createHarness({ resourceLoader: loader, settings: { steeringMode: "all" } });
		cleanups.push(() => h.cleanup());
		h.settingsManager.applyOverrides({ steeringMode: "one-at-a-time" });
		loader.reload = async function () {
			expect(this).toBe(loader);
			expect(h.settingsManager.getSteeringMode()).toBe("all");
		};
		await h.session.reload();
		expect(h.session.steeringMode).toBe("all");
	});

	it.each(["method", "arrow"])("PEA-248 exposes fresh resources to a %s reload override", async (kind) => {
		class HostLoader extends DefaultResourceLoader {
			#count = 0;
			override async reload() {
				const previous = this.getExtensions();
				await super.reload();
				expect(this.getExtensions()).not.toBe(previous);
				if (++this.#count === 2) throw new Error("host rejected resources");
			}
		}
		const cwd = mkdtempSync(join(tmpdir(), "pi-reload-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const loader = new HostLoader({ cwd, agentDir: cwd, noExtensions: true });
		if (kind === "arrow") loader.reload = () => HostLoader.prototype.reload.call(loader);
		await loader.reload();
		const h = await createHarness({ resourceLoader: loader });
		cleanups.push(() => h.cleanup());
		const runner = h.session.extensionRunner;
		await expect(h.session.reload()).rejects.toThrow("host rejected resources");
		expect(h.session.extensionRunner).toBe(runner);
		h.setResponses([fauxAssistantMessage("still here")]);
		await h.session.prompt("after rejection");
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		await h.session.reload();
		expect(h.session.extensionRunner).not.toBe(runner);
	});

	it("PEA-248 preserves mode writes during resource loading and shutdown", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let instances = 0;
		const { runtime } = await createRuntimeForTest(async (pi) => {
			pi.on("session_shutdown", (event) => {
				if (event.reason === "reload") runtime.session.setFollowUpMode("all");
			});
			if (++instances === 2) {
				entered.resolve();
				await release.promise;
			}
		});
		const session = runtime.session;
		const path = join(runtime.services.agentDir, "settings.json");
		writeFileSync(path, JSON.stringify({ theme: "light" }));
		const reload = session.reload();
		await entered.promise;
		session.setSteeringMode("all");
		await session.settingsManager.flush();
		release.resolve();
		await reload;
		await session.settingsManager.flush();
		expect(session.steeringMode).toBe("all");
		expect(session.followUpMode).toBe("all");
		expect(session.settingsManager.getTheme()).toBe("light");
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ steeringMode: "all", followUpMode: "all" });
	});

	it("PEA-248 discards staged extensions if quit overtakes an asynchronous reload", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const events: string[] = [];
		let instances = 0;
		const { runtime } = await createRuntimeForTest(async (pi) => {
			const instance = ++instances;
			pi.events.on("probe", () => events.push(`listener:${instance}`));
			pi.on("session_shutdown", (event) => {
				events.push(`stop:${instance}:${event.reason}`);
			});
			if (instance === 2) {
				entered.resolve();
				await release.promise;
			}
		});
		const session = runtime.session;
		const original = session.resourceLoader.getExtensions();
		const reload = session.reload();
		await entered.promise;
		session.resourceLoader.getEventBus!().emit("probe", undefined);
		await runtime.dispose();
		release.resolve();
		await expect(reload).rejects.toThrow(/exiting/);
		expect(session.resourceLoader.getExtensions()).toBe(original);
		expect(events).toEqual(["listener:1", "stop:1:quit"]);
	});

	it("PEA-248 keeps live prompts usable when footer disposal fails and retires them only on retry", async () => {
		const events: string[] = [];
		let fresh!: Promise<boolean>;
		const { runtime, ctx, view } = await createInteractiveRuntime((pi) => {
			pi.on("ui_prompt_start", (event) => {
				events.push(`start:${event.title}`);
			});
			pi.on("ui_prompt_end", (event) => {
				events.push(`end:${event.title}`);
			});
			pi.on("session_shutdown", () => {
				if (view.editorContainer.render(100).join("").includes("Reloading")) events.push("blocker");
			});
			pi.on("session_start", (event, context) => {
				if (event.reason === "reload") fresh = context.ui.confirm("Fresh", "?");
			});
		});
		const runner = runtime.session.extensionRunner;
		const cancel = vi.spyOn(runner, "cancelPendingUI");
		const live = ctx.ui.confirm("Live", "?");
		await Promise.resolve();
		const dispose = vi.fn(() => {
			throw new Error("footer failed");
		});
		ctx.ui.setFooter(() => ({ render: () => [], invalidate() {}, dispose }));
		await view.defaultEditor.onSubmit?.("/reload");
		expect(runtime.session.extensionRunner).toBe(runner);
		expect(runner.uiSignal.aborted).toBe(false);
		expect(cancel).not.toHaveBeenCalled();
		expect(events).toEqual(["start:Live"]);
		expect(view.chatContainer.render(100).join("")).toContain("footer failed");
		ctx.ui.setEditorText("still live");
		const again = ctx.ui.confirm("Again", "?");
		view.editorContainer.children[0]!.handleInput?.("\r");
		expect(await again).toBe(true);
		expect(ctx.ui.getEditorText()).toBe("still live");
		expect(view.editorContainer.render(100).join("")).toContain("Live");
		await ctx.reload();
		expect(await live).toBe(false);
		expect(events).toEqual(["start:Live", "end:Live", "blocker", "start:Fresh"]);
		expect(cancel).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
		expect(runtime.session.extensionRunner).not.toBe(runner);
		view.editorContainer.children[0]!.handleInput?.("\r");
		expect(await fresh).toBe(true);
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
	});

	it("PEA-248 guards /reload from footer disposal through the new editor's autocomplete setup", async () => {
		const attempts: boolean[] = [];
		const { runtime, view, drain, ctx } = await createInteractiveRuntime((pi) => {
			pi.on("session_start", (event, context) => {
				if (event.reason !== "reload") return;
				context.ui.addAutocompleteProvider((provider) => {
					attempts.push(context.tryShutdownIfIdle!());
					return provider;
				});
			});
		});
		const previous = runtime.session.extensionRunner;
		const late = vi.fn(() => ({ render: () => [], invalidate() {} }));
		ctx.ui.setFooter(() => ({
			render: () => [],
			invalidate() {},
			dispose: () => {
				attempts.push(ctx.tryShutdownIfIdle!());
				ctx.ui.setFooter(late);
				void ctx.reload();
			},
		}));
		await view.defaultEditor.onSubmit?.("/reload");
		expect(late).not.toHaveBeenCalled();
		expect(attempts).toEqual([false, false, false]);
		expect(runtime.session.extensionRunner).not.toBe(previous);
		expect(drain).not.toHaveBeenCalled();
		expect(runtime.session.extensionRunner.createContext().tryShutdownIfIdle?.()).toBe(true);
	});

	it("PEA-248 leaves extension UI intact when interactive quit is already draining input", async () => {
		const { ctx, drain, runtime } = await createInteractiveRuntime(() => {});
		const dispose = vi.fn();
		ctx.ui.setFooter(() => ({ render: () => [], invalidate() {}, dispose }));
		const runner = runtime.session.extensionRunner;
		ctx.shutdown();
		expect(drain).toHaveBeenCalledOnce();
		const factory = vi.fn(() => ({ render: () => [], invalidate() {} }));
		await expect(ctx.ui.custom(factory)).rejects.toBe(runner.uiSignal.reason);
		expect(factory).not.toHaveBeenCalled();
		expect(ctx.tryShutdownIfIdle?.()).toBe(false);
		await ctx.reload();
		expect(await ctx.newSession()).toEqual({ cancelled: true });
		expect(runtime.session.extensionRunner).toBe(runner);
		expect(dispose).not.toHaveBeenCalled();
	});

	it("PEA-248 clears extension editor status only inside an accepted session replacement", async () => {
		let veto = true;
		const { ctx, drain } = await createInteractiveRuntime((pi) => {
			pi.on("session_before_switch", () => ({ cancel: veto }));
		});
		const attempts: boolean[] = [];
		ctx.ui.setEditorComponent((tui, theme, keys) => {
			const editor = new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
			editor.setWorkingStatusIndicator = () => attempts.push(ctx.tryShutdownIfIdle!());
			return editor;
		});
		expect(await ctx.newSession()).toEqual({ cancelled: true });
		expect(attempts).toEqual([]);
		veto = false;
		expect(await ctx.newSession()).toEqual({ cancelled: false });
		expect(attempts).toEqual([false]);
		expect(drain).not.toHaveBeenCalled();
	});

	it("PEA-248 protects the new editor while restoring the forked prompt", async () => {
		const attempts: boolean[] = [];
		const { ctx, runtime, drain } = await createInteractiveRuntime((pi) => {
			pi.on("session_start", (event, context) => {
				if (event.reason !== "fork") return;
				context.ui.setEditorComponent((tui, theme, keys) => {
					const editor = new CustomEditor(tui, theme, keys);
					const setText = editor.setText.bind(editor);
					editor.setText = (text) => {
						if (text === "fork me") attempts.push(context.tryShutdownIfIdle!());
						setText(text);
					};
					return editor;
				});
			});
		});
		const entry = runtime.session.sessionManager.appendMessage({ role: "user", content: "fork me", timestamp: 1 });
		expect(await ctx.fork(entry)).toEqual({ cancelled: false });
		expect(attempts).toEqual([false]);
		expect(drain).not.toHaveBeenCalled();
	});

	it("PEA-248 excludes idle quit through both reload hooks and retires the old listener", async () => {
		const attempts: boolean[] = [];
		const shutdownHandler = vi.fn();
		let ctx!: ExtensionContext;
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", (event, context) => {
				if (event.reason === "reload") attempts.push(context.tryShutdownIfIdle!());
			});
			pi.on("session_start", (event, context) => {
				ctx = context;
				if (event.reason === "reload") attempts.push(context.tryShutdownIfIdle!());
			});
		});
		await runtime.session.bindExtensions({ mode: "tui", shutdownHandler });
		const previous = ctx;
		await runtime.session.reload();
		expect(attempts).toEqual([false, false]);
		expect(previous.tryShutdownIfIdle?.()).toBe(false);
		expect(shutdownHandler).not.toHaveBeenCalled();
		expect(ctx.tryShutdownIfIdle?.()).toBe(true);
		expect(shutdownHandler).toHaveBeenCalledOnce();
	});

	it("PEA-248 releases quit after a reload error and refuses reload once quit commits", async () => {
		const reload = vi.fn();
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", (event) => {
				if (event.reason === "reload") reload();
			});
		});
		await runtime.session.bindExtensions({ mode: "tui", shutdownHandler: vi.fn() });
		await expect(
			runtime.session.reload({
				beforeSessionStart: () => {
					throw new Error("setup failed");
				},
			}),
		).rejects.toThrow("setup failed");
		const runner = runtime.session.extensionRunner;
		expect(runner.createContext().tryShutdownIfIdle?.()).toBe(true);
		await expect(runtime.session.reload()).rejects.toThrow("Native runtime is exiting");
		expect(runtime.session.extensionRunner).toBe(runner);
		expect(reload).toHaveBeenCalledOnce();
	});

	it("PEA-248 never queues an idle-only quit during a run or manual compaction", async () => {
		const attempts: boolean[] = [];
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.on("before_agent_start", (_event, ctx) => {
				attempts.push(ctx.tryShutdownIfIdle!());
			});
			pi.on("session_before_compact", (_event, ctx) => {
				attempts.push(ctx.tryShutdownIfIdle!());
				return { cancel: true };
			});
		});
		const shutdownHandler = vi.fn();
		await runtime.session.bindExtensions({ mode: "tui", shutdownHandler });
		runtime.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		runtime.session.sessionManager.appendMessage({ role: "user", content: "older turn", timestamp: 1 });
		await runtime.session.prompt("hello");
		const ctx = runtime.session.extensionRunner.createContext();
		const compacting = runtime.session.compact();
		attempts.push(ctx.tryShutdownIfIdle!());
		await expect(compacting).rejects.toThrow("Compaction cancelled");
		expect(attempts).toEqual([false, false, false]);
		expect(shutdownHandler).not.toHaveBeenCalled();
		expect(ctx.tryShutdownIfIdle?.()).toBe(true);
		expect(shutdownHandler).toHaveBeenCalledOnce();
	});

	it("settles the active response before session replacement", async () => {
		let toolStarted!: () => void;
		const toolStartedPromise = new Promise<void>((resolve) => {
			toolStarted = resolve;
		});
		const { runtime, faux } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.registerTool({
				name: "block",
				label: "Block",
				description: "Blocks until aborted",
				parameters: Type.Object({}),
				execute: (_toolCallId, _params, signal) =>
					new Promise<AgentToolResult<unknown>>((resolve) => {
						toolStarted();
						signal?.addEventListener("abort", () =>
							resolve({ content: [{ type: "text", text: "tool aborted" }], details: {} }),
						);
					}),
			});
		});

		await runtime.session.prompt("hello");
		const firstSessionFile = runtime.session.sessionFile!;
		await runtime.newSession();
		await runtime.session.bindExtensions({});

		faux.setResponses([fauxAssistantMessage(fauxToolCall("block", {}), { stopReason: "toolUse" })]);
		const outgoingSession = runtime.session;
		const promptPromise = outgoingSession.prompt("start blocking tool");
		await toolStartedPromise;

		const switchResult = await runtime.switchSession(firstSessionFile);
		await promptPromise;

		expect(switchResult.cancelled).toBe(false);
		expect(runtime.session.sessionFile).toBe(firstSessionFile);
		// The outgoing session settled before replacement: the interrupted tool
		// call has a persisted tool result instead of dangling forever.
		const outgoingEntries = SessionManager.open(outgoingSession.sessionFile!)
			.getEntries()
			.filter((entry) => entry.type === "message");
		expect(outgoingEntries.map((entry) => entry.message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
	});

	it.each(["resume its journal", "fork from it", "exit"] as const)(
		"shuts down a session once when its replacement fails, then lets the host %s",
		async (next) => {
			const events: string[] = [];
			let instances = 0;
			const { runtime, failNextCreation } = await createRuntimeForTest((pi) => {
				const instance = ++instances;
				pi.on("session_before_switch", (event) => {
					events.push(`${instance}:before_switch:${event.reason}`);
				});
				pi.on("session_before_fork", () => {
					events.push(`${instance}:before_fork`);
				});
				pi.on("session_shutdown", (event) => {
					events.push(`${instance}:shutdown:${event.reason}`);
				});
			});
			await runtime.session.prompt("hello");
			const tornDown = runtime.session;
			const journal = tornDown.sessionFile!;
			const [userMessage] = tornDown.getUserMessagesForForking();
			failNextCreation();

			await expect(runtime.newSession()).rejects.toThrow("runtime factory failure");
			// Nothing is rolled back; the runtime keeps exposing the torn-down session.
			expect(runtime.session).toBe(tornDown);
			expect(events).toEqual(["1:before_switch:new", "1:shutdown:new"]);

			if (next === "exit") {
				await runtime.dispose();
			} else if (next === "resume its journal") {
				await runtime.switchSession(journal);
				expect(runtime.session.sessionFile).toBe(journal);
				expect(runtime.session.getUserMessagesForForking().map((message) => message.text)).toEqual(["hello"]);
			} else {
				expect(await runtime.fork(userMessage!.entryId)).toEqual({ cancelled: false, selectedText: "hello" });
				expect(runtime.session).not.toBe(tornDown);
			}
			expect(events).toEqual(["1:before_switch:new", "1:shutdown:new"]);
		},
	);

	it.each(["setup", "rebind", "withSession"] as const)(
		"keeps the session created before a failed %s current and shuts it down once at exit",
		async (callback) => {
			const events: string[] = [];
			let instances = 0;
			const { runtime } = await createRuntimeForTest((pi) => {
				const instance = ++instances;
				pi.on("session_shutdown", (event) => {
					events.push(`${instance}:shutdown:${event.reason}`);
				});
			});
			const original = runtime.session;
			const fail = async () => {
				throw new Error(`${callback} failure`);
			};
			if (callback === "rebind") runtime.setRebindSession(fail);

			const replacement = runtime.newSession({
				setup: callback === "setup" ? fail : undefined,
				withSession: callback === "withSession" ? fail : undefined,
			});
			await expect(replacement).rejects.toThrow(`${callback} failure`);
			runtime.setRebindSession(undefined);
			expect(runtime.session).not.toBe(original);

			await runtime.dispose();
			expect(events).toEqual(["1:shutdown:new", "2:shutdown:quit"]);
		},
	);

	it("keeps a custom session directory across resume, new session and fork", async () => {
		const cwd = join(tmpdir(), `pi-runtime-suite-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const sessionDir = join(cwd, "custom-sessions");
		const { runtime } = await createRuntimeForTest(() => {}, { cwd, sessionDir });
		await runtime.session.prompt("hello");
		const firstSessionFile = runtime.session.sessionFile!;
		await runtime.newSession();

		await runtime.switchSession(firstSessionFile);
		expect(runtime.session.sessionManager.getCustomSessionDir()).toBe(sessionDir);

		await runtime.newSession();
		expect(parse(runtime.session.sessionFile!).dir).toBe(sessionDir);

		await runtime.switchSession(firstSessionFile);
		await runtime.fork(runtime.session.sessionManager.getLeafId()!, { position: "at" });
		expect(parse(runtime.session.sessionFile!).dir).toBe(sessionDir);
	});

	it("clones a session continued in another cwd into that cwd", async () => {
		const cwd = join(tmpdir(), `pi-runtime-suite-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const sessionDir = join(cwd, "custom-sessions");
		const { runtime } = await createRuntimeForTest(() => {}, { cwd, sessionDir });
		const removedCwd = join(cwd, "removed");
		mkdirSync(removedCwd);
		const original = SessionManager.create(removedCwd, sessionDir);
		original.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		original.appendMessage(fauxAssistantMessage("reply one"));
		const secondUserId = original.appendMessage({ role: "user", content: "second", timestamp: Date.now() + 1 });
		rmSync(removedCwd, { recursive: true });

		await runtime.switchSession(original.getSessionFile()!, { cwdOverride: cwd });
		await runtime.fork(runtime.session.sessionManager.getLeafId()!, { position: "at" });

		expect(realpathSync(runtime.cwd)).toBe(realpathSync(cwd));
		expect(realpathSync(runtime.session.sessionManager.getCwd())).toBe(realpathSync(cwd));
		expect(realpathSync(runtime.session.sessionManager.getHeader()!.cwd)).toBe(realpathSync(cwd));
		const cloneBash = await runtime.session.executeBash("pwd");
		expect(realpathSync(cloneBash.output.trim())).toBe(realpathSync(cwd));

		await runtime.switchSession(original.getSessionFile()!, { cwdOverride: cwd });
		const forkBefore = await runtime.fork(secondUserId);
		expect(forkBefore).toEqual({ cancelled: false, selectedText: "second" });
		expect(realpathSync(runtime.cwd)).toBe(realpathSync(cwd));
		expect(realpathSync(runtime.session.sessionManager.getCwd())).toBe(realpathSync(cwd));
		expect(realpathSync(runtime.session.sessionManager.getHeader()!.cwd)).toBe(realpathSync(cwd));
		const forkBash = await runtime.session.executeBash("pwd");
		expect(realpathSync(forkBash.output.trim())).toBe(realpathSync(cwd));
	});

	it.each(["resume", "import"] as const)("PEA-249 keeps the current session on a cyclic %s target", async (action) => {
		const shutdown = vi.fn();
		const { runtime, tempDir } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", shutdown);
		});
		const original = runtime.session;
		const target = join(tempDir, "cycle.jsonl");
		const timestamp = new Date().toISOString();
		const journal = [
			{ type: "session", version: 3, id: "cycle", timestamp, cwd: tempDir },
			{ type: "custom", id: "loop", parentId: "loop", timestamp, customType: "cycle" },
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n");
		writeFileSync(target, journal);
		const change = action === "resume" ? runtime.switchSession(target) : runtime.importFromJsonl(target);
		await expect(change).rejects.toThrow(InvalidResumeBranchError);
		expect(shutdown).not.toHaveBeenCalled();
		expect(runtime.session).toBe(original);
		await original.prompt("still here");
		expect(readFileSync(target, "utf8")).toBe(journal);
	});

	// #11060
	it("leaves no copy behind when an import fails on a missing session cwd", async () => {
		const { runtime, tempDir } = await createRuntimeForTest(() => {});
		const sessionDir = runtime.session.sessionManager.getSessionDir();
		const importPath = join(tempDir, "import", "orphan.jsonl");
		mkdirSync(join(tempDir, "import"), { recursive: true });
		writeFileSync(
			importPath,
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: "orphan",
				timestamp: new Date().toISOString(),
				cwd: join(tempDir, "renamed-away"),
			})}\n`,
		);

		await expect(runtime.importFromJsonl(importPath)).rejects.toBeInstanceOf(MissingSessionCwdError);
		expect(existsSync(join(sessionDir, "orphan.jsonl"))).toBe(false);

		await runtime.importFromJsonl(importPath, tempDir);
		expect(runtime.session.sessionFile).toBe(join(sessionDir, "orphan.jsonl"));
		expect(existsSync(join(sessionDir, "orphan-1.jsonl"))).toBe(false);
	});

	it("preserves an existing session when importing a file with the same name", async () => {
		const { runtime, tempDir } = await createRuntimeForTest(() => {});
		const sessionDir = runtime.session.sessionManager.getSessionDir();
		const importDir = join(tempDir, "import");
		const filename = "collision.jsonl";
		const storedPath = join(sessionDir, filename);
		const importPath = join(importDir, filename);
		const storedSession = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "stored",
			timestamp: new Date().toISOString(),
			cwd: tempDir,
		})}\n`;
		const importedSession = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "imported",
			timestamp: new Date().toISOString(),
			cwd: tempDir,
		})}\n`;
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(importDir, { recursive: true });
		writeFileSync(storedPath, storedSession);
		writeFileSync(importPath, importedSession);

		await runtime.importFromJsonl(importPath);

		expect(readFileSync(storedPath, "utf8")).toBe(storedSession);
		expect(runtime.session.sessionFile).not.toBe(storedPath);
		expect(readFileSync(runtime.session.sessionFile!, "utf8")).toContain('"id":"imported"');
	});

	it("emits session_before_switch and session_start for new and resume flows", async () => {
		const events: RecordedSessionEvent[] = [];
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		expect(events).toEqual([{ type: "session_start", reason: "startup" }]);
		events.length = 0;

		await runtime.session.prompt("hello");
		const originalSessionFile = runtime.session.sessionFile;
		const originalSession = runtime.session;

		const newSessionResult = await runtime.newSession();
		expect(newSessionResult.cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		expect(runtime.session).not.toBe(originalSession);
		expect(runtime.session.messages).toEqual([]);
		const secondSessionFile = runtime.session.sessionFile;
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "new", targetSessionFile: undefined },
			{ type: "session_shutdown", reason: "new", targetSessionFile: secondSessionFile },
			{ type: "session_start", reason: "new", previousSessionFile: originalSessionFile },
		]);

		events.length = 0;

		const switchResult = await runtime.switchSession(originalSessionFile!);
		expect(switchResult.cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_shutdown", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_start", reason: "resume", previousSessionFile: secondSessionFile },
		]);
	});

	it("honors session_before_switch cancellation for new and resume", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelReason: "new" | "resume" | undefined;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
				if (event.reason === cancelReason) {
					return { cancel: true };
				}
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		await runtime.session.prompt("hello");
		const originalSessionFile = runtime.session.sessionFile;

		cancelReason = "new";
		const newResult = await runtime.newSession();
		expect(newResult.cancelled).toBe(true);
		expect(runtime.session.sessionFile).toBe(originalSessionFile);

		events.length = 0;
		const otherDir = join(tmpdir(), `pi-runtime-other-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(otherDir, { recursive: true });
		const otherSession = SessionManager.create(otherDir);
		otherSession.appendMessage({ role: "user", content: [{ type: "text", text: "other" }], timestamp: Date.now() });
		const otherSessionFile = otherSession.getSessionFile();
		cancelReason = "resume";
		const resumeResult = await runtime.switchSession(otherSessionFile!);
		expect(resumeResult.cancelled).toBe(true);
		expect(runtime.session.sessionFile).toBe(originalSessionFile);
	});

	it("emits session_before_fork and session_start and honors cancellation", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelNextFork = false;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_fork", (event) => {
				events.push(event);
				if (cancelNextFork) {
					cancelNextFork = false;
					return { cancel: true };
				}
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		events.length = 0;
		await runtime.session.prompt("hello");
		const userMessage = runtime.session.getUserMessagesForForking()[0]!;
		const previousSessionFile = runtime.session.sessionFile;

		const successResult = await runtime.fork(userMessage.entryId);
		expect(successResult.cancelled).toBe(false);
		expect(successResult.selectedText).toBe("hello");
		await runtime.session.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_fork", entryId: userMessage.entryId, position: "before" },
			{ type: "session_shutdown", reason: "fork", targetSessionFile: runtime.session.sessionFile },
			{ type: "session_start", reason: "fork", previousSessionFile },
		]);
		const sessionFileName = parse(runtime.session.sessionFile!).name;
		expect(sessionFileName.endsWith(`_${runtime.session.sessionId}`)).toBe(true);

		events.length = 0;
		cancelNextFork = true;
		const cancelResult = await runtime.fork(userMessage.entryId);
		expect(cancelResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: userMessage.entryId, position: "before" }]);

		events.length = 0;
		cancelNextFork = true;
		const cancelAtResult = await runtime.fork("missing-entry", { position: "at" });
		expect(cancelAtResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: "missing-entry", position: "at" }]);
	});

	it("reports why an unflushed session cannot be forked", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		const sessionFile = runtime.session.sessionFile;
		const leafId = runtime.session.sessionManager.getLeafId();
		expect(sessionFile).toBeDefined();
		expect(existsSync(sessionFile!)).toBe(false);
		expect(leafId).toBeTruthy();

		await expect(runtime.fork(leafId!, { position: "at" })).rejects.toThrow(
			"This session has not been saved yet. Send a message before cloning or forking it.",
		);
	});

	it("duplicates the current active branch when forking at the current position", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await runtime.session.prompt("hello");
		await runtime.session.prompt("again");

		const beforeMessages = runtime.session.messages.map((message) => ({
			role: message.role,
			text:
				message.role === "user"
					? typeof message.content === "string"
						? message.content
						: message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("")
					: undefined,
		}));
		const previousSessionFile = runtime.session.sessionFile;
		const leafId = runtime.session.sessionManager.getLeafId();
		expect(leafId).toBeTruthy();

		const result = await runtime.fork(leafId!, { position: "at" });
		expect(result).toEqual({ cancelled: false, selectedText: undefined });
		expect(runtime.session.sessionFile).not.toBe(previousSessionFile);
		expect(
			runtime.session.messages.map((message) => ({
				role: message.role,
				text:
					message.role === "user"
						? typeof message.content === "string"
							? message.content
							: message.content
									.filter((part): part is { type: "text"; text: string } => part.type === "text")
									.map((part) => part.text)
									.join("")
						: undefined,
			})),
		).toEqual(beforeMessages);
	});

	it("sends a fork's requests under the session id whose provider cache holds the copied conversation", async () => {
		const { runtime, faux } = await createRuntimeForTest(() => {});
		faux.setResponses(["one", "two", "three", "four", "five"].map((text) => fauxAssistantMessage(text)));
		// The faux provider keeps one cached prompt per session id, as OpenAI routes by it.
		const lastUsage = () => {
			const message = runtime.session.messages.at(-1);
			if (message?.role !== "assistant") throw new Error("expected an assistant reply");
			return message.usage;
		};
		const forkAtLeaf = async () => {
			const previousId = runtime.session.sessionId;
			await runtime.fork(runtime.session.sessionManager.getLeafId()!, { position: "at" });
			expect(runtime.session.sessionId).not.toBe(previousId);
		};

		await runtime.session.prompt("hello");
		await runtime.session.prompt("again");
		const parentId = runtime.session.sessionId;
		const parent = lastUsage();

		// A fork's first request reads everything its parent's last request read or wrote.
		await forkAtLeaf();
		await runtime.session.prompt("in the fork");
		const fork = lastUsage();
		expect(fork.cacheRead).toBe(parent.cacheRead + parent.cacheWrite);
		expect(runtime.session.sessionManager.getHeader()?.cacheSessionId).toBe(parentId);

		// A fork of the fork continues the same cache.
		await forkAtLeaf();
		await runtime.session.prompt("in the second fork");
		expect(lastUsage().cacheRead).toBe(fork.cacheRead + fork.cacheWrite);
		expect(runtime.session.sessionManager.getHeader()?.cacheSessionId).toBe(parentId);

		// A new session copies no conversation and keeps its own cache.
		await runtime.newSession({ parentSession: runtime.session.sessionFile });
		expect(runtime.session.sessionManager.getHeader()?.cacheSessionId).toBeUndefined();
		await runtime.session.prompt("hello");
		expect(lastUsage().cacheRead).toBe(0);
	});

	it("duplicates the current active branch in-memory when forking at the current position", async () => {
		const tempDir = join(tmpdir(), `pi-runtime-suite-in-memory-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const faux = fauxProvider({
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: false },
			],
		});
		faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));

		const runtimeOptions = {
			agentDir: tempDir,
			authStorage,
			model: faux.getModel(),
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.provider);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				...runtimeOptions,
				cwd,
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: runtimeOptions.model,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
		});
		await runtime.session.bindExtensions({});
		cleanups.push(async () => {
			await runtime.dispose();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});

		await runtime.session.prompt("hello");
		await runtime.session.prompt("again");

		const beforeMessages = runtime.session.messages.map((message) => ({
			role: message.role,
			text:
				message.role === "user"
					? typeof message.content === "string"
						? message.content
						: message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("")
					: undefined,
		}));
		const leafId = runtime.session.sessionManager.getLeafId();
		expect(leafId).toBeTruthy();
		expect(runtime.session.sessionFile).toBeUndefined();

		const result = await runtime.fork(leafId!, { position: "at" });
		expect(result).toEqual({ cancelled: false, selectedText: undefined });
		expect(runtime.session.sessionFile).toBeUndefined();
		expect(
			runtime.session.messages.map((message) => ({
				role: message.role,
				text:
					message.role === "user"
						? typeof message.content === "string"
							? message.content
							: message.content
									.filter((part): part is { type: "text"; text: string } => part.type === "text")
									.map((part) => part.text)
									.join("")
						: undefined,
			})),
		).toEqual(beforeMessages);
	});

	it("throws when forking with an invalid entry id", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await expect(runtime.fork("missing-entry")).rejects.toThrow("Invalid entry ID for forking");
	});

	it("updates the runtime session cwd on cross-cwd session replacement", async () => {
		const firstDir = join(tmpdir(), `pi-runtime-cwd-a-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const secondDir = join(tmpdir(), `pi-runtime-cwd-b-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(firstDir, { recursive: true });
		mkdirSync(secondDir, { recursive: true });
		const { runtime, faux, tempDir } = await createRuntimeForTest(() => {}, { cwd: firstDir });
		const otherAuthStorage = AuthStorage.inMemory();
		await otherAuthStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const otherRuntimeOptions = {
			agentDir: tempDir,
			authStorage: otherAuthStorage,
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.provider);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		const createOtherRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			sessionManager,
			sessionStartEvent,
		}) => {
			const services = await createAgentSessionServices({
				...otherRuntimeOptions,
				cwd,
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const otherRuntime = await createAgentSessionRuntime(createOtherRuntime, {
			cwd: secondDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(secondDir),
		});
		cleanups.push(async () => {
			await otherRuntime.dispose();
		});
		await otherRuntime.session.prompt("other");
		const otherSessionFile = otherRuntime.session.sessionFile!;

		await runtime.switchSession(otherSessionFile);

		expect(realpathSync(runtime.session.sessionManager.getCwd())).toBe(realpathSync(secondDir));
		expect(realpathSync(runtime.cwd)).toBe(realpathSync(secondDir));
	});

	it("restores model and thinking state from the destination session", async () => {
		const { runtime, faux, tempDir } = await createRuntimeForTest(() => {}, {
			bootstrapModel: false,
			bootstrapThinkingLevel: false,
		});
		const otherDir = join(tempDir, "other");
		mkdirSync(otherDir, { recursive: true });
		const otherAuthStorage = AuthStorage.inMemory();
		await otherAuthStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const otherRuntimeOptions = {
			agentDir: tempDir,
			authStorage: otherAuthStorage,
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.provider);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		const createOtherRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			sessionManager,
			sessionStartEvent,
		}) => {
			const services = await createAgentSessionServices({
				...otherRuntimeOptions,
				cwd,
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const otherRuntime = await createAgentSessionRuntime(createOtherRuntime, {
			cwd: otherDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(otherDir),
		});
		cleanups.push(async () => {
			await otherRuntime.dispose();
		});
		await otherRuntime.session.setModel(faux.getModel("faux-2")!);
		otherRuntime.session.setThinkingLevel("off");
		await otherRuntime.session.prompt("hello");
		const targetSessionFile = otherRuntime.session.sessionFile!;

		await runtime.switchSession(targetSessionFile);

		expect(runtime.session.model?.id).toBe("faux-2");
		expect(runtime.session.thinkingLevel).toBe("off");
	});
});
