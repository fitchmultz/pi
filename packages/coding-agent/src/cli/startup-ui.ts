import {
	type Component,
	ProcessTerminal,
	setCapabilityOverrides,
	setKeybindings,
	TuiMainScreen,
	type TuiStopOptions,
} from "@earendil-works/pi-tui";
import { existsSync } from "fs";
import { APP_NAME, CONFIG_DIR_NAME, ENV_AGENT_DIR, getAgentDir, getSettingsPath, PACKAGE_NAME } from "../config.ts";
import { areExperimentalFeaturesEnabled } from "../core/experimental.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { DefaultPackageManager, type ResolvedResource } from "../core/package-manager.ts";
import { requireSettingsWrites } from "../core/settings-diagnostics.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { SYSTEM_THEME_NAME } from "../core/theme/system-theme.ts";
import {
	getTerminalTheme,
	initTheme,
	loadThemeFromPath,
	markTerminalColorsPending,
	resolveThemeSetting,
	setRegisteredThemes,
	setTerminalColors,
	setTheme,
	type Theme,
} from "../core/theme/theme.ts";
import { ExtensionInputComponent } from "../modes/interactive/components/extension-input.ts";
import { ExtensionSelectorComponent } from "../modes/interactive/components/extension-selector.ts";
import {
	FIRST_TIME_SETUP_QUESTION,
	FirstTimeSetupComponent,
	type FirstTimeSetupResult,
} from "../modes/interactive/components/first-time-setup.ts";
import { type BlockedStatus, dialogBlockedStatus } from "../modes/interactive/program-status-reporter.ts";
import { requestTerminalColors } from "../modes/interactive/theme/theme-controller.ts";
import { flushStdout } from "../utils/flush-stdout.ts";

const OFFICIAL_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const OFFICIAL_APP_NAME = "pi";
const OFFICIAL_CONFIG_DIR_NAME = ".pi";

interface DistributionMetadata {
	packageName: string;
	appName: string;
	configDirName: string;
}

function isOfficialDistribution({ packageName, appName, configDirName }: DistributionMetadata): boolean {
	return (
		packageName === OFFICIAL_PACKAGE_NAME &&
		appName === OFFICIAL_APP_NAME &&
		configDirName === OFFICIAL_CONFIG_DIR_NAME
	);
}

function loadThemes(resources: ResolvedResource[]): Theme[] {
	const themes: Theme[] = [];
	const seen = new Set<string>();
	for (const resource of resources) {
		if (!resource.enabled) continue;
		try {
			const loadedTheme = loadThemeFromPath(resource.path);
			if (loadedTheme.name) {
				if (seen.has(loadedTheme.name)) continue;
				seen.add(loadedTheme.name);
			}
			themes.push(loadedTheme);
		} catch {
			// Startup prompts should not fail because a theme is broken. The normal
			// resource loader reports theme diagnostics later in startup.
		}
	}
	return themes;
}

async function loadStartupThemes(settingsManager: SettingsManager): Promise<Theme[]> {
	const globalSettingsManager = SettingsManager.inMemory(settingsManager.getGlobalSettings(), {
		projectTrusted: false,
	});
	const packageManager = new DefaultPackageManager({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		settingsManager: globalSettingsManager,
	});
	const resolvedPaths = await packageManager.resolve(async () => "skip");
	return loadThemes(resolvedPaths.themes);
}

class StartupTui extends TuiMainScreen {
	private cancelColorQuery?: () => void;

	queryStartupTerminalColors(settingsManager: SettingsManager): void {
		this.cancelColorQuery?.();
		let disposed = false;
		this.cancelColorQuery = () => {
			disposed = true;
		};
		void requestTerminalColors(this, (colors) => {
			if (disposed) return;
			setTerminalColors(colors);
			setTheme(resolveThemeSetting(settingsManager.getThemeSetting(), getTerminalTheme()) ?? SYSTEM_THEME_NAME);
			this.invalidate();
			this.requestRender();
		});
	}

	override stop(options?: TuiStopOptions): void {
		this.cancelColorQuery?.();
		this.cancelColorQuery = undefined;
		super.stop(options);
	}
}

export async function createStartupTui(settingsManager: SettingsManager): Promise<StartupTui> {
	setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());
	setRegisteredThemes(await loadStartupThemes(settingsManager));
	// The system theme starts in grayscale until the terminal reports its colors.
	markTerminalColorsPending();
	initTheme(resolveThemeSetting(settingsManager.getThemeSetting(), getTerminalTheme()) ?? SYSTEM_THEME_NAME);
	setKeybindings(KeybindingsManager.create());
	const ui = new StartupTui(new ProcessTerminal(), settingsManager.getShowHardwareCursor(), getAgentDir());
	ui.setClearOnShrink(settingsManager.getClearOnShrink());
	return ui;
}

export function startStartupTui(ui: StartupTui, settingsManager: SettingsManager): void {
	ui.start();
	ui.queryStartupTerminalColors(settingsManager);
}

/**
 * Show a startup dialog and report pi as blocked on it (OSC 7501). Interactive mode is not running yet, so its
 * status reporter cannot do this; stopping the startup TUI clears the report.
 */
function showStartupDialog(
	ui: StartupTui,
	component: Component,
	blocked: BlockedStatus,
	settingsManager: SettingsManager,
): void {
	ui.addChild(component);
	ui.setFocus(component);
	ui.terminal.setProgramStatus({ state: "blocked", app: APP_NAME, ...blocked });
	startStartupTui(ui, settingsManager);
}

async function clearStartupTui(ui: StartupTui): Promise<void> {
	ui.clear();
	ui.requestRender();
	await new Promise((resolve) => setTimeout(resolve, 25));
}

/**
 * First-time setup runs when all of these hold:
 * - this is the official Pi distribution (not a fork/rebrand)
 * - experimental features are enabled (PI_EXPERIMENTAL=1)
 * - the default agent directory is used (no custom agent dir override)
 * - setup was not completed before (settings.json does not exist)
 */
export function shouldRunFirstTimeSetup(settingsPath: string = getSettingsPath()): boolean {
	if (
		!isOfficialDistribution({
			packageName: PACKAGE_NAME,
			appName: APP_NAME,
			configDirName: CONFIG_DIR_NAME,
		})
	) {
		return false;
	}
	if (!areExperimentalFeaturesEnabled()) {
		return false;
	}
	if (process.env[ENV_AGENT_DIR]) {
		return false;
	}
	return !existsSync(settingsPath);
}

export async function showStartupSelector<T>(
	settingsManager: SettingsManager,
	title: string,
	options: Array<{ label: string; value: T }>,
	blockedKind: BlockedStatus["kind"] = "question",
): Promise<T | undefined> {
	const ui = await createStartupTui(settingsManager);
	return new Promise((resolve) => {
		let settled = false;
		const finish = async (result: T | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			await clearStartupTui(ui);
			ui.stop();
			await flushStdout();
			resolve(result);
		};

		const selector = new ExtensionSelectorComponent(
			title,
			options.map((option) => option.label),
			(option) => void finish(options.find((entry) => entry.label === option)?.value),
			() => void finish(undefined),
			{ tui: ui },
		);
		showStartupDialog(ui, selector, dialogBlockedStatus(blockedKind, title), settingsManager);
	});
}

/** Show the first-time setup dialog and persist the result */
export async function showFirstTimeSetup(settingsManager: SettingsManager): Promise<void> {
	const ui = await createStartupTui(settingsManager);
	try {
		const result = await new Promise<FirstTimeSetupResult | undefined>((resolve) => {
			const component = new FirstTimeSetupComponent({
				onSubmit: resolve,
				onCancel: () => resolve(undefined),
			});
			showStartupDialog(
				ui,
				component,
				dialogBlockedStatus("permission", FIRST_TIME_SETUP_QUESTION),
				settingsManager,
			);
		});
		if (result) {
			settingsManager.setEnableAnalytics(result.shareAnalytics);
			await requireSettingsWrites(settingsManager, "global");
		}
	} finally {
		try {
			await clearStartupTui(ui);
		} finally {
			ui.stop();
			await flushStdout();
		}
	}
}

export async function showStartupInput(
	settingsManager: SettingsManager,
	title: string,
	placeholder?: string,
	blockedKind: BlockedStatus["kind"] = "question",
): Promise<string | undefined> {
	const ui = await createStartupTui(settingsManager);
	return new Promise((resolve) => {
		let settled = false;
		const finish = async (result: string | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			input.dispose();
			await clearStartupTui(ui);
			ui.stop();
			await flushStdout();
			resolve(result);
		};

		const input = new ExtensionInputComponent(
			title,
			placeholder,
			(value) => void finish(value),
			() => void finish(undefined),
			{
				tui: ui,
			},
		);
		showStartupDialog(ui, input, dialogBlockedStatus(blockedKind, title), settingsManager);
	});
}
