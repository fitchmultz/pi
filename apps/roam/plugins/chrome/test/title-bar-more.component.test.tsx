// The desktop title bar's overflow button in the chrome frame, with real pointer and popover interactions in Chromium.
// roam-test: plugins test/plugins/test-app

import assert from "node:assert/strict";
import { it } from "node:test";
import { DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { waitFor } from "@testing-library/dom";
import { gone, present } from "../../../test/world-page.tsx";
import { chromePage } from "./chrome-world.tsx";

await it("shows a styled More tooltip on hover and dismisses it when the overflow popover opens", async () => {
	const { page } = await chromePage({ address: "/-/bar?app=roam-test-app.global", viewport: DESKTOP });
	await present("[data-account]");
	await page.loaded();
	const more = await present("[data-title-bar-more]:not([hidden])");
	assert.equal(more.hasAttribute("title"), false);
	await page.user.hover(more);
	const tip = "[data-title-bar-more-tip][data-open]";
	await waitFor(() => {
		const popup = document.querySelector<HTMLElement>(tip);
		assert.equal(popup?.textContent, "More");
		assert.ok(popup.checkVisibility({ opacityProperty: true }));
	});
	await page.user.click(more);
	const item = await present("[data-title-bar-panel][data-open] [data-bar-item='f']");
	assert.equal(more.getAttribute("aria-expanded"), "true");
	await gone(tip);
	await page.user.hover(item);
	await page.user.hover(more);
	assert.ok(more.hasAttribute("data-trigger-disabled"), "the open popover keeps its trigger's tooltip off");
	assert.equal(document.querySelector(tip), null);
	assert.deepEqual(page.errors, []);
});
