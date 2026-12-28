// The rail's Parked section (`rail-listed.tsx`, `rail-parked.tsx`, `parked.ts`) in the coding app on its server
// (`codingPage`), the sessions the person's mark parks and the list the server's Selection of them: Park moves a session
// out of its active level and below Places, above Archive; Unpark returns it to its level, the focus with it, opening no
// folded level. Pin and Park are mutually exclusive, each moving focus to the other section. A place whose sessions all
// show in Parked says so; a failed list says why without hiding sessions; Parked opens a session without unfolding its
// project on a phone.

import assert from "node:assert/strict";
import { it } from "node:test";
import { MyMarks, SelectionList, type SessionId } from "@earendil-works/pi-roam/v1";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import type { ComponentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { at, type CodingTree, codingPage } from "../../../test/coding-page.tsx";
import { absent, gone, present } from "../../../test/world-page.tsx";
import { Parked } from "../parked.ts";
import { Pinned } from "../pins.ts";
import { itemsAt, openRail } from "./rail-page.tsx";

/** The person's mark on `session`, made before the page opens. */
const mark = ({ things, person }: CodingTree, session: SessionId, name: string) =>
	things.setMark({ person, workspace: session, row: session, mark: name, value: true });
const parked = (tree: CodingTree, session: SessionId) => mark(tree, session, Parked.name);
const pinned = (tree: CodingTree, session: SessionId) => mark(tree, session, Pinned.name);

/** Every mark the page wrote, in order. */
const markWrites = (page: ComponentPage) =>
	page.calls.log.flatMap(({ contract, method, args }) => (contract === MyMarks.name && method === "set" ? args : []));

const PARKED = "[data-coding-sidebar] [data-coding-parked]";
const inParked = (session: SessionId) => `[data-coding-parked-item='${session}']`;
const inPinned = (session: SessionId) => `[data-coding-pinned-item='${session}']`;
const action = (name: string) => `[data-coding-menu] [data-coding-action='pi.coding.${name}']`;

await it("moves one row and its focus between its level and Parked, below Places and above Archive", async () => {
	const { page, pi, p3, loose } = await codingPage({}, (tree) => ({ address: at([tree.pi, tree.loose]) }));
	const item = `${PARKED} ${inParked(loose)}`;
	const parkMark = { workspace: loose, row: loose, mark: Parked.name };
	const pick = async (row: string, name: "park" | "unpark") => {
		await page.user.click(await present(`${row} [data-coding-more]`));
		await page.user.click(await present(action(name)));
		await gone("[data-coding-menu]");
	};
	await present(`[data-coding-places] [data-coding-item='${loose}']`);
	await page.loaded();
	assert.ok(absent(PARKED), "nothing drawn without parked sessions");
	assert.ok(absent(`[data-coding-sidebar] [data-coding-parked-label]`), "no label without parked sessions");
	await pick(`[data-coding-places] [data-coding-item='${loose}']`, "park");
	await present(item);
	assert.deepEqual(markWrites(page), [{ ...parkMark, value: true }]);
	assert.equal(document.querySelector(`${PARKED} [data-coding-parked-label]`)?.textContent, "Parked");
	assert.deepEqual(
		[...document.querySelectorAll<HTMLElement>("[data-coding-rail] [data-coding-section]")].map(
			(section) => section.dataset.codingSection,
		),
		["pi.coding.pinned-section", "pi.coding.places", "pi.coding.parked-section", "pi.coding.archive-section"],
		"Pinned, the active tree, Parked, then Archive",
	);
	await waitFor(() => assert.deepEqual(itemsAt(pi), [p3], "a parked session isn't repeated in its level"));
	assert.equal(
		document.querySelectorAll(`[data-coding-sidebar] [data-coding-row='${loose}'][data-active]`).length,
		1,
		"the shown session is selected in its one row",
	);
	await waitFor(() =>
		assert.ok(document.activeElement?.matches(`${item} [data-coding-row]`) === true, "Park focuses the moved row"),
	);
	await pick(item, "unpark");
	await waitFor(() => assert.deepEqual(itemsAt(pi), [loose, p3], "unparked: back in its level"));
	assert.deepEqual(markWrites(page), [
		{ ...parkMark, value: true },
		{ ...parkMark, value: false },
	]);
	await waitFor(() =>
		assert.ok(
			document.activeElement?.matches(`[data-coding-places] [data-coding-row='${loose}']`) === true,
			"Unpark focuses the row in its level",
		),
	);
	await gone(PARKED);
});

await it("moves between Pinned and Parked, clearing the other mark and taking focus across", async () => {
	const { page, loose } = await codingPage({}, async (tree) => {
		await pinned(tree, tree.loose);
		return { address: at([tree.pi]) };
	});
	const pinMark = { workspace: loose, row: loose, mark: Pinned.name };
	const parkMark = { workspace: loose, row: loose, mark: Parked.name };
	await present(inPinned(loose));
	await page.user.click(await present(`${inPinned(loose)} [data-coding-more]`));
	await page.user.click(await present(action("park")));
	await gone("[data-coding-menu]");
	await present(inParked(loose));
	await gone(inPinned(loose));
	assert.deepEqual(markWrites(page), [
		{ ...pinMark, value: false },
		{ ...parkMark, value: true },
	]);
	await waitFor(() =>
		assert.ok(
			document.activeElement?.matches(`${inParked(loose)} [data-coding-row]`) === true,
			"Park moves focus from Pinned to Parked",
		),
	);
	await page.user.click(await present(`${inParked(loose)} [data-coding-more]`));
	await page.user.click(await present(action("pin")));
	await gone("[data-coding-menu]");
	await present(inPinned(loose));
	await gone(inParked(loose));
	assert.deepEqual(markWrites(page).slice(2), [
		{ ...parkMark, value: false },
		{ ...pinMark, value: true },
	]);
	await waitFor(() =>
		assert.ok(
			document.activeElement?.matches(`${inPinned(loose)} [data-coding-row]`) === true,
			"Pin moves focus from Parked to Pinned",
		),
	);
});

await it("shows the failed list under Parked and leaves every session in its level", async () => {
	const { pi, p3, loose, deployFix } = await codingPage({}, async (tree) => {
		await parked(tree, tree.loose);
		await parked(tree, tree.deployFix);
		return { address: at([tree.pi, tree.p3, tree.deployFix]), refused: [[SelectionList, "Parked list down."]] };
	});
	const error = await present("[data-coding-parked] [data-error-line]");
	assert.match(error.textContent, /Parked list down\./, "the failed list says why");
	assert.equal((await present("[data-coding-parked-label]")).textContent, "Parked");
	await present(`[data-coding-item='${deployFix}']`);
	assert.deepEqual(itemsAt(pi), [loose, p3], "the root keeps its sessions");
	assert.deepEqual(itemsAt(p3), [deployFix], "the project keeps its sessions");
});

await it("opens a parked session without unfolding its project (phone)", async () => {
	const { page, p3, deployFix } = await codingPage({ viewport: PHONE }, async (tree) => {
		await parked(tree, tree.deployFix);
		return { address: at([tree.pi, tree.loose]) };
	});
	await openRail(page, PHONE);
	const fold = `[data-coding-fold='${p3}']`;
	await present(`${fold}[aria-expanded=false]`);
	await page.user.click(await present(`[data-coding-parked] [data-coding-row='${deployFix}']`));
	await present(`[data-coding-session='${deployFix}']`);
	await openRail(page, PHONE);
	await page.loaded();
	assert.equal((await present(fold)).getAttribute("aria-expanded"), "false", "Parked opens no level of its path");
	await page.user.click(await present("[data-coding-parked] [data-coding-more]"));
	await present("[data-coding-menu-sheet] [data-coding-action='pi.coding.unpark']");
});

await it("says how many show in Parked, in its empty note's place; unparked, its session is back", async () => {
	const { page, p3, deployFix } = await codingPage({}, (tree) => ({ address: at([tree.pi, tree.p3]) }));
	const level = `[data-coding-sidebar] [data-coding-level='${p3}']`;
	await page.user.click(await present(`${level} [data-coding-item='${deployFix}'] [data-coding-more]`));
	await page.user.click(await present(action("park")));
	await present(inParked(deployFix));
	await gone(`${level} [data-coding-item]`);
	await waitFor(() =>
		assert.equal(
			document.querySelector(`${level} [data-coding-parked-note]`)?.textContent,
			"1 session in Parked",
			"a level whose sessions all show in Parked says so",
		),
	);
	assert.ok(absent(`${level} [data-coding-empty-note]`), "not Nothing here yet");
	await page.user.click(await present(`${inParked(deployFix)} [data-coding-more]`));
	await page.user.click(await present(action("unpark")));
	await present(`${level} [data-coding-item='${deployFix}']`);
	assert.ok(absent(`${level} [data-coding-parked-note]`), "back: no note");
});
