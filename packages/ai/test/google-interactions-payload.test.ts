import { describe, expect, it } from "vitest";
import { stream } from "../src/api/google-interactions.ts";
import type { Tool, ToolResultMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	answer,
	type CreateBody,
	initial,
	model,
	next,
	parseCreateBody,
	prompt,
	rejection,
	searchTool,
	strict,
	stub,
	tool,
	toolAnswer,
	toolUpdate,
} from "./google-interactions-fixtures.ts";

describe("Google Interactions onPayload chaining and fallback", () => {
	const watchVideoTool: Tool = {
		name: "watch_video",
		description: "Watch a video",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	};
	const watchVideoResult = (id = "call-1"): ToolResultMessage => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "watch_video",
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: "Video summary" }],
	});
	const attachVideo = (payload: unknown): CreateBody => {
		const req = parseCreateBody(payload);
		if (req.input === undefined) {
			return req;
		}
		let changed = false;
		const nextInput = [];
		for (const step of req.input) {
			if (step.type === "function_result" && step.name === "watch_video" && Array.isArray(step.result)) {
				nextInput.push({
					...step,
					result: [...step.result, { type: "video", mime_type: "video/mp4", data: "dmlkZW8=" }],
				});
				changed = true;
			} else {
				nextInput.push(step);
			}
		}
		return changed ? { ...req, input: nextInput } : req;
	};

	it("chains previous_interaction_id through onPayload delta augmentation and re-chains after a 404/400 full fallback with attached media", async () => {
		const { send, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2", "I see the clip."),
			answer("turn-3", "A bird appeared at 0:05."),
			rejection(400, "Previous Interaction ID not found"),
			answer("turn-4-replayed", "Recovered with full video."),
			answer("turn-5-rechained", "Still chained after recovery."),
		);
		const observedPayloads: Array<{ previousId?: string; stepTypes: string[] }> = [];
		const onPayload = (payload: unknown) => {
			const req = parseCreateBody(payload);
			observedPayloads.push({
				previousId: req.previous_interaction_id,
				stepTypes: (req.input ?? []).map((step) => step.type),
			});
			return attachVideo(payload);
		};

		const turn1 = await send([initial], { onPayload }, [watchVideoTool]).result();
		expect(turn1.stopReason).toBe("toolUse");

		// Turn 2: onPayload sees ONLY Turn 2's function_result + previous_interaction_id, attaches video, and chains.
		const turn2History = [initial, turn1, watchVideoResult()];
		const turn2 = await send(turn2History, { onPayload }, [watchVideoTool]).result();
		expect(turn2.responseId).toBe("turn-2");
		expect(turn2.googleInteractionsReplay?.thread?.prefixCount).toBe(4);
		expect(turn2.googleInteractionsReplay?.thread?.prefixHash).toMatch(/^[0-9a-f]{64}$/);
		expect(bodies[1].previous_interaction_id).toBe("turn-1");
		expect(bodies[1].input).toEqual([
			{
				type: "function_result",
				call_id: "call-1",
				name: "watch_video",
				result: [
					{ type: "text", text: "Video summary" },
					{ type: "video", mime_type: "video/mp4", data: "dmlkZW8=" },
				],
			},
		]);

		// Turn 3: canonical prefixHash matches, so onPayload receives ONLY Turn 3's user_input (0 video bytes!).
		const turn3History = [...turn2History, turn2, next];
		const turn3 = await send(turn3History, { onPayload }, [watchVideoTool]).result();
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[2].previous_interaction_id).toBe("turn-2");
		expect(bodies[2].input).toEqual([{ type: "user_input", content: [{ type: "text", text: "follow-up" }] }]);

		// Turn 4: server rejects turn-3 ID; open() calls prepareFullContext, rebuilds full steps, and calls onPayload with full steps.
		let fullRefitCalls = 0;
		const turn4History = [...turn3History, turn3, prompt("What happened next?")];
		const turn4 = await send(
			turn4History,
			{
				onPayload,
				prepareFullContext: async () => {
					fullRefitCalls++;
					return normalizeContext({
						systemPrompt: "initial system instruction",
						tools: [watchVideoTool],
						messages: turn4History,
					});
				},
			},
			[watchVideoTool],
		).result();
		expect(turn4.responseId).toBe("turn-4-replayed");
		expect(turn4.googleInteractionsReplay?.thread?.prefixCount).toBe(8);
		expect(turn4.googleInteractionsReplay?.thread?.prefixHash).toMatch(/^[0-9a-f]{64}$/);
		expect(fullRefitCalls).toBe(1);
		expect(bodies[3].previous_interaction_id).toBe("turn-3");
		expect(bodies[4].previous_interaction_id).toBeUndefined();
		expect(bodies[4].input?.map((step) => step.type)).toEqual([
			"user_input",
			"function_call",
			"function_result",
			"model_output",
			"user_input",
			"model_output",
			"user_input",
		]);
		expect(bodies[4].input?.[2]).toMatchObject({
			type: "function_result",
			name: "watch_video",
			result: [
				{ type: "text", text: "Video summary" },
				{ type: "video", mime_type: "video/mp4", data: "dmlkZW8=" },
			],
		});

		// Turn 5: Turn 4 persisted a canonical anchor after attaching admitted media, so Turn 5 re-chains without re-sending the video.
		const turn5History = [...turn4History, turn4, prompt("Still chained?")];
		const turn5 = await send(turn5History, { onPayload }, [watchVideoTool]).result();
		expect(turn5.responseId).toBe("turn-5-rechained");
		expect(bodies[5].previous_interaction_id).toBe("turn-4-replayed");
		expect(bodies[5].input).toEqual([{ type: "user_input", content: [{ type: "text", text: "Still chained?" }] }]);

		expect(observedPayloads).toEqual([
			{ previousId: undefined, stepTypes: ["user_input"] },
			{ previousId: "turn-1", stepTypes: ["function_result"] },
			{ previousId: "turn-2", stepTypes: ["user_input"] },
			{ previousId: "turn-3", stepTypes: ["user_input"] },
			{
				previousId: undefined,
				stepTypes: [
					"user_input",
					"function_call",
					"function_result",
					"model_output",
					"user_input",
					"model_output",
					"user_input",
				],
			},
			{ previousId: "turn-4-replayed", stepTypes: ["user_input"] },
		]);
	});

	it("does not persist a continuation anchor when a full replay appends a budget-omission notice instead of media", async () => {
		const { send, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2-omitted", "Continued without video."),
			answer("turn-3-reattached", "Saw video once it fit again."),
			answer("turn-4-chained", "Chained after video fit."),
		);
		const attachOmission = (payload: unknown): CreateBody => {
			const req = parseCreateBody(payload);
			if (req.input === undefined) {
				return req;
			}
			const input = [];
			for (const step of req.input) {
				input.push(
					step.type === "function_result" && step.name === "watch_video" && Array.isArray(step.result)
						? {
								...step,
								result: [...step.result, { type: "text", text: "[Video attachment omitted due to budget]" }],
							}
						: step,
				);
			}
			return { ...req, input };
		};

		// Turn 1 has no usable continuation anchor (e.g., came from another model before a switch), forcing a full replay on Turn 2.
		const turn1 = await send([initial], { disableContinuation: true }, [watchVideoTool]).result();
		const turn2History = [initial, turn1, watchVideoResult()];
		const turn2 = await send(turn2History, { onPayload: attachOmission }, [watchVideoTool]).result();
		expect(turn2.responseId).toBe("turn-2-omitted");
		expect(turn2.googleInteractionsReplay?.thread).toBeUndefined();
		expect(bodies[1].previous_interaction_id).toBeUndefined();

		// Turn 3 must NOT chain onto turn-2-omitted; once the video fits again on a full replay, it persists an anchor.
		const turn3History = [...turn2History, turn2, next];
		const turn3 = await send(turn3History, { onPayload: attachVideo }, [watchVideoTool]).result();
		expect(turn3.responseId).toBe("turn-3-reattached");
		expect(turn3.googleInteractionsReplay?.thread).toBeDefined();
		expect(bodies[2].previous_interaction_id).toBeUndefined();
		expect(bodies[2].input?.[2]).toMatchObject({
			type: "function_result",
			name: "watch_video",
			result: [
				{ type: "text", text: "Video summary" },
				{ type: "video", mime_type: "video/mp4", data: "dmlkZW8=" },
			],
		});

		// Turn 4 chains cleanly onto turn-3-reattached without re-sending the video.
		const turn4 = await send(
			[...turn3History, turn3, prompt("Follow-up after reattach")],
			{ onPayload: attachVideo },
			[watchVideoTool],
		).result();
		expect(turn4.responseId).toBe("turn-4-chained");
		expect(bodies[3].previous_interaction_id).toBe("turn-3-reattached");
		expect(bodies[3].input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "Follow-up after reattach" }] },
		]);
	});

	it("keeps canonical prefixHash intact when onPayload mutates delta steps in place and returns undefined", async () => {
		const { send, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2", "Saw it."),
			answer("turn-3", "Follow-up ok."),
		);
		const inPlaceHook = (payload: unknown): undefined => {
			const req = parseCreateBody(payload);
			for (const step of req.input ?? []) {
				if (step.type === "function_result" && step.name === "watch_video" && Array.isArray(step.result)) {
					step.result.push({ type: "video", mime_type: "video/mp4", data: "bXV0YXRlZA==" });
				}
			}
		};

		const turn1 = await send([initial], { onPayload: inPlaceHook }, [watchVideoTool]).result();
		const turn2History = [initial, turn1, watchVideoResult()];
		const turn2 = await send(turn2History, { onPayload: inPlaceHook }, [watchVideoTool]).result();
		const turn3 = await send([...turn2History, turn2, next], { onPayload: inPlaceHook }, [watchVideoTool]).result();

		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[1].previous_interaction_id).toBe("turn-1");
		expect(bodies[1].input?.[0]).toMatchObject({
			type: "function_result",
			result: [
				{ type: "text", text: "Video summary" },
				{ type: "video", mime_type: "video/mp4", data: "bXV0YXRlZA==" },
			],
		});
		expect(bodies[2].previous_interaction_id).toBe("turn-2");
		expect(bodies[2].input).toEqual([{ type: "user_input", content: [{ type: "text", text: "follow-up" }] }]);
	});

	it("preserves chaining when onPayload normalizes an empty string function_result to an augmented media array", async () => {
		const { send, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2", "Saw empty-text video."),
			answer("turn-3", "Chained after empty-text video."),
		);
		const emptyResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "watch_video",
			isError: false,
			timestamp: 2,
			content: [],
		};
		const attachToEmpty = (payload: unknown): CreateBody => {
			const req = parseCreateBody(payload);
			if (req.input === undefined) {
				return req;
			}
			const input = [];
			for (const step of req.input) {
				input.push(
					step.type === "function_result" && step.name === "watch_video" && step.result === ""
						? { ...step, result: [{ type: "video", mime_type: "video/mp4", data: "dmlkZW8=" }] }
						: step,
				);
			}
			return { ...req, input };
		};

		const turn1 = await send([initial], { onPayload: attachToEmpty }, [watchVideoTool]).result();
		const turn2History = [initial, turn1, emptyResult];
		const turn2 = await send(turn2History, { onPayload: attachToEmpty }, [watchVideoTool]).result();
		const turn3 = await send([...turn2History, turn2, next], { onPayload: attachToEmpty }, [watchVideoTool]).result();

		expect(turn2.googleInteractionsReplay?.thread).toBeDefined();
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[1].previous_interaction_id).toBe("turn-1");
		expect(bodies[2].previous_interaction_id).toBe("turn-2");
	});

	it.each([
		{
			name: "drops a delta step",
			mutate: (req: CreateBody) => ({ ...req, input: (req.input ?? []).slice(0, -1) }),
		},
		{
			name: "deletes input",
			mutate: (req: CreateBody) => {
				const copy = { ...req };
				delete copy.input;
				return copy;
			},
		},
		{
			name: "reorders delta steps",
			mutate: (req: CreateBody) => ({ ...req, input: [...(req.input ?? [])].reverse() }),
		},
		{
			name: "replaces a user_input text step",
			mutate: (req: CreateBody) => ({
				...req,
				input: (req.input ?? []).map((step) =>
					step.type === "user_input"
						? { type: "user_input", content: [{ type: "text", text: "rewritten" }] }
						: step,
				),
			}),
		},
		{
			name: "rewrites function_result text instead of appending",
			mutate: (req: CreateBody) => {
				const input = [];
				for (const step of req.input ?? []) {
					input.push(
						step.type === "function_result"
							? { ...step, result: [{ type: "text", text: "replaced summary" }] }
							: step,
					);
				}
				return { ...req, input };
			},
		},
	])("falls back without persisting a canonical anchor when onPayload $name on a chained turn", async ({ mutate }) => {
		const { send, bodies } = stub(
			toolAnswer("turn-1", "watch_video", { path: "clip.mp4" }),
			answer("turn-2-rewritten"),
			answer("turn-3-fresh"),
		);
		const turn1 = await send([initial], undefined, [watchVideoTool]).result();
		let refitCalls = 0;
		const turn2History = [initial, turn1, watchVideoResult(), next];
		const seenInputs: number[] = [];

		const turn2 = await send(
			turn2History,
			{
				prepareFullContext: async () => {
					refitCalls++;
					return normalizeContext({
						systemPrompt: "initial system instruction",
						tools: [watchVideoTool],
						messages: turn2History,
					});
				},
				onPayload: (payload) => {
					const req = parseCreateBody(payload);
					seenInputs.push(req.input?.length ?? 0);
					return mutate(req);
				},
			},
			[watchVideoTool],
		).result();

		expect(turn2.responseId).toBe("turn-2-rewritten");
		expect(refitCalls).toBe(1);
		expect(seenInputs).toEqual([2, 4]);
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		// No canonical anchor was persisted for the hook-rewritten turn.
		expect(turn2.googleInteractionsReplay?.thread).toBeUndefined();

		// Turn 3 must not chain off the unanchored turn-2-rewritten interaction.
		const turn3 = await send([...turn2History, turn2, prompt("after rewrite")], undefined, [watchVideoTool]).result();
		expect(turn3.responseId).toBe("turn-3-fresh");
		expect(bodies[2].previous_interaction_id).toBeUndefined();
	});

	it.each([
		{
			name: "sets store: false",
			mutate: (req: CreateBody) => ({ ...req, store: false }),
			assertBody: (body: CreateBody) => expect(body.store).toBe(false),
		},
		{
			name: "deletes previous_interaction_id",
			mutate: (req: CreateBody) => {
				const copy = { ...req };
				delete copy.previous_interaction_id;
				return copy;
			},
			assertBody: (body: CreateBody) => expect(body.store).toBe(true),
		},
		{
			name: "alters previous_interaction_id",
			mutate: (req: CreateBody) => ({ ...req, previous_interaction_id: "other-id" }),
			assertBody: (body: CreateBody) => expect(body.previous_interaction_id).toBeUndefined(),
		},
		{
			name: "changes model",
			mutate: (req: CreateBody) => ({ ...req, model: "gemini-4-carbon" }),
			assertBody: (body: CreateBody) => expect(body.model).toBe("gemini-4-carbon"),
		},
		{
			name: "changes system_instruction",
			mutate: (req: CreateBody) => ({ ...req, system_instruction: "Overridden instruction" }),
			assertBody: (body: CreateBody) => expect(body.system_instruction).toBe("Overridden instruction"),
		},
		{
			name: "changes tools",
			mutate: (req: CreateBody) => ({
				...req,
				tools: [{ type: "function", name: "other", description: "Other", parameters: { type: "object" } }],
			}),
			assertBody: (body: CreateBody) => expect(body.tools?.[0]?.name).toBe("other"),
		},
		{
			name: "adds native tool search",
			mutate: (req: CreateBody): CreateBody => ({
				...req,
				tools: [...(req.tools ?? []), { type: "tool_search", execution: "client", ...searchTool }],
			}),
			assertBody: (body: CreateBody) => {
				expect(body.tools?.at(-1)?.type).toBe("tool_search");
				expect(body.generation_config?.stream_function_call_arguments).toBeUndefined();
			},
		},
	])("falls back cleanly to an unchained full request when onPayload $name", async ({ mutate, assertBody }) => {
		const { send, bodies } = stub(answer("turn-1"), answer("turn-2-full"));
		const turn1 = await send([initial]).result();
		let refitCalls = 0;
		const refittedContext = normalizeContext({
			systemPrompt: "initial system instruction",
			tools: [tool],
			messages: [prompt("refitted initial"), turn1, next],
		});

		const seenInputs: number[] = [];
		const turn2 = await send([initial, turn1, next], {
			prepareFullContext: async () => {
				refitCalls++;
				return refittedContext;
			},
			onPayload: (payload) => {
				const req = parseCreateBody(payload);
				seenInputs.push(req.input?.length ?? 0);
				return mutate(req);
			},
		}).result();

		expect(turn2.responseId).toBe("turn-2-full");
		expect(refitCalls).toBe(1);
		expect(seenInputs).toEqual([1, 3]);
		expect(bodies).toHaveLength(2);
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].input?.[0]).toEqual({
			type: "user_input",
			content: [{ type: "text", text: "refitted initial" }],
		});
		expect(bodies[1].input).toHaveLength(3);
		assertBody(bodies[1]);
	});

	it("preserves chaining when onPayload adjusts service_tier and generation_config without altering identity or model/system/tools", async () => {
		const { send, bodies } = stub(answer("turn-1"), answer("turn-2"));
		const turn1 = await send([initial]).result();
		let refitCalls = 0;
		const turn2 = await send([initial, turn1, next], {
			prepareFullContext: async () => {
				refitCalls++;
				return normalizeContext({ messages: [initial, turn1, next] });
			},
			onPayload: (payload) => {
				const req = parseCreateBody(payload);
				return {
					...req,
					service_tier: "priority",
					generation_config: { ...req.generation_config, max_output_tokens: 12_345 },
				};
			},
		}).result();

		expect(turn2.responseId).toBe("turn-2");
		expect(refitCalls).toBe(0);
		expect(bodies[1]).toMatchObject({
			previous_interaction_id: "turn-1",
			service_tier: "priority",
			generation_config: { max_output_tokens: 12_345 },
			input: [{ type: "user_input", content: [{ type: "text", text: "follow-up" }] }],
		});
	});

	it("runs prepareFullContext before onPayload when delta is already unavailable and on strict-tool rejection", async () => {
		const { send, fetch, bodies, sessionId } = stub(
			answer("turn-1"),
			answer("turn-2-sys-changed"),
			answer("turn-3-strict"),
			rejection(400, "VALIDATED constraint has too many states"),
			answer("turn-4-relaxed"),
		);
		const turn1 = await send([initial], undefined, [tool]).result();

		// System prompt changed -> delta is undefined -> prepareFullContext runs BEFORE onPayload sees the full payload.
		let sysRefitCalls = 0;
		let seenFirstPromptText: string | undefined;
		const turn2 = await stream(
			model,
			normalizeContext({ systemPrompt: "changed system prompt", tools: [tool], messages: [initial, turn1, next] }),
			{
				apiKey: "offline-key",
				fetch,
				sessionId,
				maxRetries: 0,
				prepareFullContext: async () => {
					sysRefitCalls++;
					return normalizeContext({
						systemPrompt: "changed system prompt",
						tools: [tool],
						messages: [prompt("refitted for changed prompt"), turn1, next],
					});
				},
				onPayload: (payload) => {
					const req = parseCreateBody(payload);
					const firstStep = req.input?.[0];
					if (firstStep?.type === "user_input") {
						seenFirstPromptText = firstStep.content?.[0]?.type === "text" ? firstStep.content[0].text : undefined;
					}
				},
			},
		).result();
		expect(turn2.responseId).toBe("turn-2-sys-changed");
		expect(sysRefitCalls).toBe(1);
		expect(seenFirstPromptText).toBe("refitted for changed prompt");
		expect(bodies[1].previous_interaction_id).toBeUndefined();

		// Strict tool rejection while chained: calls prepareFullContext and re-invokes onPayload on the relaxed full request.
		const strictFirst = await send([initial], undefined, []).result();
		let strictRefitCalls = 0;
		const strictHookCalls: Array<{ previousId?: string; toolChoice?: string; steps: number }> = [];
		const strictHistory = [initial, strictFirst, toolUpdate({ toolsAdded: [strict] }), next];
		const strictTurn = await send(
			strictHistory,
			{
				prepareFullContext: async () => {
					strictRefitCalls++;
					return normalizeContext({
						systemPrompt: "initial system instruction",
						tools: [],
						messages: [
							prompt("refitted strict history"),
							strictFirst,
							toolUpdate({ toolsAdded: [strict] }),
							next,
						],
					});
				},
				onPayload: (payload) => {
					const req = parseCreateBody(payload);
					strictHookCalls.push({
						previousId: req.previous_interaction_id,
						toolChoice: req.generation_config?.tool_choice,
						steps: req.input?.length ?? 0,
					});
				},
			},
			[],
		).result();
		expect(strictTurn.responseId).toBe("turn-4-relaxed");
		expect(strictRefitCalls).toBe(1);
		expect(strictHookCalls).toEqual([
			{ previousId: "turn-3-strict", toolChoice: "validated", steps: 2 },
			{ previousId: undefined, toolChoice: "auto", steps: 4 },
		]);
		expect(bodies[4].input?.[0]).toEqual({
			type: "user_input",
			content: [{ type: "text", text: "refitted strict history" }],
		});
	});
});
