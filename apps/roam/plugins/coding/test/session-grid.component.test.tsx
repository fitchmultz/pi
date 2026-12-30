// A close must not remount the surviving session while the page resolves its address.
// roam-test: plugins test/plugins/transcript-answer

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { ReadAt } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, ids } from "@earendil-works/pi-roam/v1/testing";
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

await it("reopens the last closed session directly from Start", async () => {
	const { page, pi, p3, deployFix } = await codingPage({ viewport: DESKTOP }, (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
	}));
	await page.user.click(await present("[data-coding-pane-actions]"));
	await page.user.click(await present("[data-coding-close-pane]"));
	const composer = await present("[data-coding-start] [data-coding-start-composer]");
	const reopen = await present("[data-coding-reopen-empty]");
	const center = (element: HTMLElement) => {
		const { x, width } = element.getBoundingClientRect();
		return x + width / 2;
	};
	assert.ok(Math.abs(center(reopen) - center(composer)) < 1, "Reopen is centered below the composer");
	await page.user.click(reopen);
	await present(`[data-coding-pane-header="${deployFix}"]`);
	await waitFor(() => assert.equal(here(), at([pi, p3, deployFix])));
	assert.deepEqual(page.errors, []);
});

await it("keeps the unread mark live in an unfocused pane and its rail row", async () => {
	const { page, deployFix, loose } = await codingPage({ viewport: DESKTOP, builtIns: ["sessions"] }, (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
	}));
	await page.user.click(await present(`[data-coding-item="${loose}"] [data-coding-more]`));
	await page.user.click(await present('[data-coding-action="pi.coding.split-right"]'));
	await present(`[data-coding-row="${loose}"][data-active]`);
	await page.loaded();
	const header = await present(`[data-coding-pane-header="${deployFix}"]`);
	const mark = "[data-session-mark='unread']";
	const rail = `[data-coding-item="${deployFix}"] ${mark}`;
	const read = { person: page.person, workspace: deployFix, row: deployFix, mark: ReadAt.name };
	const answeredAt = ids.epochMs(1200);
	await page.things.setMark({ ...read, value: ids.epochMs(900) });
	const writes = await written(page, deployFix);
	await writes.answer({ text: "The unfocused session answered.", at: answeredAt }, BACKGROUND_CONTEXT);
	await present(rail);
	await page.loaded();
	assert.ok(header.querySelector(mark), "the visible pane reports the same unread answer as the rail");
	await page.things.setMark({ ...read, value: answeredAt });
	await gone(rail);
	await waitFor(() => assert.ok(header.querySelector(mark) === null));
});

await it("reopens the last closed session beside the pane whose Layout menu is used", async () => {
	const { page, deployFix, loose, third } = await codingPage({ viewport: DESKTOP }, async (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
		third: await world.session("Third session"),
	}));
	for (const session of [loose, third]) {
		await page.user.hover(await present(`[data-coding-row="${session}"]`));
		await page.user.click(await present(`[data-coding-item="${session}"] [data-coding-row-split]`));
		await present(`[data-coding-row="${session}"][data-active]`);
		await page.loaded();
	}
	await page.user.click(await present(`[data-pane-close="${third}"]`));
	await gone(`[data-coding-session="${third}"]`);
	await present(`[data-coding-row="${loose}"][data-active]`);
	const first = await present(`[data-coding-pane-header="${deployFix}"] [data-coding-layout]`);
	await page.user.click(first);
	await page.user.click(await present("[data-coding-layout-popup][data-open] [data-coding-layout-reopen]"));
	await present(`[data-coding-row="${third}"][data-active]`);
	const columns = await Promise.all(
		[deployFix, third, loose].map(async (session) => {
			const header = await present(`[data-coding-pane-header="${session}"]`);
			return header.getBoundingClientRect().x;
		}),
	);
	assert.deepEqual(
		columns,
		[...new Set(columns)].sort((a, b) => a - b),
	);
});

await it("shows the actual layout preset and can equalize a custom vertical split", async () => {
	const { page, deployFix, loose } = await codingPage({ viewport: DESKTOP }, (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
	}));
	const layout = (session: string) => `[data-coding-pane-header="${session}"] [data-coding-layout]`;
	const equalize = "[data-coding-layout-equalize]";
	await page.loaded();
	await page.user.click(await present(layout(deployFix)));
	await present('[data-coding-layout-preset="single"][role="menuitemradio"][aria-checked="true"]');
	assert.equal((await present(equalize)).getAttribute("aria-disabled"), "true");
	await page.user.keyboard("{Escape}");
	await gone("[data-coding-layout-popup]");
	await page.user.click(await present(`[data-coding-item="${loose}"] [data-coding-more]`));
	await page.user.click(await present('[data-coding-action="pi.coding.split-bottom"]'));
	await present(`[data-coding-row="${loose}"][data-active]`);
	await page.loaded();
	await page.user.click(await present(layout(loose)));
	const columns = await present('[data-coding-layout-popup][data-open] [data-coding-layout-preset="columns"]');
	assert.equal(columns.getAttribute("aria-checked"), "false", "Open below is not Side by side");
	assert.notEqual((await present(equalize)).getAttribute("aria-disabled"), "true");
	await page.user.click(columns);
	await gone("[data-coding-layout-popup]");
	const left = await present(`[data-coding-pane-header="${deployFix}"]`);
	const right = await present(`[data-coding-pane-header="${loose}"]`);
	assert.ok(left.getBoundingClientRect().x < right.getBoundingClientRect().x, "the focused pane stays on the right");
	await page.user.click(await present(layout(loose)));
	await page.user.click(
		await present('[data-coding-layout-preset="columns"][role="menuitemradio"][aria-checked="true"]'),
	);
	await gone("[data-coding-layout-popup]");
	assert.ok(
		left.getBoundingClientRect().x < right.getBoundingClientRect().x,
		"reselecting Side by side keeps the order",
	);
	assert.deepEqual(page.errors, []);
});

await it("moves four open sessions into a 2×2 grid, then keeps them as tabs in single-pane layout", async () => {
	const { page, deployFix, loose, third, fourth } = await codingPage({ viewport: DESKTOP }, async (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
		third: await world.session("Third session"),
		fourth: await world.session("Fourth session"),
	}));
	for (const session of [loose, third, fourth]) {
		const item = `[data-coding-item="${session}"]`;
		const row = await present(`${item} [data-coding-row]`);
		const split = await present(`${item} [data-coding-row-split]`);
		await page.user.hover(row);
		await page.user.click(split);
		await present(`${item} [data-coding-row][data-active]`);
		await page.loaded();
		if (session === third) {
			await page.user.click(await present(`[data-coding-pane-header="${third}"] [data-coding-layout]`));
			const grid = await present('[data-coding-layout-preset="grid"]');
			assert.ok(grid.querySelector("svg") === null, "three panes in a row are not a grid");
			await page.user.keyboard("{Escape}");
			await gone("[data-coding-layout-popup]");
		}
	}
	const layout = `[data-coding-pane-header="${fourth}"] [data-coding-layout]`;
	await page.user.click(await present(layout));
	await page.user.click(await present('[data-coding-layout-preset="grid"]'));
	await gone("[data-coding-layout-popup]");
	await waitFor(() => {
		const visible = [...document.querySelectorAll("[data-coding-pane-header]")].filter((pane) =>
			pane.checkVisibility(),
		);
		assert.equal(visible.length, 4);
		const boxes = visible.map((pane) => pane.getBoundingClientRect());
		assert.equal(new Set(boxes.map((box) => Math.round(box.x))).size, 2, "two columns");
		assert.equal(new Set(boxes.map((box) => Math.round(box.y))).size, 2, "two rows");
	});
	// Keyboard opening leaves the current address on the other pane until the layout is applied.
	const first = await present(`[data-coding-pane-header="${deployFix}"] [data-coding-layout]`);
	first.focus();
	await page.user.keyboard("{Enter}");
	await present('[data-coding-layout-preset="grid"] svg');
	await page.user.click(await present('[data-coding-layout-popup][data-open] [data-coding-layout-preset="single"]'));
	await waitFor(() => {
		const groups = [deployFix, loose, third, fourth].map((session) =>
			document.querySelector(`[data-pane-tab="${session}"]`)?.closest("[data-pane-group]"),
		);
		assert.ok(
			groups[0] instanceof HTMLElement && groups.every((group) => group === groups[0]),
			"all sessions remain in one tab group",
		);
		assert.ok(document.querySelector(`[data-pane-tab="${deployFix}"][data-active]`), "the menu's pane stays active");
	});
	assert.deepEqual(page.errors, []);
});

await it("offers restorable archived sessions in Split picker when no other active sessions exist", async () => {
	const { page, deployFix, loose } = await codingPage({ viewport: DESKTOP }, (world) => ({
		address: at([world.pi, world.p3, world.deployFix]),
	}));
	await page.user.click(await present(`[data-coding-item="${loose}"] [data-coding-more]`));
	await page.user.click(await present('[data-coding-menu] [data-coding-action="pi.coding.archive"]'));
	await gone(`[data-coding-row="${loose}"]`);
	await page.user.click(await present(`[data-coding-pane-header="${deployFix}"] [data-coding-pane-split]`));
	const archived = await present('[data-command-row="Loose ends"]');
	assert.equal(
		document.querySelector("[data-command-menu]")?.textContent.includes("No other sessions found."),
		false,
		"does not show empty-state message above matching archived sessions",
	);
	await page.user.click(archived);
	await present(`[data-coding-pane-header="${loose}"]`);
	await present(`[data-coding-pane-header="${deployFix}"]`);
	assert.deepEqual(page.errors, []);
});

await it("splits when a rail session with mention payload drops on a pane edge without letting React onDropCapture intercept it", async () => {
	const { page, deployFix, loose } = await codingPage(
		{ viewport: DESKTOP, builtIns: ["sessions"], conversations: true },
		(world) => ({
			address: at([world.pi, world.p3, world.deployFix]),
		}),
	);
	let reactDropCaptures = 0;
	page.render(
		<div
			onDropCapture={() => {
				reactDropCaptures += 1;
			}}
		>
			<Root />
		</div>,
	);
	const deployFrame = `[data-coding-session="${deployFix}"]`;
	const deployFrameEl = await present(deployFrame);
	const deployField = await present(`${deployFrame} [data-message]`);
	const deployHeader = await present(`[data-coding-pane-header="${deployFix}"]`);
	const deployScroller = await present(`${deployFrame} [data-transcript-scroller]`);
	const looseRow = await present(`[data-coding-row="${loose}"]`);
	await page.loaded();

	const edgeData = new DataTransfer();
	looseRow.dispatchEvent(
		new DragEvent("dragstart", {
			bubbles: true,
			cancelable: true,
			composed: true,
			dataTransfer: edgeData,
		}),
	);
	assert.ok(edgeData.types.length > 0, "rail drag carries mention payload");
	const deploySection = deployFrameEl.closest("section");
	assert.ok(deploySection !== null, "pane drop target section mounted");
	await waitFor(() =>
		assert.ok(deploySection.querySelector(":scope > [aria-hidden='true']") !== null, "drop edges mounted"),
	);

	// 1. Edge dragover and drop on a child inside the same React container (PaneHeader) must be captured on
	// ownerDocument BEFORE React's delegated root/portal capture listener runs.
	const deployBox = deploySection.getBoundingClientRect();
	const headerBox = deployHeader.getBoundingClientRect();
	const headerEdgePoint = { clientX: deployBox.right - 20, clientY: headerBox.top + headerBox.height / 2 };
	const rootEl = document.getElementById("root");
	let rootEdgeDrops = 0;
	const countRootDrop = () => {
		rootEdgeDrops += 1;
	};
	rootEl?.addEventListener("drop", countRootDrop, { capture: true });
	try {
		deployHeader.dispatchEvent(
			new DragEvent("dragover", {
				bubbles: true,
				cancelable: true,
				composed: true,
				dataTransfer: edgeData,
				...headerEdgePoint,
			}),
		);
		await waitFor(() =>
			assert.ok(deploySection.querySelector("[data-over='right']") !== null, "right edge highlighted"),
		);

		deployHeader.dispatchEvent(
			new DragEvent("drop", {
				bubbles: true,
				cancelable: true,
				composed: true,
				dataTransfer: edgeData,
				...headerEdgePoint,
			}),
		);
	} finally {
		rootEl?.removeEventListener("drop", countRootDrop, { capture: true });
	}
	assert.equal(rootEdgeDrops, 0, "ownerDocument capture stops edge drop before React root container");
	assert.equal(reactDropCaptures, 0, "React onDropCapture must not run before pane edge split capture");

	await present(`[data-coding-session="${loose}"]`);
	await present(`[data-coding-row="${loose}"][data-active]`);
	await page.loaded();
	assert.equal(
		document.querySelectorAll(`${deployFrame} [data-chip-kind="mention"]`).length,
		0,
		"edge drop must not insert a mention chip",
	);
	assert.equal(deployField.textContent.trim(), "", "composer field stays empty after edge split");

	// 2. Dropping a rail session with mention payload on the transcript scroller's edge also prevents AttachDropZone
	// from showing its scrim or inserting a mention chip.
	const looseFrame = `[data-coding-session="${loose}"]`;
	const looseFrameEl = await present(looseFrame);
	const looseScroller = await present(`${looseFrame} [data-transcript-scroller]`);
	const deployRow = await present(`[data-coding-row="${deployFix}"]`);
	const scrollerEdgeData = new DataTransfer();
	deployRow.dispatchEvent(
		new DragEvent("dragstart", {
			bubbles: true,
			cancelable: true,
			composed: true,
			dataTransfer: scrollerEdgeData,
		}),
	);
	const looseSection = looseFrameEl.closest("section");
	assert.ok(looseSection !== null, "second pane drop target section mounted");
	await waitFor(() =>
		assert.ok(looseSection.querySelector(":scope > [aria-hidden='true']") !== null, "second pane drop edges mounted"),
	);
	const looseBox = looseSection.getBoundingClientRect();
	const looseEdgePoint = { clientX: looseBox.right - 20, clientY: looseBox.top + looseBox.height / 2 };
	looseScroller.dispatchEvent(
		new DragEvent("dragover", {
			bubbles: true,
			cancelable: true,
			composed: true,
			dataTransfer: scrollerEdgeData,
			...looseEdgePoint,
		}),
	);
	await waitFor(() =>
		assert.ok(looseSection.querySelector("[data-over='right']") !== null, "second pane right edge highlighted"),
	);
	assert.equal(
		looseSection.querySelector("[data-attach-drop-scrim]")?.getAttribute("data-attach-drop-scrim"),
		"",
		"AttachDropZone scrim stays hidden on edge dragover",
	);
	looseScroller.dispatchEvent(
		new DragEvent("drop", {
			bubbles: true,
			cancelable: true,
			composed: true,
			dataTransfer: scrollerEdgeData,
			...looseEdgePoint,
		}),
	);
	await page.loaded();
	assert.equal(reactDropCaptures, 0, "scroller edge drop does not reach React onDropCapture");
	assert.equal(
		document.querySelectorAll(`${looseFrame} [data-chip-kind="mention"]`).length,
		0,
		"scroller edge drop does not let AttachDropZone insert a mention chip",
	);

	// 3. Contrast: dropping the same rail payload in the middle of a pane still reaches AttachDropZone.
	const centerData = new DataTransfer();
	deployRow.dispatchEvent(
		new DragEvent("dragstart", {
			bubbles: true,
			cancelable: true,
			composed: true,
			dataTransfer: centerData,
		}),
	);
	await waitFor(() =>
		assert.ok(
			looseSection.querySelector(":scope > [aria-hidden='true']") !== null,
			"drop edges mounted for center drop",
		),
	);
	const centerBox = looseSection.getBoundingClientRect();
	const centerPoint = { clientX: centerBox.left + centerBox.width / 2, clientY: centerBox.top + centerBox.height / 2 };
	looseScroller.dispatchEvent(
		new DragEvent("drop", {
			bubbles: true,
			cancelable: true,
			composed: true,
			dataTransfer: centerData,
			...centerPoint,
		}),
	);
	await waitFor(() =>
		assert.equal(
			document.querySelectorAll(`${looseFrame} [data-chip-kind="mention"]`).length,
			1,
			"center drop still inserts a mention chip via AttachDropZone",
		),
	);
	assert.equal(reactDropCaptures, 1, "center drop reaches React onDropCapture");
	assert.equal(deployScroller.isConnected, true);
	assert.deepEqual(page.errors, []);
});
