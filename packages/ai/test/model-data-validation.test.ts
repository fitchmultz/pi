import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hydrateModelCatalog } from "../scripts/hydrate-model-catalog.ts";
import {
	createModelDataManifest,
	MODEL_DATA_MANIFEST_FILE,
	MODEL_DATA_SCHEMA_VERSION,
	type ModelDataStructure,
	readModelDataStructure,
	validateModelDataDirectory,
} from "../scripts/model-data.ts";
import { MODEL_INPUT_MODALITIES } from "../src/providers/model-schema.ts";

const GENERATED_AT = "2026-07-23T10:00:00.000Z";
const temporaryRoots: string[] = [];

afterEach(() => {
	for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function createFixture(providerId = "test-provider"): {
	dataDir: string;
	packageRoot: string;
	structure: ModelDataStructure;
	values: Record<string, unknown>;
} {
	const packageRoot = mkdtempSync(join(tmpdir(), "pi-model-data-"));
	temporaryRoots.push(packageRoot);
	const providersDir = join(packageRoot, "src", "providers");
	const dataDir = join(providersDir, "data");
	mkdirSync(dataDir, { recursive: true });
	const symbol = providerId.replaceAll("-", "_").toUpperCase();
	writeFileSync(
		join(packageRoot, "src", "models.generated.ts"),
		`import { ${symbol}_CLASSIFIER_MODELS, ${symbol}_IMAGE_MODELS, ${symbol}_MODELS } from "./providers/${providerId}.models.ts";\n`,
	);
	writeFileSync(
		join(providersDir, `${providerId}.models.ts`),
		`import values from "./data/${providerId}.json" with { type: "json" };\n`,
	);

	const structure: ModelDataStructure = {
		[providerId]: {
			"chat:model-a": "openai-completions",
		},
	};
	const values: Record<string, unknown> = {
		"chat:model-a": {
			type: "chat",
			id: "model-a",
			name: "Model A",
			api: "openai-completions",
			provider: providerId,
			baseUrl: "https://example.test/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000,
			maxTokens: 100,
		},
	};
	writeFixtureData(dataDir, structure, values);
	return { dataDir, packageRoot, structure, values };
}

function writeFixtureData(
	dataDir: string,
	structure: ModelDataStructure,
	values: Record<string, unknown>,
	manifestSchemaVersion = MODEL_DATA_SCHEMA_VERSION,
	apiGroup = "openai-completions",
): void {
	const filename = `${Object.keys(structure)[0]}.json`;
	const content = `${JSON.stringify({ [apiGroup]: values })}\n`;
	writeFileSync(join(dataDir, filename), content);
	const manifest = createModelDataManifest(structure, { [filename]: content }, GENERATED_AT);
	manifest.schemaVersion = manifestSchemaVersion;
	writeFileSync(join(dataDir, MODEL_DATA_MANIFEST_FILE), `${JSON.stringify(manifest)}\n`);
}

describe("published model catalog hydration", () => {
	function chatModel(values: Record<string, unknown>): Record<string, unknown> {
		return values["chat:model-a"] as Record<string, unknown>;
	}

	it("hydrates a clean checkout deterministically without changing generated TypeScript", () => {
		const { dataDir, packageRoot, structure, values } = createFixture();
		const aggregatorPath = join(packageRoot, "src", "models.generated.ts");
		const aggregator = readFileSync(aggregatorPath, "utf8");
		const catalogPath = join(packageRoot, "catalog.json");
		const models = [chatModel(values)];
		writeFileSync(catalogPath, JSON.stringify({ "test-provider": models, "extra-provider": models }));
		rmSync(dataDir, { recursive: true });

		hydrateModelCatalog(packageRoot, catalogPath);
		expect(() => validateModelDataDirectory(structure, dataDir)).not.toThrow();
		expect(readModelDataStructure(packageRoot)).toEqual(structure);
		expect(readFileSync(aggregatorPath, "utf8")).toBe(aggregator);
		const manifest = readFileSync(join(dataDir, MODEL_DATA_MANIFEST_FILE), "utf8");
		const provider = readFileSync(join(dataDir, "test-provider.json"), "utf8");
		hydrateModelCatalog(packageRoot, catalogPath);
		expect(readFileSync(join(dataDir, MODEL_DATA_MANIFEST_FILE), "utf8")).toBe(manifest);
		expect(readFileSync(join(dataDir, "test-provider.json"), "utf8")).toBe(provider);
	});

	it("requires a supplied Google AI Ultra catalog and preserves its models", () => {
		const { dataDir, packageRoot, values } = createFixture("google-ai-ultra");
		const catalogPath = join(packageRoot, "catalog.json");
		const providerPath = join(dataDir, "google-ai-ultra.json");
		writeFileSync(catalogPath, JSON.stringify({ "other-provider": [chatModel(values)] }));
		rmSync(dataDir, { recursive: true });

		expect(() => hydrateModelCatalog(packageRoot, catalogPath)).toThrow(/missing provider: google-ai-ultra/);

		const supplied = { ...chatModel(values), id: "provided-model", api: "google-interactions" };
		writeFileSync(catalogPath, JSON.stringify({ "google-ai-ultra": [supplied] }));
		hydrateModelCatalog(packageRoot, catalogPath);
		expect(JSON.parse(readFileSync(providerPath, "utf8"))).toEqual({
			"google-interactions": { "chat:provided-model": supplied },
		});

		writeFileSync(catalogPath, JSON.stringify({ "google-ai-ultra": [] }));
		expect(() => hydrateModelCatalog(packageRoot, catalogPath)).toThrow(
			/no typed model list for provider: google-ai-ultra/,
		);
	});

	it.each(["claude-opus-5-5", "claude-fable-5-2"])(
		"hydrates published Cloudflare %s defaults while preserving explicit metadata",
		(id) => {
			const { dataDir, packageRoot, values } = createFixture("cloudflare-ai-gateway");
			const catalogPath = join(packageRoot, "catalog.json");
			const model = {
				...chatModel(values),
				id,
				api: "anthropic-messages",
				baseUrl: "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/anthropic",
			};
			writeFileSync(catalogPath, JSON.stringify({ "cloudflare-ai-gateway": [model] }));
			hydrateModelCatalog(packageRoot, catalogPath);
			const providerPath = join(dataDir, "cloudflare-ai-gateway.json");
			const groups: Record<string, Record<string, unknown>> = JSON.parse(readFileSync(providerPath, "utf8"));
			expect(groups["anthropic-messages"][`chat:${id}`]).toMatchObject({
				promptCache: { short: 300, long: 3600 },
				compat: {
					supportsMidConvoSystemMessages: true,
					supportsMidConvoToolChanges: true,
					supportsMidConvoEffort: true,
					forceAdaptiveThinking: true,
				},
				thinkingLevelMap: { off: null },
			});
			expect(() => validateModelDataDirectory(readModelDataStructure(packageRoot), dataDir)).not.toThrow();

			writeFileSync(
				catalogPath,
				JSON.stringify({
					"cloudflare-ai-gateway": [{ ...model, promptCache: {}, compat: { supportsMidConvoToolChanges: false } }],
				}),
			);
			hydrateModelCatalog(packageRoot, catalogPath);
			const restored: Record<string, Record<string, Record<string, unknown>>> = JSON.parse(
				readFileSync(providerPath, "utf8"),
			);
			expect(restored["anthropic-messages"][`chat:${id}`].promptCache).toEqual({});
			expect(restored["anthropic-messages"][`chat:${id}`].compat).toMatchObject({
				supportsMidConvoToolChanges: false,
			});
		},
	);

	it("hydrates Z.AI GLM-5.3+ entries onto OpenAI Responses while preserving custom URLs and zai-coding-cn completions", () => {
		const { dataDir, packageRoot, values } = createFixture("zai");
		const catalogPath = join(packageRoot, "catalog.json");
		const base = chatModel(values);
		writeFileSync(
			catalogPath,
			JSON.stringify({
				zai: [
					{
						...base,
						id: "glm-5.4",
						provider: "zai",
						api: "openai-completions",
						baseUrl: "https://api.z.ai/api/coding/paas/v4",
						compat: { thinkingFormat: "zai", zaiToolStream: true, supportsStrictMode: true },
					},
					{
						...base,
						id: "glm-5.2",
						provider: "zai",
						api: "openai-completions",
						baseUrl: "https://api.z.ai/api/coding/paas/v4",
						compat: { thinkingFormat: "zai", zaiToolStream: true },
					},
				],
			}),
		);
		hydrateModelCatalog(packageRoot, catalogPath);
		const groups: Record<string, Record<string, Record<string, unknown>>> = JSON.parse(
			readFileSync(join(dataDir, "zai.json"), "utf8"),
		);
		expect(groups["openai-responses"]["chat:glm-5.4"]).toMatchObject({
			api: "openai-responses",
			baseUrl: "https://api.z.ai/api/v1",
			compat: {
				supportsDeveloperRole: true,
				supportsMidConvoSystemMessages: true,
				supportsStrictMode: true,
				supportsOpenAIGrammarTools: true,
				supportsLongCacheRetention: false,
			},
		});
		expect(groups["openai-responses"]["chat:glm-5.4"].compat).not.toHaveProperty("thinkingFormat");
		expect(groups["openai-completions"]["chat:glm-5.2"]).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.z.ai/api/coding/paas/v4",
		});
		expect(() => validateModelDataDirectory(readModelDataStructure(packageRoot), dataDir)).not.toThrow();
	});

	it("groups models by API and keys them by type and id", () => {
		const { packageRoot, values } = createFixture();
		const catalogPath = join(packageRoot, "catalog.json");
		const model = chatModel(values);
		writeFileSync(
			catalogPath,
			JSON.stringify({
				"test-provider": [model, { ...model, id: "model-b", api: "anthropic-messages" }],
			}),
		);
		hydrateModelCatalog(packageRoot, catalogPath);
		expect(readModelDataStructure(packageRoot)).toEqual({
			"test-provider": { "chat:model-a": "openai-completions", "chat:model-b": "anthropic-messages" },
		});
	});

	it.each([
		["kimi-coding", "https://api.kimi.com/coding/v1", 5],
		["kimi-coding", "https://proxy.example.test/coding/v1", 0],
		["test-provider", "https://api.kimi.com/coding/v1", 0],
	])("keeps the published cost of %s k3 at %s with cacheWrite %d", (provider, baseUrl, cacheWrite) => {
		const { dataDir, packageRoot, values } = createFixture(provider);
		const catalogPath = join(packageRoot, "catalog.json");
		const model = {
			...chatModel(values),
			id: "k3",
			api: "openai-completions",
			baseUrl,
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite },
		};
		writeFileSync(catalogPath, JSON.stringify({ [provider]: [model] }));
		hydrateModelCatalog(packageRoot, catalogPath);
		const groups: Record<string, Record<string, unknown>> = JSON.parse(
			readFileSync(join(dataDir, `${provider}.json`), "utf8"),
		);
		expect(groups["openai-completions"]["chat:k3"]).toEqual(model);
	});

	// pi.dev publishes these entries with cacheWrite 0. The last column is the five-minute
	// cache-write rate: https://platform.kimi.ai/docs/pricing/chat, and for moonshotai-cn
	// the CNY rate on https://platform.kimi.com/docs/pricing/chat as models.dev converts it.
	it.each([
		["kimi-coding", "k3", "https://api.kimi.com/coding/v1", 3],
		["kimi-coding", "k3-256k", "https://api.kimi.com/coding/v1", 3],
		["kimi-coding", "k3.1-pro", "https://api.kimi.com/coding/v1", 2],
		["kimi-coding", "k3.1-pro-highspeed", "https://api.kimi.com/coding/v1", 4],
		["moonshotai", "kimi-k3", "https://api.moonshot.ai/v1", 3],
		["moonshotai", "kimi-k3.1-pro", "https://api.moonshot.ai/v1", 2],
		["moonshotai", "kimi-k3.1-pro-highspeed", "https://api.moonshot.ai/v1", 4],
		["moonshotai-cn", "kimi-k3", "https://api.moonshot.cn/v1", 3],
		["moonshotai-cn", "kimi-k3.1-pro", "https://api.moonshot.cn/v1", 1.9437],
		["moonshotai-cn", "kimi-k3.1-pro-highspeed", "https://api.moonshot.cn/v1", 3.8874],
	])(
		"restores the Kimi K3 five-minute cacheWrite rate for canonical %s/%s during hydration",
		(provider, id, baseUrl, rate) => {
			const { dataDir, packageRoot, values } = createFixture(provider);
			const catalogPath = join(packageRoot, "catalog.json");
			const model = {
				...chatModel(values),
				id,
				api: "openai-completions",
				baseUrl,
				// Kimi bills five-minute cache writes at the input rate.
				cost: { input: rate, output: 15, cacheRead: 0.3, cacheWrite: 0 },
			};
			writeFileSync(catalogPath, JSON.stringify({ [provider]: [model] }));
			hydrateModelCatalog(packageRoot, catalogPath);
			const groups: Record<string, Record<string, unknown>> = JSON.parse(
				readFileSync(join(dataDir, `${provider}.json`), "utf8"),
			);
			expect(groups["openai-completions"][`chat:${id}`]).toEqual({
				...model,
				cost: { ...model.cost, cacheWrite: rate },
			});
		},
	);

	it("keys chat and image models with the same id separately", () => {
		const { packageRoot, values } = createFixture();
		const image = {
			type: "image",
			id: "model-a",
			name: "Model A Image",
			api: "openrouter-chat-images",
			provider: "test-provider",
			baseUrl: "https://example.test/v1",
			input: ["text"],
			output: ["image"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		};
		const catalogPath = join(packageRoot, "catalog.json");
		writeFileSync(catalogPath, JSON.stringify({ "test-provider": [chatModel(values), image] }));
		hydrateModelCatalog(packageRoot, catalogPath);
		expect(readModelDataStructure(packageRoot)).toEqual({
			"test-provider": { "chat:model-a": "openai-completions", "image:model-a": "openrouter-chat-images" },
		});
	});

	it("validates without replacing existing data", () => {
		const { dataDir, packageRoot, values } = createFixture();
		const original = readFileSync(join(dataDir, "test-provider.json"), "utf8");
		const catalogPath = join(packageRoot, "catalog.json");
		const model = chatModel(values);
		writeFileSync(catalogPath, JSON.stringify({ "test-provider": [model, { ...model, id: "model-b" }] }));
		hydrateModelCatalog(packageRoot, catalogPath, { validateOnly: true });
		expect(readFileSync(join(dataDir, "test-provider.json"), "utf8")).toBe(original);
		writeFileSync(catalogPath, JSON.stringify({ "other-provider": [model] }));
		expect(() => hydrateModelCatalog(packageRoot, catalogPath, { validateOnly: true })).toThrow(/missing provider/);
	});

	it.each([null, [], {}, { "test-provider": [] }, { "test-provider": {} }, { "test-provider": [{ id: "x" }] }])(
		"rejects incomplete catalogs without replacing existing data: %j",
		(catalog) => {
			const { dataDir, packageRoot } = createFixture();
			const catalogPath = join(packageRoot, "catalog.json");
			const original = readFileSync(join(dataDir, MODEL_DATA_MANIFEST_FILE), "utf8");
			writeFileSync(catalogPath, JSON.stringify(catalog));
			expect(() => hydrateModelCatalog(packageRoot, catalogPath)).toThrow();
			expect(readFileSync(join(dataDir, MODEL_DATA_MANIFEST_FILE), "utf8")).toBe(original);
		},
	);

	it.each(["api", "provider", "cost"])("validates model %s before replacing existing data", (field) => {
		const { dataDir, packageRoot, values } = createFixture();
		const original = readFileSync(join(dataDir, "test-provider.json"), "utf8");
		const model = chatModel(values);
		model[field] = null;
		const catalogPath = join(packageRoot, "catalog.json");
		writeFileSync(catalogPath, JSON.stringify({ "test-provider": [model] }));
		expect(() => hydrateModelCatalog(packageRoot, catalogPath)).toThrow();
		expect(readFileSync(join(dataDir, "test-provider.json"), "utf8")).toBe(original);
	});
});

describe("generated model data validation", () => {
	it("reads and validates API-grouped model data", () => {
		const { dataDir, packageRoot, structure } = createFixture();
		expect(readModelDataStructure(packageRoot)).toEqual(structure);
		expect(() => validateModelDataDirectory(structure, dataDir)).not.toThrow();
	});

	it("rejects a missing model data directory", () => {
		const { dataDir, structure } = createFixture();
		rmSync(dataDir, { recursive: true });
		expect(() => validateModelDataDirectory(structure, dataDir)).toThrow("does not exist");
	});

	it.each([
		["id", "wrong-id", "has id"],
		["provider", "wrong-provider", "has provider"],
		["api", "anthropic-messages", "has api"],
	] as const)("rejects a wrong model %s", (field, value, expectedMessage) => {
		const fixture = createFixture();
		const model = fixture.values["chat:model-a"] as Record<string, unknown>;
		model[field] = value;
		writeFixtureData(fixture.dataDir, fixture.structure, fixture.values);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow(expectedMessage);
	});

	it("rejects a model without a known type", () => {
		const fixture = createFixture();
		const model = fixture.values["chat:model-a"] as Record<string, unknown>;
		delete model.type;
		writeFixtureData(fixture.dataDir, fixture.structure, fixture.values);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow(
			'expected "chat", "image", or "classifier"',
		);
	});

	it("validates image models with output modalities and without chat limits", () => {
		const fixture = createFixture();
		const structure: ModelDataStructure = { "test-provider": { "image:image-a": "test-images" } };
		const image: Record<string, unknown> = {
			type: "image",
			id: "image-a",
			name: "Image A",
			api: "test-images",
			provider: "test-provider",
			baseUrl: "https://example.test/v1",
			input: ["text"],
			output: ["image", "text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		};
		const validate = () => {
			writeFixtureData(
				fixture.dataDir,
				structure,
				{ "image:image-a": image },
				MODEL_DATA_SCHEMA_VERSION,
				"test-images",
			);
			validateModelDataDirectory(structure, fixture.dataDir);
		};
		expect(validate).not.toThrow();

		delete image.output;
		expect(validate).toThrow("invalid output modalities");
		image.output = ["text"];
		expect(validate).toThrow("invalid output modalities");
		for (const modality of ["audio", "video", "document"]) {
			image.output = ["image", modality];
			expect(validate).toThrow("invalid output modalities");
		}
	});

	it("accepts every model input modality, including documents, in generated chat data", () => {
		const fixture = createFixture();
		const model = fixture.values["chat:model-a"] as Record<string, unknown>;
		expect(MODEL_INPUT_MODALITIES).toContain("document");
		model.input = MODEL_INPUT_MODALITIES;
		writeFixtureData(fixture.dataDir, fixture.structure, fixture.values);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).not.toThrow();
	});

	it("rejects output modalities on chat models", () => {
		const fixture = createFixture();
		const model = fixture.values["chat:model-a"] as Record<string, unknown>;
		model.output = ["text"];
		writeFixtureData(fixture.dataDir, fixture.structure, fixture.values);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow(
			"unsupported output modalities",
		);
	});

	it("validates classifier models without chat output limits", () => {
		const fixture = createFixture();
		const structure: ModelDataStructure = {
			"test-provider": { "classifier:classifier-a": "test-classifier" },
		};
		const classifier = {
			type: "classifier",
			id: "classifier-a",
			name: "Classifier A",
			api: "test-classifier",
			provider: "test-provider",
			baseUrl: "https://example.test/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000,
		};
		writeFixtureData(
			fixture.dataDir,
			structure,
			{ "classifier:classifier-a": classifier },
			MODEL_DATA_SCHEMA_VERSION,
			"test-classifier",
		);
		expect(() => validateModelDataDirectory(structure, fixture.dataDir)).not.toThrow();
	});

	it("rejects a model in the wrong API group", () => {
		const fixture = createFixture();
		writeFixtureData(
			fixture.dataDir,
			fixture.structure,
			fixture.values,
			MODEL_DATA_SCHEMA_VERSION,
			"anthropic-messages",
		);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow("grouped under API");
	});

	it("rejects duplicate model IDs across API groups", () => {
		const fixture = createFixture();
		const filename = "test-provider.json";
		const content = `${JSON.stringify({
			"openai-completions": fixture.values,
			"anthropic-messages": fixture.values,
		})}\n`;
		writeFileSync(join(fixture.dataDir, filename), content);
		const manifest = createModelDataManifest(fixture.structure, { [filename]: content }, GENERATED_AT);
		writeFileSync(join(fixture.dataDir, MODEL_DATA_MANIFEST_FILE), `${JSON.stringify(manifest)}\n`);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow("more than one API group");
	});

	it("rejects missing model IDs and stale file hashes", () => {
		const fixture = createFixture();
		writeFileSync(join(fixture.dataDir, "test-provider.json"), "{}\n");
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow(/manifest hash|model IDs/);
	});

	it("rejects incompatible schema and generation stamps", () => {
		const fixture = createFixture();
		writeFixtureData(fixture.dataDir, fixture.structure, fixture.values, MODEL_DATA_SCHEMA_VERSION + 1);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow("model data schema");

		const manifestPath = join(fixture.dataDir, MODEL_DATA_MANIFEST_FILE);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		manifest.structureHash = "stale";
		writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow("generation stamp");
	});

	it("rejects an invalid generation timestamp", () => {
		const fixture = createFixture();
		const manifestPath = join(fixture.dataDir, MODEL_DATA_MANIFEST_FILE);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		manifest.generatedAt = "invalid";
		writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
		expect(() => validateModelDataDirectory(fixture.structure, fixture.dataDir)).toThrow("generation timestamp");
	});

	it("rejects missing provider shards imported by the aggregator", () => {
		const { packageRoot } = createFixture();
		writeFileSync(
			join(packageRoot, "src", "models.generated.ts"),
			'import { TEST_PROVIDER_CLASSIFIER_MODELS, TEST_PROVIDER_IMAGE_MODELS, TEST_PROVIDER_MODELS } from "./providers/test-provider.models.ts";\nimport { MISSING_CLASSIFIER_MODELS, MISSING_IMAGE_MODELS, MISSING_MODELS } from "./providers/missing.models.ts";\n',
		);
		expect(() => readModelDataStructure(packageRoot)).toThrow("aggregator and provider shards do not match");
	});

	it("preserves google/gemini-decision-1 and fallback google-images entries when hydrating clean-checkout upstream catalogs without them", () => {
		const { dataDir, packageRoot, values } = createFixture("google");
		// Simulate a clean checkout (e.g. Nix build) where gitignored src/providers/data/ does not exist.
		rmSync(dataDir, { recursive: true, force: true });
		const catalogPath = join(packageRoot, "models.all.json");
		const chatEntry = { ...(values["chat:model-a"] as Record<string, unknown>), api: "google-generative-ai" };
		writeFileSync(catalogPath, JSON.stringify({ google: [chatEntry] }));

		hydrateModelCatalog(packageRoot, catalogPath);

		const hydrated = JSON.parse(readFileSync(join(dataDir, "google.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(hydrated["google-decisions"]?.["classifier:gemini-decision-1"]).toMatchObject({
			id: "gemini-decision-1",
			api: "google-decisions",
			contextWindow: 262144,
		});
		expect(hydrated["google-images"]?.["image:gemini-nano-banana-2.1"]).toMatchObject({
			id: "gemini-nano-banana-2.1",
			api: "google-images",
			provider: "google",
			output: ["text", "image"],
			cost: { input: 1.5, output: 30, cacheRead: 0, cacheWrite: 0 },
		});
		expect(Object.keys(hydrated["google-images"] ?? {}).sort()).toEqual([
			"image:gemini-3-pro-image",
			"image:gemini-3.1-flash-lite-image",
			"image:gemini-nano-banana-2.1",
		]);

		// When an upstream snapshot already carries google-images entries, those entries win unchanged.
		const upstreamImage = {
			type: "image",
			id: "gemini-nano-banana-3",
			name: "Nano Banana 3",
			api: "google-images",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			input: ["text", "image"],
			output: ["text", "image"],
			cost: { input: 1, output: 25, cacheRead: 0, cacheWrite: 0 },
		};
		writeFileSync(catalogPath, JSON.stringify({ google: [chatEntry, upstreamImage] }));
		hydrateModelCatalog(packageRoot, catalogPath);
		const hydratedUpstream = JSON.parse(readFileSync(join(dataDir, "google.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(Object.keys(hydratedUpstream["google-images"] ?? {})).toEqual(["image:gemini-nano-banana-3"]);
	});

	it("normalizes canonical Google limits without changing the published API during hydration", () => {
		const { dataDir, packageRoot, values } = createFixture("google");
		const catalogPath = join(packageRoot, "models.all.json");
		const baseGoogle = {
			...(values["chat:model-a"] as Record<string, unknown>),
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			inputLimits: { maxRequestBytes: 20 * 1024 * 1024 },
		};
		writeFileSync(
			catalogPath,
			JSON.stringify({
				google: [
					{ ...baseGoogle, id: "gemini-4-carbon", maxTokens: 32768 },
					{ ...baseGoogle, id: "gemini-4-argon", maxTokens: 32768 },
					{ ...baseGoogle, id: "gemini-4-neon", maxTokens: 65536, promptCache: { short: 75 } },
					{ ...baseGoogle, id: "gemini-4-hydrogen", maxTokens: 65536, promptCache: {} },
					{ ...baseGoogle, id: "gemini-3.8-flash", maxTokens: 65536 },
				],
			}),
		);

		hydrateModelCatalog(packageRoot, catalogPath);

		const hydrated = JSON.parse(readFileSync(join(dataDir, "google.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(hydrated["google-generative-ai"]?.["chat:gemini-4-carbon"]).toMatchObject({
			maxTokens: 65536,
			inputLimits: { maxRequestBytes: 100 * 1024 * 1024 },
		});
		expect(
			(hydrated["google-generative-ai"]?.["chat:gemini-4-carbon"] as Record<string, unknown> | undefined)
				?.promptCache,
		).toBeUndefined();
		expect(hydrated["google-generative-ai"]?.["chat:gemini-4-argon"]).toMatchObject({
			maxTokens: 65536,
			inputLimits: { maxRequestBytes: 100 * 1024 * 1024 },
		});
		expect(
			(hydrated["google-generative-ai"]?.["chat:gemini-4-argon"] as Record<string, unknown> | undefined)
				?.promptCache,
		).toBeUndefined();
		expect(hydrated["google-interactions"]).toBeUndefined();
		expect(hydrated["google-generative-ai"]?.["chat:gemini-4-neon"]).toMatchObject({
			api: "google-generative-ai",
			maxTokens: 65536,
			inputLimits: { maxRequestBytes: 100 * 1024 * 1024 },
			promptCache: { short: 75 },
		});
		expect(hydrated["google-generative-ai"]?.["chat:gemini-4-neon"]).not.toHaveProperty(
			"compat.supportsMidConvoToolChanges",
		);
		expect(hydrated["google-generative-ai"]?.["chat:gemini-4-hydrogen"]).toMatchObject({
			promptCache: {},
		});
		expect(
			(hydrated["google-generative-ai"]?.["chat:gemini-3.8-flash"] as Record<string, unknown> | undefined)
				?.promptCache,
		).toBeUndefined();
	});

	it("caps cloudflare-ai-gateway vision models at 32 MiB maxRequestBytes during hydration while preserving smaller limits and custom endpoints", () => {
		const { dataDir, packageRoot, values } = createFixture("cloudflare-ai-gateway");
		const catalogPath = join(packageRoot, "models.all.json");
		const baseGateway = {
			...(values["chat:model-a"] as Record<string, unknown>),
			provider: "cloudflare-ai-gateway",
			input: ["text", "image"],
		};
		writeFileSync(
			catalogPath,
			JSON.stringify({
				"cloudflare-ai-gateway": [
					{
						...baseGateway,
						id: "gpt-6-astra",
						api: "openai-responses",
						baseUrl:
							"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/openai",
						inputLimits: { maxRequestBytes: 512 * 1024 * 1024, images: { maxPerRequest: 1500 } },
					},
					{
						...baseGateway,
						id: "claude-sonnet-5-5",
						api: "anthropic-messages",
						baseUrl:
							"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/anthropic",
						inputLimits: { images: { resize: { maxWidth: 2000 } } },
					},
					{
						...baseGateway,
						id: "workers-ai/small-limit",
						api: "openai-completions",
						baseUrl:
							"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/compat",
						inputLimits: { maxRequestBytes: 16 * 1024 * 1024 },
					},
					{
						...baseGateway,
						id: "custom-proxy-model",
						api: "openai-responses",
						baseUrl: "https://proxy.invalid/openai",
						inputLimits: { maxRequestBytes: 512 * 1024 * 1024 },
					},
				],
			}),
		);

		hydrateModelCatalog(packageRoot, catalogPath);

		const hydrated = JSON.parse(readFileSync(join(dataDir, "cloudflare-ai-gateway.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(hydrated["openai-responses"]?.["chat:gpt-6-astra"]).toMatchObject({
			inputLimits: { maxRequestBytes: 32 * 1024 * 1024, images: { maxPerRequest: 1500 } },
		});
		expect(hydrated["anthropic-messages"]?.["chat:claude-sonnet-5-5"]).toMatchObject({
			inputLimits: { maxRequestBytes: 32 * 1024 * 1024, images: { resize: { maxWidth: 2000 } } },
		});
		expect(hydrated["openai-completions"]?.["chat:workers-ai/small-limit"]).toMatchObject({
			inputLimits: { maxRequestBytes: 16 * 1024 * 1024 },
		});
		expect(hydrated["openai-responses"]?.["chat:custom-proxy-model"]).toMatchObject({
			inputLimits: { maxRequestBytes: 512 * 1024 * 1024 },
		});
	});

	it("adds OpenAI's Decisions classifiers to cloudflare-ai-gateway when hydrating upstream catalogs without them", () => {
		const { dataDir, packageRoot, values } = createFixture("cloudflare-ai-gateway");
		const catalogPath = join(packageRoot, "models.all.json");
		const luna = {
			type: "classifier",
			id: "gpt-6-luna",
			name: "GPT-6 Luna",
			api: "openai-decisions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			input: ["text", "image"],
			cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 922000,
		};
		writeFileSync(catalogPath, JSON.stringify({ "cloudflare-ai-gateway": [values["chat:model-a"]], openai: [luna] }));

		hydrateModelCatalog(packageRoot, catalogPath);

		const hydrated = JSON.parse(readFileSync(join(dataDir, "cloudflare-ai-gateway.json"), "utf8")) as Record<
			string,
			Record<string, unknown>
		>;
		expect(hydrated["openai-decisions"]?.["classifier:gpt-6-luna"]).toEqual({
			...luna,
			provider: "cloudflare-ai-gateway",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/openai",
		});
	});
});
