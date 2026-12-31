import type { Interactions } from "@google/genai";
import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/api/google-interactions.ts";
import type { AssistantMessage, FetchFunction, Model, SimpleStreamOptions } from "../src/types.ts";
import { isRecoverableLength } from "../src/utils/overflow.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	answer,
	begin,
	completed,
	delta,
	end,
	initial,
	model,
	next,
	parseCreateBody,
	prompt,
	rejection,
	sendInteraction,
	sse,
	stub,
	tool,
	toolResult,
} from "./google-interactions-fixtures.ts";

describe("Google Interactions foreground continuation", () => {
	it.each([true, false])(
		"retries a rate-limited continuation with store=%s and prices each hop without inflating context",
		async (store) => {
			const first = sse(
				begin(0, { type: "model_output" }),
				{
					...delta(0, { type: "text", text: "Part 1" }),
					metadata: { total_usage: { total_input_tokens: 1200, total_output_tokens: 40 } },
				},
				end(0),
				completed("hop-1", "requires_continuation", {
					continuation_token: "token-1",
					service_tier: "flex",
					usage: {
						initial_input_tokens: 1000,
						total_input_tokens: 1200,
						input_tokens_by_modality: [
							{ modality: "video", tokens: 900 },
							{ modality: "text", tokens: 100 },
						],
						cached_tokens_by_modality: [{ modality: "video", tokens: 900 }],
						total_cached_tokens: 900,
						total_output_tokens: 40,
						total_thought_tokens: 10,
						total_tool_use_tokens: 100,
					},
				}),
			);
			const second = sse(
				begin(0, { type: "model_output" }),
				{
					...delta(0, { type: "text", text: " part 2" }),
					metadata: { total_usage: { total_input_tokens: 1100, total_output_tokens: 30 } },
				},
				end(0),
				completed("hop-2", "completed", {
					usage: {
						total_input_tokens: 1100,
						total_cached_tokens: 1000,
						input_tokens_by_modality: [{ modality: "text", tokens: 1100 }],
						total_output_tokens: 30,
						total_thought_tokens: 20,
						total_tool_use_tokens: 25,
						total_tokens: 1175,
					},
				}),
			);
			second.headers.set("x-gemini-service-tier", "priority");
			const rateLimit = rejection(429, "Rate limited");
			rateLimit.headers.set("retry-after", "0");
			const { send, bodies } = stub(first, rateLimit, second, answer("later"));
			const result = await send([initial], { store, maxRetries: 1 }).result();
			expect(result.stopReason).toBe("stop");
			expect(result.responseId).toBe("hop-2");
			expect(result.content).toEqual([
				{ type: "text", text: "Part 1" },
				{ type: "text", text: " part 2" },
			]);
			expect(result.usage).toMatchObject({
				input: 100,
				cacheRead: 900,
				inputTokensByModality: { video: 900, text: 100 },
				output: 100,
				reasoning: 30,
				totalTokens: 1225,
			});
			expect(result.usage.cost.input).toBeCloseTo((400 * 3 * 0.5 + 125 * 3 * 1.8) / 1e6, 13);
			expect(result.usage.cost.output).toBeCloseTo((50 * 15 * 0.5 + 50 * 15 * 1.8) / 1e6, 13);
			expect(result.usage.cost.cacheRead).toBeCloseTo((900 * 0.15 * 0.5 + 1000 * 0.15 * 1.8) / 1e6, 13);
			expect(bodies[1].continuation_token).toBe("token-1");
			expect(bodies[1].previous_interaction_id).toBe(store ? "hop-1" : undefined);
			expect(bodies[1].input).toEqual(store ? undefined : bodies[0].input);
			expect(bodies[2]).toEqual(bodies[1]);
			await send([initial, result, next], { store }).result();
			expect(bodies[3].previous_interaction_id).toBe(store ? "hop-2" : undefined);
		},
	);

	it.each([true, false])(
		"continues a dropped foreground checkpoint with store=%s through Pi's HTTP retry policy",
		async (store) => {
			const limited = rejection(429, "Rate limited");
			limited.headers.set("retry-after", "0");
			const { send, bodies } = stub(
				sse(begin(0, { type: "thought", signature: "signed" }), end(0), {
					event_type: "interaction.status_update",
					interaction_id: "owner",
					status: "in_progress",
					continuation_token: "checkpoint",
					usage: { total_input_tokens: 40, total_thought_tokens: 20 },
				}),
				limited,
				sse(
					begin(0, { type: "model_output" }),
					delta(0, { type: "text", text: "continued" }),
					end(0),
					completed("final", "completed", { usage: { total_input_tokens: 60, total_output_tokens: 4 } }),
				),
			);
			const result = await send([initial], { store, background: false, maxRetries: 1 }).result();
			expect(result).toMatchObject({
				stopReason: "stop",
				responseId: "final",
				usage: { input: 40, output: 24, reasoning: 20, totalTokens: 64 },
				content: [
					{ type: "thinking", thinkingSignature: "signed" },
					{ type: "text", text: "continued" },
				],
			});
			expect(result.googleInteractionsReplay?.steps.map((step) => step.type)).toEqual(["thought", "model_output"]);
			expect(bodies).toHaveLength(3);
			expect(bodies[1].previous_interaction_id).toBe(store ? "owner" : undefined);
			expect(bodies[1].input).toEqual(store ? undefined : bodies[0].input);
			expect(bodies[1].continuation_token).toBe("checkpoint");
			expect(bodies[2]).toEqual(bodies[1]);
		},
	);

	const checkpoint: Interactions.InteractionStatusUpdate = {
		event_type: "interaction.status_update",
		interaction_id: "owner",
		status: "in_progress",
		continuation_token: "old",
	};
	const openCall = begin(0, { type: "function_call", name: tool.name, id: "call", arguments: {} });
	it.each<{
		name: string;
		events: Interactions.InteractionSSEEvent[];
		stopReason: "error" | "length";
		rawStopReason?: string;
		disableContinuation?: true;
	}>([
		{ name: "newer output than the checkpoint", events: [checkpoint, openCall], stopReason: "error" },
		{ name: "an open tool call at the checkpoint", events: [openCall, checkpoint], stopReason: "error" },
		{
			name: "a terminal snapshot without a token",
			events: [checkpoint, completed("owner", "requires_continuation")],
			stopReason: "length",
			rawStopReason: "requires_continuation",
		},
		{
			name: "a terminal SSE error",
			events: [checkpoint, { event_type: "error", error: { code: "quota_exceeded", message: "Quota exceeded" } }],
			stopReason: "error",
			rawStopReason: "quota_exceeded",
		},
		{
			name: "continuation disabled",
			events: [checkpoint],
			stopReason: "error",
			disableContinuation: true,
		},
	])(
		"does not reuse a checkpoint after $name",
		async ({ events, stopReason, rawStopReason, disableContinuation = false }) => {
			const { send, requests } = stub(sse(...events));
			const result = await send([initial], { store: false, disableContinuation }).result();
			expect(result.stopReason).toBe(stopReason);
			expect(result.rawStopReason).toBe(rawStopReason);
			expect(requests).toHaveLength(1);
		},
	);

	it("stops at Google's 16-segment foreground budget even if the provider keeps issuing new tokens", async () => {
		const { send, requests } = stub(
			...Array.from({ length: 17 }, (_, index) =>
				sse(
					completed(`hop-${index + 1}`, "requires_continuation", {
						continuation_token: `token-${index + 1}`,
					}),
				),
			),
		);
		expect(await send([initial]).result()).toMatchObject({
			stopReason: "length",
			rawStopReason: "requires_continuation",
			responseId: "hop-16",
		});
		expect(requests).toHaveLength(16);
	});

	it.each([
		{ finalStatus: "completed" as const, expectedStop: "stop" as const },
		{ finalStatus: "requires_action" as const, expectedStop: "toolUse" as const },
	])(
		"recovers clamped empty-reply incomplete turns under streamSimple into $finalStatus and updates threadState and usage",
		async ({ finalStatus, expectedStop }) => {
			const narrowModel: Model<"google-interactions"> = { ...model, contextWindow: 400_000, maxTokens: 65_536 };
			// Prior measured usage + large unmeasured trailing message clamps Hop 1 below 65,536,
			// while Hop 1's reported initial_input_tokens proves plenty of exact context room.
			const prior: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: narrowModel.api,
				provider: narrowModel.provider,
				model: narrowModel.id,
				usage: {
					input: 200_000,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 200_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			};
			const bigFollowUp = prompt("x".repeat(140_000 * 3.5)); // 140k estimated trailing -> margin 21k -> Hop 1 clamped to 39,000
			const hop1 = sse(
				completed("inc-hop-1", "incomplete", {
					continuation_token: "inc-token-1",
					usage: {
						initial_input_tokens: 310_000,
						total_input_tokens: 310_000,
						total_cached_tokens: 300_000,
						total_output_tokens: 30_000,
						total_thought_tokens: 9_000,
						total_tokens: 349_000,
					},
				}),
			);
			const hop2 =
				finalStatus === "completed"
					? sse(
							begin(0, { type: "model_output" }),
							delta(0, { type: "text", text: "Recovered answer" }),
							end(0),
							completed("rec-hop-2", "completed", {
								usage: {
									total_input_tokens: 349_000,
									total_cached_tokens: 340_000,
									total_output_tokens: 5_000,
									total_thought_tokens: 1_000,
									total_tokens: 355_000,
								},
							}),
						)
					: sse(
							begin(0, { type: "function_call", name: tool.name, id: "call-1", arguments: { region: "west" } }),
							end(0),
							completed("rec-hop-2", "requires_action", {
								usage: {
									total_input_tokens: 349_000,
									total_cached_tokens: 340_000,
									total_output_tokens: 5_000,
									total_thought_tokens: 1_000,
									total_tokens: 355_000,
								},
							}),
						);
			const { fetch, bodies, sessionId } = stub(hop1, hop2, answer("chained-after-recovery"));
			const result = await streamSimple(
				narrowModel,
				normalizeContext({ tools: [tool], messages: [initial, prior, bigFollowUp] }),
				{ apiKey: "offline-key", fetch, sessionId, maxRetries: 0 },
			).result();
			expect(result.stopReason).toBe(expectedStop);
			expect(result.responseId).toBe("rec-hop-2");
			expect(bodies[0].generation_config?.max_output_tokens).toBe(39_000);
			expect(bodies[1]).toMatchObject({
				previous_interaction_id: "inc-hop-1",
				continuation_token: "inc-token-1",
				generation_config: { max_output_tokens: 65_536 },
			});
			expect(bodies[1].input).toBeUndefined();
			expect(result.usage).toMatchObject({
				input: 10_000,
				cacheRead: 300_000,
				output: 45_000,
				reasoning: 10_000,
				totalTokens: 355_000,
			});
			expect(result.usage.cost.input).toBeCloseTo(((10_000 + 9_000) * 3) / 1e6, 13);
			expect(result.usage.cost.cacheRead).toBeCloseTo(((300_000 + 340_000) * 0.15) / 1e6, 13);
			expect(result.usage.cost.output).toBeCloseTo((45_000 * 15) / 1e6, 13);
			const nextMessages =
				finalStatus === "requires_action"
					? [initial, prior, bigFollowUp, result, toolResult()]
					: [initial, prior, bigFollowUp, result, next];
			const chained = await streamSimple(narrowModel, normalizeContext({ tools: [tool], messages: nextMessages }), {
				apiKey: "offline-key",
				fetch,
				sessionId,
				maxRetries: 0,
			}).result();
			expect(chained.stopReason).toBe("stop");
			expect(bodies[2].previous_interaction_id).toBe("rec-hop-2");
		},
	);

	it("allows at most one bounded Long Decode extension hop on default 65,536 empty-reply incomplete within contextWindow", async () => {
		const narrowModel: Model<"google-interactions"> = { ...model, contextWindow: 400_000, maxTokens: 65_536 };
		// At least half the budget was spent on reasoning, so this can extend to 131,072.
		const fullRoomStub = stub(
			sse(
				completed("ext-1", "incomplete", {
					continuation_token: "tok-1",
					usage: {
						initial_input_tokens: 200_000,
						total_input_tokens: 200_000,
						total_output_tokens: 32_768,
						total_thought_tokens: 32_768,
					},
				}),
			),
			answer("ext-2", "Done after extension"),
		);
		const recovered = await streamSimple(narrowModel, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: fullRoomStub.fetch,
			maxRetries: 0,
		}).result();
		expect(recovered.stopReason).toBe("stop");
		expect(recovered.content).toEqual([{ type: "text", text: "Done after extension" }]);
		expect(fullRoomStub.bodies[0].generation_config?.max_output_tokens).toBe(65_536);
		expect(fullRoomStub.bodies[1].generation_config?.max_output_tokens).toBe(131_072);

		// Tight room (100,000) -> caps extension at exactContextRoom and does NOT extend a second time.
		const tightStub = stub(
			sse(
				completed("tight-1", "incomplete", {
					continuation_token: "tok-1",
					usage: {
						initial_input_tokens: 300_000,
						total_input_tokens: 300_000,
						total_thought_tokens: 65_536,
					},
				}),
			),
			sse(
				completed("tight-2", "incomplete", {
					continuation_token: "tok-2",
					usage: {
						total_input_tokens: 365_536,
						total_thought_tokens: 34_464,
					},
				}),
			),
		);
		const capped = await streamSimple(narrowModel, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: tightStub.fetch,
			maxRetries: 0,
		}).result();
		expect(capped).toMatchObject({
			stopReason: "length",
			rawStopReason: "incomplete",
			responseId: "tight-2",
			errorMessage: "Response was truncated because available context limited output to 100,000 tokens.",
		});
		expect(tightStub.bodies).toHaveLength(2);
		expect(tightStub.bodies[1].generation_config?.max_output_tokens).toBe(100_000);

		// Even with plenty of room, never extends a second time beyond 2 * model.maxTokens.
		const singleExtStub = stub(
			sse(
				completed("one-1", "incomplete", {
					continuation_token: "tok-1",
					usage: {
						initial_input_tokens: 100_000,
						total_input_tokens: 100_000,
						total_thought_tokens: 65_536,
					},
				}),
			),
			sse(
				completed("one-2", "incomplete", {
					continuation_token: "tok-2",
					usage: {
						total_input_tokens: 165_536,
						total_thought_tokens: 65_536,
					},
				}),
			),
		);
		const stoppedAfterOne = await streamSimple(narrowModel, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch: singleExtStub.fetch,
			maxRetries: 0,
		}).result();
		expect(stoppedAfterOne).toMatchObject({ stopReason: "length", rawStopReason: "incomplete", responseId: "one-2" });
		expect(stoppedAfterOne.errorMessage).toBeUndefined();
		expect(singleExtStub.bodies).toHaveLength(2);
		expect(singleExtStub.bodies[1].generation_config?.max_output_tokens).toBe(131_072);
	});

	it.each<{ name: string; options: SimpleStreamOptions }>([
		{ name: "options.maxTokens", options: { maxTokens: 20_000 } },
		{
			name: "a returned payload override",
			options: {
				onPayload: (payload) => {
					const request = parseCreateBody(payload);
					return { ...request, generation_config: { ...request.generation_config, max_output_tokens: 20_000 } };
				},
			},
		},
		{
			name: "an in-place payload override",
			options: {
				onPayload: (payload) => {
					const { generation_config: config } = parseCreateBody(payload);
					if (!config) {
						throw new Error("Expected generation_config");
					}
					config.max_output_tokens = 20_000;
				},
			},
		},
	])("does not start another incomplete hop beyond $name", async ({ options }) => {
		const { fetch, bodies } = stub(
			sse(
				completed("capped-1", "incomplete", {
					continuation_token: "tok-1",
					usage: {
						initial_input_tokens: 10_000,
						total_input_tokens: 10_000,
						total_thought_tokens: 20_000,
					},
				}),
			),
		);
		const result = await streamSimple(model, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch,
			maxRetries: 0,
			...options,
		}).result();
		expect(result).toMatchObject({ stopReason: "length", rawStopReason: "incomplete" });
		expect(bodies).toHaveLength(1);
		expect(bodies[0].generation_config?.max_output_tokens).toBe(20_000);
	});

	it("recovers a clamped request only up to its explicit options.maxTokens cap", async () => {
		// Clamped explicit options.maxTokens can recover up to the explicit cap, but never beyond it.
		const narrowModel: Model<"google-interactions"> = { ...model, contextWindow: 400_000, maxTokens: 65_536 };
		const prior: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: narrowModel.api,
			provider: narrowModel.provider,
			model: narrowModel.id,
			usage: {
				input: 200_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 200_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		const clampedExplicit = stub(
			sse(
				completed("clamped-1", "incomplete", {
					continuation_token: "tok-1",
					usage: { initial_input_tokens: 300_000, total_input_tokens: 300_000, total_thought_tokens: 39_000 },
				}),
			),
			sse(
				completed("clamped-2", "incomplete", {
					continuation_token: "tok-2",
					usage: { total_input_tokens: 339_000, total_thought_tokens: 11_000 },
				}),
			),
		);
		const result = await streamSimple(
			narrowModel,
			normalizeContext({ messages: [initial, prior, prompt("x".repeat(140_000 * 3.5))] }),
			{ apiKey: "offline-key", fetch: clampedExplicit.fetch, maxTokens: 50_000, maxRetries: 0 },
		).result();
		expect(result).toMatchObject({ stopReason: "length", rawStopReason: "incomplete", responseId: "clamped-2" });
		expect(clampedExplicit.bodies.map((b) => b.generation_config?.max_output_tokens)).toEqual([39_000, 50_000]);
	});

	it.each(["requires_continuation", "incomplete"] as const)(
		"continues stateless store=false %s hops when Google omits interaction.id",
		async (firstStatus) => {
			const hop1 = sse({
				event_type: "interaction.completed",
				interaction: {
					status: firstStatus,
					continuation_token: "stateless-tok",
					usage: {
						initial_input_tokens: 1_000,
						total_input_tokens: 1_000,
						total_thought_tokens: 65_536,
					},
				},
			});
			const { send, bodies } = stub(
				hop1,
				sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text: "Stateless reply" }), end(0), {
					event_type: "interaction.completed",
					interaction: { status: "completed" },
				}),
			);
			const result = await send([initial], { store: false }).result();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toEqual([{ type: "text", text: "Stateless reply" }]);
			expect(bodies).toHaveLength(2);
			expect(bodies[1].continuation_token).toBe("stateless-tok");
			expect(bodies[1].previous_interaction_id).toBeUndefined();
			expect(bodies[1].input).toEqual(bodies[0].input);
			expect(bodies[1].generation_config?.max_output_tokens).toBe(
				firstStatus === "incomplete" ? 131_072 : bodies[0].generation_config?.max_output_tokens,
			);
		},
	);

	it("recovers incomplete turns that emitted thinking summaries with zero visible reply and preserves all thought steps", async () => {
		const hop1 = sse(
			begin(0, { type: "thought" }),
			delta(0, { type: "thought_summary", content: { type: "text", text: "Thinking part 1" } }),
			delta(0, { type: "thought_signature", signature: "c2lnMQ==" }),
			end(0),
			completed("think-1", "incomplete", {
				continuation_token: "think-tok",
				usage: {
					initial_input_tokens: 10_000,
					total_input_tokens: 10_000,
					total_output_tokens: 5_536,
					total_thought_tokens: 60_000,
				},
			}),
		);
		const hop2 = sse(
			begin(0, { type: "thought" }),
			delta(0, { type: "thought_summary", content: { type: "text", text: "Thinking part 2" } }),
			delta(0, { type: "thought_signature", signature: "c2lnMg==" }),
			end(0),
			begin(1, { type: "model_output" }),
			delta(1, { type: "text", text: "Final visible answer" }),
			end(1),
			completed("think-2", "completed", {
				usage: {
					total_input_tokens: 75_536,
					total_output_tokens: 200,
					total_thought_tokens: 500,
				},
			}),
		);
		const { fetch, bodies } = stub(hop1, hop2);
		const result = await streamSimple(model, normalizeContext({ messages: [initial] }), {
			apiKey: "offline-key",
			fetch,
			reasoning: "high",
			maxRetries: 0,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.responseId).toBe("think-2");
		expect(bodies[1].generation_config?.max_output_tokens).toBe(131_072);
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "Thinking part 1", thinkingSignature: "c2lnMQ==" },
			{ type: "thinking", thinking: "Thinking part 2", thinkingSignature: "c2lnMg==" },
			{ type: "text", text: "Final visible answer" },
		]);
		expect(result.googleInteractionsReplay?.steps).toEqual([
			{ type: "thought", summary: [{ type: "text", text: "Thinking part 1" }], signature: "c2lnMQ==" },
			{ type: "thought", summary: [{ type: "text", text: "Thinking part 2" }], signature: "c2lnMg==" },
			{ type: "model_output", content: [{ type: "text", text: "Final visible answer" }] },
		]);
	});

	it.each([
		{
			label: "no remaining context headroom",
			contextWindow: 400_000,
			usage: { initial_input_tokens: 340_000, total_input_tokens: 340_000, total_thought_tokens: 65_536 },
			options: {},
		},
		{
			label: "missing usage on hop 1",
			contextWindow: 400_000,
			usage: undefined,
			options: {},
		},
		{
			label: "disableContinuation is true",
			contextWindow: 400_000,
			usage: { initial_input_tokens: 10_000, total_input_tokens: 10_000, total_thought_tokens: 65_536 },
			options: { disableContinuation: true },
		},
	])(
		"stops as length/incomplete without Hop 2 or polluting threadState when $label",
		async ({ contextWindow, usage, options }) => {
			const testModel: Model<"google-interactions"> = { ...model, contextWindow, maxTokens: 65_536 };
			const { fetch, bodies, sessionId } = stub(
				answer("good-1", "prior reply"),
				sse(completed("inc-2", "incomplete", { continuation_token: "unused-tok", usage })),
				answer("after-3", "recovered on next turn"),
			);
			const first = await streamSimple(testModel, normalizeContext({ messages: [initial] }), {
				apiKey: "offline-key",
				fetch,
				sessionId,
				maxRetries: 0,
			}).result();
			const second = await streamSimple(testModel, normalizeContext({ messages: [initial, first, next] }), {
				apiKey: "offline-key",
				fetch,
				sessionId,
				maxRetries: 0,
				...options,
			}).result();
			expect(second).toMatchObject({ stopReason: "length", rawStopReason: "incomplete", responseId: "inc-2" });
			expect(bodies).toHaveLength(2);
			const third = await streamSimple(
				testModel,
				normalizeContext({ messages: [initial, first, next, second, prompt("try again")] }),
				{ apiKey: "offline-key", fetch, sessionId, maxRetries: 0 },
			).result();
			expect(third.stopReason).toBe("stop");
			// `inc-2` produced no steps and did not pollute threadState, so turn 3 chains onto the prior valid parent `good-1`.
			expect(bodies[2].previous_interaction_id).toBe("good-1");
		},
	);

	it.each([
		{ label: "sendHop HTTP 500", detail: "Backend unavailable", hop2: () => rejection(500, "Backend unavailable") },
		{
			label: "readInteraction pre-output SSE error",
			detail: "Stream failed before output",
			hop2: () =>
				sse(
					{ event_type: "interaction.created", interaction: { id: "hop-2", status: "in_progress" } },
					{ event_type: "error", error: { code: "internal", message: "Stream failed before output" } },
				),
		},
		{
			label: "readInteraction failed status before output",
			detail: "Google Interactions stream ended with status: failed",
			hop2: () =>
				sse(completed("hop-2", "failed", { usage: { total_input_tokens: 999, total_output_tokens: 999 } })),
		},
	])("falls back cleanly to Hop 1 incomplete result when recovery hop fails with $label", async ({ detail, hop2 }) => {
		const hop1Usage: Interactions.Usage = {
			initial_input_tokens: 100_000,
			total_input_tokens: 100_000,
			total_cached_tokens: 80_000,
			total_output_tokens: 3_000,
			total_thought_tokens: 32_000,
			total_tokens: 135_000,
		};
		const narrowModel: Model<"google-interactions"> = { ...model, contextWindow: 400_000, maxTokens: 65_536 };
		const prior: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: narrowModel.api,
			provider: narrowModel.provider,
			model: narrowModel.id,
			usage: {
				input: 200_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 200_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		const bigFollowUp = prompt("x".repeat(140_000 * 3.5));
		const { fetch, bodies } = stub(
			sse(completed("inc-hop-1", "incomplete", { continuation_token: "tok-1", usage: hop1Usage })),
			hop2(),
		);
		const result = await streamSimple(narrowModel, normalizeContext({ messages: [initial, prior, bigFollowUp] }), {
			apiKey: "offline-key",
			fetch,
			maxRetries: 0,
		}).result();
		expect(bodies).toHaveLength(2);
		expect(result).toMatchObject({
			stopReason: "length",
			rawStopReason: "incomplete",
			responseId: "inc-hop-1",
			usage: {
				input: 20_000,
				cacheRead: 80_000,
				output: 35_000,
				reasoning: 32_000,
				totalTokens: 135_000,
			},
		});
		expect(result.errorMessage).toContain(detail);
		expect(isRecoverableLength(result, narrowModel.maxTokens)).toBe(true);
	});

	it("surfaces context-overflow errors and post-output failures on recovery hops instead of falling back", async () => {
		const hop1 = () =>
			sse(
				completed("inc-1", "incomplete", {
					continuation_token: "tok-1",
					usage: { initial_input_tokens: 100_000, total_input_tokens: 100_000, total_thought_tokens: 65_536 },
				}),
			);
		const overflowStub = stub(
			hop1(),
			rejection(400, "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)"),
		);
		const overflowResult = await overflowStub.send([initial]).result();
		expect(overflowResult.stopReason).toBe("error");
		expect(overflowResult.errorMessage).toContain("exceeds the maximum");

		const postOutputStub = stub(
			hop1(),
			sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text: "Started" }), {
				event_type: "error",
				error: { code: "internal", message: "Mid-recovery failure" },
			}),
		);
		const postOutputResult = await postOutputStub.send([initial]).result();
		expect(postOutputResult).toMatchObject({
			stopReason: "error",
			rawStopReason: "internal",
			errorMessage: "Mid-recovery failure",
		});

		const controller = new AbortController();
		const abortFetch: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			const body = parseCreateBody(await request.json());
			if (body.continuation_token === undefined) {
				return hop1();
			}
			controller.abort();
			throw new DOMException("Aborted", "AbortError");
		};
		const abortedResult = await sendInteraction(abortFetch, [initial], { signal: controller.signal }).result();
		expect(abortedResult.stopReason).toBe("aborted");
	});

	it("honors disableContinuation and reports incomplete, terminal failures, and SSE errors", async () => {
		const { send } = stub(
			sse(completed("one", "requires_continuation", { continuation_token: "not-used" })),
			sse(completed("two", "incomplete")),
			sse(completed("three", "budget_exceeded")),
			sse({ event_type: "error", error: { message: "Google decode failed", code: "decode_failure" } }),
		);
		const stopped = await send([initial], { disableContinuation: true }).result();
		expect(stopped).toMatchObject({
			stopReason: "length",
			rawStopReason: "requires_continuation",
		});
		expect(isRecoverableLength(stopped, model.maxTokens)).toBe(false);
		expect(await send([initial]).result()).toMatchObject({
			stopReason: "length",
			rawStopReason: "incomplete",
		});
		expect(await send([initial]).result()).toMatchObject({
			stopReason: "error",
			rawStopReason: "budget_exceeded",
		});
		expect(await send([initial]).result()).toMatchObject({
			stopReason: "error",
			rawStopReason: "decode_failure",
			errorMessage: "Google decode failed",
		});
	});
});
