import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { onTestFinished } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import { resolveProjectTrusted } from "../../src/core/project-trust.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../src/index.ts";

interface RuntimeFixture {
	runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>>;
	faux: ReturnType<typeof fauxProvider>;
	tempDir: string;
	failNextCreation: () => void;
}

export async function createRuntimeForTest(
	extensionFactory: ExtensionFactory,
	options: { sessionDir?: string; inMemory?: boolean; bootstrapModel?: boolean } = {},
): Promise<RuntimeFixture> {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-runtime-suite-"));
	onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }));

	const faux = fauxProvider({
		models: [
			{ id: "faux-1", reasoning: true },
			{ id: "faux-2", reasoning: true },
		],
	});
	faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);

	const model = options.bootstrapModel === false ? undefined : faux.getModel();
	let failNextCreation = false;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		sessionManager,
		sessionStartEvent,
		projectTrustContext,
	}) => {
		if (failNextCreation) {
			failNextCreation = false;
			throw new Error("runtime factory failure");
		}
		const services = await createAgentSessionServices({
			agentDir: tempDir,
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.provider);
						return extensionFactory(pi);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
			cwd,
			resourceLoaderReloadOptions: projectTrustContext && {
				resolveProjectTrust: () =>
					resolveProjectTrusted({
						cwd,
						projectTrustContext,
						trustStore: new ProjectTrustStore(tempDir),
						defaultProjectTrust: "ask",
					}),
			},
		});
		return {
			...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const sessionManager =
		options.inMemory === true
			? SessionManager.inMemory(tempDir)
			: SessionManager.create(
					tempDir,
					options.sessionDir === undefined ? undefined : join(tempDir, options.sessionDir),
				);
	const runtime = await createAgentSessionRuntime(createRuntime, { cwd: tempDir, agentDir: tempDir, sessionManager });
	onTestFinished(() => runtime.dispose());
	await runtime.session.bindExtensions({});

	return {
		runtime,
		faux,
		tempDir,
		failNextCreation: () => {
			failNextCreation = true;
		},
	};
}
