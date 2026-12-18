import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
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

describe("Google API selection", () => {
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
				session.dispose();
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("changes native requests in already-running main and delegated processes, without changing their selected models", async () => {
		const requests: Array<{ url: string | undefined; body: unknown; headers: IncomingHttpHeaders }> = [];
		const server = createServer(async (req, res) => {
			const raw = await text(req);
			const body = JSON.parse(raw) as { previous_interaction_id?: string; input?: Array<{ type: string }> };
			requests.push({ url: req.url, body, headers: req.headers });
			const isToolCall =
				req.url === interactions &&
				raw.includes("Look up fixture") &&
				!body.input?.some((step) => step.type === "function_result");
			const events =
				req.url === interactions
					? [
							...(isToolCall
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
									]),
							{ event_type: "step.stop", index: 0 },
							{
								event_type: "interaction.completed",
								interaction: {
									id: `i${requests.length}`,
									status: isToolCall ? "requires_action" : "completed",
									usage: {
										total_input_tokens: 128,
										total_cached_tokens: body.previous_interaction_id ? 96 : 0,
										total_output_tokens: 4,
										total_tokens: 132,
									},
								},
							},
						]
					: [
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
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const home = mkdtempSync(join(tmpdir(), "pi-google-api-"));
		const clients: RpcClient[] = [];
		const mainDir = join(home, CONFIG_DIR_NAME, "agent");
		const recoveryDir = join(home, "recovery");
		const canaryDir = join(home, "canary");
		const hook = join(home, "tier.ts");
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta`;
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

		try {
			setup(mainDir);
			setup(recoveryDir, true);
			setup(canaryDir, true);
			writeFileSync(join(home, "fixture.txt"), "fixture result");
			writeFileSync(join(canaryDir, "google-api.json"), '{"api":"interactions"}\n');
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
			const [initialMain, child] = await Promise.all([
				makeClient(mainDir, ["-e", hook, "--session-dir", join(home, "sessions")]),
				makeClient(recoveryDir, ["--no-session", "--no-extensions"], {
					PI_INTERCOM_PARENT_SESSION_ID: "fixture-parent",
				}),
			]);
			let main = initialMain;
			const state = await main.getState();
			const childState = await child.getState();
			expect(state.model).toMatchObject({ api: "google-interactions", id: modelId });
			expect(childState.model).toMatchObject({ api: "google-generative-ai", id: modelId });
			await request(main, "Opening question");
			expect(requests.at(-1)).toMatchObject({ url: interactions });

			await main.prompt("/google-api generate-content");
			await request(main, "Use the fallback");
			expect(requests.at(-1)).toMatchObject({
				url: generate,
				body: { serviceTier: "standard", generationConfig: { thinkingConfig: { thinkingLevel: "MEDIUM" } } },
				headers: { "x-request-api": "google-generative-ai" },
			});
			expect(requests.at(-1)?.body).not.toHaveProperty("previous_interaction_id");
			expect(await lastResponse(main)).toMatchObject({ api: "google-generative-ai", usage: { cacheRead: 0 } });
			await request(main, "Continue on the fallback");
			expect(await lastResponse(main)).toMatchObject({ api: "google-generative-ai", usage: { cacheRead: 64 } });
			await request(child, "Child on the fallback");
			expect(requests.at(-1)?.url).toBe(generate);

			await main.prompt("/google-api interactions");
			await request(main, "Switch back");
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

			const resumeAnchor = `i${requests.length}`;
			const sessionFile = (await main.getState()).sessionFile;
			if (!sessionFile) throw new Error("Pi did not persist the test session");
			await main.stop();
			main = await makeClient(mainDir, ["-e", hook, "--session", sessionFile]);
			await request(main, "Continue after reopening the journal");
			expect(requests.at(-1)?.body).toHaveProperty("previous_interaction_id", resumeAnchor);
			expect(await lastResponse(main)).toMatchObject({ api: "google-interactions", usage: { cacheRead: 96 } });

			await request(child, "Child switches back too");
			expect(requests.at(-1)?.url).toBe(interactions);
			expect(requests.at(-1)?.body).not.toHaveProperty("previous_interaction_id");
			expect(JSON.stringify(requests.at(-1)?.body)).toContain("Child on the fallback");
			expect(await main.getState()).toMatchObject({
				model: state.model,
				thinkingLevel: "medium",
				sessionId: state.sessionId,
			});
			expect(await child.getState()).toMatchObject({
				model: childState.model,
				thinkingLevel: "medium",
				sessionId: childState.sessionId,
			});

			const beforeSwitch = (await lastResponse(main))?.responseId;
			expect(beforeSwitch).toBeDefined();
			await main.setModel("google", "gemini-helium");
			await request(main, "Continue on Helium");
			expect(requests.at(-1)?.body).toMatchObject({
				model: "gemini-helium",
				previous_interaction_id: beforeSwitch,
				input: [
					{
						type: "system_input",
						content: [{ type: "text", text: expect.stringContaining("gemini-helium") }],
						removed_tools: [{ type: "function", name: "read" }],
					},
					{ type: "user_input", content: [{ type: "text", text: "Continue on Helium" }] },
				],
			});

			await child.setModel("google", "gemini-pro-latest");
			await request(child, "GenerateContent-only model");
			expect(requests.at(-1)?.url).toBe("/v1beta/models/gemini-pro-latest:streamGenerateContent?alt=sse");

			await main.prompt("/google-api generate-content");
			const canary = await makeClient(canaryDir, ["--no-session", "--no-extensions"]);
			await request(canary, "Isolated canary");
			expect(requests.at(-1)?.url).toBe(interactions);
			await request(main, "Device still on fallback");
			expect(requests.at(-1)?.url).toBe("/v1beta/models/gemini-helium:streamGenerateContent?alt=sse");
			expect(requests).toHaveLength(13);
			for (const { headers } of requests) {
				expect(headers).toMatchObject({ "x-goog-api-key": "fixture-key", "x-gateway": "fixture-gateway" });
			}
		} finally {
			await Promise.all(clients.map((client) => client.stop()));
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(home, { recursive: true, force: true });
		}
	}, 30_000);
});
