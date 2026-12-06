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
			get(target, prop, receiver) {
				if (typeof prop === "string") accessedModelsDevKeys.add(prop);
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				if (typeof prop === "string") accessedModelsDevKeys.add(prop);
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

export function deserializeCatalogSourcesSnapshot(raw: unknown): LoadedCatalogSourcesSnapshot {
	if (!isRecord(raw)) throw new Error("Catalog sources snapshot must be a JSON object");
	if (raw.schemaVersion !== CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION) {
		throw new Error(
			`Unsupported catalog sources snapshot schemaVersion: ${String(raw.schemaVersion)} (expected ${CATALOG_SOURCES_SNAPSHOT_SCHEMA_VERSION})`,
		);
	}
	if (typeof raw.capturedAt !== "string" || raw.capturedAt.length === 0) {
		throw new Error("Catalog sources snapshot is missing capturedAt");
	}
	if (!isRecord(raw.modelsDev)) throw new Error("Catalog sources snapshot is missing modelsDev");
	if (!isRecord(raw.modelsDevDecisions)) throw new Error("Catalog sources snapshot is missing modelsDevDecisions");
	if (!isRecord(raw.openRouter)) throw new Error("Catalog sources snapshot is missing openRouter");
	if (!isRecord(raw.aiGateway)) throw new Error("Catalog sources snapshot is missing aiGateway");
	if (!Array.isArray(raw.nvidiaModelIds)) throw new Error("Catalog sources snapshot is missing nvidiaModelIds");
	if (!isRecord(raw.radius)) throw new Error("Catalog sources snapshot is missing radius");

	const nvidiaModelIds = new Map<string, string>();
	for (const entry of raw.nvidiaModelIds) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
			throw new Error("Catalog sources snapshot has an invalid nvidiaModelIds entry");
		}
		nvidiaModelIds.set(entry[0], entry[1]);
	}

	return {
		capturedAt: raw.capturedAt,
		sources: {
			modelsDev: raw.modelsDev as CatalogSources["modelsDev"],
			modelsDevDecisions: raw.modelsDevDecisions as CatalogSources["modelsDevDecisions"],
			openRouter: raw.openRouter as unknown as CatalogSources["openRouter"],
			aiGateway: raw.aiGateway as unknown as CatalogSources["aiGateway"],
			nvidiaModelIds,
			radius: raw.radius as unknown as CatalogSources["radius"],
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
