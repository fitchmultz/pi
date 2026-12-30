import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ModelConfig } from "../src/core/model-config.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { DefaultPackageManager, type NpmSource, parsePackageSource } from "../src/core/package-manager.ts";
import type { ResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import {
	buildSessionContext,
	CURRENT_SESSION_VERSION,
	findMostRecentSession,
	loadEntriesFromFile,
	type SessionEntry,
	SessionManager,
	type SessionMessageEntry,
	sessionEntryToContextMessages,
} from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	getResolvedThemeColors,
	getThemeExportColors,
	initTheme,
	isLightTheme,
	setThemeInstance,
	Theme,
} from "../src/core/theme/theme.ts";
import { createThemeBgRecord, createThemeColorRecord } from "../src/core/theme/theme-tokens.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createStubResourceLoader(getExtensions: ResourceLoader["getExtensions"]): ResourceLoader {
	return {
		getExtensions,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

function createInMemoryTheme(appearance: "light" | "dark", accentHex: string): Theme {
	const fgColors = createThemeColorRecord((token) => (token === "accent" ? accentHex : "#334455"));
	const bgColors = createThemeBgRecord(() => (appearance === "light" ? "#fafafa" : "#101216"));
	return new Theme(fgColors, bgColors, "truecolor", {
		name: `in-memory-${appearance}`,
		appearance,
	});
}

class InspectablePackageManager extends DefaultPackageManager {
	managedNpmInstallPath(source: NpmSource, scope: "user" | "project" | "temporary"): string {
		return this.getManagedNpmInstallPath(source, scope);
	}
}

class LegacyFallbackPackageManager extends DefaultPackageManager {
	private readonly absentManagedPath: string;

	constructor(options: ConstructorParameters<typeof DefaultPackageManager>[0], absentManagedPath: string) {
		super(options);
		this.absentManagedPath = absentManagedPath;
	}

	protected override getManagedNpmInstallPath(): string {
		return this.absentManagedPath;
	}

	npmInstallPath(source: NpmSource): string {
		return this.getNpmInstallPath(source, "user");
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	initTheme("dark");
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("core runtime hardening (W2-S16)", () => {
	it.skipIf(process.platform === "win32")(
		"W2-S16-01: creates deferred session journals with 0o600 permissions in _persist()",
		() => {
			const dir = createTempDir("pi-w2-s16-01-");
			const session = SessionManager.create(dir, dir);
			session.appendModelChange("anthropic", "claude-sonnet-4-5");
			const file = session.getSessionFile();
			if (file === undefined) {
				throw new Error("Expected session file path");
			}
			expect(existsSync(file)).toBe(false);

			session.appendMessage(userMsg("private prompt"));
			expect(existsSync(file)).toBe(true);
			expect(statSync(file).mode & 0o777).toBe(0o600);
		},
	);

	it.skipIf(process.platform === "win32")(
		"W2-S16-02: creates deferred working-session journals with 0o600 permissions in flushWorkingSession()",
		() => {
			const dir = createTempDir("pi-w2-s16-02-");
			const session = SessionManager.create(dir, dir);
			session.appendModelChange("anthropic", "claude-sonnet-4-5");
			session.appendThinkingLevelChange("medium");
			const file = session.getSessionFile();
			if (file === undefined) {
				throw new Error("Expected session file path");
			}
			expect(existsSync(file)).toBe(false);

			session.flushWorkingSession();
			expect(existsSync(file)).toBe(true);
			expect(statSync(file).mode & 0o777).toBe(0o600);
		},
	);

	it("W2-S16-03: skips broken symlinks in findMostRecentSession() instead of hiding valid sessions", () => {
		const dir = createTempDir("pi-w2-s16-03-");
		const projectDir = join(dir, "project");
		mkdirSync(projectDir, { recursive: true });
		const validFile = join(dir, "valid.jsonl");
		writeFileSync(
			validFile,
			`${JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "valid-session",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: projectDir,
			})}\n`,
		);
		symlinkSync(join(dir, "missing-target.jsonl"), join(dir, "zzz-broken.jsonl"));

		expect(findMostRecentSession(dir)).toBe(validFile);
		expect(findMostRecentSession(dir, projectDir)).toBe(validFile);
	});

	it("W2-S16-05: handles malformed JSONL message entries lacking valid message objects without TypeError", async () => {
		const dir = createTempDir("pi-w2-s16-05-");
		const file = join(dir, "malformed-messages.jsonl");
		const lines = [
			JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "malformed-msg-session",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: dir,
			}),
			JSON.stringify({
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "hello", timestamp: 1000 },
			}),
			JSON.stringify({
				type: "message",
				id: "bad-missing",
				parentId: "u1",
				timestamp: "2026-01-01T00:00:02.000Z",
			}),
			JSON.stringify({
				type: "message",
				id: "bad-null",
				parentId: "bad-missing",
				timestamp: "2026-01-01T00:00:03.000Z",
				message: null,
			}),
			JSON.stringify({
				type: "message",
				id: "bad-primitive",
				parentId: "bad-null",
				timestamp: "2026-01-01T00:00:04.000Z",
				message: "not-an-object",
			}),
			JSON.stringify({
				type: "message",
				id: "bad-no-role",
				parentId: "bad-primitive",
				timestamp: "2026-01-01T00:00:05.000Z",
				message: { content: "missing role" },
			}),
			JSON.stringify({
				type: "message",
				id: "a1",
				parentId: "bad-no-role",
				timestamp: "2026-01-01T00:00:06.000Z",
				message: { ...assistantMsg("world"), timestamp: 2000 },
			}),
		];
		writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

		const loaded = loadEntriesFromFile(file);
		expect(loaded.map((entry) => entry.id)).toEqual(["malformed-msg-session", "u1", "a1"]);
		const loadedAssistant = loaded.at(2);
		if (loadedAssistant === undefined || loadedAssistant.type === "session") {
			throw new Error("Expected assistant entry");
		}
		expect(loadedAssistant.parentId).toBe("u1");

		const opened = SessionManager.open(file, dir);
		const ctx = opened.buildSessionContext();
		expect(ctx.messages.map((m) => m.role)).toEqual(["user", "assistant"]);

		// Forking a chained v3 journal also reconnects children past skipped malformed messages.
		const forkDir = join(dir, "fork-target");
		const forked = SessionManager.forkFrom(file, forkDir, forkDir);
		expect(forked.buildSessionContext().messages.map((m) => m.role)).toEqual(["user", "assistant"]);

		// Non-deferred (pre-v3 migration) path also preserves chained ancestry past skipped malformed messages.
		const v2File = join(dir, "malformed-v2-chain.jsonl");
		const v2Lines = [
			JSON.stringify({
				type: "session",
				version: 2,
				id: "malformed-v2-session",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: dir,
			}),
			JSON.stringify({
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "hello v2", timestamp: 1000 },
			}),
			JSON.stringify({
				type: "message",
				id: "bad-mid",
				parentId: "u1",
				timestamp: "2026-01-01T00:00:02.000Z",
			}),
			JSON.stringify({
				type: "message",
				id: "a1",
				parentId: "bad-mid",
				timestamp: "2026-01-01T00:00:03.000Z",
				message: { ...assistantMsg("world v2"), timestamp: 2000 },
			}),
		];
		writeFileSync(v2File, `${v2Lines.join("\n")}\n`, "utf8");
		const openedV2 = SessionManager.open(v2File, dir);
		expect(openedV2.buildSessionContext().messages.map((m) => m.role)).toEqual(["user", "assistant"]);

		const listed = await SessionManager.list(dir, dir);
		expect(listed).toHaveLength(2);
		expect(listed.find((s) => s.id === "malformed-msg-session")?.messageCount).toBe(2);

		const summaries = await SessionManager.listSummaries(dir, dir);
		expect(summaries).toHaveLength(2);
		expect(summaries.find((s) => s.id === "malformed-msg-session")?.messageCount).toBe(2);

		// Also verify direct helpers and in-memory preloaded malformed entries never crash with TypeError.
		const malformedEntry: SessionMessageEntry = {
			type: "message",
			id: "m-bad",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: { role: "user", content: "placeholder", timestamp: 1 },
		};
		Reflect.deleteProperty(malformedEntry, "message");
		const validEntry: SessionEntry = {
			type: "message",
			id: "m-ok",
			parentId: "m-bad",
			timestamp: "2026-01-01T00:00:02.000Z",
			message: { role: "user", content: "still ok", timestamp: 10 },
		};
		const compactionEntry: SessionEntry = {
			type: "compaction",
			id: "c1",
			parentId: "m-ok",
			timestamp: "2026-01-01T00:00:03.000Z",
			summary: "summary",
			firstKeptEntryId: "m-bad",
			tokensBefore: 100,
		};

		expect(sessionEntryToContextMessages(malformedEntry)).toEqual([]);
		expect(() => buildSessionContext([malformedEntry, validEntry, compactionEntry])).not.toThrow();

		const inMemory = SessionManager.inMemory(dir, undefined, [malformedEntry]);
		expect(inMemory.hasSessionContextMessages()).toBe(false);
		expect(inMemory.buildSessionContext().messages).toEqual([]);
		expect(() => inMemory.appendContextEdit("m-bad", null)).toThrow(/does not contribute editable model content/);
	});

	it("W2-S16-07: disposes owned ModelRuntime on throw before or after awaiting modelRuntimePromise, never caller-owned", async () => {
		const dir = createTempDir("pi-w2-s16-07-");
		const cwd = join(dir, "cwd");
		const agentDir = join(dir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		// Case 1: throw BEFORE modelRuntimePromise is awaited (synchronous SettingsManager.create failure).
		const deferredRuntime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const deferredDisposeSpy = vi.spyOn(deferredRuntime, "dispose");
		const runtimeGate = Promise.withResolvers<ModelRuntime>();
		vi.spyOn(ModelRuntime, "create").mockReturnValueOnce(runtimeGate.promise);
		vi.spyOn(SettingsManager, "create").mockImplementationOnce(() => {
			throw new Error("settings boom before await");
		});

		await expect(createAgentSession({ cwd, agentDir, model: claudeSonnet45 })).rejects.toThrow(
			"settings boom before await",
		);
		expect(deferredDisposeSpy).not.toHaveBeenCalled();
		runtimeGate.resolve(deferredRuntime);
		await vi.waitFor(() => {
			expect(deferredDisposeSpy).toHaveBeenCalledTimes(1);
		});

		// Case 2: throw AFTER modelRuntimePromise is awaited and BEFORE new AgentSession(...) (invalid tools option).
		const ownedRuntime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const ownedDisposeSpy = vi.spyOn(ownedRuntime, "dispose");
		vi.spyOn(ModelRuntime, "create").mockResolvedValueOnce(ownedRuntime);

		await expect(
			createAgentSession({
				cwd,
				agentDir,
				model: claudeSonnet45,
				tools: ["+read", "bash"],
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: createStubResourceLoader(() => ({
					extensions: [],
					errors: [],
					runtime: createExtensionRuntime(),
				})),
			}),
		).rejects.toThrow(/Invalid tools option/);
		expect(ownedDisposeSpy).toHaveBeenCalledTimes(1);

		// Case 3: caller-supplied modelRuntime is NOT disposed when createAgentSession throws.
		const callerRuntime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const callerDisposeSpy = vi.spyOn(callerRuntime, "dispose");
		try {
			await expect(
				createAgentSession({
					cwd,
					agentDir,
					model: claudeSonnet45,
					modelRuntime: callerRuntime,
					tools: ["+read", "bash"],
					sessionManager: SessionManager.inMemory(cwd),
					settingsManager: SettingsManager.inMemory(),
					resourceLoader: createStubResourceLoader(() => ({
						extensions: [],
						errors: [],
						runtime: createExtensionRuntime(),
					})),
				}),
			).rejects.toThrow(/Invalid tools option/);
			expect(callerDisposeSpy).not.toHaveBeenCalled();
		} finally {
			await callerRuntime.dispose();
		}
	});

	it("W2-S16-08: disposes runtime and aborts sibling refreshes if startup refresh throws inside ModelRuntime.create()", async () => {
		const disposeSpy = vi.spyOn(ModelRuntime.prototype, "dispose");
		const originalLoad = ModelConfig.load.bind(ModelConfig);
		let loadCalls = 0;
		vi.spyOn(ModelConfig, "load").mockImplementation(async (modelsPath) => {
			loadCalls++;
			if (loadCalls === 2) {
				throw new Error("config reload failed during startup refresh");
			}
			return originalLoad(modelsPath);
		});

		await expect(
			ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath: null,
			}),
		).rejects.toThrow("config reload failed during startup refresh");
		expect(disposeSpy).toHaveBeenCalledTimes(1);

		// Verify sibling in-flight refresh signals receive abort from this.lifetime when refreshForStartup throws.
		let observedSiblingSignal: AbortSignal | undefined;
		const siblingReadStarted = Promise.withResolvers<undefined>();
		const store = new InMemoryCredentialStore();
		const originalRead = store.read.bind(store);
		vi.spyOn(store, "read").mockImplementation((id, options) => {
			if (id === "google" && !observedSiblingSignal && options?.signal) {
				observedSiblingSignal = options.signal;
				siblingReadStarted.resolve(undefined);
				return new Promise((_resolve, reject) => {
					options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
						once: true,
					});
				});
			}
			return originalRead(id, options);
		});

		vi.spyOn(ModelConfig, "load").mockImplementation(originalLoad);
		vi.spyOn(ModelRuntime.prototype, "refreshForStartup").mockImplementationOnce(async function (this: ModelRuntime) {
			const sibling = this.refresh({ allowNetwork: false, providers: ["google"] });
			void sibling.catch(() => {});
			await siblingReadStarted.promise;
			throw new Error("startup provider refresh failed");
		});

		await expect(
			ModelRuntime.create({
				startupProvider: "openai",
				credentials: store,
				modelsStore: new InMemoryModelsStore(),
				modelsPath: null,
			}),
		).rejects.toThrow("startup provider refresh failed");
		expect(observedSiblingSignal?.aborted).toBe(true);
	});

	it("W2-S16-09: supports in-memory theme instances in getResolvedThemeColors(), isLightTheme(), and getThemeExportColors()", () => {
		const lightTheme = createInMemoryTheme("light", "#123456");
		setThemeInstance(lightTheme);

		expect(getResolvedThemeColors().accent).toBe("#123456");
		expect(isLightTheme()).toBe(true);
		expect(getThemeExportColors()).toEqual({});
		expect(isLightTheme("dark")).toBe(false);

		const darkTheme = createInMemoryTheme("dark", "#abcdef");
		setThemeInstance(darkTheme);

		expect(getResolvedThemeColors().accent).toBe("#abcdef");
		expect(isLightTheme()).toBe(false);
		expect(getThemeExportColors()).toEqual({});
	});

	it("W2-S16-11 & W2-S16-12: enforces lexical containment in package manifest globs, exact entries, and resolveExtensionEntries while preserving '.' and symlinks inside root", async () => {
		const root = createTempDir("pi-w2-s16-11-12-");
		const cwd = join(root, "cwd");
		const agentDir = join(root, "agent");
		const outsideDir = join(root, "outside");
		const pkgDir = join(root, "pkg");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });
		mkdirSync(join(pkgDir, "good"), { recursive: true });
		mkdirSync(join(pkgDir, "prompts"), { recursive: true });
		mkdirSync(join(pkgDir, "sub-ext", "nested"), { recursive: true });

		const outsideExt = join(outsideDir, "escape.ts");
		const outsidePrompt = join(outsideDir, "escape.md");
		const linkedTarget = join(outsideDir, "linked-target.ts");
		writeFileSync(outsideExt, "export default function() {}");
		writeFileSync(outsidePrompt, "# outside prompt");
		writeFileSync(linkedTarget, "export default function() {}");
		writeFileSync(join(pkgDir, "good", "ok.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "prompts", "ok.md"), "# ok prompt");
		symlinkSync(linkedTarget, join(pkgDir, "linked-inside.ts"));

		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "containment-pkg",
				pi: {
					extensions: ["../outside/*.ts", "../outside/escape.ts", outsideExt, "./good/*.ts", "./linked-inside.ts"],
					prompts: ["../outside/*.md", "../outside/escape.md", "./prompts/*.md"],
				},
			}),
		);

		const settingsManager = SettingsManager.inMemory();
		const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		const resolved = await packageManager.resolveExtensionSources([pkgDir]);

		const extRelPaths = resolved.extensions.map((entry) => relative(pkgDir, entry.path));
		expect(extRelPaths).toContain(join("good", "ok.ts"));
		expect(extRelPaths).toContain("linked-inside.ts");
		expect(resolved.extensions.some((entry) => entry.path === outsideExt)).toBe(false);
		expect(resolved.prompts.map((entry) => relative(pkgDir, entry.path))).toEqual([join("prompts", "ok.md")]);

		// Allow "." to target package root itself for manifest entries.
		const dotPkgDir = join(root, "dot-pkg");
		mkdirSync(dotPkgDir, { recursive: true });
		writeFileSync(join(dotPkgDir, "index.ts"), "export default function() {}");
		writeFileSync(join(dotPkgDir, "SKILL.md"), "---\nname: dot-skill\ndescription: Root skill\n---\n");
		writeFileSync(
			join(dotPkgDir, "package.json"),
			JSON.stringify({
				name: "dot-pkg",
				pi: { extensions: ["."], skills: ["."] },
			}),
		);
		const dotResolved = await packageManager.resolveExtensionSources([dotPkgDir]);
		expect(dotResolved.extensions.map((entry) => entry.path)).toEqual([dotPkgDir]);
		expect(dotResolved.skills.map((entry) => entry.path)).toEqual([join(dotPkgDir, "SKILL.md")]);

		// Sibling resolveExtensionEntries() via convention extensions/<subdir>/package.json must block traversal.
		const convPkgDir = join(root, "conv-pkg");
		const subExtDir = join(convPkgDir, "extensions", "sub-ext");
		mkdirSync(subExtDir, { recursive: true });
		writeFileSync(join(subExtDir, "entry.ts"), "export default function() {}");
		writeFileSync(
			join(subExtDir, "package.json"),
			JSON.stringify({
				name: "sub-ext",
				pi: { extensions: ["../../../outside/escape.ts", outsideExt, "./entry.ts"] },
			}),
		);
		const convResolved = await packageManager.resolveExtensionSources([convPkgDir]);
		expect(convResolved.extensions.map((entry) => entry.path)).toEqual([join(subExtDir, "entry.ts")]);
	});

	it("W2-S16-13: validates npm package names in parseNpmSpec() and confines managed and legacy npm install paths", () => {
		const root = createTempDir("pi-w2-s16-13-");
		const cwd = join(root, "cwd");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		for (const invalid of [
			"npm:../../outside",
			"npm:../../outside@1.0.0",
			"npm:@scope/../../outside",
			"npm:@../pkg",
			"npm:.",
			"npm:..",
			"npm:.hidden",
			"npm:_private",
			"npm:--registry=https://evil.test",
			"npm:foo/bar",
			"npm:@scope",
			"npm:@scope/",
			"npm:@/pkg",
			"npm:",
			"npm:foo@",
			`npm:${"a".repeat(215)}`,
		]) {
			expect(() => parsePackageSource(invalid), invalid).toThrow(/Invalid npm package/);
		}

		expect(parsePackageSource("npm:left-pad@1.2.3")).toMatchObject({
			type: "npm",
			name: "left-pad",
			version: "1.2.3",
			pinned: true,
		});
		expect(parsePackageSource("npm:@scope/my_pkg.v1@^2.0.0")).toMatchObject({
			type: "npm",
			name: "@scope/my_pkg.v1",
			version: "^2.0.0",
			pinned: false,
		});

		const settingsManager = SettingsManager.inMemory();
		const manager = new InspectablePackageManager({ cwd, agentDir, settingsManager });

		const forgedTraversal: NpmSource = {
			type: "npm",
			spec: "../../outside",
			name: "../../outside",
			pinned: false,
		};
		for (const scope of ["user", "project", "temporary"] as const) {
			expect(() => manager.managedNpmInstallPath(forgedTraversal, scope), scope).toThrow(
				/outside package install root/,
			);
		}

		const forgedDot: NpmSource = {
			type: "npm",
			spec: ".",
			name: ".",
			pinned: false,
		};
		expect(() => manager.managedNpmInstallPath(forgedDot, "user")).toThrow(/package install root/);

		// Verify getLegacyGlobalNpmInstallPath() refuses escaping global node_modules even if target exists on disk.
		const fakeGlobalRoot = join(root, "global", "node_modules");
		const outsideTarget = join(root, "outside");
		mkdirSync(fakeGlobalRoot, { recursive: true });
		mkdirSync(outsideTarget, { recursive: true });
		const absentManagedPath = join(root, "managed-absent");
		const legacySettings = SettingsManager.inMemory({
			npmCommand: [process.execPath, "-e", `console.log(${JSON.stringify(fakeGlobalRoot)})`, "--"],
		});
		const legacyManager = new LegacyFallbackPackageManager(
			{ cwd, agentDir, settingsManager: legacySettings },
			absentManagedPath,
		);
		expect(legacyManager.npmInstallPath(forgedTraversal)).toBe(absentManagedPath);
		expect(legacyManager.npmInstallPath(forgedDot)).toBe(absentManagedPath);
	});

	it("W2-S16-14: disposes AgentSession and clears sessionRef when post-construction setup throws", async () => {
		const dir = createTempDir("pi-w2-s16-14-");
		const cwd = join(dir, "cwd");
		const agentDir = join(dir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		// Case 1: resourceLoader.getExtensions() throws after AgentSession construction.
		const runtime1 = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const runtime1DisposeSpy = vi.spyOn(runtime1, "dispose");
		vi.spyOn(ModelRuntime, "create").mockResolvedValueOnce(runtime1);
		const sessionDisposeSpy = vi.spyOn(AgentSession.prototype, "dispose");

		let sessionConstructed = false;
		vi.spyOn(AgentSession.prototype, "setPersistent").mockImplementationOnce(() => {
			sessionConstructed = true;
		});
		const flakyLoader = createStubResourceLoader(() => {
			if (sessionConstructed) {
				throw new Error("post-construction getExtensions failed");
			}
			return { extensions: [], errors: [], runtime: createExtensionRuntime() };
		});

		await expect(
			createAgentSession({
				cwd,
				agentDir,
				model: claudeSonnet45,
				persistent: true,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: flakyLoader,
			}),
		).rejects.toThrow("post-construction getExtensions failed");
		expect(sessionDisposeSpy).toHaveBeenCalledTimes(1);
		expect(runtime1DisposeSpy).toHaveBeenCalledTimes(1);

		// Case 2: setPersistent() throws after AgentSession construction and sessionRef.current is cleared.
		sessionDisposeSpy.mockClear();
		const runtime2 = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const runtime2DisposeSpy = vi.spyOn(runtime2, "dispose");
		vi.spyOn(ModelRuntime, "create").mockResolvedValueOnce(runtime2);
		const notifySpy = vi.spyOn(AgentSession.prototype, "notifyPromptProgress");
		let capturedAgent: AgentSession["agent"] | undefined;
		vi.spyOn(AgentSession.prototype, "setPersistent").mockImplementationOnce(function (this: AgentSession) {
			capturedAgent = this.agent;
			throw new Error("setPersistent boom");
		});

		await expect(
			createAgentSession({
				cwd,
				agentDir,
				model: claudeSonnet45,
				persistent: true,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: createStubResourceLoader(() => ({
					extensions: [],
					errors: [],
					runtime: createExtensionRuntime(),
				})),
			}),
		).rejects.toThrow("setPersistent boom");
		expect(sessionDisposeSpy).toHaveBeenCalledTimes(1);
		expect(runtime2DisposeSpy).toHaveBeenCalledTimes(1);
		if (capturedAgent === undefined) {
			throw new Error("Expected capturedAgent");
		}
		await capturedAgent.onProviderStreamEvent?.(
			{ type: "prompt_progress", phase: "prefill", completed: 1, total: 2 },
			claudeSonnet45,
		);
		expect(notifySpy).not.toHaveBeenCalled();
	});
});
