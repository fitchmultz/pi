import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type {
	Extension,
	ExtensionActions,
	ExtensionContextActions,
	ExtensionFactory,
	ExtensionRuntime,
	ProviderConfig,
} from "../src/core/extensions/types.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";

export const providerModelConfig: ProviderConfig = {
	baseUrl: "https://provider.test/v1",
	apiKey: "provider-test-key",
	api: "openai-completions",
	models: [
		{
			id: "instant-model",
			name: "Instant Model",
			reasoning: false,
			input: ["text"],
			cost: {
				input: 1,
				output: 2,
				cacheRead: 0.1,
				cacheWrite: 1.25,
				tiers: [{ inputTokensAbove: 272000, input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2.5 }],
			},
			contextWindow: 128000,
			maxTokens: 4096,
		},
	],
};

export const extensionActions: ExtensionActions = {
	sendMessage: () => {},
	sendUserMessage: () => {},
	appendEntry: () => {},
	appendUsage: () => {},
	setSessionName: () => {},
	getSessionName: () => undefined,
	setLabel: () => {},
	getActiveTools: () => [],
	getAllTools: () => [],
	getSettings: () => ({}),
	setActiveTools: () => {},
	refreshTools: () => {},
	getCommands: () => [],
	setModel: async () => false,
	getThinkingLevel: () => "off",
	setThinkingLevel: () => {},
};

export const extensionContextActions: ExtensionContextActions = {
	getModel: () => undefined,
	isIdle: () => true,
	isProjectTrusted: () => true,
	getSignal: () => undefined,
	abort: () => {},
	hasPendingMessages: () => false,
	shutdown: () => {},
	getContextUsage: () => undefined,
	compact: () => {},
	getSystemPrompt: () => "",
	getScopedModels: () => [],
};

export interface ExtensionRunnerFixture {
	readonly tempDir: string;
	readonly extensionsDir: string;
	readonly sessionManager: SessionManager;
	readonly modelRegistry: ModelRegistry;
	createRunner: (
		factories?: ExtensionFactory[],
		names?: string[],
	) => Promise<{ runner: ExtensionRunner; runtime: ExtensionRuntime; extensions: Extension[] }>;
	cleanup: () => void;
}

export async function createExtensionRunnerFixture(): Promise<ExtensionRunnerFixture> {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-test-"));
	const extensionsDir = path.join(tempDir, "extensions");
	fs.mkdirSync(extensionsDir);
	const sessionManager = SessionManager.inMemory();
	const modelRegistry = await createInMemoryModelRegistry(AuthStorage.inMemory());

	return {
		tempDir,
		extensionsDir,
		sessionManager,
		modelRegistry,
		createRunner: async (factories = [], names = []) => {
			const runtime = createExtensionRuntime();
			const eventBus = createEventBus();
			const extensions: Extension[] = [];
			for (let i = 0; i < factories.length; i++) {
				const factory = factories.at(i);
				if (factory === undefined) {
					continue;
				}
				extensions.push(await loadExtensionFromFactory(factory, tempDir, eventBus, runtime, names.at(i)));
			}
			const runner = new ExtensionRunner(extensions, runtime, tempDir, sessionManager, modelRegistry);
			return { runner, runtime, extensions };
		},
		cleanup: () => {
			fs.rmSync(tempDir, { recursive: true, force: true });
		},
	};
}
