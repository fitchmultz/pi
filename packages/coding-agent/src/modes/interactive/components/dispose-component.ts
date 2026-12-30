import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Component } from "@earendil-works/pi-tui";
import { getAgentDir } from "../../../config.ts";

/** Run a component's optional disposer. A disposable container owns its children's cleanup. */
export function disposeComponent(component: Component | undefined): boolean {
	const disposable: (Component & { dispose?: () => void }) | undefined = component;
	try {
		if (typeof disposable?.dispose !== "function") {
			return false;
		}
		disposable.dispose();
	} catch (error) {
		// Logging to the terminal would overwrite the TUI frame during a rebuild.
		try {
			const agentDir = getAgentDir();
			const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
			mkdirSync(agentDir, { recursive: true });
			appendFileSync(
				join(agentDir, "pi-renderer-errors.log"),
				`${new Date().toISOString()} Component disposal failed: ${detail}\n`,
				{ mode: 0o600 },
			);
		} catch {
			// A logging failure must not prevent disposal of later components either.
		}
	}
	return true;
}
