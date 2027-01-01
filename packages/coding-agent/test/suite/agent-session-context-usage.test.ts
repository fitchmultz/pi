import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type FauxResponseStep,
	fauxAssistantMessage,
	getContextToolSupport,
	getCurrentTools,
	getProviderSummaryStandIn,
} from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens as estimateRequestContext } from "@earendil-works/pi-ai/utils/estimate";
import { transformMessages } from "@earendil-works/pi-ai/utils/transform-messages";
import { Type } from "typebox";
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateContentTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	prepareCompaction,
} from "../../src/core/compaction/index.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

function assistant(h: Harness, tokens: number, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	const message = fauxAssistantMessage("reply", { stopReason, timestamp: 1 });
	const { api, provider, id } = h.getModel();
	return { ...message, api, provider, model: id, usage: { ...message.usage, input: tokens, totalTokens: tokens } };
}

function user(content: string) {
	return { role: "user" as const, content, timestamp: 1 };
}

describe("AgentSession context usage", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		for (const harness of harnesses.splice(0)) {
			harness.cleanup();
		}
	});

	it.each([true, false])("reuses receipts after restoring tool visibility, initially visible=%s", async (initial) => {
		const dir = mkdtempSync(join(tmpdir(), "visibility-receipts-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const start = async (manager: SessionManager, initiallyVisible: boolean) => {
			let visible = initiallyVisible;
			let pi!: ExtensionAPI;
			const h = await createHarness({
				sessionManager: manager,
				initialActiveToolNames: ["guard", "large"],
				settings: { compaction: { enabled: false } },
				models: [{ id: "visibility", contextWindow: 128_000, maxTokens: 32_000 }],
				extensionFactories: [
					(api) => {
						pi = api;
						const execute = async () => ({ content: [], details: undefined });
						api.registerTool({
							name: "large",
							label: "Large",
							description: "Large schema",
							parameters: Type.Object({ value: Type.String({ description: " fox".repeat(125_000) }) }),
							execute,
						});
						api.registerTool({
							name: "guard",
							label: "Guard",
							description: "Control the declaration",
							parameters: Type.Object({}),
							prepareLoadout: () => ({ hiddenDeclarations: visible ? [] : ["large"] }),
							execute,
						});
						api.on("context_with_system", (event) => ({
							messages: event.messages.map((message) =>
								message.role === "assistant" ? { ...message } : message,
							),
						}));
					},
				],
			});
			harnesses.push(h);
			await h.session.bindExtensions({});
			const select = (next: boolean) => {
				visible = next;
				pi.setActiveTools(pi.getActiveTools());
			};
			const request = async (expectVisible: boolean, expectReceipt: boolean) => {
				h.setResponses([
					(context) => {
						expect(getCurrentTools(context.messages).map(({ name }) => name)).toEqual(
							expectVisible ? ["guard", "large"] : ["guard"],
						);
						const model = h.getModel();
						const { usageTokens } = estimateRequestContext(context, model);
						expect(usageTokens > 0).toBe(expectReceipt);
						expect(clampMaxTokensToContext(model, context, model.maxTokens)).toBe(expectVisible ? 1 : 32_000);
						return fauxAssistantMessage("reply");
					},
				]);
				await h.session.prompt("Continue.");
				expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			};
			return { select, request, tokens: () => h.session.getContextUsage()?.tokens, session: h.session };
		};
		const manager = SessionManager.create(dir, dir, { agentDir: dir });
		const first = await start(manager, initial);
		await first.request(initial, false);
		const receipt = manager.getLeafEntry();
		assert(receipt?.type === "message" && receipt.message.role === "assistant");
		const measured = first.tokens();
		first.select(!initial);
		expect(first.tokens()).not.toBe(measured);
		first.select(initial);
		expect(first.tokens()).toBe(measured);
		await first.request(initial, true);
		expect(manager.getLeafEntry()).not.toHaveProperty("hiddenToolDeclarations");
		expect(receipt.message.contextUsage).toBeUndefined();

		const file = manager.getSessionFile();
		assert.isDefined(file);
		manager.setSessionFile(file);
		manager.branch(receipt.id);
		first.session.refreshContext();
		expect(first.tokens()).toBe(measured);
		first.select(!initial);
		expect(first.tokens()).not.toBe(measured);
		await first.request(!initial, false);
		expect(manager.getLeafEntry()).toHaveProperty("hiddenToolDeclarations", initial ? ["large"] : []);
		expect(manager.getEntry(receipt.id)).toEqual(receipt);
		manager.branch(receipt.id);
		first.select(initial);
		first.session.refreshContext();
		expect(first.tokens()).toBe(measured);
		await first.request(initial, true);

		// Compaction drops the entry with the visibility delta, not the evidence inherited by later receipts.
		manager.appendCompaction("Checkpoint.", null, measured ?? 0);
		first.session.refreshContext();
		await first.request(initial, false);
		const compacted = first.tokens();
		expect(manager.getLeafEntry()).not.toHaveProperty("hiddenToolDeclarations");
		first.select(!initial);
		expect(first.tokens()).not.toBe(compacted);
		await first.request(!initial, false);
	});

	it.each(["provider", "api", "model"] as const)("reprices the whole projection after a %s switch", async (field) => {
		const h = await createHarness();
		harnesses.push(h);
		h.sessionManager.appendMessage(assistant(h, 1000));
		const foreign = assistant(h, 2000);
		foreign[field] = "other";
		foreign.content.unshift({ type: "thinking", thinking: "foreign", thinkingSignature: "s".repeat(260_000) });
		h.sessionManager.appendMessage(foreign);
		expect(transformMessages([foreign], h.getModel())[0]?.content).toEqual([{ type: "text", text: "reply" }]);
		// Neither the mismatched receipt nor the earlier matching one represents this replay.
		expect(h.session.getContextUsage()?.tokens).toBe(4);
	});

	// #1023
	it.each([
		{ input: 80_000, equivalent: true, compacts: true },
		{ input: 40_000, equivalent: true, compacts: false },
		{ input: 80_000, equivalent: false, compacts: false },
	])(
		"uses a rotated reply's $input tokens only with declared equivalence ($equivalent)",
		async ({ input, equivalent, compacts }) => {
			const h = await createHarness({
				tools: [],
				settings: { compaction: { reserveTokens: 64_000, keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", ({ preparation }) => ({
							compaction: {
								summary: "checkpoint",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						}));
					},
				],
			});
			harnesses.push(h);
			const { session, sessionManager: manager } = h;
			const catalog = { ...h.getModel(), api: "openai-responses" };
			session.agent.state.model = equivalent
				? { ...catalog, contextUsageApis: [catalog.api, "openai-codex-responses"] }
				: catalog;
			manager.appendMessage(user("An older exchange."));
			manager.appendMessage({ ...assistant(h, 100), api: catalog.api });
			session.refreshContext();
			const response = { ...assistant(h, input), api: "openai-codex-responses" };
			const compactionsAtDispatch: number[] = [];
			session.agent.streamFunction = () => {
				const message =
					compactionsAtDispatch.length > 0 ? { ...assistant(h, 70_000), api: response.api } : response;
				compactionsAtDispatch.push(h.eventsOfType("compaction_start").length);
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			};

			await session.prompt("Continue.");

			expect(h.eventsOfType("compaction_start").map(({ reason }) => reason)).toEqual(compacts ? ["threshold"] : []);
			const summaries = h
				.eventsOfType("compaction_end")
				.map(({ result }) => ({ summary: result?.summary, tokensBefore: result?.tokensBefore }));
			expect(summaries).toEqual(compacts ? [{ summary: "checkpoint", tokensBefore: input }] : []);
			const continues = equivalent && !compacts;
			expect(session.getContextUsage()?.tokens === input).toBe(continues);
			if (continues) {
				// An ordinary continuation checks the prior reply, not a synthetic model switch
				// at preflight. The larger fresh measurement still compacts after dispatch.
				await session.prompt("x".repeat(120_000));
			}
			expect(compactionsAtDispatch).toEqual(continues ? [0, 0] : [0]);
			expect(h.eventsOfType("compaction_start").map(({ reason }) => reason)).toEqual(
				equivalent ? ["threshold"] : [],
			);
			expect(manager.getEntries()).toContainEqual(expect.objectContaining({ type: "message", message: response }));
		},
	);

	it.each(["committed", "cancelled"] as const)(
		"repeats request preparation only after a %s cut changes the projection (PSA-330)",
		async (outcome) => {
			const correction = `correction ${"y".repeat(10_000)}`;
			let remainingAtAdmission: number | undefined;
			let remainingForPreparedInput: number | undefined;
			const h = await createHarness({
				models: [
					{ id: "catalog", contextWindow: 50_000, reasoning: true },
					{ id: "first", contextWindow: 2500, reasoning: true },
					{ id: "second", contextWindow: 10_000, reasoning: true },
				],
				settings: {
					retry: { enabled: false },
					compaction: { reserveTokens: 0, keepRecentTokens: 100 },
				},
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
							if (outcome === "cancelled") {
								pi.appendEntry("compaction-audit", { outcome });
								return { cancel: true };
							}
							return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore } };
						});
						pi.on("session_compact", async (event) => {
							event.beforeRequest?.(({ remainingTokens }) => {
								remainingAtAdmission = remainingTokens;
							});
							await session.steer(correction);
						});
					},
				],
			});
			harnesses.push(h);
			const prepared: string[] = [];
			const agent = new Agent({
				initialState: { model: h.getModel("catalog") },
				getApiKey: () => "faux-key",
				convertToLlm: h.session.agent.convertToLlm,
				streamFn: h.session.agent.streamFunction,
				prepareRequest: ({ context }) => {
					const corrected = context.messages.some((message) => getMessageText(message) === correction);
					const id = corrected ? "second" : "first";
					const model = h.getModel(id);
					assert(model);
					prepared.push(id);
					const messages = context.messages.map((message) =>
						message.role === "user" && getMessageText(message) === correction
							? { ...message, content: "host correction" }
							: message,
					);
					if (corrected) {
						messages.push({
							role: "system",
							content: "",
							toolsAdded: [
								{ name: "host_only", description: "A host-declared tool.", parameters: Type.Object({}) },
							],
							timestamp: 0,
						});
						remainingForPreparedInput =
							model.contextWindow - estimateProjectedContextTokens({ messages }, undefined, model).tokens;
					}
					return {
						model,
						thinkingLevel: corrected ? "high" : "low",
						context: { ...context, messages },
					};
				},
			});
			const session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settingsManager: h.settingsManager,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
				cwd: h.tempDir,
				baseToolsOverride: {},
				initialActiveToolNames: [],
				usesDefaultTools: false,
			});
			onTestFinished(() => session.dispose());
			const dispatched: Array<{
				model: string;
				reasoning: string | undefined;
				corrected: boolean;
				tools: string[];
			}> = [];
			h.setResponses([
				fauxAssistantMessage("seeded"),
				(context, options, _state, model) => {
					dispatched.push({
						model: model.id,
						reasoning: options?.reasoning,
						corrected: context.messages.some((message) => getMessageText(message) === "host correction"),
						tools: getCurrentTools(context.messages).map(({ name }) => name),
					});
					return fauxAssistantMessage("done");
				},
			]);
			await session.prompt("seed");
			await session.prompt("x".repeat(12_000));

			const audit = session.sessionManager
				.getEntries()
				.find((entry) => entry.type === "custom" && entry.customType === "compaction-audit");
			expect(audit?.type === "custom" ? audit.data : undefined).toEqual(
				outcome === "cancelled" ? { outcome } : undefined,
			);
			expect(prepared).toEqual(outcome === "committed" ? ["first", "first", "second"] : ["first", "first"]);
			expect(dispatched).toEqual([
				outcome === "committed"
					? { model: "second", reasoning: "high", corrected: true, tools: ["host_only"] }
					: { model: "first", reasoning: "low", corrected: false, tools: [] },
			]);
			expect(remainingAtAdmission).toBe(remainingForPreparedInput);
			expect(remainingAtAdmission !== undefined && remainingAtAdmission > 0).toBe(outcome === "committed");
		},
	);

	// #1023
	it.each([
		{ scenario: "catalog prior", prior: "catalog", sameApi: false, window: 90_000, dispatches: [1], expected: 1 },
		{ scenario: "live native prior", prior: "warm", sameApi: false, window: 90_000, dispatches: [0, 1], expected: 1 },
		{ scenario: "same API", prior: "native", sameApi: true, window: 90_000, dispatches: [1], expected: 1 },
		{ scenario: "no prior reply", prior: "input", sameApi: false, window: 90_000, dispatches: [1], expected: 1 },
		{ scenario: "equivalent clone", prior: "native", sameApi: true, window: 128_000, dispatches: [0], expected: 0 },
		{ scenario: "inline tool replay", prior: "tools", sameApi: true, window: 128_000, dispatches: [1], expected: 1 },
		{ scenario: "completed request", prior: "live", sameApi: false, window: 90_000, dispatches: [0], expected: 1 },
	])(
		"checks the request window without changing the selection ($scenario)",
		async ({ prior, sameApi, window, dispatches, expected }) => {
			const h = await createHarness({ settings: { compaction: { reserveTokens: 64_000, keepRecentTokens: 1 } } });
			harnesses.push(h);
			const catalog = {
				...h.getModel(),
				api: "openai-responses",
				contextUsageApis: ["openai-responses", "openai-codex-responses"],
			};
			const routed = {
				...catalog,
				api: sameApi ? catalog.api : "openai-codex-responses",
				contextWindow: window,
				...(prior === "tools"
					? { compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } }
					: {}),
			};
			let compactions = 0;
			const routedDispatches: number[] = [];
			const agent = new Agent({
				initialState: { model: catalog },
				getApiKey: () => "faux-key",
				prepareRequest: () => ({ model: routed }),
				streamFn: (model) => {
					let tokens = 100;
					if (
						model.api === routed.api &&
						model.contextWindow === routed.contextWindow &&
						getContextToolSupport(model) === getContextToolSupport(routed)
					) {
						if (routedDispatches.length === 0 && (prior === "live" || prior === "warm")) {
							tokens = prior === "live" ? 40_000 : 20_000;
						}
						routedDispatches.push(compactions);
					}
					const stream = createAssistantMessageEventStream();
					const message = { ...assistant(h, tokens), api: model.api };
					stream.push({ type: "done", reason: "stop", message });
					return stream;
				},
			});
			const manager = h.sessionManager;
			if (prior === "catalog" || prior === "native") {
				manager.appendMessage(user("Prior request."));
				manager.appendMessage({ ...assistant(h, 20_000), api: prior === "native" ? routed.api : catalog.api });
			} else if (prior === "input") {
				manager.appendMessage(user("x".repeat(120_000)));
			} else if (prior === "tools") {
				manager.appendMessage({
					role: "system",
					content: "",
					timestamp: 1,
					toolsAdded: [{ name: "lookup", description: "x".repeat(270_000), parameters: Type.Object({}) }],
				});
				manager.appendMessage(user("Prior request."));
				manager.appendMessage({ ...assistant(h, 0), api: catalog.api });
				manager.appendMessage({ role: "system", content: "", timestamp: 2, toolsRemoved: [{ name: "lookup" }] });
			}
			const projection = manager.buildSessionProjection();
			const aboveSelectedThreshold = [catalog, routed].map(
				(model) => estimateProjectedContextTokens(projection, undefined, model).tokens > 64_000,
			);
			expect(aboveSelectedThreshold).toEqual(prior === "tools" ? [false, true] : [false, false]);
			const session = new AgentSession({
				agent,
				sessionManager: manager,
				modelRuntime: h.session.modelRuntime,
				settingsManager: h.settingsManager,
				resourceLoader: h.session.resourceLoader,
				cwd: h.tempDir,
				baseToolsOverride: {},
			});
			onTestFinished(() => session.dispose());
			session.subscribe((event) => {
				if (event.type === "compaction_start" && event.reason === "threshold") {
					compactions++;
				}
			});
			session.refreshContext();

			if (prior === "warm") {
				await session.prompt("First request.");
			}
			await session.prompt(prior === "live" || prior === "tools" ? "Continue." : "x".repeat(200_000));

			expect(routedDispatches).toEqual(dispatches);
			expect(compactions).toBe(expected);
			expect(manager.getBranch().some((entry) => entry.type === "compaction")).toBe(expected > 0);
			expect(session.model).toBe(catalog);
			expect(session.getContextUsage()?.contextWindow).toBe(catalog.contextWindow);
		},
	);

	it.each([
		{ outcome: "stop", stamp: "exact", expected: ["overflow"] },
		{ outcome: "error", stamp: "exact", expected: ["overflow"] },
		{ outcome: "error", stamp: "foreign", expected: [] },
		{ outcome: "error", stamp: "absent", expected: ["overflow"] },
	] as const)("classifies a $outcome reply with a $stamp accounting stamp", async ({ outcome, stamp, expected }) => {
		const h = await createHarness({
			models: [{ id: "logical-model", contextWindow: 100_000 }],
			tools: [],
			settings: { compaction: { reserveTokens: 64_000, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "checkpoint",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(h);
		const { session, sessionManager: manager } = h;
		const { provider, api, id } = h.getModel();
		const response: AssistantMessage = {
			...assistant(h, outcome === "stop" ? 105_010 : 0, outcome),
			...(outcome === "error" ? { errorMessage: "Your input exceeds the context window of this model" } : {}),
			...(stamp === "exact"
				? { provider: "native-provider", api: "openai-codex-responses", model: "native-id" }
				: {}),
			...(stamp === "absent" ? { api: "openai-codex-responses" } : {}),
			...(stamp !== "absent" ? { contextModel: { provider, api, model: stamp === "exact" ? id : "other" } } : {}),
		};
		manager.appendMessage(user("An older exchange."));
		manager.appendMessage(assistant(h, 100));
		session.refreshContext();
		let requests = 0;
		session.agent.streamFunction = () => {
			const message = requests++ === 0 ? response : assistant(h, 100);
			const stream = createAssistantMessageEventStream();
			if (message.stopReason === "error") {
				stream.push({ type: "error", reason: "error", error: message });
			} else {
				stream.push({ type: "done", reason: "stop", message });
			}
			return stream;
		};

		await session.prompt("Continue.");

		expect(h.eventsOfType("compaction_start").map(({ reason }) => reason)).toEqual(expected);
		expect(requests).toBe(outcome === "error" && expected.length > 0 ? 2 : 1);
	});

	// #1023
	it("rechecks the catalog declaration without a new leaf and rejects an edited measured prefix", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const { session, sessionManager: manager } = h;
		const catalog = { ...h.getModel(), api: "openai-responses" };
		const apis: Api[] = [catalog.api];
		const selected = { ...catalog, contextUsageApis: apis };
		session.agent.state.model = selected;
		const input = manager.appendMessage(user("old"));
		manager.appendMessage({ ...assistant(h, 85_000), api: "openai-codex-responses" });
		const leaf = manager.getLeafEntry();
		const tokens = () => session.getContextUsage()?.tokens;

		expect(tokens()).toBe(3);
		apis.push("openai-codex-responses");
		expect(tokens()).toBe(85_000);
		apis[0] = "openai-completions";
		expect(tokens()).toBe(3);
		session.agent.state.model = { ...selected, contextUsageApis: [catalog.api, "openai-codex-responses"] };
		expect(manager.getLeafEntry()).toBe(leaf);
		expect(tokens()).toBe(85_000);

		manager.appendContextEdit(input, { content: "updated" });
		expect(tokens()).toBe(4);
		manager.appendMessage({ ...assistant(h, 60_000), api: "openai-codex-responses" });
		expect(tokens()).toBe(60_000);
	});

	it("rechecks stamped usage when the underlying catalog provider changes", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const { session, sessionManager: manager } = h;
		const selected = { ...h.getModel(), underlyingProvider: "logical-provider" };
		session.agent.state.model = selected;
		// Even an exact native triplet cannot override the accounting stamp.
		manager.appendMessage({
			...assistant(h, 85_000),
			contextModel: { provider: selected.underlyingProvider, api: selected.api, model: selected.id },
		});
		expect(session.getContextUsage()?.tokens).toBe(85_000);
		selected.underlyingProvider = "other-provider";
		expect(session.getContextUsage()?.tokens).toBe(2);
	});

	it("prices sibling API reasoning for the cut without changing replay", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const exact = { ...h.getModel(), api: "openai-responses" };
		const equivalent = { ...exact, contextUsageApis: [exact.api, "openai-codex-responses"] };
		const reply = { ...assistant(h, 100), api: "openai-codex-responses" };
		reply.content.unshift({ type: "thinking", thinking: "plan", thinkingSignature: "s".repeat(8000) });

		expect(estimateTokens(reply, undefined, exact)).toBe(2);
		expect(estimateTokens(reply, undefined, equivalent)).toBe(2003);
		expect(estimateContentTokens(reply, undefined, equivalent)).toBe(3);
		expect(transformMessages([reply], equivalent)[0]?.content).toEqual([{ type: "text", text: "reply" }]);
	});

	// #1020
	it("retains a visible exchange when the reader drops the writer's large reasoning block", async () => {
		const h = await createHarness({ models: [{ id: "writer" }, { id: "reader" }] });
		harnesses.push(h);
		const [writer, reader] = h.models;
		const manager = h.sessionManager;
		manager.appendMessage(user("earlier exchange"));
		manager.appendMessage(assistant(h, 100));
		const first = manager.appendMessage(user("x".repeat(4000)));
		const reply = assistant(h, 12_100);
		reply.content.unshift({ type: "thinking", thinking: "t".repeat(40_000), thinkingSignature: "s".repeat(8000) });
		manager.appendMessage(reply);
		const recent = manager.appendMessage(user("next"));
		manager.appendMessage({ ...assistant(h, 100), model: reader.id });
		const cut = (model: typeof reader) =>
			prepareCompaction(
				manager.getBranch(),
				{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1000 },
				undefined,
				undefined,
				model,
			)?.firstKeptEntryId;
		expect(transformMessages([reply], reader)[0]?.content).toEqual([{ type: "text", text: "reply" }]);
		expect(estimateContentTokens(reply, undefined, writer)).toBe(10_002);
		expect(cut(writer)).toBe(recent);
		expect({ visible: estimateContentTokens(reply, undefined, reader), kept: cut(reader) }).toEqual({
			visible: 2,
			kept: first,
		});
	});

	it("does not resurrect overflow from a projected history copied into a fresh journal", async () => {
		const h = await createHarness({
			settings: { compaction: { reserveTokens: 64_000, keepRecentTokens: 30_000 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => ({ cancel: true }));
				},
			],
		});
		harnesses.push(h);
		const manager = h.sessionManager;
		manager.appendMessage(user("older"));
		const original = manager.appendMessage(user("x".repeat(520_000)));
		manager.appendMessage(assistant(h, 130_000));
		manager.appendContextEdit(original, { content: "x".repeat(120_000) });
		const projection = manager.buildSessionProjection();
		manager.newSession();
		for (const message of projection.messages) {
			if (message.role === "assistant" || message.role === "user") {
				manager.appendMessage(message);
			}
		}
		h.session.refreshContext();
		expect(h.session.getContextUsage()?.tokens).toBe(30_004);
		h.setResponses([fauxAssistantMessage("done")]);
		await h.session.prompt("continue");
		expect(h.eventsOfType("compaction_start")).toEqual([]);
	});

	it("does not compact a small replay based on the previous model's large receipt", async () => {
		const h = await createHarness({
			models: [
				{ id: "large", contextWindow: 464_000 },
				{ id: "small", contextWindow: 128_000 },
			],
			settings: { compaction: { reserveTokens: 64_000, keepRecentTokens: 30_000 } },
			extensionFactories: [
				(pi) => {
					pi.on("context", (event, ctx) =>
						ctx.model?.id === "large" ? { messages: [...event.messages, user("x".repeat(240_000))] } : undefined,
					);
					pi.on("session_before_compact", () => ({ cancel: true }));
				},
			],
		});
		harnesses.push(h);
		h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second"), fauxAssistantMessage("done")]);
		await h.session.prompt("a".repeat(60_000));
		await h.session.prompt("b".repeat(120_000));
		expect(h.session.getContextUsage()?.tokens).toBeGreaterThan(64_000);
		await h.session.setModel(h.models[1]);
		expect(h.session.getContextUsage()?.tokens).toBeLessThan(64_000);
		await h.session.prompt("continue");
		expect(h.session.getContextUsage()?.tokens).toBeLessThan(64_000);
		expect(h.eventsOfType("compaction_start")).toEqual([]);
	});

	it.each([0, 2500])(
		"prices a foreign window summary (%i output tokens) as its stand-in, without hiding retained thinking",
		async (output) => {
			const h = await createHarness({
				models: [{ id: "reader" }, { id: "writer" }],
				settings: { compaction: { reserveTokens: 64_000, keepRecentTokens: 30_000 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", ({ preparation }) => ({
							compaction: {
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
								summary: "fresh",
							},
						}));
					},
				],
			});
			harnesses.push(h);
			const writer = h.models[1];
			const manager = h.sessionManager;
			manager.appendMessage({ role: "system", content: "prompt", timestamp: 1 });
			manager.appendMessage(user("old"));
			const reply = assistant(h, 80_000);
			reply.content.unshift({
				type: "thinking",
				thinking: "t".repeat(280_000),
				thinkingSignature: "s".repeat(204_000),
			});
			const kept = manager.appendMessage(reply);
			manager.appendCompaction("handoff", kept, 80_000, undefined, true, undefined, {
				provider: writer.provider,
				api: writer.api,
				model: writer.id,
				scope: "window",
				block: { type: "compaction", id: "cmp_1", encrypted_content: "encrypted" },
				usage: { ...assistant(h, 0).usage, output, totalTokens: output },
				seconds: 1,
			});
			const projection = manager.buildSessionProjection();
			const standIn = getProviderSummaryStandIn(projection.messages);
			assert.isDefined(standIn);
			// Both see the prompt, visible reply and handoff (6 tokens). Only the writer sees the block.
			expect(estimateProjectedContextTokens(projection, undefined, writer).tokens).toBe(6 + output);
			expect(estimateProjectedContextTokens(projection, undefined, h.getModel()).tokens).toBe(
				6 + 121_000 + estimateTokens(standIn),
			);
			h.session.refreshContext();
			let beforeDispatch = 0;
			h.setResponses([
				() => {
					beforeDispatch = h.eventsOfType("compaction_start").length;
					return fauxAssistantMessage("done");
				},
			]);
			await h.session.prompt("continue");
			expect(beforeDispatch).toBe(1);
		},
	);

	it("keeps the measured prefix when a later input is replaced", async () => {
		const h = await createHarness({
			settings: { compaction: { reserveTokens: 64_000, keepRecentTokens: 30_000 } },
			extensionFactories: [
				(pi) => {
					pi.on("context", ({ messages }) => ({
						messages: messages.map((m) =>
							m.role === "user" && getMessageText(m).startsWith("large") ? { ...m, content: "short" } : m,
						),
					}));
					pi.on("session_before_compact", () => ({ cancel: true }));
				},
			],
		});
		harnesses.push(h);
		const requests: string[][] = [];
		const capture: FauxResponseStep = (context) => {
			requests.push(context.messages.filter((m) => m.role === "user").map(getMessageText));
			return fauxAssistantMessage("reply");
		};
		h.setResponses([fauxAssistantMessage("ready"), capture, capture]);
		await h.session.prompt("start");
		await h.session.prompt(`large${"x".repeat(300_000)}`);
		const prior = h.session.messages.findLast((m) => m.role === "assistant")?.usage.totalTokens;
		assert.isDefined(prior);
		const suffix = h.sessionManager.appendMessage(user("old"));
		h.sessionManager.appendContextEdit(suffix, { content: "edited" });
		h.session.refreshContext();
		const usage = h.session.getContextUsage();
		await h.session.prompt("continue");
		expect(requests).toEqual([
			["start", "short"],
			["start", "short", "edited", "continue"],
		]);
		expect({ tokens: usage?.tokens, compactions: h.eventsOfType("compaction_start") }).toEqual({
			tokens: prior + 2,
			compactions: [],
		});
	});

	it("does not rescan archived ancestry on repeated reads and isolates returned scalars", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const { session, sessionManager: manager } = h;
		for (let i = 0; i < 20_000; i++) {
			manager.appendCustomEntry("archived", i);
		}
		manager.appendCompaction("handoff", null, 300_000);

		// Count real native scans, not elapsed time: this guards repeated work without a timing threshold.
		const scans = [
			vi.spyOn(manager, "buildSessionProjection"),
			vi.spyOn(manager, "getEntries"),
			vi.spyOn(manager, "getBranch"),
		];
		for (const tokens of [null, 1100, 0]) {
			if (tokens === 1100) {
				manager.appendMessage(assistant(h, 1001));
				for (let i = 0; i < 99; i++) {
					manager.appendMessage(user("x"));
				}
			} else if (tokens === 0) {
				manager.resetLeaf();
			}
			const expected = {
				tokens,
				contextWindow: 128_000,
				percent: tokens === null ? null : (tokens / 128_000) * 100,
			};
			const first = session.getContextUsage();
			if (!first) {
				throw new Error("Expected context usage");
			}
			expect(first).toEqual(expected);
			const initialScans = scans.map((scan) => scan.mock.calls.length);
			first.tokens = -1;
			first.contextWindow = -1;
			first.percent = -1;
			for (let i = 0; i < 9; i++) {
				expect(session.getContextUsage()).toEqual(expected);
			}
			expect(scans.map((scan) => scan.mock.calls.length)).toEqual(initialScans);
		}
	});

	it.each([false, true])("invalidates compaction, edits and branch selection; retain recent=%s", async (retain) => {
		const h = await createHarness();
		harnesses.push(h);
		const { session, sessionManager: manager } = h;
		const tokens = () => session.getContextUsage()?.tokens;
		const oldUser = manager.appendMessage(user("old input"));
		manager.appendMessage(assistant(h, 1001));
		expect(tokens()).toBe(1001);
		const keptUser = manager.appendMessage(user("abcdefghijklmnopqrst"));
		manager.appendMessage(assistant(h, 195_000));
		const boundary = manager.appendCompaction("handoff", retain ? keptUser : null, 195_000);
		expect(session.getContextUsage()).toEqual({ tokens: null, contextWindow: 128_000, percent: null });
		for (const [inputTokens, reason] of [
			[99_999, "error"],
			[99_999, "aborted"],
			[0, "stop"],
		] as const) {
			manager.appendMessage(assistant(h, inputTokens, reason));
			expect(tokens()).toBeNull();
		}
		const successful = manager.appendMessage(assistant(h, 2007));
		expect(tokens()).toBe(2007);
		const trailing = manager.appendMessage(user("abcdefghijklmnopqrst"));
		expect(tokens()).toBe(2012);
		const edited = manager.appendContextEdit(trailing, { content: "x" });
		// Only the unmeasured suffix changed. Keep the provider's measurement plus the replacement.
		expect(tokens()).toBe(2008);
		expect(manager.getEntry(trailing)).toMatchObject({ message: { content: "abcdefghijklmnopqrst" } });
		manager.branch(successful);
		expect(tokens()).toBe(2007);
		manager.branch(boundary);
		expect(tokens()).toBeNull();
		manager.branch(oldUser);
		expect(tokens()).toBe(3);
		manager.resetLeaf();
		expect(tokens()).toBe(0);
		manager.branch(edited);
		expect(tokens()).toBe(2008);
		manager.appendContextEdit(successful, null);
		expect(tokens()).toBeNull();
		manager.appendMessage(assistant(h, 900));
		expect(tokens()).toBe(900);
	});

	it("adopts changed model limits and API without changing the selected leaf", async () => {
		let pi!: ExtensionAPI;
		const h = await createHarness({
			extensionFactories: [
				(api) => {
					pi = api;
				},
			],
		});
		harnesses.push(h);
		const { session, sessionManager: manager } = h;
		manager.appendMessage(assistant(h, 1001));
		const leaf = manager.getLeafEntry();
		expect(session.getContextUsage()?.contextWindow).toBe(128_000);
		const model = h.getModel();
		for (const [contextWindow, api, tokens] of [
			[128_000, "openai-responses", 2],
			[128_000, model.api, 1001],
			[2000, model.api, 1001],
			[0, model.api, 1001],
			[4000, model.api, 1001],
		] as const) {
			pi.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				api,
				apiKey: "faux-key",
				models: [{ ...model, api, contextWindow }],
			});
			expect(manager.getLeafEntry()).toBe(leaf);
			expect(session.getContextUsage()).toEqual(
				contextWindow === 0
					? undefined
					: {
							tokens,
							contextWindow,
							percent: (tokens / contextWindow) * 100,
						},
			);
		}
	});

	it("recomputes same-file reloads with reused session and leaf IDs, and handles new roots", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const { session, sessionManager: manager } = h;
		manager.appendMessage(assistant(h, 101));
		const header = manager.getHeader();
		const leaf = manager.getLeafEntry();
		if (!header || !leaf) {
			throw new Error("Expected header and leaf entry");
		}
		expect(session.getContextUsage()?.tokens).toBe(101);
		const path = join(h.tempDir, "reload.jsonl");
		for (const tokens of [407, 809]) {
			writeFileSync(
				path,
				`${JSON.stringify(header)}\n${JSON.stringify({ ...leaf, message: assistant(h, tokens) })}\n`,
			);
			manager.setSessionFile(path);
			expect(manager.getSessionId()).toBe(header.id);
			expect(manager.getLeafId()).toBe(leaf.id);
			expect(session.getContextUsage()?.tokens).toBe(tokens);
		}
		// Native JSONL loading permits unvalidated entries; a missing leaf object is not a null selection.
		writeFileSync(path, `${JSON.stringify(header)}\n${JSON.stringify({ ...leaf, id: "", message: user("abcd") })}\n`);
		manager.setSessionFile(path);
		expect(manager.getLeafId()).toBe("");
		expect(manager.getLeafEntry()).toBeUndefined();
		expect(session.getContextUsage()?.tokens).toBe(1);
		manager.resetLeaf();
		expect(session.getContextUsage()?.tokens).toBe(0);
		manager.appendMessage(user("abcd"));
		expect(session.getContextUsage()?.tokens).toBe(1);
		manager.newSession({ id: header.id });
		expect(session.getContextUsage()?.tokens).toBe(0);
		manager.branchWithSummary(null, "abcdefgh");
		expect(session.getContextUsage()?.tokens).toBe(2);
	});
});
