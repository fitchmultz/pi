import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../src/core/http-dispatcher.ts";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";
import { holdSettingsLock } from "./settings-lock-support.ts";

describe("SettingsManager", () => {
	const testDir = join(process.cwd(), "test-settings-tmp");
	const agentDir = join(testDir, "agent");
	const projectDir = join(testDir, "project");

	beforeEach(() => {
		// Clean up and create fresh directories
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
	});

	it("reads symlinked settings while the target is write-locked", async () => {
		const target = join(agentDir, "managed.json");
		const path = join(agentDir, "settings.json");
		writeFileSync(target, '{"theme":"dark"}');
		symlinkSync(target, path);
		const release = holdSettingsLock(target);
		let manager: SettingsManager;
		try {
			manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getTheme()).toBe("dark");
		} finally {
			release();
		}
		manager.setTheme("light");
		await manager.flush();
		expect(lstatSync(path).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(target, "utf8")).theme).toBe("light");
	});

	describe("preserves externally added settings", () => {
		it("should preserve enabledModels when changing thinking level", async () => {
			// Create initial settings file
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					defaultModel: "claude-sonnet",
				}),
			);

			// Create SettingsManager (simulates pi starting up)
			const manager = SettingsManager.create(projectDir, agentDir);

			// Simulate user editing settings.json externally to add enabledModels
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.enabledModels = ["claude-opus-4-5", "gpt-5.2-codex"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes thinking level via Shift+Tab
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// Verify enabledModels is preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.enabledModels).toEqual(["claude-opus-4-5", "gpt-5.2-codex"]);
			expect(savedSettings.defaultThinkingLevel).toBe("high");
			expect(savedSettings.theme).toBe("dark");
			expect(savedSettings.defaultModel).toBe("claude-sonnet");
		});

		it("should preserve custom settings when changing theme", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultModel: "claude-sonnet",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User adds custom settings externally
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.shellPath = "/bin/zsh";
			currentSettings.extensions = ["/path/to/extension.ts"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes theme
			manager.setTheme("light");
			await manager.flush();

			// Verify all settings preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellPath).toBe("/bin/zsh");
			expect(savedSettings.extensions).toEqual(["/path/to/extension.ts"]);
			expect(savedSettings.theme).toBe("light");
		});

		it("should let in-memory changes override file changes for same key", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User externally sets thinking level to "low"
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.defaultThinkingLevel = "low";
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// But then changes it via UI to "high"
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// In-memory change should win
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.defaultThinkingLevel).toBe("high");
		});
	});

	describe("deviceId", () => {
		it("creates one global device ID and reuses it in later processes", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ deviceId: "project-device" }));
			const first = SettingsManager.create(projectDir, agentDir);

			const deviceId = first.getOrCreateDeviceId();
			await first.flush();

			expect(deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
			expect(first.getOrCreateDeviceId()).toBe(deviceId);
			expect(SettingsManager.create(projectDir, agentDir).getOrCreateDeviceId()).toBe(deviceId);
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ theme: "dark", deviceId });
		});
	});

	describe("radiusIntroShown", () => {
		it("is recorded in global settings and resets when the key is removed", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getRadiusIntroShown()).toBe(false);

			manager.setRadiusIntroShown();
			await manager.flush();

			expect(manager.getRadiusIntroShown()).toBe(true);
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ theme: "dark", radiusIntroShown: true });
			expect(SettingsManager.create(projectDir, agentDir).getRadiusIntroShown()).toBe(true);

			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			expect(SettingsManager.create(projectDir, agentDir).getRadiusIntroShown()).toBe(false);
		});
	});

	describe("packages migration", () => {
		it("should keep local-only extensions in extensions array", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					extensions: ["/local/ext.ts", "./relative/ext.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getPackages()).toEqual([]);
			expect(manager.getExtensionPaths()).toEqual(["/local/ext.ts", "./relative/ext.ts"]);
		});

		it("should handle packages with filtering objects", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					packages: [
						"npm:simple-pkg",
						{
							source: "npm:shitty-extensions",
							extensions: ["extensions/oracle.ts"],
							skills: [],
						},
					],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			const packages = manager.getPackages();
			expect(packages).toHaveLength(2);
			expect(packages[0]).toBe("npm:simple-pkg");
			expect(packages[1]).toEqual({
				source: "npm:shitty-extensions",
				extensions: ["extensions/oracle.ts"],
				skills: [],
			});
		});
	});

	describe("notices", () => {
		it("fills in defaults for unset notices", () => {
			const manager = SettingsManager.inMemory({ notices: { cacheMisses: true } });

			expect(manager.getNotices()).toEqual({ ...SETTINGS_DEFAULTS.notices, cacheMisses: true });
		});

		it("migrates showCacheMissNotices to every notice and drops it on save", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ showCacheMissNotices: false }));

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getNotices()).toEqual({
				cacheMisses: false,
				cacheWarming: false,
				compactionCosts: false,
				reasoningDrops: false,
			});

			manager.setNotice("reasoningDrops", true);
			await manager.flush();

			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({
				notices: { cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: true },
			});
		});

		it("writes only the toggled notice to global settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ notices: { cacheMisses: false } }));

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setNotice("cacheWarming", false);
			await manager.flush();

			// Neither the project value nor the defaults of the other notices end up in global settings.
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ notices: { cacheWarming: false } });
			expect(manager.getNotices()).toEqual({
				...SETTINGS_DEFAULTS.notices,
				cacheMisses: false,
				cacheWarming: false,
			});
		});

		it("keeps notices already set over the legacy setting", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ showCacheMissNotices: true, notices: { cacheWarming: false } }),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getNotices()).toEqual({
				cacheMisses: true,
				cacheWarming: false,
				compactionCosts: true,
				reasoningDrops: true,
			});
		});
	});

	describe("reload", () => {
		it("should reload global settings from disk", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					extensions: ["/before.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "light",
					extensions: ["/after.ts"],
					defaultModel: "claude-sonnet",
				}),
			);

			await manager.reload();

			expect(manager.getTheme()).toBe("light");
			expect(manager.getExtensionPaths()).toEqual(["/after.ts"]);
			expect(manager.getDefaultModel()).toBe("claude-sonnet");
		});

		it("should keep previous settings and report the file path when the file is invalid", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(settingsPath, "{ invalid json");
			await manager.reload();

			expect(manager.getTheme()).toBe("dark");
			expect(manager.drainErrors()).toMatchObject([{ scope: "global", path: settingsPath }]);
		});
	});

	describe("theme setting", () => {
		it("stores slash-separated automatic theme settings separately from fixed theme names", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "light/dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTheme()).toBeUndefined();
			expect(manager.getThemeSetting()).toBe("light/dark");

			manager.setTheme("solarized-light/tokyo-night");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.theme).toBe("solarized-light/tokyo-night");
		});
	});

	describe("error tracking", () => {
		it("should collect and clear load errors via drainErrors", () => {
			const globalSettingsPath = join(agentDir, "settings.json");
			const projectSettingsPath = join(projectDir, ".pi", "settings.json");
			writeFileSync(globalSettingsPath, "{ invalid global json");
			writeFileSync(projectSettingsPath, "{ invalid project json");

			const manager = SettingsManager.create(projectDir, agentDir);
			const errors = manager.drainErrors();

			expect(errors).toHaveLength(2);
			expect(errors).toMatchObject([
				{ scope: "global", path: globalSettingsPath },
				{ scope: "project", path: projectSettingsPath },
			]);
			expect(manager.drainErrors()).toEqual([]);
		});
	});

	describe("project trust", () => {
		it("should skip project settings when project is not trusted", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ theme: "project" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(manager.isProjectTrusted()).toBe(false);
			expect(manager.getTheme()).toBe("global");
			expect(manager.getProjectSettings()).toEqual({});
		});

		it("should reload project settings after trust changes to true", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ theme: "project" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			manager.setProjectTrusted(true);

			expect(manager.isProjectTrusted()).toBe(true);
			expect(manager.getTheme()).toBe("project");
		});

		it("should fail project settings writes when project is not trusted", async () => {
			const projectSettingsPath = join(projectDir, ".pi", "settings.json");
			writeFileSync(projectSettingsPath, JSON.stringify({ packages: ["npm:existing"] }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(() => manager.setProjectPackages(["npm:new"])).toThrow(
				"Project is not trusted; refusing to write project settings",
			);
			await manager.flush();

			expect(manager.getProjectSettings()).toEqual({});
			expect(JSON.parse(readFileSync(projectSettingsPath, "utf-8"))).toEqual({ packages: ["npm:existing"] });
		});

		it("should read default project trust from global settings only", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ defaultProjectTrust: "never" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultProjectTrust()).toBe("always");
		});

		it("should default invalid project trust settings to ask", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "sometimes" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultProjectTrust()).toBe("ask");
		});
	});

	describe("project settings directory creation", () => {
		it("should not create .pi folder when only reading project settings", () => {
			// Create agent dir with global settings, but NO .pi folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .pi folder that beforeEach created
			rmSync(join(projectDir, ".pi"), { recursive: true });

			// Create SettingsManager (reads both global and project settings)
			const manager = SettingsManager.create(projectDir, agentDir);

			// .pi folder should NOT have been created just from reading
			expect(existsSync(join(projectDir, ".pi"))).toBe(false);

			// Settings should still be loaded from global
			expect(manager.getTheme()).toBe("dark");
		});

		it("should create .pi folder when writing project settings", async () => {
			// Create agent dir with global settings, but NO .pi folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .pi folder that beforeEach created
			rmSync(join(projectDir, ".pi"), { recursive: true });

			const manager = SettingsManager.create(projectDir, agentDir);

			// .pi folder should NOT exist yet
			expect(existsSync(join(projectDir, ".pi"))).toBe(false);

			// Write a project-specific setting
			manager.setProjectPackages([{ source: "npm:test-pkg" }]);
			await manager.flush();

			// Now .pi folder should exist
			expect(existsSync(join(projectDir, ".pi"))).toBe(true);

			// And settings file should be created
			expect(existsSync(join(projectDir, ".pi", "settings.json"))).toBe(true);
		});
	});

	describe("terminal capability overrides", () => {
		it("maps explicit values and omits auto values", () => {
			const getOverrides = (terminal: NonNullable<Settings["terminal"]>) =>
				SettingsManager.inMemory({ terminal }).getTerminalCapabilityOverrides();

			expect(getOverrides({ images: false, trueColor: false, hyperlinks: false })).toEqual({
				images: null,
				trueColor: false,
				hyperlinks: false,
			});
			expect(getOverrides({ images: "kitty", trueColor: true, hyperlinks: true })).toEqual({
				images: "kitty",
				trueColor: true,
				hyperlinks: true,
			});
			expect(getOverrides({ hyperlinks: "inline" })).toEqual({ hyperlinks: true, inlineUrls: true });
			expect(getOverrides({ images: "auto", trueColor: "auto", hyperlinks: "auto" })).toEqual({});
		});
	});

	describe("retry settings", () => {
		it("defaults and overrides agent retry delay cap", () => {
			expect(SettingsManager.inMemory().getRetrySettings()).toEqual({
				enabled: true,
				maxRetries: 3,
				baseDelayMs: 2000,
				maxAgentDelayMs: 60000,
			});
			expect(
				SettingsManager.inMemory({
					retry: { enabled: true, maxRetries: 10, baseDelayMs: 500, maxAgentDelayMs: 5000 },
				}).getRetrySettings(),
			).toEqual({ enabled: true, maxRetries: 10, baseDelayMs: 500, maxAgentDelayMs: 5000 });
		});
	});

	describe("httpIdleTimeoutMs", () => {
		it("should default to 5 minutes", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		});

		it("should use merged global and project settings", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 300000 }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 0 }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getHttpIdleTimeoutMs()).toBe(0);
		});

		it("should reject invalid timeout values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: -1 }));
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(() => manager.getHttpIdleTimeoutMs()).toThrow("Invalid httpIdleTimeoutMs setting");
		});
	});

	describe("cacheWarming", () => {
		it("defaults to idle and ignores project settings", () => {
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");

			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ cacheWarming: "streaming" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "streaming" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("streaming");

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "bogus" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");
		});

		it("persists the mode globally", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setCacheWarmingMode("off");
			await manager.flush();

			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("off");
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({ cacheWarming: "off" });
		});
	});

	describe("externalEditor", () => {
		const originalVisual = process.env.VISUAL;
		const originalEditor = process.env.EDITOR;
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

		function setEditorEnv(visual?: string, editor?: string): void {
			if (visual === undefined) delete process.env.VISUAL;
			else process.env.VISUAL = visual;
			if (editor === undefined) delete process.env.EDITOR;
			else process.env.EDITOR = editor;
		}

		afterEach(() => {
			setEditorEnv(originalVisual, originalEditor);
			if (originalPlatform) {
				Object.defineProperty(process, "platform", originalPlatform);
			}
		});

		it("should resolve editor commands by precedence", () => {
			setEditorEnv("vim", "nano");
			expect(SettingsManager.inMemory({ externalEditor: "code --wait" }).getExternalEditorCommand()).toBe(
				"code --wait",
			);
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("vim");

			setEditorEnv(undefined, "emacs");
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("emacs");
		});

		it("should fall back to platform defaults", () => {
			setEditorEnv();
			Object.defineProperty(process, "platform", { value: "win32" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("notepad");

			Object.defineProperty(process, "platform", { value: "darwin" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("nano");

			Object.defineProperty(process, "platform", { value: "linux" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("nano");
		});
	});

	describe("TUI mode", () => {
		it("defaults to fullscreen and persists regular mode", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");

			manager.setTuiMode("regular");
			await manager.flush();

			expect(manager.getTuiMode()).toBe("regular");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.tuiMode).toBe("regular");
		});

		it("falls back to fullscreen for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ tuiMode: "other" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");
		});

		it("does not recognize the old uiMode setting", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ uiMode: "regular" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");
		});
	});

	it("validates and persists fullscreen settings", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getFullscreenExitOutput()).toBe("transcript");
		expect(manager.getFullscreenScrollbar()).toBe("auto");
		expect(manager.getFullscreenCopyOnSelect()).toBe(true);

		manager.setFullscreenExitOutput("resume-hint");
		manager.setFullscreenScrollbar("hidden");
		manager.setFullscreenCopyOnSelect(false);
		await manager.flush();
		const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
		expect(savedSettings.fullscreenExitOutput).toBe("resume-hint");
		expect(savedSettings.fullscreenScrollbar).toBe("hidden");
		expect(savedSettings.fullscreenCopyOnSelect).toBe(false);

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ fullscreenExitOutput: "nothing", fullscreenScrollbar: "sometimes" }),
		);
		const reloadedManager = SettingsManager.create(projectDir, agentDir);
		expect(reloadedManager.getFullscreenExitOutput()).toBe("transcript");
		expect(reloadedManager.getFullscreenScrollbar()).toBe("auto");
		expect(reloadedManager.getFullscreenCopyOnSelect()).toBe(true);
	});

	// #9758: wheel scrolling defaults to auto, persists line counts, and ignores invalid values.
	it("persists fullscreen wheel scroll lines", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getFullscreenWheelScrollLines()).toBe("auto");

		manager.setFullscreenWheelScrollLines(3);
		await manager.flush();
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).fullscreenWheelScrollLines).toBe(3);

		for (const [value, expected] of [
			[7.9, 7],
			[0, 1],
			[1000, 100],
			["fast", "auto"],
			[null, "auto"],
		] as const) {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ fullscreenWheelScrollLines: value }));
			expect(SettingsManager.create(projectDir, agentDir).getFullscreenWheelScrollLines()).toBe(expected);
		}
	});

	describe("outputPad", () => {
		it("should default to 1 and persist binary values", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getOutputPad()).toBe(1);

			manager.setOutputPad(0);
			await manager.flush();

			expect(manager.getOutputPad()).toBe(0);
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.outputPad).toBe(0);
		});

		it("should treat unsupported outputPad values as default padding", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ outputPad: 2 }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getOutputPad()).toBe(1);
		});
	});

	describe("markdown.mermaid", () => {
		it("defaults to streaming and persists rendering modes", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getMermaidRenderingMode()).toBe("streaming");

			manager.setMermaidRenderingMode("final");
			await manager.flush();

			expect(manager.getMermaidRenderingMode()).toBe("final");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.markdown.mermaid).toBe("final");
		});

		it("falls back to streaming for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ markdown: { mermaid: "sometimes" } }));

			expect(SettingsManager.create(projectDir, agentDir).getMermaidRenderingMode()).toBe("streaming");
		});
	});

	describe("shellCommandPrefix", () => {
		it("should load shellCommandPrefix from settings", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBe("shopt -s expand_aliases");
		});

		it("should return undefined when shellCommandPrefix is not set", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBeUndefined();
		});

		it("should preserve shellCommandPrefix when saving unrelated settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setTheme("light");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellCommandPrefix).toBe("shopt -s expand_aliases");
			expect(savedSettings.theme).toBe("light");
		});
	});

	describe("defaultTools", () => {
		it("loads global defaults and lets project settings replace them", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "bash"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual(["read", "bash"]);

			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["grep"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual(["grep"]);
		});

		it("preserves an empty tool list", () => {
			expect(SettingsManager.inMemory({ defaultTools: [] }).getDefaultTools()).toEqual([]);
			expect(SettingsManager.inMemory().getDefaultTools()).toBeUndefined();
		});

		it("applies +name and -name to the default selection", () => {
			expect(SettingsManager.inMemory({ defaultTools: ["+codemode", "-write"] }).getDefaultTools()).toEqual([
				"read",
				"bash",
				"edit",
				"codemode",
			]);
			expect(SettingsManager.inMemory({ defaultTools: ["read", "+grep", "+read"] }).getDefaultTools()).toEqual([
				"read",
				"grep",
			]);
		});

		it("layers project modifiers on top of the global selection", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultTools: ["read", "bash", "+codemode"] }),
			);
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({ defaultTools: ["-codemode", "+tool_search"] }),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getDefaultTools()).toEqual(["read", "bash", "tool_search"]);

			manager.applyOverrides({ defaultTools: ["+codemode"] });
			expect(manager.getDefaultTools()).toEqual(["read", "bash", "tool_search", "codemode"]);
		});

		it("applies project modifiers to the built-in defaults without a global setting", () => {
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual([
				"read",
				"bash",
				"edit",
				"write",
				"codemode",
			]);
		});
	});

	describe("toolExposure", () => {
		it("gives a tool the entry with its name, else the first matching pattern", () => {
			const manager = SettingsManager.inMemory({
				toolExposure: { "mcp__docs__*": "hidden", "mcp__*": "deferred", mcp__docs__search: "direct" },
			});

			expect(manager.getToolExposure("mcp__docs__search")).toBe("direct");
			expect(manager.getToolExposure("mcp__docs__fetch")).toBe("hidden");
			expect(manager.getToolExposure("mcp__linear__list")).toBe("deferred");
			expect(manager.getToolExposure("read")).toBeUndefined();
			// Property names every object inherits are not entries.
			expect(manager.getToolExposure("constructor")).toBeUndefined();
			expect(SettingsManager.inMemory().getToolExposure("read")).toBeUndefined();
		});

		it("matches the entries of an overriding layer before the inherited ones", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ toolExposure: { "mcp__*": "deferred", macuse: "deferred", calculator: "codemode" } }),
			);
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({ toolExposure: { "mcp__docs__*": "direct", macuse: "direct" } }),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getToolExposure("mcp__docs__search")).toBe("direct");
			expect(manager.getToolExposure("mcp__linear__list")).toBe("deferred");
			expect(manager.getToolExposure("macuse")).toBe("direct");
			expect(manager.getToolExposure("calculator")).toBe("codemode");

			manager.applyOverrides({ toolExposure: { "mcp__docs__s*": "hidden", calculator: "deferred" } });
			expect(manager.getToolExposure("mcp__docs__search")).toBe("hidden");
			expect(manager.getToolExposure("mcp__docs__fetch")).toBe("direct");
			expect(manager.getToolExposure("calculator")).toBe("deferred");
		});

		it("ignores values that are not exposures", () => {
			expect(
				SettingsManager.inMemory({ toolExposure: { read: "sometimes" } } as unknown as Settings).getToolExposure(
					"read",
				),
			).toBeUndefined();
			expect(
				SettingsManager.inMemory({ toolExposure: ["read"] } as unknown as Settings).getToolExposure("0"),
			).toBeUndefined();
		});
	});

	describe("getSessionDir", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBeUndefined();
		});

		it("should return global sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/tmp/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("/tmp/sessions");
		});

		it("should return project sessionDir, overriding global", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/global/sessions" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ sessionDir: "./sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("./sessions");
		});

		it("should expand ~ in sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe(join(homedir(), "sessions"));
		});
	});

	describe("getShellPath", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBeUndefined();
		});

		it("should return an absolute shellPath unchanged", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "/bin/zsh" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe("/bin/zsh");
		});

		it("should expand ~ in shellPath", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ shellPath: "~/.local/bin/agent-shell-sandbox" }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe(join(homedir(), ".local/bin/agent-shell-sandbox"));
		});

		it("should expand a bare ~ in shellPath", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "~" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe(homedir());
		});
	});

	describe("refreshWorkingSessionSettings", () => {
		// PIF-222: managed restarts must reload disk settings (including deleted keys) while preserving overrides.
		it("reloads global and trusted project edits from disk and reverts deleted keys to defaults", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					httpIdleTimeoutMs: 120_000,
					theme: "dark",
					retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000 },
					enabledModels: ["old/*"],
					packages: ["pkg-old"],
				}),
			);
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({ retry: { maxRetries: 4 }, shellCommandPrefix: "old-project" }),
			);

			const original = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			const savedLayers = {
				global: original.getGlobalSettings(),
				project: original.getProjectSettings(),
			};

			// Simulate external edit (e.g. chezmoi) deleting httpIdleTimeoutMs and updating nested/array keys.
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					theme: "light",
					retry: { enabled: false, maxRetries: 6 },
					enabledModels: ["new/*"],
					packages: ["pkg-new"],
				}),
			);
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "new-project" }));

			const refreshedManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			const refreshed = refreshedManager.refreshWorkingSessionSettings(savedLayers);
			refreshedManager.restoreWorkingSession(refreshed.settings, refreshed.settingsLayers);

			expect(refreshed.settings.httpIdleTimeoutMs).toBeUndefined();
			expect(refreshed.settingsLayers.global.httpIdleTimeoutMs).toBeUndefined();
			expect(refreshedManager.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
			expect(refreshedManager.getTheme()).toBe("light");
			expect(refreshedManager.getRetrySettings()).toMatchObject({
				enabled: false,
				maxRetries: 6,
				baseDelayMs: 2000,
			});
			expect(refreshedManager.getEnabledModels()).toEqual(["new/*"]);
			expect(refreshedManager.getPackages()).toEqual(["pkg-new"]);
			expect(refreshedManager.getShellCommandPrefix()).toBe("new-project");

			// Untrusted projects must ignore .pi/settings.json on disk.
			const untrustedManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });
			const untrustedRefreshed = untrustedManager.refreshWorkingSessionSettings({
				global: savedLayers.global,
				project: {},
			});
			untrustedManager.restoreWorkingSession(untrustedRefreshed.settings, untrustedRefreshed.settingsLayers);
			expect(untrustedRefreshed.settingsLayers.project).toEqual({});
			expect(untrustedManager.getShellCommandPrefix()).toBeUndefined();
			expect(untrustedManager.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		});

		it("preserves transient applyOverrides while disk edits to other keys take effect", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					httpIdleTimeoutMs: 120_000,
					theme: "dark",
					retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000 },
					defaultTools: ["read", "bash"],
					toolExposure: { "mcp__*": "deferred", calculator: "codemode" },
				}),
			);

			const original = SettingsManager.create(projectDir, agentDir);
			original.applyOverrides({
				shellCommandPrefix: "transient-prefix",
				retry: { baseDelayMs: 500 },
				defaultTools: ["+codemode"],
				toolExposure: { "mcp__docs__*": "hidden", calculator: "deferred" },
			});
			const savedLayers = {
				global: original.getGlobalSettings(),
				project: original.getProjectSettings(),
				overrides: original.getOverrides(),
			};

			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					theme: "light",
					retry: { enabled: false, maxRetries: 7 },
					defaultTools: ["read", "bash", "grep"],
					toolExposure: { "mcp__*": "direct", bash: "hidden" },
				}),
			);

			const next = SettingsManager.create(projectDir, agentDir);
			const refreshed = next.refreshWorkingSessionSettings(savedLayers);
			next.restoreWorkingSession(refreshed.settings, refreshed.settingsLayers);

			expect(next.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
			expect(next.getTheme()).toBe("light");
			expect(next.getShellCommandPrefix()).toBe("transient-prefix");
			expect(next.getRetrySettings()).toMatchObject({
				enabled: false,
				maxRetries: 7,
				baseDelayMs: 500,
			});
			expect(next.getDefaultTools()).toEqual(["read", "bash", "grep", "codemode"]);
			expect(next.getToolExposure("mcp__docs__search")).toBe("hidden");
			expect(next.getToolExposure("mcp__linear__list")).toBe("direct");
			expect(next.getToolExposure("calculator")).toBe("deferred");
			expect(next.getToolExposure("bash")).toBe("hidden");
			// Subsequent restarts keep the recorded overrides too.
			expect(next.getOverrides()).toEqual(savedLayers.overrides);
			// Persisted setter supersedes that overridden field without resurrecting it on later restarts.
			next.setShellCommandPrefix("persisted-prefix");
			expect(next.getOverrides().shellCommandPrefix).toBeUndefined();
		});

		it("falls back to the saved layer when disk settings.json is invalid JSON", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 60_000, theme: "dark" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ retry: { maxRetries: 2 } }));

			const original = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			original.applyOverrides({ shellCommandPrefix: "kept-override" });
			const savedLayers = {
				global: original.getGlobalSettings(),
				project: original.getProjectSettings(),
				overrides: original.getOverrides(),
			};

			writeFileSync(join(agentDir, "settings.json"), "{ broken json");
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ retry: { maxRetries: 8 } }));

			const next = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			const refreshed = next.refreshWorkingSessionSettings(savedLayers);
			next.restoreWorkingSession(refreshed.settings, refreshed.settingsLayers);

			expect(next.drainErrors()).toHaveLength(1);
			expect(next.getHttpIdleTimeoutMs()).toBe(60_000);
			expect(next.getTheme()).toBe("dark");
			expect(next.getRetrySettings().maxRetries).toBe(8);
			expect(next.getShellCommandPrefix()).toBe("kept-override");
		});

		it("invalidates active working-session reservations on changelog fork commit and radius intro setters", () => {
			const settings = SettingsManager.create(projectDir, agentDir);
			let mutations = 0;
			settings.beforeMutation = () => {
				mutations += 1;
			};

			settings.setLastChangelogForkCommit("abc1234");
			settings.setRadiusIntroShown();
			expect(mutations).toBe(2);
		});

		it("keeps global radiusIntroShown true even when project settings declare radiusIntroShown false", async () => {
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ radiusIntroShown: false }));
			const settings = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(settings.getRadiusIntroShown()).toBe(false);

			settings.setRadiusIntroShown();
			await settings.flush();

			const reopened = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(reopened.getRadiusIntroShown()).toBe(true);
		});
	});

	describe("queue delivery mode defaults (PIF-494)", () => {
		it("defaults steeringMode to all and followUpMode to one-at-a-time while preserving explicit values", () => {
			const defaults = SettingsManager.create(projectDir, agentDir);
			expect(defaults.getSteeringMode()).toBe("all");
			expect(defaults.getFollowUpMode()).toBe("one-at-a-time");

			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ steeringMode: "one-at-a-time", followUpMode: "all" }),
			);
			const explicit = SettingsManager.create(projectDir, agentDir);
			expect(explicit.getSteeringMode()).toBe("one-at-a-time");
			expect(explicit.getFollowUpMode()).toBe("all");

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ queueMode: "one-at-a-time" }));
			const migrated = SettingsManager.create(projectDir, agentDir);
			expect(migrated.getSteeringMode()).toBe("one-at-a-time");
			expect(migrated.getFollowUpMode()).toBe("one-at-a-time");
		});
	});
});
