#!/usr/bin/env node

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyImageResizeDefaults } from "../catalog/build.ts";
import { workersAiFlash1214 } from "../catalog/providers/cloudflare-workers-ai.ts";
import { normalizeCloudflareModel, withCloudflareGatewayDecisionsModels } from "../src/api/cloudflare.ts";
import { withGoogleDecisionsModels } from "../src/api/google-decisions-catalog.ts";
import { isUsableCatalogModel, normalizeCatalogModel } from "../src/remote-catalog.ts";
import type { AnyModel } from "../src/types.ts";
import {
	createModelDataManifest,
	groupProviderModelData,
	MODEL_DATA_MANIFEST_FILE,
	type ModelCatalogEntry,
	type ModelDataStructure,
	readModelDataProviderIds,
	validateModelDataDirectory,
} from "./model-data.ts";

type CatalogEntry = ModelCatalogEntry & Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asCatalogEntry(model: AnyModel): CatalogEntry {
	return { ...model, type: model.type ?? "chat" };
}

/**
 * Keep `google-images` entries generated from models.dev (`catalog/google-images.generated.json`)
 * when hydrating an upstream `models.all.json` snapshot (e.g. clean-checkout Nix builds) that does
 * not yet carry Google image models. Upstream snapshots that already carry `google-images` win unchanged.
 */
const GOOGLE_IMAGE_FALLBACKS_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"catalog",
	"google-images.generated.json",
);

function loadGeneratedGoogleImageFallbacks(): CatalogEntry[] {
	if (!existsSync(GOOGLE_IMAGE_FALLBACKS_PATH)) return [];
	const parsed: unknown = JSON.parse(readFileSync(GOOGLE_IMAGE_FALLBACKS_PATH, "utf8"));
	return Array.isArray(parsed) ? parsed.filter(isUsableCatalogModel).map(asCatalogEntry) : [];
}

function withFallbackGoogleImageModels<T extends { api?: unknown }>(
	provider: string,
	entries: T[],
): Array<T | CatalogEntry> {
	if (provider !== "google" || entries.some((entry) => entry.api === "google-images")) return entries;
	return [...entries, ...loadGeneratedGoogleImageFallbacks()];
}

/**
 * Hydrate the checkout's provider data files from a published typed catalog
 * (`models.all.json`) without network access. With `validateOnly`, stage and
 * validate the data without replacing the checkout's current data.
 */
export function hydrateModelCatalog(
	packageRoot: string,
	catalogPath: string,
	options: { validateOnly?: boolean } = {},
): void {
	const catalog: unknown = JSON.parse(readFileSync(catalogPath, "utf8"));
	if (!isRecord(catalog)) throw new Error("Model catalog must be an object");

	const files: Record<string, string> = {};
	const structure: ModelDataStructure = {};
	const openaiEntries = Array.isArray(catalog.openai)
		? catalog.openai.filter(isUsableCatalogModel).map(asCatalogEntry)
		: [];
	for (const provider of readModelDataProviderIds(packageRoot)) {
		const models = catalog[provider];
		if (models === undefined) throw new Error(`Model catalog is missing provider: ${provider}`);
		if (!Array.isArray(models) || models.length === 0) {
			throw new Error(`Model catalog has no typed model list for provider: ${provider}`);
		}
		const entries: CatalogEntry[] = [];
		for (const model of models) {
			if (!isUsableCatalogModel(model)) throw new Error(`Model catalog has an invalid entry for provider ${provider}`);
			const normalized = normalizeCatalogModel(model, {
				preserveApi: true,
				tagInheritedOpenAILongContextTiers: false,
			});
			entries.push(asCatalogEntry(normalized));
		}
		if (provider === "cloudflare-workers-ai" || provider === "cloudflare-ai-gateway") {
			const flash = workersAiFlash1214(provider);
			if (!entries.some((entry) => entry.type === "chat" && entry.id === flash.id)) {
				applyImageResizeDefaults(flash);
				entries.push({ ...normalizeCloudflareModel(flash), type: "chat" });
			}
		}
		const withForkModels = withFallbackGoogleImageModels(
			provider,
			withGoogleDecisionsModels(provider, withCloudflareGatewayDecisionsModels(provider, entries, openaiEntries)),
		);
		const grouped = groupProviderModelData(provider, withForkModels as CatalogEntry[]);
		structure[provider] = grouped.structure;
		files[`${provider}.json`] = `${JSON.stringify(grouped.groups)}\n`;
	}

	// Public catalogs have no generation timestamp. Use a fixed stamp so hydration
	// produces identical bytes for identical input, regardless of build time.
	const manifest = createModelDataManifest(structure, files, "1970-01-01T00:00:00.000Z");
	const providersDir = join(packageRoot, "src", "providers");
	const stagingRoot = mkdtempSync(join(providersDir, ".model-hydration-"));
	const stagedData = join(stagingRoot, "data");
	let keepBackup = false;
	try {
		mkdirSync(stagedData);
		for (const [name, content] of Object.entries(files)) writeFileSync(join(stagedData, name), content);
		writeFileSync(join(stagedData, MODEL_DATA_MANIFEST_FILE), `${JSON.stringify(manifest)}\n`);
		validateModelDataDirectory(structure, stagedData);
		if (options.validateOnly) return;
		const dataDir = join(providersDir, "data");
		const backup = join(stagingRoot, "backup");
		const hadData = existsSync(dataDir);
		if (hadData) renameSync(dataDir, backup);
		try {
			renameSync(stagedData, dataDir);
		} catch (error) {
			if (hadData) {
				try {
					renameSync(backup, dataDir);
				} catch (restoreError) {
					keepBackup = true;
					throw new AggregateError([error, restoreError], `Could not restore model data; backup is at ${backup}`);
				}
			}
			throw error;
		}
	} finally {
		if (!keepBackup) rmSync(stagingRoot, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	if (process.argv.length !== 3) throw new Error("Usage: node hydrate-model-catalog.ts <models.all.json>");
	hydrateModelCatalog(join(dirname(fileURLToPath(import.meta.url)), ".."), resolve(process.argv[2]));
}
