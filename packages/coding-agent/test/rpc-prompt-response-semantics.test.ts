import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { LoadExtensionsResult } from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import type * as Shell from "../src/utils/shell.ts";
import { killTrackedDetachedChildren } from "../src/utils/shell.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
	ready: undefined as Promise<void> | undefined,
	notifyingReady: false,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../src/core/theme/theme.ts", () => ({ theme: {} }));

vi.mock("../src/cli/restart-protocol.js", () => ({
	notifyCliReady: async () => {
		rpcIo.notifyingReady = true;
		await rpcIo.ready;
	},
}));

vi.mock("../src/utils/shell.js", async (importOriginal) => {
	const actual = await importOriginal<typeof Shell>();
	return { ...actual, killTrackedDetachedChildren: vi.fn(actual.killTrackedDetachedChildren) };
});
vi.mock("../src/modes/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

type ParsedOutputLine = Record<string, unknown>;

function parseOutputLines(outputLines: string[]): ParsedOutputLine[] {
	return outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as ParsedOutputLine);
}

function getPromptResponses(outputLines: string[], id: string): ParsedOutputLine[] {
	return parseOutputLines(outputLines).filter(
		(record) => record.id === id && record.type === "response" && record.command === "prompt",
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createRuntimeHost(options: {
	withAuth: boolean;
	responseDelayMs: number;
	model?: Model<any>;
	extensionsResult?: LoadExtensionsResult;
}): Promise<{
	runtimeHost: AgentSessionRuntime;
	cleanup: () => Promise<void>;
}> {
	const signalListeners = { SIGTERM: process.listeners("SIGTERM"), SIGHUP: process.listeners("SIGHUP") };
	const endListeners = process.stdin.listeners("end");
	const tempDir = join(tmpdir(), `pi-rpc-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });

	const model = options.model ?? claudeSonnet45;
	if (!model) {
		throw new Error("Test model not found");
	}

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: "Test",
			tools: [],
		},
		streamFn: (_model, _context, _options) => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				setTimeout(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("done") });
				}, options.responseDelayMs);
			});
			return stream;
		},
	});

	const sessionManager = SessionManager.inMemory();
	const settingsManager = SettingsManager.create(tempDir, tempDir);
	const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	if (options.withAuth) {
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	}

	const resourceLoader = createTestResourceLoader({ extensionsResult: options.extensionsResult });
	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: tempDir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader,
	});
	if (resourceLoader.getWorkingSessionResources)
		session.workingSessionLaunch = { agentDir: tempDir, ...resourceLoader.getWorkingSessionResources() };

	const runtimeHost = {
		session,
		newSession: vi.fn(async () => ({ cancelled: true })),
		switchSession: vi.fn(async () => ({ cancelled: true })),
		fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
		dispose: vi.fn(async () => {}),
		setRebindSession: vi.fn(),
	} as unknown as AgentSessionRuntime;

	return {
		runtimeHost,
		cleanup: async () => {
			try {
				await session.abort();
			} catch {
				// ignore test cleanup failures
			}
			session.dispose();
			for (const signal of ["SIGTERM", "SIGHUP"] as const)
				for (const listener of process.listeners(signal))
					if (!signalListeners[signal].includes(listener)) process.off(signal, listener);
			for (const listener of process.stdin.listeners("end"))
				if (!endListeners.includes(listener)) process.stdin.off("end", listener as () => void);
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true });
			}
		},
	};
}

async function startRpcMode(options: Parameters<typeof createRuntimeHost>[0]): Promise<{
	lineHandler: (line: string) => void;
	runtimeHost: AgentSessionRuntime;
	cleanup: () => Promise<void>;
}> {
	rpcIo.outputLines = [];
	rpcIo.lineHandler = undefined;

	const { runtimeHost, cleanup } = await createRuntimeHost(options);
	void runRpcMode(runtimeHost);
	await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

	return { lineHandler: rpcIo.lineHandler!, runtimeHost, cleanup };
}

describe("RPC prompt response semantics", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		rpcIo.ready = undefined;
		rpcIo.notifyingReady = false;
	});

	it("keeps a native hold valid while launcher readiness notification completes", async () => {
		const { runtimeHost, cleanup } = await createRuntimeHost({ withAuth: true, responseDelayMs: 0 });
		runtimeHost.session.setWorkingSessionReady(false);
		let ready!: () => void;
		rpcIo.ready = new Promise<void>((resolve) => {
			ready = resolve;
		});
		rpcIo.lineHandler = undefined;
		void runRpcMode(runtimeHost);
		await vi.waitFor(() => expect(rpcIo.notifyingReady).toBe(true));
		const hold = await runtimeHost.session.acquireWorkingSession();
		try {
			ready();
			await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
			expect(hold.invalidated.aborted).toBe(false);
			hold.assertHeld();
		} finally {
			ready();
			await hold.release();
			await cleanup();
		}
	});

	it("gets external usage without releasing a native save or changing journal stats", async () => {
		const { lineHandler, cleanup, runtimeHost } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("session_usage", () => ({
						sources: [{ id: "children", label: "Children", rows: [], partial: true }],
					}));
				},
			]),
		});
		const hold = await runtimeHost.session.acquireWorkingSession();
		try {
			lineHandler(JSON.stringify({ id: "usage", type: "get_session_usage" }));
			await vi.waitFor(() =>
				expect(parseOutputLines(rpcIo.outputLines).find((line) => line.id === "usage")).toMatchObject({
					success: true,
					command: "get_session_usage",
					data: { sources: [{ id: "children" }], incomplete: true, errors: [], total: { totalTokens: 0 } },
				}),
			);
			hold.assertHeld();
		} finally {
			await hold.release();
			await cleanup();
		}
	});

	it("keeps readonly polls safe and preserves ordered mutations until hold release", async () => {
		const { lineHandler, cleanup, runtimeHost } = await startRpcMode({ withAuth: true, responseDelayMs: 0 });
		const hold = await runtimeHost.session.acquireWorkingSession();
		try {
			lineHandler(JSON.stringify({ id: "poll", type: "get_state" }));
			await vi.waitFor(() =>
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(
					expect.objectContaining({ id: "poll", success: true }),
				),
			);
			expect(hold.invalidated.aborted).toBe(false);
			lineHandler(JSON.stringify({ id: "one", type: "set_session_name", name: "first" }));
			lineHandler(JSON.stringify({ id: "two", type: "set_session_name", name: "second" }));
			expect(hold.invalidated.aborted).toBe(true);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(parseOutputLines(rpcIo.outputLines).filter((line) => line.id === "one" || line.id === "two")).toEqual(
				[],
			);
			await hold.release();
			await vi.waitFor(() =>
				expect(
					parseOutputLines(rpcIo.outputLines).filter((line) => line.id === "one" || line.id === "two"),
				).toMatchObject([
					{ id: "one", success: true },
					{ id: "two", success: true },
				]),
			);
			expect(runtimeHost.session.sessionName).toBe("second");
		} finally {
			await hold.release();
			await cleanup();
		}
	});

	it("emits one failure response when prompt preflight rejects", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			model: {
				id: "fake-model",
				name: "Fake Model",
				api: "openai-completions",
				provider: "fake-provider",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: [],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
			},
		});

		try {
			lineHandler(JSON.stringify({ id: "b1", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b1");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b1",
					type: "response",
					command: "prompt",
					success: false,
					error: expect.stringContaining(
						"No API key found for fake-provider.\n\nUse /login to log into a provider via OAuth or API key. See:",
					),
				});
			});
		} finally {
			await cleanup();
		}
	});

	it.each(["input", "before_agent_start", "command"] as const)(
		"warns once and admits prompt when saved MCP tools are unavailable, then activates them after %s registration",
		async (repair) => {
			const savedTool = {
				name: "mcp__server__saved",
				label: "Saved",
				description: "Reconnect tool",
				defaultActive: false,
				parameters: Type.Object({}),
				execute: async () => ({ content: [], details: {} }),
			};
			const original = await createRuntimeHost({
				withAuth: true,
				responseDelayMs: 0,
				extensionsResult: await createTestExtensionsResult([(pi) => pi.registerTool(savedTool)]),
			});
			original.runtimeHost.session.setActiveToolsByName(["mcp__server__saved"]);
			await original.runtimeHost.session.sendCustomMessage(
				{ customType: "retained", content: "Consume exactly once", display: false },
				{ deliverAs: "nextTurn" },
			);
			const captured = await original.runtimeHost.session.acquireWorkingSession();
			await captured.release();
			await original.cleanup();
			const { lineHandler, cleanup, runtimeHost } = await startRpcMode({
				withAuth: true,
				responseDelayMs: 0,
				extensionsResult: await createTestExtensionsResult([
					(pi) => {
						if (repair === "command") {
							pi.registerCommand("repair", { handler: async () => pi.registerTool(savedTool) });
						} else if (repair === "input") {
							pi.on("input", (event) => {
								if (event.text === "repair") pi.registerTool(savedTool);
							});
						} else {
							pi.on("before_agent_start", (event) => {
								if (event.messageType === "user" && event.prompt === "repair") pi.registerTool(savedTool);
							});
						}
					},
				]),
			});
			runtimeHost.session.restoreWorkingSession(captured.state);
			try {
				lineHandler(JSON.stringify({ id: "missing", type: "prompt", message: "unavailable" }));
				await vi.waitFor(() => {
					expect(getPromptResponses(rpcIo.outputLines, "missing")).toEqual([
						expect.objectContaining({ success: true, data: { disposition: "started" } }),
					]);
				});
				await vi.waitFor(() => expect(runtimeHost.session.isIdle).toBe(true));
				expect(runtimeHost.session.hasPendingNextTurnMessages).toBe(false);
				expect(
					parseOutputLines(rpcIo.outputLines).filter(
						(event) =>
							event.type === "extension_ui_request" &&
							event.method === "notify" &&
							event.notifyType === "warning" &&
							typeof event.message === "string" &&
							event.message.includes("mcp__server__saved"),
					),
				).toHaveLength(1);
				expect(runtimeHost.session.getActiveToolNames()).not.toContain("mcp__server__saved");
				if (repair === "command") {
					lineHandler(JSON.stringify({ id: "register", type: "prompt", message: "/repair" }));
					await vi.waitFor(() =>
						expect(getPromptResponses(rpcIo.outputLines, "register")).toEqual([
							expect.objectContaining({ success: true, data: { disposition: "handled" } }),
						]),
					);
				}
				lineHandler(JSON.stringify({ id: "retry", type: "prompt", message: "repair" }));
				await vi.waitFor(() =>
					expect(getPromptResponses(rpcIo.outputLines, "retry")).toEqual([
						expect.objectContaining({ success: true, data: { disposition: "started" } }),
					]),
				);
				await vi.waitFor(() => expect(runtimeHost.session.isIdle).toBe(true));
				expect(runtimeHost.session.getActiveToolNames()).toContain("mcp__server__saved");
				lineHandler(JSON.stringify({ id: "next", type: "prompt", message: "next" }));
				await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "next")).toHaveLength(1));
				await vi.waitFor(() => expect(runtimeHost.session.isIdle).toBe(true));
				expect(
					runtimeHost.session.messages.filter(
						(message) => message.role === "custom" && message.customType === "retained",
					),
				).toEqual(captured.state.nextTurn);
			} finally {
				await cleanup();
			}
		},
	);

	it.each(["idle", "streaming", "settling"] as const)(
		"responds once when abort cancels RPC input before acceptance (%s)",
		async (phase) => {
			const releaseInput = Promise.withResolvers<void>();
			const releaseSettled = Promise.withResolvers<void>();
			const settled = vi.fn();
			const input = vi.fn();
			const { lineHandler, runtimeHost, cleanup } = await startRpcMode({
				withAuth: true,
				responseDelayMs: 0,
				extensionsResult: await createTestExtensionsResult([
					(pi) => {
						pi.on("agent_settled", async () => {
							if (phase !== "settling") return;
							settled();
							await releaseSettled.promise;
						});
						pi.on("input", async (event) => {
							if (event.text === "seed") return;
							input();
							await releaseInput.promise;
							return { action: "continue" };
						});
					},
				]),
			});
			const session = runtimeHost.session;
			const streamFn = vi.spyOn(session.agent, "streamFunction");
			if (phase === "streaming") {
				streamFn.mockImplementationOnce((_model, _context, options) => {
					const stream = createAssistantMessageEventStream();
					options?.signal?.addEventListener(
						"abort",
						() => {
							const message = { ...createAssistantMessage(""), stopReason: "aborted" as const };
							stream.push({ type: "error", reason: "aborted", error: message });
						},
						{ once: true },
					);
					return stream;
				});
			}
			const commands = phase === "settling" ? (["prompt"] as const) : (["prompt", "steer", "follow_up"] as const);
			const responses = (id: string) =>
				parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "response" && line.id === id);

			try {
				if (phase !== "idle") {
					lineHandler(JSON.stringify({ id: "seed", type: "prompt", message: "seed" }));
					await vi.waitFor(() => expect(streamFn).toHaveBeenCalledTimes(1));
				}
				if (phase === "settling") await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
				for (const type of commands) {
					lineHandler(JSON.stringify({ id: type, type, message: type, streamingBehavior: "steer" }));
				}
				if (phase === "settling") {
					lineHandler(JSON.stringify({ id: "state", type: "get_state" }));
					await vi.waitFor(() => expect(responses("state")).toHaveLength(1));
					expect(input).not.toHaveBeenCalled();
					expect(responses("prompt")).toEqual([]);
					releaseSettled.resolve();
				}
				await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(commands.length));
				expect(session.isStreaming).toBe(phase === "streaming");
				lineHandler(JSON.stringify({ id: "abort", type: "abort" }));
				await vi.waitFor(() =>
					expect(responses("abort")).toEqual([{ id: "abort", type: "response", command: "abort", success: true }]),
				);
				for (const id of commands) expect(responses(id)).toEqual([]);
				releaseInput.resolve();
				await session.waitForSettled();
				await vi.waitFor(() =>
					expect(commands.map(responses)).toEqual(
						commands.map((command) => [
							{
								id: command,
								type: "response",
								command,
								success: false,
								error: expect.stringMatching(/cancel|abort/i),
							},
						]),
					),
				);
				expect(streamFn).toHaveBeenCalledTimes(phase === "idle" ? 0 : 1);
				expect(session.pendingMessageCount).toBe(0);
				expect(session.messages.filter((message) => message.role === "user")).toHaveLength(
					phase === "idle" ? 0 : 1,
				);
			} finally {
				releaseInput.resolve();
				releaseSettled.resolve();
				streamFn.mockRestore();
				await cleanup();
			}
		},
	);

	// #9098: a successful prompt may start an agent run or be consumed by an extension.
	it("emits one started response when prompt preflight succeeds", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 0 });

		try {
			lineHandler(JSON.stringify({ id: "b2", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b2");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b2",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "started" },
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("reports extension commands and intercepted input as handled without starting a run", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("handled", { handler: async () => {} });
					pi.on("input", (event) => {
						if (event.text === "handled input") return { action: "handled" };
					});
				},
			]),
		});

		try {
			for (const [id, message] of [
				["command", "/handled"],
				["input", "handled input"],
			]) {
				lineHandler(JSON.stringify({ id, type: "prompt", message }));
				await vi.waitFor(() => {
					expect(getPromptResponses(rpcIo.outputLines, id)).toEqual([
						{ id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } },
					]);
				});
			}
			expect(parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "agent_start")).toHaveLength(0);
		} finally {
			await cleanup();
		}
	});

	it("emits one success response when prompt is queued during streaming", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 100 });

		try {
			lineHandler(JSON.stringify({ id: "b3-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "b3-start")).toHaveLength(1);
			});

			rpcIo.outputLines = [];
			lineHandler(
				JSON.stringify({
					id: "b3",
					type: "prompt",
					message: "Queue this",
					streamingBehavior: "followUp",
				}),
			);

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b3");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b3",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "queued" },
				});
			});

			await sleep(150);
		} finally {
			await cleanup();
		}
	});

	it("delivers ordered attachments on RPC prompts, steering and follow-ups", async () => {
		const { lineHandler, runtimeHost, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 0 });
		const audio = { type: "audio", data: "YXVk", mimeType: "audio/wav" };
		const video = { type: "video", data: "AAAAFGZ0eXBpc29tAAAAAGlzb20=", mimeType: "video/mp4", options: { fps: 2 } };
		const pdf = {
			type: "document",
			filename: "report.pdf",
			mimeType: "application/pdf",
			options: { startPage: 2, endPage: 4 },
			data: Buffer.from("%PDF-1.7\n%%EOF\n").toString("base64"),
		};
		const attachments = [video, pdf, audio];
		try {
			for (const type of ["prompt", "steer", "follow_up"]) {
				lineHandler(JSON.stringify({ id: type, type, message: type, attachments }));
				await vi.waitFor(() =>
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(
						expect.objectContaining({ id: type, success: true }),
					),
				);
				await runtimeHost.session.waitForIdle();
			}
			lineHandler(JSON.stringify({ id: "history", type: "get_messages" }));
			await vi.waitFor(() => {
				const history = parseOutputLines(rpcIo.outputLines).find((line) => line.id === "history");
				expect(history?.data).toEqual({
					messages: expect.arrayContaining([
						expect.objectContaining({
							role: "user",
							content: [{ type: "text", text: "prompt" }, ...attachments],
						}),
					]),
				});
			});
			expect(runtimeHost.session.getQueuedUserPrompts()).toEqual({
				steering: [{ text: "steer", attachments, origin: { kind: "client" } }],
				followUp: [{ text: "follow_up", attachments, origin: { kind: "client" } }],
			});
		} finally {
			await cleanup();
		}
	});

	it("rejects ambiguous video before starting or queueing any RPC input (PIF-406)", async () => {
		const { lineHandler, runtimeHost, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 0 });
		const video = { type: "video", mimeType: "video/mp4", data: "YWJj", source: { kind: "client", videoId: "v1" } };
		try {
			for (const type of ["prompt", "steer", "follow_up"]) {
				lineHandler(JSON.stringify({ id: type, type, message: type, attachments: [video] }));
				await vi.waitFor(() =>
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(
						expect.objectContaining({ id: type, success: false, error: expect.stringMatching(/attachment/i) }),
					),
				);
			}
			expect(runtimeHost.session.messages.some((message) => message.role === "user")).toBe(false);
			expect(runtimeHost.session.pendingMessageCount).toBe(0);
			expect(rpcIo.outputLines.join("")).not.toContain(video.data);
		} finally {
			await cleanup();
		}
	});

	// #9803: a handler can consume A while independently queueing B; report A's outcome.
	it.each(["steer", "follow_up"] as const)(
		"reports %s as handled even when an extension queues another message",
		async (type) => {
			const { lineHandler, cleanup } = await startRpcMode({
				withAuth: true,
				responseDelayMs: 500,
				extensionsResult: await createTestExtensionsResult([
					(pi) => {
						pi.on("input", (event) => {
							if (event.text === "A" && event.source === "rpc") {
								pi.sendUserMessage("B", { deliverAs: type === "steer" ? "steer" : "followUp" });
								return { action: "handled" };
							}
						});
					},
				]),
			});

			try {
				lineHandler(JSON.stringify({ id: "start", type: "prompt", message: "Start" }));
				await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "start")).toHaveLength(1));

				lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
				await vi.waitFor(() => {
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
						id: "A",
						type: "response",
						command: type,
						success: true,
						data: { disposition: "handled" },
					});
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
						type: "queue_update",
						steering: type === "steer" ? ["B"] : [],
						followUp: type === "follow_up" ? ["B"] : [],
					});
				});
				await vi.waitFor(() => {
					expect(
						parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "response" && line.id === "A"),
					).toHaveLength(1);
				});
			} finally {
				await cleanup();
			}
		},
	);

	it.each(["steer", "follow_up"] as const)("reports %s as queued after input transformation", async (type) => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("input", (event) => {
						if (event.text === "A") return { action: "transform", text: "B" };
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "A",
					type: "response",
					command: type,
					success: true,
					data: { disposition: "queued" },
				});
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					type: "queue_update",
					steering: type === "steer" ? ["B"] : [],
					followUp: type === "follow_up" ? ["B"] : [],
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("returns and clears queued steering and follow-up messages", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 500 });

		try {
			lineHandler(JSON.stringify({ id: "clear-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-start")).toHaveLength(1);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-steering",
					type: "prompt",
					message: "Change direction",
					streamingBehavior: "steer",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-steering")).toMatchObject([
					{ data: { disposition: "queued" } },
				]);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-follow-up",
					type: "prompt",
					message: "Summarize when finished",
					streamingBehavior: "followUp",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-follow-up")).toHaveLength(1);
			});

			lineHandler(JSON.stringify({ id: "clear", type: "clear_queue" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "clear",
					type: "response",
					command: "clear_queue",
					success: true,
					data: {
						steering: ["Change direction"],
						followUp: ["Summarize when finished"],
					},
				});
			});

			await sleep(600);
			expect(parseOutputLines(rpcIo.outputLines).filter((record) => record.type === "agent_start")).toHaveLength(1);
		} finally {
			await cleanup();
		}
	});

	it("attributes RPC inputs by explicit or default client origin, rejects malformed origin, and defaults busy prompt to steer (PIF-494)", async () => {
		const observed: Array<{ text: string; source: string; origin: unknown; streamingBehavior: unknown }> = [];
		const { lineHandler, runtimeHost, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 250,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("input", (event) => {
						observed.push({
							text: event.text,
							source: event.source,
							origin: event.origin,
							streamingBehavior: event.streamingBehavior,
						});
						return { action: "continue" };
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "bad-origin", type: "prompt", message: "nope", origin: { kind: "bogus" } }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "bad-origin")).toEqual([
					expect.objectContaining({ success: false, error: expect.stringContaining("Invalid origin") }),
				]);
			});

			lineHandler(JSON.stringify({ id: "default-start", type: "prompt", message: "start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "default-start")).toEqual([
					expect.objectContaining({ success: true, data: { disposition: "started" } }),
				]);
			});

			lineHandler(
				JSON.stringify({
					id: "busy-default-steer",
					type: "prompt",
					message: "steer default",
					origin: { kind: "agent", name: "reviewer", extra: "ignored" },
				}),
			);
			lineHandler(
				JSON.stringify({
					id: "explicit-steer",
					type: "steer",
					message: "steer wire",
					origin: { kind: "automation", name: "cron" },
				}),
			);
			lineHandler(JSON.stringify({ id: "default-followup", type: "follow_up", message: "follow wire" }));

			await vi.waitFor(() => expect(observed).toHaveLength(4));
			expect(observed).toEqual([
				{ text: "start", source: "rpc", origin: { kind: "client" }, streamingBehavior: undefined },
				{
					text: "steer default",
					source: "rpc",
					origin: { kind: "agent", name: "reviewer" },
					streamingBehavior: "steer",
				},
				{
					text: "steer wire",
					source: "rpc",
					origin: { kind: "automation", name: "cron" },
					streamingBehavior: "steer",
				},
				{ text: "follow wire", source: "rpc", origin: { kind: "client" }, streamingBehavior: "followUp" },
			]);
			await vi.waitFor(() => expect(runtimeHost.session.isIdle).toBe(true));
		} finally {
			await cleanup();
		}
	});
});

describe("RPC extension shutdown requests", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		vi.restoreAllMocks();
	});

	// #11599: an async ctx.shutdown() while idle must not wait for another stdin command.
	it("shuts down an idle session when an extension requests shutdown asynchronously", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		let requestShutdown: (() => void) | undefined;
		const { cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
				},
			]),
		});

		try {
			await vi.waitFor(() => expect(requestShutdown).toBeDefined());
			expect(exitSpy).not.toHaveBeenCalled();
			requestShutdown!();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(exitSpy).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("writes the command response before shutting down for a shutdown requested by an extension command", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("quit-now", {
						handler: async (_args, ctx) => {
							ctx.shutdown();
							await sleep(10);
						},
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "q", type: "prompt", message: "/quit-now" }));
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(1));
			const types = parseOutputLines(rpcIo.outputLines).map((line) => (line.id === "q" ? "response" : line.type));
			expect(types.indexOf("response")).toBeGreaterThanOrEqual(0);
			expect(types.indexOf("response")).toBeLessThan(types.indexOf("exit"));
		} finally {
			await cleanup();
		}
	});

	it("waits for a command that arrives before an idle shutdown request is processed", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		let requestShutdown: (() => void) | undefined;
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
					pi.registerCommand("slow", {
						handler: async () => {
							await sleep(50);
						},
					});
				},
			]),
		});

		try {
			await vi.waitFor(() => expect(requestShutdown).toBeDefined());
			// The idle check is scheduled for the next tick; the command starts before it runs.
			requestShutdown!();
			lineHandler(JSON.stringify({ id: "s", type: "prompt", message: "/slow" }));
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(1));
			const types = parseOutputLines(rpcIo.outputLines).map((line) => (line.id === "s" ? "response" : line.type));
			expect(types.filter((type) => type === "response" || type === "exit")).toEqual(["response", "exit"]);
		} finally {
			await cleanup();
		}
	});
});

describe("RPC shutdown triggers", () => {
	// Earlier tests leave RPC instances listening (process.exit never runs). Detach every signal and
	// stdin "end" listener so emitted triggers reach only this test's instance, then restore them.
	const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];
	let savedSignalListeners: Array<[NodeJS.Signals, NodeJS.SignalsListener[]]> = [];
	let savedEndListeners: Array<() => void> = [];

	beforeEach(() => {
		savedSignalListeners = signals.map((signal) => [signal, process.listeners(signal)]);
		savedEndListeners = process.stdin.listeners("end") as Array<() => void>;
		for (const signal of signals) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("end");
	});

	afterEach(() => {
		for (const signal of signals) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("end");
		for (const [signal, listeners] of savedSignalListeners) {
			for (const listener of listeners) process.on(signal, listener);
		}
		for (const listener of savedEndListeners) process.stdin.on("end", listener);
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		vi.restoreAllMocks();
	});

	async function startWithSlowDispose(extensionsResult?: LoadExtensionsResult) {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		const started = await startRpcMode({ withAuth: false, responseDelayMs: 0, extensionsResult });
		let finishDispose = () => {};
		const disposeFinished = new Promise<void>((resolve) => {
			finishDispose = resolve;
		});
		vi.mocked(started.runtimeHost.dispose).mockImplementation(() => disposeFinished);
		return { ...started, exitSpy, finishDispose };
	}

	it.each([
		["EOF", 1],
		["SIGTERM", 143],
		["SIGHUP", 129],
	] as const)("reports a failed unlink and finishes RPC teardown on %s", async (trigger, code) => {
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		const kill = vi.mocked(killTrackedDetachedChildren).mockClear();
		const { runtimeHost, exitSpy, cleanup } = await startWithSlowDispose();
		const dispose = vi
			.mocked(runtimeHost.dispose)
			.mockRejectedValueOnce(
				new AggregateError([new Error("unlink /private/clip")], "Failed to remove temporary video files."),
			);
		try {
			if (trigger === "EOF") process.stdin.emit("end");
			else process.emit(trigger);
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(code));
			expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Failed to remove temporary video files."));
			expect(stderr.mock.calls.flat().join(" ")).not.toContain("/private/clip");
			expect(rpcIo.outputLines).toEqual([]);
			expect(process.stdin.pause).toHaveBeenCalled();
			expect(kill.mock.invocationCallOrder.at(-1)).toBeGreaterThan(dispose.mock.invocationCallOrder[0]);
		} finally {
			await cleanup();
		}
	});

	// fcatuhe's report on #11599: Paseo closes stdin and sends SIGTERM together.
	it("lets a shutdown started by stdin EOF finish when one SIGTERM follows", async () => {
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			// Without a listener, a real SIGTERM would kill the process mid-dispose.
			expect(process.listenerCount("SIGTERM")).toBe(1);
			process.emit("SIGTERM");
			await sleep(10);
			expect(exitSpy).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(exitSpy).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("lets a shutdown started by SIGTERM finish when stdin EOF follows", async () => {
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.emit("SIGTERM");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			process.stdin.emit("end");
			await sleep(10);
			expect(exitSpy).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(143));
			expect(exitSpy).toHaveBeenCalledTimes(1);
			expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	// On Windows, dispose() kills a running `bash` command with an asynchronous taskkill, which lost the
	// race with process.exit and left the command's processes running.
	it("kills tracked shell trees after dispose on stdin EOF", async () => {
		vi.mocked(killTrackedDetachedChildren).mockClear();
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			expect(killTrackedDetachedChildren).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(killTrackedDetachedChildren).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("exits at once on a repeated signal during shutdown", async () => {
		const { runtimeHost, exitSpy, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			process.emit("SIGTERM");
			process.emit("SIGTERM");
			expect(exitSpy).toHaveBeenCalledTimes(1);
			expect(exitSpy).toHaveBeenCalledWith(143);
		} finally {
			await cleanup();
		}
	});

	// A second ctx.shutdown() during cleanup is ignored: a repeated request cannot restart cleanup.
	it("lets a shutdown started by an extension request finish when the extension requests it again", async () => {
		let requestShutdown: (() => void) | undefined;
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose(
			await createTestExtensionsResult([
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
				},
			]),
		);
		try {
			requestShutdown!();
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			requestShutdown!();
			await sleep(10);
			expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
			expect(exitSpy).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(exitSpy).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("starts shutdown on SIGTERM while an extension request waits for its command", async () => {
		let commandStarted = false;
		let releaseCommand = () => {};
		const { lineHandler, runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose(
			await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("hold", {
						handler: async (_args, ctx) => {
							ctx.shutdown();
							commandStarted = true;
							await new Promise<void>((resolve) => {
								releaseCommand = resolve;
							});
						},
					});
				},
			]),
		);
		try {
			lineHandler(JSON.stringify({ id: "h", type: "prompt", message: "/hold" }));
			await vi.waitFor(() => expect(commandStarted).toBe(true));
			process.emit("SIGTERM");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));

			releaseCommand();
			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(143));
			expect(exitSpy).toHaveBeenCalledTimes(1);
		} finally {
			releaseCommand();
			await cleanup();
		}
	});
});
