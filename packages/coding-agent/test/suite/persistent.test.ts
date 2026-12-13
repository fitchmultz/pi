import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	OPENAI_PERSISTENT_BUDGET_MS,
	OPENAI_PERSISTENT_REFRESH_MS,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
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
import { createHarness, type Harness } from "./harness.ts";

const codex = getModel("openai-codex", "gpt-6.3-astra");
const responses = getModel("openai", "gpt-6.3-astra");
const harnesses: Harness[] = [];

async function setup() {
	const h = await createHarness({
		extensionFactories: [persistentExtension],
		models: [{ id: "regular", reasoning: true }],
	});
	harnesses.push(h);
	const { session } = h;
	const model = { ...codex, provider: h.getModel().provider };
	await session.setModel(model);
	session.setThinkingLevel("high");
	const requests: SimpleStreamOptions[] = [];
	const prompts: (string | null | undefined)[] = [];
	session.agent.streamFunction = (_, context, options) => {
		requests.push(options ?? {});
		prompts.push(getCurrentSystemMessage(context.messages)?.sections?.persistent_mode);
		return session.modelRuntime.streamSimple(h.getModel(), context, options);
	};
	return { ...h, requests, prompts };
}

afterEach(() => {
	vi.restoreAllMocks();
	while (harnesses.length) harnesses.pop()?.cleanup();
});

describe("per-session persistent mode", () => {
	it("allows cross-host fixtures to omit Persistent while the runner supplies it", async () => {
		const { session } = await setup();
		const runner = session.extensionRunner;
		const tool = runner.createToolContext("test", undefined);
		const command = runner.createCommandContext();
		const replacement = session.createReplacedSessionContext();
		expectTypeOf(replacement).toEqualTypeOf<ReplacedSessionContext>();
		type Handoff = ((ctx: ReplacedSessionContext) => Promise<void>) | undefined;
		type NewOptions = NonNullable<Parameters<AgentSessionRuntime["newSession"]>[0]>;
		type ForkOptions = NonNullable<Parameters<AgentSessionRuntime["fork"]>[1]>;
		type SwitchOptions = NonNullable<Parameters<AgentSessionRuntime["switchSession"]>[1]>;
		expectTypeOf<NewOptions["withSession"]>().toEqualTypeOf<Handoff>();
		expectTypeOf<ForkOptions["withSession"]>().toEqualTypeOf<Handoff>();
		expectTypeOf<SwitchOptions["withSession"]>().toEqualTypeOf<Handoff>();

		const context = runner.createContext();
		for (const ctx of [context, tool, command, replacement]) {
			expect(ctx.persistent).toBe(false);
			expect(ctx.persistentProtocol).toBe("codex");
		}
		for (const ctx of [command, replacement]) {
			expect(ctx.setPersistent).toBeTypeOf("function");
			expect(ctx.queuePersistentDeadlineRenewal).toBeTypeOf("function");
		}

		const { persistent: _persistent, persistentProtocol: _protocol, ...base } = context;
		const toolFixture: ExtensionToolContext = {
			...base,
			tools: tool.tools,
			executeTool: tool.executeTool,
			runInBackground: tool.runInBackground,
		};
		const commandFixture: ExtensionCommandContext = {
			...base,
			getSystemPromptOptions: command.getSystemPromptOptions,
			waitForIdle: command.waitForIdle,
			newSession: command.newSession,
			fork: command.fork,
			navigateTree: command.navigateTree,
			switchSession: command.switchSession,
			reload: command.reload,
		};
		vi.spyOn(runner, "createContext").mockImplementation((): ExtensionContext => base);
		vi.spyOn(runner, "createToolContext").mockImplementation((): ExtensionToolContext => toolFixture);
		vi.spyOn(runner, "createCommandContext").mockImplementation((): ExtensionCommandContext => commandFixture);
		vi.spyOn(runner, "createReplacedSessionContext").mockImplementation(
			(actions): ReplacedSessionContext => ({ ...commandFixture, ...actions }),
		);
		expect(runner.createContext()).not.toHaveProperty("persistent");
		expect(runner.createToolContext("test", undefined)).not.toHaveProperty("persistent");
		expect(runner.createCommandContext()).not.toHaveProperty("setPersistent");
		expect(session.createReplacedSessionContext()).not.toHaveProperty("setPersistent");
	});

	it("toggles the command without affecting other sessions, settings or the saved effort", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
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
		const { session, getModel, settingsManager } = await setup();
		const destination = getModel();
		const astra = session.model!;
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
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(h.eventsOfType("tool_execution_end")).toHaveLength(0);
			await session.steer("change direction");
			await vi.waitFor(() => expect(h.eventsOfType("tool_execution_end")).toHaveLength(2));
			await run;
			expect(h.eventsOfType("tool_execution_end")[0]).toMatchObject({
				isError: false,
				result: { content: [{ type: "text", text: expect.stringMatching(/Z \(woke early: new input queued\)$/) }] },
			});
			expect(h.eventsOfType("tool_execution_end")[1]).toMatchObject({
				isError: false,
				result: { content: [{ type: "text", text: expect.stringMatching(/Z$/) }] },
			});
			expect(session.getLastAssistantText()).toBe("follow-up handled");
			expect(h.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: false }]);
		} finally {
			if (session.isStreaming) await session.abort();
		}
	});

	it("keeps client prompt bytes stable until refresh and cancels an in-flight sleep", async () => {
		const h = await setup();
		const { session } = h;
		const time = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		session.setPersistent(true);
		const clock = session.state.tools.find((tool) => tool.name === "clock")!;
		const controller = new AbortController();
		const sleeping = clock.execute("id", { action: "sleep", seconds: 43_200 }, controller.signal);
		controller.abort();
		await expect(sleeping).rejects.toMatchObject({ name: "AbortError" });
		expect(await clock.execute("now", { action: "curr_time" })).toMatchObject({
			content: [{ text: expect.stringMatching(/Z$/) }],
		});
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
		const { session, sessionManager, getModel, authStorage } = await setup();
		const model = responses;
		await authStorage.modify(model.provider, async () => ({
			type: "oauth",
			access: "test-access",
			refresh: "test-refresh",
			expires: Date.now() + 3_600_000,
		}));
		await session.modelRuntime.setRuntimeApiKey(model.provider, "test-key");
		await session.setModel(model);
		session.setPersistent(true);
		session.setPersistent(false);
		expect(session.persistent).toBe(false);
		session.setPersistent(true);

		const dispatched = Promise.withResolvers<void>();
		const stream = createAssistantMessageEventStream();
		session.agent.streamFunction = () => {
			dispatched.resolve();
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
			await expect(session.setModel(getModel())).rejects.toThrow(/Wait for the active persistent turn/);
			expect(session.model).toBe(model);
			expect(session.persistent).toBe(true);
			expect(sessionManager.getLeafId()).toBe(leaf);
			await session.setModel({ ...codex, provider: getModel().provider });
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
		expect(() => session.setPersistent(false)).toThrow(/\/compact/);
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
		expect(h.requests.map((request) => !!request.renewPersistentDeadline)).toEqual([true, false]);
		sessionManager.appendMessage({
			...fauxAssistantMessage("reply"),
			api: model.api,
			provider: model.provider,
			model: model.id,
			persistentDeadline: { deadline: "2026-12-13T09:00:00Z", reason: "turn_start" },
		});
		session.refreshContext();
		expect(() => session.setPersistent(false)).toThrow(/\/compact/);
		expect(session.persistent).toBe(true);
		const warning = vi.spyOn(console, "error").mockImplementation(() => {});
		await session.prompt("/persistent off");
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("/compact"));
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
			const file = manager.getSessionFile()!;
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
			for (const session of sessions) session.dispose();
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
