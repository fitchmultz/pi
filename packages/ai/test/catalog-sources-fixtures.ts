import type { CatalogSources } from "../catalog/sources/index.ts";

export function catalogSources(modelsDev: CatalogSources["modelsDev"] = {}): CatalogSources {
	return {
		modelsDev,
		modelsDevDecisions: {},
		openRouter: { chat: [], images: [], classifiers: [] },
		aiGateway: { chat: [], classifiers: [] },
		nvidiaModelIds: new Map(),
		radius: { chat: [], images: [], classifiers: [] },
	};
}
