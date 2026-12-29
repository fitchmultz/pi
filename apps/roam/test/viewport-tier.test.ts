// Pure unit tests for the 3-tier viewport breakpoint constants and media-query classifier (`phone` < 48rem,
// `tablet` 48rem..72rem, `desktop` >= 72rem) (`src/api/v1/web/viewport.ts`).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VIEWPORT_BREAKPOINTS, VIEWPORT_QUERIES, viewportTierFromMatches } from "../src/api/v1/web/viewport.ts";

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

	await it("maps media query match pairs deterministically without overlap or gaps", () => {
		assert.equal(viewportTierFromMatches(true, false), "phone");
		assert.equal(viewportTierFromMatches(true, true), "phone");
		assert.equal(viewportTierFromMatches(false, false), "tablet");
		assert.equal(viewportTierFromMatches(false, true), "desktop");
	});
});
