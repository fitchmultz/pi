import { describe, expect, it, vi } from "vitest";
import { classify, GEMINI_DECISION_1_MODEL } from "../src/api/google-decisions.ts";
import type { ClassifierContext, ImageContent } from "../src/types.ts";

const model = GEMINI_DECISION_1_MODEL;

const context: ClassifierContext = {
	state: { diff: "+const cache = new Map();" },
	questions: {
		category: {
			type: "choice",
			instructions: "Classify the change",
			criteria: { cache: "Caching logic", schema: "" },
		},
		quality: {
			type: "score",
			instructions: "Rate adherence",
			criteria: ["poor", "ok", "good"],
		},
		primitive_violation: {
			type: "bool",
			instructions: "Did the diff introduce a custom statement cache instead of DatabaseSync.createTagStore?",
			criteria: { true: "Added custom cache", false: "Used native tag store" },
		},
	},
};

/** Response shape verified against live `POST /v1beta/decisions` (`gemini-decision-1`) calls. */
const wireAnswers = {
	primitive_violation: {
		confidence: 0.8641334687783415,
		noul: 0.8641334687783415,
		type: "noul",
	},
	quality: {
		confidence: 0.40548185733453834,
		score: 1.0091950615380632,
		probabilities: { "1": 0.40548185733453834, "0": 0.29266154056369914, "2": 0.30185660210176246 },
		legend: { "1": "ok", "0": "poor", "2": "good" },
		type: "score",
	},
	category: {
		confidence: 0.9966809172497584,
		choice: "cache",
		probabilities: { cache: 0.9966809172497584, schema: 0.003319082750241533 },
		type: "choice",
	},
};

const wireUsage = {
	total_tokens: 230,
	total_input_tokens: 230,
	input_tokens_by_modality: [{ modality: "text", tokens: 230 }],
	total_output_tokens: 0,
};

const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };

function requestUrl(input: string | URL | Request): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.href;
	}
	return input.url;
}

function parseJsonObject(body: RequestInit["body"]): Record<string, unknown> {
	if (typeof body !== "string") {
		throw new Error("Expected JSON string request body");
	}
	const parsed: unknown = JSON.parse(body);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object request body");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function getObjectField(obj: Record<string, unknown>, key: string): Record<string, unknown> {
	const value = obj[key];
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Expected object field ${key}`);
	}
	return Object.fromEntries(Object.entries(value));
}

describe("Google Decisions", () => {
	it("maps questions to Gemini Decisions types, authenticates with x-goog-api-key, and prices usage", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json({ answers: wireAnswers, usage: wireUsage }),
		);

		const result = await classify(model, context, { apiKey: "secret", fetch });

		expect(fetch).toHaveBeenCalledOnce();
		const [url, init] = fetch.mock.calls[0];
		expect(requestUrl(url)).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
		const headers = new Headers(init?.headers);
		expect(headers.get("x-goog-api-key")).toBe("secret");
		expect(headers.get("authorization")).toBeNull();
		expect(parseJsonObject(init?.body)).toEqual({
			model: "gemini-decision-1",
			input: JSON.stringify(context.state),
			questions: {
				category: {
					type: "choice",
					instructions: "Classify the change",
					criteria: { cache: "Caching logic", schema: "" },
				},
				quality: {
					type: "score",
					instructions: "Rate adherence",
					criteria: ["poor", "ok", "good"],
				},
				primitive_violation: {
					type: "noul",
					instructions: "Did the diff introduce a custom statement cache instead of DatabaseSync.createTagStore?",
					criteria: {
						true_description: "Added custom cache",
						false_description: "Used native tag store",
					},
				},
			},
		});
		expect(result.stopReason).toBe("stop");
		expect(result.answers).toEqual({
			category: {
				type: "choice",
				choice: "cache",
				probabilities: { cache: 0.9966809172497584, schema: 0.003319082750241533 },
				confidence: 0.9966809172497584,
			},
			quality: {
				type: "score",
				score: 1.0091950615380632,
				confidence: 0.40548185733453834,
			},
			primitive_violation: {
				type: "bool",
				probability: 0.8641334687783415,
			},
		});
		expect(result.usage).toMatchObject({ input: 230, output: 0, cacheRead: 0, totalTokens: 230 });
		expect(result.usage?.cost.total).toBeCloseTo(0.000023, 12);
	});

	it("sends multimodal images as base64 parts after the JSON text state", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json({
				answers: wireAnswers,
				usage: {
					total_tokens: 1184,
					total_input_tokens: 1184,
					input_tokens_by_modality: [
						{ modality: "text", tokens: 95 },
						{ modality: "image", tokens: 1089 },
					],
					total_output_tokens: 0,
				},
			}),
		);

		const result = await classify(
			model,
			{ ...context, images: [image, { ...image, mimeType: "image/jpeg" }] },
			{ apiKey: "secret", fetch },
		);

		expect(result.stopReason).toBe("stop");
		expect(parseJsonObject(fetch.mock.calls[0]?.[1]?.body).input).toEqual([
			{ type: "text", text: JSON.stringify(context.state) },
			{ type: "image", data: "aW1hZ2U=", mime_type: "image/png" },
			{ type: "image", data: "aW1hZ2U=", mime_type: "image/jpeg" },
		]);
		expect(result.usage?.totalTokens).toBe(1184);
	});

	it("maps non-conforming or prototype-sensitive question IDs to safe wire keys and restores them", async () => {
		const specialQuestions: ClassifierContext["questions"] = {};
		Object.defineProperty(specialQuestions, "__proto__", {
			value: { type: "bool", instructions: "Is this true?", criteria: { true: "", false: "" } },
			enumerable: true,
			configurable: true,
			writable: true,
		});
		specialQuestions["has spaces?"] = {
			type: "bool",
			instructions: "Has spaces?",
			criteria: { true: "Yes", false: "" },
		};
		specialQuestions.q_0 = { type: "bool", instructions: "Existing q_0", criteria: { true: "", false: "" } };
		const specialContext: ClassifierContext = {
			state: {},
			questions: specialQuestions,
		};
		const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
			const sentQuestions = getObjectField(parseJsonObject(init?.body), "questions");
			return Response.json({
				answers: Object.fromEntries(
					Object.keys(sentQuestions).map((key, index) => [
						key,
						{ type: "noul", noul: 0.25 * (index + 1), confidence: 0.8 },
					]),
				),
			});
		});

		const result = await classify(model, specialContext, { apiKey: "secret", fetch });

		const sentKeys = Object.keys(getObjectField(parseJsonObject(fetch.mock.calls[0]?.[1]?.body), "questions"));
		expect(sentKeys).toEqual(["q_1", "q_2", "q_0"]);
		expect(result.stopReason).toBe("stop");
		expect(Object.hasOwn(result.answers, "__proto__")).toBe(true);
		expect(result.answers.__proto__).toEqual({ type: "bool", probability: 0.25 });
		expect(result.answers["has spaces?"]).toEqual({ type: "bool", probability: 0.5 });
		expect(result.answers.q_0).toEqual({ type: "bool", probability: 0.75 });
	});

	it("fails when a question is refused or missing and retains billed usage", async () => {
		const refused = await classify(model, context, {
			apiKey: "secret",
			fetch: async () =>
				Response.json({
					answers: { ...wireAnswers, primitive_violation: { type: "refusal" } },
					usage: wireUsage,
				}),
		});
		const missing = await classify(model, context, {
			apiKey: "secret",
			fetch: async () =>
				Response.json({
					answers: { category: wireAnswers.category, quality: wireAnswers.quality },
				}),
		});

		expect(refused.stopReason).toBe("error");
		expect(refused.answers).toEqual({});
		expect(refused.errorMessage).toBe("Google Decisions refused to answer primitive_violation");
		expect(refused.usage).toMatchObject({ input: 230 });
		expect(missing.stopReason).toBe("error");
		expect(missing.errorMessage).toContain("did not return an answer for primitive_violation");
	});

	it("fails a spending-cap 429 after one request and still retries an ordinary 429", async () => {
		// The body Google returned through Cloudflare AI Gateway once the billing account reached its cap.
		const spendingCap = JSON.stringify({
			error: {
				message:
					"Your billing account has exceeded its monthly spending cap. Please go to AI Studio at https://ai.studio/billing to manage your billing. Learn more at https://ai.google.dev/gemini-api/docs/billing#tier-spend-caps. ",
				code: "too_many_requests",
			},
		});
		const capped = vi.fn<typeof globalThis.fetch>(
			async () => new Response(spendingCap, { status: 429, headers: { "retry-after": "0" } }),
		);
		const throttled = vi
			.fn<typeof globalThis.fetch>(async () => Response.json({ answers: wireAnswers }))
			.mockResolvedValueOnce(
				Response.json(
					{
						error: {
							code: 429,
							message: "Resource has been exhausted (e.g. check quota).",
							status: "RESOURCE_EXHAUSTED",
						},
					},
					{ status: 429, headers: { "retry-after": "0" } },
				),
			);

		const cappedResult = await classify(model, context, { apiKey: "secret", fetch: capped });
		const throttledResult = await classify(model, context, { apiKey: "secret", fetch: throttled });

		expect(capped).toHaveBeenCalledOnce();
		expect(cappedResult.stopReason).toBe("error");
		expect(cappedResult.errorMessage).toContain("exceeded its monthly spending cap");
		expect(throttled).toHaveBeenCalledTimes(2);
		expect(throttledResult.stopReason).toBe("stop");
	});

	it("rejects models for other classifier APIs, missing API keys, and excessive image counts", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ answers: wireAnswers }));
		const otherApi = await classify({ ...model, api: "openai-decisions" }, context, { apiKey: "secret", fetch });
		const noKey = await classify(model, context, { fetch });
		const tooManyImages = await classify(
			model,
			{ ...context, images: Array.from({ length: 3601 }, () => image) },
			{ apiKey: "secret", fetch },
		);

		expect(fetch).not.toHaveBeenCalled();
		expect(otherApi.errorMessage).toContain("Unsupported classifier API: openai-decisions");
		expect(noKey.errorMessage).toContain("No API key for provider: google");
		expect(tooManyImages.errorMessage).toContain("at most 3600 images, got 3601");
	});

	it("authenticates with cf-aig-authorization from options or model headers without sending x-goog-api-key", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json({ answers: wireAnswers, usage: wireUsage }),
		);
		const gatewayModel = {
			...model,
			provider: "google-cf",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acc123/workos/google-ai-studio/v1beta",
		};

		const viaOptions = await classify(gatewayModel, context, {
			headers: { "cf-aig-authorization": "Bearer cf-token" },
			fetch,
		});
		const viaModel = await classify(
			{ ...gatewayModel, headers: { "cf-aig-authorization": "Bearer cf-model-token" } },
			context,
			{ fetch },
		);

		expect(viaOptions.stopReason).toBe("stop");
		expect(viaModel.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledTimes(2);
		const firstHeaders = new Headers(fetch.mock.calls[0]?.[1]?.headers);
		expect(firstHeaders.get("cf-aig-authorization")).toBe("Bearer cf-token");
		expect(firstHeaders.get("x-goog-api-key")).toBeNull();
		expect(firstHeaders.get("authorization")).toBeNull();
		const secondHeaders = new Headers(fetch.mock.calls[1]?.[1]?.headers);
		expect(secondHeaders.get("cf-aig-authorization")).toBe("Bearer cf-model-token");
		expect(secondHeaders.get("x-goog-api-key")).toBeNull();
		expect(secondHeaders.get("authorization")).toBeNull();
	});
});
