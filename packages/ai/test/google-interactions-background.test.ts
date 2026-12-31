import type { Interactions } from "@google/genai";
import { describe, expect, it, vi } from "vitest";
import { fetchDeferred, type GoogleInteractionsOptions } from "../src/api/google-interactions.ts";
import { createModels, getMidConvoToolSupport } from "../src/models.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { googleProvider } from "../src/providers/google.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import {
	answer,
	begin,
	billedInputCost,
	billedOutputCost,
	billedUsage,
	completed,
	delta,
	end,
	initial,
	model,
	next,
	parseCreateBody,
	providerEventType,
	rejection,
	sse,
	stub,
	tool,
	toolAnswer,
} from "./google-interactions-fixtures.ts";

describe("Google Interactions background streams", () => {
	const live = { background: true, stream: true };
	const created: Interactions.InteractionCreatedEvent = {
		event_type: "interaction.created",
		interaction: { id: "job", status: "in_progress" },
	};
	const cursor = { ...delta(0, { type: "text", text: "first" }), event_id: "c+1" };
	const pending = () => sse(created, begin(0, { type: "model_output" }), cursor);
	const cancelled = () => Response.json({ id: "job", status: "cancelled" });

	it("keeps a hook-only opt-in foreground when continuation is disabled and always warms in the foreground", async () => {
		const { send, bodies } = stub(answer("no-chain"), answer("warm"));
		await send([initial], {
			disableContinuation: true,
			onPayload: (body) => ({ ...parseCreateBody(body), ...live }),
		}).result();
		await send([initial], { ...live, cacheWarm: true }).result();
		expect(bodies[0]).toMatchObject({
			background: false,
			stream: true,
			generation_config: { stream_function_call_arguments: true },
		});
		expect(bodies[1]).toMatchObject({ background: false, stream: true, store: false });
	});

	it("reads back the explicitly requested background job without chaining turns or opening another hop", async () => {
		const call = { type: "function_call", name: tool.name, id: "call-1", arguments: { region: "west" } };
		const { send, requests, bodies } = stub(
			answer("prior"),
			sse(created, completed("job", "requires_action")),
			Response.json({ id: "job", status: "requires_action", steps: [call] }),
			sse(completed("bounded", "requires_continuation", { continuation_token: "not-used" })),
		);
		const first = await send([initial]).result();
		const options = { ...live, disableContinuation: true };
		const messages = [initial, first, next];
		const result = await send(messages, options).result();
		expect(result).toMatchObject({
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: call.id, arguments: call.arguments }],
		});
		expect(result.googleInteractionsReplay?.thread).toBeUndefined();
		expect((await send(messages, options).result()).stopReason).toBe("length");
		expect(requests.map((req) => req.method)).toEqual(["POST", "POST", "GET", "POST"]);
		for (const body of bodies.slice(1)) {
			expect(body).toMatchObject({ ...live, store: true });
			expect(body.previous_interaction_id).toBeUndefined();
		}
	});

	it("reconnects from the last processed event, not a new submission, and prices a single interaction", async () => {
		const limited = rejection(429, "Rate limited");
		limited.headers.set("retry-after", "0");
		const { send, requests, bodies } = stub(
			pending(),
			limited,
			sse(cursor, {
				event_type: "interaction.status_update",
				interaction_id: "job",
				event_id: "status",
				status: "in_progress",
				usage: { total_input_tokens: 100, total_output_tokens: 5 },
			}),
			sse(delta(0, { type: "text", text: " last" }), end(0), completed("job", "completed", { usage: billedUsage })),
			answer("next"),
		);
		const events = send([initial], { ...live, maxRetries: 1 });
		const deltas = [];
		for await (const event of events) {
			if (event.type === "text_delta") {
				deltas.push(event.delta);
			}
		}
		const message = await events.result();
		expect(message).toMatchObject({
			stopReason: "stop",
			responseId: "job",
			usage: { totalTokens: 795, output: 117 },
			content: [{ type: "text", text: "first last" }],
		});
		expect(deltas).toEqual(["first", " last"]);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toMatchObject({ background: true, stream: true, store: true });
		expect(
			requests.slice(1).map((request) => {
				const url = new URL(request.url);
				return [
					request.method,
					url.pathname,
					url.searchParams.get("stream"),
					url.searchParams.get("last_event_id"),
				];
			}),
		).toEqual([
			["GET", "/v1beta/interactions/job", "true", "c+1"],
			["GET", "/v1beta/interactions/job", "true", "c+1"],
			["GET", "/v1beta/interactions/job", "true", "status"],
		]);
		await send([initial, message, next]).result();
		expect(bodies[1].previous_interaction_id).toBe("job");
	});

	it("reopens a known background job from the start before the first cursor or step", async () => {
		const { send, requests } = stub(
			sse(created),
			sse(created, begin(0, { type: "model_output" }), cursor, end(0), completed("job")),
		);
		const lifecycle: string[] = [];
		const result = await send([initial], {
			...live,
			onProviderStreamEvent: (event) => {
				lifecycle.push(providerEventType(event));
			},
		}).result();
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "first" }] });
		expect(lifecycle).toEqual([
			"interaction.created",
			"step.start",
			"step.delta",
			"step.stop",
			"interaction.completed",
		]);
		expect(requests.map((req) => req.method)).toEqual(["POST", "GET"]);
		expect(new URL(requests[1].url).searchParams.has("last_event_id")).toBe(false);
	});

	it("retains sparse delta cursors across repeated unnumbered step boundaries", async () => {
		const text = begin(1, { type: "model_output" });
		const { send, requests } = stub(
			sse(
				created,
				begin(0, { type: "thought" }),
				{ ...delta(0, { type: "thought_signature", signature: "signed" }), event_id: "thought" },
				end(0),
				text,
			),
			sse(end(0), text, { ...delta(1, { type: "text", text: "answer" }), event_id: "answer" }, end(1)),
			sse(end(1), completed("job")),
		);
		const seen: string[] = [];
		const events = send([initial], {
			...live,
			onProviderStreamEvent: (event) => {
				seen.push(providerEventType(event));
			},
		});
		expect(await events.result()).toMatchObject({
			stopReason: "stop",
			content: [
				{ type: "thinking", thinkingSignature: "signed" },
				{ type: "text", text: "answer" },
			],
		});
		expect(seen.filter((type) => type === "step.start" || type === "step.stop")).toEqual([
			"step.start",
			"step.stop",
			"step.start",
			"step.stop",
		]);
		expect(requests.slice(1).map((req) => new URL(req.url).searchParams.get("last_event_id"))).toEqual([
			"thought",
			"answer",
		]);
	});

	it.each(["omitted", "fragmented"])(
		"reconciles the %s background tool call against the stored result once",
		async (mode) => {
			const thought: Interactions.ThoughtStep = { type: "thought", signature: "signed" };
			const call: Interactions.FunctionCallStep = {
				type: "function_call",
				name: tool.name,
				id: "call-1",
				arguments: { region: "west" },
			};
			const { send, requests, bodies } = stub(
				mode === "omitted"
					? sse(created, begin(0, thought), end(0), completed("job", "requires_action"))
					: sse(created, begin(0, thought), end(0), begin(1, { ...call, arguments: {} }), {
							...delta(1, { type: "arguments_delta", arguments: '{"region":' }),
							event_id: "mid-call",
						}),
				...(mode === "fragmented"
					? [
							sse(
								delta(1, { type: "arguments_delta", arguments: '"west"}' }),
								end(1),
								completed("job", "requires_action"),
							),
						]
					: []),
				Response.json({ id: "job", status: "requires_action", steps: [thought, call], usage: billedUsage }),
			);
			const events = send([initial], { onPayload: (body) => ({ ...parseCreateBody(body), ...live }) });
			const calls = [];
			for await (const event of events) {
				if (event.type === "toolcall_end") {
					calls.push(event.toolCall);
				}
			}
			const result = await events.result();
			expect(result).toMatchObject({
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinkingSignature: "signed" },
					{ type: "toolCall", id: call.id, arguments: call.arguments },
				],
				googleInteractionsReplay: { steps: [thought, call] },
				usage: { totalTokens: 795 },
			});
			expect(calls).toEqual([result.content[1]]);
			expect(bodies[0].generation_config?.stream_function_call_arguments).toBe(true);
			expect(requests.at(-1)?.method).toBe("GET");
		},
	);

	it("never reports toolUse when Google supplied no function call", async () => {
		const { send } = stub(
			sse(created, completed("job", "requires_action")),
			Response.json({ id: "job", status: "requires_action", steps: [] }),
		);
		expect((await send([initial], live).result()).stopReason).toBe("error");
	});

	it("does not execute a streamed call that differs from the stored arguments", async () => {
		const { send } = stub(
			toolAnswer("job"),
			Response.json({
				id: "job",
				status: "requires_action",
				steps: [{ type: "function_call", id: "call-1", name: tool.name, arguments: { region: "east" } }],
			}),
		);
		const result = await send([initial], live).result();
		expect(result.stopReason).toBe("error");
		expect(result.googleInteractionsReplay).toBeUndefined();
	});

	it("lets Pi retry an interrupted stream when Google returned no job ID", async () => {
		const { send, requests } = stub(sse(), answer("retried"));
		const result = await retryAssistantCall(
			() => send([initial], live).result(),
			{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
			undefined,
		);
		expect(result).toMatchObject({ stopReason: "stop", responseId: "retried" });
		expect(requests.map((request) => request.method)).toEqual(["POST", "POST"]);
	});

	it.each(["abort", "hook", "no progress", "unsafe cursor", "missing on GET"])(
		"abandons only the active job on %s without replaying the prompt",
		async (mode) => {
			const controller = new AbortController();
			const readback = [];
			if (mode === "no progress") {
				readback.push(sse());
			}
			if (mode === "missing on GET") {
				readback.push(rejection(404, "Result not found"));
			}
			const { send, requests, bodies } = stub(
				answer("previous"),
				mode === "unsafe cursor"
					? sse(created, begin(0, { type: "model_output" }), cursor, delta(0, { type: "text", text: "no cursor" }))
					: pending(),
				...readback,
				cancelled(),
			);
			const first = await send([initial]).result();
			const result = await send([initial, first, next], {
				...live,
				signal: controller.signal,
				onProviderStreamEvent: (event) => {
					if (providerEventType(event) !== "step.delta") {
						return;
					}
					if (mode === "abort") {
						controller.abort();
					}
					if (mode === "hook") {
						throw new Error("hook rejected the response");
					}
				},
			}).result();
			expect(result).toMatchObject({
				stopReason: mode === "abort" ? "aborted" : "error",
				...(mode === "hook" ? { errorMessage: "hook rejected the response" } : {}),
			});
			expect(isRetryableAssistantError(result)).toBe(mode !== "abort" && mode !== "hook");
			expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "previous"]);
			expect(requests.filter((req) => req.method === "GET")).toHaveLength(
				mode === "no progress" || mode === "missing on GET" ? 1 : 0,
			);
			await vi.waitFor(() => {
				const cancel = requests.at(-1);
				expect(cancel && new URL(cancel.url).pathname).toBe("/v1beta/interactions/job/cancel");
				expect(cancel?.signal.aborted).toBe(false);
			});
		},
	);
});

describe("Google Interactions provider registration", () => {
	it.each([
		{ background: true, store: false },
		{ background: true, stream: true, store: false },
		{ onPayload: () => ({ background: true, stream: true, store: false }) },
		{ background: true, onPayload: () => ({ background: true, store: false }) },
	] satisfies GoogleInteractionsOptions[])(
		"rejects background execution with storage disabled (%#)",
		async (options) => {
			const { send, requests } = stub(Response.json({ id: "job", status: "queued" }));
			const result = await send([initial], options).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("Google Interactions background execution requires store: true");
			expect(requests).toHaveLength(0);
		},
	);

	it("dispatches background submission, deferred fetch and cancel through the mixed Google provider", async () => {
		const models = createModels();
		const provider = googleProvider();
		for (const gemini4Id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon"] as const) {
			expect(getBuiltinModel("google", gemini4Id).api).toBe("google-interactions");
			expect(provider.getModels().find((entry) => entry.id === gemini4Id)?.api).toBe("google-interactions");
		}
		models.setProvider(provider);
		for (const gemini4Id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon"] as const) {
			const gemini4 = models.getModel("google", gemini4Id);
			expect(gemini4).toMatchObject({
				api: "google-interactions",
				compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
			});
			expect(gemini4?.promptCache).toBeUndefined();
			expect(getMidConvoToolSupport(gemini4)).toBe("changes");
		}
		const flash38 = models.getModel("google", "gemini-3.8-flash");
		expect(flash38?.api).toBe("google-generative-ai");
		expect(getMidConvoToolSupport(flash38)).toBe("none");
		expect(getMidConvoToolSupport({ ...model, provider: "google-ai-ultra" })).toBe("none");
		expect(getMidConvoToolSupport({ ...model, id: "gemini-3.8-flash" })).toBe("none");
		expect(getMidConvoToolSupport({ ...model, compat: { supportsMidConvoToolChanges: false } })).toBe("none");
		expect(getMidConvoToolSupport({ ...model, compat: { supportsMidConvoSystemMessages: false } })).toBe("none");
		expect(
			getMidConvoToolSupport(
				{ ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
				{ supportsMidConvoSystemMessages: false },
			),
		).toBe("none");
		const { fetch, bodies, requests } = stub(
			Response.json({ id: "job", model: model.id, status: "queued" }),
			Response.json({ id: "job", model: model.id, status: "in_progress" }),
			Response.json({
				id: "job",
				model: model.id,
				status: "completed",
				steps: [
					{ type: "system_input", content: [{ type: "text", text: "Do not echo these instructions" }] },
					{ type: "user_input", content: [{ type: "text", text: "Do not echo this" }] },
					{ type: "function_result", call_id: "call-1", result: "Do not echo this either" },
					{ type: "thought", signature: "deferred-signature" },
					{ type: "model_output", content: [{ type: "text", text: "Background answer" }] },
				],
			}),
			Response.json({ id: "job", status: "cancelled" }),
		);
		const options = { fetch, apiKey: "offline-key", maxRetries: 0 };
		const submitted = await models
			.streamSimple(model, { messages: [initial] }, { ...options, deferred: true })
			.result();
		expect(submitted.stopReason).toBe("deferred");
		const handle = submitted.deferred;
		if (!handle) {
			throw new Error("Missing deferred handle");
		}
		expect(bodies[0]).toMatchObject({ background: true, store: true, stream: false });
		const pending = await models.fetchDeferred(model, handle, options);
		expect(pending).toMatchObject({ stopReason: "deferred", deferred: handle });
		const ready = await models.fetchDeferred(model, handle, options);
		expect(ready).toMatchObject({
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: "deferred-signature" },
				{ type: "text", text: "Background answer" },
			],
		});
		expect(ready.googleInteractionsReplay?.steps.map((step) => step.type)).toEqual(["thought", "model_output"]);
		await models.cancelDeferred(model, handle, options);
		expect(new URL(requests[2].url).searchParams.has("include_input")).toBe(false);
		expect(requests.map((request) => [request.method, new URL(request.url).pathname])).toEqual([
			["POST", "/v1beta/interactions"],
			["GET", "/v1beta/interactions/job"],
			["GET", "/v1beta/interactions/job"],
			["POST", "/v1beta/interactions/job/cancel"],
		]);
	});
});

describe("Google Interactions deferred results", () => {
	it("emits only the current model steps from an echoed deferred GET", async () => {
		const currentSteps: Interactions.Step[] = [
			{ type: "thought", summary: [{ type: "text", text: "Checking both" }], signature: "new-thought" },
			{ type: "function_call", id: "call-new-1", name: tool.name, arguments: { region: "west" } },
			{ type: "function_call", id: "call-new-2", name: tool.name, arguments: { region: "west" } },
		];
		const steps: Interactions.Step[] = [
			{ type: "user_input", content: [{ type: "text", text: "Earlier question" }] },
			{ type: "model_output", content: [{ type: "text", text: "Old answer" }] },
			{ type: "user_input", content: [{ type: "text", text: "Check the status" }] },
			{ type: "thought", summary: [{ type: "text", text: "Checking west" }], signature: "old-thought" },
			{ type: "function_call", id: "call-old", name: tool.name, arguments: { region: "west" } },
			{
				type: "function_result",
				call_id: "call-old",
				name: tool.name,
				result: [{ type: "text", text: "west result" }],
			},
			...currentSteps,
		];
		const { fetch } = stub(Response.json({ id: "job-echo", model: model.id, status: "requires_action", steps }));
		const events = fetchDeferred(
			model,
			{ id: "job-echo", provider: model.provider, api: model.api, modelId: model.id },
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		);
		const calls = [];
		for await (const event of events) {
			if (event.type === "toolcall_end") {
				calls.push(event.toolCall);
			}
		}
		const result = await events.result();
		expect(result.stopReason).toBe("toolUse");
		expect(calls.map((call) => call.id)).toEqual(["call-new-1", "call-new-2"]);
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "Checking both", thinkingSignature: "new-thought" },
			{ type: "toolCall", id: "call-new-1", name: tool.name, arguments: { region: "west" } },
			{ type: "toolCall", id: "call-new-2", name: tool.name, arguments: { region: "west" } },
		]);
		expect(result.googleInteractionsReplay?.steps).toEqual(currentSteps);
	});

	it("does not inflate fetchDeferred totalTokens when multi-hop total_input_tokens exceeds initial_input_tokens", async () => {
		const deferredUsage: Interactions.Usage = {
			initial_input_tokens: 10_000,
			total_input_tokens: 25_000,
			total_cached_tokens: 18_000,
			total_output_tokens: 1_000,
			total_thought_tokens: 500,
			total_tool_use_tokens: 200,
			total_tokens: 26_700,
		};
		const { fetch } = stub(
			Response.json({
				id: "job-multi",
				model: model.id,
				status: "completed",
				usage: deferredUsage,
				steps: [{ type: "model_output", content: [{ type: "text", text: "Deferred multi-hop reply" }] }],
			}),
		);
		const result = await fetchDeferred(
			model,
			{ id: "job-multi", provider: model.provider, api: model.api, modelId: model.id },
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(result.usage).toMatchObject({
			input: 0,
			cacheRead: 18_000,
			output: 1_500,
			reasoning: 500,
			totalTokens: 11_700,
		});
		// Cost still charges for the re-prefilled uncached input (25,000 - 18,000 + 200 tool input = 7,200).
		expect(result.usage.cost.input).toBeCloseTo((7_200 * 3) / 1e6, 13);
		expect(result.usage.cost.cacheRead).toBeCloseTo((18_000 * 0.15) / 1e6, 13);
		expect(result.usage.cost.output).toBeCloseTo((1_500 * 15) / 1e6, 13);
	});

	it.each(["failed", "cancelled"])("preserves billed tokens and cost on terminal %s", async (status) => {
		const { send, fetch } = stub(
			sse(completed("stream", status, { usage: billedUsage })),
			Response.json({ id: "job", model: model.id, status, usage: billedUsage }),
		);
		const streamed = await send([initial]).result();
		const deferred = await fetchDeferred(
			model,
			{ id: "job", provider: model.provider, api: model.api, modelId: model.id },
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		).result();
		for (const result of [streamed, deferred]) {
			expect(result).toMatchObject({
				stopReason: "error",
				rawStopReason: status,
				usage: { totalTokens: 795 },
			});
			expect(result.usage.cost.input).toBeCloseTo(billedInputCost, 13);
			expect(result.usage.cost.output).toBeCloseTo(billedOutputCost, 13);
			expect(result.usage.cost.total).toBeCloseTo(billedInputCost + billedOutputCost, 13);
		}
	});

	it("extracts interaction.errors code and message on failed fetchDeferred", async () => {
		const { fetch } = stub(
			Response.json({
				id: "job-failed",
				model: model.id,
				status: "failed",
				errors: [{ code: "deadline_exceeded", message: "Deadline expired before operation could complete." }],
			}),
		);
		const deferred = await fetchDeferred(
			model,
			{ id: "job-failed", provider: model.provider, api: model.api, modelId: model.id },
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		).result();
		expect(deferred).toMatchObject({
			stopReason: "error",
			rawStopReason: "deadline_exceeded",
			errorMessage: "Deadline expired before operation could complete.",
		});
		expect(isRetryableAssistantError(deferred)).toBe(true);
	});
});
