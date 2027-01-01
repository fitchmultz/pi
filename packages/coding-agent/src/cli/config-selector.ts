/**
 * TUI config selector for `pi config` command
 */

import { ProcessTerminal, setKeybindings, type TUI, TuiMainScreen } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../core/keybindings.ts";
import { requireSettingsWrites } from "../core/settings-diagnostics.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { initTheme, stopThemeWatcher } from "../core/theme/theme.ts";
import { ConfigSelectorComponent, type ScopedResolvedPaths } from "../modes/interactive/components/config-selector.ts";
import { flushStdout } from "../utils/flush-stdout.ts";

export interface ConfigSelectorOptions {
	resolvedPaths: ScopedResolvedPaths;
	settingsManager: SettingsManager;
	cwd: string;
	agentDir: string;
	writeScope: "global" | "project";
	projectModeAvailable: boolean;
}

/** Show TUI config selector and return when closed */
export async function selectConfig(options: ConfigSelectorOptions): Promise<void> {
	// Initialize theme before showing TUI
	initTheme(options.settingsManager.getTheme(), true);
	setKeybindings(KeybindingsManager.create(options.agentDir));

	return new Promise((resolve, reject) => {
		const ui: TUI = new TuiMainScreen(
			new ProcessTerminal(),
			options.settingsManager.getShowHardwareCursor(),
			options.agentDir,
		);
		ui.setClearOnShrink(options.settingsManager.getClearOnShrink());
		let resolved = false;
		// The caller exits right after; flush the TUI's terminal mode resets first (#12133).
		const stopUi = async (): Promise<void> => {
			ui.stop();
			stopThemeWatcher();
			await flushStdout();
			await requireSettingsWrites(options.settingsManager);
		};
		const close = () => {
			if (resolved) return;
			resolved = true;
			void stopUi().then(resolve, reject);
		};

		const selector = new ConfigSelectorComponent(
			options.resolvedPaths,
			options.settingsManager,
			options.cwd,
			options.agentDir,
			close,
			close,
			() => ui.requestRender(),
			ui.terminal.rows,
			options.writeScope,
			options.projectModeAvailable,
		);

		ui.addChild(selector);
		ui.setFocus(selector.getResourceList());
		ui.start();
	});
}
