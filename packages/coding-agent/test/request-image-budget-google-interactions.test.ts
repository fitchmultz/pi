import {
	cleanupSessionResources,
	createProvider,
	type FetchFunction,
	type Model,
	type Tool,
	type UserMessage,
	type VideoContent,
} from "@earendil-works/pi-ai";
import {
	stream as interactionsStream,
	streamSimple as interactionsStreamSimple,
} from "@earendil-works/pi-ai/api/google-interactions";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import {
	imagePart,
	isRecord,
	makeNoisyPngBase64,
	parseJsonObject,
	requireImage,
	toolResultWithImage,
} from "./request-image-budget-fixtures.ts";

describe("Google Interactions delta image budgeting in ModelRuntime", () => {
	afterEach(() => cleanupSessionResources());

	const imgA = makeNoisyPngBase64(320, 200, 21);
	const imgB = makeNoisyPngBase64(320, 200, 22);
	const imgC = makeNoisyPngBase64(320, 200, 23);

	function sseResponse(events: Array<Record<string, unknown>>): Response {
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}

	function sseToolCall(id: string, callId = "call_1", name = "read", args: Record<string, unknown> = {}): Response {
		return sseResponse([
			{ event_type: "step.start", index: 0, step: { type: "function_call", id: callId, name, arguments: args } },
			{ event_type: "step.stop", index: 0 },
			{ event_type: "interaction.completed", interaction: { id, status: "requires_action" } },
		]);
	}

	function sseText(id: string, text = "ok"): Response {
		return sseResponse([
			{ event_type: "step.start", index: 0, step: { type: "model_output" } },
			{ event_type: "step.delta", index: 0, delta: { type: "text", text } },
			{ event_type: "step.stop", index: 0 },
			{ event_type: "interaction.completed", interaction: { id, status: "completed" } },
		]);
	}

	async function createInteractionsRuntime(maxRequestBytes: number) {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({ "google-delta-test": { type: "api_key", key: "test-key" } }),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const model: Model<"google-interactions"> = {
			id: "gemini-4-neon",
			name: "Gemini 4 Neon",
			api: "google-interactions",
			provider: "google-delta-test",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/workos/google-ai-studio/v1beta",
			reasoning: true,
			input: ["text", "image", "video"],
			cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
			inputLimits: {
				maxRequestBytes,
				images: { maxPerRequest: 3600, resize: { maxWidth: 200, maxHeight: 200, jpegQuality: 70 } },
			},
		};
		runtime.registerNativeProvider(
			createProvider({
				id: "google-delta-test",
				auth: { apiKey: { name: "Test Key", resolve: async () => ({ auth: { apiKey: "test-key" } }) } },
				models: [model],
				api: {
					stream: interactionsStream,
					streamSimple: interactionsStreamSimple,
				},
			}),
		);
		const registeredModel = runtime.getModel("google-delta-test", "gemini-4-neon");
		if (!registeredModel) {
			throw new Error("Expected google-delta-test model");
		}
		return { runtime, model: registeredModel };
	}

	type CapturedInteractionsRequest = {
		rawText: string;
		raw: Record<string, unknown>;
	};

	function findStepPartData(
		body: CapturedInteractionsRequest,
		stepIndex: number,
		field: "content" | "result",
		partType: string,
	): string | undefined {
		const input = body.raw.input;
		const step: unknown = Array.isArray(input) ? input[stepIndex] : undefined;
		const rawParts = isRecord(step) ? step[field] : undefined;
		if (!Array.isArray(rawParts)) {
			return undefined;
		}
		const parts: unknown[] = rawParts;
		for (const part of parts) {
			if (isRecord(part) && part.type === partType && typeof part.data === "string") {
				return part.data;
			}
		}
		return undefined;
	}

	function createStubFetch(...responses: Response[]) {
		const bodies: CapturedInteractionsRequest[] = [];
		const fetch: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			const rawText = await request.text();
			const raw = parseJsonObject(rawText);
			bodies.push({ rawText, raw });
			const next = responses.shift();
			if (!next) {
				throw new Error("Unexpected fetch call");
			}
			return next;
		};
		return { bodies, fetch };
	}

	const readTool: Tool = {
		name: "read",
		description: "Read file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	};

	it("keeps prefix images byte-identical and preserves previous_interaction_id across turns exceeding maxRequestBytes", async () => {
		// Each noisy 320x200 PNG fits singly under 1.6x its length, while 2+ images exceed maxRequestBytes.
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const { bodies, fetch } = createStubFetch(
			sseToolCall("turn-1", "call_1", "read"),
			sseToolCall("turn-2", "call_2", "read"),
			sseText("turn-3", "all done"),
		);
		const opts = { fetch, sessionId: "delta-sess-1", maxRetries: 0 };

		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "first screenshot" }, imagePart(imgA)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			opts,
		);
		expect(turn1.errorMessage).toBeUndefined();
		expect(turn1.stopReason).toBe("toolUse");
		expect(bodies[0].raw.previous_interaction_id).toBeUndefined();
		expect(findStepPartData(bodies[0], 0, "content", "image")).toBe(imgA);

		// Turn 2: prefix imgA + delta imgB > maxRequestBytes, but delta imgB alone fits cleanly.
		const tr1 = toolResultWithImage("call_1", imgB);
		const turn2 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1] },
			opts,
		);
		expect(turn2.responseId).toBe("turn-2");
		expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
		expect(bodies[1].raw.input).toHaveLength(1);
		expect(findStepPartData(bodies[1], 0, "result", "image")).toBe(imgB);

		// Turn 3: prefix (imgA + imgB) far exceeds maxRequestBytes, yet prefix stays untouched and Turn 3 chains off turn-2!
		const tr2 = toolResultWithImage("call_2", imgC);
		const turn3 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1, turn2, tr2] },
			opts,
		);
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[2].raw.previous_interaction_id).toBe("turn-2");
		expect(bodies[2].raw.input).toHaveLength(1);
		expect(findStepPartData(bodies[2], 0, "result", "image")).toBe(imgC);
	});

	it("still budgets delta images to maxRequestBytes while keeping prefix images and prefixHash untouched", async () => {
		// Single delta image fits (1.6x), two images inside the same delta exceed maxRequestBytes.
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const { bodies, fetch } = createStubFetch(
			sseToolCall("turn-1", "call_1", "read"),
			sseText("turn-2", "budgeted"),
			sseText("turn-3", "continued"),
		);
		const opts = { fetch, sessionId: "delta-sess-2", maxRetries: 0 };

		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "prefix" }, imagePart(imgA)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			opts,
		);

		// Turn 2 delta adds two images (imgB + imgC > maxRequestBytes). Prefix imgA stays untouched so previous_interaction_id holds,
		// while oldest delta image imgB shrinks and newest delta image imgC stays full size.
		const tr1 = toolResultWithImage("call_1", imgB);
		const u2: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "compare" }, imagePart(imgC)],
			timestamp: 3,
		};
		const turn2 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1, u2] },
			opts,
		);
		expect(turn2.responseId).toBe("turn-2");
		expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
		expect(bodies[1].raw.input).toHaveLength(2);
		expect(findStepPartData(bodies[1], 0, "result", "image")?.length).toBeLessThan(imgB.length);
		expect(findStepPartData(bodies[1], 1, "content", "image")).toBe(imgC);
		expect(Buffer.byteLength(bodies[1].rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);

		// Turn 3 text follow-up still chains off turn-2 even though Turn 2 resized imgB on the wire,
		// because Turn 2 recorded its prefixHash against the canonical (unfitted) session transcript.
		const u3: UserMessage = { role: "user", content: "follow-up after fitted delta", timestamp: 4 };
		const turn3 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1, u2, turn2, u3] },
			opts,
		);
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[2].raw.previous_interaction_id).toBe("turn-2");
		expect(bodies[2].raw.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "follow-up after fitted delta" }] },
		]);
	});

	it("preserves previous_interaction_id across Turn 2 and Turn 3 after Turn 1 resizes an oversized image, and invalidates when the prefix image is edited", async () => {
		// Two images in Turn 1 exceed maxRequestBytes, forcing Turn 1 to shrink imgA before sending.
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const { bodies, fetch } = createStubFetch(
			sseText("turn-1", "saw both"),
			sseText("turn-2", "still chained"),
			sseText("turn-3", "chained again"),
			sseText("turn-4-edited", "replayed"),
		);
		const opts = { fetch, sessionId: "turn1-fitted-chain", maxRetries: 0 };

		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "compare both" }, imagePart(imgA), imagePart(imgB)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			opts,
		);
		expect(turn1.responseId).toBe("turn-1");
		expect(bodies[0].raw.previous_interaction_id).toBeUndefined();
		// Turn 1 shrunk its first image on the wire while keeping saved u1 untouched.
		expect(findStepPartData(bodies[0], 0, "content", "image")?.length).toBeLessThan(imgA.length);
		if (typeof u1.content === "string") {
			throw new Error("Expected array content");
		}
		expect(requireImage(u1.content[1]).data).toBe(imgA);

		// Turn 2 (text): chains off turn-1 using the canonical prefixHash instead of falling back to full replay.
		const u2: UserMessage = { role: "user", content: "what was on the left?", timestamp: 2 };
		const turn2 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, u2] },
			opts,
		);
		expect(turn2.responseId).toBe("turn-2");
		expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
		expect(bodies[1].raw.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "what was on the left?" }] },
		]);

		// Turn 3 (text): continues chaining off turn-2.
		const u3: UserMessage = { role: "user", content: "and on the right?", timestamp: 3 };
		const turn3 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, u2, turn2, u3] },
			opts,
		);
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[2].raw.previous_interaction_id).toBe("turn-2");
		expect(bodies[2].raw.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "and on the right?" }] },
		]);

		// Editing Turn 1's prefix image invalidates the canonical prefixHash and triggers a clean fitted full replay.
		const editedU1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "compare both" }, imagePart(imgC), imagePart(imgB)],
			timestamp: 1,
		};
		const turn4 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [editedU1, turn1, u2] },
			opts,
		);
		expect(turn4.responseId).toBe("turn-4-edited");
		expect(bodies[3].raw.previous_interaction_id).toBeUndefined();
		expect(bodies[3].raw.input).toHaveLength(3);
		expect(findStepPartData(bodies[3], 0, "content", "image")?.length).toBeLessThan(imgC.length);
		expect(Buffer.byteLength(bodies[3].rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);
	});

	it("refits full history when previous_interaction_id is rejected (404), when tools/system change, or when onPayload forces full replay", async () => {
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "initial" }, imagePart(imgA)],
			timestamp: 1,
		};

		const expectFullReplayFitted = (body: CapturedInteractionsRequest) => {
			expect(body.raw.previous_interaction_id).toBeUndefined();
			expect(body.raw.input).toHaveLength(3);
			expect(findStepPartData(body, 0, "content", "image")?.length).toBeLessThan(imgA.length);
			expect(findStepPartData(body, 2, "result", "image")).toBe(imgB);
			expect(Buffer.byteLength(body.rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);
		};

		// (1) 404 rejection on previous_interaction_id triggers full-history image refit.
		const run404Scenario = async () => {
			const { bodies, fetch } = createStubFetch(
				sseToolCall("turn-1", "call_1", "read"),
				Response.json({ error: { message: "Not found", code: "not_found" } }, { status: 404 }),
				sseText("turn-2-replayed", "ok"),
				sseText("turn-3-after-replay", "chained"),
			);
			const opts = { fetch, sessionId: "fallback-404", maxRetries: 0 };
			const turn1 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
				opts,
			);
			const tr1 = toolResultWithImage("call_1", imgB);
			const turn2 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1] },
				opts,
			);
			expect(turn2.responseId).toBe("turn-2-replayed");
			expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
			expectFullReplayFitted(bodies[2]);

			// Turn 3 chains off the full-replayed Turn 2 anchor even though Turn 2's full replay refitted imgA.
			const u3: UserMessage = { role: "user", content: "continue after replay", timestamp: 4 };
			const turn3 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1, turn2, u3] },
				opts,
			);
			expect(turn3.responseId).toBe("turn-3-after-replay");
			expect(bodies[3].raw.previous_interaction_id).toBe("turn-2-replayed");
			expect(bodies[3].raw.input).toEqual([
				{ type: "user_input", content: [{ type: "text", text: "continue after replay" }] },
			]);
		};

		// (2) System prompt / tool change invalidates prefixHash (delta === undefined), triggering full-history refit before sending.
		const runSystemChangeScenario = async () => {
			const { bodies, fetch } = createStubFetch(
				sseToolCall("turn-1", "call_1", "read"),
				sseText("turn-2-sys", "ok"),
			);
			const opts = { fetch, sessionId: "fallback-sys", maxRetries: 0 };
			const turn1 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
				opts,
			);
			const turn2 = await runtime.completeSimple(
				model,
				{
					systemPrompt: "different system prompt",
					tools: [readTool],
					messages: [u1, turn1, toolResultWithImage("call_1", imgB)],
				},
				opts,
			);
			expect(turn2.responseId).toBe("turn-2-sys");
			expect(bodies).toHaveLength(2);
			expectFullReplayFitted(bodies[1]);
		};

		// (3) onPayload setting store: false forces unchained full request and refits full history.
		const runStoreFalseScenario = async () => {
			const { bodies, fetch } = createStubFetch(
				sseToolCall("turn-1", "call_1", "read"),
				sseText("turn-2-nostore", "ok"),
			);
			const opts = { fetch, sessionId: "fallback-store-false", maxRetries: 0 };
			const turn1 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
				opts,
			);
			const turn2 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, toolResultWithImage("call_1", imgB)] },
				{
					...opts,
					onPayload: (payload) => {
						if (!isRecord(payload)) {
							throw new Error("Expected payload object");
						}
						return { ...payload, store: false };
					},
				},
			);
			expect(turn2.responseId).toBe("turn-2-nostore");
			expect(bodies[1].raw.store).toBe(false);
			expectFullReplayFitted(bodies[1]);
		};

		await run404Scenario();
		await runSystemChangeScenario();
		await runStoreFalseScenario();
	});

	it("retains native video alongside fitted images on Interactions delta and 404 full replay", async () => {
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model: registered } = await createInteractionsRuntime(maxRequestBytes);
		// A custom endpoint without the Files API keeps the video inline even during full replay.
		const model = { ...registered, baseUrl: "https://delta.example/v1beta" };
		const { bodies, fetch } = createStubFetch(
			sseToolCall("turn-1", "call_1", "read", { path: "demo.mp4" }),
			sseText("turn-2", "watched"),
			Response.json({ error: { message: "Not found", code: "not_found" } }, { status: 404 }),
			sseText("turn-3-replayed", "replayed"),
		);
		const opts = { fetch, sessionId: "combined-video-delta", maxRetries: 0 };

		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "screenshot then video" }, imagePart(imgA)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			opts,
		);

		const result = toolResultWithImage("call_1", imgB);
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "dmlkZW8=" };
		result.content.push(video);
		const turn2 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, result] },
			opts,
		);
		expect(turn2.responseId).toBe("turn-2");
		// Prefix imgA stayed untouched; delta sent imgB + video + previous_interaction_id.
		expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
		expect(bodies[1].raw.input).toHaveLength(1);
		expect(findStepPartData(bodies[1], 0, "result", "image")).toBe(imgB);
		expect(findStepPartData(bodies[1], 0, "result", "video")).toBe(video.data);

		// Turn 3 gets 404 on turn-2 -> full fallback refits imgA so full request + video fits, and re-attaches video!
		const u3: UserMessage = { role: "user", content: "what did you see?", timestamp: 3 };
		const turn3 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, result, turn2, u3] },
			opts,
		);
		expect(turn3.responseId).toBe("turn-3-replayed");
		expect(bodies[2].raw.previous_interaction_id).toBe("turn-2");
		expect(bodies[2].raw.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "what did you see?" }] },
		]);
		expect(bodies[3].raw.previous_interaction_id).toBeUndefined();
		expect(bodies[3].raw.input).toHaveLength(5);
		expect(findStepPartData(bodies[3], 0, "content", "image")?.length).toBeLessThan(imgA.length);
		expect(findStepPartData(bodies[3], 2, "result", "image")).toBe(imgB);
		expect(findStepPartData(bodies[3], 2, "result", "video")).toBe(video.data);
		expect(Buffer.byteLength(bodies[3].rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);
	});

	it.each([
		{
			label: "disableContinuation: true",
			mode: "simple" as const,
			opts: { disableContinuation: true, sessionId: "s" },
		},
		{ label: "cacheWarm: true", mode: "simple" as const, opts: { cacheWarm: true, sessionId: "s" } },
		{ label: "sessionId omitted", mode: "simple" as const, opts: { sessionId: undefined } },
		{ label: "store: false", mode: "direct" as const, opts: { store: false, sessionId: "s" } },
	])("budgets full transcript up front when continuation is ineligible ($label)", async ({ mode, opts }) => {
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const { bodies, fetch } = createStubFetch(sseToolCall("turn-1", "call_1", "read"), sseText("turn-2", "full-fit"));
		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "first" }, imagePart(imgA)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			{ fetch, sessionId: "s", maxRetries: 0 },
		);
		const history = {
			systemPrompt: "sys",
			tools: [readTool],
			messages: [u1, turn1, toolResultWithImage("call_1", imgB)],
		};
		const turn2 =
			mode === "simple"
				? await runtime.completeSimple(model, history, { fetch, maxRetries: 0, ...opts })
				: await runtime.complete(model, history, { fetch, maxRetries: 0, ...opts });

		expect(turn2.responseId).toBe("turn-2");
		expect(bodies[1].raw.previous_interaction_id).toBeUndefined();
		expect(bodies[1].raw.input).toHaveLength(3);
		expect(findStepPartData(bodies[1], 0, "content", "image")?.length).toBeLessThan(imgA.length);
		expect(findStepPartData(bodies[1], 2, "result", "image")).toBe(imgB);
		expect(Buffer.byteLength(bodies[1].rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);
	});
});
