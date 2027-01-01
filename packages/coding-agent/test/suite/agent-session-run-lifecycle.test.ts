import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { createEventBus } from "../../src/core/event-bus.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, type HarnessOptions } from "./harness.ts";

const channel = "pi:run-lifecycle";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fields(data: unknown): {
	kind?: unknown;
	reason?: unknown;
	cause?: unknown;
	outcome?: unknown;
	runId?: unknown;
	elapsedMs?: unknown;
	at?: unknown;
} {
	if (typeof data !== "object" || data === null) {
		throw new Error("expected a run lifecycle record");
	}
	return data;
}

function transitions(facts: readonly unknown[]) {
	return facts.map((fact) => {
		const { kind, reason, cause, outcome } = fields(fact);
		return [kind, reason, cause, outcome].filter((field) => field !== undefined);
	});
}

describe("AgentSession run lifecycle facts", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
		vi.restoreAllMocks();
	});

	async function observe(options: HarnessOptions = {}) {
		const facts: unknown[] = [];
		const record: ExtensionFactory = (pi) => {
			pi.events.on(channel, (data) => {
				facts.push(data);
			});
		};
		const h = await createHarness({
			...options,
			extensionFactories: [record, ...(options.extensionFactories ?? [])],
		});
		cleanups.push(h.cleanup);
		return { h, facts };
	}

	it("publishes metadata through the SDK extension bus before settled handlers start another run", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-run-lifecycle-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const faux = fauxProvider();
		const model = faux.getModel();
		const credentials = AuthStorage.inMemory({ [model.provider]: { type: "api_key", key: "faux-key" } });
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
		const settingsManager = SettingsManager.inMemory();
		const facts: unknown[] = [];
		const observed: string[] = [];
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				(pi) => {
					pi.registerProvider(faux.provider);
					pi.on("session_start", () => {
						pi.events.on(channel, () => {
							throw new Error("observer failed");
						});
						pi.events.on(channel, (data) => {
							facts.push(data);
							observed.push(String(fields(data).kind));
						});
					});
					pi.on("agent_settled", () => {
						observed.push("agent_settled");
						if (faux.state.callCount === 1) {
							pi.sendMessage(
								{ customType: "wake", content: "deferred prompt", display: true },
								{ triggerTurn: true },
							);
						}
					});
				},
			],
		});
		faux.setResponses([fauxAssistantMessage("first assistant text"), fauxAssistantMessage("next assistant text")]);
		await resourceLoader.reload();
		const sessionManager = SessionManager.create(cwd, cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager,
			settingsManager,
			model,
			modelRuntime,
			resourceLoader,
			noTools: "all",
		});
		cleanups.push(() => session.dispose());
		const observerErrors: string[] = [];
		await session.bindExtensions({
			onError: (error) => observerErrors.push(error.event),
		});

		const beforePrompt = Date.now();
		await session.prompt("first prompt");
		expect(faux.state.callCount).toBe(2);
		expect(observed).toEqual(["start", "settle", "agent_settled", "start", "settle", "agent_settled"]);
		expect(observerErrors).toEqual(Array<string>(4).fill(`events:${channel}`));

		const firstId = fields(facts[0]).runId;
		const secondId = fields(facts[2]).runId;
		expect(firstId).not.toBe(secondId);
		for (const [index, id] of [
			[0, firstId],
			[2, secondId],
		] as const) {
			expect(id).toMatch(uuid);
			const base = {
				version: 1,
				sessionId: session.sessionId,
				runId: id,
			};
			const { at: startedAt, ...start } = fields(facts[index]);
			const { at: settledAt, elapsedMs, ...settle } = fields(facts[index + 1]);
			expect(start).toEqual({ ...base, kind: "start", elapsedMs: 0, provider: model.provider, model: model.id });
			expect(settle).toEqual({ ...base, kind: "settle", reason: "completed" });
			expect(elapsedMs).toBeGreaterThanOrEqual(0);
			expect(startedAt).toBeGreaterThanOrEqual(beforePrompt);
			expect(settledAt).toBeGreaterThanOrEqual(beforePrompt);
		}

		const file = sessionManager.getSessionFile();
		if (file === undefined) {
			throw new Error("expected a persisted test session");
		}
		const journal = readFileSync(file, "utf8");
		expect(journal).toContain("first assistant text");
		expect(journal).not.toContain(channel);
		expect(journal).not.toContain(String(firstId));
		expect(journal).not.toContain(String(secondId));
	});

	it.each(["recovered", "failed"] as const)("brackets retry backoff and reports a %s outcome", async (outcome) => {
		const { h, facts } = await observe({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } } });
		const failure = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "429 Too Many Requests: private error detail",
		});
		h.setResponses([failure, outcome === "recovered" ? fauxAssistantMessage("recovered") : failure]);
		await h.session.prompt("private prompt");

		const settlement = outcome === "recovered" ? ["settle", "completed"] : ["settle", "failed", "rate-limit"];
		expect(transitions(facts)).toEqual([
			["start"],
			["suspend", "retry", "rate-limit"],
			["resume", "retry"],
			["recovery", "retry", outcome],
			settlement,
		]);
		expect(new Set(facts.map((fact) => fields(fact).runId)).size).toBe(1);
		expect(h.faux.state.callCount).toBe(2);
		expect(JSON.stringify(facts)).not.toContain("private");
	});

	it("closes retry suspension on native abort without sending another request", async () => {
		const { h, facts } = await observe({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 60_000 } },
		});
		const retry = Promise.withResolvers<undefined>();
		h.session.subscribe((event) => {
			if (event.type === "auto_retry_start") {
				retry.resolve(undefined);
			}
		});
		h.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "fetch failed" })]);
		const prompt = h.session.prompt("abort this run");
		await retry.promise;
		await h.session.abort();
		await prompt;
		expect(transitions(facts)).toEqual([
			["start"],
			["suspend", "retry", "transport"],
			["resume", "retry"],
			["recovery", "retry", "cancelled"],
			["settle", "aborted"],
		]);
		expect(h.faux.state.callCount).toBe(1);
	});

	it("observes both retry episodes when a recovered run handles queued input", async () => {
		const { h, facts } = await observe({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } } });
		let queued: Promise<void> | undefined;
		h.session.subscribe((event) => {
			if (event.type === "auto_retry_start" && queued === undefined) {
				queued = h.session.prompt("follow up", { streamingBehavior: "followUp" });
			}
		});
		h.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" }),
			fauxAssistantMessage("first recovery"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "request timed out" }),
			fauxAssistantMessage("second recovery"),
		]);

		await h.session.prompt("start");
		await queued;
		expect(transitions(facts)).toEqual([
			["start"],
			["suspend", "retry", "rate-limit"],
			["resume", "retry"],
			["recovery", "retry", "recovered"],
			["suspend", "retry", "timeout"],
			["resume", "retry"],
			["recovery", "retry", "recovered"],
			["settle", "completed"],
		]);
		expect(new Set(facts.map((fact) => fields(fact).runId)).size).toBe(1);
		expect(h.faux.state.callCount).toBe(4);
	});

	it.each(["start notification", "omission", "end notification"] as const)(
		"closes the retry episode if retry %s throws without leaking it into the next run",
		async (boundary) => {
			const { h, facts } = await observe({
				settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
			});
			const failure = new Error("retry phase threw");
			if (boundary === "omission") {
				vi.spyOn(h.sessionManager, "appendContextEdit").mockImplementationOnce(() => {
					throw failure;
				});
			} else {
				const type = boundary === "start notification" ? "auto_retry_start" : "auto_retry_end";
				const unsubscribe = h.session.subscribe((event) => {
					if (event.type === type) {
						unsubscribe();
						throw failure;
					}
				});
			}
			const transient = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" });
			h.setResponses([transient, transient]);

			await expect(h.session.prompt("start")).rejects.toBe(failure);
			expect(h.faux.state.callCount).toBe(boundary === "end notification" ? 2 : 1);
			const firstRun = facts.splice(0);
			h.setResponses([fauxAssistantMessage("reply")]);
			await h.session.prompt("unrelated next prompt");

			expect(transitions(facts)).toEqual([["start"], ["settle", "completed"]]);
			expect(h.eventsOfType("auto_retry_end")).toHaveLength(boundary === "end notification" ? 1 : 0);
			expect(transitions(firstRun)).toEqual([
				["start"],
				["suspend", "retry", "rate-limit"],
				["resume", "retry"],
				["recovery", "retry", "failed"],
				["settle", "failed", "other"],
			]);
		},
	);

	it.each(["preparing", "streaming"] as const)("reports an aborted run when disposed while %s", async (phase) => {
		const reached = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const { h, facts } = await observe({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						if (phase === "preparing") {
							reached.resolve(undefined);
							await release.promise;
						}
					});
				},
			],
		});
		h.setResponses([
			async () => {
				if (phase === "streaming") {
					reached.resolve(undefined);
					await release.promise;
				}
				return fauxAssistantMessage("reply");
			},
		]);
		const hostFacts: unknown[] = [];
		const unsubscribe = h.session.resourceLoader.getEventBus?.().on(channel, (data) => {
			hostFacts.push(data);
		});
		cleanups.push(() => unsubscribe?.());
		const prompt = Promise.allSettled([h.session.prompt("start")]);

		await reached.promise;
		try {
			await h.session.dispose();
		} finally {
			release.resolve(undefined);
			await prompt;
		}
		expect(transitions(hostFacts)).toEqual([["start"], ["settle", "aborted"]]);
		expect(transitions(facts)).toEqual([["start"], ["settle", "aborted"]]);
	});

	it.each(["retry backoff", "retried request", "compaction"] as const)(
		"closes outstanding lifecycle facts when disposing during %s",
		async (phase) => {
			const reached = Promise.withResolvers<undefined>();
			const release = Promise.withResolvers<undefined>();
			const { h, facts } = await observe({
				settings: {
					retry: { enabled: true, maxRetries: 1, baseDelayMs: phase === "retry backoff" ? 60_000 : 1 },
					compaction: { keepRecentTokens: 1 },
				},
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async ({ reason }) => {
							if (reason === "overflow" && phase === "compaction") {
								reached.resolve(undefined);
								await release.promise;
							}
						});
					},
				],
			});
			if (phase === "compaction") {
				h.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
				await h.session.prompt("first");
				await h.session.prompt("second");
				facts.length = 0;
				h.setResponses([
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" }),
				]);
			} else {
				h.session.subscribe((event) => {
					if (event.type === "auto_retry_start" && phase === "retry backoff") {
						reached.resolve(undefined);
					}
				});
				h.setResponses([
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" }),
					async () => {
						reached.resolve(undefined);
						await release.promise;
						return fauxAssistantMessage("reply");
					},
				]);
			}
			const hostFacts: unknown[] = [];
			const unsubscribe = h.session.resourceLoader.getEventBus?.().on(channel, (data) => {
				hostFacts.push(data);
			});
			cleanups.push(() => unsubscribe?.());
			const prompt = Promise.allSettled([h.session.prompt("start")]);

			await reached.promise;
			const expected =
				phase === "compaction"
					? [["start"], ["suspend", "compaction"], ["resume", "compaction"], ["settle", "aborted"]]
					: [
							["start"],
							["suspend", "retry", "rate-limit"],
							["resume", "retry"],
							["recovery", "retry", "cancelled"],
							["settle", "aborted"],
						];
			const requests = h.faux.state.callCount;
			const dispose = h.session.dispose();
			try {
				expect(transitions(facts)).toEqual(expected);
				await dispose;
			} finally {
				release.resolve(undefined);
				await prompt;
			}
			expect(transitions(hostFacts)).toEqual(expected);
			expect(h.faux.state.callCount).toBe(requests);
		},
	);

	it.each([false, true])(
		"brackets overflow compaction when cancelled=%s and does not report manual compaction",
		async (cancel) => {
			const { h, facts } = await observe({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							if (event.reason === "overflow" && cancel) {
								return { cancel: true };
							}
							return {
								compaction: {
									summary: "private summary",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
								},
							};
						});
					},
				],
			});
			h.setResponses([
				fauxAssistantMessage("one"),
				fauxAssistantMessage("two"),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" }),
				fauxAssistantMessage("recovered"),
			]);
			await h.session.prompt("first");
			await h.session.prompt("second");
			facts.length = 0;
			await h.session.compact();
			expect(facts).toHaveLength(0);
			await h.session.prompt("third");

			expect(transitions(facts)).toEqual([
				["start"],
				["suspend", "compaction"],
				["resume", "compaction"],
				cancel ? ["settle", "failed", "context"] : ["settle", "completed"],
			]);
			expect(h.faux.state.callCount).toBe(cancel ? 3 : 4);
			expect(JSON.stringify(facts)).not.toContain("private");
		},
	);

	it("settles a rejected preparation without a low-level request or stale run ID", async () => {
		const { h, facts } = await observe();
		h.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("next reply")]);
		await h.session.prompt("seed");
		facts.length = 0;
		h.events.length = 0;
		const failure = new Error("preparation failed with a private detail");
		vi.spyOn(h.settingsManager, "getCompactionSettings").mockImplementationOnce(() => {
			throw failure;
		});

		await expect(h.session.prompt("rejected preparation")).rejects.toBe(failure);
		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("agent_settled")).toEqual([]);
		await h.session.prompt("next user prompt");
		expect(transitions(facts)).toEqual([
			["start"],
			["settle", "preparation-failed", "other"],
			["start"],
			["settle", "completed"],
		]);
		expect(fields(facts[0]).runId).toBe(fields(facts[1]).runId);
		expect(fields(facts[0]).runId).not.toBe(fields(facts[2]).runId);
		expect(JSON.stringify(facts)).not.toContain("private");
	});

	it.each([false, true])("settles rejected preparation after a committed cut (Stop=%s)", async (stop) => {
		const failure = new Error("fixture prompt preparation failed");
		const preparing = Promise.withResolvers<undefined>();
		const releasePreparation = Promise.withResolvers<undefined>();
		const settlements: Array<{ aborted: boolean; idle: boolean; hasSignal: boolean }> = [];
		let ready = false;
		let admissions = 0;
		const { h, facts } = await observe({
			settings: { compaction: { enabled: false, reserveTokens: 114_000, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "checkpoint", firstKeptEntryId, tokensBefore },
					}));
					pi.on("session_compact", (event) => {
						event.beforeRequest?.(() => {
							admissions++;
						});
						ready = true;
					});
					pi.on("before_agent_start", async (event) => {
						if (event.messageType !== "user" || event.prompt !== "fail after compacting") {
							return;
						}
						preparing.resolve(undefined);
						await releasePreparation.promise;
						// Fault after the runner returns, when the host consumes these options.
						Object.defineProperty(event.systemPromptOptions, "selectedTools", {
							get() {
								throw failure;
							},
						});
					});
					pi.on("agent_settled", (event, ctx) => {
						settlements.push({ aborted: event.aborted, idle: ctx.isIdle(), hasSignal: ctx.signal !== undefined });
						if (!ready || event.aborted) {
							return;
						}
						ready = false;
						pi.sendMessage(
							{ customType: "child-result", content: "ready child result", display: true },
							{ triggerTurn: true },
						);
					});
				},
			],
		});
		h.setResponses([fauxAssistantMessage("seeded"), fauxAssistantMessage("child result handled")]);
		await h.session.prompt("x".repeat(60_000));
		h.session.setAutoCompactionEnabled(true);
		facts.length = 0;
		h.events.length = 0;
		settlements.length = 0;

		const rejectedPrompt = h.session.prompt("fail after compacting").catch((error: unknown) => error);
		await preparing.promise;
		const requestsDuringPreparation = h.faux.state.callCount;
		const idle = h.session.waitForIdle();
		const settled = h.session.waitForSettled();
		const stopping = stop ? h.session.abort() : undefined;
		releasePreparation.resolve(undefined);
		expect(await rejectedPrompt).toBe(failure);
		await stopping;
		await idle;
		await settled;

		expect(requestsDuringPreparation).toBe(1);
		expect(admissions).toBe(0);
		expect(h.faux.state.callCount).toBe(stop ? 1 : 2);
		expect(h.eventsOfType("compaction_end").map(({ result }) => result?.summary)).toEqual(["checkpoint"]);
		const aborted = stop ? [true] : [false, false];
		expect(h.eventsOfType("agent_settled").map((event) => event.aborted)).toEqual(aborted);
		expect(settlements).toEqual(aborted.map((value) => ({ aborted: value, idle: true, hasSignal: false })));
		expect(transitions(facts)).toEqual([
			["start"],
			["suspend", "compaction"],
			["resume", "compaction"],
			...(stop
				? [["settle", "aborted"]]
				: [["settle", "preparation-failed", "other"], ["start"], ["settle", "completed"]]),
		]);
	});

	it("ignores synchronous dispatch failures from an SDK-supplied bus", async () => {
		const bus = createEventBus();
		const emit = vi.fn<() => void>(() => {
			throw new Error("custom bus failed");
		});
		const h = await createHarness({ resourceLoader: createTestResourceLoader({ eventBus: { ...bus, emit } }) });
		cleanups.push(h.cleanup);
		h.setResponses([fauxAssistantMessage("done")]);
		await h.session.prompt("start");
		expect(emit).toHaveBeenCalledTimes(2);
		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: false }]);
	});
});
