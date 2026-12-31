import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	createCounterCommand,
	createModelRegistryFixture,
	type ModelRegistryFixture,
	providerWithApiKey,
	requireModel,
	toShPath,
} from "./model-registry-test-utils.ts";

describe("ModelRegistry API key and request-time resolution", () => {
	let fixture: ModelRegistryFixture;

	beforeEach(() => {
		fixture = createModelRegistryFixture();
	});

	afterEach(() => {
		fixture.cleanup();
	});

	describe("command, env, escape, and literal syntax", () => {
		test.each([
			{ label: "stdout", apiKey: "!echo test-api-key-from-command", expected: "test-api-key-from-command" },
			{ label: "trimmed whitespace", apiKey: "!echo '  spaced-key  '", expected: "spaced-key" },
			{ label: "multiline stdout", apiKey: "!printf 'line1\\nline2'", expected: "line1\nline2" },
			{ label: "shell pipes", apiKey: "!echo 'hello world' | tr ' ' '-'", expected: "hello-world" },
			{ label: "command failure", apiKey: "!exit 1", expected: undefined },
			{ label: "nonexistent command", apiKey: "!nonexistent-command-12345", expected: undefined },
			{ label: "empty stdout", apiKey: "!printf ''", expected: undefined },
		])("resolves !command ($label)", async ({ apiKey, expected }) => {
			fixture.writeRawModelsJson({ "custom-provider": providerWithApiKey(apiKey) });
			const registry = await fixture.createRegistry();
			expect(await registry.getApiKeyForProvider("custom-provider")).toBe(expected);
		});

		const envResolutionCases: Array<{
			label: string;
			env: Record<string, string>;
			apiKey: string;
			expected: string;
		}> = [
			{
				label: "$ENV prefix",
				env: { TEST_API_KEY_12345: "env-api-key-value" },
				apiKey: "$TEST_API_KEY_12345",
				expected: "env-api-key-value",
			},
			{
				label: "braced env syntax",
				env: { TEST_BRACED_API_KEY_12345: "braced-env-api-key-value" },
				apiKey: ["$", "{TEST_BRACED_API_KEY_12345}"].join(""),
				expected: "braced-env-api-key-value",
			},
			{
				label: "interpolated braced env refs",
				env: { TEST_PART_A_12345: "left", TEST_PART_B_12345: "right" },
				apiKey: ["$", "{TEST_PART_A_12345}_$", "{TEST_PART_B_12345}"].join(""),
				expected: "left_right",
			},
			{
				label: "$$ escaped leading dollar",
				env: { TEST_API_KEY_12345: "env-api-key-value" },
				apiKey: "$$TEST_API_KEY_12345",
				expected: "$TEST_API_KEY_12345",
			},
			{
				label: "$! escaped leading bang with later env ref",
				env: { TEST_API_KEY_12345: "env-api-key-value" },
				apiKey: "$!literal-$TEST_API_KEY_12345",
				expected: "!literal-env-api-key-value",
			},
			{
				label: "plain literal matching an env var name",
				env: { TEST_API_KEY_12345: "env-api-key-value" },
				apiKey: "TEST_API_KEY_12345",
				expected: "TEST_API_KEY_12345",
			},
			{
				label: "plain literal not in env",
				env: {},
				apiKey: "literal_api_key_value",
				expected: "literal_api_key_value",
			},
		];

		test.each(envResolutionCases)("resolves $label", async ({ env, apiKey, expected }) => {
			for (const [k, v] of Object.entries(env)) {
				vi.stubEnv(k, v);
			}
			fixture.writeRawModelsJson({ "custom-provider": providerWithApiKey(apiKey) });
			const registry = await fixture.createRegistry();
			expect(await registry.getApiKeyForProvider("custom-provider")).toBe(expected);
		});
	});

	describe("request-time resolution", () => {
		test("keeps timers running during fresh command resolution on every lookup", async () => {
			const token = join(fixture.tempDir, "token");
			fixture.writeRawModelsJson({
				"custom-provider": providerWithApiKey(`!sh -c 'sleep 0.1; cat "${toShPath(token)}"'`),
			});
			const registry = await fixture.createRegistry();
			for (const key of ["first", "rotated"]) {
				writeFileSync(token, key);
				let ticked = false;
				const timer = setTimeout(() => {
					ticked = true;
				}, 20);
				try {
					expect(await registry.getApiKeyForProvider("custom-provider")).toBe(key);
					expect(ticked).toBe(true);
				} finally {
					clearTimeout(timer);
				}
			}
		});

		test("executes commands on every lookup, across registry instances, and retries failures", async () => {
			const okCounter = createCounterCommand(fixture.tempDir, "ok-counter");
			const failCounter = createCounterCommand(fixture.tempDir, "fail-counter", { exitCode: 1 });
			fixture.writeRawModelsJson({
				"provider-a": providerWithApiKey(okCounter.command),
				"provider-b": providerWithApiKey("!echo key-b"),
				"failing-provider": providerWithApiKey(failCounter.command),
			});

			const registry1 = await fixture.createRegistry();
			await registry1.getApiKeyForProvider("provider-a");
			await registry1.getApiKeyForProvider("provider-a");
			expect(await registry1.getApiKeyForProvider("provider-b")).toBe("key-b");
			expect(await registry1.getApiKeyForProvider("failing-provider")).toBeUndefined();
			expect(await registry1.getApiKeyForProvider("failing-provider")).toBeUndefined();

			const registry2 = await fixture.createRegistry();
			await registry2.getApiKeyForProvider("provider-a");

			expect(okCounter.readCount()).toBe(3);
			expect(failCounter.readCount()).toBe(2);
		});

		test("provider auth status reports env, interpolated env, literal, missing env, and unexecuted command sources", async () => {
			vi.stubEnv("TEST_STATUS_SINGLE", "status-test-key");
			vi.stubEnv("TEST_STATUS_A", "left");
			vi.stubEnv("TEST_STATUS_B", "right");
			const cmdCounter = createCounterCommand(fixture.tempDir, "status-counter");

			fixture.writeRawModelsJson({
				"env-single": providerWithApiKey("$TEST_STATUS_SINGLE"),
				"env-interpolated": providerWithApiKey(["$", "{TEST_STATUS_A}_$", "{TEST_STATUS_B}"].join("")),
				"literal-key": providerWithApiKey("literal_api_key_value"),
				"missing-env": providerWithApiKey("$TEST_STATUS_MISSING_UNSET"),
				"command-key": providerWithApiKey(cmdCounter.command),
			});

			const registry = await fixture.createRegistry();

			expect(registry.getProviderAuthStatus("env-single")).toEqual({
				configured: true,
				source: "environment",
				label: "TEST_STATUS_SINGLE",
			});
			expect(registry.getProviderAuthStatus("env-interpolated")).toEqual({
				configured: true,
				source: "environment",
				label: "TEST_STATUS_A, TEST_STATUS_B",
			});
			expect(registry.getProviderAuthStatus("literal-key")).toEqual({
				configured: true,
				source: "models_json_key",
			});
			expect(registry.getProviderAuthStatus("missing-env")).toEqual({ configured: false });
			expect(registry.getAvailable().some((m) => m.provider === "missing-env")).toBe(false);
			expect(registry.getProviderAuthStatus("command-key")).toEqual({
				configured: true,
				source: "models_json_command",
			});
			expect(registry.getAvailable().some((m) => m.provider === "command-key")).toBe(true);
			expect(cmdCounter.readCount()).toBe(0);
		});

		test("environment variables are not cached across lookups", async () => {
			vi.stubEnv("TEST_API_KEY_UNCACHED", "first-value");
			fixture.writeRawModelsJson({ "custom-provider": providerWithApiKey("$TEST_API_KEY_UNCACHED") });

			const registry = await fixture.createRegistry();
			expect(await registry.getApiKeyForProvider("custom-provider")).toBe("first-value");

			vi.stubEnv("TEST_API_KEY_UNCACHED", "second-value");
			expect(await registry.getApiKeyForProvider("custom-provider")).toBe("second-value");
		});

		test("getAvailable filters GitHub Copilot OAuth models to account picker availability", async () => {
			const copilotModel = getBuiltinModels("github-copilot").at(0);
			if (copilotModel === undefined) {
				throw new Error("Expected at least one GitHub Copilot model");
			}

			await fixture.authStorage.modify("github-copilot", async () => ({
				type: "oauth",
				refresh: "github-access-token",
				access: "tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com;",
				expires: Date.now() + 60_000,
				availableModelIds: [copilotModel.id],
			}));

			const registry = await fixture.createRegistry();
			expect(
				registry
					.getAvailable()
					.filter((m) => m.provider === "github-copilot")
					.map((m) => m.id),
			).toEqual([copilotModel.id]);
		});

		test("getApiKeyAndHeaders resolves authHeader once per request and picks up rotated tokens", async () => {
			const counter = createCounterCommand(fixture.tempDir, "auth-counter", {
				output: "token",
				includeCountInOutput: true,
			});
			fixture.writeRawModelsJson({
				"custom-provider": { ...providerWithApiKey(counter.command), authHeader: true },
			});

			const registry = await fixture.createRegistry();
			const model = requireModel(registry, "custom-provider", "test-model");

			expect(await registry.getApiKeyAndHeaders(model)).toEqual({
				ok: true,
				apiKey: "token-1",
				headers: { Authorization: "Bearer token-1" },
			});
			expect(counter.readCount()).toBe(1);

			expect(await registry.getApiKeyAndHeaders(model)).toEqual({
				ok: true,
				apiKey: "token-2",
				headers: { Authorization: "Bearer token-2" },
			});
			expect(counter.readCount()).toBe(2);
		});

		test("stored credentials bypass lower-priority configured auth commands", async () => {
			const counter = createCounterCommand(fixture.tempDir, "fallback-counter", { output: "fallback-key" });
			fixture.writeRawModelsJson({ "custom-provider": providerWithApiKey(counter.command) });
			await fixture.authStorage.modify("custom-provider", async () => ({ type: "api_key", key: "stored-key" }));

			const registry = await fixture.createRegistry();
			const auth = await registry.getApiKeyAndHeaders(requireModel(registry, "custom-provider", "test-model"));

			expect(auth).toMatchObject({ ok: true, apiKey: "stored-key" });
			expect(counter.readCount()).toBe(0);
		});

		test("getApiKeyAndHeaders reports missing-key and failed-command authHeader errors", async () => {
			fixture.writeRawModelsJson({
				"missing-provider": {
					baseUrl: "https://example.test/v1",
					api: "openai-completions",
					authHeader: true,
					models: [{ id: "test-model" }],
				},
				"failing-provider": {
					...providerWithApiKey("!exit 1"),
					authHeader: true,
				},
			});

			const registry = await fixture.createRegistry();
			expect(await registry.getApiKeyAndHeaders(requireModel(registry, "missing-provider", "test-model"))).toEqual({
				ok: false,
				error: 'No API key found for "missing-provider"',
			});

			const failed = await registry.getApiKeyAndHeaders(requireModel(registry, "failing-provider", "test-model"));
			expect(failed.ok).toBe(false);
			expect(failed.ok ? "" : failed.error).toContain('Failed to resolve API key for provider "failing-provider"');
		});
	});
});
