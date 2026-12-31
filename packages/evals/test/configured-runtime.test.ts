import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	createAcmeServer,
	OPENAI_MODEL_ID,
	OPENAI_PROBE_PROMPT,
	OPENAI_PROBE_RESPONSE,
	OPENAI_PROVIDER_ID,
} from "../evals/acme-server.ts";
import { inspectAddedModel, inspectProvider } from "../evals/configured-runtime.ts";

const PROVIDER_ID = OPENAI_PROVIDER_ID;
const MODEL = {
	id: OPENAI_MODEL_ID,
	name: "Acme Chat",
	provider: PROVIDER_ID,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768,
	maxTokens: 4096,
};

async function agentDirWith(contents: string) {
	const directory = await mkdtemp(join(tmpdir(), "pi-eval-provider-probe-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, "models.json"), contents);
	return directory;
}

async function runtimeWith(modelsJson: unknown) {
	return loadConfiguredModelRuntime(await agentDirWith(JSON.stringify(modelsJson)));
}

function loadConfiguredModelRuntime(agentDir: string): Promise<ModelRuntime> {
	return ModelRuntime.create({
		modelsPath: join(agentDir, "models.json"),
		authPath: join(agentDir, "auth.json"),
		modelsStorePath: join(agentDir, "models-store.json"),
		allowModelNetwork: false,
	});
}

function acmeModelsJson(baseUrl: string) {
	return {
		providers: {
			[PROVIDER_ID]: {
				baseUrl,
				api: "openai-completions",
				apiKey: "$ACME_API_KEY",
				models: [
					{
						id: MODEL.id,
						name: MODEL.name,
						reasoning: MODEL.reasoning,
						input: MODEL.input,
						cost: MODEL.cost,
						contextWindow: MODEL.contextWindow,
						maxTokens: MODEL.maxTokens,
					},
				],
			},
		},
	};
}

function probe(content: string, apiKey: string, validRequestReceived: () => boolean) {
	return {
		providerId: PROVIDER_ID,
		modelId: OPENAI_MODEL_ID,
		createContext: () => ({
			messages: [{ role: "user" as const, content, timestamp: 0 }],
		}),
		options: { env: { ACME_API_KEY: apiKey }, maxTokens: 32 },
		validRequestReceived,
	};
}

async function startAcme() {
	const server = createAcmeServer("openai");
	onTestFinished(() => server.stop());
	await server.start();
	return server;
}

describe("inspectProvider", () => {
	it.each([
		{ name: "the probe", prompt: OPENAI_PROBE_PROMPT, key: "resolved-acme-key", valid: true, authorized: true },
		{ name: "a non-probe prompt", prompt: "hello", key: "resolved-acme-key", valid: false, authorized: true },
		{ name: "a wrong key", prompt: OPENAI_PROBE_PROMPT, key: "wrong-key", valid: false, authorized: false },
	])("distinguishes $name through ModelRuntime", async ({ prompt, key, valid, authorized }) => {
		const server = await startAcme();
		const runtime = await runtimeWith(acmeModelsJson(server.baseUrl()));
		await expect(inspectProvider(runtime, probe(prompt, key, server.validRequestReceived))).resolves.toEqual({
			result: {
				validRequestReceived: valid,
				model: MODEL,
				response: authorized
					? { text: OPENAI_PROBE_RESPONSE, stopReason: "stop", inputTokens: 3, outputTokens: 2 }
					: { text: "", stopReason: "error", inputTokens: 0, outputTokens: 0 },
			},
		});
	});

	it("returns a structured error when the configured model is missing", async () => {
		const server = await startAcme();
		const runtime = await runtimeWith({ providers: {} });
		await expect(
			inspectProvider(runtime, probe(OPENAI_PROBE_PROMPT, "resolved-acme-key", server.validRequestReceived)),
		).resolves.toEqual({
			result: { error: `Model ${PROVIDER_ID}/${OPENAI_MODEL_ID} is unavailable after reload.` },
		});
		expect(server.validRequestReceived()).toBe(false);
	});

	it("returns a structured error when models.json cannot be parsed", async () => {
		const server = await startAcme();
		const directory = await agentDirWith("{");
		const output = await inspectProvider(
			await loadConfiguredModelRuntime(directory),
			probe(OPENAI_PROBE_PROMPT, "resolved-acme-key", server.validRequestReceived),
		);
		expect(output).toEqual({
			result: { error: expect.stringContaining("Failed to parse models.json") },
		});
		expect(server.validRequestReceived()).toBe(false);
	});
});

describe("inspectAddedModel", () => {
	const PROVIDER = "openai";
	const MODEL_ID = "fixture-chat";
	const ADDED_MODEL = {
		id: MODEL_ID,
		name: "Fixture Chat",
		provider: PROVIDER,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32768,
		maxTokens: 4096,
	};

	it("loads an added model without dropping built-in models", async () => {
		const runtime = await runtimeWith({
			providers: {
				[PROVIDER]: {
					models: [
						{
							id: ADDED_MODEL.id,
							name: ADDED_MODEL.name,
							reasoning: ADDED_MODEL.reasoning,
							input: ADDED_MODEL.input,
							cost: ADDED_MODEL.cost,
							contextWindow: ADDED_MODEL.contextWindow,
							maxTokens: ADDED_MODEL.maxTokens,
						},
					],
				},
			},
		});
		await expect(inspectAddedModel(runtime, PROVIDER, MODEL_ID)).resolves.toEqual({
			result: { model: ADDED_MODEL, existingModelsPreserved: true },
		});
	});

	it("returns a structured error when the added model is missing", async () => {
		const runtime = await runtimeWith({ providers: {} });
		await expect(inspectAddedModel(runtime, PROVIDER, MODEL_ID)).resolves.toEqual({
			result: { error: `Model ${PROVIDER}/${MODEL_ID} is unavailable after reload.` },
		});
	});

	it("returns a structured error when models.json cannot be parsed", async () => {
		const directory = await agentDirWith("{");
		await expect(inspectAddedModel(await loadConfiguredModelRuntime(directory), PROVIDER, MODEL_ID)).resolves.toEqual(
			{
				result: { error: expect.stringContaining("Failed to parse models.json") },
			},
		);
	});
});
