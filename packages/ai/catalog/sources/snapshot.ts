import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import type { CatalogSources } from "./index.ts";

export const CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION = 1;

export const CATALOG_SOURCES_SNAPSHOT_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"sources.snapshot.json.br",
);

export interface SerializedCatalogSourcesSnapshot {
	schemaVersion: typeof CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION;
	capturedAt: string;
	modelsDev: CatalogSources["modelsDev"];
	modelsDevDecisions: CatalogSources["modelsDevDecisions"];
	openRouter: CatalogSources["openRouter"];
	aiGateway: CatalogSources["aiGateway"];
	nvidiaModelIds: [string, string][];
	radius: CatalogSources["radius"];
}

export interface LoadedCatalogSourcesSnapshot {
	capturedAt: string;
	sources: CatalogSources;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidSnapshotField(path: string, expected: string): Error {
	return new Error(`Catalog sources snapshot field "${path}" must be ${expected}`);
}

function requireSnapshotRecord(value: unknown, path: string): Record<string, unknown> {
	if (!isRecord(value)) {
		throw invalidSnapshotField(path, "an object");
	}
	return value;
}

function requireSnapshotRecordArray(value: unknown, path: string): Record<string, unknown>[] {
	if (!Array.isArray(value)) {
		throw invalidSnapshotField(path, "an array");
	}
	return value.map((entry, index) => requireSnapshotRecord(entry, `${path}[${index}]`));
}

function requireSnapshotStringArray(value: unknown, path: string): void {
	if (!Array.isArray(value)) {
		throw invalidSnapshotField(path, "an array");
	}
	for (const [index, entry] of value.entries()) {
		if (typeof entry !== "string") {
			throw invalidSnapshotField(`${path}[${index}]`, "a string");
		}
	}
}

function validateOptionalLimit(value: unknown, path: string): void {
	if (value !== undefined && !Number.isFinite(value)) {
		throw invalidSnapshotField(path, "a finite number");
	}
}

function validateModalities(entry: Record<string, unknown>, path: string): void {
	for (const field of ["input", "output"]) {
		if (entry[field] !== undefined) {
			requireSnapshotStringArray(entry[field], `${path}.${field}`);
		}
	}
}

function validateCatalogModelEntries(value: unknown, path: string): void {
	const entries = requireSnapshotRecordArray(value, path);
	for (const [index, entry] of entries.entries()) {
		const entryPath = `${path}[${index}]`;
		if (typeof entry.id !== "string" || entry.id.length === 0) {
			throw invalidSnapshotField(`${entryPath}.id`, "a non-empty string");
		}
		validateModalities(entry, entryPath);
		if (entry.cost !== undefined) {
			requireSnapshotRecord(entry.cost, `${entryPath}.cost`);
		}
		for (const field of ["contextWindow", "maxTokens"]) {
			validateOptionalLimit(entry[field], `${entryPath}.${field}`);
		}
	}
}

function validateModelApis(value: unknown, apiPath: string): void {
	const apis = requireSnapshotRecord(value, apiPath);
	for (const [protocol, entry] of Object.entries(apis)) {
		requireSnapshotRecord(entry, `${apiPath}.${protocol}`);
	}
}

function validateModelsDevModel(model: Record<string, unknown>, modelPath: string): void {
	for (const field of ["name", "type"]) {
		if (typeof model[field] !== "string") {
			throw invalidSnapshotField(`${modelPath}.${field}`, "a string");
		}
	}
	if (typeof model.id !== "string" || model.id.length === 0) {
		throw invalidSnapshotField(`${modelPath}.id`, "a non-empty string");
	}
	if (model.modalities !== undefined) {
		const modalitiesPath = `${modelPath}.modalities`;
		const modalities = requireSnapshotRecord(model.modalities, modalitiesPath);
		validateModalities(modalities, modalitiesPath);
	}
	if (model.capabilities !== undefined) {
		requireSnapshotRecord(model.capabilities, `${modelPath}.capabilities`);
	}
	if (model.api !== undefined) {
		validateModelApis(model.api, `${modelPath}.api`);
	}
	if (model.limit !== undefined) {
		requireSnapshotRecord(model.limit, `${modelPath}.limit`);
	}
	if (model.cost !== undefined) {
		requireSnapshotRecord(model.cost, `${modelPath}.cost`);
	}
}

function validateModelsDevSnapshot(value: unknown): asserts value is CatalogSources["modelsDev"] {
	const catalog = requireSnapshotRecord(value, "modelsDev");
	for (const [providerId, providerValue] of Object.entries(catalog)) {
		const providerPath = `modelsDev.${providerId}`;
		const provider = requireSnapshotRecord(providerValue, providerPath);
		if (provider.models === undefined) {
			continue;
		}
		const modelsPath = `${providerPath}.models`;
		const models = requireSnapshotRecord(provider.models, modelsPath);
		for (const [modelId, modelValue] of Object.entries(models)) {
			const modelPath = `${modelsPath}.${modelId}`;
			const model = requireSnapshotRecord(modelValue, modelPath);
			validateModelsDevModel(model, modelPath);
		}
	}
}

function validateModelsDevDecisionsSnapshot(value: unknown): asserts value is CatalogSources["modelsDevDecisions"] {
	const decisions = requireSnapshotRecord(value, "modelsDevDecisions");
	for (const [decisionId, decisionValue] of Object.entries(decisions)) {
		const path = `modelsDevDecisions.${decisionId}`;
		const decision = requireSnapshotRecord(decisionValue, path);
		if (typeof decision.id !== "string" || decision.id.length === 0) {
			throw invalidSnapshotField(`${path}.id`, "a non-empty string");
		}
		if (typeof decision.name !== "string") {
			throw invalidSnapshotField(`${path}.name`, "a string");
		}
		if (decision.type !== undefined && typeof decision.type !== "string") {
			throw invalidSnapshotField(`${path}.type`, "a string");
		}
		if (decision.limit !== undefined) {
			const limitPath = `${path}.limit`;
			const limit = requireSnapshotRecord(decision.limit, limitPath);
			validateOptionalLimit(limit.context, `${limitPath}.context`);
		}
	}
}

function validateCatalogSection<K extends "openRouter" | "aiGateway" | "radius">(
	value: unknown,
	path: K,
	lists: readonly string[],
): asserts value is CatalogSources[K] {
	const section = requireSnapshotRecord(value, path);
	for (const list of lists) {
		validateCatalogModelEntries(section[list], `${path}.${list}`);
	}
}

/**
 * Wrap `sources.modelsDev` in a read-tracking proxy so saving a snapshot keeps
 * only the models.dev provider entries that `buildCatalog()` actually reads.
 */
export function trackCatalogSourceReads(sources: CatalogSources): {
	trackedSources: CatalogSources;
	trimSources: () => CatalogSources;
} {
	const accessedModelsDevKeys = new Set<string>();
	let readAllModelsDevKeys = false;

	const trackedSources: CatalogSources = {
		...sources,
		modelsDev: new Proxy(sources.modelsDev, {
			get(target, prop, receiver): unknown {
				if (typeof prop === "string") {
					accessedModelsDevKeys.add(prop);
				}
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				if (typeof prop === "string") {
					accessedModelsDevKeys.add(prop);
				}
				return Reflect.has(target, prop);
			},
			ownKeys(target) {
				readAllModelsDevKeys = true;
				return Reflect.ownKeys(target);
			},
		}),
	};

	const trimSources = (): CatalogSources => {
		const keys = readAllModelsDevKeys
			? Object.keys(sources.modelsDev).sort()
			: [...accessedModelsDevKeys].filter((key) => Object.hasOwn(sources.modelsDev, key)).sort();
		const modelsDev: CatalogSources["modelsDev"] = {};
		for (const key of keys) {
			modelsDev[key] = sources.modelsDev[key];
		}
		return { ...sources, modelsDev };
	};

	return { trackedSources, trimSources };
}

export function serializeCatalogSourcesSnapshot(
	sources: CatalogSources,
	capturedAt: string,
): SerializedCatalogSourcesSnapshot {
	const modelsDev: CatalogSources["modelsDev"] = {};
	for (const key of Object.keys(sources.modelsDev).sort()) {
		modelsDev[key] = sources.modelsDev[key];
	}
	const nvidiaModelIds = [...sources.nvidiaModelIds.entries()].sort(([left], [right]) => left.localeCompare(right));
	return {
		schemaVersion: CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION,
		capturedAt,
		modelsDev,
		modelsDevDecisions: sources.modelsDevDecisions,
		openRouter: sources.openRouter,
		aiGateway: sources.aiGateway,
		nvidiaModelIds,
		radius: sources.radius,
	};
}

function readNvidiaModelIds(value: unknown): Map<string, string> {
	if (!Array.isArray(value)) {
		throw invalidSnapshotField("nvidiaModelIds", "an array");
	}

	const nvidiaModelIds = new Map<string, string>();
	for (const [index, entry] of value.entries()) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
			throw invalidSnapshotField(`nvidiaModelIds[${index}]`, "a [string, string] pair");
		}
		nvidiaModelIds.set(entry[0], entry[1]);
	}
	return nvidiaModelIds;
}

export function deserializeCatalogSourcesSnapshot(raw: unknown): LoadedCatalogSourcesSnapshot {
	if (!isRecord(raw)) {
		throw new Error("Catalog sources snapshot must be a JSON object");
	}
	if (raw.schemaVersion !== CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION) {
		throw new Error(
			`Unsupported catalog sources snapshot schemaVersion: ${String(raw.schemaVersion)} (expected ${CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION})`,
		);
	}
	if (typeof raw.capturedAt !== "string" || raw.capturedAt.length === 0) {
		throw invalidSnapshotField("capturedAt", "a non-empty string");
	}
	const { modelsDev, modelsDevDecisions, openRouter, aiGateway, radius } = raw;
	validateModelsDevSnapshot(modelsDev);
	validateModelsDevDecisionsSnapshot(modelsDevDecisions);
	validateCatalogSection(openRouter, "openRouter", ["chat", "images", "classifiers"]);
	validateCatalogSection(aiGateway, "aiGateway", ["chat", "classifiers"]);
	validateCatalogSection(radius, "radius", ["chat", "images", "classifiers"]);
	const nvidiaModelIds = readNvidiaModelIds(raw.nvidiaModelIds);

	return {
		capturedAt: raw.capturedAt,
		sources: {
			modelsDev,
			modelsDevDecisions,
			openRouter,
			aiGateway,
			nvidiaModelIds,
			radius,
		},
	};
}

export function writeCatalogSourcesSnapshot(
	sources: CatalogSources,
	capturedAt: string,
	snapshotPath = CATALOG_SOURCES_SNAPSHOT_PATH,
): number {
	const serialized = serializeCatalogSourcesSnapshot(sources, capturedAt);
	const compressed = brotliCompressSync(Buffer.from(JSON.stringify(serialized), "utf8"), {
		params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
	});
	mkdirSync(dirname(snapshotPath), { recursive: true });
	const tempPath = `${snapshotPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	try {
		writeFileSync(tempPath, compressed);
		renameSync(tempPath, snapshotPath);
	} catch (error) {
		rmSync(tempPath, { force: true });
		throw error;
	}
	return compressed.length;
}

export function readCatalogSourcesSnapshot(snapshotPath = CATALOG_SOURCES_SNAPSHOT_PATH): LoadedCatalogSourcesSnapshot {
	const compressed = readFileSync(snapshotPath);
	const parsed: unknown = JSON.parse(brotliDecompressSync(compressed).toString("utf8"));
	return deserializeCatalogSourcesSnapshot(parsed);
}
