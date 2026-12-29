// Wave B Track 1 theme foundation (`src/web/page.css`, `plugins/chrome/frame.module.css`,
// `plugins/transcript/column.module.css`, and the built-in plugins' stylesheets): three tonal surfaces (surface,
// canvas, elevated), soft hairlines, global neutral ghost hover/active defaults with no duplicated plugin overrides,
// standardized corners (6px rows/controls, 12px cards/composer/notices, full pills preserved), and standardized
// reading measures (42rem prose, 56rem wide code/tables/diffs), without altering typography or icons.
// Browser cases skip without `PI_ROAM_BROWSER_TESTS=1` and `CHROMIUM_BIN`.

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { BROWSER_SKIP, DESKTOP, openPage, owner } from "@earendil-works/pi-roam/v1/testing";
import { THEME_COLORS } from "../plugins/chrome/theme-head.ts";
import { ROOT } from "../src/install.ts";
import { INSTALLABLE_HEAD } from "../src/installable.ts";

/** Recursively collects `.css` file paths under `dir`. */
async function cssFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const out: string[] = [];
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...(await cssFiles(full)));
		} else if (entry.isFile() && entry.name.endsWith(".css")) {
			out.push(full);
		}
	}
	return out;
}

/** Browser probe resolving the computed surface, border, ghost, radius, and reading measure tokens. */
const PROBE_TOKENS = `(() => {
	const root = document.documentElement;
	const rootStyle = getComputedStyle(root);
	const prop = (name) => rootStyle.getPropertyValue(name).trim();
	const resolveColor = (value) => {
		const el = document.createElement("div");
		el.style.color = value;
		document.body.append(el);
		const color = getComputedStyle(el).color;
		el.remove();
		return color;
	};
	const resolveLength = (value) => {
		const el = document.createElement("div");
		el.style.width = value;
		document.body.append(el);
		const width = getComputedStyle(el).width;
		el.remove();
		return width;
	};
	return {
		surface: resolveColor("var(--semantic-color-background-surface)"),
		canvas: resolveColor("var(--semantic-color-background-canvas)"),
		elevated: resolveColor("var(--semantic-color-background-elevated)"),
		roamSurface: resolveColor("var(--roam-surface)"),
		roamCanvas: resolveColor("var(--roam-canvas)"),
		roamElevated: resolveColor("var(--roam-elevated)"),
		borderEdge: resolveColor("var(--semantic-color-border-edge)"),
		borderSecondary: resolveColor("var(--semantic-color-border-secondary)"),
		focusRing: resolveColor("var(--semantic-color-focus-ring)"),
		borderNegative: resolveColor("var(--semantic-color-border-negative)"),
		borderWarning: resolveColor("var(--semantic-color-border-warning)"),
		ghostHover: resolveColor("var(--semantic-color-background-fill-ghost-hover)"),
		ghostNeutralHover: resolveColor("var(--semantic-color-background-fill-ghost-neutral-hover)"),
		ghostActive: resolveColor("var(--semantic-color-background-fill-ghost-active)"),
		ghostNeutralActive: resolveColor("var(--semantic-color-background-fill-ghost-neutral-active)"),
		radiusSmall: resolveLength("var(--semantic-dimension-radius-small)"),
		radiusMedium: resolveLength("var(--semantic-dimension-radius-medium)"),
		radiusLarge: resolveLength("var(--semantic-dimension-radius-large)"),
		radiusFull: resolveLength("var(--semantic-dimension-radius-full)"),
		maxWidthText: resolveLength("var(--semantic-dimension-size-max-width-text)"),
		measureProse: resolveLength("var(--roam-measure-prose)"),
		maxWidthLarge: resolveLength("var(--semantic-dimension-size-max-width-content-large)"),
		measureWide: resolveLength("var(--roam-measure-wide)"),
		rawSurface: prop("--semantic-color-background-surface"),
		rawCanvas: prop("--semantic-color-background-canvas"),
		rawElevated: prop("--semantic-color-background-elevated"),
	};
})()`;

type TokenSnapshot = {
	readonly surface: string;
	readonly canvas: string;
	readonly elevated: string;
	readonly roamSurface: string;
	readonly roamCanvas: string;
	readonly roamElevated: string;
	readonly borderEdge: string;
	readonly borderSecondary: string;
	readonly focusRing: string;
	readonly borderNegative: string;
	readonly borderWarning: string;
	readonly ghostHover: string;
	readonly ghostNeutralHover: string;
	readonly ghostActive: string;
	readonly ghostNeutralActive: string;
	readonly radiusSmall: string;
	readonly radiusMedium: string;
	readonly radiusLarge: string;
	readonly radiusFull: string;
	readonly maxWidthText: string;
	readonly measureProse: string;
	readonly maxWidthLarge: string;
	readonly measureWide: string;
	readonly rawSurface: string;
	readonly rawCanvas: string;
	readonly rawElevated: string;
};

await describe("Wave B Track 1 theme foundation", async () => {
	await it("aligns head theme-color metadata with the canvas surface tokens", () => {
		assert.deepEqual(THEME_COLORS, { light: "#fcfcfc", dark: "#1b1b1b" });
		assert.ok(
			INSTALLABLE_HEAD.includes('<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fcfcfc">'),
		);
		assert.ok(
			INSTALLABLE_HEAD.includes('<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#1b1b1b">'),
		);
	});

	await it("removes all duplicated neutral ghost hover/active overrides from plugin stylesheets", async () => {
		const files = await cssFiles(join(ROOT, "plugins"));
		const offenders: string[] = [];
		for (const file of files) {
			const content = await readFile(file, "utf8");
			if (
				/--semantic-color-background-fill-ghost-(?:hover|active):\s*var\(--semantic-color-background-fill-ghost-neutral-(?:hover|active)\)/.test(
					content,
				)
			) {
				offenders.push(file);
			}
		}
		assert.deepEqual(offenders, [], "plugin stylesheets must rely on the global neutral ghost default in page.css");
	});

	await it("keeps typography tokens untouched in page.css aside from the existing UI font family", async () => {
		const pageCss = await readFile(join(ROOT, "src", "web", "page.css"), "utf8");
		assert.doesNotMatch(pageCss, /--semantic-typography-[a-z0-9-]+:/);
		assert.doesNotMatch(pageCss, /--semantic-font-weight-[a-z0-9-]+:/);
		assert.doesNotMatch(pageCss, /--semantic-font-family-(?:prose|code):/);
		assert.match(pageCss, /--semantic-font-family-ui:\s*var\(--primitive-font-family-sans-serif\);/);
	});

	await describe("resolved tokens in a real browser", { skip: BROWSER_SKIP }, async () => {
		await it("resolves surfaces, soft hairlines, neutral ghost states, corners, and measures in light and dark", async () => {
			const page = await openPage({ plugins: [], as: owner, viewport: DESKTOP, colorScheme: "light" }, context);
			try {
				await page.open("/");
				await page.browser.wait('document.querySelector("[data-frame]") !== null');

				const assertCommon = (snap: TokenSnapshot, label: string) => {
					assert.equal(snap.roamSurface, snap.surface, `${label}: --roam-surface`);
					assert.equal(snap.roamCanvas, snap.canvas, `${label}: --roam-canvas`);
					assert.equal(snap.roamElevated, snap.elevated, `${label}: --roam-elevated`);
					assert.equal(snap.borderSecondary, snap.borderEdge, `${label}: soft hairline alignment`);
					assert.equal(snap.ghostHover, snap.ghostNeutralHover, `${label}: neutral ghost hover`);
					assert.equal(snap.ghostActive, snap.ghostNeutralActive, `${label}: neutral ghost active`);
					assert.equal(snap.radiusSmall, "6px", `${label}: 6px small radius`);
					assert.equal(snap.radiusMedium, "12px", `${label}: 12px medium radius`);
					assert.equal(snap.radiusLarge, "12px", `${label}: 12px large radius`);
					assert.equal(snap.radiusFull, "1600px", `${label}: full pill radius preserved`);
					assert.equal(snap.maxWidthText, "672px", `${label}: 42rem prose reading measure`);
					assert.equal(snap.measureProse, "672px", `${label}: --roam-measure-prose`);
					assert.equal(snap.maxWidthLarge, "896px", `${label}: 56rem wide measure`);
					assert.equal(snap.measureWide, "896px", `${label}: --roam-measure-wide`);
					assert.notEqual(snap.focusRing, snap.borderEdge, `${label}: focus ring stays distinct`);
					assert.notEqual(snap.borderNegative, snap.borderEdge, `${label}: negative alert border stays distinct`);
					assert.notEqual(snap.borderWarning, snap.borderEdge, `${label}: warning alert border stays distinct`);
				};

				// 1. System light
				const sysLight = await page.browser.evaluate<TokenSnapshot>(PROBE_TOKENS);
				assertCommon(sysLight, "system light");
				assert.equal(sysLight.surface, "rgb(243, 243, 243)");
				assert.equal(sysLight.canvas, "rgb(252, 252, 252)");
				assert.equal(sysLight.elevated, "rgb(255, 255, 255)");

				// 2. Explicit dark over light system
				await page.browser.evaluate('document.documentElement.dataset.colorScheme = "dark"');
				const explicitDark = await page.browser.evaluate<TokenSnapshot>(PROBE_TOKENS);
				assertCommon(explicitDark, "explicit dark");
				assert.equal(explicitDark.surface, "rgb(22, 22, 22)");
				assert.equal(explicitDark.canvas, "rgb(27, 27, 27)");
				assert.equal(explicitDark.elevated, "rgb(36, 36, 36)");
				assert.notEqual(explicitDark.borderSecondary, "rgb(70, 70, 70)", "no harsh graphite-700 hairline in dark");

				// 3. System dark (unset explicit scheme)
				await page.browser.evaluate("delete document.documentElement.dataset.colorScheme");
				await page.browser.colorScheme("dark");
				const sysDark = await page.browser.evaluate<TokenSnapshot>(PROBE_TOKENS);
				assertCommon(sysDark, "system dark");
				assert.equal(sysDark.surface, "rgb(22, 22, 22)");
				assert.equal(sysDark.canvas, "rgb(27, 27, 27)");
				assert.equal(sysDark.elevated, "rgb(36, 36, 36)");

				// 4. Explicit light over dark system
				await page.browser.evaluate('document.documentElement.dataset.colorScheme = "light"');
				const explicitLight = await page.browser.evaluate<TokenSnapshot>(PROBE_TOKENS);
				assertCommon(explicitLight, "explicit light");
				assert.equal(explicitLight.surface, "rgb(243, 243, 243)");
				assert.equal(explicitLight.canvas, "rgb(252, 252, 252)");
				assert.equal(explicitLight.elevated, "rgb(255, 255, 255)");

				assert.deepEqual(page.browser.errors, []);
			} finally {
				await page.close(context);
			}
		});
	});
});
