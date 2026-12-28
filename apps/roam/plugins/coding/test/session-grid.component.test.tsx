// A close must not remount the surviving session while the page resolves its address.
// roam-test: plugins test/plugins/transcript-answer

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { navigate, useRegistry, type ViewHost, ViewHostProvider } from "@earendil-works/pi-roam/v1/web";
import { PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor } from "@testing-library/dom";
import { createElement } from "react";
import { at, codingPage, written } from "../../../test/coding-page.tsx";
import { gone, present } from "../../../test/world-page.tsx";

function Root() {
	const Frame = useRegistry(PageRoot);
	return Frame === undefined ? null : createElement(Frame);
}

await it("keeps the other session's draft and reading position while a close resolves its route", async () => {
	const { page, pi, p3, deployFix, loose } = await codingPage({ viewport: DESKTOP, conversations: true }, (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
	}));
	// A real view host with the second navigation held back. A Chord gate can't simulate this: the page
	// still holds the first session's Locate, and usually resolves that move without a round trip.
	let resume: (() => void) | undefined;
	const host: ViewHost = {
		open: (target) => {
			if (target.workspace === loose) {
				navigate(at([pi, loose]));
			} else {
				assert.equal(target.workspace, deployFix);
				resume = () => navigate(at([pi, p3, deployFix]));
			}
		},
	};
	page.render(
		<ViewHostProvider value={host}>
			<Root />
		</ViewHostProvider>,
	);
	const frame = `[data-coding-session='${deployFix}']`;
	const field = await present(`${frame} [data-message]`);
	const writes = await written(page, deployFix);
	await writes.answer({ text: Array.from({ length: 90 }, (_, i) => `Step ${i}`).join("\n\n") }, BACKGROUND_CONTEXT);
	await page.user.type(field, "Review");
	await waitFor(() => assert.ok(field.textContent.includes("Review")));
	const list = await present(`${frame} [data-transcript-scroller]`);
	await waitFor(() => assert.ok(list.scrollHeight > list.clientHeight + 1000));
	await page.user.click(await present(`[data-coding-item='${loose}'] [data-coding-more]`));
	await page.user.click(await present("[data-coding-action='pi.coding.split-right']"));
	await present(`[data-coding-row='${loose}'][data-active]`);
	await page.loaded();
	assert.equal(field, await present(`${frame} [data-message]`));
	list.dispatchEvent(new WheelEvent("wheel", { deltaY: -600, bubbles: true }));
	list.scrollTop = list.hasAttribute("data-reversed") ? -600 : 180;
	await new Promise(requestAnimationFrame);
	const top = list.scrollTop;
	assert.ok(Math.abs(top) >= 150, `scrolled away from the end: ${top}`);
	await page.user.click(await present(`[data-pane-close='${loose}']`));
	await gone(`[data-coding-session='${loose}']`);
	assert.ok(resume);
	assert.equal(field, await present(`${frame} [data-message]`));
	assert.ok(list.isConnected);
	assert.equal(list.scrollTop, top);
	resume();
	await present(`[data-coding-row='${deployFix}'][data-active]`);
	await page.loaded();
	assert.equal(field, await present(`${frame} [data-message]`));
	assert.ok(field.textContent.includes("Review"));
	assert.equal(list.scrollTop, top);
	assert.deepEqual(page.errors, []);
});
