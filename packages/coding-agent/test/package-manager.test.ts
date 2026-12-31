import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { pathEndsWith, usePackageManager } from "./package-manager.test-fixtures.ts";

let tempDir: string;
let agentDir: string;
let settingsManager: SettingsManager;
let packageManager: DefaultPackageManager;
usePackageManager((fixture) => {
	({ tempDir, agentDir, settingsManager, packageManager } = fixture);
});

describe("resolve", () => {
	it("returns no resources when none are configured or present", async () => {
		await expect(packageManager.resolve()).resolves.toEqual({
			extensions: [],
			prompts: [],
			themes: [],
			skills: [],
			installFailures: [],
		});
	});

	it.each(["user", "project"])("resolves relative extension paths from %s settings", async (scope) => {
		const base = scope === "user" ? agentDir : join(tempDir, ".pi");
		const extPath = join(base, "extensions", "my-extension.ts");
		mkdirSync(join(base, "extensions"), { recursive: true });
		writeFileSync(extPath, "export default function() {}");
		if (scope === "user") settingsManager.setExtensionPaths(["extensions/my-extension.ts"]);
		else settingsManager.setProjectExtensionPaths(["extensions/my-extension.ts"]);

		const result = await packageManager.resolve();
		expect(result.extensions).toMatchObject([{ path: extPath, enabled: true }]);
	});

	it("should resolve built-in extensions with user exclusions and project overrides", async () => {
		const pm = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
			builtinExtensions: ["mcp", "llama.cpp"],
		});
		const builtins = async () =>
			(await pm.resolve()).extensions.map((r) => [r.path, r.enabled, r.metadata.source, r.metadata.scope]);

		expect(await builtins()).toEqual([
			["builtin:mcp", true, "builtin", "user"],
			["builtin:llama.cpp", true, "builtin", "user"],
		]);

		settingsManager.setExtensionPaths(["-builtin:mcp"]);
		settingsManager.setProjectExtensionPaths(["+builtin:mcp", "-builtin:llama.cpp"]);
		expect(await builtins()).toEqual([
			["builtin:mcp", true, "builtin", "project"],
			["builtin:llama.cpp", false, "builtin", "project"],
		]);

		settingsManager.setProjectExtensionPaths([]);
		expect(await builtins()).toEqual([
			["builtin:mcp", false, "builtin", "user"],
			["builtin:llama.cpp", true, "builtin", "user"],
		]);
	});

	it("should resolve skill paths from settings", async () => {
		const skillDir = join(agentDir, "skills", "my-skill");
		mkdirSync(skillDir, { recursive: true });
		const skillFile = join(skillDir, "SKILL.md");
		writeFileSync(
			skillFile,
			`---
name: test-skill
description: A test skill
---
Content`,
		);

		settingsManager.setSkillPaths(["skills"]);

		const result = await packageManager.resolve();
		// Skills with SKILL.md are returned as file paths
		expect(result.skills.some((r) => r.path === skillFile && r.enabled)).toBe(true);
	});

	it("should auto-discover root markdown skills from .pi skill dirs", async () => {
		const skillFile = join(agentDir, "skills", "single-file.md");
		mkdirSync(join(agentDir, "skills"), { recursive: true });
		writeFileSync(
			skillFile,
			`---
name: single-file
description: A root markdown skill
---
Content`,
		);

		const result = await packageManager.resolve();
		expect(result.skills.some((r) => r.path === skillFile && r.enabled)).toBe(true);
	});

	it.each(["user", "project"])("discovers and disables a %s prompt", async (scope) => {
		const base = scope === "user" ? agentDir : join(tempDir, ".pi");
		const promptPath = join(base, "prompts", "auto.md");
		mkdirSync(join(base, "prompts"), { recursive: true });
		writeFileSync(promptPath, "Auto prompt");
		if (scope === "user") settingsManager.setPromptTemplatePaths(["!prompts/auto.md"]);
		else settingsManager.setProjectPromptTemplatePaths(["!prompts/auto.md"]);

		const result = await packageManager.resolve();
		expect(result.prompts).toMatchObject([{ path: promptPath, enabled: false }]);
	});

	it("should resolve symlinked user and project resources once", async () => {
		const sharedDir = join(tempDir, "shared-resources");
		const sharedExtensionsDir = join(sharedDir, "extensions");
		const sharedSkillsDir = join(sharedDir, "skills");
		const sharedPromptsDir = join(sharedDir, "prompts");
		const sharedThemesDir = join(sharedDir, "themes");
		mkdirSync(sharedExtensionsDir, { recursive: true });
		mkdirSync(sharedSkillsDir, { recursive: true });
		mkdirSync(sharedPromptsDir, { recursive: true });
		mkdirSync(sharedThemesDir, { recursive: true });

		writeFileSync(join(sharedExtensionsDir, "shared.ts"), "export default function() {}");
		mkdirSync(join(sharedSkillsDir, "shared-skill"), { recursive: true });
		writeFileSync(
			join(sharedSkillsDir, "shared-skill", "SKILL.md"),
			`---
name: shared-skill
description: Shared skill
---
Content`,
		);
		writeFileSync(join(sharedPromptsDir, "shared.md"), "Shared prompt");
		writeFileSync(join(sharedThemesDir, "shared.json"), JSON.stringify({ name: "shared-theme" }));

		mkdirSync(join(agentDir), { recursive: true });
		mkdirSync(join(tempDir, ".pi"), { recursive: true });
		symlinkSync(sharedExtensionsDir, join(agentDir, "extensions"), "dir");
		symlinkSync(sharedSkillsDir, join(agentDir, "skills"), "dir");
		symlinkSync(sharedPromptsDir, join(agentDir, "prompts"), "dir");
		symlinkSync(sharedThemesDir, join(agentDir, "themes"), "dir");
		symlinkSync(sharedExtensionsDir, join(tempDir, ".pi", "extensions"), "dir");
		symlinkSync(sharedSkillsDir, join(tempDir, ".pi", "skills"), "dir");
		symlinkSync(sharedPromptsDir, join(tempDir, ".pi", "prompts"), "dir");
		symlinkSync(sharedThemesDir, join(tempDir, ".pi", "themes"), "dir");

		const result = await packageManager.resolve();

		expect({
			extensions: result.extensions.length,
			skills: result.skills.length,
			prompts: result.prompts.length,
			themes: result.themes.length,
		}).toEqual({
			extensions: 1,
			skills: 1,
			prompts: 1,
			themes: 1,
		});

		// Project auto-discovered has higher precedence than user auto-discovered,
		// so the surviving entry should be scoped to project.
		expect(result.extensions[0].metadata.scope).toBe("project");
		expect(result.skills[0].metadata.scope).toBe("project");
		expect(result.prompts[0].metadata.scope).toBe("project");
		expect(result.themes[0].metadata.scope).toBe("project");
	});

	it("should resolve directory with package.json pi.extensions in extensions setting", async () => {
		// Create a package with pi.extensions in package.json
		const pkgDir = join(tempDir, "my-extensions-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "my-extensions-pkg",
				pi: {
					extensions: ["./extensions/clip.ts", "./extensions/cost.ts"],
				},
			}),
		);
		writeFileSync(join(pkgDir, "extensions", "clip.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "cost.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "helper.ts"), "export const x = 1;"); // Not in manifest, shouldn't be loaded

		// Add the directory to extensions setting (not packages setting)
		settingsManager.setExtensionPaths([pkgDir]);

		const result = await packageManager.resolve();

		// Should find the extensions declared in package.json pi.extensions
		expect(result.extensions.some((r) => r.path === join(pkgDir, "extensions", "clip.ts") && r.enabled)).toBe(true);
		expect(result.extensions.some((r) => r.path === join(pkgDir, "extensions", "cost.ts") && r.enabled)).toBe(true);

		// Should NOT find helper.ts (not declared in manifest)
		expect(result.extensions.some((r) => pathEndsWith(r.path, "helper.ts"))).toBe(false);
	});
});

describe("auto-discovered skill metadata", () => {
	it.each([
		{ scope: "user", baseParts: ["agent"], name: "user-pi" },
		{ scope: "project", baseParts: [".pi"], name: "project-pi" },
		{ scope: "user", baseParts: [".agents"], name: "user-agents" },
	])("uses $name's discovery root as its $scope base directory", async ({ scope, baseParts, name }) => {
		const baseDir = join(tempDir, ...baseParts);
		const skillDir = join(baseDir, "skills", name);
		mkdirSync(skillDir, { recursive: true });
		const skillPath = join(skillDir, "SKILL.md");
		writeFileSync(skillPath, `---\nname: ${name}\ndescription: Test skill\n---\n`);

		const result = await packageManager.resolve();
		expect(result.skills.find((resource) => resource.path === skillPath)?.metadata).toMatchObject({
			source: "auto",
			scope,
			baseDir,
		});
	});

	it("should use each project .agents dir as baseDir for project .agents skills", async () => {
		const repoRoot = join(tempDir, "repo");
		const nestedCwd = join(repoRoot, "packages", "feature");
		mkdirSync(nestedCwd, { recursive: true });
		mkdirSync(join(repoRoot, ".git"), { recursive: true });

		const repoAgentsBaseDir = join(repoRoot, ".agents");
		const repoSkill = join(repoAgentsBaseDir, "skills", "repo", "SKILL.md");
		mkdirSync(join(repoAgentsBaseDir, "skills", "repo"), { recursive: true });
		writeFileSync(repoSkill, "---\nname: repo\ndescription: repo\n---\n");

		const packageAgentsBaseDir = join(repoRoot, "packages", ".agents");
		const packageSkill = join(packageAgentsBaseDir, "skills", "package", "SKILL.md");
		mkdirSync(join(packageAgentsBaseDir, "skills", "package"), { recursive: true });
		writeFileSync(packageSkill, "---\nname: package\ndescription: package\n---\n");

		const pm = new DefaultPackageManager({
			cwd: nestedCwd,
			agentDir,
			settingsManager,
		});

		const result = await pm.resolve();
		const resolvedRepoSkill = result.skills.find((r) => r.path === repoSkill);
		const resolvedPackageSkill = result.skills.find((r) => r.path === packageSkill);

		expect(resolvedRepoSkill?.metadata.source).toBe("auto");
		expect(resolvedRepoSkill?.metadata.scope).toBe("project");
		expect(resolvedRepoSkill?.metadata.baseDir).toBe(repoAgentsBaseDir);
		expect(resolvedPackageSkill?.metadata.source).toBe("auto");
		expect(resolvedPackageSkill?.metadata.scope).toBe("project");
		expect(resolvedPackageSkill?.metadata.baseDir).toBe(packageAgentsBaseDir);
	});
});

describe(".agents/skills auto-discovery", () => {
	it("should scan .agents/skills from cwd up to git repo root", async () => {
		// The fixture's tempDir is HOME, whose .agents skills are always user-scoped.
		const workspace = join(tempDir, "workspace");
		const repoRoot = join(workspace, "repo");
		const nestedCwd = join(repoRoot, "packages", "feature");
		mkdirSync(nestedCwd, { recursive: true });
		mkdirSync(join(repoRoot, ".git"), { recursive: true });

		const aboveRepoSkillDir = join(workspace, ".agents", "skills", "above-repo");
		const aboveRepoSkill = join(aboveRepoSkillDir, "SKILL.md");
		mkdirSync(aboveRepoSkillDir, { recursive: true });
		writeFileSync(aboveRepoSkill, "---\nname: above-repo\ndescription: above\n---\n");

		const repoRootSkill = join(repoRoot, ".agents", "skills", "repo-root", "SKILL.md");
		mkdirSync(join(repoRoot, ".agents", "skills", "repo-root"), { recursive: true });
		writeFileSync(repoRootSkill, "---\nname: repo-root\ndescription: repo\n---\n");

		const nestedSkill = join(repoRoot, "packages", ".agents", "skills", "nested", "SKILL.md");
		mkdirSync(join(repoRoot, "packages", ".agents", "skills", "nested"), { recursive: true });
		writeFileSync(nestedSkill, "---\nname: nested\ndescription: nested\n---\n");

		const pm = new DefaultPackageManager({
			cwd: nestedCwd,
			agentDir,
			settingsManager,
		});

		const result = await pm.resolve();
		expect(result.skills.some((r) => r.path === repoRootSkill && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === nestedSkill && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === aboveRepoSkill)).toBe(false);
	});

	it("should scan .agents/skills up to filesystem root when not in a git repo", async () => {
		const nonRepoRoot = join(tempDir, "non-repo");
		const nestedCwd = join(nonRepoRoot, "a", "b");
		mkdirSync(nestedCwd, { recursive: true });

		const rootSkill = join(nonRepoRoot, ".agents", "skills", "root", "SKILL.md");
		mkdirSync(join(nonRepoRoot, ".agents", "skills", "root"), { recursive: true });
		writeFileSync(rootSkill, "---\nname: root\ndescription: root\n---\n");

		const middleSkill = join(nonRepoRoot, "a", ".agents", "skills", "middle", "SKILL.md");
		mkdirSync(join(nonRepoRoot, "a", ".agents", "skills", "middle"), { recursive: true });
		writeFileSync(middleSkill, "---\nname: middle\ndescription: middle\n---\n");

		const pm = new DefaultPackageManager({
			cwd: nestedCwd,
			agentDir,
			settingsManager,
		});

		const result = await pm.resolve();
		expect(result.skills.some((r) => r.path === rootSkill && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === middleSkill && r.enabled)).toBe(true);
	});

	it("should ignore root markdown files in .agents/skills but discover nested markdown skills", async () => {
		const agentsSkillsDir = join(tempDir, ".agents", "skills");
		mkdirSync(join(agentsSkillsDir, "nested-skill"), { recursive: true });
		mkdirSync(join(agentsSkillsDir, "third-party"), { recursive: true });
		mkdirSync(join(agentsSkillsDir, "third-party", "vendor", "pack"), { recursive: true });
		const rootSkill = join(agentsSkillsDir, "root-file.md");
		const nestedSkill = join(agentsSkillsDir, "nested-skill", "SKILL.md");
		const nestedMarkdownSkill = join(agentsSkillsDir, "third-party", "child-skill.md");
		const deeplyNestedMarkdownSkill = join(agentsSkillsDir, "third-party", "vendor", "pack", "deep-skill.md");
		writeFileSync(rootSkill, "---\nname: root-file\ndescription: Root markdown file\n---\n");
		writeFileSync(nestedSkill, "---\nname: nested-skill\ndescription: Nested skill\n---\n");
		writeFileSync(nestedMarkdownSkill, "---\nname: child-skill\ndescription: Nested markdown skill\n---\n");
		writeFileSync(deeplyNestedMarkdownSkill, "---\nname: deep-skill\ndescription: Deep markdown skill\n---\n");

		const pm = new DefaultPackageManager({
			cwd: join(tempDir, "work"),
			agentDir,
			settingsManager,
		});
		mkdirSync(join(tempDir, "work"), { recursive: true });

		const result = await pm.resolve();
		expect(result.skills.some((r) => r.path === rootSkill)).toBe(false);
		expect(result.skills.some((r) => r.path === nestedSkill && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === nestedMarkdownSkill && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === deeplyNestedMarkdownSkill && r.enabled)).toBe(true);
	});

	it("should keep ~/.agents/skills user-scoped when cwd is under home in a non-git directory", async () => {
		const cwd = join(tempDir, "scratch", "nested");
		const localAgentDir = join(tempDir, ".pi", "agent");
		const localSettingsManager = SettingsManager.inMemory();
		mkdirSync(cwd, { recursive: true });
		mkdirSync(localAgentDir, { recursive: true });

		const homeSkill = join(tempDir, ".agents", "skills", "home-skill", "SKILL.md");
		mkdirSync(join(tempDir, ".agents", "skills", "home-skill"), { recursive: true });
		writeFileSync(homeSkill, "---\nname: home-skill\ndescription: home\n---\n");

		const pm = new DefaultPackageManager({
			cwd,
			agentDir: localAgentDir,
			settingsManager: localSettingsManager,
		});

		const result = await pm.resolve();
		const matchingSkills = result.skills.filter((r) => r.path === homeSkill);
		expect(matchingSkills).toHaveLength(1);
		expect(matchingSkills[0]?.enabled).toBe(true);
		expect(matchingSkills[0]?.metadata.scope).toBe("user");
		expect(matchingSkills[0]?.metadata.source).toBe("auto");
	});

	it("should dedupe user skill entries when ~/.pi/agent/skills is a symlink to ~/.agents/skills", async () => {
		const agentSkillsDir = join(agentDir, "skills");
		const agentsSkillsDir = join(tempDir, ".agents", "skills");
		mkdirSync(agentsSkillsDir, { recursive: true });
		// Use junction on Windows to avoid EPERM when symlink privileges are unavailable.
		const directoryLinkType = process.platform === "win32" ? "junction" : "dir";
		symlinkSync(agentsSkillsDir, agentSkillsDir, directoryLinkType);

		const skillPath = join(agentsSkillsDir, "foo", "SKILL.md");
		mkdirSync(join(agentsSkillsDir, "foo"), { recursive: true });
		writeFileSync(skillPath, "---\nname: foo\ndescription: foo\n---\n");

		const result = await packageManager.resolve();
		const fooSkills = result.skills.filter((r) => pathEndsWith(r.path, "foo/SKILL.md"));

		expect(fooSkills).toHaveLength(1);
	});
});

describe("ignore files", () => {
	it.each([
		["venv\n__pycache__\n", "venv/bad-skill"],
		["f*o/*/*\n", "foo/b/c"],
	])("should respect .gitignore pattern %j in skill directories", async (pattern, ignoredPath) => {
		const skillsDir = join(agentDir, "skills");
		mkdirSync(skillsDir, { recursive: true });
		writeFileSync(join(skillsDir, ".gitignore"), pattern);

		const goodSkillDir = join(skillsDir, "good-skill");
		mkdirSync(goodSkillDir, { recursive: true });
		writeFileSync(join(goodSkillDir, "SKILL.md"), "---\nname: good-skill\ndescription: Good\n---\nContent");

		const ignoredSkillDir = join(skillsDir, ignoredPath);
		mkdirSync(ignoredSkillDir, { recursive: true });
		writeFileSync(join(ignoredSkillDir, "SKILL.md"), "---\nname: bad-skill\ndescription: Bad\n---\nContent");

		settingsManager.setSkillPaths(["skills"]);

		const result = await packageManager.resolve();
		expect(result.skills.some((r) => r.path.includes("good-skill") && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === join(ignoredSkillDir, "SKILL.md"))).toBe(false);
	});

	it("should not apply parent .gitignore to .pi auto-discovery", async () => {
		writeFileSync(join(tempDir, ".gitignore"), ".pi\n");

		const skillDir = join(tempDir, ".pi", "skills", "auto-skill");
		mkdirSync(skillDir, { recursive: true });
		const skillPath = join(skillDir, "SKILL.md");
		writeFileSync(skillPath, "---\nname: auto-skill\ndescription: Auto\n---\nContent");

		const result = await packageManager.resolve();
		expect(result.skills.some((r) => r.path === skillPath && r.enabled)).toBe(true);
	});
});

describe("resolveExtensionSources", () => {
	// A Unicode space inside a name is part of it (U+3000 in Japanese and Chinese names); outer whitespace is trimmed.
	it("keeps a Unicode space inside an extension path, and trims outer whitespace", async () => {
		for (const name of ["test\u3000code.ts", "\u3000code.ts"]) {
			writeFileSync(join(tempDir, name), "");
		}
		writeFileSync(join(tempDir, "code.ts"), "");
		for (const [given, expected] of [
			["test\u3000code.ts", "test\u3000code.ts"],
			["\u3000code.ts", "code.ts"],
		]) {
			const result = await packageManager.resolveExtensionSources([given], { temporary: true });
			expect(result.extensions.map((resource) => resource.path)).toEqual([join(tempDir, expected)]);
		}
	});

	it("should resolve local paths", async () => {
		const extPath = join(tempDir, "ext.ts");
		writeFileSync(extPath, "export default function() {}");

		const result = await packageManager.resolveExtensionSources([extPath]);
		expect(result.extensions.some((r) => r.path === extPath && r.enabled)).toBe(true);
	});

	it("should handle directories with pi manifest", async () => {
		const pkgDir = join(tempDir, "my-package");
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "my-package",
				pi: {
					extensions: ["./src/index.ts"],
					skills: ["./skills"],
				},
			}),
		);
		mkdirSync(join(pkgDir, "src"), { recursive: true });
		writeFileSync(join(pkgDir, "src", "index.ts"), "export default function() {}");
		mkdirSync(join(pkgDir, "skills", "my-skill"), { recursive: true });
		writeFileSync(
			join(pkgDir, "skills", "my-skill", "SKILL.md"),
			"---\nname: my-skill\ndescription: Test\n---\nContent",
		);

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.extensions.some((r) => r.path === join(pkgDir, "src", "index.ts") && r.enabled)).toBe(true);
		// Skills with SKILL.md are returned as file paths
		expect(result.skills.some((r) => r.path === join(pkgDir, "skills", "my-skill", "SKILL.md") && r.enabled)).toBe(
			true,
		);
	});

	it("should keep pi manifest entries with leading tilde package-relative", async () => {
		const pkgDir = join(tempDir, "tilde-manifest-package");
		const directExtensionPath = join(pkgDir, "~extensions", "main.ts");
		const slashExtensionPath = join(pkgDir, "~", "extensions", "alt.ts");
		const directSkillPath = join(pkgDir, "~skills", "direct-skill", "SKILL.md");
		const slashSkillPath = join(pkgDir, "~", "skills", "slash-skill", "SKILL.md");

		mkdirSync(join(pkgDir, "~extensions"), { recursive: true });
		mkdirSync(join(pkgDir, "~", "extensions"), { recursive: true });
		mkdirSync(join(pkgDir, "~skills", "direct-skill"), { recursive: true });
		mkdirSync(join(pkgDir, "~", "skills", "slash-skill"), { recursive: true });
		writeFileSync(directExtensionPath, "export default function() {}");
		writeFileSync(slashExtensionPath, "export default function() {}");
		writeFileSync(directSkillPath, "---\nname: direct-skill\ndescription: Direct\n---\nContent");
		writeFileSync(slashSkillPath, "---\nname: slash-skill\ndescription: Slash\n---\nContent");
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "tilde-manifest-package",
				pi: {
					extensions: ["~extensions/main.ts", "~/extensions/alt.ts"],
					skills: ["~skills", "~/skills"],
				},
			}),
		);

		const result = await packageManager.resolveExtensionSources([pkgDir]);

		expect(result.extensions.some((r) => r.path === directExtensionPath && r.enabled)).toBe(true);
		expect(result.extensions.some((r) => r.path === slashExtensionPath && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === directSkillPath && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === slashSkillPath && r.enabled)).toBe(true);
	});

	it.each([
		{ state: "explicit", manifestPath: "docs/CHANGELOG.md", expectedPath: "docs/CHANGELOG.md" },
		{ state: "conventional", manifestPath: undefined, expectedPath: "CHANGELOG.md" },
		{ state: "outside the package", manifestPath: "../CHANGELOG.md", expectedPath: undefined },
	])("resolves a changelog that is $state without blocking autodiscovery", async ({ manifestPath, expectedPath }) => {
		const pkgDir = join(tempDir, "changelog-package");
		const extensionPath = join(pkgDir, "extensions", "index.ts");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		mkdirSync(join(pkgDir, "docs"));
		writeFileSync(extensionPath, "export default function() {}");
		writeFileSync(join(pkgDir, "CHANGELOG.md"), "## [1.0.0]\n\n- Default");
		writeFileSync(join(pkgDir, "docs", "CHANGELOG.md"), "## [1.0.0]\n\n- Explicit");
		writeFileSync(join(tempDir, "CHANGELOG.md"), "## [1.0.0]\n\n- Outside");
		if (manifestPath) {
			writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ pi: { changelogPath: manifestPath } }));
		}

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.extensions).toMatchObject([{ path: extensionPath, enabled: true }]);
		expect(result.extensions[0]?.metadata.changelogPath).toBe(expectedPath ? join(pkgDir, expectedPath) : undefined);
	});

	it("should handle directories with auto-discovery layout", async () => {
		const pkgDir = join(tempDir, "auto-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		mkdirSync(join(pkgDir, "themes"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "main.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "themes", "dark.json"), "{}");

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.extensions.some((r) => pathEndsWith(r.path, "main.ts") && r.enabled)).toBe(true);
		expect(result.themes.some((r) => pathEndsWith(r.path, "dark.json") && r.enabled)).toBe(true);
	});

	it("should stop recursing when a package skill directory contains SKILL.md", async () => {
		const pkgDir = join(tempDir, "skill-root-pkg");
		mkdirSync(join(pkgDir, "skills", "root-skill", "nested-skill"), { recursive: true });
		const rootSkill = join(pkgDir, "skills", "root-skill", "SKILL.md");
		const nestedSkill = join(pkgDir, "skills", "root-skill", "nested-skill", "SKILL.md");
		writeFileSync(rootSkill, "---\nname: root-skill\ndescription: Root skill\n---\n");
		writeFileSync(nestedSkill, "---\nname: nested-skill\ndescription: Nested skill\n---\n");

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.skills.some((r) => r.path === rootSkill && r.enabled)).toBe(true);
		expect(result.skills.some((r) => r.path === nestedSkill)).toBe(false);
	});
});

describe("multi-file extension discovery (issue #1102)", () => {
	it("loads top-level files and index.ts entry points without loading helper modules", async () => {
		const pkgDir = join(tempDir, "multifile-pkg");
		const extensions = join(pkgDir, "extensions");
		mkdirSync(join(extensions, "subagent"), { recursive: true });
		writeFileSync(join(extensions, "subagent", "index.ts"), 'export { default } from "./helper.ts";');
		writeFileSync(join(extensions, "subagent", "helper.ts"), "export default function() {}");
		writeFileSync(join(extensions, "standalone.ts"), "export default function() {}");

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(
			result.extensions
				.filter((resource) => resource.enabled)
				.map((resource) => resource.path)
				.sort(),
		).toEqual([join(extensions, "standalone.ts"), join(extensions, "subagent", "index.ts")].sort());
	});

	it("should respect package.json pi.extensions manifest in subdirectories", async () => {
		const pkgDir = join(tempDir, "manifest-subdir-pkg");
		mkdirSync(join(pkgDir, "extensions", "custom"), { recursive: true });

		// Subdirectory with its own manifest
		writeFileSync(
			join(pkgDir, "extensions", "custom", "package.json"),
			JSON.stringify({
				pi: {
					extensions: ["./main.ts"],
				},
			}),
		);
		writeFileSync(join(pkgDir, "extensions", "custom", "main.ts"), "export default function(api) {}");
		writeFileSync(join(pkgDir, "extensions", "custom", "utils.ts"), "export const util = 1;");

		const result = await packageManager.resolveExtensionSources([pkgDir]);

		// Should find main.ts declared in manifest
		expect(result.extensions.some((r) => pathEndsWith(r.path, "custom/main.ts") && r.enabled)).toBe(true);

		// Should NOT find utils.ts (not declared in manifest)
		expect(result.extensions.some((r) => pathEndsWith(r.path, "utils.ts"))).toBe(false);
	});

	it("should skip subdirectories without index.ts or manifest", async () => {
		const pkgDir = join(tempDir, "no-entry-pkg");
		mkdirSync(join(pkgDir, "extensions", "broken"), { recursive: true });

		// Subdirectory with no index.ts and no manifest
		writeFileSync(join(pkgDir, "extensions", "broken", "helper.ts"), "export const x = 1;");
		writeFileSync(join(pkgDir, "extensions", "broken", "another.ts"), "export const y = 2;");

		// Valid top-level extension
		writeFileSync(join(pkgDir, "extensions", "valid.ts"), "export default function(api) {}");

		const result = await packageManager.resolveExtensionSources([pkgDir]);

		// Should only find the valid top-level extension
		expect(result.extensions.some((r) => pathEndsWith(r.path, "valid.ts") && r.enabled)).toBe(true);
		expect(result.extensions.filter((r) => r.enabled).length).toBe(1);
	});
});
