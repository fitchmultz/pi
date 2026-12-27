import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { applyProviderRegistrations } from "../src/core/extensions/provider-registrations.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { clearConfigValueCache } from "../src/core/resolve-config-value.ts";

const dirs: string[] = [];

afterEach(() => {
	clearConfigValueCache();
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { force: true, recursive: true });
	}
});

function gatedCommand() {
	const dir = mkdtempSync(join(tmpdir(), "pi-startup-auth-"));
	dirs.push(dir);
	const started = join(dir, "started");
	const release = join(dir, "release");
	const command = `!echo started >> '${started}'; while test -d '${dir}' && ! test -f '${release}'; do sleep 0.01; done; printf command-key`;
	return {
		credentials: AuthStorage.inMemory({
			openai: { type: "api_key", key: "openai-key" },
			google: { type: "api_key", key: command },
		}),
		started: () => vi.waitFor(() => expect(existsSync(started)).toBe(true)),
		release: () => writeFileSync(release, ""),
		runs: () => readFileSync(started, "utf8").trim().split("\n"),
	};
}

it("leaves an unconfigured provider's catalog unloaded when publishing availability", async () => {
	vi.stubEnv("OPENAI_API_KEY", undefined);
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	try {
		const openaiProvider = runtime.getProvider("openai");
		if (!openaiProvider) {
			throw new Error("Expected openai provider");
		}
		const catalog = vi.spyOn(openaiProvider, "getModels");
		await runtime.getAvailable();
		expect(catalog).not.toHaveBeenCalled();
		await runtime.setRuntimeApiKey("openai", "test-key");
		expect(runtime.getAvailableSnapshot().some((model) => model.provider === "openai")).toBe(true);
	} finally {
		await runtime.dispose();
	}
});

it("starts the selected provider before an unrelated command finishes, then joins it for catalog and auth reads", async () => {
	const gate = gatedCommand();
	const runtime = await ModelRuntime.create({
		startupProvider: "openai",
		credentials: gate.credentials,
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
	});
	await gate.started();
	expect(runtime.hasConfiguredAuth("openai")).toBe(true);
	expect((await runtime.getAuth("openai"))?.auth.apiKey).toBe("openai-key");
	const all = runtime.getAvailable();
	const scoped = runtime.getAvailable("google");
	const key = runtime.getAuth("google");
	const controller = new AbortController();
	const cancelled = runtime.getAvailable("google", { signal: controller.signal });
	const background = runtime.waitForStartup(undefined, controller.signal);
	controller.abort();
	await expect(cancelled).rejects.toBe(controller.signal.reason);
	await expect(background).rejects.toBe(controller.signal.reason);
	gate.release();
	expect((await key)?.auth.apiKey).toBe("command-key");
	expect((await scoped).length).toBeGreaterThan(0);
	expect((await all).filter((model) => model.provider === "google")).toEqual(await scoped);
	expect(runtime.getProviderAuthStatus("google")).toEqual({ configured: true, source: "stored" });
	expect(gate.runs()).toHaveLength(1);
});

it("drains both startup passes when extension registration supersedes a pending command", async () => {
	const gate = gatedCommand();
	const firstList = Promise.withResolvers<undefined>();
	const list = gate.credentials.list.bind(gate.credentials);
	vi.spyOn(gate.credentials, "list").mockImplementationOnce(async (options) => {
		const entries = await list(options);
		await firstList.promise;
		return entries;
	});
	const runtime = await ModelRuntime.create({
		startupProvider: "openai",
		credentials: gate.credentials,
		modelsPath: null,
	});
	await gate.started();
	const extensions = createExtensionRuntime();
	extensions.pendingProviderRegistrations.push({
		extensionPath: "replacement.ts",
		name: "google",
		config: { ignoreStoredCredentials: true, apiKey: "extension-key" },
	});
	const errors = await applyProviderRegistrations(extensions, runtime, undefined, {
		refresh: "always",
		startupProvider: "openai",
	});
	expect(errors).toEqual([]);
	const settled = vi.fn<() => void>();
	const ready = runtime.waitForStartup().then(settled);
	try {
		expect((await runtime.getAuth("google"))?.auth.apiKey).toBe("extension-key");
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		expect(settled).not.toHaveBeenCalled();
	} finally {
		gate.release();
		firstList.resolve(undefined);
		await ready;
	}
	expect((await runtime.getAuth("google"))?.auth.apiKey).toBe("extension-key");
	expect(runtime.getProviderAuthStatus("google")).toEqual({ configured: true, source: "fallback" });
});

it("uses the latest provider owner if a runtime key supersedes a pending command", async () => {
	const gate = gatedCommand();
	const runtime = await ModelRuntime.create({
		startupProvider: "openai",
		credentials: gate.credentials,
		modelsPath: null,
	});
	await gate.started();
	const auth = runtime.getAuth("google");
	await runtime.setRuntimeApiKey("google", "runtime-key");
	expect((await auth)?.auth.apiKey).toBe("runtime-key");
	gate.release();
	await runtime.waitForStartup();
	expect(runtime.getProviderAuthStatus("google")).toEqual({ configured: true, source: "runtime" });
});

it("checks the selected provider's own command immediately and retains failed command status", async () => {
	const runtime = await ModelRuntime.create({
		startupProvider: "google",
		modelsPath: null,
		credentials: AuthStorage.inMemory({
			google: { type: "api_key", key: "!printf google-key" },
			openai: { type: "api_key", key: "!exit 1" },
		}),
	});
	expect(runtime.hasConfiguredAuth("google")).toBe(true);
	await runtime.waitForStartup();
	expect(runtime.getProviderAuthStatus("openai")).toEqual({ configured: false, source: "stored" });
	expect(runtime.getAvailableSnapshot().some((model) => model.provider === "openai")).toBe(false);
});
