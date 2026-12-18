import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import { PROVIDERS } from "../catalog/providers/index.ts";
import type { CatalogSources } from "../catalog/sources/index.ts";
import {
	CATALOG_SOURCES_SNAPSHOT_PATH,
	deserializeCatalogSourcesSnapshot,
	readCatalogSourcesSnapshot,
	trackCatalogSourceReads,
	writeCatalogSourcesSnapshot,
} from "../catalog/sources/snapshot.ts";
import { readModelDataProviderIds } from "../scripts/model-data.ts";

const temporaryRoots: string[] = [];

afterEach(() => {
	vi.unstubAllGlobals();
	for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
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
			input: ["text", "image", "audio", "video"],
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

	it("maps both models.dev audio input forms on Responses, including models not in the snapshot", () => {
		const { sources } = readCatalogSourcesSnapshot(CATALOG_SOURCES_SNAPSHOT_PATH);
		const models = sources.modelsDev.openai.models!;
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
		]);
		expect(azure.chat.find((model) => model.id === "gpt-6.3-astra")?.input).toEqual(["text", "image", "audio"]);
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
});
