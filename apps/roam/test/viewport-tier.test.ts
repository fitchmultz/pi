// Pure unit tests for the 3-tier viewport breakpoint classifier (`phone` < 48rem, `tablet` 48rem..72rem,
// `desktop` >= 72rem) and Chrome 138+ dual-segment horizontal fold geometry (`src/api/v1/web/viewport.ts`).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	foldSplitGeometry,
	VIEWPORT_BREAKPOINTS,
	VIEWPORT_QUERIES,
	viewportTierForWidth,
	viewportTierFromMatches,
} from "../src/api/v1/web/viewport.ts";

await describe("viewport tier and fold geometry", async () => {
	await describe("3-tier viewport breakpoints", async () => {
		await it("exposes exact 48rem and 72rem breakpoint thresholds and media queries", () => {
			assert.deepEqual(VIEWPORT_BREAKPOINTS, { tabletRem: 48, desktopRem: 72 });
			assert.deepEqual(VIEWPORT_QUERIES, {
				phone: "(width < 48rem)",
				desktop: "(width >= 72rem)",
				dualHorizontalSegments: "(horizontal-viewport-segments: 2)",
			});
		});

		await it("classifies widths cleanly across phone (< 48rem), tablet (48rem..72rem), and desktop (>= 72rem)", () => {
			// Exact pixel boundaries at default 16px root text size: 48rem = 768px, 72rem = 1152px.
			assert.equal(viewportTierForWidth(390), "phone");
			assert.equal(viewportTierForWidth(475), "phone"); // Fold 8 folded
			assert.equal(viewportTierForWidth(767), "phone");
			assert.equal(viewportTierForWidth(768), "tablet");
			assert.equal(viewportTierForWidth(859), "tablet"); // Fold 8 Ultra unfolded
			assert.equal(viewportTierForWidth(933), "tablet"); // Fold 8 unfolded
			assert.equal(viewportTierForWidth(1151), "tablet");
			assert.equal(viewportTierForWidth(1152), "desktop");
			assert.equal(viewportTierForWidth(1280), "desktop");
			assert.equal(viewportTierForWidth(1440), "desktop");
		});

		await it("scales rem boundaries with the active root font size", () => {
			// At 20px root font size: 48rem = 960px, 72rem = 1440px.
			assert.equal(viewportTierForWidth(959, 20), "phone");
			assert.equal(viewportTierForWidth(960, 20), "tablet");
			assert.equal(viewportTierForWidth(1439, 20), "tablet");
			assert.equal(viewportTierForWidth(1440, 20), "desktop");
			// Invalid font size falls back to 16px.
			assert.equal(viewportTierForWidth(768, 0), "tablet");
			assert.equal(viewportTierForWidth(1152, Number.NaN), "desktop");
		});

		await it("maps media query match pairs deterministically without overlap or gaps", () => {
			assert.equal(viewportTierFromMatches(true, false), "phone");
			assert.equal(viewportTierFromMatches(true, true), "phone");
			assert.equal(viewportTierFromMatches(false, false), "tablet");
			assert.equal(viewportTierFromMatches(false, true), "desktop");
		});
	});

	await describe("dual-segment horizontal fold geometry", async () => {
		await it("computes crease alignment for a seamless unfolded Fold 8 (0px physical hinge)", () => {
			const geometry = foldSplitGeometry([
				{ left: 0, top: 0, width: 466, height: 704 },
				{ left: 466, top: 0, width: 467, height: 704 },
			]);
			assert.deepEqual(geometry, {
				leftWidth: 466,
				hingeWidth: 0,
				rightLeft: 466,
				rightWidth: 467,
				totalWidth: 933,
				leftShare: 466 / 933,
				rightShare: 467 / 933,
			});
		});

		await it("computes exact hinge width when a physical bezel separates the two horizontal segments", () => {
			const geometry = foldSplitGeometry([
				// Deliberately reversed order to verify left-to-right ordering.
				{ left: 478, top: 0, width: 455, height: 704 },
				{ left: 0, top: 0, width: 454, height: 704 },
			]);
			assert.deepEqual(geometry, {
				leftWidth: 454,
				hingeWidth: 24,
				rightLeft: 478,
				rightWidth: 455,
				totalWidth: 933,
				leftShare: 454 / 909,
				rightShare: 455 / 909,
			});
		});

		await it("returns undefined for single-segment, multi-fold, stacked vertical, or degenerate geometries", () => {
			assert.equal(foldSplitGeometry([]), undefined);
			assert.equal(foldSplitGeometry([{ left: 0, top: 0, width: 933, height: 704 }]), undefined);
			assert.equal(
				foldSplitGeometry([
					{ left: 0, top: 0, width: 300, height: 704 },
					{ left: 300, top: 0, width: 300, height: 704 },
					{ left: 600, top: 0, width: 300, height: 704 },
				]),
				undefined,
			);
			// Vertically stacked segments (top + bottom, e.g. rotated tabletop posture) share left=0.
			assert.equal(
				foldSplitGeometry([
					{ left: 0, top: 0, width: 704, height: 466 },
					{ left: 0, top: 466, width: 704, height: 467 },
				]),
				undefined,
			);
			// Zero-width segment is invalid.
			assert.equal(
				foldSplitGeometry([
					{ left: 0, top: 0, width: 0, height: 704 },
					{ left: 10, top: 0, width: 450, height: 704 },
				]),
				undefined,
			);
		});
	});
});
