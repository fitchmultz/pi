import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall, type VideoContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../../src/core/extensions/index.ts";
import { type ModelRoute, type ModelRouteRequest, VIRTUAL_MODEL_STATE_ENTRY } from "../../src/core/virtual-models.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const echoTool: AgentTool = {
	name: "echo",
	label: "Echo",
	description: "Echo text back",
	parameters: Type.Object({ text: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "echoed" }], details: {} }),
};

type Route = (request: ModelRouteRequest, ctx: ExtensionContext) => ModelRoute;

/** Router used by these tests: new user turns pick by thinking level, everything else stays put. */
const defaultRoute: Route = (request, ctx) => {
	const find = (id: string) => ctx.modelRegistry.find("faux", id)!;
	if (request.reason === "direct") return { model: find("large"), thinkingLevel: "low" };
	const sticky = request.failed ?? request.previous;
	if (request.reason !== "user" && sticky) {
		return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? "high" };
	}
	return request.thinkingLevel === "high"
		? { model: find("large"), thinkingLevel: "high" }
		: { model: find("small"), thinkingLevel: "off" };
};

describe("AgentSession virtual models", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function createRoutedHarness(route: Route = defaultRoute, options: HarnessOptions = {}, contextWindow = 1000) {
		const requests: ModelRouteRequest[] = [];
		const harness = await createHarness({
			...options,
			models: options.models ?? [
				{ id: "small", contextWindow: 1000 },
				{ id: "large", contextWindow: 50_000, maxTokens: 4000, reasoning: true },
			],
			tools: [echoTool],
			extensionFactories: [
				...(options.extensionFactories ?? []),
				(pi) => {
					pi.registerVirtualModel({
						provider: "router",
						id: "auto",
						name: "Auto",
						thinkingLevels: ["low", "high"],
						contextWindow,
						input: ["text", "image", "video"],
						route(request, ctx) {
							requests.push(request);
							return route(request, ctx);
						},
					});
				},
			],
		});
		harnesses.push(harness);
		// Stream through the runtime, which records the thinking level on responses.
		const runtime = harness.session.modelRuntime;
		harness.session.agent.streamFunction = (model, context, options) => runtime.streamSimple(model, context, options);
		await harness.session.setModel(runtime.getModel("router", "auto")!);
		harness.session.setThinkingLevel("high");
		const reasons = () => requests.map((request) => request.reason);
		/** Physical model and thinking level recorded on each response. */
		const dispatched = () =>
			harness.session.messages.flatMap((message) =>
				message.role === "assistant" ? [`${message.provider}/${message.model}:${message.thinkingLevel}`] : [],
			);
		return { harness, requests, reasons, dispatched };
	}

	it("routes each request, including retries, while the selection stays virtual", async () => {
		const { harness, requests, reasons, dispatched } = await createRoutedHarness(defaultRoute, {
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("hello");

		expect(reasons()).toEqual(["user", "retry", "continuation"]);
		expect(requests[1].failed?.message.errorMessage).toBe("overloaded_error");
		expect(requests[2].previous?.model.id).toBe("large");
		expect(dispatched()).toEqual(["faux/large:high", "faux/large:high"]);
		expect(harness.session.model).toMatchObject({ provider: "router", id: "auto" });
		expect(harness.session.thinkingLevel).toBe("high");
		// Limits come from the physical model that produced the latest response, not the virtual model.
		expect(harness.session.getContextUsage()?.contextWindow).toBe(50_000);
		const last = harness.session.messages.findLast((message) => message.role === "assistant");
		expect(harness.session.getContextUsage()?.tokens).toBe(last?.usage.totalTokens);
	});

	it("retries the first request of a turn on the model routed for that turn", async () => {
		const { harness, requests, reasons, dispatched } = await createRoutedHarness(defaultRoute, {
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harness.session.setThinkingLevel("low");
		harness.setResponses([
			fauxAssistantMessage("easy answer"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("hard answer"),
		]);
		await harness.session.prompt("easy");
		harness.session.setThinkingLevel("high");

		await harness.session.prompt("hard");

		expect(reasons()).toEqual(["user", "user", "retry"]);
		// The retry reports the failed request on large next to the small response of the previous turn.
		expect(requests[2].failed?.model.id).toBe("large");
		expect(requests[2].previous?.model.id).toBe("small");
		expect(dispatched()).toEqual(["faux/small:off", "faux/large:high"]);
	});

	it("routes the compact-and-retry after a truncated response as a retry", async () => {
		const { harness, requests, reasons } = await createRoutedHarness(defaultRoute, {
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "overflow compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harness.setResponses([
			() => fauxAssistantMessage("x".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["overflow"]);
		// Compaction may fold the prompt into the summary, so the retry is not a new user turn.
		expect(reasons()).toEqual(["user", "retry"]);
		expect(requests[1].failed?.model.id).toBe("large");
		expect(requests[1].failed?.message.stopReason).toBe("length");
	});

	it("routes requests after extension messages as continuations", async () => {
		const { harness, reasons } = await createRoutedHarness(defaultRoute, {
			extensionFactories: [
				(pi) => {
					let continued = false;
					pi.on("agent_before_settle", () => {
						if (continued) return undefined;
						continued = true;
						return {
							entries: [{ type: "custom_message", customType: "nudge", content: "Keep going.", display: false }],
							continue: true,
						};
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

		await harness.session.prompt("hello");

		// The hidden custom message becomes a user message for the model, but the user did not write it.
		expect(reasons()).toEqual(["user", "continuation"]);
	});

	it("routes the first request of a prompt as a user turn when extension messages follow the prompt", async () => {
		const { harness, reasons } = await createRoutedHarness(defaultRoute, {
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => ({
						message: { customType: "context", content: "Extra context.", display: false },
					}));
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

		await harness.session.prompt("hello");
		await harness.session.prompt("again");

		// The context ends with the extension message, but the request answers the user's prompt.
		expect(harness.session.messages.at(-2)?.role).toBe("custom");
		expect(reasons()).toEqual(["user", "user"]);
	});

	it("ends the run with an error response when routing fails and keeps the last physical limits", async () => {
		let fail = false;
		const { harness } = await createRoutedHarness((request, ctx) => {
			if (fail) throw new Error("router unavailable");
			return defaultRoute(request, ctx);
		});
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("hello");

		fail = true;
		await harness.session.prompt("again");

		expect(harness.session.messages.at(-1)).toMatchObject({
			role: "assistant",
			provider: "router",
			model: "auto",
			stopReason: "error",
			errorMessage: expect.stringContaining("router unavailable"),
		});
		expect(harness.faux.state.callCount).toBe(1);
		// The failed attempt names the virtual model, whose declared window is 1k; the large model's 50k applies.
		expect(harness.session.getContextUsage()?.contextWindow).toBe(50_000);
	});

	it("checks compaction against the physical model that produced the response", async () => {
		const { harness } = await createRoutedHarness();
		harness.setResponses([fauxAssistantMessage("short answer"), fauxAssistantMessage("long answer")]);
		await harness.session.prompt("hello");

		// About 20k tokens exceed the virtual model's declared 1k window but fit the large model's 50k.
		await harness.session.prompt("x".repeat(80_000));

		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("keeps the failed route through overflow recovery and releases it after cancellation", async () => {
		const windows: (number | undefined)[] = [];
		const { harness } = await createRoutedHarness(defaultRoute, {
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (_, ctx) => {
						windows.push(ctx.getContextUsage()?.contextWindow);
						return { cancel: true };
					});
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage("ok"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
		]);
		await harness.session.prompt("one");
		harness.session.setThinkingLevel("low");
		await harness.session.prompt("two");
		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["overflow"]);
		expect(windows).toEqual([1000]);
		expect(harness.session.getContextUsage()?.contextWindow).toBe(50_000);
	});

	it("compacts before a request routed to a model with a smaller window", async () => {
		const observations: unknown[] = [];
		const record = (ctx: ExtensionContext) => {
			observations.push([ctx.model?.id, ctx.getContextModel?.()?.id, ctx.getContextUsage()?.contextWindow]);
		};
		const { harness, dispatched } = await createRoutedHarness(defaultRoute, {
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }, ctx) => {
						record(ctx);
						return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore } };
					});
					pi.on("context", (_, ctx) => record(ctx));
					pi.on("turn_end", (_, ctx) => record(ctx));
				},
			],
		});
		let compactedBeforeSmall = false;
		harness.setResponses([
			fauxAssistantMessage("y".repeat(8000)),
			() => {
				compactedBeforeSmall = harness.eventsOfType("compaction_end").length === 1;
				return fauxAssistantMessage("small answer");
			},
		]);
		await harness.session.prompt("hello");
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);

		// About 2k tokens fit the large model that answered last, but not the small model's 1k window.
		harness.session.setThinkingLevel("low");
		await harness.session.prompt("next");

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold"]);
		expect(compactedBeforeSmall).toBe(true);
		expect(dispatched().at(-1)).toBe("faux/small:off");
		expect(observations).toEqual([
			["auto", "large", 50_000],
			["auto", "large", 50_000],
			["auto", "small", 1000],
			["auto", "small", 1000],
			["auto", "small", 1000],
		]);
	});

	it("compacts between turns of a run when the next request is routed to a smaller window", async () => {
		const route: Route = (request, ctx) =>
			request.reason === "continuation"
				? { model: ctx.modelRegistry.find("faux", "small")!, thinkingLevel: "off" }
				: defaultRoute(request, ctx);
		const { harness, dispatched } = await createRoutedHarness(route, {
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		let compactedBeforeSmall = false;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			() => {
				compactedBeforeSmall = harness.eventsOfType("compaction_end").length === 1;
				return fauxAssistantMessage("small answer");
			},
		]);

		// About 2k tokens fit the large model of the first turn, but not the small model of the second.
		await harness.session.prompt("x".repeat(8000));

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold"]);
		expect(compactedBeforeSmall).toBe(true);
		expect(dispatched()).toEqual(["faux/large:high", "faux/small:off"]);
	});

	it.each(["before dispatch", "after reply"] as const)(
		"uses the routed model's compaction settings %s",
		async (when) => {
			let remainingTokens: number | undefined;
			const { harness } = await createRoutedHarness(defaultRoute, {
				models: [
					{ id: "small", contextWindow: 12_000 },
					{ id: "large", contextWindow: 50_000, reasoning: true },
				],
				settings: {
					compaction: {
						keepRecentTokens: 1,
						reserveTokens: 0,
						modelOverrides: {
							"router/auto": { reserveTokens: 100, keepRecentTokens: 50_000 },
							"faux/small": { reserveTokens: 9_000, keepRecentTokens: 1 },
						},
					},
				},
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
							compaction: { summary: "compacted", firstKeptEntryId, tokensBefore },
						}));
						pi.on("session_compact", (event) => {
							event.beforeRequest?.((admission) => {
								remainingTokens = admission.remainingTokens;
							});
						});
					},
				],
			});
			const providerRequests: Array<{ compacted: boolean; remainingTokens: number | undefined }> = [];
			harness.setResponses([
				fauxAssistantMessage(when === "before dispatch" ? "x".repeat(16_000) : "seeded"),
				(context) => {
					providerRequests.push({
						compacted: context.messages.some((message) => getMessageText(message).includes("compacted")),
						remainingTokens,
					});
					return fauxAssistantMessage(when === "after reply" ? "x".repeat(16_000) : "done");
				},
			]);
			await harness.session.prompt("seed");
			harness.session.setThinkingLevel("low");
			await harness.session.prompt("continue");

			if (when === "before dispatch") {
				expect(providerRequests).toEqual([{ compacted: true, remainingTokens: expect.any(Number) }]);
				expect(remainingTokens).toBeGreaterThan(0);
				expect(remainingTokens).toBeLessThan(3_000);
			} else {
				expect(providerRequests).toEqual([{ compacted: false, remainingTokens: undefined }]);
				expect(harness.eventsOfType("compaction_end").map((event) => event.result?.summary)).toEqual(["compacted"]);
			}
			expect(harness.session.model?.id).toBe("auto");
		},
	);

	it.each([
		{ mode: "all", earlier: false },
		{ mode: "all", earlier: true },
		{ mode: "one-at-a-time", earlier: true },
	] as const)(
		"admits compaction steering before routed dispatch ($mode, earlier=$earlier; PSA-328)",
		async ({ mode, earlier }) => {
			const before = "steering before routing";
			const late = "report during routed compaction";
			const modelReport = "[extension] report during routed compaction [/extension]";
			let pending: string[] | undefined;
			const route: Route = (request, ctx) =>
				request.previous?.model.id === "large"
					? { model: ctx.modelRegistry.find("faux", "small")!, thinkingLevel: "off" }
					: defaultRoute(request, ctx);
			const { harness, requests } = await createRoutedHarness(route, {
				models: [
					{ id: "small", contextWindow: 12_000 },
					{ id: "large", contextWindow: 50_000, maxTokens: 4000, reasoning: true },
				],
				settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
				extensionFactories: [
					(pi) => {
						pi.on("turn_end", async ({ toolResults }) => {
							if (earlier && toolResults.length) {
								await harness.session.prompt(before, { streamingBehavior: "steer" });
							}
						});
						pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
							compaction: { summary: "compacted", firstKeptEntryId, tokensBefore },
						}));
						pi.on("session_compact", async (event) => {
							await pi.sendMessage(
								{ customType: "report", content: late, display: false },
								{ deliverAs: "steer" },
							);
							pending = event.pendingMessages?.map(getMessageText);
						});
					},
				],
			});
			harness.session.setSteeringMode(mode);
			const inputs: string[][] = [];
			const models: string[] = [];
			const record: FauxResponseStep = (context, _options, _state, model) => {
				models.push(model.id);
				inputs.push(context.messages.filter((message) => message.role === "user").map(getMessageText));
				return fauxAssistantMessage("done");
			};
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
				record,
				record,
			]);

			await harness.session.prompt("x".repeat(64_000));

			const oneAtATime = mode === "one-at-a-time";
			expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
			expect(pending).toEqual(oneAtATime ? [] : [late]);
			expect(inputs.map((texts) => texts.filter((text) => text === before || text === modelReport))).toEqual(
				oneAtATime ? [[before], [before, modelReport]] : [earlier ? [before, modelReport] : [modelReport]],
			);
			expect(requests).toHaveLength(oneAtATime ? 3 : 2);
			expect(models).toEqual(oneAtATime ? ["small", "small"] : ["small"]);
		},
	);

	it("routes a late preflight clip as user input and saves only the final route state (PSA-329)", async () => {
		const clip: VideoContent = { type: "video", data: "dmlkZW8=", mimeType: "video/mp4", durationSec: 1 };
		let admission: { model: string | undefined; remainingTokens: number | undefined } | undefined;
		const route: Route = (request, ctx) => {
			const hasClip = request.messages.some(
				(message) =>
					message.role === "user" &&
					typeof message.content !== "string" &&
					message.content.some((part) => part.type === "video"),
			);
			const small = request.reason === "continuation" && !hasClip;
			return {
				model: ctx.modelRegistry.find("faux", small ? "small" : "large")!,
				thinkingLevel: "off",
				state: { phase: hasClip ? "media" : small ? "preflight" : "initial" },
			};
		};
		const { harness, requests, reasons } = await createRoutedHarness(route, {
			models: [
				{ id: "small", contextWindow: 1000, input: ["text"] },
				{ id: "large", contextWindow: 50_000, input: ["text", "video"] },
			],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "compacted", firstKeptEntryId, tokensBefore },
					}));
					pi.on("session_compact", async (event, ctx) => {
						event.beforeRequest?.(({ remainingTokens }) => {
							admission = { model: ctx.getContextModel?.()?.id, remainingTokens };
						});
						await harness.session.prompt("Also inspect this clip", {
							streamingBehavior: "steer",
							attachments: [clip],
						});
					});
				},
			],
		});
		let dispatched = "";
		let attachment: unknown;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			(context, _options, _state, model) => {
				dispatched = model.id;
				attachment = context.messages.findLast((message) => message.role === "user")?.content;
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("x".repeat(8000));

		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
		expect(reasons()).toEqual(["user", "continuation", "user"]);
		expect(requests.slice(1).map((request) => request.state)).toEqual([{ phase: "initial" }, { phase: "initial" }]);
		expect(
			harness.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY ? [entry.data] : [],
				),
		).toEqual([
			{ provider: "router", modelId: "auto", state: { phase: "initial" } },
			{ provider: "router", modelId: "auto", state: { phase: "media" } },
		]);
		expect(dispatched).toBe("large");
		expect(attachment).toContainEqual(clip);
		expect(admission?.model).toBe("large");
		expect(admission?.remainingTokens).toBeGreaterThan(1000);
	});

	it("projects the session once per request under a virtual selection", async () => {
		const { harness } = await createRoutedHarness();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const projections = vi.spyOn(harness.sessionManager, "buildSessionProjection");
		const accountingProjections = vi.spyOn(harness.sessionManager, "_buildSessionProjectionReadonly");

		await harness.session.prompt("hello");

		// One per request and one between turns. The final compaction check builds a read-only projection.
		expect(projections).toHaveBeenCalledTimes(3);
		expect(accountingProjections).toHaveBeenCalledTimes(1);
	});

	it.each(["input hook", "message_start"] as const)(
		"admits steering that finishes its %s before a routed request after compaction (PSA-330)",
		async (source) => {
			const input = Promise.withResolvers<void>();
			const firstProvider = Promise.withResolvers<void>();
			const errors = vi.fn();
			const admission: string[][] = [];
			const { harness } = await createRoutedHarness(
				(_request, ctx) => ({ model: ctx.modelRegistry.find("faux", "small")!, thinkingLevel: "off" }),
				{
					models: [{ id: "small", contextWindow: 4000, maxTokens: 200 }],
					settings: { compaction: { keepRecentTokens: 100, reserveTokens: 500 } },
					extensionFactories: [
						(pi) => {
							pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
								compaction: { summary: "summary", firstKeptEntryId, tokensBefore },
							}));
							pi.on("session_compact", async (event) => {
								event.beforeRequest?.(({ pendingMessages }) => {
									admission.push(pendingMessages.map(getMessageText));
									pi.sendMessage(
										{ customType: "report", content: "ready report", display: false },
										{ deliverAs: "steer" },
									);
								});
								if (source === "message_start") {
									event.beforeRequest?.(async () => {
										await firstProvider.promise;
										throw new Error("admission observer failed");
									});
								}
								if (source === "input hook") {
									pi.sendUserMessage("late correction", { deliverAs: "steer" });
								} else {
									await harness.session.steer("selected correction");
								}
							});
							pi.on("input", async (event) => {
								if (source === "input hook" && event.text === "late correction") await input.promise;
								return { action: "continue" };
							});
							pi.on("message_start", async (event) => {
								if (source === "message_start" && getMessageText(event.message) === "selected correction") {
									await harness.session.steer("late correction");
								}
							});
						},
					],
				},
				200_000,
			);
			const model = harness.session.model!;
			harness.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
			harness.sessionManager.appendMessage({
				...fauxAssistantMessage("x".repeat(14_000)),
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
			harness.session.agent.state.messages = harness.sessionManager.buildSessionProjection().messages;
			harness.session.setSteeringMode("all");
			await harness.session.bindExtensions({ onError: errors });
			harness.session.subscribe((event) => {
				if (event.type === "compaction_end") input.resolve();
			});
			const requests: string[][] = [];
			const record: FauxResponseStep = (context) => {
				requests.push(context.messages.map(getMessageText));
				firstProvider.resolve();
				return fauxAssistantMessage("done");
			};
			harness.setResponses([record, record, record]);

			await harness.session.prompt("new request");

			expect(requests).toHaveLength(1);
			const report = "[extension] ready report [/extension]";
			expect(requests[0]?.slice(source === "input hook" ? -3 : -4)).toEqual(
				source === "input hook"
					? ["new request", "[extension] late correction [/extension]", report]
					: ["new request", "selected correction", "late correction", report],
			);
			expect(admission).toHaveLength(1);
			if (source === "message_start") {
				expect(admission).toEqual([["late correction"]]);
				expect(errors).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ event: "session_compact", error: "admission observer failed" }),
				);
			}
		},
	);

	it("stores router state on the branch and passes it to later requests", async () => {
		const states: unknown[] = [];
		const { harness, reasons } = await createRoutedHarness(
			(request, ctx) => {
				states.push(request.state);
				const turns = (request.state as { turns: number } | undefined)?.turns ?? 0;
				const route = defaultRoute(request, ctx);
				// Returning request.state keeps it without storing it again. Direct requests neither get nor store state.
				if (request.reason === "continuation") return { ...route, state: request.state };
				return { ...route, state: { turns: turns + 1 } };
			},
			{ settings: { compaction: { keepRecentTokens: 1 } } },
		);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
			fauxAssistantMessage("summary"),
			fauxAssistantMessage("summary"),
		]);

		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const stored = () =>
			harness.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY ? [entry.data] : [],
				);
		expect(stored()).toEqual([
			{ provider: "router", modelId: "auto", state: { turns: 1 } },
			{ provider: "router", modelId: "auto", state: { turns: 2 } },
		]);

		await harness.session.compact();

		expect(reasons()).toEqual(["user", "continuation", "user", "direct"]);
		expect(states).toEqual([undefined, { turns: 1 }, { turns: 1 }, undefined]);
		expect(stored()).toHaveLength(2);
	});

	it("does not route compactions that an extension supplies", async () => {
		const route: Route = (request, ctx) => {
			if (request.reason === "direct") throw new Error("router unavailable");
			return defaultRoute(request, ctx);
		};
		const { harness, reasons } = await createRoutedHarness(route, {
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "extension summary", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const result = await harness.session.compact();

		expect(result.summary).toBe("extension summary");
		expect(reasons()).toEqual(["user", "user"]);
	});

	it("routes compaction summaries to the resolved model", async () => {
		const summaries: string[] = [];
		const { harness, reasons } = await createRoutedHarness(defaultRoute, {
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		const summary: FauxResponseStep = (_context, options, _state, model) => {
			summaries.push(`${model.id}:${options?.reasoning ?? "off"}`);
			return fauxAssistantMessage("summary");
		};
		// Compaction summarizes the history and the split turn prefix with one routed model.
		harness.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("second answer"),
			summary,
			summary,
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary");
		expect(reasons()).toEqual(["user", "user", "direct"]);
		// The router's model and thinking level apply. The provider layer sizes output from that model.
		expect(summaries).toEqual(["large:low", "large:low"]);
	});
});
