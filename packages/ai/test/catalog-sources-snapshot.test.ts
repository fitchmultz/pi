import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished as onFixtureFinished, vi } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import azure from "../catalog/providers/azure.ts";
import deepseek from "../catalog/providers/deepseek.ts";
import { PROVIDERS } from "../catalog/providers/index.ts";
import openai from "../catalog/providers/openai.ts";
import type { ModelsDevV2Catalog, ModelsDevV2Model } from "../catalog/sources/models-dev.ts";
import {
	CATALOG_SOURCES_SNAPSHOT_PATH,
	deserializeCatalogSourcesSnapshot,
	readCatalogSourcesSnapshot,
	serializeCatalogSourcesSnapshot,
	trackCatalogSourceReads,
	writeCatalogSourcesSnapshot,
} from "../catalog/sources/snapshot.ts";
import { readModelDataProviderIds } from "../scripts/model-data.ts";
import { writeUpstreamMock } from "./catalog-generation-utils.ts";
import { catalogSources } from "./catalog-sources-fixtures.ts";

const packageRoot = join(import.meta.dirname, "..");

function generateInFixture(modelsDev: ModelsDevV2Catalog, args: string[], failPublish = false) {
	const root = mkdtempSync(join(tmpdir(), "pi-catalog-generate-"));
	onFixtureFinished(() => rmSync(root, { force: true, recursive: true }));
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
	it("builds every registered provider offline from the committed snapshot without fetch", ({ onTestFinished }) => {
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
			throw new Error("Unexpected network fetch while building from catalog snapshot");
		});
		onTestFinished(() => {
			fetch.mockRestore();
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
		const generatedProviderIds = [...readModelDataProviderIds(packageRoot)].sort();
		expect(generatedProviderIds).toEqual(registeredProviderIds);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("ships Gemini Helium with five thinking levels, native media, and route limits offline", () => {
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
		for (const [provider, id, maxMiB] of [
			["google", "gemini-helium", 100],
			["google", "gemini-4-helium", 100],
			["google-vertex", "gemini-helium", 500],
		] as const) {
			expect(
				catalogs[provider].chat.find((model) => model.id === id),
				`${provider}/${id}`,
			).toMatchObject({
				...expected,
				inputLimits: { maxRequestBytes: maxMiB * 1024 * 1024 },
			});
		}
	});

	it("advertises native media on supported snapshot routes", () => {
		const { sources } = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		const catalogs = buildCatalog(PROVIDERS, sources, true);
		const astraAudio = ["openai", "openai-codex", "cloudflare-ai-gateway", "azure"] as const;
		const geminiMedia = ["google", "google-vertex", "google-ai-ultra"] as const;
		for (const [provider, id, modality, supported] of [
			...astraAudio.map((route) => [route, "gpt-6.3-astra", "audio", true] as const),
			...astraAudio.map((route) => [route, "gpt-6.2-astra", "audio", false] as const),
			...geminiMedia.map((route) => [route, "gemini-4-neon", "audio", true] as const),
			...geminiMedia.map((route) => [route, "gemini-4-neon", "video", true] as const),
			["google", "gemma-4-31b-it", "audio", false],
			["openai", "gpt-6.3-astra", "video", true],
			["openai", "gpt-6.2-astra", "video", false],
			["cloudflare-ai-gateway", "gpt-6.3-astra", "video", true],
			["cloudflare-ai-gateway", "gpt-6.2-astra", "video", false],
			["google", "gemini-robotics-er-2-preview", "video", true],
			["opencode", "gemini-4-neon", "video", true],
			["google", "gemma-4-31b-it", "video", false],
			["google", "deep-research-preview-04-2026", "video", false],
			["amazon-bedrock", "us.amazon.nova-2-lite-v1:0", "video", true],
			["amazon-bedrock", "google.gemma-4-31b", "video", false],
			["moonshotai", "kimi-k3.1-pro", "video", true],
			["moonshotai-cn", "kimi-k3", "video", true],
			["moonshotai", "kimi-k2.7-code", "video", false],
			["minimax", "MiniMax-M3.1-Flash", "video", true],
			["minimax-cn", "MiniMax-M4", "video", true],
			["fireworks", "accounts/fireworks/models/glm-5p3-flash", "video", true],
			["fireworks", "accounts/fireworks/models/kimi-k3", "video", false],
			["zai-coding-cn", "glm-5.3-flash", "video", true],
			["zai-coding-cn", "glm-5.4", "video", true],
			["zai-coding-cn", "glm-5.3", "video", false],
			["google", "gemini-2.5-flash", "document", true],
			["google", "gemini-4-neon", "document", true],
			["google", "deep-research-preview-04-2026", "document", false],
			["google", "gemma-4-31b-it", "document", false],
			["google-vertex", "gemini-3.8-flash", "document", true],
			["openai", "gpt-5", "document", true],
			["openai-codex", "gpt-6.3-astra", "document", false],
			["azure", "gpt-6.3-astra", "document", true],
			["cloudflare-ai-gateway", "gpt-6.3-astra", "document", true],
			["cloudflare-ai-gateway", "o3-mini", "document", false],
			["cloudflare-ai-gateway", "claude-opus-5-5", "document", true],
			["anthropic", "claude-sonnet-5-5", "document", true],
			["anthropic", "claude-opus-5-6", "document", true],
			["anthropic", "claude-sonnet-5-6", "document", true],
			["amazon-bedrock", "us.anthropic.claude-opus-5-5", "document", true],
			["amazon-bedrock", "amazon.nova-2-lite-v1:0", "document", true],
			["amazon-bedrock", "openai.gpt-6-astra", "document", false],
			["meta", "muse-spark-1.3", "document", true],
			["mistral", "codestral-latest", "document", true],
			["mistral", "zai-glm-5-3", "document", false],
			["opencode", "gemini-4-neon", "document", true],
			["opencode-go", "claude-haiku-5-5", "document", true],
			["github-copilot", "claude-opus-5.5", "document", true],
			["github-copilot", "gpt-6.2-astra", "document", true],
			["github-copilot", "gemini-4-neon", "document", false],
			["zai", "glm-5.4", "document", false],
		] as const) {
			const model = catalogs[provider].chat.find((entry) => entry.id === id);
			expect(model?.input.includes(modality), `${provider}/${id}: ${modality}`).toBe(supported);
		}
		for (const provider of ["openai-codex", "azure", "github-copilot", "zai", "kimi-coding"]) {
			expect(
				catalogs[provider].chat.filter((model) => model.input.includes("video")),
				provider,
			).toEqual([]);
		}
		for (const [provider, { chat, image, classifier }] of Object.entries(catalogs)) {
			const completions = chat.filter((model) => model.api === "openai-completions");
			const nonChat = [...image, ...classifier];
			expect(
				[...nonChat, ...completions].filter((model) => model.input.includes("audio")),
				provider,
			).toEqual([]);
			expect(
				nonChat.filter((model) => model.input.includes("video")),
				provider,
			).toEqual([]);
		}
	});

	it("maps both models.dev audio input forms on Responses, including models not in the snapshot", () => {
		const id = "gpt-6.3-astra-healthcare";
		const base = {
			id,
			name: id,
			type: "chat",
			modalities: { input: ["text", "audio"], output: ["text"] },
			capabilities: { tools: { supported: true }, reasoning: { supported: true } },
			api: { responses: { base_url: "https://api.openai.com/v1" } },
		} satisfies ModelsDevV2Model;
		const catalogs = buildCatalog(
			[openai, deepseek, azure],
			catalogSources({
				openai: {
					models: {
						[id]: base,
						"gpt-6.3-astra": {
							...base,
							id: "gpt-6.3-astra",
							modalities: { input: ["text", "image", "audio/wav"], output: ["text"] },
						},
					},
				},
			}),
			true,
		);
		for (const { chat } of [catalogs.openai, catalogs.azure]) {
			expect(chat.find((model) => model.id === id)?.input).toEqual(["text", "audio"]);
		}
		expect(catalogs.openai.chat.find((model) => model.id === "gpt-6.3-astra")?.input).toEqual([
			"text",
			"image",
			"audio",
			"video",
			"document",
		]);
		expect(catalogs.azure.chat.find((model) => model.id === "gpt-6.3-astra")?.input).toEqual([
			"text",
			"image",
			"audio",
			"document",
		]);
	});

	it("tracks accessed models.dev keys and trims unreferenced providers", () => {
		const sources = catalogSources({
			usedA: { models: {} },
			unusedB: { models: {} },
			usedC: { models: {} },
		});

		const { trackedSources, trimSources } = trackCatalogSourceReads(sources);
		expect(trackedSources.modelsDev.usedA).toBeDefined();
		expect("usedC" in trackedSources.modelsDev).toBe(true);

		const trimmed = trimSources();
		expect(Object.keys(trimmed.modelsDev).sort()).toEqual(["usedA", "usedC"]);
	});

	it("keeps all models.dev keys if code enumerates keys", () => {
		const sources = catalogSources({
			alpha: { models: {} },
			beta: { models: {} },
		});

		const { trackedSources, trimSources } = trackCatalogSourceReads(sources);
		expect(Object.keys(trackedSources.modelsDev).sort()).toEqual(["alpha", "beta"]);
		expect(trimSources().modelsDev).toEqual(sources.modelsDev);
	});

	it("round-trips brotli-compressed snapshots including nvidiaModelIds Map entries", ({ onTestFinished }) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-catalog-snapshot-"));
		onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
		const snapshotPath = join(dir, "sources.snapshot.json.br");
		const original = catalogSources({ openai: { models: {} } });
		original.nvidiaModelIds.set("z-ai/glm-5", "z-ai/glm_5");
		original.nvidiaModelIds.set("meta/llama-3.1-8b-instruct", "meta/llama-3.1-8b-instruct");

		const bytes = writeCatalogSourcesSnapshot(original, "2026-12-06T21:00:00.000Z", snapshotPath);
		expect(bytes).toBeGreaterThan(0);

		expect(readCatalogSourcesSnapshot(snapshotPath)).toEqual({
			capturedAt: "2026-12-06T21:00:00.000Z",
			sources: original,
		});
	});

	it("rejects snapshots with an unsupported schema version", () => {
		expect(() => deserializeCatalogSourcesSnapshot({ schemaVersion: 999 })).toThrow(/schemaVersion/i);
	});

	it.each([
		{ path: "openRouter.chat", patch: { openRouter: { chat: {} } } },
		{ path: "openRouter.images[0]", patch: { openRouter: { chat: [], images: [null] } } },
		{ path: "openRouter.chat[0].id", patch: { openRouter: { chat: [{}] } } },
		{ path: "radius.images[0].id", patch: { radius: { chat: [], images: [{ id: "" }] } } },
		{ path: "aiGateway.classifiers", patch: { aiGateway: { chat: [], classifiers: "missing" } } },
		{
			path: "radius.classifiers[0].id",
			patch: { radius: { chat: [], images: [], classifiers: [{ id: 1 }] } },
		},
		{ path: "modelsDev.openai.models", patch: { modelsDev: { openai: { models: [] } } } },
		{
			path: "modelsDev.openai.models.gpt.modalities.input",
			patch: {
				modelsDev: {
					openai: {
						models: {
							gpt: { id: "gpt", name: "GPT", type: "chat", modalities: { input: "text", output: ["text"] } },
						},
					},
				},
			},
		},
		{
			path: "modelsDevDecisions.typesafe/jev-latest.name",
			patch: { modelsDevDecisions: { "typesafe/jev-latest": { id: "typesafe/jev-latest", name: 5 } } },
		},
		{
			path: "modelsDevDecisions.typesafe/jev-latest.limit.context",
			patch: {
				modelsDevDecisions: {
					"typesafe/jev-latest": { id: "typesafe/jev-latest", name: "Jev", limit: { context: "big" } },
				},
			},
		},
	])("reports invalid snapshot field $path", ({ path, patch }) => {
		const snapshot = serializeCatalogSourcesSnapshot(catalogSources(), "2026-12-06T21:00:00.000Z");
		expect(() => deserializeCatalogSourcesSnapshot({ ...snapshot, ...patch })).toThrow(`field "${path}"`);
	});

	it("fails closed in --from-snapshot mode when a registered provider has no snapshot models", ({
		onTestFinished,
	}) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-catalog-snapshot-missing-"));
		onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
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
				join(packageRoot, "catalog", "generate.ts"),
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
