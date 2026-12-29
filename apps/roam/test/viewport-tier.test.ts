// Pure unit tests for the 3-tier viewport breakpoint classifier (`phone` < 48rem, `tablet` 48rem..72rem,
// `desktop` >= 72rem) and media-query constants (`src/api/v1/web/viewport.ts`).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	VIEWPORT_BREAKPOINTS,
	VIEWPORT_QUERIES,
	viewportTierForWidth,
	viewportTierFromMatches,
} from "../src/api/v1/web/viewport.ts";

await describe("3-tier viewport breakpoints", async () => {
	await it("exposes exact 48rem and 72rem breakpoint thresholds and media queries", () => {
		assert.deepEqual(VIEWPORT_BREAKPOINTS, { tabletRem: 48, desktopRem: 72 });
		assert.deepEqual(VIEWPORT_QUERIES, {
			phone: "(width < 48rem)",
			desktop: "(width >= 72rem)",
			dualHorizontalSegments: "(horizontal-viewport-segments: 2)",
			coarsePointer: "(pointer: coarse)",
		});
	});

	await it("classifies CSS pixel widths using the initial 16px media-query rem basis across phone, tablet, and desktop", () => {
		// CSS media queries always evaluate `rem` against the browser's initial 16px basis: 48rem = 768px, 72rem = 1152px.
		assert.equal(viewportTierForWidth(390), "phone");
		assert.equal(viewportTierForWidth(475), "phone"); // Fold 8 folded
		assert.equal(viewportTierForWidth(767), "phone");
		assert.equal(viewportTierForWidth(768), "tablet");
		assert.equal(viewportTierForWidth(784), "tablet"); // agrees with useViewportTier() even under text scaling
		assert.equal(viewportTierForWidth(859), "tablet"); // Fold 8 Ultra unfolded
		assert.equal(viewportTierForWidth(933), "tablet"); // Fold 8 unfolded
		assert.equal(viewportTierForWidth(1151), "tablet");
		assert.equal(viewportTierForWidth(1152), "desktop");
		assert.equal(viewportTierForWidth(1280), "desktop");
		assert.equal(viewportTierForWidth(1440), "desktop");
	});

	await it("maps media query match pairs deterministically without overlap or gaps", () => {
		assert.equal(viewportTierFromMatches(true, false), "phone");
		assert.equal(viewportTierFromMatches(true, true), "phone");
		assert.equal(viewportTierFromMatches(false, false), "tablet");
		assert.equal(viewportTierFromMatches(false, true), "desktop");
	});
});
