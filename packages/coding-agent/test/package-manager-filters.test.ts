import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import type { DefaultPackageManager, ResolvedResource } from "../src/core/package-manager.ts";
import type { SettingsManager } from "../src/core/settings-manager.ts";
import { mockPackageMethod, pathEndsWith, usePackageManager } from "./package-manager.test-fixtures.ts";

const isEnabled = (r: ResolvedResource, pathMatch: string, matchFn: "endsWith" | "includes" = "endsWith") => {
	const normalizedPath = r.path.replaceAll("\\", "/");
	const normalizedMatch = pathMatch;
	return matchFn === "endsWith"
		? normalizedPath.endsWith(normalizedMatch) && r.enabled
		: normalizedPath.includes(normalizedMatch) && r.enabled;
};

const isDisabled = (r: ResolvedResource, pathMatch: string, matchFn: "endsWith" | "includes" = "endsWith") => {
	const normalizedPath = r.path.replaceAll("\\", "/");
	const normalizedMatch = pathMatch;
	return matchFn === "endsWith"
		? normalizedPath.endsWith(normalizedMatch) && !r.enabled
		: normalizedPath.includes(normalizedMatch) && !r.enabled;
};

let tempDir: string;
let agentDir: string;
let settingsManager: SettingsManager;
let packageManager: DefaultPackageManager;
usePackageManager((fixture) => {
	({ tempDir, agentDir, settingsManager, packageManager } = fixture);
});

describe("pattern filtering in top-level arrays", () => {
	// #10765
	it("should expand ~ in exclusion and exact patterns", async () => {
		const skillsDir = join(tempDir, "extra", "skills");
		for (const name of ["keep", "glob-excluded", "exact-excluded"]) {
			mkdirSync(join(skillsDir, name), { recursive: true });
			writeFileSync(join(skillsDir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n`);
		}

		settingsManager.setSkillPaths(["~/extra/skills", "!~/extra/skills/glob-*", "-~/extra/skills/exact-excluded"]);

		const result = await packageManager.resolve();
		expect(result.skills.some((r) => isEnabled(r, "keep/SKILL.md"))).toBe(true);
		expect(result.skills.some((r) => isDisabled(r, "glob-excluded/SKILL.md"))).toBe(true);
		expect(result.skills.some((r) => isDisabled(r, "exact-excluded/SKILL.md"))).toBe(true);
	});

	it("should exclude extensions with ! pattern", async () => {
		const extDir = join(agentDir, "extensions");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(join(extDir, "keep.ts"), "export default function() {}");
		writeFileSync(join(extDir, "remove.ts"), "export default function() {}");

		settingsManager.setExtensionPaths(["extensions", "!**/remove.ts"]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isEnabled(r, "keep.ts"))).toBe(true);
		expect(result.extensions.some((r) => isDisabled(r, "remove.ts"))).toBe(true);
	});

	it("should filter themes with glob patterns", async () => {
		const themesDir = join(agentDir, "themes");
		mkdirSync(themesDir, { recursive: true });
		writeFileSync(join(themesDir, "dark.json"), "{}");
		writeFileSync(join(themesDir, "light.json"), "{}");
		writeFileSync(join(themesDir, "funky.json"), "{}");

		settingsManager.setThemePaths(["themes", "!funky.json"]);

		const result = await packageManager.resolve();
		expect(result.themes.some((r) => isEnabled(r, "dark.json"))).toBe(true);
		expect(result.themes.some((r) => isEnabled(r, "light.json"))).toBe(true);
		expect(result.themes.some((r) => isDisabled(r, "funky.json"))).toBe(true);
	});

	it("should filter prompts with exclusion pattern", async () => {
		const promptsDir = join(agentDir, "prompts");
		mkdirSync(promptsDir, { recursive: true });
		writeFileSync(join(promptsDir, "review.md"), "Review code");
		writeFileSync(join(promptsDir, "explain.md"), "Explain code");

		settingsManager.setPromptTemplatePaths(["prompts", "!explain.md"]);

		const result = await packageManager.resolve();
		expect(result.prompts.some((r) => isEnabled(r, "review.md"))).toBe(true);
		expect(result.prompts.some((r) => isDisabled(r, "explain.md"))).toBe(true);
	});

	it("should filter skills with exclusion pattern", async () => {
		const skillsDir = join(agentDir, "skills");
		mkdirSync(join(skillsDir, "good-skill"), { recursive: true });
		mkdirSync(join(skillsDir, "bad-skill"), { recursive: true });
		writeFileSync(
			join(skillsDir, "good-skill", "SKILL.md"),
			"---\nname: good-skill\ndescription: Good\n---\nContent",
		);
		writeFileSync(join(skillsDir, "bad-skill", "SKILL.md"), "---\nname: bad-skill\ndescription: Bad\n---\nContent");

		settingsManager.setSkillPaths(["skills", "!**/bad-skill"]);

		const result = await packageManager.resolve();
		expect(result.skills.some((r) => isEnabled(r, "good-skill", "includes"))).toBe(true);
		expect(result.skills.some((r) => isDisabled(r, "bad-skill", "includes"))).toBe(true);
	});
});

describe("pattern filtering in pi manifest", () => {
	it("should support glob patterns in manifest extensions", async () => {
		const pkgDir = join(tempDir, "manifest-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		mkdirSync(join(pkgDir, "node_modules/dep/extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "local.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "node_modules/dep/extensions", "remote.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "node_modules/dep/extensions", "skip.ts"), "export default function() {}");
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "manifest-pkg",
				pi: {
					extensions: ["extensions", "node_modules/dep/extensions", "!**/skip.ts"],
				},
			}),
		);

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.extensions.some((r) => isEnabled(r, "local.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "remote.ts"))).toBe(true);
		expect(result.extensions.some((r) => pathEndsWith(r.path, "skip.ts"))).toBe(false);
	});

	it("should support glob patterns in manifest skills", async () => {
		const pkgDir = join(tempDir, "skill-manifest-pkg");
		mkdirSync(join(pkgDir, "skills/good-skill"), { recursive: true });
		mkdirSync(join(pkgDir, "skills/bad-skill"), { recursive: true });
		writeFileSync(
			join(pkgDir, "skills/good-skill", "SKILL.md"),
			"---\nname: good-skill\ndescription: Good\n---\nContent",
		);
		writeFileSync(
			join(pkgDir, "skills/bad-skill", "SKILL.md"),
			"---\nname: bad-skill\ndescription: Bad\n---\nContent",
		);
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "skill-manifest-pkg",
				pi: {
					skills: ["skills", "!**/bad-skill"],
				},
			}),
		);

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.skills.some((r) => isEnabled(r, "good-skill", "includes"))).toBe(true);
		expect(result.skills.some((r) => r.path.includes("bad-skill"))).toBe(false);
	});

	it("should expand positive glob manifest entries before collecting skills", async () => {
		const pkgDir = join(tempDir, "skill-manifest-glob-pkg");
		mkdirSync(join(pkgDir, "plugins/pdf-to-markdown/skills/pdf-to-markdown"), { recursive: true });
		mkdirSync(join(pkgDir, "plugins/nutrient-dws/skills/document-processor-api"), { recursive: true });
		writeFileSync(
			join(pkgDir, "plugins/pdf-to-markdown/skills/pdf-to-markdown", "SKILL.md"),
			"---\nname: pdf-to-markdown\ndescription: PDF to Markdown\n---\nContent",
		);
		writeFileSync(
			join(pkgDir, "plugins/nutrient-dws/skills/document-processor-api", "SKILL.md"),
			"---\nname: document-processor-api\ndescription: DWS\n---\nContent",
		);
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "skill-manifest-glob-pkg",
				pi: {
					skills: ["./plugins/*/skills"],
				},
			}),
		);

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.skills.some((r) => isEnabled(r, "pdf-to-markdown", "includes"))).toBe(true);
		expect(result.skills.some((r) => isEnabled(r, "document-processor-api", "includes"))).toBe(true);
	});

	it("should sort manifest glob matches and use exact entries for dot paths and symlink traversal", async () => {
		const pkgDir = join(tempDir, "manifest-glob-semantics-pkg");
		const extensionFilesDir = join(pkgDir, "extension-files");
		const extensionGroupDir = join(pkgDir, "extension-groups", "group");
		const linkedPluginSource = join(pkgDir, "linked-plugin-source");
		mkdirSync(join(extensionFilesDir, "nested"), { recursive: true });
		mkdirSync(extensionGroupDir, { recursive: true });
		mkdirSync(join(pkgDir, "plugins", "local", "skills", "local-skill"), { recursive: true });
		mkdirSync(join(linkedPluginSource, "skills", "linked-skill"), { recursive: true });
		writeFileSync(join(extensionFilesDir, "z.ts"), "export default function() {}");
		writeFileSync(join(extensionFilesDir, "a.ts"), "export default function() {}");
		writeFileSync(join(extensionFilesDir, ".ignored.ts"), "export default function() {}");
		writeFileSync(join(extensionFilesDir, "nested", ".hidden.ts"), "export default function() {}");
		writeFileSync(join(extensionGroupDir, "index.ts"), "export default function() {}");
		writeFileSync(
			join(pkgDir, "plugins", "local", "skills", "local-skill", "SKILL.md"),
			"---\nname: local-skill\ndescription: Local\n---\n",
		);
		writeFileSync(
			join(linkedPluginSource, "skills", "linked-skill", "SKILL.md"),
			"---\nname: linked-skill\ndescription: Linked\n---\n",
		);
		symlinkSync(
			linkedPluginSource,
			join(pkgDir, "plugins", "linked"),
			process.platform === "win32" ? "junction" : "dir",
		);
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "manifest-glob-semantics-pkg",
				pi: {
					extensions: [
						"./extension-files/*.ts",
						"./extension-files/**/.ignored.ts",
						"./extension-files/nested/.hidden.ts",
						"./extension-groups/*/",
					],
					skills: ["./plugins/*/skills", "./plugins/linked/skills"],
				},
			}),
		);

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.extensions.map((resource) => relative(pkgDir, resource.path))).toEqual([
			join("extension-files", "a.ts"),
			join("extension-files", "z.ts"),
			join("extension-files", "nested", ".hidden.ts"),
			join("extension-groups", "group", "index.ts"),
		]);
		expect(result.skills.some((resource) => pathEndsWith(resource.path, "local-skill/SKILL.md"))).toBe(true);
		expect(result.skills.some((resource) => pathEndsWith(resource.path, "linked-skill/SKILL.md"))).toBe(true);
	});
});

describe("pattern filtering in package filters", () => {
	it("should apply user filters on top of manifest filters (not replace)", async () => {
		// Manifest excludes baz.ts, user excludes bar.ts
		// Result should exclude BOTH
		const pkgDir = join(tempDir, "layered-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "foo.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "bar.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "baz.ts"), "export default function() {}");
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "layered-pkg",
				pi: {
					extensions: ["extensions", "!**/baz.ts"],
				},
			}),
		);

		// User filter adds exclusion for bar.ts
		settingsManager.setPackages([
			{
				source: pkgDir,
				extensions: ["!**/bar.ts"],
				skills: [],
				prompts: [],
				themes: [],
			},
		]);

		const result = await packageManager.resolve();
		// foo.ts should be included (not excluded by anyone)
		expect(result.extensions.some((r) => isEnabled(r, "foo.ts"))).toBe(true);
		// bar.ts should be excluded (by user)
		expect(result.extensions.some((r) => isDisabled(r, "bar.ts"))).toBe(true);
		// baz.ts should be excluded (by manifest)
		expect(result.extensions.some((r) => pathEndsWith(r.path, "baz.ts"))).toBe(false);
	});

	it("should exclude extensions from package with ! pattern", async () => {
		const pkgDir = join(tempDir, "pattern-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "foo.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "bar.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "baz.ts"), "export default function() {}");

		settingsManager.setPackages([
			{
				source: pkgDir,
				extensions: ["!**/baz.ts"],
				skills: [],
				prompts: [],
				themes: [],
			},
		]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isEnabled(r, "foo.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "bar.ts"))).toBe(true);
		expect(result.extensions.some((r) => isDisabled(r, "baz.ts"))).toBe(true);
	});

	it("should filter themes from package", async () => {
		const pkgDir = join(tempDir, "theme-pkg");
		mkdirSync(join(pkgDir, "themes"), { recursive: true });
		writeFileSync(join(pkgDir, "themes", "nice.json"), "{}");
		writeFileSync(join(pkgDir, "themes", "ugly.json"), "{}");

		settingsManager.setPackages([
			{
				source: pkgDir,
				extensions: [],
				skills: [],
				prompts: [],
				themes: ["!ugly.json"],
			},
		]);

		const result = await packageManager.resolve();
		expect(result.themes.some((r) => isEnabled(r, "nice.json"))).toBe(true);
		expect(result.themes.some((r) => isDisabled(r, "ugly.json"))).toBe(true);
	});

	it("should combine include and exclude patterns", async () => {
		const pkgDir = join(tempDir, "combo-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "alpha.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "beta.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "gamma.ts"), "export default function() {}");

		settingsManager.setPackages([
			{
				source: pkgDir,
				extensions: ["**/alpha.ts", "**/beta.ts", "!**/beta.ts"],
				skills: [],
				prompts: [],
				themes: [],
			},
		]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isEnabled(r, "alpha.ts"))).toBe(true);
		expect(result.extensions.some((r) => isDisabled(r, "beta.ts"))).toBe(true);
		expect(result.extensions.some((r) => isDisabled(r, "gamma.ts"))).toBe(true);
	});

	it("should work with direct paths (no patterns)", async () => {
		const pkgDir = join(tempDir, "direct-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "one.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "two.ts"), "export default function() {}");

		settingsManager.setPackages([
			{
				source: pkgDir,
				extensions: ["extensions/one.ts"],
				skills: [],
				prompts: [],
				themes: [],
			},
		]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isEnabled(r, "one.ts"))).toBe(true);
		expect(result.extensions.some((r) => isDisabled(r, "two.ts"))).toBe(true);
	});

	it("should resolve autoload-disabled project package entries as deltas over global packages", async () => {
		const pkgDir = join(agentDir, "npm", "node_modules", "pi-tools");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "pi-tools", version: "1.0.0" }));
		writeFileSync(join(pkgDir, "extensions", "foo.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "bar.ts"), "export default function() {}");
		settingsManager.setPackages(["npm:pi-tools"]);
		settingsManager.setProjectPackages([
			{ source: "npm:pi-tools", autoload: false, extensions: ["-extensions/foo.ts"] },
		]);
		const runCommandSpy = mockPackageMethod
			.runCommand(packageManager)
			.mockRejectedValue(new Error("unexpected install"));

		const result = await packageManager.resolve();
		const states = Object.fromEntries(
			result.extensions.map((resource) => [
				resource.path,
				{ enabled: resource.enabled, scope: resource.metadata.scope },
			]),
		);
		expect(runCommandSpy).not.toHaveBeenCalled();
		expect(states[join(pkgDir, "extensions", "foo.ts")]).toEqual({ enabled: false, scope: "project" });
		expect(states[join(pkgDir, "extensions", "bar.ts")]).toEqual({ enabled: true, scope: "user" });
	});

	it("should resolve autoload-disabled package entries as positive-only without a global package", async () => {
		const pkgDir = join(tempDir, "positive-only-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		mkdirSync(join(pkgDir, "skills", "foo"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "foo.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "bar.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "skills", "foo", "SKILL.md"), "# Foo\n");
		settingsManager.setProjectPackages([
			{ source: relative(join(tempDir, ".pi"), pkgDir), autoload: false, extensions: ["+extensions/foo.ts"] },
		]);

		const result = await packageManager.resolve();

		expect(result.extensions.map((resource) => resource.path)).toEqual([join(pkgDir, "extensions", "foo.ts")]);
		expect(result.skills).toEqual([]);
	});
});

describe("force-include patterns", () => {
	it("should force-include extensions with + pattern after exclusion", async () => {
		const extDir = join(agentDir, "extensions");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(join(extDir, "keep.ts"), "export default function() {}");
		writeFileSync(join(extDir, "excluded.ts"), "export default function() {}");
		writeFileSync(join(extDir, "force-back.ts"), "export default function() {}");

		// Exclude all, then force-include one back
		settingsManager.setExtensionPaths(["extensions", "!extensions/*.ts", "+extensions/force-back.ts"]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isDisabled(r, "keep.ts"))).toBe(true);
		expect(result.extensions.some((r) => isDisabled(r, "excluded.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "force-back.ts"))).toBe(true);
	});

	it("should force-include overrides exclude in package filters", async () => {
		const pkgDir = join(tempDir, "force-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "alpha.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "beta.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "gamma.ts"), "export default function() {}");

		settingsManager.setPackages([
			{
				source: pkgDir,
				extensions: ["!**/*.ts", "+extensions/beta.ts"],
				skills: [],
				prompts: [],
				themes: [],
			},
		]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isDisabled(r, "alpha.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "beta.ts"))).toBe(true);
		expect(result.extensions.some((r) => isDisabled(r, "gamma.ts"))).toBe(true);
	});

	it("should force-include multiple resources", async () => {
		const pkgDir = join(tempDir, "multi-force-pkg");
		mkdirSync(join(pkgDir, "skills/skill-a"), { recursive: true });
		mkdirSync(join(pkgDir, "skills/skill-b"), { recursive: true });
		mkdirSync(join(pkgDir, "skills/skill-c"), { recursive: true });
		writeFileSync(join(pkgDir, "skills/skill-a", "SKILL.md"), "---\nname: skill-a\ndescription: A\n---\nContent");
		writeFileSync(join(pkgDir, "skills/skill-b", "SKILL.md"), "---\nname: skill-b\ndescription: B\n---\nContent");
		writeFileSync(join(pkgDir, "skills/skill-c", "SKILL.md"), "---\nname: skill-c\ndescription: C\n---\nContent");

		settingsManager.setPackages([
			{
				source: pkgDir,
				extensions: [],
				skills: ["!**/*", "+skills/skill-a", "+skills/skill-c"],
				prompts: [],
				themes: [],
			},
		]);

		const result = await packageManager.resolve();
		expect(result.skills.some((r) => isEnabled(r, "skill-a", "includes"))).toBe(true);
		expect(result.skills.some((r) => isDisabled(r, "skill-b", "includes"))).toBe(true);
		expect(result.skills.some((r) => isEnabled(r, "skill-c", "includes"))).toBe(true);
	});

	it("should force-include after specific exclusion", async () => {
		const extDir = join(agentDir, "extensions");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(join(extDir, "a.ts"), "export default function() {}");
		writeFileSync(join(extDir, "b.ts"), "export default function() {}");

		// Specifically exclude b.ts, then force it back
		settingsManager.setExtensionPaths(["extensions", "!extensions/b.ts", "+extensions/b.ts"]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isEnabled(r, "a.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "b.ts"))).toBe(true);
	});

	it("should handle force-include in manifest patterns", async () => {
		const pkgDir = join(tempDir, "manifest-force-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "one.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "two.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "three.ts"), "export default function() {}");
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "manifest-force-pkg",
				pi: {
					extensions: ["extensions", "!**/two.ts", "+extensions/two.ts"],
				},
			}),
		);

		const result = await packageManager.resolveExtensionSources([pkgDir]);
		expect(result.extensions.some((r) => isEnabled(r, "one.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "two.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "three.ts"))).toBe(true);
	});

	it("should force-include themes", async () => {
		const themesDir = join(agentDir, "themes");
		mkdirSync(themesDir, { recursive: true });
		writeFileSync(join(themesDir, "dark.json"), "{}");
		writeFileSync(join(themesDir, "light.json"), "{}");
		writeFileSync(join(themesDir, "special.json"), "{}");

		settingsManager.setThemePaths(["themes", "!themes/*.json", "+themes/special.json"]);

		const result = await packageManager.resolve();
		expect(result.themes.some((r) => isDisabled(r, "dark.json"))).toBe(true);
		expect(result.themes.some((r) => isDisabled(r, "light.json"))).toBe(true);
		expect(result.themes.some((r) => isEnabled(r, "special.json"))).toBe(true);
	});

	it("should force-include prompts", async () => {
		const promptsDir = join(agentDir, "prompts");
		mkdirSync(promptsDir, { recursive: true });
		writeFileSync(join(promptsDir, "review.md"), "Review");
		writeFileSync(join(promptsDir, "explain.md"), "Explain");
		writeFileSync(join(promptsDir, "debug.md"), "Debug");

		settingsManager.setPromptTemplatePaths(["prompts", "!prompts/*.md", "+prompts/debug.md"]);

		const result = await packageManager.resolve();
		expect(result.prompts.some((r) => isDisabled(r, "review.md"))).toBe(true);
		expect(result.prompts.some((r) => isDisabled(r, "explain.md"))).toBe(true);
		expect(result.prompts.some((r) => isEnabled(r, "debug.md"))).toBe(true);
	});
});

describe("force-exclude patterns", () => {
	it("should force-exclude top-level resources", async () => {
		const extDir = join(agentDir, "extensions");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(join(extDir, "alpha.ts"), "export default function() {}");
		writeFileSync(join(extDir, "beta.ts"), "export default function() {}");

		settingsManager.setExtensionPaths(["extensions", "+extensions/alpha.ts", "-extensions/alpha.ts"]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isDisabled(r, "alpha.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "beta.ts"))).toBe(true);
	});

	it("should force-exclude in package filters", async () => {
		const pkgDir = join(tempDir, "force-exclude-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "alpha.ts"), "export default function() {}");
		writeFileSync(join(pkgDir, "extensions", "beta.ts"), "export default function() {}");

		settingsManager.setPackages([
			{
				source: pkgDir,
				extensions: ["extensions/*.ts", "+extensions/alpha.ts", "-extensions/alpha.ts"],
				skills: [],
				prompts: [],
				themes: [],
			},
		]);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => isDisabled(r, "alpha.ts"))).toBe(true);
		expect(result.extensions.some((r) => isEnabled(r, "beta.ts"))).toBe(true);
	});
});

describe("package deduplication", () => {
	it("should dedupe same local package in global and project (project wins)", async () => {
		const pkgDir = join(tempDir, "shared-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "shared.ts"), "export default function() {}");

		// Same package in both global and project
		settingsManager.setPackages([pkgDir]); // global
		settingsManager.setProjectPackages([pkgDir]); // project

		const result = await packageManager.resolve();
		// Should only appear once (deduped), with project scope
		const sharedPaths = result.extensions.filter((r) => r.path.includes("shared-pkg"));
		expect(sharedPaths.length).toBe(1);
		expect(sharedPaths[0].metadata.scope).toBe("project");
	});

	it("should keep both if different packages", async () => {
		const pkg1Dir = join(tempDir, "pkg1");
		const pkg2Dir = join(tempDir, "pkg2");
		mkdirSync(join(pkg1Dir, "extensions"), { recursive: true });
		mkdirSync(join(pkg2Dir, "extensions"), { recursive: true });
		writeFileSync(join(pkg1Dir, "extensions", "from-pkg1.ts"), "export default function() {}");
		writeFileSync(join(pkg2Dir, "extensions", "from-pkg2.ts"), "export default function() {}");

		settingsManager.setPackages([pkg1Dir]); // global
		settingsManager.setProjectPackages([pkg2Dir]); // project

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => r.path.includes("pkg1"))).toBe(true);
		expect(result.extensions.some((r) => r.path.includes("pkg2"))).toBe(true);
	});
});
