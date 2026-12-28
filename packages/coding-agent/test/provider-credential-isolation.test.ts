import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, OAuthCredential } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

describe("provider credential isolation (#146)", () => {
	it.each([undefined, "routing-placeholder"])(
		"immediately replaces stored OAuth availability when isolation is enabled (fallback %s)",
		async (apiKey) => {
			const saved: OAuthCredential = {
				type: "oauth",
				access: "standalone",
				refresh: "standalone",
				expires: Date.now() + 3600000,
			};
			const credentials = AuthStorage.inMemory({ "openai-codex": saved });
			const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
			runtime.registerProvider("openai-codex", {
				oauth: {
					name: "Offline login",
					login: async () => saved,
					refreshToken: async (credential) => credential,
					getApiKey: (credential) => credential.access,
				},
			});
			await runtime.refresh({ allowNetwork: false, providers: ["openai-codex"] });
			expect(runtime.isUsingOAuth("openai-codex")).toBe(true);
			expect(runtime.hasConfiguredAuth("openai-codex")).toBe(true);
			const inFlight = runtime.getAvailable();
			runtime.registerProvider("openai-codex", { ignoreStoredCredentials: true, apiKey });
			expect(runtime.isUsingOAuth("openai-codex")).toBe(false);
			expect(runtime.hasConfiguredAuth("openai-codex")).toBe(apiKey !== undefined);
			expect(runtime.getProviderAuthStatus("openai-codex")).toEqual(
				apiKey !== undefined ? { configured: true, source: "fallback" } : { configured: false },
			);
			expect(runtime.getAvailableSnapshot().some((model) => model.provider === "openai-codex")).toBe(
				apiKey !== undefined,
			);
			await inFlight;
			expect(runtime.isUsingOAuth("openai-codex")).toBe(false);
			expect((await runtime.getAuth("openai-codex"))?.auth.apiKey).toBe(apiKey);
			expect(await credentials.read("openai-codex")).toEqual(saved);
		},
	);

	it.each(["api_key", "oauth"] as const)(
		"isolates stored %s credentials throughout refresh and streaming",
		async (type) => {
			const saved: OAuthCredential = { type: "oauth", access: "standalone", refresh: "revoked", expires: 0 };
			const credentials = AuthStorage.inMemory(
				type === "oauth" ? { "openai-codex": saved } : { "openai-codex": { type: "api_key", key: "standalone" } },
			);
			const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
			const refreshToken = vi.fn<() => Promise<OAuthCredential>>(async () => {
				throw new Error("revoked standalone login");
			});
			const seen: string[] = [];
			runtime.registerProvider("openai-codex", {
				ignoreStoredCredentials: true,
				apiKey: "routing-placeholder",
				api: "openai-codex-responses",
				oauth: {
					name: "Offline login",
					login: async () => ({ access: "new", refresh: "new", expires: Date.now() + 3600000 }),
					refreshToken,
					getApiKey: (credential) => credential.access,
				},
				streamSimple(model, _context, options) {
					seen.push(options?.apiKey ?? "");
					const message: AssistantMessage = {
						role: "assistant",
						api: model.api,
						provider: model.provider,
						model: model.id,
						timestamp: 0,
						content: [],
						stopReason: "stop",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
					const stream = new AssistantMessageEventStream();
					stream.push({ type: "done", reason: "stop", message });
					stream.end();
					return stream;
				},
			});
			const result = await runtime.refresh({ allowNetwork: false, providers: ["openai-codex"] });
			expect(result.errors.size).toBe(0);
			expect(refreshToken).not.toHaveBeenCalled();
			expect(runtime.getProviderAuthStatus("openai-codex").source).toBe("fallback");
			expect(runtime.isUsingOAuth("openai-codex")).toBe(false);
			const model = runtime.getModels("openai-codex")[0];
			expect(model).toBeDefined();
			expect((await runtime.getAvailable("openai-codex")).length).toBeGreaterThan(0);
			await runtime.completeSimple(model, { messages: [] });
			await runtime.completeSimple(model, { messages: [] }, { apiKey: "request-key" });
			await runtime.setRuntimeApiKey("openai-codex", "cli-key");
			await runtime.completeSimple(model, { messages: [] });
			expect(seen).toEqual(["routing-placeholder", "request-key", "cli-key"]);
			expect(await credentials.read("openai-codex")).toEqual(
				type === "oauth" ? saved : { type: "api_key", key: "standalone" },
			);
			await runtime.removeRuntimeApiKey("openai-codex");
			await runtime.login("openai-codex", "oauth", { prompt: async () => "unused", notify: () => undefined });
			expect(await credentials.read("openai-codex")).toMatchObject({ type: "oauth", access: "new" });
			expect((await runtime.getAuth("openai-codex"))?.auth.apiKey).toBe("routing-placeholder");
			runtime.registerProvider("openai-codex", { ignoreStoredCredentials: false });
			await runtime.refresh({ allowNetwork: false, providers: ["openai-codex"] });
			expect((await runtime.getAuth("openai-codex"))?.auth.apiKey).toBe("new");
			await runtime.logout("openai-codex");
			expect(await credentials.read("openai-codex")).toBeUndefined();
		},
	);

	it.skipIf(process.platform === "win32")(
		"never runs an ignored command-backed stored key during refresh",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "pi-credential-isolation-"));
			const marker = join(dir, "resolved");
			try {
				// Resolving this key would run the standalone account's secret-manager command.
				const credentials = AuthStorage.inMemory({
					"openai-codex": { type: "api_key", key: `!touch '${marker}' && echo standalone` },
				});
				const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
				runtime.registerProvider("openai-codex", { ignoreStoredCredentials: true, apiKey: "routing-placeholder" });
				expect((await runtime.refresh({ allowNetwork: false, providers: ["openai-codex"] })).errors.size).toBe(0);
				await runtime.refresh({ allowNetwork: false });
				expect(existsSync(marker)).toBe(false);
				expect(runtime.getProviderAuthStatus("openai-codex")).toEqual({ configured: true, source: "fallback" });
				expect((await runtime.getAvailable("openai-codex")).length).toBeGreaterThan(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
