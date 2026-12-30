import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { ResolvedPaths } from "../src/core/package-manager.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { ConfigSelectorComponent } from "../src/modes/interactive/components/config-selector.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("config selector search", () => {
	let tempDir: string;

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
		tempDir = mkdtempSync(join(tmpdir(), "pi-config-selector-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("reflects global toggles in inherited project checkboxes and override cycling", () => {
		const agentDir = join(tempDir, "agent");
		const paths: ResolvedPaths = {
			extensions: [
				{
					path: join(agentDir, "extensions", "test.ts"),
					enabled: true,
					metadata: { source: "auto", scope: "user", origin: "top-level", baseDir: agentDir },
				},
			],
			skills: [],
			prompts: [],
			themes: [],
		};
		const settings = SettingsManager.fromStorage(new InMemorySettingsStorage(), { projectTrusted: true });
		const selector = new ConfigSelectorComponent(
			{ global: paths, project: paths },
			settings,
			tempDir,
			agentDir,
			() => {},
			() => {},
			() => {},
		);
		const list = selector.getResourceList();
		const render = () => stripAnsi(list.render(100).join("\n"));

		list.handleInput(" ");
		list.handleInput("\t");
		expect(render()).toContain("[ ] test.ts  inherited global");
		list.handleInput(" ");
		expect(render()).toContain("[+] test.ts  project load");
		list.handleInput(" ");
		expect(render()).toContain("[-] test.ts  project unload");
		list.handleInput(" ");
		expect(render()).toContain("[ ] test.ts  inherited global");
	});

	it("keeps the selection when a cursor key leaves the query unchanged", () => {
		const packageRoot = join(tempDir, "pkg");
		const resolvedPaths: ResolvedPaths = {
			extensions: ["tool-a.ts", "tool-b.ts", "other.ts"].map((name) => ({
				path: join(packageRoot, "extensions", name),
				enabled: true,
				metadata: { source: "npm:pi-tools", scope: "user", origin: "package", baseDir: packageRoot },
			})),
			skills: [],
			prompts: [],
			themes: [],
		};
		const selector = new ConfigSelectorComponent(
			{ global: resolvedPaths, project: resolvedPaths },
			SettingsManager.fromStorage(new InMemorySettingsStorage(), { projectTrusted: true }),
			tempDir,
			join(tempDir, "agent"),
			() => {},
			() => {},
			() => {},
		);
		const list = selector.getResourceList();
		const selectedRow = () =>
			stripAnsi(list.render(120).join("\n"))
				.split("\n")
				.find((line) => line.startsWith(">") && line.includes(".ts"));

		for (const char of "tool") list.handleInput(char);
		list.handleInput("\x1b[B");
		expect(selectedRow()).toContain("tool-b");
		list.handleInput("\x1b[D"); // Left
		list.handleInput("\x1b[H"); // Home

		expect(selectedRow()).toContain("tool-b");
	});
});
