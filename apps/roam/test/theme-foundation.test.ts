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
import { ROOT } from "../src/install.ts";
import { INSTALLABLE_HEAD } from "../src/installable.ts";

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
	const resolveAlpha = (value) => {
		const c = document.createElement("canvas");
		c.width = 1;
		c.height = 1;
		const ctx = c.getContext("2d");
		ctx.fillStyle = value;
		ctx.fillRect(0, 0, 1, 1);
		return ctx.getImageData(0, 0, 1, 1).data[3] / 255;
	};
	const resolveOnElement = (attrs, property) => {
		const el = document.createElement("div");
		for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
		document.body.append(el);
		const value = property.startsWith("--")
			? (() => {
					const probe = document.createElement("div");
					probe.style.color = "var(" + property + ")";
					el.append(probe);
					return getComputedStyle(probe).color;
				})()
			: getComputedStyle(el)[property];
		el.remove();
		return value;
	};
	const contrastOver = (fg, bg) => {
		const lum = (layers) => {
			const c = document.createElement("canvas");
			c.width = 1;
			c.height = 1;
			const ctx = c.getContext("2d");
			for (const color of layers) {
				ctx.fillStyle = color;
				ctx.fillRect(0, 0, 1, 1);
			}
			const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
			const lin = (v) => {
				const s = v / 255;
				return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
			};
			return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
		};
		const lBg = lum([bg]);
		const lFg = lum([bg, fg]);
		return (Math.max(lFg, lBg) + 0.05) / (Math.min(lFg, lBg) + 0.05);
	};
	const canvas = resolveColor("var(--semantic-color-background-canvas)");
	const activity = resolveColor("var(--semantic-color-background-activity)");
	const borderEdge = resolveColor("var(--semantic-color-border-edge)");
	const borderSecondary = resolveColor("var(--semantic-color-border-secondary)");
	return {
		surface: resolveColor("var(--semantic-color-background-surface)"),
		activity,
		activityAlpha: resolveAlpha(activity),
		canvas,
		elevated: resolveColor("var(--semantic-color-background-elevated)"),
		roamSurface: resolveColor("var(--roam-surface)"),
		roamCanvas: resolveColor("var(--roam-canvas)"),
		roamElevated: resolveColor("var(--roam-elevated)"),
		menuPopupSurface: resolveOnElement({ "data-side": "bottom", "data-align": "start" }, "--semantic-color-background-surface"),
		popoverBg: resolveOnElement({ "data-side": "bottom", "data-align": "start", role: "dialog" }, "backgroundColor"),
		popoverNestedSurface: resolveOnElement(
			{ "data-side": "bottom", "data-align": "start", role: "dialog" },
			"--semantic-color-background-surface",
		),
		codeSnippetBg: resolveOnElement({ "data-code-snippet": "" }, "backgroundColor"),
		codeSnippetFillSecondary: resolveOnElement(
			{ "data-code-snippet": "" },
			"--semantic-color-background-fill-secondary",
		),
		borderEdge,
		borderSecondary,
		borderEdgeContrast: contrastOver(borderEdge, canvas),
		borderSecondaryContrast: contrastOver(borderSecondary, canvas),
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
	readonly activity: string;
	readonly activityAlpha: number;
	readonly canvas: string;
	readonly elevated: string;
	readonly roamSurface: string;
	readonly roamCanvas: string;
	readonly roamElevated: string;
	readonly menuPopupSurface: string;
	readonly popoverBg: string;
	readonly popoverNestedSurface: string;
	readonly codeSnippetBg: string;
	readonly codeSnippetFillSecondary: string;
	readonly borderEdge: string;
	readonly borderSecondary: string;
	readonly borderEdgeContrast: number;
	readonly borderSecondaryContrast: number;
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
		assert.ok(
			INSTALLABLE_HEAD.includes('<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fcfcfc">'),
		);
		assert.ok(
			INSTALLABLE_HEAD.includes('<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#1b1b1b">'),
		);
	});

	await it("removes all duplicated neutral ghost hover/active overrides from plugin stylesheets", async () => {
		const offenders: string[] = [];
		for (const entry of await readdir(join(ROOT, "plugins"), { withFileTypes: true, recursive: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".css")) {
				continue;
			}
			const file = join(entry.parentPath, entry.name);
			const content = await readFile(file, "utf8");
			if (
				/--semantic-color-background-fill-ghost-(hover|active):\s*var\(--semantic-color-background-fill-ghost-neutral-\1\)/.test(
					content,
				)
			) {
				offenders.push(file);
			}
		}
		assert.deepEqual(offenders, [], "plugin stylesheets must rely on the global neutral ghost default in page.css");
	});

	await describe("resolved tokens in a real browser", { skip: BROWSER_SKIP }, async () => {
		await it("resolves surfaces, soft hairlines, neutral ghost states, corners, and measures in light and dark", async () => {
			const page = await openPage({ plugins: [], as: owner, viewport: DESKTOP, colorScheme: "light" }, context);
			try {
				await page.open("/");
				await page.browser.wait('document.querySelector("[data-frame]") !== null');
				const themeMetas = await page.browser.evaluate<readonly { media: string; content: string }[]>(
					`[...document.head.querySelectorAll('meta[name="theme-color"]')].map((m) => ({ media: m.getAttribute("media") ?? "", content: m.getAttribute("content") ?? "" }))`,
				);
				assert.ok(
					themeMetas.some((m) => m.media.includes("light") && m.content === "#fcfcfc"),
					`expected light theme-color meta #fcfcfc, got ${JSON.stringify(themeMetas)}`,
				);
				assert.ok(
					themeMetas.some((m) => m.media.includes("dark") && m.content === "#1b1b1b"),
					`expected dark theme-color meta #1b1b1b, got ${JSON.stringify(themeMetas)}`,
				);

				const assertCommon = (snap: TokenSnapshot, label: string) => {
					assert.notEqual(
						snap.activity,
						snap.surface,
						`${label}: activity stays translucent overlay, not opaque surface`,
					);
					assert.ok(
						snap.activityAlpha > 0 && snap.activityAlpha < 0.2,
						`${label}: expected translucent --semantic-color-background-activity alpha in (0, 0.2), got ${snap.activityAlpha}`,
					);
					assert.equal(snap.roamSurface, snap.surface, `${label}: --roam-surface`);
					assert.equal(snap.roamCanvas, snap.canvas, `${label}: --roam-canvas`);
					assert.equal(snap.roamElevated, snap.elevated, `${label}: --roam-elevated`);
					assert.equal(
						snap.menuPopupSurface,
						snap.elevated,
						`${label}: floating menu popup surface remaps to elevated`,
					);
					assert.equal(snap.popoverBg, snap.elevated, `${label}: popover background sits on elevated`);
					assert.equal(snap.popoverNestedSurface, snap.surface, `${label}: popover keeps nested surface recessed`);
					assert.equal(snap.codeSnippetBg, snap.surface, `${label}: code snippet sits on recessed surface`);
					assert.equal(
						snap.codeSnippetFillSecondary,
						snap.surface,
						`${label}: code snippet actions/fade blend with recessed surface`,
					);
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

				const assertLight = (snap: TokenSnapshot, label: string) => {
					assertCommon(snap, label);
					assert.equal(snap.surface, "rgb(243, 243, 243)");
					assert.equal(snap.canvas, "rgb(252, 252, 252)");
					assert.equal(snap.elevated, "rgb(255, 255, 255)");
					assert.ok(
						snap.borderEdgeContrast >= 1.15 && snap.borderEdgeContrast <= 1.35,
						`${label}: expected soft light border-edge contrast in [1.15, 1.35], got ${snap.borderEdgeContrast}`,
					);
					assert.ok(
						snap.borderSecondaryContrast >= 1.15 && snap.borderSecondaryContrast <= 1.35,
						`${label}: expected soft light border-secondary contrast in [1.15, 1.35], got ${snap.borderSecondaryContrast}`,
					);
				};

				const assertDark = (snap: TokenSnapshot, label: string) => {
					assertCommon(snap, label);
					assert.equal(snap.surface, "rgb(22, 22, 22)");
					assert.equal(snap.canvas, "rgb(27, 27, 27)");
					assert.equal(snap.elevated, "rgb(36, 36, 36)");
					assert.ok(
						snap.borderEdgeContrast >= 1.25 && snap.borderEdgeContrast <= 1.55,
						`${label}: expected soft dark border-edge contrast in [1.25, 1.55], got ${snap.borderEdgeContrast}`,
					);
					assert.ok(
						snap.borderSecondaryContrast >= 1.25 && snap.borderSecondaryContrast <= 1.55,
						`${label}: expected soft dark border-secondary contrast in [1.25, 1.55], got ${snap.borderSecondaryContrast}`,
					);
				};

				// 1. System light
				const sysLight = await page.browser.evaluate<TokenSnapshot>(PROBE_TOKENS);
				assertLight(sysLight, "system light");

				// 2. Explicit dark over light system
				await page.browser.evaluate('document.documentElement.dataset.colorScheme = "dark"');
				const explicitDark = await page.browser.evaluate<TokenSnapshot>(PROBE_TOKENS);
				assertDark(explicitDark, "explicit dark");

				// 3. System dark (unset explicit scheme)
				await page.browser.evaluate("delete document.documentElement.dataset.colorScheme");
				await page.browser.colorScheme("dark");
				const sysDark = await page.browser.evaluate<TokenSnapshot>(PROBE_TOKENS);
				assertDark(sysDark, "system dark");

				// 4. Explicit light over dark system
				await page.browser.evaluate('document.documentElement.dataset.colorScheme = "light"');
				const explicitLight = await page.browser.evaluate<TokenSnapshot>(PROBE_TOKENS);
				assertLight(explicitLight, "explicit light");

				assert.deepEqual(page.browser.errors, []);
			} finally {
				await page.close(context);
			}
		});
	});
});
