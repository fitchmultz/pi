import type { Interactions } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGoogleLineBreakGuard } from "../src/api/google-client.ts";
import { stream as streamGoogle, streamSimple as streamGoogleSimple } from "../src/api/google-generative-ai.ts";
import {
	stream as streamInteractions,
	streamSimple as streamSimpleInteractions,
} from "../src/api/google-interactions.ts";
import { resolveGoogleInteractionsThreadAnchor } from "../src/api/google-interactions-thread.ts";
import { GOOGLE_NEON_STOP_SEQUENCES } from "../src/api/google-shared.ts";
import { stream as streamVertex, streamSimple as streamVertexSimple } from "../src/api/google-vertex.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { FetchFunction, Model } from "../src/types.ts";
import { isContextOverflow, isRecoverableLength } from "../src/utils/overflow.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model = {
	provider: "google",
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "google-interactions",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	reasoning: true,
	input: ["text"],
	contextWindow: 1_048_576,
	maxTokens: 65_536,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies Model<"google-interactions">;
const generationModel = { ...model, api: "google-generative-ai" } satisfies Model<"google-generative-ai">;
const planModel = { ...model, provider: "google-ai-ultra" } satisfies Model<"google-interactions">;
const user = { role: "user", content: "Hello", timestamp: 0 } as const;
const context = normalizeContext({ messages: [user] });
const options = { apiKey: "offline", maxRetries: 0 };
const eventHeaders = { "content-type": "text/event-stream" };
const pureLineBreakError =
	"Google stream ended without a finish reason: more than 512 consecutive line breaks. Retry the request.";
const encodeFrames = (...events: object[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
const sse = (...events: object[]) => new Response(encodeFrames(...events), { headers: eventHeaders });
const completed = (
	status: string,
	extra?: Partial<Interactions.InteractionCompletedEvent["interaction"]> & {
		errors?: Interactions.Interaction["errors"];
	},
	id = "test-interaction",
) => ({ event_type: "interaction.completed", interaction: { id, status, ...extra } });
const modelOutput = (text: string): Interactions.ModelOutputStep => ({
	type: "model_output",
	content: [{ type: "text", text }],
});
const generatedText = (text: string, finishReason?: string) => ({
	candidates: [{ content: { parts: [{ text }] }, finishReason }],
	usageMetadata: { candidatesTokenCount: 16_384 },
});
const interactionOutput = (text: string, status: string, tokens = 16_384) =>
	completed(status, { steps: [modelOutput(text)], usage: { total_output_tokens: tokens } });

afterEach(() => {
	cleanupSessionResources();
});

describe("Google decoded-text guard", () => {
	it.each([
		["pure LF", ["\n".repeat(512)], "\n"],
		["pure mixed CR/LF", ["prefix", "\r\r\n\n".repeat(128)], "\r"],
	] as const)("aborts on %s across streamed fragments", (_label, chunks, last) => {
		const controller = new AbortController();
		const check = createGoogleLineBreakGuard(controller);
		for (const safe of chunks) {
			check(safe);
		}
		expect(controller.signal.aborted).toBe(false);
		expect(() => check(last)).toThrow(pureLineBreakError);
		expect(controller.signal.aborted).toBe(true);
	});

	it.each([
		" ".repeat(711),
		"\n".repeat(509),
		"\n ".repeat(600),
		"\n\n ".repeat(600),
		"\n\n\n ".repeat(600),
		`\n\x14${"\n\x00".repeat(600)}`,
		`${"\r\r\n\n".repeat(128)}separator${"\n".repeat(512)}`,
	])("preserves a non-looping decoded sample (%#)", (text) => {
		const controller = new AbortController();
		expect(() => createGoogleLineBreakGuard(controller)(text)).not.toThrow();
		expect(controller.signal.aborted).toBe(false);
	});

	it.each(["STOP", "MAX_TOKENS"])("keeps the CR/LF guard active in a final %s chunk", async (finishReason) => {
		let signal: AbortSignal | undefined;
		const result = await streamGoogle(generationModel, context, {
			...options,
			fetch: async (input, init) => {
				signal = new Request(input, init).signal;
				return sse(generatedText("\r".repeat(512)), generatedText("\r", finishReason));
			},
		}).result();
		expect(result).toMatchObject({
			stopReason: "error",
			rawStopReason: finishReason,
			errorMessage: `Google stream ended with finish reason ${finishReason}: more than 512 consecutive line breaks. Retry the request.`,
		});
		expect(isRetryableAssistantError(result)).toBe(true);
		expect(signal?.aborted).toBe(true);
	});

	it.each(["google", "google-ai-ultra"])(
		"aborts the live HTTP body without aborting the caller on %s",
		async (provider) => {
			const caller = new AbortController();
			let httpAbort = false;
			const fetch: FetchFunction = async (input, init) => {
				const { signal } = new Request(input, init);
				return new Response(
					new ReadableStream<Uint8Array>({
						start(body) {
							signal.addEventListener("abort", () => {
								httpAbort = true;
								body.error(signal.reason);
							});
							body.enqueue(
								new TextEncoder().encode(
									encodeFrames(
										{ event_type: "step.start", index: 0, step: { type: "model_output" } },
										{ event_type: "step.delta", index: 0, delta: { type: "text", text: "\n".repeat(513) } },
									),
								),
							);
						},
					}),
					{ headers: eventHeaders },
				);
			};
			const result = await streamInteractions(provider === "google" ? model : planModel, context, {
				...options,
				headers: { authorization: "Bearer offline" },
				fetch,
				signal: caller.signal,
			}).result();
			expect(result).toMatchObject({ stopReason: "error", errorMessage: pureLineBreakError });
			expect(isRetryableAssistantError(result)).toBe(true);
			expect(httpAbort).toBe(true);
			expect(caller.signal.aborted).toBe(false);
		},
	);
});

describe("Google terminal whitespace loops", () => {
	const alternatingTails = ["\n ".repeat(8192), "\n\n ".repeat(5462), "\n\n\n ".repeat(4096), "\n\x00".repeat(8192)];
	it.each([...alternatingTails, "\r\r\n\n".repeat(4096), "\r".repeat(16384)])(
		"rejects an exact-period Interactions terminal snapshot loop (%#)",
		async (text) => {
			const result = await streamInteractions(model, context, {
				...options,
				fetch: async () => sse(interactionOutput(`start${text}`, "incomplete")),
			}).result();
			expect(result).toMatchObject({
				stopReason: "error",
				rawStopReason: "incomplete",
				errorMessage:
					'Google Interactions ended with status "incomplete" after repeating a degenerate whitespace/control loop. Retry the request.',
				streamTiming: { terminal: "completed" },
			});
			expect(isRetryableAssistantError(result)).toBe(true);
		},
	);

	it.each(alternatingTails)(
		"rejects a GenerateContent MAX_TOKENS loop that the CR/LF guard does not catch (%#)",
		async (text) => {
			const generated = await streamGoogle(generationModel, context, {
				...options,
				fetch: async () => sse(generatedText(`start${text}`, "MAX_TOKENS")),
			}).result();
			expect(generated).toMatchObject({
				stopReason: "error",
				rawStopReason: "MAX_TOKENS",
				errorMessage:
					"Google stream ended with finish reason MAX_TOKENS after repeating a degenerate whitespace/control loop. Retry the request.",
				streamTiming: { terminal: "completed" },
			});
			expect(isRetryableAssistantError(generated)).toBe(true);
		},
	);

	it.each([
		{ label: "a small periodic tail", text: `start${"\n ".repeat(8191)}`, tokens: 16_384 },
		{ label: "a whitespace tail without line breaks", text: `start${" ".repeat(16_384)}`, tokens: 16_384 },
		{ label: "only 16,383 output tokens", text: `start${"\n ".repeat(8192)}`, tokens: 16_383 },
		{ label: "a nonperiodic tail", text: `start${"\n ".repeat(4096)}\t ${"\n ".repeat(4096)}`, tokens: 16_384 },
		{ label: "only nonperiodic whitespace", text: `${"\n ".repeat(4096)}\t ${"\n ".repeat(4096)}`, tokens: 16_384 },
		{ label: "a real partial answer", text: "The answer is", tokens: 16_384 },
	])("preserves $label on a length stop", async ({ text, tokens }) => {
		const google = generatedText(text, "MAX_TOKENS");
		google.usageMetadata.candidatesTokenCount = tokens;
		const result = await streamGoogle(generationModel, context, {
			...options,
			fetch: async () => sse(google),
		}).result();
		expect(result).toMatchObject({ stopReason: "length", content: [{ type: "text", text }] });
		const interaction = await streamInteractions(model, context, {
			...options,
			fetch: async () => sse(interactionOutput(text, "incomplete", tokens)),
		}).result();
		expect(interaction).toMatchObject({ stopReason: "length", content: [{ type: "text", text }] });
	});

	it("keeps Neon stop sequences safe for indented Markdown", () => {
		const text = "Summary:\n- item:\n  1. subitem\n\n\n\n```ts\n  const x = 1;\n```\n";
		expect(GOOGLE_NEON_STOP_SEQUENCES.length).toBeLessThanOrEqual(5);
		for (const sequence of GOOGLE_NEON_STOP_SEQUENCES) {
			expect(sequence.length).toBeGreaterThan(0);
			expect(sequence).not.toMatch(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/);
			expect(text).not.toContain(sequence);
		}
	});

	it("preserves a completed blank-line code fixture unchanged on both APIs", async () => {
		const text = `\`\`\`text${"\n\t".repeat(600)}\n\`\`\``;
		expect(GOOGLE_NEON_STOP_SEQUENCES.some((sequence) => text.includes(sequence))).toBe(false);
		const generated = await streamGoogle(generationModel, context, {
			...options,
			fetch: async () => sse(generatedText(text), { candidates: [{ finishReason: "STOP" }] }),
		}).result();
		const interaction = await streamInteractions(model, context, {
			...options,
			fetch: async () =>
				sse(
					{ event_type: "step.start", index: 0, step: { type: "model_output" } },
					{ event_type: "step.delta", index: 0, delta: { type: "text", text } },
					completed("completed"),
				),
		}).result();
		for (const result of [generated, interaction]) {
			expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text }] });
		}
	});

	it("does not reject a periodic tail on completed turns or truncated turns that include a tool call", async () => {
		const tail = "\n\t".repeat(8192);
		const call = { id: "lookup", name: "lookup" };
		const complete = await streamGoogle(generationModel, context, {
			...options,
			fetch: async () => sse(generatedText(tail, "STOP")),
		}).result();
		expect(complete).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: tail }] });

		const google = await streamGoogle(generationModel, context, {
			...options,
			fetch: async () =>
				sse({ candidates: [{ content: { parts: [{ functionCall: call }] } }] }, generatedText(tail, "MAX_TOKENS")),
		}).result();
		const interaction = await streamInteractions(model, context, {
			...options,
			fetch: async () =>
				sse(
					completed("incomplete", {
						steps: [{ type: "function_call", ...call, arguments: {} }, modelOutput(tail)],
						usage: { total_output_tokens: 16_384 },
					}),
				),
		}).result();
		for (const result of [google, interaction]) {
			expect(result).toMatchObject({
				stopReason: "length",
				content: [{ type: "toolCall" }, { type: "text", text: tail }],
			});
		}
	});
});

describe("Google terminal diagnostics", () => {
	it("gives prompt blocking precedence over a continuation token", async () => {
		const fetch = vi.fn<FetchFunction>(async () =>
			sse({
				candidates: [{ finishReason: "CONTINUATION", continuationToken: "unused" }],
				promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "Blocked prompt detail" },
			}),
		);
		const result = await streamGoogle(generationModel, context, { ...options, fetch }).result();
		expect(result).toMatchObject({
			stopReason: "error",
			rawStopReason: "SAFETY",
			streamTiming: { terminal: "error" },
		});
		expect(result.errorMessage).toContain("Blocked prompt detail");
		expect(result.streamTiming?.lastEventMs).toBeGreaterThanOrEqual(0);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each([
		{ finishReason: "STOP", stopReason: "stop", terminal: "completed" },
		{ finishReason: "MAX_TOKENS", stopReason: "length", terminal: "completed" },
		{ finishReason: "SAFETY", stopReason: "error", terminal: "error" },
		{ finishReason: undefined, stopReason: "error", terminal: "eof" },
	])("records $terminal with finishReason=$finishReason, including a trailing usage chunk", async (row) => {
		const fetch: FetchFunction = async () =>
			sse(generatedText("Partial answer", row.finishReason), { usageMetadata: { candidatesTokenCount: 7 } });
		const result = await streamVertex({ ...model, api: "google-vertex" }, context, { ...options, fetch }).result();
		expect(result).toMatchObject({
			stopReason: row.stopReason,
			streamTiming: { terminal: row.terminal },
		});
		expect(result.streamTiming?.lastEventMs).toBeGreaterThanOrEqual(0);
	});

	it("records HTTP response timing without a stream terminal on a 503 rejection", async () => {
		const result = await streamGoogle(generationModel, context, {
			...options,
			fetch: async () =>
				Response.json({ error: { code: 503, message: "Temporarily unavailable" } }, { status: 503 }),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Temporarily unavailable");
		expect(result.streamTiming?.firstResponseMs).toBeGreaterThanOrEqual(0);
		expect(result.streamTiming?.lastEventMs).toBeUndefined();
		expect(result.streamTiming?.terminal).toBeUndefined();
	});

	it.each([
		{ maxTokens: 2048, budgetTokens: 8192, expected: 1024 },
		{ maxTokens: 512, budgetTokens: 8192, expected: 511 },
		{ maxTokens: 2048, budgetTokens: 128, expected: 128 },
		{ maxTokens: 512, budgetTokens: -1, expected: -1 },
		{ maxTokens: 512, budgetTokens: 0, expected: 0 },
		{ maxTokens: undefined, budgetTokens: 8192, expected: 8192 },
	])(
		"sets Gemini 2.5 thinkingBudget=$expected for maxTokens=$maxTokens and budgetTokens=$budgetTokens",
		async ({ maxTokens, budgetTokens, expected }) => {
			const fetch: FetchFunction = async (input, init) => {
				expect(await new Request(input, init).json()).toMatchObject({
					generationConfig: { thinkingConfig: { thinkingBudget: expected } },
				});
				return sse(generatedText("Done", "STOP"));
			};
			const result = await streamGoogle({ ...generationModel, id: "gemini-2.5-flash" }, context, {
				...options,
				fetch,
				maxTokens,
				thinking: { enabled: true, budgetTokens },
			}).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
		},
	);

	it.each([
		{ id: "gemini-2.5-flash-lite", maxTokens: 512, expected: 0 },
		{ id: "gemini-2.5-flash-lite", maxTokens: 1200, expected: 0 },
		{ id: "gemini-2.5-flash-lite", maxTokens: 2048, expected: 1024 },
		{ id: "gemini-2.5-pro", maxTokens: 100, expected: 8192 },
		{ id: "gemini-2.5-pro", maxTokens: 256, expected: 255 },
		{ id: "gemini-2.5-pro", maxTokens: 1100, expected: 128 },
	])(
		"respects the model thinking minimum for $id with a $maxTokens-token cap",
		async ({ id, maxTokens, expected }) => {
			const fetch: FetchFunction = async (input, init) => {
				expect(await new Request(input, init).json()).toMatchObject({
					generationConfig: { maxOutputTokens: maxTokens, thinkingConfig: { thinkingBudget: expected } },
				});
				return sse(generatedText("Done", "STOP"));
			};
			const result = await streamGoogle({ ...generationModel, id }, context, {
				...options,
				fetch,
				maxTokens,
				thinking: { enabled: true, budgetTokens: 8192 },
			}).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
		},
	);

	it("distinguishes an explicit simple output cap from the same model default on GenerateContent and Vertex", async () => {
		const flash = { ...generationModel, id: "gemini-2.5-flash", thinkingLevelMap: { low: "low" }, maxTokens: 2048 };
		for (const maxTokens of [undefined, 2048]) {
			const fetch: FetchFunction = async (input, init) => {
				expect(await new Request(input, init).json()).toMatchObject({
					generationConfig: {
						maxOutputTokens: 2048,
						thinkingConfig: { thinkingBudget: maxTokens === undefined ? 2048 : 1024 },
					},
				});
				return sse(generatedText("Done", "STOP"));
			};
			const simpleOptions = { ...options, fetch, reasoning: "low", maxTokens } as const;
			for (const run of [
				streamGoogleSimple(flash, context, simpleOptions),
				streamVertexSimple({ ...flash, api: "google-vertex" }, context, simpleOptions),
			]) {
				const result = await run.result();
				expect(result.stopReason, result.errorMessage).toBe("stop");
			}
		}
	});
});

describe("Google Interactions incomplete turns", () => {
	it.each([
		{ nonThinking: 65_436, thinking: 100, status: "error", total: 65_536 },
		{ nonThinking: 4096, thinking: 0, status: "error", total: 4096 },
		{ nonThinking: 4095, thinking: 1, status: "length", total: 4096 },
	])("does not extend $nonThinking non-reasoning tokens without a visible reply", async (row) => {
		const fetch = vi.fn<FetchFunction>(async () =>
			sse(
				completed("incomplete", {
					continuation_token: "unused",
					usage: {
						total_input_tokens: 1000,
						total_output_tokens: row.nonThinking,
						total_thought_tokens: row.thinking,
					},
				}),
			),
		);
		const result = await streamInteractions(model, context, { ...options, fetch }).result();
		expect(fetch).toHaveBeenCalledOnce();
		expect(result).toMatchObject({ stopReason: row.status, rawStopReason: "incomplete" });
		expect(isRetryableAssistantError(result)).toBe(row.status === "error");
		expect(result.errorMessage).toBe(
			row.status === "error"
				? `Google Interactions ended with status "incomplete" after exhausting ${row.total} output tokens (${row.thinking} reasoning) without usable output. Retry the request.`
				: undefined,
		);
	});

	it("surfaces a provider diagnostic and keeps the raw incomplete status", async () => {
		const fetch: FetchFunction = async () =>
			sse(
				completed("incomplete", {
					errors: [
						{ code: "stopped", message: "The provider truncated its response." },
						{ code: "other", message: "A later diagnostic." },
					],
				}),
			);
		expect(await streamInteractions(model, context, { ...options, fetch }).result()).toMatchObject({
			stopReason: "length",
			rawStopReason: "incomplete",
			errorMessage: "The provider truncated its response.",
		});
	});

	it.each([
		{ steps: [], message: "without usable output" },
		{ steps: [modelOutput(`start${"\n ".repeat(8192)}`)], message: "repeating a degenerate whitespace/control loop" },
	])("preserves provider diagnostics on retryable terminal failures ($message)", async ({ steps, message }) => {
		const result = await streamInteractions(model, context, {
			...options,
			fetch: async () =>
				sse(
					completed("incomplete", {
						steps,
						usage: { total_output_tokens: 16_384 },
						errors: [{ code: "stopped", message: "The provider truncated its response." }],
					}),
				),
		}).result();
		expect(result).toMatchObject({ stopReason: "error", rawStopReason: "incomplete" });
		expect(result.errorMessage).toContain(message);
		expect(result.errorMessage).toContain("The provider truncated its response.");
		expect(isRetryableAssistantError(result)).toBe(true);
	});

	it("names the actual context-clamped output cap without changing retry or overflow classification", async () => {
		const narrow = { ...model, contextWindow: 6_000 };
		const result = await streamSimpleInteractions(narrow, context, {
			...options,
			maxTokens: 20_000,
			fetch: async (input, init) => {
				const body: unknown = await new Request(input, init).json();
				const config: unknown =
					body !== null && typeof body === "object" && "generation_config" in body
						? body.generation_config
						: undefined;
				if (
					config === null ||
					typeof config !== "object" ||
					!("max_output_tokens" in config) ||
					typeof config.max_output_tokens !== "number"
				) {
					throw new Error("Expected max_output_tokens");
				}
				const cap = config.max_output_tokens;
				expect(cap).toBeGreaterThan(1);
				expect(cap).toBeLessThan(20_000);
				return sse(interactionOutput(`Truncated at ${cap}`, "incomplete", cap));
			},
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("length");
		expect(result.errorMessage).toBe(
			`Response was truncated because available context limited output to ${result.usage.output.toLocaleString("en-US")} tokens.`,
		);
		expect(isRecoverableLength(result, 20_000)).toBe(true);
		expect(isContextOverflow(result, narrow.contextWindow)).toBe(false);
	});

	it("clears the raw status before opening and reading a continuation", async () => {
		const fetch = vi
			.fn<FetchFunction>()
			.mockImplementationOnce(async () => sse(completed("requires_continuation", { continuation_token: "next" })))
			.mockImplementationOnce(async () =>
				sse({ event_type: "step.start", index: 0, step: modelOutput("restarted") }),
			);
		const result = await streamInteractions(model, context, { ...options, fetch, store: false }).result();
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "Google Interactions stream ended before a terminal response event",
		});
		expect(result.rawStopReason).toBeUndefined();
	});

	it("stops after three checkpoint retries even when each disconnect returns a fresh token", async () => {
		let hop = 0;
		const fetch = vi.fn<FetchFunction>(async () => {
			if (++hop === 5) {
				return sse(completed("completed"));
			}
			return sse({
				event_type: "interaction.status_update",
				interaction_id: `checkpoint-hop-${hop}`,
				status: "in_progress",
				continuation_token: `checkpoint-${hop}`,
			});
		});
		const result = await streamInteractions(model, context, { ...options, fetch, store: false }).result();
		expect(fetch).toHaveBeenCalledTimes(4);
		expect(result.stopReason).toBe("error");
		expect(isRetryableAssistantError(result)).toBe(true);
	});

	it("resets consecutive checkpoint retries when a hop finishes cleanly", async () => {
		const responses = [
			sse({
				event_type: "interaction.status_update",
				interaction_id: "hop-1-a",
				status: "in_progress",
				continuation_token: "checkpoint-1",
			}),
			sse({
				event_type: "interaction.status_update",
				interaction_id: "hop-1-b",
				status: "in_progress",
				continuation_token: "checkpoint-2",
			}),
			sse(completed("requires_continuation", { continuation_token: "hop-1-done" }, "hop-1-final")),
			sse({
				event_type: "interaction.status_update",
				interaction_id: "hop-2-a",
				status: "in_progress",
				continuation_token: "checkpoint-3",
			}),
			sse({
				event_type: "interaction.status_update",
				interaction_id: "hop-2-b",
				status: "in_progress",
				continuation_token: "checkpoint-4",
			}),
			sse(completed("completed", { steps: [modelOutput("recovered across hops")] }, "hop-2-final")),
		];
		let call = 0;
		const fetch = vi.fn<FetchFunction>(async () => {
			const response = responses.at(call++);
			if (response === undefined) {
				throw new Error(`Unexpected call ${call}`);
			}
			return response;
		});
		const result = await streamInteractions(model, context, { ...options, fetch, store: false }).result();
		expect(fetch).toHaveBeenCalledTimes(6);
		expect(result).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered across hops" }],
		});
	});

	it("treats completed function calls as actionable", async () => {
		const first = completed("completed", {
			steps: [{ type: "function_call", id: "valid-call", name: "lookup", arguments: {} }],
		});
		const good = await streamInteractions(model, context, { ...options, fetch: async () => sse(first) }).result();
		expect(good).toMatchObject({
			stopReason: "toolUse",
			rawStopReason: "completed",
			googleInteractionsReplay: { steps: first.interaction.steps },
		});
	});

	it.each([
		{ status: "incomplete", stopReason: "length" },
		{ status: "completed", stopReason: "toolUse" },
	])("does not persist truncated call arguments or a thread anchor on $status", async ({ status, stopReason }) => {
		const bad = await streamInteractions(model, context, {
			...options,
			sessionId: `google-truncation-malformed-tool-${status}`,
			fetch: async () =>
				sse(
					{
						event_type: "step.start",
						index: 0,
						step: { type: "function_call", id: "bad-call", name: "lookup", arguments: {} },
					},
					{ event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"arg":' } },
					completed(status),
				),
		}).result();
		expect(bad).toMatchObject({ stopReason, content: [{ type: "toolCall", id: "bad-call" }] });
		const truncatedCall = bad.content.find((block) => block.type === "toolCall");
		expect(truncatedCall?.argumentsError).toContain('Received arguments:\n{"arg":');
		expect(bad.googleInteractionsReplay).toBeUndefined();
	});

	it("aligns portable replay and native thread lookup without resurrecting cross-model anchors", async () => {
		const good = await streamInteractions(model, context, {
			...options,
			sessionId: "google-truncation-thread",
			fetch: async () => sse(interactionOutput("good", "completed", 1)),
		}).result();
		const anchor = resolveGoogleInteractionsThreadAnchor(model, [user, good])?.anchor;
		expect(anchor).toBeDefined();
		const cut = await streamInteractions(model, context, {
			...options,
			fetch: async () =>
				sse(
					completed(
						"incomplete",
						{ steps: [{ type: "thought", summary: [{ type: "text", text: "Discard me" }] }] },
						"cut",
					),
				),
		}).result();
		expect(resolveGoogleInteractionsThreadAnchor(model, [user, good, cut], anchor)?.anchor.id).toBe(
			"test-interaction",
		);
		expect(
			resolveGoogleInteractionsThreadAnchor(model, [user, good, { ...cut, model: "gemini-4-helium" }], anchor),
		).toBeUndefined();
		const replayed = await streamInteractions(model, normalizeContext({ messages: [user, good, cut, user] }), {
			...options,
			fetch: async (input, init) => {
				expect(await new Request(input, init).json()).toMatchObject({
					input: [{ type: "user_input" }, { type: "model_output" }, { type: "user_input" }],
				});
				return sse(completed("completed"));
			},
		}).result();
		expect(replayed.stopReason, replayed.errorMessage).toBe("stop");
	});
});
