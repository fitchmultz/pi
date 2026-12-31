import { afterEach, describe, expect, it, vi } from "vitest";
import { findEnvKeys, getEnvApiKey } from "../src/env-api-keys.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("environment API keys", () => {
	it("keeps an empty scoped Vertex path separate from ambient file detection (PIF-362)", () => {
		// Only existence is checked. Use this file as the ambient path and exclude any real home directory.
		vi.stubEnv("HOME", import.meta.filename);
		vi.stubEnv("USERPROFILE", import.meta.filename);
		vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", import.meta.filename);
		vi.stubEnv("GOOGLE_CLOUD_API_KEY", undefined);
		const env = { GOOGLE_CLOUD_PROJECT: "project", GOOGLE_CLOUD_LOCATION: "us-central1" };
		expect(getEnvApiKey("google-vertex", env)).toBe("<authenticated>");
		expect(getEnvApiKey("google-vertex", { ...env, GOOGLE_APPLICATION_CREDENTIALS: "" })).toBeUndefined();
		expect(getEnvApiKey("google-vertex", env)).toBe("<authenticated>");
	});

	it("does not treat generic GitHub tokens as GitHub Copilot credentials", () => {
		vi.stubEnv("COPILOT_GITHUB_TOKEN", undefined);
		vi.stubEnv("GH_TOKEN", "gh-token");
		vi.stubEnv("GITHUB_TOKEN", "github-token");

		expect(findEnvKeys("github-copilot")).toBeUndefined();
		expect(getEnvApiKey("github-copilot")).toBeUndefined();
	});

	it("resolves GitHub Copilot credentials from COPILOT_GITHUB_TOKEN", () => {
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "copilot-token");
		vi.stubEnv("GH_TOKEN", "gh-token");
		vi.stubEnv("GITHUB_TOKEN", "github-token");

		expect(findEnvKeys("github-copilot")).toEqual(["COPILOT_GITHUB_TOKEN"]);
		expect(getEnvApiKey("github-copilot")).toBe("copilot-token");
	});

	it("resolves ZAI China Coding Plan credentials from ZAI_CODING_CN_API_KEY", () => {
		vi.stubEnv("ZAI_CODING_CN_API_KEY", "zai-coding-cn-token");

		expect(findEnvKeys("zai-coding-cn")).toEqual(["ZAI_CODING_CN_API_KEY"]);
		expect(getEnvApiKey("zai-coding-cn")).toBe("zai-coding-cn-token");
	});

	it("reports ANTHROPIC_AUTH_TOKEN but preserves OAuth token API key lookup", () => {
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "auth-token");
		vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "oauth-token");
		vi.stubEnv("ANTHROPIC_API_KEY", "api-key");

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]);
		expect(getEnvApiKey("anthropic")).toBe("oauth-token");
	});

	it("does not return ANTHROPIC_AUTH_TOKEN as an API key", () => {
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "auth-token");
		vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", undefined);
		vi.stubEnv("ANTHROPIC_API_KEY", undefined);

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
		expect(getEnvApiKey("anthropic")).toBeUndefined();
	});

	it("preserves ANTHROPIC_OAUTH_TOKEN as an API key", () => {
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
		vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "oauth-token");
		vi.stubEnv("ANTHROPIC_API_KEY", undefined);

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_OAUTH_TOKEN"]);
		expect(getEnvApiKey("anthropic")).toBe("oauth-token");
	});

	it("falls back to ANTHROPIC_API_KEY for API key lookup", () => {
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
		vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", undefined);
		vi.stubEnv("ANTHROPIC_API_KEY", "api-key");

		expect(getEnvApiKey("anthropic")).toBe("api-key");
	});
});
