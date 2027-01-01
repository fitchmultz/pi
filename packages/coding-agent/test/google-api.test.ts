import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { assert, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { getGoogleApi } from "../src/core/google-api.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import googleApiExtension from "../src/extensions/google-api/index.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { createTestUiContext } from "./suite/harness.ts";

const cliPath = join(import.meta.dirname, "../src/cli.ts");
const sourceResolverUrl = new URL("../src/experimental/source-resolver.ts", import.meta.url).href;
const modelId = "gemini-4-carbon";
const generate = `/v1beta/models/${modelId}:streamGenerateContent?alt=sse`;
const interactions = "/v1beta/interactions";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

interface ParsedGoogleRequestBody {
	previous_interaction_id?: string;
	input?: Array<{ type: string }>;
}

function parseGoogleRequestBody(parsed: unknown): ParsedGoogleRequestBody {
	if (!isRecord(parsed)) {
		return {};
	}
	const previousInteractionId =
		typeof parsed.previous_interaction_id === "string" ? parsed.previous_interaction_id : undefined;
	const input = Array.isArray(parsed.input)
		? parsed.input.filter((step): step is { type: string } => isRecord(step) && typeof step.type === "string")
		: undefined;
	return { previous_interaction_id: previousInteractionId, input };
}

function buildGoogleApiResponseEvents(
	url: string | undefined,
	raw: string,
	body: ParsedGoogleRequestBody,
	requestCount: number,
): unknown[] {
	if (url !== interactions) {
		return [
			{
				candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 128,
					cachedContentTokenCount: raw.includes("Continue on the fallback") ? 64 : 0,
					candidatesTokenCount: 4,
					totalTokenCount: 132,
				},
			},
		];
	}
	const isToolCall =
		raw.includes("Look up fixture") && body.input?.some((step) => step.type === "function_result") !== true;
	const contentEvents = isToolCall
		? [
				{
					event_type: "step.start",
					index: 0,
					step: {
						type: "function_call",
						id: "lookup-1",
						name: "read",
						arguments: { path: "fixture.txt" },
					},
				},
			]
		: [
				{ event_type: "step.start", index: 0, step: { type: "model_output" } },
				{ event_type: "step.delta", index: 0, delta: { type: "text", text: "OK" } },
			];
	const cachedTokens = body.previous_interaction_id !== undefined && body.previous_interaction_id !== "" ? 96 : 0;
	return [
		...contentEvents,
		{ event_type: "step.stop", index: 0 },
		{
			event_type: "interaction.completed",
			interaction: {
				id: `i${requestCount}`,
				status: isToolCall ? "requires_action" : "completed",
				usage: {
					total_input_tokens: 128,
					total_cached_tokens: cachedTokens,
					total_output_tokens: 4,
					total_tokens: 132,
				},
			},
		},
	];
}

function assertHeliumSwitchPayload(switchBody: unknown, beforeSwitch: string | undefined): void {
	const inputContent =
		isRecord(switchBody) && Array.isArray(switchBody.input) && isRecord(switchBody.input[0])
			? switchBody.input[0].content
			: undefined;
	expect(switchBody).toMatchObject({
		model: "gemini-helium",
		previous_interaction_id: beforeSwitch,
		input: [
			{
				type: "system_input",
				removed_tools: [{ type: "function", name: "read" }],
			},
			{ type: "user_input", content: [{ type: "text", text: "[client] Continue on Helium [/client]" }] },
		],
	});
	expect(Array.isArray(inputContent) ? inputContent : []).toHaveLength(1);
	const contentItem: unknown = Array.isArray(inputContent) ? inputContent[0] : undefined;
	expect(isRecord(contentItem) ? Object.keys(contentItem).sort() : []).toEqual(["text", "type"]);
	expect(isRecord(contentItem) ? contentItem.type : undefined).toBe("text");
	expect(isRecord(contentItem) && typeof contentItem.text === "string" ? contentItem.text : "").toContain(
		"gemini-helium",
	);
}

interface RecordedGoogleRequest {
	url: string | undefined;
	body: unknown;
	headers: IncomingHttpHeaders;
}

async function createGoogleApiTestHarness() {
	const requests: RecordedGoogleRequest[] = [];
	const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const raw = await text(req);
		const parsed: unknown = JSON.parse(raw);
		const body = parseGoogleRequestBody(parsed);
		requests.push({ url: req.url, body: parsed, headers: req.headers });
		const events = buildGoogleApiResponseEvents(req.url, raw, body, requests.length);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
	};
	const server = createServer((req, res) => {
		void handleRequest(req, res).catch((error: unknown) => {
			res.writeHead(500);
			res.end(error instanceof Error ? error.message : String(error));
		});
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const home = mkdtempSync(join(tmpdir(), "pi-google-api-"));
	const clients: RpcClient[] = [];
	const mainDir = join(home, CONFIG_DIR_NAME, "agent");
	const recoveryDir = join(home, "recovery");
	const canaryDir = join(home, "canary");
	const hook = join(home, "tier.ts");
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("Expected TCP server address");
	}
	const baseUrl = `http://127.0.0.1:${address.port}/v1beta`;
	const env = { HOME: home, PI_OFFLINE: "1", NODE_OPTIONS: `--import=${sourceResolverUrl}` };
	const setup = (dir: string, explicitGenerate = false) => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({
				providers: {
					google: {
						baseUrl,
						apiKey: "fixture-key",
						headers: { "x-gateway": "fixture-gateway" },
						models: [
							{ id: "gemini-pro-latest", api: "google-generative-ai" },
							...(explicitGenerate ? [{ id: modelId, api: "google-generative-ai", reasoning: true }] : []),
						],
					},
				},
			}),
		);
	};
	const makeClient = async (agentDir: string, extraArgs: string[], launchEnv?: Record<string, string>) => {
		const client = new RpcClient({
			cliPath,
			cwd: home,
			args: ["--agent-dir", agentDir, "--thinking", "medium", ...extraArgs],
			provider: "google",
			model: modelId,
			env: { ...env, ...launchEnv },
		});
		clients.push(client);
		await client.start();
		return client;
	};
	const request = async (client: RpcClient, message: string) => {
		await client.promptAndWait(message, undefined, 8_000);
		expect(await client.getLastAssistantText()).toBe("OK");
	};
	const lastResponse = async (client: RpcClient) =>
		(await client.getMessages()).findLast((m) => m.role === "assistant");
	return {
		requests,
		server,
		home,
		clients,
		mainDir,
		recoveryDir,
		canaryDir,
		hook,
		setup,
		makeClient,
		request,
		lastResponse,
	};
}

function writeGoogleTierHook(hook: string): void {
	writeFileSync(
		hook,
		`export default function(pi) {
  pi.on("model_select", ({ model }) => {
    if (model.id === "gemini-helium") pi.setActiveTools(pi.getActiveTools().filter(name => name !== "read"));
  });
  pi.on("before_provider_headers", (event, ctx) => { event.headers["x-request-api"] = ctx.model.api; });
  pi.on("before_provider_request", ({ payload }, ctx) => ctx.model.api === "google-interactions"
    ? { ...payload, service_tier: "standard" }
    : { ...payload, config: { ...payload.config, serviceTier: "standard" } });
}\n`,
	);
}

async function verifyGoogleApiFallbackRoundtrip(
	harness: Awaited<ReturnType<typeof createGoogleApiTestHarness>>,
	main: RpcClient,
	child: RpcClient,
): Promise<{
	state: Awaited<ReturnType<RpcClient["getState"]>>;
	childState: Awaited<ReturnType<RpcClient["getState"]>>;
	resumeAnchor: string;
}> {
	const { requests, request, lastResponse } = harness;
	const state = await main.getState();
	const childState = await child.getState();
	expect(state.model).toMatchObject({ api: "google-interactions", id: modelId });
	expect(childState.model).toMatchObject({ api: "google-generative-ai", id: modelId });
	await request(main, "Opening question");
	expect(requests.at(-1)).toMatchObject({ url: interactions });

	await main.prompt("/google-api generate-content");
	await request(main, "Use the fallback");
	expect((await main.getSessionStats()).contextUsage?.tokens).toBe(132);
	expect(requests.at(-1)).toMatchObject({
		url: generate,
		body: { serviceTier: "standard", generationConfig: { thinkingConfig: { thinkingLevel: "MEDIUM" } } },
		headers: { "x-request-api": "google-generative-ai" },
	});
	expect(requests.at(-1)?.body).not.toHaveProperty("previous_interaction_id");
	expect(await lastResponse(main)).toMatchObject({ api: "google-generative-ai", usage: { cacheRead: 0 } });
	await request(main, "Continue on the fallback");
	expect(await lastResponse(main)).toMatchObject({ api: "google-generative-ai", usage: { cacheRead: 64 } });
	expect((await main.getSessionStats()).contextUsage?.tokens).toBe(132);
	await request(child, "Child on the fallback");
	expect(requests.at(-1)?.url).toBe(generate);

	await main.prompt("/google-api interactions");
	await request(main, "Switch back");
	expect((await main.getSessionStats()).contextUsage?.tokens).toBe(132);
	expect(requests.at(-1)).toMatchObject({
		url: interactions,
		body: { model: modelId, service_tier: "standard", generation_config: { thinking_level: "medium" } },
		headers: { "x-request-api": "google-interactions" },
	});
	expect(requests.at(-1)?.body).not.toHaveProperty("previous_interaction_id");
	expect(JSON.stringify(requests.at(-1)?.body)).toContain("Continue on the fallback");
	expect(await lastResponse(main)).toMatchObject({ api: "google-interactions", usage: { cacheRead: 0 } });

	const anchor = `i${requests.length}`;
	const toolAnchor = `i${requests.length + 1}`;
	await request(main, "Look up fixture");
	expect(requests.at(-2)?.body).toHaveProperty("previous_interaction_id", anchor);
	expect(requests.at(-1)?.body).toMatchObject({
		previous_interaction_id: toolAnchor,
		input: [{ type: "function_result", name: "read", call_id: "lookup-1" }],
	});
	expect(JSON.stringify(requests.at(-1)?.body)).toContain("fixture result");
	expect(await lastResponse(main)).toMatchObject({ api: "google-interactions", usage: { cacheRead: 96 } });

	return { state, childState, resumeAnchor: `i${requests.length}` };
}

async function verifyGoogleApiResumeAndModels(
	harness: Awaited<ReturnType<typeof createGoogleApiTestHarness>>,
	main: RpcClient,
	child: RpcClient,
	prior: {
		state: Awaited<ReturnType<RpcClient["getState"]>>;
		childState: Awaited<ReturnType<RpcClient["getState"]>>;
		resumeAnchor: string;
	},
): Promise<void> {
	const { requests, mainDir, canaryDir, hook, makeClient, request, lastResponse } = harness;
	const { state, childState, resumeAnchor } = prior;
	const sessionFile = (await main.getState()).sessionFile;
	if (sessionFile === undefined || sessionFile === "") {
		throw new Error("Pi did not persist the test session");
	}
	await main.stop();
	const resumedMain = await makeClient(mainDir, ["-e", hook, "--session", sessionFile]);
	await request(resumedMain, "Continue after reopening the journal");
	expect(requests.at(-1)?.body).toHaveProperty("previous_interaction_id", resumeAnchor);
	expect(await lastResponse(resumedMain)).toMatchObject({ api: "google-interactions", usage: { cacheRead: 96 } });

	await request(child, "Child switches back too");
	expect(requests.at(-1)?.url).toBe(interactions);
	expect(requests.at(-1)?.body).not.toHaveProperty("previous_interaction_id");
	expect(JSON.stringify(requests.at(-1)?.body)).toContain("Child on the fallback");
	expect(await resumedMain.getState()).toMatchObject({
		model: state.model,
		thinkingLevel: "medium",
		sessionId: state.sessionId,
	});
	expect(await child.getState()).toMatchObject({
		model: childState.model,
		thinkingLevel: "medium",
		sessionId: childState.sessionId,
	});

	const beforeSwitch = (await lastResponse(resumedMain))?.responseId;
	expect(beforeSwitch).toBeDefined();
	await resumedMain.setModel("google", "gemini-helium");
	await request(resumedMain, "Continue on Helium");
	assertHeliumSwitchPayload(requests.at(-1)?.body, beforeSwitch);
	expect((await resumedMain.getMessages()).findLast((message) => message.role === "user")).toMatchObject({
		content: [{ type: "text", text: "Continue on Helium" }],
		origin: { kind: "client" },
	});

	await child.setModel("google", "gemini-pro-latest");
	await request(child, "GenerateContent-only model");
	expect(requests.at(-1)?.url).toBe("/v1beta/models/gemini-pro-latest:streamGenerateContent?alt=sse");

	await resumedMain.prompt("/google-api generate-content");
	const canary = await makeClient(canaryDir, ["--no-session", "--no-extensions"]);
	await request(canary, "Isolated canary");
	expect(requests.at(-1)?.url).toBe(interactions);
	await request(resumedMain, "Device still on fallback");
	expect(requests.at(-1)?.url).toBe("/v1beta/models/gemini-helium:streamGenerateContent?alt=sse");
}

describe("Google API selection", () => {
	it.each(["interactions", "generate-content"] as const)(
		"accounts for the %s dispatch on resume, provider refresh, and context edits",
		async (api) => {
			const { server, home, mainDir, setup, requests } = await createGoogleApiTestHarness();
			try {
				const useInteractions = api === "interactions";
				setup(mainDir, useInteractions);
				writeFileSync(join(mainDir, "google-api.json"), JSON.stringify({ api }));
				const dir = join(home, "sessions");
				const saved = SessionManager.create(home, dir, { agentDir: mainDir });
				const first = saved.appendMessage({ role: "user", content: "old", timestamp: 1 });
				const answer = fauxAssistantMessage("old answer");
				answer.provider = "google";
				answer.model = modelId;
				answer.api = "google-interactions";
				answer.usage = { ...answer.usage, input: 10_000, totalTokens: 10_000 };
				answer.content.unshift({
					type: "thinking",
					thinking: "t".repeat(40_000),
					thinkingSignature: "s".repeat(8000),
				});
				saved.appendMessage(answer);
				if (!useInteractions) {
					saved.appendMessage({ role: "user", content: "next", timestamp: 2 });
					saved.appendMessage({
						...answer,
						api: "google-generative-ai",
						content: [{ type: "text", text: "new reply" }],
						usage: { ...answer.usage, input: 103, totalTokens: 103 },
					});
				}
				const path = saved.getSessionFile();
				assert.isDefined(path);
				const sessionManager = SessionManager.open(path, dir, home, { agentDir: mainDir });
				const settingsManager = SettingsManager.inMemory({
					compaction: { reserveTokens: 3000, keepRecentTokens: 1 },
				});
				let extension: ExtensionAPI | undefined;
				const compactions: string[] = [];
				const resourceLoader = new DefaultResourceLoader({
					cwd: home,
					agentDir: mainDir,
					settingsManager,
					extensionFactories: [
						(pi) => {
							extension = pi;
							pi.on("session_before_compact", ({ reason }) => {
								compactions.push(reason);
								return { cancel: true };
							});
						},
					],
				});
				await resourceLoader.reload();
				const { session } = await createAgentSession({
					cwd: home,
					agentDir: mainDir,
					resourceLoader,
					settingsManager,
					sessionManager,
				});
				try {
					await session.bindExtensions({ uiContext: createTestUiContext() });
					const model = session.model;
					assert.isDefined(model);
					assert.isDefined(extension);
					const catalogApi = useInteractions ? "google-generative-ai" : "google-interactions";
					expect(model.api).toBe(catalogApi);
					expect(model.baseUrl).toContain("127.0.0.1");
					const resumed = session.getContextUsage()?.tokens;
					extension.registerProvider("google", {
						baseUrl: model.baseUrl,
						api: catalogApi,
						apiKey: "fixture-key",
						models: [{ ...model, contextWindow: 12_000 }],
					});
					const refreshed = session.getContextUsage();
					await session.prompt("continue");
					expect(requests.at(-1)?.url).toBe(useInteractions ? interactions : generate);
					expect(session.getContextUsage()?.tokens).toBe(132);
					sessionManager.appendContextEdit(first, { content: "modified question" });
					session.refreshContext();
					const edited = session.getContextUsage()?.tokens ?? 0;
					const tokens = useInteractions ? 10_000 : 103;
					expect({
						resumed,
						refreshed: refreshed?.tokens,
						window: refreshed?.contextWindow,
						compactions,
						retainedReasoning: edited > 12_000,
					}).toEqual({
						resumed: tokens,
						refreshed: tokens,
						window: 12_000,
						compactions: useInteractions ? ["threshold"] : [],
						retainedReasoning: useInteractions,
					});
					// Another process switches the route before the next pre-prompt compaction check.
					compactions.length = 0;
					writeFileSync(
						join(mainDir, "google-api.json"),
						JSON.stringify({ api: useInteractions ? "generate-content" : "interactions" }),
					);
					await session.prompt("switch");
					expect(requests.at(-1)?.url).toBe(useInteractions ? generate : interactions);
					expect(compactions.includes("threshold")).toBe(!useInteractions);
				} finally {
					await session.dispose();
				}
			} finally {
				server.closeAllConnections();
				await new Promise<void>((resolve) => {
					server.close(() => {
						resolve();
					});
				});
				rmSync(home, { recursive: true, force: true });
			}
		},
	);

	it("uses the process agent directory when a custom host omits the session directory", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-google-api-host-"));
		try {
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
			writeFileSync(join(agentDir, "google-api.json"), '{"api":"generate-content"}\n');
			await expect(getGoogleApi()).resolves.toEqual({ api: "generate-content", source: "agent directory" });
		} finally {
			vi.unstubAllEnvs();
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("reports the runtime agent directory rather than the process or journal directory", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-google-api-status-"));
		try {
			const agentDir = join(cwd, "canary");
			mkdirSync(agentDir);
			writeFileSync(join(agentDir, "google-api.json"), '{"api":"interactions"}\n');
			const settingsManager = SettingsManager.inMemory();
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				extensionFactories: [googleApiExtension],
			});
			await resourceLoader.reload();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				resourceLoader,
				settingsManager,
				sessionManager: SessionManager.inMemory(cwd, { agentDir: cwd }),
			});
			try {
				const notes: string[] = [];
				await session.bindExtensions({
					uiContext: createTestUiContext({ notify: (message) => notes.push(message) }),
				});
				await session.prompt("/google-api status");
				expect(notes).toContain("Google API for eligible requests: interactions (agent directory).");
			} finally {
				await session.dispose();
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("changes native requests in already-running main and delegated processes, without changing their selected models", async () => {
		const harness = await createGoogleApiTestHarness();
		const { server, home, clients, mainDir, recoveryDir, canaryDir, hook, setup, makeClient } = harness;

		try {
			setup(mainDir);
			setup(recoveryDir, true);
			setup(canaryDir, true);
			writeFileSync(join(home, "fixture.txt"), "fixture result");
			writeFileSync(join(canaryDir, "google-api.json"), '{"api":"interactions"}\n');
			writeGoogleTierHook(hook);
			const [main, child] = await Promise.all([
				makeClient(mainDir, ["-e", hook, "--session-dir", join(home, "sessions")]),
				makeClient(recoveryDir, ["--no-session", "--no-extensions"], {
					PI_INTERCOM_PARENT_SESSION_ID: "fixture-parent",
				}),
			]);
			const prior = await verifyGoogleApiFallbackRoundtrip(harness, main, child);
			await verifyGoogleApiResumeAndModels(harness, main, child, prior);
			expect(harness.requests).toHaveLength(13);
			for (const { headers } of harness.requests) {
				expect(headers).toMatchObject({ "x-goog-api-key": "fixture-key", "x-gateway": "fixture-gateway" });
			}
		} finally {
			await Promise.all(clients.map((client) => client.stop()));
			server.closeAllConnections();
			await new Promise<void>((resolve) => {
				server.close(() => {
					resolve();
				});
			});
			rmSync(home, { recursive: true, force: true });
		}
	}, 30_000);
});
