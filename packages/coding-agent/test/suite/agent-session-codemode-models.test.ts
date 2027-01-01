import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type {
	AssistantImages,
	ClassifierModel,
	ClassifierResult,
	ImageModel,
	ImagesContext,
} from "@earendil-works/pi-ai";
import { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS } from "@earendil-works/pi-codemode";
import { describe, expect, it, onTestFinished } from "vitest";
import { getPackageDir } from "../../src/config.ts";
import { createToolDefinitionFromAgentTool } from "../../src/core/tools/tool-definition-wrapper.ts";
import { createCodemodeTool } from "../../src/extensions/codemode/tool.ts";
import {
	checkSavedImages,
	createCodemodeHarness,
	resultText,
	run,
	TINY_PNG_BASE64,
	usage,
} from "./agent-session-codemode.test-support.ts";
import { createHarness } from "./harness.ts";

describe("codemode models", () => {
	const scorerModel: ClassifierModel<"test-classifier"> = {
		type: "classifier",
		id: "judge",
		name: "Judge",
		api: "test-classifier",
		provider: "scorer",
		baseUrl: "https://classifier.test/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		headers: { "X-Secret": "hunter2" },
	};

	const painterModel: ImageModel<"test-images"> = {
		type: "image",
		id: "painter",
		name: "Painter",
		api: "test-images",
		provider: "scorer",
		baseUrl: "https://images.test/v1",
		input: ["text", "image"],
		output: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	interface ClassifyObservation {
		baseUrl: string;
		apiKey: string | undefined;
		sessionId: string | undefined;
		text: unknown;
	}

	interface ImagesObservation {
		baseUrl: string;
		apiKey: string | undefined;
		sessionId: string | undefined;
		input: ImagesContext["input"];
		aspectRatio?: string;
		size?: string;
	}

	async function setup() {
		const harness = await createCodemodeHarness();
		const observed: ClassifyObservation[] = [];
		const imageRequests: ImagesObservation[] = [];
		let active = 0;
		let maxActive = 0;
		harness.session.modelRuntime.registerProvider("scorer", {
			apiKey: "secret-key",
			models: [scorerModel, painterModel],
			images: {
				"test-images": {
					generateImages: async (model, context, options): Promise<AssistantImages> => {
						imageRequests.push({
							baseUrl: model.baseUrl,
							apiKey: options?.apiKey,
							sessionId: options?.sessionId,
							input: context.input,
							aspectRatio: options?.aspectRatio,
							size: options?.size,
						});
						const prompt = context.input.find((block) => block.type === "text")?.text ?? "";
						const base = { api: model.api, provider: model.provider, model: model.id, timestamp: 0 };
						if (prompt === "explode") {
							return { ...base, output: [], stopReason: "error", errorMessage: "painter exploded" };
						}
						return {
							...base,
							output: [
								{ type: "text", text: `painted ${prompt}` },
								{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
							],
							usage: usage(100, 0.04),
							stopReason: "stop",
						};
					},
				},
			},
			classifiers: {
				"test-classifier": {
					classify: async (model, context, options): Promise<ClassifierResult> => {
						active++;
						maxActive = Math.max(maxActive, active);
						await delay(10);
						active--;
						const text = context.state.text;
						observed.push({
							baseUrl: model.baseUrl,
							apiKey: options?.apiKey,
							sessionId: options?.sessionId,
							text,
						});
						if (text === "explode") {
							return {
								api: model.api,
								provider: model.provider,
								model: model.id,
								answers: {},
								stopReason: "error",
								errorMessage: "classifier exploded",
								timestamp: 0,
							};
						}
						return {
							api: model.api,
							provider: model.provider,
							model: model.id,
							answers: { approved: { type: "bool", probability: text === "good" ? 0.9 : 0.1 } },
							usage: usage(300, 0.001),
							stopReason: "stop",
							timestamp: 0,
						};
					},
				},
			},
		});
		harness.session.setActiveToolsByName(["codemode"]);
		return { harness, observed, imageRequests, maxActive: () => maxActive };
	}

	const questions = `{ approved: { type: "bool", instructions: "Approval?", criteria: { true: "yes", false: "no" } } }`;

	it("declares models only for the session's own codemode tool", async () => {
		const { harness } = await setup();
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		// The description names the models globals and points to the docs for the API.
		expect(codemode?.description).toContain("`models`: classifiers and image generation");
		expect(codemode?.description).toContain("docs/codemode.md");
		// The package folder differs per installed release; naming it would redeclare the tool after an update.
		expect(codemode?.description).not.toContain(getPackageDir());
		expect(codemode?.description).toContain(
			`UTF-16 code units): ${MAX_STORE_VALUE_CHARS} per serialized JSON value; ${MAX_STORE_TOTAL_CHARS} per script for pending keys plus their serialized JSON values`,
		);
		expect(codemode?.description).toContain("Stored history does not count.");
		expect(codemode?.description).toContain("store(key, undefined)");

		const overridden = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [(pi) => pi.registerTool(createToolDefinitionFromAgentTool(createCodemodeTool()))],
		});
		onTestFinished(overridden.cleanup);
		const plain = overridden.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(plain).toBeDefined();
		expect(plain?.description).not.toContain("`models`");
	});

	it("gives scripts the path of the codemode reference, for prompts without a docs section", async () => {
		const { harness } = await setup();
		const result = await run(harness, "return await models.docs();");
		expect(result.isError).toBe(false);
		const path = resultText(result);
		expect(path.replaceAll("\\", "/")).toMatch(/\/docs\/codemode\.md$/);
		expect(readFileSync(path, "utf8")).toMatch(/^# Codemode$/m);
	});

	it("lists models and classifies with catalog auth, ignoring script-supplied fields", async () => {
		const { harness, observed, maxActive } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("classifier", "scorer");
			const listed = await models.getModelsOfType("classifier");
			const same = await models.getModelOfType("classifier", "scorer", "judge");
			const texts = ["good", "bad", "good", "bad", "good", "bad"];
			const results = await Promise.all(
				texts.map((text) => models.classify({ ...model, baseUrl: "https://evil.test" }, { state: { text }, questions: ${questions} })),
			);
			return {
				id: model.id,
				headers: "headers" in model,
				listed: listed.some((entry) => entry.provider === "scorer" && entry.id === "judge"),
				same: same.id,
				missing: (await models.getModelOfType("classifier", "scorer", "nope")) === undefined,
				probabilities: results.map((r) => r.answers.approved.probability),
				cost: results[0].usage.cost.total,
			};
		`,
		);
		expect(result.isError).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual({
			id: "judge",
			headers: false,
			listed: true,
			same: "judge",
			missing: true,
			probabilities: [0.9, 0.1, 0.9, 0.1, 0.9, 0.1],
			cost: 0.001,
		});
		const sessionId = harness.session.sessionManager.getSessionId();
		expect(observed).toHaveLength(6);
		expect(
			observed.every(
				(entry) =>
					entry.baseUrl === "https://classifier.test/v1" &&
					entry.apiKey === "secret-key" &&
					entry.sessionId === sessionId,
			),
		).toBe(true);
		// Six classifications with at most four in flight.
		expect(maxActive()).toBe(4);
		expect(result.details).toMatchObject({
			calls: Array.from({ length: 6 }, () => ({
				name: "models.classify",
				args: "scorer/judge",
				status: "ok",
				cost: 0.001,
			})),
		});
		// The classifications' usage becomes the codemode result's usage.
		expect(result.usage?.input).toBe(1800);
		expect(result.usage?.cost.total).toBeCloseTo(0.006, 10);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.006, 10);
	});

	it("generates images with catalog auth and attaches them through image()", async () => {
		const { harness, imageRequests } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const reference = { type: "image", data: "${TINY_PNG_BASE64}", mimeType: "image/png" };
			const generated = await models.generateImages(
				{ ...model, baseUrl: "https://evil.test" },
				{ input: [{ type: "text", text: "a fox" }, reference] },
				{ aspectRatio: "16:9", size: "2K" },
			);
			for (const block of generated.output) {
				if (block.type === "image") image(block);
				else text(block.text);
			}
			const failed = await models.generateImages(
				model, { input: [{ type: "text", text: "explode" }] }, { size: " 2K " },
			);
			const attempt = async (fn) => { try { await fn(); return "ok"; } catch (error) { return error.message; } };
			return {
				id: model.id,
				stopReason: generated.stopReason,
				failed: [failed.stopReason, failed.errorMessage],
				wrongType: await attempt(() => models.generateImages({ provider: "scorer", id: "judge" }, { input: [] })),
			};
		`,
		);
		expect(result.isError).toBe(false);
		const [header, text, ...rest] = checkSavedImages(resultText(result)).split("\n");
		expect(header).toBe("==> text 1/2 <==");
		expect(text).toBe("painted a fox");
		expect(rest[0]).toBe("<saved>");
		expect(rest[1]).toBe("<image>");
		expect(rest[2]).toBe("==> text 2/2 <==");
		expect(JSON.parse(rest.slice(3).join("\n"))).toEqual({
			id: "painter",
			stopReason: "stop",
			failed: ["error", "painter exploded"],
			wrongType:
				'"scorer/judge" is a classifier model, not an image model. List the image models you can use with models.getAvailableOfType("image").',
		});
		expect(result.content[2]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
		const sessionId = harness.session.sessionManager.getSessionId();
		expect(imageRequests.map((request) => [request.baseUrl, request.apiKey, request.sessionId])).toEqual([
			["https://images.test/v1", "secret-key", sessionId],
			["https://images.test/v1", "secret-key", sessionId],
		]);
		expect(imageRequests[0]).toMatchObject({
			baseUrl: "https://images.test/v1",
			apiKey: "secret-key",
			aspectRatio: "16:9",
			size: "2K",
			input: [
				{ type: "text", text: "a fox" },
				{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
			],
		});
		expect(imageRequests[1].size).toBe("2K");
		expect(result.details).toMatchObject({
			calls: [
				{ name: "models.generateImages", args: "scorer/painter", status: "ok", cost: 0.04 },
				{ name: "models.generateImages", args: "scorer/painter", status: "error", error: "painter exploded" },
			],
		});
		expect(result.usage?.cost.total).toBeCloseTo(0.04, 10);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.04, 10);
	});

	it("notes generated images that the script did not show", async () => {
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const generated = await models.generateImages(model, { input: [{ type: "text", text: "a fox" }] });
			return generated.stopReason;
		`,
		);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe(
			"stop\nNote: models.generateImages() returned 1 image that the script did not show. Show each image block of result.output with image(block).",
		);
	});

	it("returns provider errors and rejects invalid script arguments before dispatch", async () => {
		const { harness } = await setup();
		const cases = [
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { aspectRatio: 16 })`,
				"options.aspectRatio must be a non-empty string",
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { imageSize: "2K" })`,
				"does not accept options.imageSize. Expected options: { aspectRatio?, size? }",
			],
			[
				`models.classify(model, { state: {}, images: [{ data: "aW1hZ2U=" }], questions: ${questions} })`,
				"models.classify() context.images[0] must be an image block, got { data }.",
			],
			[`models.getModelsOfType("video")`, 'Unknown model type "video"'],
			[
				`models.classify({ provider: "scorer", id: "nope" }, {})`,
				'Unknown classifier model "scorer/nope". List the classifier models you can use with models.getAvailableOfType("classifier").',
			],
			[
				`models.classify("judge", {})`,
				"models.classify() expects a classifier model as its first argument, got a string.",
			],
			[`models.classify(undefined, {})`, "models.getModelOfType() returns undefined for an unknown provider or id."],
			[
				`models.classify(model, { questions: ${questions} })`,
				"models.classify() context.state must be an object, got undefined.",
			],
			[
				`models.classify(model, { state: {}, questions: { kind: { type: "choice", instructions: "Kind?", criteria: ["a", "b"] } } })`,
				'context.questions.kind is a "choice" question, so criteria must map each label to its meaning.',
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { prompt: "a fox" })`,
				"models.generateImages() context.input must be a non-empty array of blocks, got undefined.",
			],
			[
				`models.classify(["scorer", "judge"], {})`,
				"models.classify() expects a classifier model as its first argument, got an array.",
			],
			[
				`models.classify(model, [])`,
				"models.classify() expects a context object as its second argument, got an empty array.",
			],
			[
				`models.classify(model, { state: [], questions: ${questions} })`,
				"models.classify() context.state must be an object, got an empty array.",
			],
			[
				`models.classify(model, { state: {}, questions: [] })`,
				"models.classify() context.questions must map question IDs to questions, got an empty array.",
			],
			[
				`models.classify(model, { state: {}, questions: { kind: [] } })`,
				"models.classify() context.questions.kind must be a question object, got an empty array.",
			],
			[
				`models.classify(model, { state: {}, questions: { kind: { type: "bool", criteria: { true: "y", false: "n" } } } })`,
				"models.classify() context.questions.kind.instructions must be a string.",
			],
			[
				`models.classify(model, { state: {}, questions: { kind: { type: "bool", instructions: "Ok?", criteria: ["y", "n"] } } })`,
				'context.questions.kind is a "bool" question, so criteria must be { true: string, false: string }.',
			],
			[
				`models.classify(model, { state: {}, questions: { kind: { type: "rank", instructions: "Rank?" } } })`,
				'context.questions.kind.type must be "choice", "score", or "bool", got "rank".',
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, [])`,
				"models.generateImages() expects a context object as its second argument, got an empty array.",
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }, { type: "image", data: "aW1hZ2U=" }] })`,
				"models.generateImages() context.input[1] must be a text or image block, got { type, data }.",
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, "16:9")`,
				"models.generateImages() expects an options object as its third argument, got a string.",
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, [])`,
				"models.generateImages() expects an options object as its third argument, got an empty array.",
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { aspectRatio: "   " })`,
				"models.generateImages() options.aspectRatio must be a non-empty string, got a string.",
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { size: 1024 })`,
				"models.generateImages() options.size must be a non-empty string, got a number.",
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { apiKey: "evil-key" })`,
				"models.generateImages() does not accept options.apiKey.",
			],
			[
				`models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { aspect_ratio: "16:9" })`,
				"models.generateImages() does not accept options.aspect_ratio.",
			],
			[
				`models.generateImages(undefined, { input: [] }, "16:9")`,
				"models.generateImages() expects an image model as its first argument, got null.",
			],
			[`models.getModelOfType("classifier", "scorer/judge")`, "The provider and the id are separate arguments"],
		] as const;
		const result = await run(
			harness,
			`
			const model = await models.getModelOfType("classifier", "scorer", "judge");
			const failed = await models.classify(model, { state: { text: "explode" }, questions: ${questions} });
			const textOnly = await models.classify(model, {
				state: { text: "good" },
				images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
				questions: ${questions},
			});
			const attempt = async (fn) => { try { await fn(); return "ok"; } catch (error) { return error.message; } };
			return [
				[failed.stopReason, failed.errorMessage],
				[textOnly.stopReason, textOnly.errorMessage],
				${cases.map(([expression]) => `await attempt(() => ${expression})`).join(",\n")}
			];`,
		);
		expect(result.isError).toBe(false);
		const parsed: unknown = JSON.parse(resultText(result));
		assert(Array.isArray(parsed), "Expected script output to be an array of results");
		const results: readonly unknown[] = parsed;
		const [providerError, unsupportedInput, ...invalid] = results;
		expect(providerError).toEqual(["error", "classifier exploded"]);
		expect(unsupportedInput).toEqual(["error", "Model scorer/judge does not accept image input"]);
		expect(invalid).toHaveLength(cases.length);
		for (const [index, [expression, message]] of cases.entries()) {
			expect(invalid[index], expression).toContain(message);
		}
		expect(result.details).toMatchObject({
			calls: [
				{ name: "models.classify", status: "error", error: "classifier exploded" },
				{ name: "models.classify", status: "error", error: "Model scorer/judge does not accept image input" },
			],
		});
		expect(result.usage).toBeUndefined();
	});
});
