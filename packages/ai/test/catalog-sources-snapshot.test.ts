import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import { PROVIDERS } from "../catalog/providers/index.ts";
import type { CatalogSources } from "../catalog/sources/index.ts";
import type { ModelsDevV2Catalog } from "../catalog/sources/models-dev.ts";
import {
	CATALOG_SOURCES_SNAPSHOT_PATH,
	CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION,
	deserializeCatalogSourcesSnapshot,
	readCatalogSourcesSnapshot,
	trackCatalogSourceReads,
	writeCatalogSourcesSnapshot,
} from "../catalog/sources/snapshot.ts";
import { readModelDataProviderIds } from "../scripts/model-data.ts";
import { writeUpstreamMock } from "./catalog-generation-utils.ts";

const packageRoot = join(import.meta.dirname, "..");
const temporaryRoots: string[] = [];

afterEach(() => {
	vi.unstubAllGlobals();
	for (const root of temporaryRoots.splice(0)) {
		rmSync(root, { force: true, recursive: true });
	}
});

function createMinimalSources(modelsDev: CatalogSources["modelsDev"]): CatalogSources {
	return {
		modelsDev,
		modelsDevDecisions: {},
		openRouter: { chat: [], images: [], classifiers: [] },
		aiGateway: { chat: [], classifiers: [] },
		nvidiaModelIds: new Map([
			["meta/llama-3.1-8b-instruct", "meta/llama-3.1-8b-instruct"],
			["z-ai/glm-5", "z-ai/glm_5"],
		]),
		radius: { chat: [], images: [], classifiers: [] },
	};
}

function generateInFixture(modelsDev: ModelsDevV2Catalog, args: string[], failPublish = false) {
	const root = mkdtempSync(join(tmpdir(), "pi-catalog-generate-"));
	temporaryRoots.push(root);
	for (const path of ["catalog", "scripts/model-data.ts", "src", "package.json"]) {
		cpSync(join(packageRoot, path), join(root, path), {
			recursive: true,
			filter: (source) => source !== join(packageRoot, "src/providers/data"),
		});
	}
	symlinkSync(join(packageRoot, "../../node_modules"), join(root, "node_modules"), "junction");
	const preload = join(root, "upstream.mjs");
	writeUpstreamMock(preload, modelsDev);
	if (failPublish) {
		appendFileSync(
			preload,
			`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
const rename = fs.renameSync;
fs.renameSync = (source, target) => {
	if (source.includes(".model-generation-") && basename(source) === "data") {
		throw new Error("Test failure publishing staged model data");
	}
	rename(source, target);
};
syncBuiltinESMExports();
`,
		);
	}
	const fallbackPath = join(root, "catalog/google-images.generated.json");
	const previousFallback = readFileSync(fallbackPath, "utf8");
	const result = spawnSync(process.execPath, ["--import", preload, "catalog/generate.ts", ...args], {
		cwd: root,
		encoding: "utf8",
		timeout: 10_000,
	});
	return { result, previousFallback, fallback: readFileSync(fallbackPath, "utf8") };
}

describe("catalog sources snapshot", () => {
	it("builds every registered provider offline from the committed snapshot without fetch", () => {
		vi.stubGlobal("fetch", () => {
			throw new Error("Unexpected network fetch while building from catalog snapshot");
		});

		const { capturedAt, sources } = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		expect(Date.parse(capturedAt)).not.toBeNaN();

		const catalogs = buildCatalog(PROVIDERS, sources, true);
		const registeredProviderIds = PROVIDERS.map((provider) => provider.id).sort();
		for (const providerId of registeredProviderIds) {
			const catalog = catalogs[providerId];
			expect(catalog, `Missing registered provider ${providerId} from snapshot build`).toBeDefined();
			expect(catalog.chat.length + catalog.image.length + catalog.classifier.length).toBeGreaterThan(0);
		}
		const generatedProviderIds = [...readModelDataProviderIds(join(import.meta.dirname, ".."))].sort();
		expect(generatedProviderIds).toEqual(registeredProviderIds);
	});

	it("ships Gemini Helium with five thinking levels, native media, and provider limits offline", () => {
		const { sources } = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		const catalogs = buildCatalog(PROVIDERS, sources, true);
		const expected = {
			name: "Gemini Helium",
			input: ["text", "image", "audio", "video", "document"],
			contextWindow: 1048576,
			maxTokens: 65536,
			reasoning: true,
			thinkingLevelMap: {
				off: null,
				minimal: "minimal",
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: null,
			},
			cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
		};
		for (const id of ["gemini-helium", "gemini-4-helium"]) {
			expect(
				catalogs.google.chat.find((model) => model.id === id),
				id,
			).toMatchObject({
				...expected,
				inputLimits: { maxRequestBytes: 100 * 1024 * 1024 },
			});
		}
		expect(catalogs["google-vertex"].chat.find((model) => model.id === "gemini-helium")).toMatchObject({
			...expected,
			inputLimits: { maxRequestBytes: 500 * 1024 * 1024 },
		});
	});

	it("advertises native Gemini and Astra audio without enabling unsupported routes", () => {
		const { sources } = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		const catalogs = buildCatalog(PROVIDERS, sources, true);
		for (const provider of ["openai", "openai-codex", "cloudflare-ai-gateway", "azure"]) {
			const { chat } = catalogs[provider];
			expect(chat.find((model) => model.id === "gpt-6.3-astra")?.input, provider).toContain("audio");
			expect(chat.find((model) => model.id === "gpt-6.2-astra")?.input, provider).not.toContain("audio");
		}
		for (const provider of ["google", "google-vertex", "google-ai-ultra"]) {
			expect(catalogs[provider].chat.find((model) => model.id === "gemini-4-neon")?.input, provider).toContain(
				"audio",
			);
		}
		expect(catalogs.google.chat.find((model) => model.id === "gemma-4-31b-it")?.input).not.toContain("audio");
		for (const { chat, image, classifier } of Object.values(catalogs)) {
			const completions = chat.filter((model) => model.api === "openai-completions");
			expect([...image, ...classifier, ...completions].filter((model) => model.input.includes("audio"))).toEqual([]);
		}
	});

	it("advertises video only on routes with native support for that model", () => {
		const { sources } = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		const catalogs = buildCatalog(PROVIDERS, sources, true);
		const videos = (provider: string) =>
			catalogs[provider].chat.filter((model) => model.input.includes("video")).map((model) => model.id);
		for (const provider of ["openai", "cloudflare-ai-gateway"]) {
			expect(videos(provider), provider).toEqual(["gpt-6.3-astra"]);
		}
		for (const provider of ["openai-codex", "azure", "github-copilot", "zai", "kimi-coding"]) {
			expect(videos(provider), provider).toEqual([]);
		}
		for (const provider of ["google", "google-vertex", "google-ai-ultra"]) {
			expect(videos(provider), provider).toContain("gemini-4-neon");
		}
		expect(videos("google")).toContain("gemini-robotics-er-2-preview");
		expect(videos("opencode")).toContain("gemini-4-neon");
		expect(videos("google")).not.toContain("gemma-4-31b-it");
		expect(videos("google")).not.toContain("deep-research-preview-04-2026");
		expect(videos("amazon-bedrock")).toContain("us.amazon.nova-2-lite-v1:0");
		expect(videos("amazon-bedrock")).not.toContain("google.gemma-4-31b");
		expect(videos("moonshotai")).toContain("kimi-k3.1-pro");
		expect(videos("moonshotai-cn")).toContain("kimi-k3");
		expect(videos("moonshotai")).not.toContain("kimi-k2.7-code");
		expect(videos("minimax")).toContain("MiniMax-M3.1-Flash");
		expect(videos("minimax-cn")).toContain("MiniMax-M4");
		expect(videos("fireworks")).toEqual(["accounts/fireworks/models/glm-5p3-flash"]);
		expect(videos("zai-coding-cn").sort()).toEqual(["glm-5.3-flash", "glm-5.4"]);
		for (const { image, classifier } of Object.values(catalogs)) {
			expect([...image, ...classifier].filter((model) => model.input.includes("video"))).toEqual([]);
		}
	});

	it("advertises documents on native file routes without leaking support through model clones", () => {
		const { sources } = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		const catalogs = buildCatalog(PROVIDERS, sources, true);
		for (const [provider, id, supported] of [
			["google", "gemini-2.5-flash", true],
			["google", "gemini-4-neon", true],
			["google", "deep-research-preview-04-2026", false],
			["google", "gemma-4-31b-it", false],
			["google-vertex", "gemini-3.8-flash", true],
			["openai", "gpt-5", true],
			["openai-codex", "gpt-6.3-astra", false],
			["azure", "gpt-6.3-astra", true],
			["cloudflare-ai-gateway", "gpt-6.3-astra", true],
			["cloudflare-ai-gateway", "o3-mini", false],
			["cloudflare-ai-gateway", "claude-opus-5-5", true],
			["anthropic", "claude-sonnet-5-5", true],
			["anthropic", "claude-opus-5-6", true],
			["anthropic", "claude-sonnet-5-6", true],
			["amazon-bedrock", "us.anthropic.claude-opus-5-5", true],
			["amazon-bedrock", "amazon.nova-2-lite-v1:0", true],
			["amazon-bedrock", "openai.gpt-6-astra", false],
			["meta", "muse-spark-1.3", true],
			["mistral", "codestral-latest", true],
			["mistral", "zai-glm-5-3", false],
			["opencode", "gemini-4-neon", true],
			["opencode-go", "claude-haiku-5-5", true],
			["github-copilot", "claude-opus-5.5", true],
			["github-copilot", "gpt-6.2-astra", true],
			["github-copilot", "gemini-4-neon", false],
			["zai", "glm-5.4", false],
		] as const) {
			const model = catalogs[provider].chat.find((entry) => entry.id === id);
			expect(model?.input.includes("document"), `${provider}/${id}`).toBe(supported);
		}
	});

	it("maps both models.dev audio input forms on Responses, including models not in the snapshot", () => {
		const { sources } = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		const models = sources.modelsDev.openai.models;
		if (!models) {
			throw new Error("Expected openai models in snapshot");
		}
		const id = "gpt-6.3-astra-healthcare";
		models[id] = {
			...models["gpt-6.2-astra-healthcare"],
			id,
			modalities: { input: ["text", "audio"], output: ["text"] },
		};
		models["gpt-6.3-astra"] = {
			...models["gpt-6.2-astra"],
			id: "gpt-6.3-astra",
			modalities: { input: ["text", "image", "audio/wav"], output: ["text"] },
		};
		const { openai, azure } = buildCatalog(PROVIDERS, sources, true);
		for (const { chat } of [openai, azure]) {
			expect(chat.find((model) => model.id === id)?.input).toEqual(["text", "audio"]);
		}
		expect(openai.chat.find((model) => model.id === "gpt-6.3-astra")?.input).toEqual([
			"text",
			"image",
			"audio",
			"video",
			"document",
		]);
		expect(azure.chat.find((model) => model.id === "gpt-6.3-astra")?.input).toEqual([
			"text",
			"image",
			"audio",
			"document",
		]);
	});

	it("tracks accessed models.dev keys and trims unreferenced providers", () => {
		const sources = createMinimalSources({
			usedA: { models: {} },
			unusedB: { models: {} },
			usedC: { models: {} },
		});

		const { trackedSources, trimSources } = trackCatalogSourceReads(sources);
		expect(trackedSources.modelsDev.usedA).toBeDefined();
		expect("usedC" in trackedSources.modelsDev).toBe(true);

		const trimmed = trimSources();
		expect(Object.keys(trimmed.modelsDev)).toEqual(["usedA", "usedC"]);
	});

	it("keeps all models.dev keys if code enumerates keys", () => {
		const sources = createMinimalSources({
			alpha: { models: {} },
			beta: { models: {} },
		});

		const { trackedSources, trimSources } = trackCatalogSourceReads(sources);
		expect(Object.keys(trackedSources.modelsDev)).toEqual(["alpha", "beta"]);
		expect(Object.keys(trimSources().modelsDev)).toEqual(["alpha", "beta"]);
	});

	it("round-trips brotli-compressed snapshots including nvidiaModelIds Map entries", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-catalog-snapshot-"));
		temporaryRoots.push(dir);
		const snapshotPath = join(dir, "sources.snapshot.json.br");
		const original = createMinimalSources({ openai: { models: {} } });

		const bytes = writeCatalogSourcesSnapshot(original, "2026-12-06T21:00:00.000Z", snapshotPath);
		expect(bytes).toBeGreaterThan(0);

		const loaded = readCatalogSourcesSnapshot(snapshotPath);
		expect(loaded.capturedAt).toBe("2026-12-06T21:00:00.000Z");
		expect(loaded.sources.modelsDev).toEqual(original.modelsDev);
		expect([...loaded.sources.nvidiaModelIds.entries()]).toEqual([
			["meta/llama-3.1-8b-instruct", "meta/llama-3.1-8b-instruct"],
			["z-ai/glm-5", "z-ai/glm_5"],
		]);
	});

	it("rejects snapshots with an unsupported schema version", () => {
		expect(() => deserializeCatalogSourcesSnapshot({ schemaVersion: 999 })).toThrow(/schemaVersion/i);
	});

	it("names the failing field path for invalid nested snapshot sections", () => {
		const snapshot = {
			schemaVersion: CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION,
			capturedAt: "2026-12-06T21:00:00.000Z",
			modelsDev: {},
			modelsDevDecisions: {},
			openRouter: { chat: [], images: [], classifiers: [] },
			aiGateway: { chat: [], classifiers: [] },
			nvidiaModelIds: [],
			radius: { chat: [], images: [], classifiers: [] },
		};
		expect(deserializeCatalogSourcesSnapshot(snapshot).sources.openRouter).toEqual(snapshot.openRouter);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				openRouter: { ...snapshot.openRouter, chat: {} },
			}),
		).toThrow(/openRouter\.chat/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				openRouter: { ...snapshot.openRouter, images: [null] },
			}),
		).toThrow(/openRouter\.images\[0\]/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				openRouter: { ...snapshot.openRouter, chat: [{}] },
			}),
		).toThrow(/openRouter\.chat\[0\]\.id/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				radius: { ...snapshot.radius, images: [{ id: "" }] },
			}),
		).toThrow(/radius\.images\[0\]\.id/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				aiGateway: { chat: [], classifiers: "missing" },
			}),
		).toThrow(/aiGateway\.classifiers/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				radius: { ...snapshot.radius, classifiers: [{ id: 1 }] },
			}),
		).toThrow(/radius\.classifiers\[0\]\.id/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				modelsDev: { openai: { models: [] } },
			}),
		).toThrow(/modelsDev\.openai\.models/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				modelsDev: {
					openai: {
						models: {
							gpt: {
								id: "gpt",
								name: "GPT",
								type: "chat",
								modalities: { input: "text", output: ["text"] },
							},
						},
					},
				},
			}),
		).toThrow(/modelsDev\.openai\.models\.gpt\.modalities\.input/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				modelsDevDecisions: {
					"typesafe/jev-latest": { id: "typesafe/jev-latest", name: 5 },
				},
			}),
		).toThrow(/modelsDevDecisions\.typesafe\/jev-latest\.name/);
		expect(() =>
			deserializeCatalogSourcesSnapshot({
				...snapshot,
				modelsDevDecisions: {
					"typesafe/jev-latest": { id: "typesafe/jev-latest", name: "Jev", limit: { context: "big" } },
				},
			}),
		).toThrow(/modelsDevDecisions\.typesafe\/jev-latest\.limit\.context/);
	});

	it("fails closed in --from-snapshot mode when a registered provider has no snapshot models", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-catalog-snapshot-missing-"));
		temporaryRoots.push(dir);
		const snapshotPath = join(dir, "missing-groq.snapshot.json.br");
		const jsonOut = join(dir, "out");
		const loaded = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		const modelsDevWithoutGroq = { ...loaded.sources.modelsDev };
		delete modelsDevWithoutGroq.groq;
		writeCatalogSourcesSnapshot(
			{ ...loaded.sources, modelsDev: modelsDevWithoutGroq },
			loaded.capturedAt,
			snapshotPath,
		);

		const result = spawnSync(
			process.execPath,
			[
				join(import.meta.dirname, "..", "catalog", "generate.ts"),
				"--strict",
				"--from-snapshot",
				"--snapshot-file",
				snapshotPath,
				"--json-only",
				"--json-output",
				jsonOut,
			],
			{ encoding: "utf8" },
		);

		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("Catalog snapshot produced no models for registered provider(s): groq.");
		expect(result.stderr).toContain("npm run update:catalog-snapshot");
	});

	it.each(["lenient", "--strict", "--save-snapshot"])(
		"preserves the Google image fallback when no images are generated in %s mode",
		(mode) => {
			const { result, fallback, previousFallback } = generateInFixture({}, mode === "lenient" ? [] : [mode]);
			expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(mode === "lenient" ? 0 : 1);
			expect(result.stderr.includes("no Google image models")).toBe(mode !== "lenient");
			expect(fallback).toBe(previousFallback);
		},
	);

	it("restores the Google image fallback when publishing the staged model data fails", () => {
		const { result, fallback, previousFallback } = generateInFixture(
			{
				google: {
					models: {
						"test-image": {
							id: "test-image",
							name: "Test image",
							type: "image",
							modalities: { input: ["text"], output: ["image"] },
							capabilities: { tools: { supported: false }, reasoning: { supported: false } },
							api: { "generate-content": { base_url: "https://example.test" } },
						},
					},
				},
			},
			["--strict"],
			true,
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Test failure publishing staged model data");
		expect(fallback).toBe(previousFallback);
	});
});
