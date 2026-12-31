import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import {
	createExtensionRuntime,
	discoverAndLoadExtensions,
	loadExtensionFromFactory,
	loadExtensions,
} from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionAPI, MarkdownMessageType } from "../src/core/extensions/types.ts";
import { KeybindingsManager, type KeyId } from "../src/core/keybindings.ts";
import {
	createExtensionRunnerFixture,
	type ExtensionRunnerFixture,
	extensionActions,
	extensionContextActions,
	providerModelConfig,
} from "./extensions-runner-test-utils.ts";

describe("ExtensionRunner registration and collection", () => {
	let fixture: ExtensionRunnerFixture;
	const defaultKeybindings = new KeybindingsManager().getEffectiveConfig();
	const pasteImageBinding = defaultKeybindings["app.clipboard.pasteImage"];
	const pasteImageKey: KeyId = Array.isArray(pasteImageBinding)
		? (pasteImageBinding[0] ?? "ctrl+v")
		: (pasteImageBinding ?? "ctrl+v");

	beforeEach(async () => {
		fixture = await createExtensionRunnerFixture();
	});

	afterEach(() => {
		fixture.cleanup();
	});

	describe("shortcut conflicts", () => {
		it.each([
			{
				label: "blocks built-in reserved shortcut",
				key: "ctrl+c" as KeyId,
				keybindings: defaultKeybindings,
				warning: "conflicts with built-in",
				registered: false,
			},
			{
				label: "allows freed default key when reserved action is rebound",
				key: "ctrl+p" as KeyId,
				keybindings: { ...defaultKeybindings, "app.model.cycleForward": "ctrl+n" as KeyId },
				warning: undefined,
				registered: true,
			},
			{
				label: "warns but allows non-reserved built-in shortcut",
				key: pasteImageKey,
				keybindings: defaultKeybindings,
				warning: "built-in shortcut for app.clipboard.pasteImage",
				registered: true,
			},
			{
				label: "blocks rebound reserved action key",
				key: "ctrl+x" as KeyId,
				keybindings: { ...defaultKeybindings, "app.interrupt": "ctrl+x" as KeyId },
				warning: "conflicts with built-in",
				registered: false,
			},
			{
				label: "blocks key shared between reserved and non-reserved actions",
				key: "ctrl+p" as KeyId,
				keybindings: defaultKeybindings,
				warning: "conflicts with built-in",
				registered: false,
			},
			{
				label: "blocks multi-key reserved action",
				key: "ctrl+y" as KeyId,
				keybindings: { ...defaultKeybindings, "app.clear": ["ctrl+x", "ctrl+y"] as KeyId[] },
				warning: "conflicts with built-in",
				registered: false,
			},
			{
				label: "warns but allows multi-key non-reserved action",
				key: "ctrl+y" as KeyId,
				keybindings: { ...defaultKeybindings, "app.clipboard.pasteImage": ["ctrl+x", "ctrl+y"] as KeyId[] },
				warning: "built-in shortcut for app.clipboard.pasteImage",
				registered: true,
			},
		])("$label", async ({ key, keybindings, warning, registered }) => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			const { runner } = await fixture.createRunner([
				(pi) => pi.registerShortcut(key, { description: "test", handler: async () => {} }),
			]);
			const shortcuts = runner.getShortcuts(keybindings);

			expect(shortcuts.has(key)).toBe(registered);
			if (warning === undefined) {
				expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("conflicts with built-in"));
			} else {
				expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(warning));
			}
		});

		it("warns when two extensions register the same shortcut and keeps the last one", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			const { runner } = await fixture.createRunner([
				(pi) => pi.registerShortcut("ctrl+shift+x", { description: "First", handler: async () => {} }),
				(pi) => pi.registerShortcut("ctrl+shift+x", { description: "Second", handler: async () => {} }),
			]);

			const shortcuts = runner.getShortcuts(defaultKeybindings);
			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("shortcut conflict"));
			expect(shortcuts.has("ctrl+shift+x")).toBe(true);
		});
	});

	describe("tool collection", () => {
		it("collects tools from multiple extensions and keeps the first on duplicate names", async () => {
			const makeTool = (name: string, description: string) => ({
				name,
				label: name,
				description,
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
			});
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.registerTool(makeTool("tool_a", "a"));
					pi.registerTool(makeTool("shared", "first"));
				},
				(pi) => {
					pi.registerTool(makeTool("tool_b", "b"));
					pi.registerTool(makeTool("shared", "second"));
				},
			]);

			const tools = runner.getAllRegisteredTools();
			expect(tools.map((t) => t.definition.name).sort()).toEqual(["shared", "tool_a", "tool_b"]);
			expect(tools.find((t) => t.definition.name === "shared")?.definition.description).toBe("first");
		});

		// Regression test for #9300.
		it("rejects extension tools without a parameter schema", async () => {
			const extensionPath = path.join(fixture.extensionsDir, "missing-parameters.js");
			fs.writeFileSync(
				extensionPath,
				`export default function(pi) {
	pi.registerTool({
		name: "noop",
		label: "No-op",
		description: "Do nothing",
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	});
}`,
			);

			const result = await loadExtensions([extensionPath], fixture.tempDir);
			expect(result.extensions).toHaveLength(0);
			expect(result.errors).toEqual([
				{
					path: extensionPath,
					error: `Failed to load extension: Tool "noop" registered by extension "${extensionPath}" must define an object parameter schema.`,
				},
			]);
		});
	});

	describe("command collection", () => {
		it("collects commands, looks them up by invocation name, and suffixes duplicates in insertion order", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.registerCommand("cmd-a", { description: "A", handler: async () => {} });
					pi.registerCommand("shared-cmd", { description: "First", handler: async () => {} });
				},
				(pi) => {
					pi.registerCommand("cmd-b", { description: "B", handler: async () => {} });
					pi.registerCommand("shared-cmd", { description: "Second", handler: async () => {} });
				},
			]);

			const commands = runner.getRegisteredCommands();
			expect(commands.map((c) => c.invocationName)).toEqual(["cmd-a", "shared-cmd:1", "cmd-b", "shared-cmd:2"]);
			expect(runner.getCommandDiagnostics()).toEqual([]);
			expect(runner.getCommand("cmd-a")).toMatchObject({ name: "cmd-a", invocationName: "cmd-a", description: "A" });
			expect(runner.getCommand("shared-cmd:1")?.description).toBe("First");
			expect(runner.getCommand("shared-cmd:2")?.description).toBe("Second");
			expect(runner.getCommand("not-exists")).toBeUndefined();
		});
	});

	describe("renderers and transformers", () => {
		it("runs Markdown transformers in load order only on matching message types", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => pi.registerMarkdownTransformer((markdown) => `${markdown} default`),
				(pi) =>
					pi.registerMarkdownTransformer((markdown) => `${markdown} opt-in`, {
						messageTypes: ["assistant", "changelog"],
					}),
			]);

			const transformers = runner.getMarkdownTransformers();
			expect(transformers).toHaveLength(2);
			const apply = (messageType: MarkdownMessageType) =>
				transformers.reduce(
					(markdown, transformer) =>
						transformer(markdown, { messageType, isStreaming: false, availableWidth: 80 }),
					"text",
				);

			expect(apply("user")).toBe("text default");
			expect(apply("assistant-thinking")).toBe("text default");
			expect(apply("assistant")).toBe("text default opt-in");
			expect(apply("changelog")).toBe("text opt-in");
			expect(apply("custom")).toBe("text");
		});

		it("looks up message and entry renderers by type", async () => {
			const { runner } = await fixture.createRunner([
				(pi) => {
					pi.registerMessageRenderer("my-type", () => undefined);
					pi.registerEntryRenderer("my-entry", () => undefined);
				},
			]);

			expect(runner.getMessageRenderer("my-type")).toBeDefined();
			expect(runner.getMessageRenderer("not-exists")).toBeUndefined();
			expect(runner.getEntryRenderer("my-entry")).toBeDefined();
			expect(runner.getEntryRenderer("not-exists")).toBeUndefined();
		});

		// Issue #10285: the MCP extension renders calls to tools that are not registered.
		it("resolves tool renderers in extension load order, each able to defer to the next", async () => {
			const renderCall = () => ({ render: () => [], invalidate: () => {} });
			const { runner } = await fixture.createRunner([
				(pi) => pi.registerToolRenderer((toolName, next) => (toolName === "a" ? { renderCall } : next())),
				(pi) => pi.registerToolRenderer((_toolName, next) => next() ?? { renderShell: "self" }),
			]);

			expect(runner.resolveToolRenderers("a", () => undefined)).toEqual({ renderCall });
			expect(runner.resolveToolRenderers("b", () => undefined)).toEqual({ renderShell: "self" });
			expect(runner.resolveToolRenderers("b", () => ({ renderCall }))).toEqual({ renderCall });
		});
	});

	describe("flags", () => {
		it.each([true, undefined])("keeps the first duplicate flag's default (%s)", async (defaultValue) => {
			const { runner, runtime, extensions } = await fixture.createRunner([
				(pi) => pi.registerFlag("shared-flag", { description: "first", type: "boolean", default: defaultValue }),
				(pi) => pi.registerFlag("shared-flag", { description: "second", type: "string", default: "later" }),
			]);

			expect(runner.getFlags().get("shared-flag")?.description).toBe("first");
			expect(runtime.flagValues.get("shared-flag")).toBe(defaultValue);
			expect(extensions[1]?.flags.has("shared-flag")).toBe(false);
		});

		it("keeps the first definition when the owner repeats registration, and sets/resets flag values", async () => {
			let api!: ExtensionAPI;
			const { runner, runtime } = await fixture.createRunner([
				(pi) => {
					api = pi;
					pi.registerFlag("shared", { type: "boolean", default: false });
					pi.registerFlag("shared", { type: "string", default: "factory duplicate" });
				},
			]);

			expect(runner.getFlags().get("shared")).toMatchObject({ type: "boolean", default: false });
			runner.setFlagValue("shared", true);
			expect(runtime.flagValues.get("shared")).toBe(true);
			api.registerFlag("shared", { type: "string", default: "active duplicate" });
			expect(api.getFlag("shared")).toBe(true);
			expect(runner.getFlags().get("shared")).toMatchObject({ type: "boolean", default: false });
			api.resetFlag("shared");
			expect(api.getFlag("shared")).toBe(false);
		});

		it("discards a pending flag when another factory commits it first", async () => {
			const runtime = createExtensionRuntime();
			const eventBus = createEventBus();
			const finishFactory = Promise.withResolvers<void>();
			const pending = loadExtensionFromFactory(
				async (pi) => {
					pi.registerFlag("shared", { type: "string", default: "pending" });
					await finishFactory.promise;
					expect(pi.getFlag("shared")).toBeUndefined();
				},
				fixture.tempDir,
				eventBus,
				runtime,
			);
			const owner = await loadExtensionFromFactory(
				(pi) => pi.registerFlag("shared", { type: "boolean", default: true }),
				fixture.tempDir,
				eventBus,
				runtime,
			);
			finishFactory.resolve();
			const other = await pending;
			const runner = new ExtensionRunner(
				[other, owner],
				runtime,
				fixture.tempDir,
				fixture.sessionManager,
				fixture.modelRegistry,
			);

			expect(other.flags.has("shared")).toBe(false);
			expect(runner.getFlags().get("shared")).toMatchObject({ type: "boolean", default: true });
			expect(runner.getFlagValues().get("shared")).toBe(true);
		});

		it("rejects default values that do not match the flag type", async () => {
			fs.writeFileSync(
				path.join(fixture.extensionsDir, "bad-flag-default.ts"),
				`export default function(pi) { pi.registerFlag("safe-mode", { type: "boolean", default: "false" }); }`,
			);
			const result = await discoverAndLoadExtensions([], fixture.tempDir, fixture.tempDir);

			expect(result.extensions).toHaveLength(0);
			expect(result.errors[0]?.error).toContain(
				'Invalid default for flag "safe-mode": expected boolean, got string',
			);
			expect(result.runtime.flagValues.has("safe-mode")).toBe(false);
		});
	});

	describe("provider registration", () => {
		it("bindCore ignores invalid queued registrations and reports extension error", async () => {
			const runtime = createExtensionRuntime();
			runtime.registerProvider(
				"broken-provider",
				{
					streamSimple: () => {
						throw new Error("should not run");
					},
				},
				"/tmp/broken-extension.ts",
			);

			const runner = new ExtensionRunner(
				[],
				runtime,
				fixture.tempDir,
				fixture.sessionManager,
				fixture.modelRegistry,
			);
			const errors: string[] = [];
			runner.onError((error) => errors.push(`${error.extensionPath}: ${error.error}`));

			expect(() => runner.bindCore(extensionActions, extensionContextActions)).not.toThrow();
			expect(errors).toEqual([
				'/tmp/broken-extension.ts: Provider broken-provider: "api" is required when registering streamSimple.',
			]);
			await expect(fixture.modelRegistry.refresh()).resolves.toMatchObject({ aborted: false });
		});

		it("queues pre-bind registrations, clears on pre-bind unregister, and applies post-bind changes immediately", () => {
			const runtime = createExtensionRuntime();
			runtime.registerProvider("queued-provider", providerModelConfig);
			const firstModel = providerModelConfig.models?.[0];
			if (firstModel === undefined) {
				throw new Error("Expected providerModelConfig model");
			}
			runtime.registerProvider("queued-provider", {
				...providerModelConfig,
				models: [{ ...firstModel, id: "instant-model-2", name: "Instant Model 2" }],
			});
			expect(runtime.pendingProviderRegistrations).toHaveLength(2);
			runtime.unregisterProvider("queued-provider");
			expect(runtime.pendingProviderRegistrations).toHaveLength(0);

			const runner = new ExtensionRunner(
				[],
				runtime,
				fixture.tempDir,
				fixture.sessionManager,
				fixture.modelRegistry,
			);
			runner.bindCore(extensionActions, extensionContextActions);

			runtime.registerProvider("instant-provider", providerModelConfig);
			expect(runtime.pendingProviderRegistrations).toHaveLength(0);
			expect(fixture.modelRegistry.find("instant-provider", "instant-model")?.cost.tiers).toEqual([
				{ inputTokensAbove: 272000, input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2.5 },
			]);

			runtime.unregisterProvider("instant-provider");
			expect(fixture.modelRegistry.find("instant-provider", "instant-model")).toBeUndefined();
		});
	});
});
