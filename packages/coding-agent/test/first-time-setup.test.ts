import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { shouldRunFirstTimeSetup } from "../src/cli/startup-ui.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import {
	FirstTimeSetupComponent,
	type FirstTimeSetupResult,
} from "../src/modes/interactive/components/first-time-setup.ts";
import { piLogoLines, piWordmark, supportsPiLogo } from "../src/modes/interactive/components/pi-logo.ts";

describe("shouldRunFirstTimeSetup", () => {
	let tempDir: string;
	let settingsPath: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-first-time-setup-"));
		settingsPath = join(tempDir, "settings.json");
		vi.stubEnv("PI_EXPERIMENTAL", "1");
		vi.stubEnv(ENV_AGENT_DIR, undefined);
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it.each([
		{ label: "experimental enabled, default agent dir, and no settings.json", expected: true, setup: () => {} },
		{
			label: "experimental disabled",
			expected: false,
			setup: () => vi.stubEnv("PI_EXPERIMENTAL", undefined),
		},
		{
			label: "custom agent dir set",
			expected: false,
			setup: () => vi.stubEnv(ENV_AGENT_DIR, tempDir),
		},
		{
			label: "settings.json already exists",
			expected: false,
			setup: () => writeFileSync(settingsPath, "{}", "utf-8"),
		},
	])("returns $expected when $label", ({ expected, setup }) => {
		setup();
		expect(shouldRunFirstTimeSetup(settingsPath)).toBe(expected);
	});
});

describe("analytics settings", () => {
	it("defaults disabled without a tracking id, does not create one on opt-out, and preserves id across toggles", () => {
		const manager = SettingsManager.inMemory();

		expect(manager.getEnableAnalytics()).toBe(false);
		expect(manager.getTrackingId()).toBeUndefined();

		manager.setEnableAnalytics(false);
		expect(manager.getEnableAnalytics()).toBe(false);
		expect(manager.getTrackingId()).toBeUndefined();

		manager.setEnableAnalytics(true);
		const trackingId = manager.getTrackingId();
		expect(manager.getEnableAnalytics()).toBe(true);
		expect(trackingId).toMatch(/^[0-9a-f-]{36}$/);

		manager.setEnableAnalytics(false);
		manager.setEnableAnalytics(true);
		expect(manager.getTrackingId()).toBe(trackingId);
	});
});

describe("FirstTimeSetupComponent", () => {
	beforeAll(() => {
		initTheme("dark");
		setKeybindings(KeybindingsManager.create());
	});

	it("renders the colored pi logo and analytics opt-in without a theme picker", () => {
		const component = new FirstTimeSetupComponent({
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
		});

		const output = component.render(80).join("\n");
		const expectedLogoLines = supportsPiLogo() ? piLogoLines() : [piWordmark()];

		for (const line of expectedLogoLines) {
			expect(output).toContain(line);
		}
		expect(output).toContain("Opt-in to anonymous usage data sharing?");
		expect(output).not.toContain("Pick a theme.");
	});

	it.each([
		{ label: "opt-in on confirm", keys: ["\r"], expected: { shareAnalytics: true } },
		{ label: "opt-out after moving down", keys: ["j", "\r"], expected: { shareAnalytics: false } },
	])("submits analytics $label", ({ keys, expected }) => {
		const submitted: FirstTimeSetupResult[] = [];
		const component = new FirstTimeSetupComponent({
			onSubmit: (result) => submitted.push(result),
			onCancel: vi.fn(),
		});

		for (const key of keys) {
			component.handleInput(key);
		}

		expect(submitted).toEqual([expected]);
	});

	it("cancels on escape", () => {
		const onCancel = vi.fn();
		const component = new FirstTimeSetupComponent({
			onSubmit: vi.fn(),
			onCancel,
		});

		component.handleInput("\x1b");

		expect(onCancel).toHaveBeenCalledOnce();
	});
});
