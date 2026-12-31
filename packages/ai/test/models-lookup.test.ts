import { describe, expect, it, vi } from "vitest";
import { flattenChatModelCatalog, type ModelGroups } from "../src/model-catalog.ts";
import { createModels, createProvider, type Provider } from "../src/models.ts";
import type { Api, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { testModel } from "./models-runtime-fixtures.ts";

const chatApi = {
	stream: () => new AssistantMessageEventStream(),
	streamSimple: () => new AssistantMessageEventStream(),
};

describe("dynamic model lookup", () => {
	it("defers lazy provider model thunks and lazy bundle catalogs until first access", () => {
		const loadCatalog = vi.fn<() => ModelGroups>(() => ({
			"test-api": {
				"chat:m1": { ...testModel("anthropic", "m1"), type: "chat" },
			},
		}));
		const groups = { [Symbol.for("pi.ai.lazyCatalog")]: loadCatalog };
		const catalog = flattenChatModelCatalog("anthropic", groups);
		expect(loadCatalog).not.toHaveBeenCalled();

		const loadModels = vi.fn<() => Model<Api>[]>(() => Object.values<Model<Api>>(catalog));
		const provider = createProvider({
			id: "anthropic",
			auth: {},
			models: loadModels,
			api: chatApi,
		});
		const models = createModels();
		models.setProvider(provider);
		expect(loadModels).not.toHaveBeenCalled();
		expect(loadCatalog).not.toHaveBeenCalled();

		expect(models.getModel("anthropic", "m1")?.id).toBe("m1");
		expect(loadModels).toHaveBeenCalledOnce();
		expect(loadCatalog).toHaveBeenCalledOnce();

		// Subsequent lookups reuse cached provider models and indexed lookup without re-evaluating.
		expect(models.getModel("anthropic", "m1")?.id).toBe("m1");
		expect(models.getModel("anthropic", "missing")).toBeUndefined();
		expect(loadModels).toHaveBeenCalledOnce();
		expect(loadCatalog).toHaveBeenCalledOnce();
	});

	it("reflects in-place array mutations from dynamic providers on getModel()", async () => {
		const backing = [testModel("inplace", "v1")];
		const models = createModels();
		models.setProvider({
			id: "inplace",
			name: "In-place models",
			auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
			...chatApi,
			getModels: () => backing,
			refreshModels: async (refresh) => {
				if (!refresh.allowNetwork) {
					return;
				}
				await refresh.publish({
					update: () => {
						backing.splice(0, backing.length, testModel("inplace", "v2"));
					},
				});
			},
		});

		expect(models.getModel("inplace", "v1")?.id).toBe("v1");
		expect(models.getModel("inplace", "v2")).toBeUndefined();

		const result = await models.refresh({ allowNetwork: true });
		expect(result.errors.size).toBe(0);
		expect(models.getModel("inplace", "v1")).toBeUndefined();
		expect(models.getModel("inplace", "v2")?.id).toBe("v2");
	});

	it("does not reuse createProvider's lookup index when a wrapper replaces getModels", () => {
		const base = createProvider({
			id: "wrapped",
			auth: {},
			models: [testModel("wrapped", "base-model")],
			api: chatApi,
		});
		const replacement = [testModel("wrapped", "custom-model")];
		const wrapped: Provider = {
			...base,
			getModels: () => replacement,
		};
		const models = createModels();
		models.setProvider(wrapped);

		expect(models.getModel("wrapped", "base-model")).toBeUndefined();
		expect(models.getModel("wrapped", "custom-model")?.id).toBe("custom-model");

		replacement.splice(0, replacement.length, testModel("wrapped", "custom-model-2"));
		expect(models.getModel("wrapped", "custom-model")).toBeUndefined();
		expect(models.getModel("wrapped", "custom-model-2")?.id).toBe("custom-model-2");
	});

	it("retries lazy provider model loading on getModel() after a transient thunk error", () => {
		let attempts = 0;
		const provider = createProvider({
			id: "flaky-lazy",
			auth: {},
			models: () => {
				attempts++;
				if (attempts === 1) {
					throw new Error("transient catalog load failure");
				}
				return [testModel("flaky-lazy", "recovered")];
			},
			api: chatApi,
		});
		const models = createModels();
		models.setProvider(provider);

		expect(models.getModel("flaky-lazy", "recovered")).toBeUndefined();
		expect(attempts).toBe(1);

		expect(models.getModel("flaky-lazy", "recovered")?.id).toBe("recovered");
		expect(attempts).toBe(2);

		// Once loaded successfully, subsequent lookups reuse the cached index.
		expect(models.getModel("flaky-lazy", "recovered")?.id).toBe("recovered");
		expect(attempts).toBe(2);
	});
});
