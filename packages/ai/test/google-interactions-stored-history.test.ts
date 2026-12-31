import type { Interactions } from "@google/genai";
import { describe, expect, it } from "vitest";
import { type GoogleInteractionsOptions, stream } from "../src/api/google-interactions.ts";
import { resolveGoogleInteractionsThreadAnchor } from "../src/api/google-interactions-thread.ts";
import { getEffectiveCacheRetention } from "../src/cache-warming.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	answer,
	begin,
	completed,
	createSessionId,
	delta,
	end,
	imageData,
	initial,
	model,
	neonStopSequences,
	next,
	parseCreateBody,
	prompt,
	rejection,
	roundTripAssistant,
	sse,
	steer,
	strict,
	stub,
	tool,
	toolAnswer,
	toolResult,
	toolUpdate,
} from "./google-interactions-fixtures.ts";

describe("Google Interactions stored history", () => {
	it("opts out of cache writes for each hop of one turn without breaking or changing later turns", async () => {
		const { send, bodies } = stub(
			answer("first"),
			sse(completed("partial", "requires_continuation", { continuation_token: "more" })),
			answer("second"),
			answer("third"),
		);
		const first = await send([initial]).result();
		const second = await send([initial, first, next], { cacheRetention: "none" }).result();
		const third = await send([initial, first, next, second, prompt("again")], {
			cacheRetention: "long",
		}).result();

		expect(third.responseId).toBe("third");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "first", "partial", "second"]);
		expect(bodies.map((body) => body.cache_control)).toEqual([
			undefined,
			{ mode: "off" },
			{ mode: "off" },
			undefined,
		]);
	});

	const helium = { ...model, id: "gemini-helium" };
	const thought = { type: "thought", signature: "dGhvdWdodA==" } as const;
	const nativeCall = {
		type: "function_call",
		id: "native:lookup/1",
		name: tool.name,
		arguments: { region: "west" },
		signature: "Y2FsbA==",
	} as const;
	const signedTurn = (id = "neon-call") =>
		sse(begin(0, thought), end(0), begin(1, nativeCall), end(1), completed(id, "requires_action"));
	const nativeToolResult = {
		...toolResult(nativeCall.id),
		isError: false,
		content: [{ type: "text" as const, text: "Found" }],
	};

	it("hands a native tool result to the selected model and preserves the mixed signed prefix across resume and eviction", async () => {
		const { send, bodies, sessionId } = stub(
			signedTurn(),
			answer("helium"),
			answer("helium-again"),
			rejection(404, "Expired"),
			answer("neon"),
			answer("continued"),
		);
		const first = await send([initial]).result();
		const history = [initial, first, nativeToolResult];
		cleanupSessionResources(sessionId);
		const second = await send(structuredClone(history), { thinkingLevel: "minimal" }, [tool], helium).result();
		expect(bodies[1]).toMatchObject({
			model: helium.id,
			generation_config: { thinking_level: "minimal" },
			previous_interaction_id: "neon-call",
			input: [
				{ type: "function_result", name: tool.name, call_id: nativeCall.id, result: nativeToolResult.content },
			],
		});
		expect(bodies[0].generation_config?.stop_sequences).toEqual(neonStopSequences);
		expect(bodies[1].generation_config?.stop_sequences).toBeUndefined();
		const followUp = [...history, second, next];
		cleanupSessionResources(sessionId);
		const third = await send(followUp, undefined, [tool], helium).result();
		const back = [...followUp, third, prompt("Back to Neon")];
		const fourth = await send(back).result();
		const continued = await send([...back, fourth, next]).result();
		expect(continued.stopReason).toBe("stop");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([
			undefined,
			"neon-call",
			"helium",
			"helium-again",
			undefined,
			"neon",
		]);
		expect(bodies[4].model).toBe(model.id);
		expect(bodies[4].input?.slice(1, 4)).toEqual([thought, nativeCall, ...(bodies[1].input ?? [])]);
		expect(bodies[5].generation_config?.stop_sequences).toEqual(neonStopSequences);
	});

	it("keeps a later model's native call ID and continues the mixed thread after an empty incomplete turn", async () => {
		const { send, bodies } = stub(
			answer("neon"),
			signedTurn("helium-call"),
			rejection(404, "Expired"),
			answer("resolved"),
			sse(completed("empty", "incomplete")),
			answer("recovered"),
		);
		const first = await send([initial]).result();
		const second = await send([initial, first, next], undefined, [tool], helium).result();
		const history = [initial, first, next, second, nativeToolResult];
		const resolved = await send(history).result();
		expect(bodies[2]).toMatchObject({
			previous_interaction_id: "helium-call",
			input: [{ type: "function_result", call_id: nativeCall.id }],
		});
		const empty = await send([...history, resolved, next]).result();
		await send([...history, resolved, next, empty, prompt("Retry")]).result();
		expect(bodies[3].input?.slice(-3)).toEqual([thought, nativeCall, ...(bodies[2].input ?? [])]);
		expect(bodies[5].previous_interaction_id).toBe("resolved");
	});

	it("uses the selected branch's source rather than a matching older target-side answer", async () => {
		const { send, bodies } = stub(answer("older"), answer("source"), answer("target"));
		await send([initial]).result();
		const source = await send([initial], undefined, [tool], helium).result();
		await send([initial, source, next]).result();
		expect(bodies[2]).toMatchObject({ model: model.id, previous_interaction_id: "source" });
	});

	it("does not reach through an unrelated empty fallback to resurrect the previous model's ID", async () => {
		const { send, bodies } = stub(
			answer("old-target"),
			answer("source"),
			sse(completed("empty", "incomplete")),
			answer("reply"),
		);
		await send([initial], undefined, [tool], helium).result();
		const source = await send([initial]).result();
		const history = [initial, source, next];
		const empty = await send(history, { store: false }, [tool], helium).result();
		await send([...history, empty, next], undefined, [tool], helium).result();
		expect(bodies[3].previous_interaction_id).toBeUndefined();
	});

	it.each(["unchained", "edited"] as const)(
		"does not resurrect the target's earlier handoff after a matching %s answer",
		async (kind) => {
			const { send, bodies } = stub(
				answer("source"),
				answer("old-target"),
				kind === "edited"
					? sse(
							begin(0, thought),
							end(0),
							begin(1, { type: "model_output", content: [{ type: "text", text: "answer" }] }),
							end(1),
							completed("other"),
						)
					: answer("other"),
				answer("continued"),
			);
			const first = await send([initial]).result();
			const prefix = [initial, first, next];
			await send(prefix, undefined, [tool], helium).result();
			const other = await send(prefix, { store: false }, [tool], helium).result();
			if (kind === "edited") {
				other.content = other.content.filter((block) => block.type !== "thinking");
			}
			await send([...prefix, other, next], undefined, [tool], helium).result();
			expect(bodies[1].previous_interaction_id).toBe("source");
			expect(bodies[3].previous_interaction_id).toBeUndefined();
			expect(bodies[3].input).toHaveLength(5);
		},
	);

	it.each<{
		change: string;
		target?: Model<"google-interactions">;
		options?: GoogleInteractionsOptions;
	}>([
		{ change: "endpoint", target: { ...helium, baseUrl: "https://other.example/v1beta" } },
		{ change: "key", options: { apiKey: "other-key" } },
		{ change: "gateway alias", options: { headers: { "CF-AIG-BYOK-Alias": "other" } } },
		{ change: "removed key header", options: { headers: { "x-goog-api-key": null } } },
		{ change: "user" },
		{ change: "assistant" },
		{ change: "native signature" },
		{ change: "source model" },
		{ change: "other API" },
		{ change: "other provider" },
		{ change: "incompatible model", target: { ...model, id: "gemini-3.8-flash" } },
		{ change: "storage disabled", options: { store: false } },
		{ change: "continuation disabled", options: { disableContinuation: true } },
	])(
		"uses only portable full input on the selected model after a change to $change",
		async ({ change, target = helium, options }) => {
			const { send, bodies } = stub(signedTurn(), answer("fresh"));
			const first = await send([initial]).result();
			if (change === "assistant") {
				first.content.push({ type: "text", text: "Edited" });
			}
			if (change === "native signature") {
				const replay = first.googleInteractionsReplay;
				if (!replay) {
					throw new Error("Expected native replay steps");
				}
				replay.steps[0] = { ...thought, signature: "changed" };
			}
			if (change === "source model") {
				first.model = "gemini-4-carbon";
			}
			if (change === "other API") {
				first.api = "google-generative-ai";
			}
			if (change === "other provider") {
				first.provider = "other";
			}
			const history = [change === "user" ? prompt("edited") : initial, first, nativeToolResult];
			await send(history, options, [tool], target).result();
			expect(bodies[1].model).toBe(target.id);
			expect(bodies[1].previous_interaction_id).toBeUndefined();
			expect(bodies[1].input?.[0].type).toBe("user_input");
			const projected = bodies[1].input?.[1];
			expect(projected).toMatchObject({ type: "function_call", signature: "skip_thought_signature_validator" });
			expect(bodies[1].input?.at(-1)).toMatchObject({
				type: "function_result",
				call_id: projected?.type === "function_call" ? projected.id : undefined,
			});
		},
	);

	it("keeps a portable prefix portable when switching again after a credential change", async () => {
		const { send, bodies, sessionId } = stub(signedTurn(), answer("fresh"), answer("carbon"), answer("back"));
		const first = await send([initial]).result();
		const history = [initial, first, nativeToolResult];
		const options = { apiKey: "other-key" };
		const second = await send(history, options, [tool], helium).result();
		const third = await send([...history, second, next], options, [tool], {
			...model,
			id: "gemini-4-carbon",
		}).result();
		cleanupSessionResources(sessionId);
		await send([...history, second, next, third, next], options).result();
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, undefined, "fresh", "carbon"]);
	});

	it("preserves audio in a tool delta and the full replay after the stored turn expires", async () => {
		const { send, bodies } = stub(
			toolAnswer("recording"),
			rejection(404, "Requested entity was not found."),
			answer("replayed"),
		);
		const user = prompt([{ type: "audio", mimeType: "Audio/X-M4A", data: "bTRh" }]);
		const first = await send([user]).result();
		const result = toolResult();
		result.content.splice(
			1,
			0,
			{ type: "audio", mimeType: "audio/webm; codecs=opus", data: "b3B1cw==" },
			{ type: "audio", mimeType: "application/octet-stream", data: "cmF3" },
			{ type: "audio", mimeType: "audio/amr", data: "YW1y" },
		);
		const replay = await send([user, first, result]).result();
		expect(replay.responseId).toBe("replayed");
		const input = { type: "user_input", content: [{ type: "audio", mime_type: "audio/m4a", data: "bTRh" }] };
		const output = {
			type: "function_result",
			call_id: "call-1",
			name: tool.name,
			is_error: true,
			result: [
				{ type: "text", text: "Lookup failed" },
				{ type: "audio", mime_type: "audio/webm", data: "b3B1cw==" },
				{ type: "text", text: "(audio omitted: Gemini requires a specific audio MIME type)" },
				{ type: "audio", mime_type: "audio/amr", data: "YW1y" },
				{ type: "image", mime_type: "image/png", data: imageData },
			],
		};
		expect(bodies[0].input).toEqual([input]);
		expect(bodies[1].previous_interaction_id).toBe("recording");
		expect(bodies[1].input).toEqual([output]);
		expect(bodies[2].previous_interaction_id).toBeUndefined();
		const call: unknown = expect.objectContaining({ type: "function_call" });
		expect(bodies[2].input).toEqual([input, call, output]);
	});

	it("sends only tool results and new user input with the current request settings", async () => {
		const { send, bodies } = stub(toolAnswer("tool-interaction"), answer("resumed"));
		const first = await send([initial]).result();
		const result = await send([initial, first, steer, toolResult(), next], {
			serviceTier: "priority",
			thinkingLevel: "high",
		}).result();
		expect(result.responseId).toBe("resumed");
		expect(bodies[1]).toMatchObject({
			previous_interaction_id: "tool-interaction",
			store: true,
			system_instruction: bodies[0].system_instruction,
			tools: bodies[0].tools,
			service_tier: "priority",
			generation_config: { thinking_level: "high" },
		});
		expect(bodies[1].input?.map((step) => step.type)).toEqual(["function_result", "user_input", "user_input"]);
	});

	it.each([
		{ change: "edited assistant", input: ["initial prompt", "New assistant content", "follow-up"] },
		{ change: "edited user", input: ["edited prompt", "answer", "follow-up"] },
		{ change: "branch retry", input: ["initial prompt"] },
		{ change: "compacted", input: ["Summary of the prior branch", "follow-up"] },
		{ change: "rollover", input: ["follow-up"] },
		{ change: "cleanup", input: ["initial prompt", "answer", "follow-up"] },
		{ change: "credentials changed", input: ["initial prompt", "answer", "follow-up"] },
	] as const)("replays the full projected steps after $change", async ({ change, input }) => {
		const { send, bodies, sessionId } = stub(answer("first"), answer("fresh"));
		const first = await send([initial]).result();
		const messages = [initial, first, next];
		switch (change) {
			case "edited assistant":
				messages[1] = { ...first, content: [{ type: "text", text: "New assistant content" }] };
				break;
			case "edited user":
				messages[0] = prompt("edited prompt");
				break;
			case "branch retry":
				messages.splice(1);
				break;
			case "compacted":
				messages.splice(0, 2, prompt("Summary of the prior branch"));
				break;
			case "rollover":
				messages.splice(0, 2);
				break;
			case "cleanup":
				if (!first.googleInteractionsReplay) {
					throw new Error("Expected replay metadata before cleanup");
				}
				messages[1] = {
					...first,
					googleInteractionsReplay: {
						contentHash: first.googleInteractionsReplay.contentHash,
						steps: first.googleInteractionsReplay.steps,
					},
				};
				cleanupSessionResources(sessionId);
				break;
			case "credentials changed":
				break;
		}
		const final = await send(
			messages,
			change === "credentials changed" ? { apiKey: "rotated-key" } : undefined,
		).result();
		expect(final.stopReason).toBe("stop");
		expect(bodies[1]).toMatchObject({
			store: true,
			input: input.map((text, index) => ({
				type: messages[index].role === "assistant" ? "model_output" : "user_input",
				content: [{ type: "text", text }],
			})),
		});
		expect(bodies[1].previous_interaction_id).toBeUndefined();
	});

	it("resumes previous_interaction_id from persisted replay metadata after process restart or session switch", async () => {
		const { send, bodies, sessionId } = stub(answer("persisted-1"), answer("resumed-2"));
		const first = await send([initial]).result();
		expect(first.googleInteractionsReplay?.thread?.prefixCount).toBe(2);
		expect(first.googleInteractionsReplay?.thread?.prefixHash).toMatch(/^[0-9a-f]{64}$/);

		// Simulate a process restart (in-memory threadState cleared) plus a mid-conversation system update.
		cleanupSessionResources(sessionId);
		const serializedFirst = roundTripAssistant(first);
		const second = await send([initial, serializedFirst, steer, next], {
			sessionId: createSessionId(),
		}).result();
		expect(second.responseId).toBe("resumed-2");
		expect(bodies[1]).toMatchObject({
			previous_interaction_id: "persisted-1",
			store: true,
			input: [
				{
					type: "system_input",
					content: [
						{
							type: "text",
							text: 'Updated system prompt section "format":\n\nReply in one word',
						},
					],
				},
				{ type: "user_input", content: [{ type: "text", text: "follow-up" }] },
			],
		});
	});

	it("falls back to full replay when persisted previous_interaction_id is evicted, keeps refusal across failed-fallback retries, and respects system prompt or option changes", async () => {
		const { send, bodies, sessionId } = stub(
			answer("persisted-evicted"),
			Response.json({ error: { message: "Requested entity was not found.", code: "not_found" } }, { status: 404 }),
			rejection(500, "Internal error encountered."),
			answer("replayed-ok"),
		);
		const first = await send([initial]).result();
		const serializedFirst = roundTripAssistant(first);
		cleanupSessionResources(sessionId);

		// First attempt hits 404 on the persisted anchor, then the full-replay fallback fails with 500.
		const failed = await send([initial, serializedFirst, next]).result();
		expect(failed.stopReason).toBe("error");
		expect(bodies[1].previous_interaction_id).toBe("persisted-evicted");
		expect(bodies[2].previous_interaction_id).toBeUndefined();
		expect(bodies[2].input?.length).toBe(3);

		// Retrying the same turn in the same session skips the rejected persisted ID without another 404.
		const recovered = await send([initial, serializedFirst, next]).result();
		expect(recovered.responseId).toBe("replayed-ok");
		expect(bodies[3].previous_interaction_id).toBeUndefined();
		expect(bodies[3].input?.length).toBe(3);

		// Changed initial system prompt invalidates the persisted prefixHash and skips previous_interaction_id.
		cleanupSessionResources(sessionId);
		const customSystemStub = stub(answer("after-sys"));
		const sysResult = await stream(
			model,
			normalizeContext({
				systemPrompt: "Different system prompt",
				messages: [initial, serializedFirst, next],
				tools: [tool],
			}),
			{ apiKey: "offline-key", sessionId: customSystemStub.sessionId, maxRetries: 0, fetch: customSystemStub.fetch },
		).result();
		expect(sysResult.responseId).toBe("after-sys");
		expect(customSystemStub.bodies[0].previous_interaction_id).toBeUndefined();
		expect(customSystemStub.bodies[0].input?.length).toBe(3);

		// disableContinuation must also ignore the persisted anchor.
		const disabledStub = stub(answer("after-disabled"));
		const disabledResult = await disabledStub
			.send([initial, serializedFirst, next], {
				disableContinuation: true,
			})
			.result();
		expect(disabledResult.responseId).toBe("after-disabled");
		expect(disabledStub.bodies[0].previous_interaction_id).toBeUndefined();
		expect(disabledStub.bodies[0].input?.length).toBe(3);
	});

	it("replays the full projected steps after an incomplete response while preserving earlier branchable prefixes", async () => {
		const incompleteTurn = (id: string) =>
			sse(
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "Drafting..." } }),
				delta(0, { type: "thought_signature", signature: "dGhvdWdodA==" }),
				end(0),
				begin(1, { type: "model_output" }),
				delta(1, { type: "text", text: "Partial essay..." }),
				end(1),
				completed(id, "incomplete"),
			);
		const { send, bodies } = stub(
			answer("done-1", "first answer"),
			incompleteTurn("inc-2"),
			answer("fresh-3", "summary answer"),
			answer("chained-4", "final answer"),
		);
		const essayPrompt = prompt("write a long essay");
		const followUp3 = prompt("summarize instead");
		const followUp4 = prompt("one more");
		const turn1 = await send([initial]).result();
		const turn2 = await send([initial, turn1, essayPrompt]).result();
		expect(turn2).toMatchObject({ stopReason: "length", rawStopReason: "incomplete", responseId: "inc-2" });
		const turn3 = await send([initial, turn1, essayPrompt, turn2, followUp3]).result();
		expect(turn3).toMatchObject({ stopReason: "stop", responseId: "fresh-3" });
		const turn4 = await send([initial, turn1, essayPrompt, turn2, followUp3, turn3, followUp4]).result();
		expect(turn4).toMatchObject({ stopReason: "stop", responseId: "chained-4" });
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "done-1", undefined, "fresh-3"]);
		expect(bodies[2].input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "initial prompt" }] },
			{ type: "model_output", content: [{ type: "text", text: "first answer" }] },
			{ type: "user_input", content: [{ type: "text", text: "write a long essay" }] },
			{ type: "thought", summary: [{ type: "text", text: "Drafting..." }], signature: "dGhvdWdodA==" },
			{ type: "model_output", content: [{ type: "text", text: "Partial essay..." }] },
			{ type: "user_input", content: [{ type: "text", text: "summarize instead" }] },
		]);
		expect(bodies[3].input).toEqual([{ type: "user_input", content: [{ type: "text", text: "one more" }] }]);

		const branchStub = stub(answer("done-1", "first answer"), incompleteTurn("inc-2"), answer("branched-3"));
		const branchTurn1 = await branchStub.send([initial]).result();
		const branchTurn2 = await branchStub.send([initial, branchTurn1, essayPrompt]).result();
		expect(branchTurn2.rawStopReason).toBe("incomplete");
		const branched = await branchStub.send([initial, branchTurn1, prompt("alternate follow-up")]).result();
		expect(branched.stopReason).toBe("stop");
		expect(branchStub.bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "done-1", "done-1"]);
		expect(branchStub.bodies[2].input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "alternate follow-up" }] },
		]);
	});

	it.each([
		{
			label: "HTTP 404 not found",
			makeError: () =>
				Response.json(
					{ error: { message: "Requested entity was not found.", code: "not_found" } },
					{ status: 404 },
				),
		},
		{
			label: "HTTP 400 incomplete or in-progress parent (flat JSON)",
			makeError: () =>
				Response.json(
					{
						error: {
							code: 400,
							message:
								"Cannot continue from an incomplete or in-progress interaction. previous_interaction_id must point to a completed interaction.",
							status: "INVALID_ARGUMENT",
						},
					},
					{ status: 400 },
				),
		},
		{
			label: "HTTP 400 incomplete or in-progress parent (array-wrapped JSON)",
			makeError: () =>
				Response.json(
					[
						{
							error: {
								code: 400,
								message:
									"Cannot continue from an incomplete or in-progress interaction. previous_interaction_id must point to a completed interaction.",
								status: "INVALID_ARGUMENT",
							},
						},
					],
					{ status: 400, statusText: "Bad Request" },
				),
		},
		{
			label: "HTTP 400 Vertex previous interaction ID not found",
			makeError: () =>
				Response.json(
					{ error: { code: 400, message: "Previous Interaction ID not found", status: "INVALID_ARGUMENT" } },
					{ status: 400 },
				),
		},
	])("evicts a rejected stored interaction and retries once pre-output on $label", async ({ makeError }) => {
		const { send, bodies } = stub(answer("expired"), makeError(), answer("replacement"), answer("continued"));
		const first = await send([initial]).result();
		const second = await send([initial, first, next]).result();
		const third = await send([initial, first, next, second, prompt("again")]).result();
		expect(third.stopReason).toBe("stop");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([
			undefined,
			"expired",
			undefined,
			"replacement",
		]);
		expect(bodies[2].input?.map((step) => step.type)).toEqual(["user_input", "model_output", "user_input"]);
	});

	it.each([
		{ status: 500, message: "Internal error encountered." },
		{ status: 400, message: "Request contains an invalid argument." },
	])(
		"keeps threadState evicted when the invalid-parent fallback replay fails with HTTP $status",
		async ({ status, message }) => {
			const invalidParent = () =>
				rejection(
					400,
					"Cannot continue from an incomplete or in-progress interaction. previous_interaction_id must point to a completed interaction.",
				);
			const { send, bodies } = stub(
				answer("poisoned"),
				invalidParent(),
				rejection(status, message),
				answer("recovered"),
				answer("chained"),
			);
			const first = await send([initial]).result();
			const failedReplay = await send([initial, first, next]).result();
			expect(failedReplay.stopReason).toBe("error");
			expect(failedReplay.errorMessage).toContain(message);
			const recovered = await send([initial, first, next]).result();
			expect(recovered).toMatchObject({ stopReason: "stop", responseId: "recovered" });
			const chained = await send([initial, first, next, recovered, prompt("after recovery")]).result();
			expect(chained).toMatchObject({ stopReason: "stop", responseId: "chained" });
			expect(bodies.map((body) => body.previous_interaction_id)).toEqual([
				undefined,
				"poisoned",
				undefined,
				undefined,
				"recovered",
			]);
		},
	);

	it("reports a generic HTTP 400 from a stored interaction without replaying the transcript", async () => {
		const { send, bodies } = stub(
			answer("stored"),
			Response.json(
				{ error: { message: "Request contains an invalid argument.", code: "invalid_argument" } },
				{ status: 400 },
			),
		);
		const first = await send([initial]).result();
		const second = await send([initial, first, next]).result();
		expect(second.stopReason).toBe("error");
		expect(second.errorMessage).toContain("Request contains an invalid argument.");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "stored"]);
	});

	it("replays relaxed inline strict tools without the previous_interaction_id after HTTP 400", async () => {
		const { send, bodies } = stub(
			answer("stored"),
			rejection(400, "VALIDATED constraint has too many states"),
			answer("continued"),
			answer("after-retry"),
		);
		const first = await send([initial], undefined, []).result();
		const history = [initial, first, toolUpdate({ toolsAdded: [strict] }), next];
		const second = await send(history, undefined, []).result();
		const third = await send([...history, second, prompt("Continue")], undefined, []).result();
		expect(second).toMatchObject({ stopReason: "stop", responseId: "continued" });
		expect(third.stopReason).toBe("stop");
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "stored", undefined, "continued"]);
		expect(bodies.map((body) => body.generation_config?.tool_choice)).toEqual([
			undefined,
			"validated",
			"auto",
			"auto",
		]);
		expect(bodies[1].input?.[0]).toMatchObject({
			type: "system_input",
			added_tools: [{ parameters: { additionalProperties: false, required: ["region"] } }],
		});
		expect(bodies[2].input?.map(({ type }) => type)).toEqual([
			"user_input",
			"model_output",
			"system_input",
			"user_input",
		]);
		expect(bodies[2].input?.[2]).toMatchObject({
			type: "system_input",
			added_tools: [{ parameters: { required: ["region"] } }],
		});
		expect(bodies[2].input?.[2]).not.toMatchObject({
			added_tools: [{ parameters: { additionalProperties: false } }],
		});
	});

	it("does not replay open() when an SSE error arrives after partial output on a chained turn", async () => {
		const { send, bodies } = stub(
			answer("stored"),
			sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text: "Partial output" }), {
				event_type: "error",
				error: { code: "internal", message: "Mid-stream failure" },
			}),
		);
		const first = await send([initial]).result();
		const second = await send([initial, first, next]).result();
		expect(second).toMatchObject({
			stopReason: "error",
			rawStopReason: "internal",
			errorMessage: "Mid-stream failure",
		});
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "stored"]);
	});

	it("replays a signed prefix once when Google rejects the parent over SSE before output", async () => {
		const missing: Interactions.InteractionSSEEvent = {
			event_type: "error",
			error: { code: "not_found", message: "Failed to get completed interaction: Result not found." },
		};
		const { send, bodies } = stub(
			sse(begin(0, { type: "thought", signature: "signed" }), end(0), completed("parent")),
			sse(missing),
			answer("replacement"),
			sse(begin(0, { type: "model_output" }), delta(0, { type: "text", text: "partial" }), missing),
		);
		const first = await send([initial]).result();
		const history = [initial, first, next];
		const payloads: unknown[] = [];
		const response = send(history, {
			onPayload: (body) => {
				payloads.push(body);
			},
		});
		let starts = 0;
		for await (const event of response) {
			if (event.type === "start") {
				starts++;
			}
		}
		expect(starts).toBe(1);
		const second = await response.result();
		expect(second).toMatchObject({ stopReason: "stop", responseId: "replacement" });
		expect(payloads).toHaveLength(2);
		expect(bodies[2].input).toContainEqual({ type: "thought", signature: "signed" });
		expect(await send([...history, second, next]).result()).toMatchObject({
			stopReason: "error",
			rawStopReason: "not_found",
		});
		expect(bodies.map((body) => body.previous_interaction_id)).toEqual([
			undefined,
			"parent",
			undefined,
			"replacement",
		]);
	});

	it.each([
		["priority", "standard"],
		["flex", "flex"],
		["standard", "standard"],
	])("warms %s as %s without touching the stored prefix", async (requested, expected) => {
		const { send, bodies } = stub(answer("real"), answer("warm"), answer("continued"));
		const first = await send([initial]).result();
		const warm = await send([initial], {
			cacheWarm: true,
			onPayload: (input) => ({ ...parseCreateBody(input), service_tier: requested, background: true }),
		}).result();
		expect(warm.stopReason).toBe("stop");
		const result = await send([initial, first, next]).result();
		expect(result.responseId).toBe("continued");
		expect(bodies[1]).toMatchObject({
			store: false,
			background: false,
			stream: true,
			service_tier: expected,
			generation_config: { max_output_tokens: 1 },
		});
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[2].previous_interaction_id).toBe("real");
		expect(getEffectiveCacheRetention(model, { cacheRetention: "long" })).toBe("short");
	});
});

it("resolves live thread anchors identically to step projection across aborted, incomplete, edited, and cross-model turns", async () => {
	const { send } = stub(answer("turn-1"));
	const turn1 = await send([initial]).result();
	const baseMessages = normalizeContext({
		systemPrompt: "initial system instruction",
		tools: [tool],
		messages: [initial, turn1, next],
	}).messages;

	const thread = turn1.googleInteractionsReplay?.thread;
	if (!thread) {
		throw new Error("Expected a persisted thread anchor");
	}
	expect(resolveGoogleInteractionsThreadAnchor(model, baseMessages)).toEqual({
		messageIndex: 2,
		anchor: {
			id: "turn-1",
			model: model.id,
			prefixCount: thread.prefixCount,
			prefixHash: thread.prefixHash,
		},
	});

	// Trailing aborted/error assistant messages are skipped just like transformMessages().
	const aborted: AssistantMessage = { ...turn1, stopReason: "aborted", responseId: "aborted-id" };
	expect(resolveGoogleInteractionsThreadAnchor(model, [...baseMessages.slice(0, 3), aborted, next])?.anchor.id).toBe(
		"turn-1",
	);

	// Incomplete, edited, incompatible, or google-ai-ultra messages yield undefined.
	const incomplete: AssistantMessage = { ...turn1, stopReason: "length", rawStopReason: "incomplete" };
	expect(resolveGoogleInteractionsThreadAnchor(model, [initial, incomplete, next])).toBeUndefined();
	const edited: AssistantMessage = { ...turn1, content: [{ type: "text", text: "edited" }] };
	expect(resolveGoogleInteractionsThreadAnchor(model, [initial, edited, next])).toBeUndefined();
	const otherModel: AssistantMessage = { ...turn1, model: "gemini-3.8-flash" };
	expect(resolveGoogleInteractionsThreadAnchor(model, [initial, otherModel, next])).toBeUndefined();
	expect(
		resolveGoogleInteractionsThreadAnchor({ ...model, provider: "google-ai-ultra" }, baseMessages),
	).toBeUndefined();
});
