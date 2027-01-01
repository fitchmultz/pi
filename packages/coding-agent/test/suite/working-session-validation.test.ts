import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../src/core/agent-session-services.ts";
import { DefaultResourceLoader, type ResourceLoader } from "../../src/core/resource-loader.ts";
import { type CreateAgentSessionOptions, createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager, type SettingsStorage } from "../../src/core/settings-manager.ts";
import {
	copyWorkingSession,
	openWorkingSession,
	parseWorkingSession,
	type WorkingSession,
	writeWorkingSession,
} from "../../src/core/working-session.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness } from "./harness.ts";
import { createHarnessPool, isRecord, readReflect } from "./working-session.test-support.ts";

function parseJsonObject(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

describe("Native working sessions: validation and boundaries", () => {
	const { harnesses, cleanup } = createHarnessPool();
	afterEach(cleanup);

	it.each([true, false])(
		"captures disabled builtins and restores before factories; saved policy=%s",
		async (disabled) => {
			const h = await createHarness();
			harnesses.push(h);
			let mcpFactories = 0;
			const factories = [
				{
					name: "mcp",
					builtin: true as const,
					hidden: true,
					factory: () => {
						mcpFactories++;
					},
				},
			];
			const settings = SettingsManager.inMemory({ extensions: ["builtin:mcp"] });
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager: settings,
				disabledBuiltinExtensions: ["mcp"],
				extensionFactories: factories,
			});
			await loader.reload();
			const initial = await createAgentSession({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				model: h.getModel(),
				modelRuntime: h.session.modelRuntime,
				settingsManager: settings,
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(h.tempDir),
			});
			const hold = await initial.session.acquireWorkingSession();
			await hold.release();
			await initial.session.dispose();
			expect(hold.state.launch?.disabledBuiltinExtensions).toEqual(["mcp"]);
			const saved = parseWorkingSession(JSON.stringify(hold.state));
			// Older v1 artifacts omit this field and must reset the loader's supplied policy.
			if (!disabled && saved.launch) {
				delete saved.launch.disabledBuiltinExtensions;
			}
			const services = await createAgentSessionServices({
				cwd: h.tempDir,
				workingSession: saved,
				modelRuntime: h.session.modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: factories,
					disabledBuiltinExtensions: disabled ? [] : ["mcp"],
				},
			});
			expect(mcpFactories).toBe(disabled ? 0 : 1);
			expect(services.resourceLoader.getExtensions().extensions.map(({ path }) => path)).toEqual(
				disabled ? [] : ["builtin:mcp"],
			);
			await services.resourceLoader.reload();
			expect(mcpFactories).toBe(disabled ? 0 : 2);
		},
	);

	it.each([
		{ field: "prompt", value: undefined },
		{ field: "prompt", value: 7 },
		{ field: "prompt", value: ["read", 7] },
		{ field: "runPrompt", value: 7 },
		{ field: "runPrompt", value: ["read", 7] },
		{ field: "disabledBuiltinExtensions", value: 7 },
		{ field: "disabledBuiltinExtensions", value: ["mcp", 7] },
		{ field: "defaultToolModifiers", value: undefined },
		{ field: "defaultToolModifiers", value: 7 },
		{ field: "defaultToolModifiers", value: ["+read", 7] },
		{ field: "defaultToolModifiers", value: ["read"] },
		{ field: "defaultToolModifiers", value: ["-r*"] },
		{ field: "activatedTools", value: undefined },
		{ field: "activatedTools", value: 7 },
		{ field: "activatedTools", value: ["read", 7] },
		{ field: "deactivatedTools", value: undefined },
		{ field: "deactivatedTools", value: 7 },
		{ field: "deactivatedTools", value: ["read", 7] },
	])("rejects malformed saved $field before factories: $value", async ({ field, value }) => {
		const h = await createHarness();
		harnesses.push(h);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		let malformedPatch: Record<string, unknown>;
		if (field === "disabledBuiltinExtensions") {
			malformedPatch = { launch: { ...hold.state.launch, disabledBuiltinExtensions: value } };
		} else if (field === "defaultToolModifiers" || field === "activatedTools" || field === "deactivatedTools") {
			malformedPatch = { [field]: value };
		} else {
			malformedPatch = { [field]: { ...hold.state.prompt, hiddenTools: value } };
		}
		const saved = { ...hold.state, ...malformedPatch };
		let factories = 0;
		const loader = new DefaultResourceLoader({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			extensionFactories: [
				() => {
					factories++;
				},
			],
		});
		const path = join(h.tempDir, "invalid-state.json");
		writeFileSync(path, JSON.stringify(saved));
		await expect(
			createAgentSession({
				workingSession: path,
				resourceLoader: loader,
				modelRuntime: h.session.modelRuntime,
			}).then(async ({ session }) => {
				await session.dispose();
				throw new Error("Malformed state admitted");
			}),
		).rejects.toThrow("Invalid native working session");
		await expect(
			createAgentSessionServices({
				cwd: h.tempDir,
				workingSession: path,
				modelRuntime: h.session.modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [
						() => {
							factories++;
						},
					],
				},
			}).then(() => {
				throw new Error("Malformed state admitted");
			}),
		).rejects.toThrow("Invalid native working session");
		expect(factories).toBe(0);
	});

	// The rejections above match only the leading text. These pin the field path printed on restart and restore.
	it.each([
		["entries[1].message.content[0].type", "citation"],
		["entries[1].message.content[1].arguments", []],
		["entries[0].message.timestamp", "1"],
		["entries[1].parentId", "missing"],
		["steering[0].role", ""],
		["header.version", 2],
		["boundary", ["settled"]],
		["steeringMode", ["all"]],
		["followUpMode", ["all"]],
		["thinkingLevel", "extreme"],
		["thinkingLevel", ["high"]],
		["launch.themes", [7]],
		["prompt.toolSnippets.read", 7],
	])("names the field that fails validation: %s", async (path, value) => {
		const h = await createHarness();
		harnesses.push(h);
		h.sessionManager.appendMessage({ role: "user", content: "question", timestamp: 1 });
		h.sessionManager.appendMessage(fauxAssistantMessage([fauxText("answer"), fauxToolCall("read", {})]));
		h.session.agent.steer({ role: "user", content: "queued", timestamp: 2 });
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const saved = parseJsonObject(JSON.stringify(hold.state));
		expect(parseWorkingSession(JSON.stringify(saved))).toEqual(saved);
		const keys = path.match(/[^.[\]]+/g) ?? [];
		expect(keys.length).toBeGreaterThan(0);
		let parent: Record<string, unknown> = saved;
		for (const key of keys.slice(0, -1)) {
			const next = parent[key];
			if (!isRecord(next)) {
				throw new Error(`Expected container at ${key}`);
			}
			parent = next;
		}
		const leafKey = keys.at(-1);
		if (leafKey === undefined) {
			throw new Error(`Missing leaf key for ${path}`);
		}
		parent[leafKey] = value;
		expect(() => parseWorkingSession(JSON.stringify(saved))).toThrow(
			new Error(`Invalid native working session at ${path}`),
		);
	});

	it("rejects non-string thinking levels on the model and scoped models", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const saved = parseJsonObject(JSON.stringify(hold.state));
		saved.model = { provider: "test", id: "model", thinkingLevel: ["high"] };
		expect(() => parseWorkingSession(JSON.stringify(saved))).toThrow(
			new Error("Invalid native working session at model.thinkingLevel"),
		);
		saved.model = { provider: "test", id: "model" };
		saved.scopedModels = [{ provider: "test", id: "model", thinkingLevel: ["high"] }];
		expect(() => parseWorkingSession(JSON.stringify(saved))).toThrow(
			new Error("Invalid native working session at scopedModels[0].thinkingLevel"),
		);
	});

	it.each(["system.txt", "Literal base instruction"])(
		"preserves normal SDK prompt origins across process cwd changes: %s",
		async (systemPrompt) => {
			const h = await createHarness();
			harnesses.push(h);
			const originalCwd = process.cwd();
			const otherCwd = join(h.tempDir, "other");
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(otherCwd);
			mkdirSync(agentDir);
			for (const dir of [h.tempDir, otherCwd]) {
				for (const file of ["system.txt", "append.txt", "tail.txt"]) {
					writeFileSync(join(dir, file), `${dir === h.tempDir ? "Original" : "Wrong"} ${file}`);
				}
			}
			const extension = join(h.tempDir, "rebuild.ts");
			writeFileSync(
				extension,
				`export default function(pi) {
					pi.registerCommand("rebuild", {handler: async () => pi.registerTool({
						name: "reconnected", label: "Reconnected", description: "Native registration",
						parameters: {type: "object", properties: {}},
						execute: async () => ({content: [], details: {}})
					})});
				}`,
			);
			const appendSystemPrompt = ["Literal before", "append.txt", "Literal middle", "tail.txt", "Literal after"];
			try {
				process.chdir(h.tempDir);
				const loader = new DefaultResourceLoader({
					cwd: h.tempDir,
					agentDir,
					settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
					additionalExtensionPaths: [extension],
					noSkills: true,
					noContextFiles: true,
					systemPrompt,
					appendSystemPrompt,
				});
				await loader.reload();
				const initial = await createAgentSession({
					cwd: h.tempDir,
					agentDir,
					model: h.getModel(),
					modelRuntime: h.session.modelRuntime,
					resourceLoader: loader,
					sessionManager: SessionManager.inMemory(h.tempDir),
				});
				const hold = await initial.session.acquireWorkingSession();
				await hold.release();
				await initial.session.dispose();
				process.chdir(otherCwd);
				const restored = await createAgentSession({
					workingSession: hold.state,
					modelRuntime: h.session.modelRuntime,
				});
				try {
					const expectedBase = systemPrompt === "system.txt" ? "Original system.txt" : systemPrompt;
					expect(restored.session.systemPrompt).toContain(expectedBase);
					await restored.session.prompt("/rebuild");
					expect(restored.session.getAllTools().map(({ name }) => name)).toContain("reconnected");
					expect(restored.session.systemPrompt).toContain(expectedBase);
					expect(restored.session.systemPrompt).toContain(
						"Literal before\n\nOriginal append.txt\n\nLiteral middle\n\nOriginal tail.txt\n\nLiteral after",
					);
					expect(restored.session.systemPrompt).not.toContain("Wrong");
					await restored.session.reload();
					expect(restored.session.systemPrompt).toContain(expectedBase);
					expect(restored.session.systemPrompt).not.toContain("Wrong");
					expect(hold.state.launch?.systemPrompt).toBe(
						systemPrompt === "system.txt" ? join(realpathSync(h.tempDir), systemPrompt) : systemPrompt,
					);
					expect(hold.state.launch?.appendSystemPrompt).toEqual([
						"Literal before",
						join(realpathSync(h.tempDir), "append.txt"),
						"Literal middle",
						join(realpathSync(h.tempDir), "tail.txt"),
						"Literal after",
					]);
				} finally {
					await restored.session.dispose();
				}
			} finally {
				process.chdir(originalCwd);
			}
		},
	);

	it.each([false, true])(
		"restores settings before SDK discovery and factories; supplied loader=%s",
		async (supplied) => {
			const h = await createHarness();
			harnesses.push(h);
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(join(h.tempDir, ".pi"), { recursive: true });
			mkdirSync(agentDir);
			const extension = join(h.tempDir, "saved.ts");
			writeFileSync(
				extension,
				`export default function(pi) { pi.registerCommand("from-saved", {handler: async()=>{}}); }`,
			);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ shellCommandPrefix: "disk", cacheWarming: "idle" }),
			);
			writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "project" }));
			h.settingsManager.applyOverrides({
				shellCommandPrefix: "captured",
				extensions: [extension],
				cacheWarming: "off",
			});
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const saved = {
				...hold.state,
				launch: {
					agentDir,
					extensions: [],
					skills: [],
					prompts: [],
					themes: [],
					trustProject: false,
					offline: true,
				},
			};
			const settingsManager = SettingsManager.create(h.tempDir, agentDir);
			let factoryPrefix: string | undefined;
			let factoryOffline: string | undefined;
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir,
				settingsManager,
				extensionFactories: [
					() => {
						factoryPrefix = settingsManager.getShellCommandPrefix();
						factoryOffline = process.env.PI_OFFLINE;
					},
				],
			});
			const oldOffline = process.env.PI_OFFLINE;
			try {
				const { session } = await createAgentSession({
					workingSession: saved,
					modelRuntime: h.session.modelRuntime,
					settingsManager,
					resourceLoader: supplied ? loader : undefined,
				});
				try {
					expect(session.settingsManager.getShellCommandPrefix()).toBe("captured");
					expect(session.settingsManager.isProjectTrusted()).toBe(false);
					expect(session.extensionRunner.getRegisteredCommands().map((command) => command.name)).toContain(
						"from-saved",
					);
					expect(supplied ? { factoryPrefix, factoryOffline } : {}).toEqual(
						supplied ? { factoryPrefix: "captured", factoryOffline: "1" } : {},
					);
					session.settingsManager.setTheme("light");
					await session.settingsManager.flush();
					expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toMatchObject({
						shellCommandPrefix: "disk",
						theme: "light",
					});
					await session.reload();
					expect(session.settingsManager.getShellCommandPrefix()).toBe("disk");
				} finally {
					await session.dispose();
				}
			} finally {
				if (oldOffline === undefined) {
					delete process.env.PI_OFFLINE;
				} else {
					process.env.PI_OFFLINE = oldOffline;
				}
			}
		},
	);

	it.each(
		(["matching", "conversation", "settings", "resources"] as const).flatMap((change) =>
			[false, true].map((policyOnly) => ({ change, policyOnly })),
		),
	)(
		"restores scoped settings before factories and reuses only matching preparation: $change, policyOnly=$policyOnly",
		async ({ change, policyOnly }) => {
			const h = await createHarness();
			harnesses.push(h);
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(agentDir);
			mkdirSync(join(h.tempDir, ".pi"));
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off", compactView: "hybrid" }));
			writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ extensions: ["../relative.ts"] }));
			writeFileSync(
				join(h.tempDir, "relative.ts"),
				`export default function(pi) { pi.registerCommand("relative-owner", {handler: async()=>{}}); }`,
			);
			const initial = await createAgentSession({
				cwd: h.tempDir,
				agentDir,
				model: h.getModel(),
				modelRuntime: h.session.modelRuntime,
			});
			initial.session.settingsManager.applyOverrides({ shellCommandPrefix: "captured factory input" });
			const hold = await initial.session.acquireWorkingSession({ entries: "inline" });
			expect(hold.state.launch?.agentDir).toBe(agentDir);
			await hold.release();
			await initial.session.dispose();
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "idle", compactView: false }));
			writeFileSync(join(h.tempDir, ".pi", "settings.json"), "{}");
			const observed: Array<string | undefined> = [];
			const manager = SettingsManager.create(h.tempDir, agentDir);
			if (policyOnly) {
				if (hold.state.launch) {
					delete hold.state.launch.trustProject;
				}
				manager.restoreWorkingSession(hold.state.settings, hold.state.settingsLayers);
			}
			const services = await createAgentSessionServices({
				cwd: h.tempDir,
				agentDir,
				workingSession: policyOnly ? undefined : hold.state,
				resourceLoaderReloadOptions: policyOnly
					? {
							resolveProjectTrust: async () => {
								throw new Error("Saved policy must not invoke project trust discovery");
							},
							workingSessionPolicy: {
								cwd: hold.state.cwd,
								launch: hold.state.launch,
								settings: hold.state.settings,
								settingsLayers: hold.state.settingsLayers,
								flags: hold.state.flags,
							},
						}
					: undefined,
				settingsManager: manager,
				modelRuntime: h.session.modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [
						() => {
							observed.push(manager.getShellCommandPrefix());
						},
					],
				},
			});
			let saved: WorkingSession = hold.state;
			if (change === "conversation") {
				const conversation = openWorkingSession(hold.state);
				conversation.appendCustomEntry("accepted history update", { kept: true });
				saved = {
					...hold.state,
					entries: conversation.getEntries(),
					leafId: conversation.getLeafId(),
					steering: [
						{ role: "user" as const, content: "new accepted queue", origin: { kind: "human" }, timestamp: 1 },
					],
					steeringText: ["new accepted queue"],
				};
			} else if (change === "settings") {
				saved = {
					...hold.state,
					settings: { ...hold.state.settings, shellCommandPrefix: "changed factory input" },
				};
			} else if (change === "resources") {
				if (!hold.state.launch) {
					throw new Error("Expected saved launch state");
				}
				saved = {
					...hold.state,
					launch: { ...hold.state.launch, noContextFiles: true },
				};
			}
			const { session } = await createAgentSessionFromServices({
				services,
				sessionManager: openWorkingSession(saved),
				workingSession: saved,
			});
			try {
				const expectedObserved: Record<typeof change, string[]> = {
					matching: ["captured factory input"],
					conversation: ["captured factory input"],
					settings: ["captured factory input", "changed factory input"],
					resources: ["captured factory input", "captured factory input"],
				};
				expect(observed).toEqual(expectedObserved[change]);
				expect(manager.getCacheWarmingMode()).toBe("off");
				expect(manager.getCompactView()).toBe("hybrid");
				expect(session.extensionRunner.getRegisteredCommands().map((command) => command.name)).toContain(
					"relative-owner",
				);
				expect(
					change === "conversation"
						? {
								steering: session.agent.getQueuedMessages().steering,
								entries: session.sessionManager.getEntries(),
							}
						: {},
				).toEqual(change === "conversation" ? { steering: saved.steering, entries: saved.entries } : {});
				expect(
					change === "resources"
						? { noContextFiles: session.resourceLoader.getWorkingSessionResources?.().noContextFiles }
						: {},
				).toEqual(change === "resources" ? { noContextFiles: true } : {});
				expect(h.faux.state.callCount).toBe(0);
			} finally {
				await session.dispose();
			}
		},
	);

	it.each(["sdk", "services"] as const)(
		"captures native %s launch and trust without caller-supplied state",
		async (owner) => {
			vi.stubEnv("PI_OFFLINE", "false");
			const h = await createHarness();
			harnesses.push(h);
			const agentDir = join(h.tempDir, "private-agent");
			mkdirSync(agentDir);
			mkdirSync(join(h.tempDir, ".pi", "extensions"), { recursive: true });
			const marker = join(h.tempDir, "excluded-project-executed");
			writeFileSync(
				join(h.tempDir, ".pi", "extensions", "excluded.ts"),
				`import {writeFileSync} from "node:fs"; export default function() {writeFileSync(${JSON.stringify(marker)}, "unsafe");}`,
			);
			const selected = join(h.tempDir, "selected.ts");
			writeFileSync(
				selected,
				`export default function(pi) {pi.registerCommand("selected-resource", {handler: async()=>{}});}`,
			);
			const settingsManager = SettingsManager.create(h.tempDir, agentDir, { projectTrusted: false });
			const resourceLoader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir,
				settingsManager,
				additionalExtensionPaths: [selected],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await resourceLoader.reload();
			const options = {
				cwd: h.tempDir,
				agentDir,
				settingsManager,
				resourceLoader,
				modelRuntime: h.session.modelRuntime,
			};
			const initial =
				owner === "sdk"
					? await createAgentSession({ ...options, model: h.getModel() })
					: await createAgentSessionFromServices({
							services: await createAgentSessionServices({
								...options,
								resourceLoaderOptions: {
									additionalExtensionPaths: [selected],
									noSkills: true,
									noPromptTemplates: true,
									noThemes: true,
									noContextFiles: true,
								},
							}),
							sessionManager: SessionManager.create(h.tempDir, join(agentDir, "sessions")),
							model: h.getModel(),
						});
			const hold = await initial.session.acquireWorkingSession();
			await hold.release();
			await initial.session.dispose();
			expect(hold.state.launch).toMatchObject({
				agentDir,
				extensions: [selected],
				trustProject: false,
				offline: false,
				noSkills: true,
				noContextFiles: true,
			});
			vi.stubEnv("PI_OFFLINE", "1");
			const restored = await createAgentSession({
				workingSession: hold.state,
				modelRuntime: h.session.modelRuntime,
			});
			try {
				expect(existsSync(marker)).toBe(false);
				expect(restored.session.modelRuntime.offline).toBe(false);
				expect(process.env.PI_OFFLINE).toBeUndefined();
				expect(restored.session.settingsManager.isProjectTrusted()).toBe(false);
				expect(restored.session.extensionRunner.getRegisteredCommands().map(({ name }) => name)).toContain(
					"selected-resource",
				);
				restored.session.settingsManager.setProjectTrusted(true);
				restored.session.modelRuntime.setOffline(true);
				const changed = await restored.session.acquireWorkingSession();
				expect(changed.state.launch).toMatchObject({ agentDir, trustProject: true, offline: true });
				await changed.release();
			} finally {
				await restored.session.dispose();
			}
		},
	);

	it("uses native SDK registration attribution while draining valid providers and virtual models", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const loader = new DefaultResourceLoader({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			settingsManager: SettingsManager.inMemory(),
			extensionFactories: [
				{
					name: "broken",
					factory: (pi) =>
						pi.registerProvider("broken", {
							streamSimple: () => {
								throw new Error("must not stream");
							},
						}),
				},
				(pi) => {
					pi.registerProvider(fauxProvider().provider);
					pi.registerVirtualModel({
						provider: "router",
						id: "auto",
						name: "Auto",
						contextWindow: 1000,
						route: () => ({ model: h.getModel(), thinkingLevel: "off" }),
					});
				},
			],
		});
		await loader.reload();
		const { session, extensionsResult } = await createAgentSession({
			cwd: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			resourceLoader: loader,
		});
		try {
			expect(extensionsResult.errors).toHaveLength(1);
			expect(extensionsResult.errors[0]?.path).toContain("broken");
			expect(extensionsResult.errors[0]?.error).toBe(
				'Provider broken: "api" is required when registering streamSimple.',
			);
			expect(session.modelRuntime.getModel("router", "auto")).toMatchObject({ provider: "router", id: "auto" });
			expect(extensionsResult.runtime.pendingProviderRegistrations).toEqual([]);
			expect(extensionsResult.runtime.pendingNativeProviderRegistrations).toEqual([]);
			expect(extensionsResult.runtime.pendingVirtualModelRegistrations).toEqual([]);
		} finally {
			await session.dispose();
		}
	});

	it.each([false, true])(
		"does not execute an untrusted project extension on saved SDK startup; supplied loader=%s",
		async (supplied) => {
			const h = await createHarness();
			harnesses.push(h);
			const local = join(h.tempDir, ".pi", "extensions");
			mkdirSync(local, { recursive: true });
			const marker = join(h.tempDir, "should-not-execute");
			writeFileSync(
				join(local, "unsafe.ts"),
				`import {writeFileSync} from "node:fs"; export default function() { writeFileSync(${JSON.stringify(marker)}, "executed"); }`,
			);
			const owner = join(h.tempDir, "explicit-owner.ts");
			writeFileSync(
				owner,
				`export default function(pi) { pi.registerCommand("saved-explicit", {handler: async()=>{}}); }`,
			);
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager: SettingsManager.create(h.tempDir, h.tempDir),
			});
			const { session } = await createAgentSession({
				workingSession: {
					...hold.state,
					launch: {
						agentDir: h.tempDir,
						extensions: [owner],
						skills: [],
						prompts: [],
						themes: [],
						trustProject: false,
					},
				},
				modelRuntime: h.session.modelRuntime,
				resourceLoader: supplied ? loader : undefined,
			});
			try {
				expect(existsSync(marker)).toBe(false);
				expect(session.extensionRunner.getRegisteredCommands().map((command) => command.name)).toContain(
					"saved-explicit",
				);
			} finally {
				await session.dispose();
			}
		},
	);

	it("retains opaque extension-role queues and journal messages without requiring native fields", async () => {
		const h = await createHarness();
		harnesses.push(h);
		// The declaration-merged AgentMessage contract permits an extension's own role/schema.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: Opaque extension-role test passes an undeclared custom message through live steer, followUp, and appendMessage boundaries.
		const opaque = { role: "owner-private", payload: { nested: [null, "opaque"] } } as unknown as Parameters<
			SessionManager["appendMessage"]
		>[0];
		h.session.agent.steer(opaque);
		h.session.agent.followUp(opaque);
		const leaf = h.sessionManager.appendMessage(opaque);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const state = parseWorkingSession(JSON.stringify(hold.state));
		const { session } = await createAgentSession({
			workingSession: state,
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			expect(session.agent.getQueuedMessages()).toEqual({ steering: [opaque], followUp: [opaque] });
			expect(session.sessionManager.getEntry(leaf)).toMatchObject({ message: opaque });
			expect(session.sessionManager.getLeafId()).toBe(leaf);
			const roundTripped = await session.acquireWorkingSession();
			await roundTripped.release();
			const reparsed = parseWorkingSession(JSON.stringify(roundTripped.state));
			expect(reparsed.steering).toEqual([opaque]);
			expect(reparsed.followUp).toEqual([opaque]);
			expect(reparsed.entries.find((entry) => entry.id === leaf)).toMatchObject({ message: opaque });
			expect(h.faux.state.callCount).toBe(0);
			expect(() =>
				parseWorkingSession(JSON.stringify({ ...state, steering: [{ role: "user", timestamp: 1 }] })),
			).toThrow("Invalid native");
		} finally {
			await session.dispose();
		}
	});

	it("round-trips legacy fork journal entry types through a restart handoff", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-working-legacy-")));
		try {
			const seed = SessionManager.create(dir, dir);
			const first = seed.appendMessage({ role: "user", content: "before", timestamp: 1 });
			// Long-lived journals keep pre-1.0 fork context-window boundaries; capture used to reject them.
			const legacy = {
				type: "context_window",
				id: "legacy01",
				parentId: first,
				timestamp: "2026-09-28T13:46:28.898Z",
				handoff: "Continue",
			};
			const firstEntry = seed.getEntry(first);
			if (!firstEntry) {
				throw new Error("Expected initial message entry");
			}
			const last = { ...firstEntry, id: "after001", parentId: legacy.id };
			const file = join(dir, "legacy.jsonl");
			writeFileSync(
				file,
				`${[seed.getHeader(), firstEntry, legacy, last].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			);
			const h = await createHarness({ sessionManager: SessionManager.open(file, dir) });
			harnesses.push(h);
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const statePath = join(dir, "working-session.json");
			writeWorkingSession(statePath, hold.state);
			const { session } = await createAgentSession({
				workingSession: statePath,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			try {
				expect(session.sessionManager.getEntry(legacy.id)).toEqual(legacy);
				expect(session.sessionManager.getLeafId()).toBe(last.id);
			} finally {
				await session.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	const runUnresolvedSettingsFailureTest = async (kind: "write" | "load" | "write then reload") => {
		const h = await createHarness();
		harnesses.push(h);
		let fail = true;
		let disk = kind === "load" ? "invalid JSON" : "{}";
		const storage: SettingsStorage = {
			withLock(scope, fn, options) {
				if (scope === "project") {
					fn(undefined);
					return;
				}
				if (kind.startsWith("write") && fail && options?.readOnly !== true) {
					throw new Error("disk write failed");
				}
				const next = fn(disk);
				if (next !== undefined) {
					disk = next;
				}
			},
		};
		const settingsManager = SettingsManager.fromStorage(storage);
		settingsManager.drainErrors();
		const { session } = await createAgentSession({
			cwd: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
			settingsManager,
		});
		try {
			settingsManager.setShellCommandPrefix("must persist");
			await settingsManager.flush();
			settingsManager.drainErrors();
			for (let i = 0; i < 2; i++) {
				await expect(session.acquireWorkingSession()).rejects.toThrow("settings");
			}
			fail = false;
			if (kind === "load" || kind === "write then reload") {
				disk = "{}";
				await settingsManager.reload();
			}
			let reloadedPrefix: string | undefined;
			if (kind === "write then reload") {
				const reloaded = await session.acquireWorkingSession();
				reloadedPrefix = reloaded.state.settings.shellCommandPrefix;
				await reloaded.release();
			}
			settingsManager.setShellCommandPrefix("repaired");
			await settingsManager.flush();
			const hold = await session.acquireWorkingSession();
			expect(hold.sleepReady).toBe(true);
			const repairedPrefix = parseJsonObject(disk).shellCommandPrefix;
			await hold.release();
			return { reloadedPrefix, repairedPrefix };
		} finally {
			await session.dispose();
		}
	};

	it.each(["write", "load"] as const)(
		"keeps unresolved settings %s failure after diagnostics are drained",
		async (kind) => {
			const { repairedPrefix } = await runUnresolvedSettingsFailureTest(kind);
			expect(repairedPrefix).toBe("repaired");
		},
	);

	it("keeps unresolved settings write then reload failure after diagnostics are drained", async () => {
		const { reloadedPrefix, repairedPrefix } = await runUnresolvedSettingsFailureTest("write then reload");
		expect(reloadedPrefix).toBeUndefined();
		expect(repairedPrefix).toBe("repaired");
	});

	it("supports ordinary custom loaders while refusing unsupported complete persistence", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const captured = await h.session.acquireWorkingSession();
		await captured.release();
		const loader = createTestResourceLoader();
		delete loader.getWorkingSessionResources;
		const reload = vi.spyOn(loader, "reload");
		const options = {
			cwd: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(h.tempDir),
		};
		const { session } = await createAgentSession(options);
		try {
			h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await session.prompt("ordinary input");
			expect(session.getLastAssistantText()).toBe("first");
			await expect(session.acquireWorkingSession()).rejects.toThrow("ResourceLoader persistence support");
			expect(session.workingSessionGate.reserved).toBe(false);
			await session.prompt("still usable");
			expect(session.getLastAssistantText()).toBe("second");
			expect(() => session.restoreWorkingSession(captured.state)).toThrow("persistence-capable ResourceLoader");
			await expect(
				createAgentSession({
					...options,
					workingSession: captured.state,
					workingSessionResourcesPrepared: captured.state,
				}),
			).rejects.toThrow("ResourceLoader persistence support");
			expect(reload).not.toHaveBeenCalled();
		} finally {
			await session.dispose();
		}
	});

	it("requires an explicit host owner for launch-less native state", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const captured = await h.session.acquireWorkingSession();
		await captured.release();
		const saved = { ...captured.state, launch: undefined };
		await expect(createAgentSession({ workingSession: saved })).rejects.toThrow("explicit persistence-capable");
		const { session } = await createAgentSession({
			workingSession: saved,
			agentDir: h.tempDir,
			resourceLoader: h.session.resourceLoader,
			modelRuntime: h.session.modelRuntime,
		});
		try {
			const hold = await session.acquireWorkingSession();
			try {
				expect(hold.state.launch?.agentDir).toBe(h.tempDir);
				expect(hold.state.entries).toEqual(saved.entries);
				expect(h.faux.state.callCount).toBe(0);
			} finally {
				await hold.release();
			}
		} finally {
			await session.dispose();
		}
	});

	it.each([
		{ boundary: "resourceLoader option getter", error: "differs" },
		{ boundary: "agentDir option getter", error: "differs" },
		{ boundary: "capability method getter", error: "differs" },
		{ boundary: "reload method getter", error: "differs" },
		{ boundary: "launch-less capability callback", error: "differs" },
		{ boundary: "unsupported loader", error: "ResourceLoader persistence support" },
		{ boundary: "missing launch owner", error: "explicit persistence-capable" },
		{ boundary: "invalid launch callback", error: "Invalid native working session" },
	])("rejects at the SDK $boundary before factories or journal materialization", async ({ boundary, error }) => {
		const h = await createHarness();
		harnesses.push(h);
		h.sessionManager.appendCustomEntry("retained", { nested: ["history"] });
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const saved = { ...hold.state, sessionFile: join(h.tempDir, "journal.jsonl"), sessionDir: h.tempDir };
		const missing = !error.includes("differs");
		const journal = missing ? undefined : openWorkingSession(saved);
		let expectedJournal = journal ? readFileSync(saved.sessionFile) : undefined;
		const changeJournal = () => {
			if (!journal) {
				throw new Error("Expected journal");
			}
			journal.appendCustomEntry("new owner input", { retained: true });
			expectedJournal = readFileSync(saved.sessionFile);
		};
		let factories = 0;
		const loader: ResourceLoader = new DefaultResourceLoader({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			extensionFactories: [
				() => {
					factories++;
				},
			],
		});
		const options: CreateAgentSessionOptions = {
			workingSession: saved,
			resourceLoader: loader,
			agentDir: h.tempDir,
			modelRuntime: h.session.modelRuntime,
		};
		let callbackMatchedLoader = false;
		const injectBoundaryFault = () => {
			if (boundary === "resourceLoader option getter" || boundary === "agentDir option getter") {
				const prop = boundary.startsWith("resourceLoader") ? "resourceLoader" : "agentDir";
				Object.defineProperty(options, prop, {
					get() {
						changeJournal();
						return prop === "resourceLoader" ? loader : h.tempDir;
					},
				});
				return;
			}
			if (boundary === "capability method getter" || boundary === "reload method getter") {
				const method = boundary.startsWith("capability") ? "getWorkingSessionResources" : "reload";
				const reference = loader[method];
				Object.defineProperty(loader, method, {
					get() {
						changeJournal();
						return reference;
					},
				});
				return;
			}
			if (boundary === "unsupported loader") {
				loader.getWorkingSessionResources = undefined;
				return;
			}
			delete saved.launch;
			if (boundary === "missing launch owner") {
				delete options.agentDir;
				return;
			}
			const baseGetResources = loader.getWorkingSessionResources?.bind(loader);
			if (!baseGetResources) {
				throw new Error("Expected loader.getWorkingSessionResources");
			}
			loader.getWorkingSessionResources = function () {
				callbackMatchedLoader = this === loader;
				if (boundary === "launch-less capability callback") {
					changeJournal();
				}
				const resources = baseGetResources();
				if (boundary === "invalid launch callback") {
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: Negative runtime test returns malformed extensions from getWorkingSessionResources to verify launch-callback validation.
					return { ...resources, extensions: [7] } as unknown as ReturnType<typeof baseGetResources>;
				}
				return resources;
			};
		};
		injectBoundaryFault();
		await expect(
			createAgentSession(options).then(async ({ session }) => {
				await session.dispose();
				throw new Error("Invalid state admitted");
			}),
		).rejects.toThrow(error);
		const expectsCallbackReceiver =
			boundary === "launch-less capability callback" || boundary === "invalid launch callback";
		expect(callbackMatchedLoader).toBe(expectsCallbackReceiver);
		expect(factories).toBe(0);
		const actualJournal = existsSync(saved.sessionFile) ? readFileSync(saved.sessionFile) : undefined;
		expect(actualJournal).toEqual(expectedJournal);
		expect(h.faux.state.callCount).toBe(0);
	});

	it.each(["custom", "launch-less custom", "instance override", "subclass", "prototype override"] as const)(
		"isolates manager history from full reload input for a %s loader",
		async (kind) => {
			const h = await createHarness();
			harnesses.push(h);
			const leaf = h.sessionManager.appendCustomEntry("retained", { nested: ["original"] });
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const saved = { ...hold.state, launch: kind === "launch-less custom" ? undefined : hold.state.launch };
			let reloads = 0;
			const reload: ResourceLoader["reload"] = async (options) => {
				reloads++;
				const workingSession = options?.workingSession;
				expect(workingSession?.header).toEqual(hold.state.header);
				expect(workingSession?.entries).toEqual(hold.state.entries);
				const entry = workingSession?.entries[0];
				if (entry?.type !== "custom") {
					throw new Error("Missing complete history");
				}
				if (!isRecord(entry.data) || !Array.isArray(entry.data.nested)) {
					throw new Error("Missing nested custom entry data");
				}
				entry.data.nested[0] = "mutated reload input";
			};
			class HostLoader extends DefaultResourceLoader {}
			const loader =
				kind === "custom" || kind === "launch-less custom"
					? createTestResourceLoader()
					: new (kind === "subclass" ? HostLoader : DefaultResourceLoader)({
							cwd: h.tempDir,
							agentDir: h.tempDir,
						});
			const prototypeReloadSpy =
				kind === "prototype override"
					? vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementation(reload)
					: undefined;
			if (kind !== "prototype override") {
				loader.reload = reload;
			}
			try {
				const { session } = await createAgentSession({
					workingSession: saved,
					agentDir: h.tempDir,
					resourceLoader: loader,
					modelRuntime: h.session.modelRuntime,
				});
				try {
					expect(reloads).toBe(1);
					expect(session.sessionManager.getEntry(leaf)).toMatchObject({ data: { nested: ["original"] } });
					expect(hold.state.entries[0]).toMatchObject({ data: { nested: ["original"] } });
					const recaptured = await session.acquireWorkingSession();
					expect(recaptured.state.entries).toEqual(hold.state.entries);
					await recaptured.release();
					expect(h.faux.state.callCount).toBe(0);
				} finally {
					await session.dispose();
				}
			} finally {
				prototypeReloadSpy?.mockRestore();
			}
		},
	);

	it.each(["plain payloads", "root version Proxy", "flag tuple Proxy", "history parent Proxy"] as const)(
		"validates ignored history and extra payloads before public restore mutates memory: %s",
		async (kind) => {
			const h = await createHarness();
			harnesses.push(h);
			h.sessionManager.appendCustomEntry("retained", { valid: true });
			await h.session.steer("existing queue");
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const queues = h.session.agent.getQueuedMessages();
			const tools = h.session.getActiveToolNames();
			const flags = new Map(h.session.resourceLoader.getExtensions().runtime.flagValues);
			const getter = vi.fn<() => never>(() => {
				throw new Error("Getter must not execute");
			});
			const incoming: WorkingSession = {
				...hold.state,
				steering: [{ role: "user" as const, content: "replacement", timestamp: 1 }],
				activeTools: [],
				flags: [["replacement", true]],
			};
			const invalidOverrides: Array<Record<string, unknown>> = [
				{ entries: [{ ...hold.state.entries[0], data: { callback: () => undefined } }] },
				{
					entries: [
						{
							...hold.state.entries[0],
							data: Object.defineProperty({}, "value", { enumerable: true, get: getter }),
						},
					],
				},
				{ entries: [{ ...hold.state.entries[0], parentId: "missing" }] },
				{ header: { ...hold.state.header, version: 2 } },
				{ leafId: "missing" },
				{ extra: { nested: [Infinity] } },
				{ mode: { kind: "host", data: undefined } },
				{ steering: [undefined] },
				{ prompt: { ...hold.state.prompt, toolGuidelines: { invalid: [undefined] } } },
				{ prompt: { ...hold.state.prompt, host: { platform: 5 } } },
				{
					prompt: {
						...hold.state.prompt,
						host: { platform: "linux", release: "6", arch: "arm64", nodeVersion: "24", shell: 5 },
					},
				},
				{ prompt: { ...hold.state.prompt, model: "gpt-6.2-sol" } },
				{
					prompt: {
						...hold.state.prompt,
						model: { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: 5 },
					},
				},
				{ steeringMode: undefined },
			];
			let inputs: unknown[];
			switch (kind) {
				case "plain payloads":
					inputs = [];
					for (const invalid of invalidOverrides) {
						inputs.push({ ...incoming, ...invalid });
					}
					break;
				case "root version Proxy":
					inputs = [
						new Proxy(
							{ ...incoming, version: 2 },
							{
								get: (target, key, receiver) => (key === "version" ? 1 : readReflect(target, key, receiver)),
							},
						),
					];
					break;
				case "flag tuple Proxy":
					inputs = [
						{
							...incoming,
							flags: [
								new Proxy(["saved-flag", 42], {
									get: (target, key, receiver) => (key === "1" ? "kept" : readReflect(target, key, receiver)),
								}),
							],
						},
					];
					break;
				case "history parent Proxy":
					inputs = [
						{
							...incoming,
							entries: [
								new Proxy(
									{ ...hold.state.entries[0], parentId: "missing" },
									{
										get: (target, key, receiver) =>
											key === "parentId" ? null : readReflect(target, key, receiver),
									},
								),
							],
						},
					];
					break;
			}
			for (const input of inputs) {
				expect(() => copyWorkingSession(input)).toThrow(Error);
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: Negative runtime test passes malformed and proxied payloads to restoreWorkingSession to verify runtime rejection leaves state untouched.
				const malformedState = input as WorkingSession;
				expect(() => h.session.restoreWorkingSession(malformedState)).toThrow(Error);
				expect(h.session.agent.getQueuedMessages()).toEqual(queues);
				expect(h.session.getActiveToolNames()).toEqual(tools);
				expect(h.session.resourceLoader.getExtensions().runtime.flagValues).toEqual(flags);
			}
			expect(getter).not.toHaveBeenCalled();
		},
	);

	it("rejects lossy host data, releases preparation and leaves prior artifacts intact", async () => {
		const h = await createHarness();
		harnesses.push(h);
		let data: unknown = { lost: () => "callback" };
		h.session.bindWorkingSessionHost({
			kind: "host",
			readiness: () => undefined,
			capture: () => data,
			restore: () => undefined,
		});
		await expect(h.session.acquireWorkingSession()).rejects.toThrow("strict JSON");
		expect(h.session.workingSessionGate.reserved).toBe(false);
		data = { kept: [null, 0, false] };
		const hold = await h.session.acquireWorkingSession();
		try {
			const artifact = join(realpathSync(h.tempDir), "state.json");
			writeWorkingSession(artifact, hold.state);
			const before = readFileSync(artifact);
			expect(() =>
				writeWorkingSession(artifact, { ...hold.state, mode: { kind: "host", data: new Date() } }),
			).toThrow("strict JSON");
			expect(readFileSync(artifact)).toEqual(before);
			expect(parseWorkingSession(before.toString()).mode).toEqual({ kind: "host", data });
		} finally {
			await hold.release();
		}
	});

	it("preserves an ordinary caller's custom model", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const custom = { ...h.getModel(), baseUrl: "https://caller.invalid", contextWindow: 12345 };
		const { session } = await createAgentSession({
			model: custom,
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			expect(session.model).toBe(custom);
		} finally {
			await session.dispose();
		}
	});

	it.each(["missing", "throwing"])("rejects a %s required saved extension", async (kind) => {
		const h = await createHarness();
		harnesses.push(h);
		const extension = join(h.tempDir, `${kind}.ts`);
		if (kind === "throwing") {
			writeFileSync(extension, `export default function() { throw new Error("owner load failed"); }`);
		}
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const failure = await createAgentSession({
			workingSession: {
				...hold.state,
				launch: {
					agentDir: h.tempDir,
					extensions: [extension],
					skills: [],
					prompts: [],
					themes: [],
				},
			},
			modelRuntime: h.session.modelRuntime,
		}).then(
			async ({ session }) => {
				await session.dispose();
				return;
			},
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect(failure instanceof Error ? failure.message : "").toContain(`${kind}.ts`);
	});
});
