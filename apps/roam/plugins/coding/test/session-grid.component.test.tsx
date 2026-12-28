// A close must not remount the surviving session while the page resolves its address.
// roam-test: plugins test/plugins/transcript-answer

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import type { ComponentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { navigate, useRegistry, type ViewHost, ViewHostProvider } from "@earendil-works/pi-roam/v1/web";
import { PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor } from "@testing-library/dom";
import { createElement } from "react";
import { at, codingPage, written } from "../../../test/coding-page.tsx";
import { gone, here, present } from "../../../test/world-page.tsx";
import { pieceAt } from "./rail-page.tsx";

function Root() {
	const Frame = useRegistry(PageRoot);
	return Frame === undefined ? null : createElement(Frame);
}

/** Splits the second session off and drags its tab into the first session's group. */
async function splitAndJoin(page: ComponentPage, first: string, second: string): Promise<void> {
	await page.user.click(await present(`[data-coding-item='${second}'] [data-coding-more]`));
	await page.user.click(await present("[data-coding-action='pi.coding.split-right']"));
	await present(`[data-coding-row='${second}'][data-active]`);
	await page.loaded();
	const tab = await present(`[data-pane-tab='${second}'] [role='tab']`);
	const target = await present(`[data-pane-tab='${first}']`);
	const box = target.getBoundingClientRect();
	await page.user.mouse.move(tab);
	await page.user.mouse.down();
	await page.user.mouse.move({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
	await page.user.mouse.up();
	await waitFor(() => {
		const firstGroup = document.querySelector(`[data-pane-tab='${first}']`)?.closest("[data-pane-group]");
		const secondGroup = document.querySelector(`[data-pane-tab='${second}']`)?.closest("[data-pane-group]");
		assert.ok(firstGroup !== null && firstGroup !== undefined && firstGroup === secondGroup, "one tab group");
	});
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

await it("keeps the focused session and its address when an inactive tab drops on its own band", async () => {
	const { page, deployFix, loose } = await codingPage({ viewport: DESKTOP }, (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
	}));
	await present(`[data-coding-session='${deployFix}']`);
	await splitAndJoin(page, deployFix, loose);
	await page.user.click(await present(`[data-pane-tab='${deployFix}'] [role='tab']`));
	await present(`[data-pane-tab='${deployFix}'][data-active]`);
	await page.loaded();
	const address = here();
	const tab = await present(`[data-pane-tab='${loose}'] [role='tab']`);
	const box = tab.getBoundingClientRect();
	await page.user.mouse.move({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
	await page.user.mouse.down();
	await page.user.mouse.move({ x: box.left + box.width / 2 + 8, y: box.top + box.height / 2 });
	await page.user.mouse.up();
	await page.loaded();
	await waitFor(() => {
		assert.equal(here(), address, "the focused session's address stays");
		assert.ok(
			document.querySelector(`[data-pane-tab='${deployFix}'][data-active]`) !== null,
			"Deploy fix stays active",
		);
	});
	assert.deepEqual(page.errors, []);
});

await it("opens Coding's start screen when Close all leaves no pane", async () => {
	const { page, pi, deployFix, loose } = await codingPage({ viewport: DESKTOP }, (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
	}));
	await present(`[data-coding-session='${deployFix}']`);
	await splitAndJoin(page, deployFix, loose);
	await page.user.click(await present("[data-pane-group-menu]"));
	const closeAll = await waitFor(() => {
		const item = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find(
			(element) => element.textContent === "Close all",
		);
		assert.ok(item !== undefined, "Close all offered");
		return item;
	});
	await page.user.click(closeAll);
	await present("[data-coding-start] [data-coding-start-composer]");
	await gone("[data-coding-session]");
	await waitFor(() => assert.equal(here(), pieceAt([pi, loose], `/-/~new/${pi}`)));
	assert.deepEqual(page.errors, []);
});
