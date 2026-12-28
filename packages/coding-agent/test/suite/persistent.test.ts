import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getCurrentTools,
	OPENAI_PERSISTENT_BUDGET_MS,
	OPENAI_PERSISTENT_REFRESH_MS,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { stream as streamOpenAIResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { Type } from "typebox";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type {
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ReplacedSessionContext,
} from "../../src/core/extensions/types.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import persistentExtension from "../../src/extensions/persistent/index.ts";
import { createHarness, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

const codex = getBuiltinModel("openai-codex", "gpt-6.3-astra");
const responses = getBuiltinModel("openai", "gpt-6.3-astra");
const harnesses: Harness[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireDefined<T>(value: T | undefined | null, label: string): T {
	if (value === undefined || value === null) {
		throw new Error(`expected ${label}`);
	}
	return value;
}

function readBodyString(body: BodyInit | null | undefined): string {
	if (typeof body !== "string") {
		throw new Error("expected string request body");
	}
	return body;
}

function expectAssistantErrorMessage(session: Harness["session"], pattern: RegExp): void {
	const last = session.messages.at(-1);
	if (last?.role !== "assistant") {
		throw new Error("expected last message to be assistant");
	}
	expect(last.errorMessage).toMatch(pattern);
}

async function setup(options?: HarnessOptions) {
	const h = await createHarness({
		extensionFactories: [persistentExtension],
		models: [{ id: "regular", reasoning: true }],
		...options,
	});
	harnesses.push(h);
	const { session } = h;
	const model = { ...codex, provider: h.getModel().provider };
	await session.setModel(model);
	session.setThinkingLevel("high");
	const requests: SimpleStreamOptions[] = [];
	const prompts: (string | null | undefined)[] = [];
	const clocks: boolean[] = [];
	session.agent.streamFunction = (requestModel, context, streamOptions) => {
		streamOptions?.preparePersistent?.(session.modelRuntime.usesChatGPTSignIn(requestModel), context);
		requests.push(streamOptions ?? {});
		clocks.push(getCurrentTools(context.messages).some((tool) => tool.name === "clock"));
		prompts.push(getCurrentSystemMessage(context.messages)?.sections?.persistent_mode);
		return session.modelRuntime.streamSimple(h.getModel(), context, streamOptions);
	};
	return { ...h, requests, prompts, clocks };
}

function hostedReply() {
	return {
		...fauxAssistantMessage("hosted"),
		provider: responses.provider,
		model: responses.id,
		api: responses.api,
		persistent: true,
		providerThinkingLevel: "persistent",
		persistentDeadline: { deadline: "2026-12-13T09:00:00Z", reason: "activated" as const },
	};
}

function completedResponse() {
	const event = { type: "response.completed", response: { id: "resp_1", status: "completed", output: [] } };
	return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	while (harnesses.length > 0) {
		harnesses.pop()?.cleanup();
	}
});

describe("per-session persistent mode", () => {
	it("rejects both stale SDK writes after an in-memory fork reuses its manager", async () => {
		const { session, sessionManager } = await setup();
		session.setPersistent(true);
		const entry = sessionManager.appendMessage(fauxAssistantMessage("saved"));
		await session.dispose();
		sessionManager.createBranchedSession(entry);
		const leaf = sessionManager.getLeafId();
		expect(() => session.queuePersistentDeadlineRenewal()).toThrow(/disposed/);
		expect(() => session.setPersistent(false)).toThrow(/disposed/);
		expect(sessionManager.getLeafId()).toBe(leaf);
		expect(sessionManager.getPersistent()).toBe(true);
	});

	it.each(["agent_start", "transformContext"])("keeps the clock, prompt and mode together at %s", async (hook) => {
		const h = await setup();
		const { session } = h;
		const toggle = () => session.setPersistent(!session.persistent);
		if (hook === "agent_start") {
			session.subscribe((event) => {
				if (event.type === "agent_start") {
					toggle();
				}
			});
		} else {
			session.agent.transformContext = async (messages) => {
				toggle();
				return messages;
			};
		}
		h.setResponses([fauxAssistantMessage("on"), fauxAssistantMessage("off")]);
		await session.prompt("on");
		await session.prompt("off");
		expect(h.requests.map((opts) => Boolean(opts.persistent))).toEqual([true, false]);
		expect(h.clocks).toEqual([true, false]);
		expect(h.prompts.map(Boolean)).toEqual([true, false]);
	});

	it("keeps the declared executors when a context hook clears the next loadout and enables the clock", async () => {
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "probe",
						label: "Probe",
						description: "Probe the request loadout",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ran" }], details: {} }),
					});
				},
			],
		});
		h.session.agent.transformContext = async (messages) => {
			h.session.setActiveToolsByName([]);
			h.session.setPersistent(true);
			return messages;
		};
		h.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}), fauxToolCall("clock", { action: "curr_time" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("run both");
		expect(h.clocks[0]).toBe(true);
		expect(getToolResult(h, "probe").content).toEqual([{ type: "text", text: "ran" }]);
		expect(getToolResult(h, "clock").isError).toBe(false);
		expect(h.session.getActiveToolNames()).not.toContain("probe");
	});

	it("commits agent_before_settle entries without continuing an expired request", async () => {
		const h = await setup({
			extensionFactories: [
				(pi) => {
					let delivered = false;
					pi.on("agent_before_settle", () => {
						if (delivered) {
							return;
						}
						delivered = true;
						return {
							entries: [
								{ type: "custom_message", customType: "deadline-notice", content: "finished", display: false },
							],
							continue: true,
						};
					});
				},
			],
		});
		await h.session.setModel({ ...responses, provider: h.getModel().provider });
		h.session.setPersistent(true);
		h.setResponses([
			{
				...fauxAssistantMessage("partial", { stopReason: "length" }),
				rawStopReason: "incomplete.reasoning_deadline_exceeded",
			},
		]);
		await h.session.prompt("start");
		expect(h.sessionManager.getBranch().at(-1)).toMatchObject({
			type: "custom_message",
			customType: "deadline-notice",
		});
		expect(h.requests).toHaveLength(1);
		expect(h.eventsOfType("agent_settled")).toHaveLength(1);
	});

	it("never applies a late switch to Astra to an already routed Gemini request", async () => {
		const h = await setup();
		const { session } = h;
		const astra = requireDefined(session.model, "session model");
		const gemini = getBuiltinModel("google", "gemini-4-carbon");
		await session.modelRuntime.setRuntimeApiKey("google", "test");
		await session.setModel(gemini);
		session.agent.transformContext = async (messages) => {
			await session.setModel(astra);
			session.setPersistent(true);
			return messages;
		};
		const dispatch = vi.spyOn(session.agent, "streamFunction");
		h.setResponses([fauxAssistantMessage("fixed"), fauxAssistantMessage("on")]);
		await session.prompt("first");
		await session.prompt("second");
		expect(dispatch.mock.calls.map(([model]) => model.id)).toEqual([gemini.id, astra.id]);
		expect(h.requests.map((r) => Boolean(r.persistent))).toEqual([false, true]);
		expect(h.clocks).toEqual([false, true]);
		expect(h.prompts.map(Boolean)).toEqual([false, true]);
	});

	it("restores a client clock after the last recorded declaration removed it", async () => {
		const h = await setup();
		h.setResponses([fauxAssistantMessage("on"), fauxAssistantMessage("off"), fauxAssistantMessage("on")]);
		h.session.setPersistent(true);
		await h.session.prompt("on");
		h.session.setPersistent(false);
		await h.session.prompt("off");
		h.session.setPersistent(true);
		const leaf = requireDefined(h.sessionManager.getLeafId(), "leaf id");
		await h.session.prompt("on again");
		await h.session.navigateTree(leaf);
		expect(h.session.getActiveToolNames()).toContain("clock");
		await h.session.dispose();
		const { session } = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			sessionManager: h.sessionManager,
			model: codex,
		});
		try {
			expect(session.persistent).toBe(true);
			expect(session.getActiveToolNames()).toContain("clock");
		} finally {
			await session.dispose();
		}
	});

	it("restores hosted mode on resume and tree navigation even after an unsupported selection", async () => {
		const h = await setup();
		const { session, sessionManager } = h;
		await session.modelRuntime.setRuntimeApiKey("openai", "sk-test");
		await session.setModel(responses);
		session.setPersistent(true);
		sessionManager.appendMessage(hostedReply());
		session.refreshContext();
		const oldLeaf = sessionManager.getLeafId();
		await expect(session.setModel({ ...responses, compat: { supportsPersistentMode: false } })).rejects.toThrow(
			/hosted/,
		);
		expect(session.model).toBe(responses);
		expect(sessionManager.getLeafId()).toBe(oldLeaf);
		await session.setModel(h.getModel());
		const target = sessionManager.appendMessage(fauxAssistantMessage("fixed"));
		session.refreshContext();
		expect(session.persistent).toBe(false);
		await session.setModel(responses);
		await session.navigateTree(target);
		expect(session.persistent).toBe(true);
		await session.dispose();
		const { session: resumed } = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model: responses,
			sessionManager,
		});
		try {
			expect(resumed.persistent).toBe(true);
		} finally {
			await resumed.dispose();
		}
	});

	it("retains the hosted marker while compaction keeps conversation but not across new_context", async () => {
		const { session, sessionManager } = await setup();
		await session.modelRuntime.setRuntimeApiKey("openai", "sk-test");
		await session.setModel(responses);
		session.setPersistent(true);
		sessionManager.appendMessage({ role: "system", content: "test", timestamp: 1 });
		sessionManager.appendMessage(hostedReply());
		const tail = sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 2 });
		sessionManager.appendCompaction("summary", tail, 100);
		session.refreshContext();
		expect(() => session.setPersistent(false)).toThrow(/\/new/);
		sessionManager.appendCompaction("clean", null, 100);
		session.refreshContext();
		expect(() => session.setPersistent(false)).not.toThrow();
	});

	it("clears a queued hosted renewal on retain-none compaction pointing to a custom boundary entry", () => {
		const cwd = mkdtempSync(join(tmpdir(), "persistent-renewal-"));
		try {
			const manager = SessionManager.create(cwd, cwd);
			manager.appendPersistentChange(true);
			manager.appendMessage({ role: "system", content: "test", timestamp: 1 });
			manager.appendMessage(hostedReply());
			const kept = manager.appendMessage({ role: "user", content: "continue", timestamp: 2 });
			manager.queuePersistentRenewal(responses);
			const renewalId = manager.pendingPersistentRenewalId(responses);
			expect(renewalId).toBeDefined();

			// Retaining conversation keeps the queued renewal both live and reopened from disk.
			const partial = manager.appendCompaction("partial", kept, 100);
			const sessionFile = requireDefined(manager.getSessionFile(), "session file");
			expect(manager.pendingPersistentRenewalId(responses)).toBe(renewalId);
			expect(SessionManager.open(sessionFile).pendingPersistentRenewalId(responses)).toBe(renewalId);

			// Queueing a renewal after partial compaction A and re-compacting with firstKeptEntryId = A
			// (no intervening conversation) still retains the projected conversation and keeps the renewal.
			manager.queuePersistentRenewal(responses);
			const postPartialRenewalId = manager.pendingPersistentRenewalId(responses);
			expect(postPartialRenewalId).toBeDefined();
			expect(postPartialRenewalId).not.toBe(renewalId);
			manager.appendCompaction("recompacted", partial, 100);
			expect(manager.pendingPersistentRenewalId(responses)).toBe(postPartialRenewalId);
			expect(SessionManager.open(sessionFile).pendingPersistentRenewalId(responses)).toBe(postPartialRenewalId);

			// A retain-none compaction pointing to a custom boundary entry clears the queued renewal
			// both live (incremental append) and after reopening from disk.
			const boundary = manager.appendCustomEntry("posthorse-boundary", { reset: true });
			manager.appendCompaction("clean", boundary, 100);
			expect(manager.pendingPersistentRenewalId(responses)).toBeUndefined();
			expect(SessionManager.open(sessionFile).pendingPersistentRenewalId(responses)).toBeUndefined();
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("does not refresh expiring OpenAI OAuth on startup or model selection", async () => {
		const h = await setup();
		const modelRuntime = h.session.modelRuntime;
		// Finish the harness provider registration before replacing its credentials.
		await modelRuntime.refresh({ providers: ["openai"], allowNetwork: false });
		await h.authStorage.modify("openai", async () => ({
			type: "oauth",
			access: "test-access",
			refresh: "test-refresh",
			expires: Date.now() + 60_000,
		}));
		const openaiProvider = requireDefined(modelRuntime.getProvider("openai"), "openai provider");
		const oauthAuth = requireDefined(openaiProvider.auth.oauth, "openai oauth auth");
		const refresh = vi
			.spyOn(oauthAuth, "refresh")
			.mockImplementation(async (credential) => ({ ...credential, expires: Date.now() + 3_600_000 }));
		const modify = vi.spyOn(h.authStorage, "modify");
		const { session } = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			modelRuntime,
			sessionManager: SessionManager.inMemory(h.tempDir),
			model: responses,
		});
		try {
			expect(session.persistent).toBe(false);
			expect(session.persistentProtocol).toBe("codex");
			expect(refresh).not.toHaveBeenCalled();
			await session.setModel(h.getModel());
			await session.setModel(responses);
			expect(session.persistentProtocol).toBe("codex");
			expect(refresh).not.toHaveBeenCalled();
			expect(modify).not.toHaveBeenCalled();
			session.agent.onPayload = () => {
				throw new Error("Captured before dispatch");
			};
			await session.prompt("start");
			expect(refresh).toHaveBeenCalledOnce();
		} finally {
			await session.dispose();
		}
	});

	it("does not run an OpenAI key command to select the model", async () => {
		const h = await setup({ modelsJson: { providers: { openai: { apiKey: "!echo sk-test" } } } });
		const openaiProvider = requireDefined(h.session.modelRuntime.getProvider("openai"), "openai provider");
		const apiKeyAuth = requireDefined(openaiProvider.auth.apiKey, "openai apiKey auth");
		const resolve = vi.spyOn(apiKeyAuth, "resolve");
		await h.session.setModel(responses);
		expect(resolve).not.toHaveBeenCalled();
	});

	it.each(["allowed", "excluded"] as const)(
		"resolves a command login on turn one through a stream wrapper with clock %s",
		async (clock) => {
			const h = await setup({ modelsJson: { providers: { openai: { apiKey: "!echo test-access-token" } } } });
			const modelRuntime = h.session.modelRuntime;
			const { session } = await createAgentSession({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				modelRuntime,
				sessionManager: SessionManager.inMemory(h.tempDir),
				model: responses,
				persistent: true,
				excludeTools: clock === "excluded" ? ["clock"] : [],
			});
			try {
				const consume = vi.spyOn(session.sessionManager, "consumePersistentRenewal");
				session.queuePersistentDeadlineRenewal();
				const openaiProvider = requireDefined(modelRuntime.getProvider("openai"), "openai provider");
				const dispatch = vi.spyOn(openaiProvider, "streamSimple");
				session.agent.streamFunction = (model, context, options) =>
					modelRuntime.streamSimple(model, context, options);
				const payload = vi.fn<(value: unknown, model: unknown) => void>(() => {
					throw new Error("Captured before dispatch");
				});
				session.agent.onPayload = payload;
				await session.prompt("start");
				const messages = dispatch.mock.calls[0][1].messages;
				const guidance = getCurrentSystemMessage(messages)?.sections?.persistent_mode;
				expect(guidance).toContain("Deadline:");
				expect(guidance?.includes("Use clock")).toBe(clock === "allowed");
				expect(getCurrentTools(messages).some((tool) => tool.name === "clock")).toBe(clock === "allowed");
				expect(
					payload.mock.calls.some(
						([body, model]) =>
							isRecord(body) &&
							isRecord(body.reasoning) &&
							body.reasoning.effort === "disabled" &&
							model !== null &&
							model !== undefined,
					),
				).toBe(true);
				expect(consume).toHaveBeenCalledOnce();
			} finally {
				await session.dispose();
			}
		},
	);

	async function runWrapperAuthScenario(apiKey: string, excluded: boolean) {
		const h = await setup({ excludedToolNames: excluded ? ["clock"] : [] });
		const { session, authStorage } = h;
		const runtime = session.modelRuntime;
		await runtime.refresh({ providers: ["openai"], allowNetwork: false });
		await authStorage.modify("openai", async () => ({
			type: "oauth",
			access: "expired",
			refresh: "invalid",
			expires: 0,
		}));
		const provider = requireDefined(runtime.getProvider("openai"), "openai provider");
		const oauthAuth = requireDefined(provider.auth.oauth, "openai oauth auth");
		const refresh = vi.spyOn(oauthAuth, "refresh").mockRejectedValue(new Error("broken login"));
		await session.setModel(responses);
		session.setPersistent(true);
		const dispatch = vi.spyOn(provider, "streamSimple");
		session.agent.streamFunction = (model, context, options) =>
			runtime.streamSimple(model, context, { ...options, apiKey });
		const payload = vi.fn<(value: unknown, model: unknown) => void>(() => {
			throw new Error("Captured before dispatch");
		});
		session.agent.onPayload = payload;
		await session.prompt("start");
		expect(refresh).not.toHaveBeenCalled();
		return { session, dispatch, payload };
	}

	it("rejects hosted wrapper auth when clock is excluded without refreshing broken ambient OAuth", async () => {
		const { session, dispatch } = await runWrapperAuthScenario("sk-wrapper", true);
		expectAssistantErrorMessage(session, /requires.*clock/);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("respects hosted wrapper auth without refreshing broken ambient OAuth", async () => {
		const { dispatch, payload } = await runWrapperAuthScenario("sk-wrapper", false);
		const messages = dispatch.mock.calls[0][1].messages;
		expect(getCurrentTools(messages).some((tool) => tool.name === "clock")).toBe(false);
		expect(Boolean(getCurrentSystemMessage(messages)?.sections?.persistent_mode)).toBe(false);
		expect(
			payload.mock.calls.some(
				([body, model]) =>
					isRecord(body) &&
					Array.isArray(body.tools) &&
					body.tools.some((tool) => isRecord(tool) && Object.keys(tool).length === 1 && tool.type === "clock") &&
					model !== null &&
					model !== undefined,
			),
		).toBe(true);
	});

	it.each([
		{ apiKey: "wrapper-access-token", excluded: false },
		{ apiKey: "wrapper-access-token", excluded: true },
	])("respects client wrapper auth without refreshing broken ambient OAuth: %o", async ({ apiKey, excluded }) => {
		const { dispatch, payload } = await runWrapperAuthScenario(apiKey, excluded);
		const messages = dispatch.mock.calls[0][1].messages;
		expect(getCurrentTools(messages).some((tool) => tool.name === "clock")).toBe(!excluded);
		expect(Boolean(getCurrentSystemMessage(messages)?.sections?.persistent_mode)).toBe(true);
		expect(
			payload.mock.calls.some(
				([body, model]) =>
					isRecord(body) &&
					isRecord(body.reasoning) &&
					body.reasoning.effort === "disabled" &&
					model !== null &&
					model !== undefined,
			),
		).toBe(true);
	});

	it.each(["simple", "responses"])(
		"validates excluded clocks with the effective credentials before direct pi-ai dispatch (%s)",
		async (api) => {
			const { session } = await setup({ excludedToolNames: ["clock"] });
			await session.modelRuntime.setRuntimeApiKey("openai", "sk-preview");
			await session.setModel(responses);
			session.setPersistent(true);
			const fetch = vi.fn<typeof globalThis.fetch>(async () => completedResponse());
			const stream = api === "simple" ? streamSimple : streamOpenAIResponses;
			let apiKey = "sk-direct";
			session.agent.streamFunction = (_, context, options) =>
				stream(responses, context, { ...options, apiKey, fetch, transport: "sse", serviceTier: undefined });
			await session.prompt("hosted");
			expect(fetch).not.toHaveBeenCalled();
			expectAssistantErrorMessage(session, /requires.*clock/);
			apiKey = "direct-access-token";
			await session.prompt("client");
			expect(fetch).toHaveBeenCalledOnce();
			expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop", providerThinkingLevel: "disabled" });
			const body = readBodyString(fetch.mock.calls[0][1]?.body);
			expect(body).toContain("Deadline:");
			expect(body).not.toContain("Use clock");
			const parsedBody: unknown = JSON.parse(body);
			if (!isRecord(parsedBody) || (parsedBody.tools !== undefined && !Array.isArray(parsedBody.tools))) {
				throw new Error("Expected request body object with optional tools array");
			}
			expect(parsedBody.tools ?? []).not.toContainEqual({ type: "clock" });
		},
	);

	it.each(["start", "done"])(
		"rejects an unprepared custom stream at %s without journaling a prompt correction after dispatch",
		async (firstEvent) => {
			const { session, sessionManager } = await setup();
			await session.modelRuntime.setRuntimeApiKey("openai", "test-access-token");
			await session.setModel(responses);
			let runSignal: AbortSignal | undefined;
			session.agent.transformContext = async (messages, signal) => {
				runSignal = signal;
				session.setPersistent(true);
				return messages;
			};
			const starts: string[] = [];
			session.subscribe((event) => {
				if (event.type === "message_start" && event.message.role === "assistant") {
					starts.push(event.message.stopReason);
				}
			});
			let sentAt = 0;
			let requestSignal: AbortSignal | undefined;
			session.agent.streamFunction = (model, context, options) => {
				requestSignal = options?.signal;
				expect(getCurrentSystemMessage(context.messages)?.sections?.persistent_mode).toBeFalsy();
				expect(getCurrentTools(context.messages).some((tool) => tool.name === "clock")).toBe(false);
				sentAt = sessionManager.getBranch().length;
				const stream = createAssistantMessageEventStream();
				const reply = {
					...fauxAssistantMessage("unsolicited"),
					provider: model.provider,
					api: model.api,
					model: model.id,
				};
				if (firstEvent === "start") {
					stream.push({ type: "start", partial: reply });
				} else {
					stream.push({ type: "done", reason: "stop", message: reply });
				}
				return stream;
			};
			await session.prompt("client");
			expect(sentAt).toBeGreaterThan(0);
			expect(
				sessionManager
					.getBranch()
					.slice(sentAt)
					.filter((entry) => entry.type === "message" && entry.message.role === "system"),
			).toHaveLength(0);
			expect(starts).toEqual(["error"]);
			expect(requestSignal?.aborted).toBe(true);
			expect(runSignal?.aborted).toBe(false);
			expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
			expectAssistantErrorMessage(session, /must call options\.preparePersistent/);
		},
	);

	async function runSecondRenewalScenario(mode: "direct" | "mock") {
		const { session, sessionManager } = await setup();
		await session.modelRuntime.setRuntimeApiKey("openai", "sk-preview");
		await session.setModel(responses);
		session.setPersistent(true);
		session.queuePersistentDeadlineRenewal();
		const renewals: boolean[] = [];
		const inFlight = () => {
			if (renewals.length === 1) {
				session.queuePersistentDeadlineRenewal();
			}
		};
		const sent: { input: { type?: string }[] }[] = [];
		const pending: (string | undefined)[] = [];
		session.agent.streamFunction = (_, context, options) => {
			renewals.push(Boolean(options?.renewPersistentDeadline));
			if (mode === "direct") {
				return streamSimple(responses, context, {
					...options,
					apiKey: "sk-direct",
					transport: "sse",
					fetch: async (_input, init) => {
						const parsed: unknown = JSON.parse(readBodyString(init?.body));
						if (!isRecord(parsed) || !Array.isArray(parsed.input)) {
							throw new Error("expected request input array");
						}
						const inputItems = parsed.input.map((item: unknown) => ({
							type: isRecord(item) && typeof item.type === "string" ? item.type : undefined,
						}));
						sent.push({ input: inputItems });
						pending.push(sessionManager.pendingPersistentRenewalId(responses));
						inFlight();
						return completedResponse();
					},
				});
			}
			// The mock queues a renewal while resolving credentials, before preparing the first request.
			inFlight();
			options?.preparePersistent?.(false, context);
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: hostedReply() });
			return stream;
		};
		await session.prompt("first");
		await session.prompt("second");
		await session.prompt("third");
		expect(renewals).toEqual([true, true, false]);
		expect(sessionManager.pendingPersistentRenewalId(responses)).toBeUndefined();
		return { renewals, sent, pending };
	}

	it("keeps a second renewal queued during a direct request before its first event", async () => {
		const { renewals, sent, pending } = await runSecondRenewalScenario("direct");
		expect(pending).toEqual([undefined, undefined, undefined]);
		expect(sent.map(({ input }) => input.at(-1)?.type === "configuration_update")).toEqual(renewals);
	});

	it("keeps a second renewal queued during a mock request before its first event", async () => {
		const { renewals } = await runSecondRenewalScenario("mock");
		expect(renewals).toEqual([true, true, false]);
	});

	it("adds the client clock executor and declaration independently of custom Persistent guidance", async () => {
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", ({ systemPromptOptions }) => {
						systemPromptOptions.sections.persistent_mode = "My own guidance";
					});
				},
			],
		});
		const { session } = h;
		const runtime = session.modelRuntime;
		await runtime.setRuntimeApiKey("openai", "sk-test");
		await session.setModel(responses);
		session.setPersistent(true);
		expect(session.persistentProtocol).toBe("responses");
		session.agent.getApiKey = () => "test-access-token";
		session.agent.streamFunction = (model, context, options) => runtime.streamSimple(model, context, options);
		const openaiProvider = requireDefined(runtime.getProvider("openai"), "openai provider");
		const dispatch = vi
			.spyOn(openaiProvider, "streamSimple")
			.mockImplementation((_model, context, options) => runtime.streamSimple(h.getModel(), context, options));
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("clock", { action: "curr_time" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("start");
		const messages = dispatch.mock.calls[0][1].messages;
		expect(getCurrentSystemMessage(messages)?.sections?.persistent_mode).toContain("My own guidance");
		expect(getCurrentTools(messages).map((tool) => tool.name)).toContain("clock");
		expect(getToolResult(h, "clock").isError).toBe(false);
	});

	async function runBeforeAgentStartLoadoutChange(change: "add" | "remove" | "override") {
		let hide = true;
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "proxy",
						label: "Proxy",
						description: "Hide the clock until called",
						parameters: Type.Object({}),
						prepareLoadout: () => ({ hiddenDeclarations: hide ? ["clock"] : [] }),
						execute: async () => {
							hide = false;
							return { content: [], details: {} };
						},
					});
					pi.on("before_agent_start", ({ systemPromptOptions }) => {
						systemPromptOptions.selectedTools = change === "remove" ? ["clock"] : ["proxy", "clock"];
						if (change === "override") {
							systemPromptOptions.sections.persistent_mode = "Custom guidance";
						}
					});
				},
			],
		});
		h.session.setActiveToolsByName(change === "remove" ? ["proxy"] : []);
		h.session.setPersistent(true);
		const done = fauxAssistantMessage("done");
		h.setResponses(
			change === "remove"
				? [done]
				: [fauxAssistantMessage(fauxToolCall("proxy", {}), { stopReason: "toolUse" }), done],
		);
		await h.session.prompt("start");
		expect(h.clocks).toEqual(change === "remove" ? [true] : [false, true]);
		return h;
	}

	it.each(["add", "remove"] as const)(
		"renders Persistent guidance after a before_agent_start loadout change: %s",
		async (change) => {
			const h = await runBeforeAgentStartLoadoutChange(change);
			expect(h.prompts.map((prompt) => prompt?.includes("Use clock"))).toEqual(h.clocks);
		},
	);

	it("renders Persistent guidance after a before_agent_start loadout change: override", async () => {
		const h = await runBeforeAgentStartLoadoutChange("override");
		for (const prompt of h.prompts) {
			expect(prompt).toContain("Custom guidance");
		}
	});

	it.each(["always", "when declared"])("keeps a clock hidden %s out of late client-clock requests", async (policy) => {
		const h = await setup();
		const modelRuntime = h.session.modelRuntime;
		await modelRuntime.setRuntimeApiKey("openai", "sk-test");
		const { session } = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			modelRuntime,
			sessionManager: SessionManager.inMemory(h.tempDir),
			model: responses,
			persistent: true,
			customTools: [
				{
					name: "proxy",
					label: "Proxy",
					description: "Expose other tools indirectly",
					parameters: Type.Object({}),
					prepareLoadout: ({ declared }) => ({
						hiddenDeclarations:
							policy === "always" || declared.some((tool) => tool.name === "clock") ? ["clock"] : [],
					}),
					execute: async () => ({ content: [], details: {} }),
				},
			],
		});
		try {
			expect(session.persistentProtocol).toBe("responses");
			session.agent.getApiKey = async () => "test-access-token";
			const openaiProvider = requireDefined(modelRuntime.getProvider("openai"), "openai provider");
			const dispatch = vi.spyOn(openaiProvider, "streamSimple");
			let snapshot: ReturnType<typeof session.getEffectiveSystemPromptOptions> | undefined;
			session.agent.onPayload = () => {
				snapshot = session.getEffectiveSystemPromptOptions();
				throw new Error("Captured before dispatch");
			};
			await session.prompt("start");
			expect(snapshot?.selectedTools).toContain("clock");
			expect(snapshot?.hiddenTools).toContain("clock");
			const messages = dispatch.mock.calls[0][1].messages;
			const sections = getCurrentSystemMessage(messages)?.sections;
			expect(sections?.persistent_mode).toContain("Deadline:");
			expect(sections?.persistent_mode).not.toContain("clock");
			expect(sections?.tools).not.toContain("clock");
			expect(getCurrentTools(messages).some((tool) => tool.name === "clock")).toBe(false);
		} finally {
			await session.dispose();
		}
	});

	it.each(["environment", "stored"] as const)(
		"uses the client deadline with a token from %s and an excluded clock",
		async (source) => {
			const h = await setup();
			vi.stubEnv("OPENAI_API_KEY", source === "environment" ? "test-access-token" : "sk-other");
			if (source === "stored") {
				await h.authStorage.modify("openai", async () => ({ type: "api_key", key: "test-access-token" }));
			}
			const { session } = await createAgentSession({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				modelRuntime: h.session.modelRuntime,
				sessionManager: SessionManager.inMemory(h.tempDir),
				model: responses,
				persistent: true,
				excludeTools: ["clock"],
			});
			try {
				session.queuePersistentDeadlineRenewal();
				expect(session.persistentProtocol).toBe("codex");
				expect(session.sessionManager.getBranch().at(-1)).toMatchObject({
					type: "custom",
					customType: "pi.persistent-budget",
				});
				const payload = vi.fn<(value: unknown, model: unknown) => void>(() => {
					throw new Error("Captured before dispatch");
				});
				session.agent.onPayload = payload;
				await session.prompt("start");
				expect(
					payload.mock.calls.some(
						([body, model]) =>
							isRecord(body) &&
							isRecord(body.reasoning) &&
							body.reasoning.effort === "disabled" &&
							model !== null &&
							model !== undefined,
					),
				).toBe(true);
				const prompt = getCurrentSystemMessage(session.messages)?.sections?.persistent_mode;
				expect(prompt).toContain("Deadline:");
				expect(prompt).not.toContain("Use clock");
				expect(getCurrentTools(session.messages).some((tool) => tool.name === "clock")).toBe(false);
			} finally {
				await session.dispose();
			}
		},
	);

	it.each(["provider", "request", "wrapper"] as const)(
		"uses the effective OpenAI URL and %s credential after context hooks",
		async (source) => {
			const h = await setup();
			const modelRuntime = h.session.modelRuntime;
			let baseUrl = "https://gateway.example/v1";
			const key = source === "provider" ? "test-access-token" : "sk-default";
			const openaiProvider = requireDefined(modelRuntime.getProvider("openai"), "openai provider");
			const apiKeyAuth = requireDefined(openaiProvider.auth.apiKey, "openai apiKey auth");
			const resolve = vi.spyOn(apiKeyAuth, "resolve").mockImplementation(async ({ credential }) => ({
				auth: { apiKey: credential?.key ?? key, baseUrl },
			}));
			const { session } = await createAgentSession({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				modelRuntime,
				sessionManager: SessionManager.inMemory(h.tempDir),
				model: responses,
				persistent: true,
			});
			try {
				expect(session.persistentProtocol).toBe("responses");
				session.queuePersistentDeadlineRenewal();
				if (source === "request") {
					session.agent.getApiKey = async () => "test-access-token";
				}
				if (source === "wrapper") {
					session.agent.streamFunction = (model, context, options) =>
						modelRuntime.streamSimple(model, context, { ...options, apiKey: "test-access-token" });
				}
				session.agent.transformContext = async (messages) => {
					baseUrl = responses.baseUrl;
					resolve.mockClear();
					return messages;
				};
				let protocol: typeof session.persistentProtocol | undefined;
				const payload = vi.fn<(value: unknown, model: unknown) => void>(() => {
					protocol = session.persistentProtocol;
					throw new Error("Captured before dispatch");
				});
				session.agent.onPayload = payload;
				await session.prompt("start");
				expect(resolve).toHaveBeenCalledTimes(1);
				expect(
					payload.mock.calls.some(
						([body, model]) =>
							isRecord(body) &&
							isRecord(body.reasoning) &&
							body.reasoning.effort === "disabled" &&
							isRecord(model) &&
							model.baseUrl === baseUrl,
					),
				).toBe(true);
				expect(protocol).toBe("codex");
				expect(session.persistentProtocol).toBe(source === "provider" ? "codex" : "responses");
				expect(session.sessionManager.consumePersistentRenewal(responses)).toBe(false);
				expect(getCurrentSystemMessage(session.messages)?.sections?.persistent_mode).toContain("Use clock");
				expect(getCurrentTools(session.messages).some((tool) => tool.name === "clock")).toBe(true);
			} finally {
				await session.dispose();
			}
		},
	);

	it("uses a client clock for runtime ChatGPT access tokens and refreshes the protocol before the next turn", async () => {
		const h = await setup();
		const { session } = h;
		await session.modelRuntime.setRuntimeApiKey("openai", "test-access-token");
		await session.setModel(responses);
		session.setPersistent(true);
		expect(session.persistentProtocol).toBe("codex");
		expect(session.getActiveToolNames()).toContain("clock");
		await session.modelRuntime.setRuntimeApiKey("openai", "sk-test");
		expect(session.persistentProtocol).toBe("responses");
		h.setResponses([fauxAssistantMessage("fresh")]);
		await session.prompt("first");
		expect(h.clocks).toEqual([false]);
		expect(h.prompts.map(Boolean)).toEqual([false]);
	});

	it("activates the client clock when the first fixed in-flight response starts a tool continuation", async () => {
		const h = await setup();
		const { session } = h;
		await session.modelRuntime.setRuntimeApiKey("openai", "sk-test");
		await session.setModel(responses);
		const stream = session.agent.streamFunction;
		let dispatched = false;
		session.agent.streamFunction = (model, context, options) => {
			if (dispatched) {
				return stream(model, context, options);
			}
			dispatched = true;
			session.setPersistent(true);
			const first = createAssistantMessageEventStream();
			first.push({
				type: "done",
				reason: "toolUse",
				message: {
					...fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
					provider: model.provider,
					model: model.id,
					api: model.api,
				},
			});
			return first;
		};
		h.setResponses([fauxAssistantMessage("continued")]);
		await session.prompt("first");
		expect(h.requests[0]?.persistent).toBe(true);
		expect(h.prompts[0]).toContain("Use clock");
		expect(h.clocks).toEqual([true]);
	});

	it.each([{ excludedToolNames: ["clock", "background_command"] }, { allowedToolNames: [] }])(
		"respects tool restrictions in the request and guidance: %o",
		async (options) => {
			const h = await setup(options);
			h.session.setPersistent(true);
			h.setResponses([fauxAssistantMessage("client")]);
			await h.session.prompt("first");
			expect(h.prompts[0]).toContain("Deadline:");
			expect(h.prompts[0]).not.toMatch(/clock|background_command/);
			expect(h.clocks[0]).toBe(false);
			await h.session.setModel({ ...responses, provider: h.getModel().provider });
			await h.session.prompt("hosted");
			expect(h.session.messages.at(-1)).toMatchObject({ stopReason: "error" });
			expectAssistantErrorMessage(h.session, /requires.*clock/);
			expect(h.requests).toHaveLength(1);
		},
	);

	it("binds a pending hosted renewal to its branch and restores it once after a working-session save", async () => {
		const h = await setup();
		const { session, sessionManager } = h;
		await session.modelRuntime.setRuntimeApiKey("openai", "sk-test");
		await session.setModel(responses);
		session.setPersistent(true);
		const target = sessionManager.appendMessage(hostedReply());
		session.refreshContext();
		session.queuePersistentDeadlineRenewal();
		await session.navigateTree(target);
		h.setResponses([fauxAssistantMessage("branch"), fauxAssistantMessage("renewed"), fauxAssistantMessage("next")]);
		await session.prompt("branch");
		expect(h.requests[0].renewPersistentDeadline).not.toBe(true);
		await session.dispose();
		const opts = { cwd: h.tempDir, agentDir: h.tempDir, modelRuntime: session.modelRuntime };
		const { session: original } = await createAgentSession({
			...opts,
			model: responses,
			persistent: true,
			sessionManager: SessionManager.inMemory(h.tempDir),
		});
		original.queuePersistentDeadlineRenewal();
		const hold = await original.acquireWorkingSession();
		await hold.release();
		await original.dispose();
		const { session: restored } = await createAgentSession({
			modelRuntime: opts.modelRuntime,
			workingSession: hold.state,
		});
		try {
			restored.agent.streamFunction = session.agent.streamFunction;
			await restored.prompt("after restore");
			expect(restored.sessionManager.getBranch().at(-1)).toMatchObject({
				type: "message",
				message: { role: "assistant" },
			});
			await restored.prompt("next");
			expect(h.requests.slice(1).map((r) => Boolean(r.renewPersistentDeadline))).toEqual([true, false]);
		} finally {
			await restored.dispose();
		}
	});

	it("exposes isolated effective prompt snapshots on each tool continuation without changing the base", async () => {
		let hide = false;
		const h = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.sections.probe = "run only";
						return { systemPrompt: "forced" };
					});
					pi.registerTool({
						name: "probe",
						label: "Probe",
						description: "Update the next loadout",
						parameters: Type.Object({}),
						prepareLoadout: () => ({ hiddenDeclarations: hide ? ["read"] : [] }),
						execute: async () => {
							hide = true;
							h.session.setPersistent(true);
							return { content: [{ type: "text", text: "done" }], details: {} };
						},
					});
				},
			],
		});
		const ctx = h.session.extensionRunner.createContext();
		const command = h.session.extensionRunner.createCommandContext();
		const runs: ReturnType<typeof h.session.getEffectiveSystemPromptOptions>[] = [];
		const base: typeof runs = [];
		h.session.subscribe((event) => {
			if (event.type !== "message_start" || event.message.role !== "assistant") {
				return;
			}
			runs.push(requireDefined(ctx.getEffectiveSystemPromptOptions?.(), "effective system prompt options"));
			const copy = requireDefined(ctx.getEffectiveSystemPromptOptions?.(), "effective system prompt options copy");
			requireDefined(copy.sections, "copy.sections").probe = "mutated";
			requireDefined(copy.hiddenTools, "copy.hiddenTools").push("probe");
			base.push(command.getSystemPromptOptions());
		});
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("probe", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("start");
		expect(runs).toHaveLength(2);
		for (const run of runs) {
			expect(run).toMatchObject({ forceSystemPrompt: "forced", sections: { probe: "run only" } });
		}
		expect(runs[0].sections?.persistent_mode).toBeUndefined();
		expect(runs[0].hiddenTools).not.toContain("read");
		expect(runs[1].sections?.persistent_mode).toContain("Deadline:");
		expect(runs[1].selectedTools).toContain("clock");
		expect(runs[1].hiddenTools).toContain("read");
		expect(runs[1].hiddenTools).not.toContain("probe");
		for (const options of base) {
			expect(options.forceSystemPrompt).toBeUndefined();
			expect(options.sections?.probe).toBeUndefined();
		}
		const snapshot = h.session.getEffectiveSystemPromptOptions();
		requireDefined(snapshot.selectedTools, "snapshot.selectedTools").length = 0;
		requireDefined(snapshot.sections, "snapshot.sections").probe = "mutated";
		expect(ctx.getEffectiveSystemPromptOptions?.().selectedTools).toContain("probe");
		expect(ctx.getEffectiveSystemPromptOptions?.().sections?.probe).toBeUndefined();
		expect(command.getSystemPromptOptions().forceSystemPrompt).toBeUndefined();
	});

	it("allows cross-host fixtures to omit Persistent while the runner supplies it", async () => {
		const { session } = await setup();
		const runner = session.extensionRunner;
		const context = runner.createContext();
		const tool = runner.createToolContext("test", undefined);
		const command = runner.createCommandContext();
		const replacement = session.createReplacedSessionContext();
		expectTypeOf(context).toEqualTypeOf<ExtensionContext>();
		expectTypeOf(tool).toEqualTypeOf<ExtensionToolContext>();
		expectTypeOf(command).toEqualTypeOf<ExtensionCommandContext>();
		expectTypeOf<ReturnType<typeof runner.createReplacedSessionContext>>().toEqualTypeOf<ReplacedSessionContext>();
		expectTypeOf(replacement).toEqualTypeOf<ReplacedSessionContext>();

		type State = "persistent" | "persistentProtocol" | "getEffectiveSystemPromptOptions";
		expectTypeOf<Omit<ExtensionContext, State>>().toExtend<ExtensionContext>();
		expectTypeOf<
			Omit<ExtensionCommandContext, State | "setPersistent" | "queuePersistentDeadlineRenewal">
		>().toExtend<ExtensionCommandContext>();

		type Handoff = ((ctx: ReplacedSessionContext) => Promise<void>) | undefined;
		type NewOptions = NonNullable<Parameters<AgentSessionRuntime["newSession"]>[0]>;
		type ForkOptions = NonNullable<Parameters<AgentSessionRuntime["fork"]>[1]>;
		type SwitchOptions = NonNullable<Parameters<AgentSessionRuntime["switchSession"]>[1]>;
		expectTypeOf<NewOptions["withSession"]>().toEqualTypeOf<Handoff>();
		expectTypeOf<ForkOptions["withSession"]>().toEqualTypeOf<Handoff>();
		expectTypeOf<SwitchOptions["withSession"]>().toEqualTypeOf<Handoff>();

		for (const ctx of [context, tool, command, replacement]) {
			expect(ctx.persistent).toBe(false);
			expect(ctx.persistentProtocol).toBe("codex");
		}
		for (const ctx of [command, replacement]) {
			const record: unknown = ctx;
			if (!isRecord(record)) {
				throw new Error("expected context record");
			}
			expect(record.setPersistent).toBeTypeOf("function");
			expect(record.queuePersistentDeadlineRenewal).toBeTypeOf("function");
		}
	});

	it("toggles the command without affecting other sessions, settings or the saved effort", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const a = await setup();
		const b = await setup();
		const settings = structuredClone(a.settingsManager.getSettings());
		const { session } = a;
		const ctx = session.extensionRunner.createContext();
		const clock = () => session.getAllTools().find((tool) => tool.name === "clock")?.exposure;
		expect(clock()).toBe("hidden");
		await session.prompt("/persistent");
		expect(log).toHaveBeenCalledWith("Persistent mode: on (this session only)");
		expect(ctx.persistent).toBe(true);
		expect(clock()).toBe("direct");
		expect(b.session.persistent).toBe(false);
		expect(b.session.getActiveToolNames()).not.toContain("clock");
		await session.prompt("/persistent status");
		expect(log).toHaveBeenCalledWith(expect.stringMatching(/on \(codex\).*elapsed.*UTC deadline: .*Z/));
		a.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("fixed")]);
		await session.prompt("test");
		expect(a.requests[0].reasoning).toBeUndefined();
		expect(a.requests[0].persistent).toBe(true);
		expect(session.messages.at(-1)).toMatchObject({ persistent: true });
		session.setThinkingLevel("medium");
		await session.prompt("/persistent off");
		expect(ctx.persistent).toBe(false);
		expect(clock()).toBe("hidden");
		expect(session.getActiveToolNames()).not.toContain("clock");
		await session.prompt("test fixed");
		expect(a.requests[1].reasoning).toBe("medium");
		session.setPersistent(true);
		await session.setModel(a.getModel());
		expect(session.persistentRequested).toBe(false);
		expect(session.thinkingLevel).toBe("medium");
		expect(() => session.setPersistent(true)).toThrow(/does not support/);
		expect(a.settingsManager.getSettings()).toEqual(settings);
	});

	it("applies the destination thinking preference and clamps it when leaving persistent mode", async () => {
		const h = await setup();
		const { session, settingsManager } = h;
		const destination = h.getModel();
		const astra = requireDefined(session.model, "session model");
		settingsManager.setModelThinkingLevel(destination.provider, destination.id, "low");
		session.setPersistent(true);
		await session.setModel(destination);
		expect(session.persistentRequested).toBe(false);
		expect(session.thinkingLevel).toBe("low");

		await session.setModel(astra);
		session.setThinkingLevel("high");
		session.setPersistent(true);
		await session.setModel({ ...destination, reasoning: false });
		expect(session.thinkingLevel).toBe("off");

		await session.setModel(astra);
		session.setThinkingLevel("high");
		session.setPersistent(true);
		session.setScopedModels([{ model: destination, thinkingLevel: "medium" }]);
		await session.cycleModel();
		expect(session.persistent).toBe(false);
		expect(session.thinkingLevel).toBe("medium");
	});

	it("wakes a 12-hour clock sleep for steering only, then lets follow-ups wait until the run would stop", async () => {
		const h = await setup();
		const { session } = h;
		session.setPersistent(true);
		const clock = session.state.tools.find((tool) => tool.name === "clock");
		expect(clock?.parameters).toMatchObject({ properties: { seconds: { maximum: 43_200 } } });
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("clock", { action: "sleep", seconds: 43_200 }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("clock", { action: "sleep", seconds: 0 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("steering handled"),
			fauxAssistantMessage("follow-up handled"),
		]);
		const run = session.prompt("wait");
		try {
			await vi.waitFor(() => expect(h.eventsOfType("tool_execution_start")).toHaveLength(1));
			expect(session.agent.hasPendingPersistentRequest).toBe(false);
			await session.followUp("after the run");
			// Let an incorrectly interrupted timer settle before steering.
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			expect(h.eventsOfType("tool_execution_end")).toHaveLength(0);
			await session.steer("change direction");
			await vi.waitFor(() => expect(h.eventsOfType("tool_execution_end")).toHaveLength(2));
			await run;
			const [firstEnd, secondEnd] = h.eventsOfType("tool_execution_end");
			const firstResult: unknown = firstEnd.result;
			expect(firstEnd.isError).toBe(false);
			if (!isRecord(firstResult) || !Array.isArray(firstResult.content)) {
				throw new Error("expected first tool result content");
			}
			expect(firstResult.content).toHaveLength(1);
			const firstText: unknown = firstResult.content[0];
			if (!isRecord(firstText) || firstText.type !== "text" || typeof firstText.text !== "string") {
				throw new Error("expected text result");
			}
			expect(firstText.text).toMatch(/Z \(woke early: new input queued\)$/);
			const secondResult: unknown = secondEnd.result;
			expect(secondEnd.isError).toBe(false);
			if (!isRecord(secondResult) || !Array.isArray(secondResult.content)) {
				throw new Error("expected second tool result content");
			}
			expect(secondResult.content).toHaveLength(1);
			const secondText: unknown = secondResult.content[0];
			if (!isRecord(secondText) || secondText.type !== "text" || typeof secondText.text !== "string") {
				throw new Error("expected text result");
			}
			expect(secondText.text).toMatch(/Z$/);
			expect(session.getLastAssistantText()).toBe("follow-up handled");
			expect(h.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: false }]);
		} finally {
			if (session.isStreaming) {
				await session.abort();
			}
		}
	});

	it("keeps client prompt bytes stable until refresh and cancels an in-flight sleep", async () => {
		const h = await setup();
		const { session } = h;
		const time = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		session.setPersistent(true);
		const clock = requireDefined(
			session.state.tools.find((tool) => tool.name === "clock"),
			"clock tool",
		);
		const controller = new AbortController();
		const sleeping = clock.execute("id", { action: "sleep", seconds: 43_200 }, controller.signal);
		controller.abort();
		await expect(sleeping).rejects.toMatchObject({ name: "AbortError" });
		const nowResult = await clock.execute("now", { action: "curr_time" });
		expect(nowResult.content).toHaveLength(1);
		const nowPart = nowResult.content[0];
		if (nowPart.type !== "text") {
			throw new Error("expected text content from clock");
		}
		expect(nowPart.text).toMatch(/Z$/);
		h.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
		await session.prompt("first");
		const first = h.prompts.at(-1);
		expect(first).toContain("<persistent_mode>");
		expect(first).toContain(new Date(Date.now() + OPENAI_PERSISTENT_BUDGET_MS).toISOString());
		time.mockReturnValue(Date.now() + OPENAI_PERSISTENT_REFRESH_MS - 1);
		await session.prompt("second");
		expect(h.prompts.at(-1)).toBe(first);
		time.mockReturnValue(Date.now() + 1);
		await session.prompt("third");
		expect(h.prompts.at(-1)).toContain(new Date(Date.now() + OPENAI_PERSISTENT_BUDGET_MS).toISOString());
		expect(h.prompts.at(-1)).not.toBe(first);
		time.mockReturnValue(Date.now() + 1000);
		session.queuePersistentDeadlineRenewal();
		await session.prompt("fourth");
		expect(h.prompts.at(-1)).toContain(new Date(Date.now() + OPENAI_PERSISTENT_BUDGET_MS).toISOString());
		expect(
			h.sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === "pi.persistent-budget"),
		).toHaveLength(3);
	});

	it("keeps the dispatched request locked across credential and model changes until its deadline is in history", async () => {
		const h = await setup();
		const { session, sessionManager, authStorage } = h;
		const model = responses;
		await authStorage.modify(model.provider, async () => ({
			type: "oauth",
			access: "test-access",
			refresh: "test-refresh",
			expires: Date.now() + 3_600_000,
		}));
		await session.modelRuntime.setRuntimeApiKey(model.provider, "sk-test");
		await session.setModel(model);
		session.setPersistent(true);
		session.setPersistent(false);
		expect(session.persistent).toBe(false);
		session.setPersistent(true);

		const dispatched = Promise.withResolvers<undefined>();
		const stream = createAssistantMessageEventStream();
		session.agent.streamFunction = (_, context, options) => {
			options?.preparePersistent?.(false, context);
			dispatched.resolve(undefined);
			return stream;
		};
		const run = session.prompt("start");
		await dispatched.promise;
		try {
			// No first stream event yet. A model switch must not implicitly journal "off" either.
			const leaf = sessionManager.getLeafId();
			expect(session.isStreaming).toBe(true);
			expect(session.persistentProtocol).toBe("responses");
			await session.modelRuntime.removeRuntimeApiKey(model.provider);
			expect(session.modelRuntime.isUsingOAuth(model.provider)).toBe(true);
			expect(() => session.setPersistent(false)).toThrow(/Wait for the active persistent turn/);
			await expect(session.setModel(h.getModel())).rejects.toThrow(/Wait for the active persistent turn/);
			expect(session.model).toBe(model);
			expect(session.persistent).toBe(true);
			expect(sessionManager.getLeafId()).toBe(leaf);
			await session.setModel({ ...codex, provider: h.getModel().provider });
			expect(() => session.setPersistent(false)).toThrow(/Wait for the active persistent turn/);
			await session.setModel(model);
		} finally {
			stream.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage("done"),
					api: model.api,
					provider: model.provider,
					model: model.id,
					persistentDeadline: { deadline: "2026-12-13T09:00:00Z", reason: "activated" },
				},
			});
			await run;
		}
		expect(session.isStreaming).toBe(false);
		expect(() => session.setPersistent(false)).toThrow(/\/new/);
		expect(sessionManager.getPersistent()).toBe(true);
		expect(() => session.queuePersistentDeadlineRenewal()).not.toThrow();
	});

	it("allows off during request preparation before persistent options are sampled", async () => {
		const h = await setup();
		const { session } = h;
		await session.setModel({ ...responses, provider: h.getModel().provider });
		session.setPersistent(true);
		session.agent.transformContext = async (messages) => {
			session.setPersistent(false);
			return messages;
		};
		h.setResponses([fauxAssistantMessage("fixed")]);
		await session.prompt("start");
		expect(session.persistent).toBe(false);
		expect(h.requests[0].persistent).not.toBe(true);
		expect(h.requests[0].reasoning).toBe("high");
	});

	it("does not expose the client tool on a hosted window, renews once and refuses to drop the server clock", async () => {
		const h = await setup();
		const { session, sessionManager } = h;
		const model = { ...responses, provider: h.getModel().provider };
		await session.setModel(model);
		session.setPersistent(true);
		expect(session.getActiveToolNames()).not.toContain("clock");
		session.queuePersistentDeadlineRenewal();
		h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("next")]);
		await session.prompt("first");
		await session.prompt("next");
		expect(h.requests.map((request) => Boolean(request.renewPersistentDeadline))).toEqual([true, false]);
		sessionManager.appendMessage({
			...fauxAssistantMessage("reply"),
			api: model.api,
			provider: model.provider,
			model: model.id,
			persistentDeadline: { deadline: "2026-12-13T09:00:00Z", reason: "turn_start" },
		});
		session.refreshContext();
		expect(() => session.setPersistent(false)).toThrow(/\/new/);
		expect(session.persistent).toBe(true);
		const warning = vi.spyOn(console, "error").mockImplementation(() => undefined);
		await session.prompt("/persistent off");
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("/new"));
	});

	it("restores the selected branch, journal, fork and managed snapshot, but starts new sessions off", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "persistent-"));
		const manager = SessionManager.create(cwd, cwd);
		const options = { cwd, agentDir: cwd, model: codex, thinkingLevel: "high" as const };
		const sessions = [];
		try {
			expect(parseArgs(["--persistent"]).persistent).toBe(true);
			const { session } = await createAgentSession({ ...options, sessionManager: manager, persistent: true });
			sessions.push(session);
			expect(session.getActiveToolNames()).toContain("clock");
			const leaf = manager.appendMessage({
				...fauxAssistantMessage("saved"),
				api: codex.api,
				provider: codex.provider,
				model: codex.id,
			});
			session.refreshContext();
			const file = requireDefined(manager.getSessionFile(), "session file");
			const fork = SessionManager.forkFrom(file, cwd, cwd);
			expect(fork.getPersistent()).toBe(true);
			const resumed = await createAgentSession({ ...options, sessionManager: SessionManager.open(file) });
			sessions.push(resumed.session);
			expect(resumed.session.persistent).toBe(true);
			const fixed = await createAgentSession({ ...options, sessionManager: fork, persistent: false });
			sessions.push(fixed.session);
			expect(fixed.session.persistent).toBe(false);
			const hold = await session.acquireWorkingSession();
			await hold.release();
			expect(hold.state.persistent).toBe(true);
			const restored = await createAgentSession({ workingSession: hold.state, modelRuntime: session.modelRuntime });
			sessions.push(restored.session);
			expect(restored.session.persistent).toBe(true);
			session.setPersistent(false);
			manager.branch(leaf);
			session.refreshContext();
			expect(session.persistent).toBe(true);
			const fresh = await createAgentSession({ ...options, sessionManager: SessionManager.inMemory(cwd) });
			sessions.push(fresh.session);
			expect(fresh.session.persistent).toBe(false);
			expect(existsSync(join(cwd, "settings.json"))).toBe(false);
		} finally {
			for (const session of sessions) {
				await session.dispose();
			}
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
