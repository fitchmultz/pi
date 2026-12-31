import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { runMigrations } from "../src/migrations.ts";

describe("keybindings migration", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	function createAgentDir(config: Record<string, unknown>): string {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-keybindings-test-"));
		tempDirs.push(agentDir);
		fs.writeFileSync(path.join(agentDir, "keybindings.json"), `${JSON.stringify(config, null, 2)}\n`, "utf-8");
		return agentDir;
	}

	it.each([
		{
			label: "rewrites old key names to namespaced ids",
			input: { cursorUp: ["up", "ctrl+p"], expandTools: "ctrl+x" },
			expected: { "tui.editor.cursorUp": ["up", "ctrl+p"], "app.tools.expand": "ctrl+x" },
		},
		{
			label: "keeps the namespaced value when old and new names both exist",
			input: { expandTools: "ctrl+x", "app.tools.expand": "ctrl+y" },
			expected: { "app.tools.expand": "ctrl+y" },
		},
	])("$label", ({ input, expected }) => {
		const agentDir = createAgentDir(input);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		runMigrations(agentDir);

		const migrated = JSON.parse(fs.readFileSync(path.join(agentDir, "keybindings.json"), "utf-8")) as Record<
			string,
			unknown
		>;
		expect(migrated).toEqual(expected);
	});

	it("loads old key names in memory before the file is rewritten", () => {
		const agentDir = createAgentDir({ selectConfirm: "enter", interrupt: "ctrl+x" });
		const keybindings = KeybindingsManager.create(agentDir);

		expect(keybindings.getUserBindings()).toEqual({
			"tui.select.confirm": "enter",
			"app.interrupt": "ctrl+x",
		});
		const effective = keybindings.getEffectiveConfig();
		expect(effective["tui.select.confirm"]).toBe("enter");
		expect(effective["app.interrupt"]).toBe("ctrl+x");
	});
});
