import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import { vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { clearApiKeyCache, type ModelRegistry, type ProviderConfigInput } from "../src/core/model-registry.ts";
import { createModelRegistry } from "./model-runtime-test-utils.ts";

export interface ModelDefInput {
	id: string;
	name?: string;
	reasoning?: boolean;
	headers?: Record<string, string>;
}

export interface ModelRegistryFixture {
	readonly tempDir: string;
	readonly modelsJsonPath: string;
	readonly authStorage: AuthStorage;
	writeRawModelsJson: (providers: Record<string, unknown>) => void;
	writeModelsJson: (providers: Record<string, ProviderConfigInput>) => void;
	createRegistry: () => Promise<ModelRegistry>;
	cleanup: () => void;
}

export function createModelRegistryFixture(): ModelRegistryFixture {
	const tempDir = join(tmpdir(), `pi-test-model-registry-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });
	const modelsJsonPath = join(tempDir, "models.json");
	const authStorage = AuthStorage.inMemory();

	const writeRawModelsJson = (providers: Record<string, unknown>): void => {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	};

	return {
		tempDir,
		modelsJsonPath,
		authStorage,
		writeRawModelsJson,
		writeModelsJson: (providers) => {
			writeRawModelsJson(providers);
		},
		createRegistry: () => createModelRegistry(authStorage, modelsJsonPath),
		cleanup: () => {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
			clearApiKeyCache();
			vi.restoreAllMocks();
		},
	};
}

export function makeModelDef(input: ModelDefInput): NonNullable<ProviderConfigInput["models"]>[number] {
	return {
		id: input.id,
		name: input.name ?? input.id,
		reasoning: input.reasoning ?? false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100000,
		maxTokens: 8000,
		...(input.headers !== undefined ? { headers: input.headers } : {}),
	};
}

export function providerConfig(
	baseUrl: string,
	models: ModelDefInput[],
	api: Api = "anthropic-messages",
): ProviderConfigInput {
	return {
		baseUrl,
		apiKey: "test-key",
		api,
		models: models.map(makeModelDef),
	};
}

export function providerWithApiKey(apiKey: string): ProviderConfigInput {
	return {
		...providerConfig("https://example.com/v1", [{ id: "test-model", name: "Test Model" }]),
		apiKey,
	};
}

export function overrideConfig(
	baseUrl: string,
	headers?: Record<string, string>,
): { baseUrl: string; headers?: Record<string, string> } {
	return headers !== undefined ? { baseUrl, headers } : { baseUrl };
}

export function getModelsForProvider(registry: ModelRegistry, provider: string): Model<Api>[] {
	return registry.getAll().filter((m) => m.provider === provider);
}

export function requireModel(registry: ModelRegistry, provider: string, id: string): Model<Api> {
	const model = registry.find(provider, id);
	if (model === undefined) {
		throw new Error(`Expected model ${provider}/${id} in registry`);
	}
	return model;
}

export function toShPath(value: string): string {
	return value.replaceAll("\\", "/").replaceAll('"', '\\"');
}

export function createCounterCommand(
	tempDir: string,
	name: string,
	options: { exitCode?: number; output?: string; includeCountInOutput?: boolean } = {},
): { command: string; readCount: () => number } {
	const counterFile = join(tempDir, name);
	writeFileSync(counterFile, "0");
	const counterPath = toShPath(counterFile);
	let tail: string;
	if (options.exitCode !== undefined) {
		tail = `exit ${options.exitCode}`;
	} else if (options.includeCountInOutput === true) {
		tail = `echo "${options.output ?? "token"}-$next"`;
	} else {
		tail = `echo "${options.output ?? "key-value"}"`;
	}
	return {
		command: `!sh -c 'count=$(cat "${counterPath}"); next=$((count + 1)); echo "$next" > "${counterPath}"; ${tail}'`,
		readCount: () => Number.parseInt(readFileSync(counterFile, "utf-8").trim(), 10),
	};
}
