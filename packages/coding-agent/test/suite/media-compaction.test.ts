import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	type ImageContent,
	type Message,
	type VideoContent,
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { estimateMediaTokens, withoutContextUsageAnchor } from "@earendil-works/pi-ai/utils/estimate";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import { estimateProjectedContextTokens, prepareCompaction, shouldCompact } from "../../src/core/compaction/index.ts";
import {
	computeEntryTokenWeights,
	type ExtensionAPI,
	findCutPoint,
	findPendingTurnStart,
	type SessionEntry,
	SessionManager,
} from "../../src/index.ts";
import { createHarness } from "./harness.ts";

const settings = { enabled: true, reserveTokens: 40_000, keepRecentTokens: 20_000 };
const model = { id: "gemini-4-carbon", contextWindow: 420_000, maxTokens: 8192 };
const clips: VideoContent[] = [
	[0, 16],
	[15.5, 38.5],
	[38, 55],
].map(([startSec, endSec]) => ({
	type: "video",
	data: "dmlkZW8=",
	mimeType: "video/mp4",
	options: { startSec, endSec, fps: 24, resolution: "high", layers: ["frames"], processing: "static" },
}));

function reply(input: number, cacheRead = 0): AssistantMessage {
	const assistant = fauxAssistantMessage("ok");
	return {
		...assistant,
		model: model.id,
		usage: { ...assistant.usage, input, cacheRead, totalTokens: input + cacheRead },
	};
}

function checkpoint(pi: ExtensionAPI) {
	pi.on("session_before_compact", ({ preparation }) => ({
		compaction: {
			summary: "checkpoint",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		},
	}));
}

function appendClips(manager: SessionManager) {
	const calls = [...clips.map(() => fauxToolCall("read", {})), fauxToolCall("lookup", {})];
	const callId = manager.appendMessage({ ...reply(3137, 113343), content: calls, stopReason: "toolUse" });
	manager.appendCustomEntry("metadata", {});
	for (const [i, call] of calls.entries()) {
		manager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			isError: false,
			timestamp: Date.now(),
			content: [clips[i] ?? { type: "text", text: "lookup result" }],
		});
	}
	manager.appendCustomMessageEntry("scoped-instructions", "local instructions", false);
	manager.appendCustomMessageEntry("next-work", "continue", false);
	return callId;
}

describe("media compaction", () => {
	it("keeps only the last unanswered text input under a one-token retention budget", () => {
		const entries: SessionEntry[] = Array.from({ length: 20 }, (_, i) => ({
			type: "message",
			id: `msg-${i}`,
			parentId: i > 0 ? `msg-${i - 1}` : null,
			timestamp: new Date(i).toISOString(),
			message: { role: "user", content: `entry ${i}`, timestamp: i },
		}));
		const preparation = prepareCompaction(entries, { ...settings, keepRecentTokens: 1 });
		expect(preparation?.firstKeptEntryId).toBe("msg-19");
		expect(preparation?.messagesToSummarize).toHaveLength(19);
	});

	it("re-estimates a previously cheap automatic clip for the next model's static preflight", async () => {
		const compaction = { enabled: true, reserveTokens: 1000, keepRecentTokens: 2000 };
		const harness = await createHarness({
			models: [{ id: "gemini-3.1-pro-preview", input: ["text", "video"], contextWindow: 20_000 }],
			settings: { compaction },
			extensionFactories: [checkpoint],
		});
		try {
			const { session, sessionManager: manager } = harness;
			const target = harness.getModel();
			const clip: VideoContent = { type: "video", data: "AAAA", mimeType: "video/mp4", durationSec: 100 };
			manager.appendMessage({ role: "user", timestamp: 1, content: [clip] });
			manager.appendMessage({ ...reply(5000), provider: "google", api: "google-interactions" });
			manager.appendModelChange(target.provider, target.id);
			const projection = manager.buildSessionProjection();
			session.agent.state.messages = projection.messages;
			const estimate = estimateProjectedContextTokens(projection, undefined, target);
			expect(shouldCompact(estimate.tokens, target.contextWindow, compaction)).toBe(true);
			let delivered = "";
			harness.setResponses([
				(context) => {
					delivered = JSON.stringify(context.messages);
					return fauxAssistantMessage("done");
				},
			]);
			await session.prompt("continue");
			expect(delivered).toContain("checkpoint");
			expect(delivered).not.toContain("video/mp4");
		} finally {
			harness.cleanup();
		}
	});

	it("attributes the first receipt after startup metadata to the first media input", () => {
		const manager = SessionManager.inMemory();
		manager.appendModelChange("google", model.id);
		manager.appendThinkingLevelChange("high");
		manager.appendMessage({ role: "user", timestamp: 1, content: [clips[0]] });
		const answer = reply(60_100);
		answer.usage.inputTokensByModality = { video: 60_000, text: 100 };
		manager.appendMessage(answer);
		expect(computeEntryTokenWeights(manager.buildSessionProjection().entries)).toEqual([0, 0, 60_000, 1]);
	});

	it("does not use the previous model's media receipt to discard a clip the new model can retain", async () => {
		const h = await createHarness({
			models: [
				{ ...model, input: ["text", "video"] },
				{ id: "gemini-2.5-flash", input: ["text", "video"] },
			],
		});
		try {
			const { sessionManager: manager } = h;
			const [source, target] = h.models;
			const clip: VideoContent = {
				...clips[0],
				durationSec: 110,
				options: { fps: 1, layers: ["frames"], processing: "static" },
			};
			manager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
			manager.appendMessage({ ...reply(100), provider: source.provider, api: source.api });
			const recent = manager.appendMessage({ role: "user", content: "x".repeat(8000), timestamp: 2 });
			manager.appendMessage({ ...reply(2100), provider: source.provider, api: source.api });
			manager.appendMessage({ role: "user", content: [clip], timestamp: 3 });
			const answer = manager.appendMessage({ ...reply(2100 + 30_800), provider: source.provider, api: source.api });
			const cut = (targetModel: typeof source) =>
				prepareCompaction(
					manager.getBranch(),
					{ ...settings, keepRecentTokens: 30_000 },
					undefined,
					undefined,
					targetModel,
				)?.firstKeptEntryId;
			expect(estimateMediaTokens(clip, source)).toBe(30_800);
			expect(estimateMediaTokens(clip, target)).toBe(28_380);
			expect(cut(source)).toBe(answer);
			expect(cut(target)).toBe(recent);
		} finally {
			h.cleanup();
		}
	});

	it("keeps the pending span across the provider summary's second checkpoint entry", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "system", content: "instructions", timestamp: 1 });
		manager.appendMessage({ role: "user", content: "read", timestamp: 2 });
		const call = appendClips(manager);
		const checkpointId = manager.appendCompaction("checkpoint", call, 116_480, undefined, true, undefined, {
			provider: "openai",
			api: "openai-responses",
			model: "gpt-6.3-astra",
			scope: "window",
			block: { type: "compaction", id: "cmp_1", encrypted_content: "encrypted" },
			seconds: 1,
		});
		manager.appendMessage(reply(377_043));
		const { entries } = manager.buildSessionProjection();
		expect(entries.filter(({ sourceEntry }) => sourceEntry.id === checkpointId)).toHaveLength(2);
		expect(computeEntryTokenWeights(entries).reduce((a, b) => a + b, 0)).toBe(377_044);
	});

	it("refuses an extension cut past pending media during concrete model overflow recovery", async () => {
		const harness = await createHarness({
			models: [{ ...model, input: ["text", "video"] }],
			settings: { compaction: { ...settings, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ branchEntries, preparation }) => {
						const lastEntry = branchEntries.at(-1);
						if (!lastEntry) {
							throw new Error("expected branch entry");
						}
						return {
							compaction: {
								summary: "unsafe",
								firstKeptEntryId: lastEntry.id,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		try {
			harness.setResponses([
				fauxAssistantMessage("old answer"),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
				fauxAssistantMessage("must not retry without media"),
			]);
			await harness.session.prompt("history");
			await harness.session.prompt("inspect", { attachments: [clips[0]] });
			const lastCompactionEnd = harness.eventsOfType("compaction_end").at(-1);
			expect(lastCompactionEnd?.reason).toBe("overflow");
			expect(lastCompactionEnd?.errorMessage).toContain("discard pending media");
			expect(harness.faux.state.callCount).toBe(2);
			expect(JSON.stringify(harness.sessionManager.buildSessionProjection().messages)).toContain("video/mp4");
		} finally {
			harness.cleanup();
		}
	});

	it("delivers the entire 24 fps batch before evicting it on the first rollover", async () => {
		const harness = await createHarness({
			models: [{ ...model, input: ["text", "video"] }],
			settings: { compaction: settings },
			extensionFactories: [checkpoint],
		});
		try {
			const { session, sessionManager: manager } = harness;
			manager.appendMessage({ role: "user", content: "old history".repeat(32_000), timestamp: Date.now() });
			manager.appendMessage(reply(110_000));
			manager.appendMessage({ role: "user", content: "read the clips", timestamp: Date.now() });
			const callId = appendClips(manager);
			const before = manager.buildSessionProjection();
			expect(before.entries[findPendingTurnStart(before.entries)].sourceEntry.id).toBe(callId);
			const weights = computeEntryTokenWeights(before.entries, harness.getModel());
			expect(weights.slice(5, 8)).toEqual([107_520, 154_560, 114_240]);
			session.agent.state.messages = before.messages;
			const requests: string[] = [];
			session.agent.streamFunction = (target, context) => {
				requests.push(JSON.stringify(context.messages));
				const stream = createAssistantMessageEventStream();
				const message = { ...reply(377_043, 116_481), provider: target.provider, api: target.api };
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			};
			await session.prompt("inspect them");
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toContain("old history");
			expect(requests[0]).toContain("checkpoint");
			expect(requests[0]).toContain("local instructions");
			expect(requests[0].match(/"type":"video"/g)).toHaveLength(3);
			expect(requests[0].match(/"type":"toolCall"/g)).toHaveLength(4);
			expect(harness.eventsOfType("compaction_end")).toHaveLength(2);
			expect(JSON.stringify(manager.buildSessionProjection().messages)).not.toContain("video/mp4");
		} finally {
			harness.cleanup();
		}
	});

	it.each(["agentic", "auto", "default"] as const)(
		"compacts history before delivering an hour of %s video despite its static estimate",
		async (processing) => {
			const harness = await createHarness({
				models: [{ ...model, id: "gemini-4-helium", contextWindow: 1_048_576, input: ["text", "video"] }],
				settings: { compaction: settings },
				extensionFactories: [checkpoint],
			});
			try {
				const clip: VideoContent = {
					type: "video",
					data: "dmlkZW8=",
					mimeType: "video/mp4",
					durationSec: 3600,
					...(processing !== "default" && { options: { processing } }),
				};
				let delivered = "";
				harness.setResponses([
					fauxAssistantMessage("old answer"),
					(context) => {
						delivered = JSON.stringify(context.messages);
						return fauxAssistantMessage("inspected");
					},
				]);
				await harness.session.prompt("old history");
				await harness.session.prompt("inspect", { attachments: [clip] });
				expect(delivered).toContain("checkpoint");
				expect(delivered).not.toContain("old history");
				expect(delivered).toContain("video/mp4");
				expect(harness.session.getLastAssistantText()).toBe("inspected");
			} finally {
				harness.cleanup();
			}
		},
	);

	it.each([false, true])(
		"accounts for steering attachments after tool-media compaction (oversized=%s; PSA-328)",
		async (oversized) => {
			const toolClip = clips[0];
			const correctionClip = oversized ? clips[1] : { ...clips[0], options: { ...clips[0].options, endSec: 0.25 } };
			const remainingAtAdmission: Array<number | undefined> = [];
			let remainingAtProvider: number | undefined;
			const tool: AgentTool = {
				name: "read_clip",
				label: "Read clip",
				description: "Returns a video",
				parameters: Type.Object({}),
				execute: async () => ({ content: [toolClip], details: {} }),
			};
			const harness = await createHarness({
				models: [{ ...model, contextWindow: 150_000, input: ["text", "video"] }],
				settings: { compaction: { ...settings, reserveTokens: 30_000 } },
				tools: [tool],
				extensionFactories: [
					checkpoint,
					(pi) => {
						pi.on("session_compact", (event) => {
							event.beforeRequest?.(({ remainingTokens }) => {
								remainingAtAdmission.push(remainingTokens);
							});
						});
						pi.on("session_compact", async () => {
							await harness.session.prompt("Inspect this too", {
								streamingBehavior: "steer",
								attachments: [correctionClip],
							});
						});
					},
				],
			});
			try {
				const prepareRequest = harness.session.agent.prepareRequest;
				expect(prepareRequest).toBeDefined();
				harness.session.agent.prepareRequest = async (request, signal) => {
					const update = await prepareRequest?.(request, signal);
					const context = update?.context ?? request.context;
					return { ...update, context: { ...context, messages: context.messages.slice() } };
				};
				let delivered: Message[] = [];
				harness.setResponses([
					fauxAssistantMessage("old answer"),
					fauxAssistantMessage(fauxToolCall(tool.name, {}), { stopReason: "toolUse" }),
					(context, _options, _state, target) => {
						delivered = context.messages;
						const projection = harness.sessionManager.buildSessionProjection();
						remainingAtProvider = Math.max(
							0,
							target.contextWindow -
								30_000 -
								estimateProjectedContextTokens(projection, undefined, target).tokens,
						);
						return fauxAssistantMessage("inspected");
					},
				]);
				await harness.session.prompt("old history".repeat(6_000));
				await harness.session.prompt("inspect the clip");
				expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
				expect(harness.faux.state.callCount).toBe(oversized ? 2 : 3);
				expect(remainingAtProvider === undefined).toBe(oversized);
				expect(remainingAtAdmission).toEqual(oversized ? [] : [remainingAtProvider]);
				expect(delivered.find((message) => message.role === "toolResult")?.content).toEqual(
					oversized ? undefined : [toolClip],
				);
				expect(delivered.findLast((message) => message.role === "user")?.content).toEqual(
					oversized ? undefined : [{ type: "text", text: "Inspect this too" }, correctionClip],
				);
				const last = harness.session.messages.at(-1);
				expect(last?.role === "assistant" && last.stopReason).toBe(oversized ? "error" : "stop");
				expect(
					last?.role === "assistant" &&
						(last.errorMessage?.includes("Pending media and instructions exceed the fresh context window") ??
							false),
				).toBe(oversized);
			} finally {
				harness.cleanup();
			}
		},
	);

	it.each(["prunes", "inserts"] as const)("checks pending media that host preparation %s", async (edit) => {
		const harness = await createHarness({
			models: [{ ...model, contextWindow: 64_000, input: ["text", "video"] }],
			settings: { compaction: settings },
		});
		onTestFinished(() => harness.cleanup());
		const target = harness.getModel();
		const clip = clips[0];
		expect(estimateMediaTokens(clip, target)).toBeGreaterThan(target.contextWindow);
		const agent = new Agent({
			initialState: { model: target },
			getApiKey: () => "faux-key",
			convertToLlm: harness.session.agent.convertToLlm,
			streamFn: harness.session.agent.streamFunction,
			prepareRequest: ({ context }) => ({
				context: {
					...context,
					messages: context.messages.map((message) =>
						message.role === "user"
							? {
									...message,
									content: edit === "prunes" ? "pruned" : [{ type: "text", text: "inspect" }, clip],
								}
							: message,
					),
				},
			}),
		});
		const custom = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settingsManager: harness.settingsManager,
			modelRuntime: harness.session.modelRuntime,
			resourceLoader: harness.session.resourceLoader,
			cwd: harness.tempDir,
			baseToolsOverride: {},
			initialActiveToolNames: [],
			usesDefaultTools: false,
		});
		onTestFinished(() => custom.dispose());
		let request: Message[] = [];
		harness.setResponses([
			(context) => {
				request = context.messages;
				return fauxAssistantMessage("inspected");
			},
		]);
		await custom.prompt("inspect", edit === "prunes" ? { attachments: [clip] } : undefined);

		expect(harness.faux.state.callCount).toBe(edit === "prunes" ? 1 : 0);
		expect(request.findLast((message) => message.role === "user")?.content).toBe(
			edit === "prunes" ? "pruned" : undefined,
		);
		const last = custom.messages.at(-1);
		expect(last).toMatchObject({ role: "assistant", stopReason: edit === "prunes" ? "stop" : "error" });
		expect(
			last?.role === "assistant" &&
				last.errorMessage?.includes("Pending media and instructions exceed the fresh context window") === true,
		).toBe(edit === "inserts");
	});

	it("dispatches oversized pending media when automatic compaction is disabled", async () => {
		const harness = await createHarness({
			models: [{ ...model, contextWindow: 64_000, input: ["text", "video"] }],
			settings: { compaction: { enabled: false } },
		});
		try {
			const target = harness.getModel();
			expect(estimateMediaTokens(clips[0], target)).toBeGreaterThan(target.contextWindow);
			let request: Message[] = [];
			harness.setResponses([
				(context) => {
					request = context.messages;
					return fauxAssistantMessage("inspected");
				},
			]);
			await harness.session.prompt("inspect", { attachments: [clips[0]] });
			expect(harness.faux.state.callCount).toBe(1);
			expect(request.findLast((message) => message.role === "user")?.content).toContainEqual(clips[0]);
			expect(harness.session.getLastAssistantText()).toBe("inspected");
			expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		} finally {
			harness.cleanup();
		}
	});

	it.each(["static", "mixed"] as const)(
		"rejects oversized deterministic input in a %s turn before compaction",
		async (kind) => {
			const harness = await createHarness({
				models: [{ ...model, contextWindow: 1_048_576, input: ["text", "video"] }],
				settings: { compaction: settings },
			});
			try {
				const clip: VideoContent = { ...clips[0], durationSec: 3600, options: { processing: "static" } };
				const attachments = [clip];
				if (kind === "mixed") {
					attachments.push({ ...clip, options: { processing: "agentic" } });
				}
				harness.setResponses([fauxAssistantMessage("old answer")]);
				await harness.session.prompt("old history");
				await harness.session.prompt("inspect", { attachments });
				expect(harness.faux.state.callCount).toBe(1);
				expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
				const lastMessage = harness.session.messages.at(-1);
				expect(lastMessage?.role).toBe("assistant");
				if (lastMessage?.role !== "assistant") {
					throw new Error("expected assistant message");
				}
				expect(lastMessage.stopReason).toBe("error");
				expect(lastMessage.errorMessage).toMatch(/shorter clip.*lower fps.*lower resolution/);
				expect(JSON.stringify(harness.sessionManager.buildSessionProjection().messages)).toContain("video/mp4");
			} finally {
				harness.cleanup();
			}
		},
	);

	it("prefers comparable modality usage, otherwise reconciles total prompt growth once", () => {
		const manager = SessionManager.inMemory();
		const first = reply(500, 500);
		first.usage.inputTokensByModality = { video: 400, text: 600 };
		manager.appendMessage(first);
		manager.appendMessage({ role: "user", content: [clips[0]], timestamp: Date.now() });
		manager.appendCustomMessageEntry("instructions", "a".repeat(4000), false);
		const second = reply(79_000, 11_000);
		second.usage.inputTokensByModality = { video: 60_400, text: 29_600 };
		manager.appendMessage(second);
		manager.appendMessage({ role: "user", content: [clips[1]], timestamp: Date.now() });
		manager.appendMessage(reply(60_000, 110_000));
		expect(computeEntryTokenWeights(manager.buildSessionProjection().entries)).toEqual([
			1, 60_000, 1000, 1, 79_999, 1,
		]);
		const branch = manager.getBranch();
		expect(findCutPoint(branch, 0, branch.length, 20_000).firstKeptEntryIndex).toBe(5);
		expect(prepareCompaction(branch, settings)?.firstKeptEntryId).toBe(branch[5].id);
	});

	// #1023
	it.each(["openai-codex-responses", "openai-responses"] as const)(
		"accepts a sibling API receipt but does not subtract across physical APIs (second API: %s)",
		(api) => {
			const catalog = getBuiltinModel("openai", "gpt-5.4");
			const target = { ...catalog, contextUsageApis: [catalog.api, "openai-codex-responses"] };
			const manager = SessionManager.inMemory();
			const first = { ...reply(100), provider: target.provider, model: target.id, api: "openai-codex-responses" };
			first.usage.inputTokensByModality = { text: 100 };
			manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
			manager.appendMessage(first);
			const image: ImageContent = { type: "image", data: "AAAA", mimeType: "image/png", width: 1024, height: 1024 };
			manager.appendMessage({ role: "user", content: [image], timestamp: 2 });
			const second = { ...reply(1600), provider: target.provider, model: target.id, api };
			second.usage.inputTokensByModality = { text: 100, image: 1500 };
			manager.appendMessage(second);
			const projection = manager.buildSessionProjection();
			const estimated = estimateMediaTokens(image, target);
			expect(estimated).toBeLessThan(1500);
			expect(estimateProjectedContextTokens(projection, undefined, target).usageTokens).toBe(1600);
			expect(computeEntryTokenWeights(projection.entries, target)).toEqual([
				1,
				1,
				api === first.api ? 1500 : estimated,
				1,
			]);
		},
	);

	it.each(["call", "result"])("does not reserve a batch with an omitted %s", (omitted) => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "x".repeat(400_000), timestamp: 1 });
		manager.appendMessage({ role: "user", content: "read", timestamp: 2 });
		const call = appendClips(manager);
		const result = manager.getBranch().find((e) => e.type === "message" && e.message.role === "toolResult");
		expect(result).toBeDefined();
		if (!result) {
			throw new Error("expected toolResult entry");
		}
		manager.appendContextEdit(omitted === "call" ? call : result.id, null);
		const { entries } = manager.buildSessionProjection();
		expect(
			entries.slice(findPendingTurnStart(entries)).flatMap((entry) => entry.messages.map((m) => m.role)),
		).toEqual(["custom", "custom"]);
		expect(prepareCompaction(manager.getBranch(), { ...settings, keepRecentTokens: 1 })).toBeDefined();
	});

	it("does not charge earlier retained media a second time on the first fresh reply", () => {
		const manager = SessionManager.inMemory();
		const first = manager.appendMessage({ role: "user", content: [clips[0]], timestamp: 1 });
		manager.appendMessage(reply(1200));
		appendClips(manager);
		manager.appendCompaction("checkpoint", first, 116_480);
		const answer = reply(61_300);
		answer.usage.inputTokensByModality = { video: 61_200, text: 100 };
		manager.appendMessage(answer);
		const { entries } = manager.buildSessionProjection();
		expect(computeEntryTokenWeights(entries).reduce((a, b) => a + b, 0)).toBe(61_301);
	});

	it.each(["untouched", "edited media", "edited baseline", "stale baseline"] as const)(
		"uses retained receipts only for their original media span (%s)",
		(history) => {
			const manager = SessionManager.inMemory();
			manager.appendMessage({ role: "user", content: "Before the checkpoint.", timestamp: 1 });
			const prior = reply(100);
			prior.usage.inputTokensByModality = { text: 100 };
			const baseline = manager.appendMessage(
				history === "stale baseline" ? withoutContextUsageAnchor(prior) : prior,
			);
			const media = manager.appendMessage({ role: "user", content: [clips[0]], timestamp: 2 });
			const after = reply(100_100);
			after.usage.inputTokensByModality = { text: 100, video: 100_000 };
			const measured = manager.appendMessage(after);
			manager.appendCompaction("checkpoint", baseline, 100_100);
			if (history === "edited media") {
				manager.appendContextEdit(media, {
					content: [{ ...clips[0], options: { ...clips[0].options, endSec: 15 } }],
				});
			} else if (history === "edited baseline") {
				manager.appendContextEdit(baseline, { content: [{ type: "text", text: "Edited reply." }] });
			}
			manager.appendMessage({ role: "user", content: "Next.", timestamp: 3 });
			const projection = manager.buildSessionProjection();
			const mediaIndex = projection.entries.findIndex(({ sourceEntry }) => sourceEntry.id === media);

			expect(estimateProjectedContextTokens(projection).usageTokens).toBe(0);
			expect(computeEntryTokenWeights(projection.entries)[mediaIndex]).toBe(
				history === "untouched" ? 100_000 : 1200,
			);
			expect(prepareCompaction(manager.getBranch(), settings)?.firstKeptEntryId).toBe(
				history === "untouched" ? measured : undefined,
			);
		},
	);

	it("keeps an independent user prompt after an orphan result without pinning earlier history", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "x".repeat(400_000), timestamp: 1 });
		manager.appendMessage({ role: "user", content: "read", timestamp: 2 });
		const tool = fauxToolCall("read", {});
		const call = manager.appendMessage(fauxAssistantMessage(tool, { stopReason: "toolUse" }));
		manager.appendMessage({
			role: "toolResult",
			toolCallId: tool.id,
			toolName: tool.name,
			content: [{ type: "text", text: "result" }],
			isError: false,
			timestamp: 3,
		});
		manager.appendContextEdit(call, null);
		manager.appendMessage({ role: "user", content: "Continue.", timestamp: 4 });
		const preparation = prepareCompaction(manager.getBranch(), { ...settings, keepRecentTokens: 1 });
		expect(preparation).toBeDefined();
		if (!preparation) {
			throw new Error("expected compaction preparation");
		}
		manager.appendCompaction("checkpoint", preparation.firstKeptEntryId, preparation.tokensBefore);
		expect(manager.buildSessionProjection().messages.filter((m) => m.role === "user")).toEqual([
			{ role: "user", content: "Continue.", timestamp: 4 },
		]);
	});

	it.each(["model", "provider", "edit", "compaction"])(
		"does not carry prompt deltas across a %s boundary",
		(boundary) => {
			const manager = SessionManager.inMemory();
			const id = manager.appendMessage(reply(100));
			if (boundary === "edit") {
				manager.appendContextEdit(id, { content: "edited" });
			}
			if (boundary === "compaction") {
				manager.appendCompaction("checkpoint", id, 100);
				manager.appendMessage(reply(80_000));
			}
			const media = manager.appendMessage({ role: "user", content: [clips[0]], timestamp: Date.now() });
			const answer = reply(80_100);
			if (boundary === "model") {
				answer.model = "other";
			}
			if (boundary === "provider") {
				answer.provider = "other";
			}
			manager.appendMessage(answer);
			const { entries } = manager.buildSessionProjection();
			expect(computeEntryTokenWeights(entries)[entries.findIndex((entry) => entry.sourceEntry.id === media)]).toBe(
				1200,
			);
		},
	);

	it("uses the fresh prompt alone for a retained batch's first receipt", () => {
		const manager = SessionManager.inMemory();
		const call = appendClips(manager);
		manager.appendCompaction("checkpoint", call, 116_480);
		manager.appendMessage(reply(377_043));
		const weights = computeEntryTokenWeights(manager.buildSessionProjection().entries);
		expect(weights.reduce((a, b) => a + b, 0)).toBe(377_044);
		expect(
			prepareCompaction(manager.getBranch(), settings)?.messagesToSummarize.some(
				(message) => message.role === "toolResult",
			),
		).toBe(true);
	});
});
