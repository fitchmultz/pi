import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { holdSettingsLock } from "../settings-lock-support.ts";

import { createRuntimeForTest } from "./agent-session-runtime.test-support.ts";

// PIF-490
it.each(["quit", "new session"] as const)("saves contended settings before %s", async (action) => {
	const { runtime, tempDir } = await createRuntimeForTest(() => {}, { inMemory: true });
	const settingsPath = join(tempDir, "settings.json");
	const release = holdSettingsLock(settingsPath);
	runtime.session.settingsManager.setTheme("light");
	let finished = false;
	const transition = (async () => {
		await (action === "quit" ? runtime.dispose({ processExiting: true }) : runtime.newSession());
		finished = true;
	})();
	try {
		await sleep(300);
		expect(finished).toBe(false);
	} finally {
		release();
		await transition;
	}
	expect(SettingsManager.create(tempDir, tempDir).getTheme()).toBe("light");
	expect(runtime.session.settingsManager.getTheme()).toBe("light");
});
