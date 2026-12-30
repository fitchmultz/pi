// The session pane's icon controls in the coding app, with real pointer and menu interactions in Chromium.

import assert from "node:assert/strict";
import { it } from "node:test";
import { DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { waitFor } from "@testing-library/dom";
import { at, codingPage } from "../../../test/coding-page.tsx";
import codingSide from "../../../test/plugins/coding-side/web.tsx";
import { gone, present } from "../../../test/world-page.tsx";

await it("uses styled tooltips on pane actions and dismisses each tip when its action opens", async () => {
	const { page, deployFix, loose } = await codingPage(
		{ viewport: DESKTOP, facets: [{ name: "coding-side", facet: codingSide }] },
		(world) => ({ address: at([world.pi, world.p3, world.deployFix]) }),
	);
	const header = `[data-coding-pane-header="${deployFix}"]`;
	const tip = "[data-coding-tip][data-open]";
	const hoverTip = async (selector: string, label: string) => {
		const button = await present(selector);
		assert.equal(button.hasAttribute("title"), false, label);
		await page.user.hover(button);
		await waitFor(() => {
			const popup = document.querySelector<HTMLElement>(tip);
			assert.equal(popup?.textContent, label);
			assert.ok(popup.checkVisibility({ opacityProperty: true }));
		});
		return button;
	};

	await present(`${header} [data-coding-add]`);
	await page.loaded();
	for (const [action, label, opened] of [
		["data-coding-add", "Add a view", "[data-coding-add-menu][data-open]"],
		["data-coding-pane-split", "Split", "[data-command-menu]"],
		["data-coding-layout", "Layout", "[data-coding-layout-popup][data-open]"],
		["data-coding-pane-actions", "Actions for Deploy fix", '[role="menu"][data-open] [data-coding-close-pane]'],
	] as const) {
		const button = await hoverTip(`${header} [${action}]`, label);
		await page.user.click(button);
		await present(opened);
		await gone(tip);
		if (action === "data-coding-layout") {
			await page.user.hover(await present("[data-coding-layout-equalize]"));
			await page.user.hover(button);
			assert.ok(document.querySelector(tip) === null);
		}
		if (action !== "data-coding-pane-split") {
			assert.ok(button.hasAttribute("data-trigger-disabled"), `${label}'s open menu keeps its tooltip off`);
		}
		await page.user.keyboard("{Escape}");
		await gone(opened);
	}

	await page.user.hover(await present(`[data-coding-row="${loose}"]`));
	const item = await present(`[data-coding-item="${loose}"]`);
	assert.ok(item.querySelector("[data-coding-row-split]") === null, "hovering the row shows no split button");
	await page.user.click(await present(`[data-coding-item="${loose}"] [data-coding-more]`));
	await page.user.click(await present('[data-coding-action="pi.coding.split-right"]'));
	await present(`[data-coding-pane-header="${loose}"]`);
	assert.deepEqual(page.errors, []);
});
