// Checks that the coding rail and pane controls have finger-sized targets, including on wide touchscreens.

import assert from "node:assert/strict";
import { it } from "node:test";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { waitFor } from "@testing-library/dom";
import { at, codingPage } from "../../../test/coding-page.tsx";
import { present } from "../../../test/world-page.tsx";
import { openRail } from "./rail-page.tsx";

const WIDE_TOUCH = { ...DESKTOP, width: 900, phone: true } as const;

function touchTarget(element: HTMLElement, label: string): DOMRect {
	const box = element.getBoundingClientRect();
	assert.ok(box.width >= 44 && box.height >= 44, `${label}: ${box.width} × ${box.height}`);
	return box;
}

for (const viewport of [PHONE, WIDE_TOUCH]) {
	await it(`PIF-466: the rail fits finger-sized targets at ${viewport.width}px`, async () => {
		const { page, p3, deployFix } = await codingPage({ viewport }, (world) => ({
			address: at([world.pi, world.p3, world.deployFix]),
		}));
		assert.ok(matchMedia("(pointer: coarse)").matches);
		touchTarget(await present("[data-coding-rail-open]"), "Open rail");
		await openRail(page, viewport);
		const link = await present(`[data-coding-row="${deployFix}"]`);
		assert.ok(link.parentElement);
		const fold = await present(`[data-coding-fold="${p3}"]`);
		const line = link.parentElement;
		await waitFor(() => {
			const row = touchTarget(line, "Session row");
			const name = link.getBoundingClientRect();
			for (const y of [row.top + 1, row.bottom - 1]) {
				assert.ok(
					link.contains(document.elementFromPoint(name.left + name.width / 2, y)),
					`Session link at y=${y}`,
				);
			}
			const box = fold.getBoundingClientRect();
			for (const x of [box.x + box.width / 2 - 21, box.x + box.width / 2 + 21]) {
				for (const y of [box.y + box.height / 2 - 21, box.y + box.height / 2 + 21]) {
					assert.ok(fold.contains(document.elementFromPoint(x, y)), `Fold target at ${x}, ${y}`);
				}
			}
		});
	});
}

await it("PIF-466: adjacent pane header controls have separate finger-sized targets", async () => {
	const { deployFix } = await codingPage({ viewport: WIDE_TOUCH }, (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
	}));
	assert.ok(matchMedia("(pointer: coarse)").matches);
	const header = await present(`[data-coding-pane-header="${deployFix}"]`);
	const headerBox = touchTarget(header, "Pane header");
	const buttons = header.querySelectorAll<HTMLElement>("button[data-icon-button]");
	assert.ok(buttons.length >= 2);
	let right = headerBox.left;
	for (const button of buttons) {
		const box = touchTarget(button, button.getAttribute("aria-label") ?? "Pane control");
		assert.ok(box.left >= right && box.right <= headerBox.right, "separate targets within the header");
		assert.ok(box.top >= headerBox.top && box.bottom <= headerBox.bottom, "no overlap with pane content");
		right = box.right;
	}
});
