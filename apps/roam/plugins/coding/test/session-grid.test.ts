// Real pointer drags: native link drags from the rail, then layout tab drags across the nested session area.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { SessionPresence } from "@earendil-works/pi-roam/v1/sessions";
import { BROWSER_SKIP, DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { NOTES, SIDE } from "../../../test/coding-area.ts";
import { codingWorld } from "../../../test/coding-world.ts";
import { addView, recordFrames, sentFrames, sentHolds } from "../../../test/page-tools.ts";
import { frames } from "../../../test/transcript-page.ts";
import { eventually } from "../../../test/until.ts";

const row = (session: SessionId) => `[data-coding-row='${session}']`;
const frame = (session: SessionId) => `[data-coding-session='${session}']`;
const field = (session: SessionId) => `${frame(session)} [data-composer-field]`;
const tab = (session: SessionId) => `[data-pane-tab='${session}']`;

await describe("the Coding session grid", async () => {
	await it(
		"splits from the rail, moves the session, and keeps the desktop layout across a phone visit",
		{ skip: BROWSER_SKIP },
		async () => {
			const w = await codingWorld(DESKTOP);
			try {
				const { browser } = w.page;
				const { deployFix, loose } = w;
				await w.page.open(w.at([w.pi, w.p3, deployFix]));
				await browser.type(field(deployFix), "Review deployment");
				const box = await browser.box(frame(deployFix));
				await browser.drag(row(loose), box.x + box.width - 40, box.y + box.height / 2);
				await browser.wait(`document.querySelector("${row(loose)}[data-active]") !== null`);
				await browser.type(field(loose), "Check release");
				const left = await browser.box(frame(deployFix));
				assert.ok((await browser.box(frame(loose))).x > left.x);
				await browser.drag(`${tab(loose)} [role='tab']`, left.x + 30, left.y + left.height / 2);
				await frames(browser);
				const reversed = async () =>
					assert.ok((await browser.box(frame(loose))).x < (await browser.box(frame(deployFix))).x);
				await reversed();
				await browser.click(field(deployFix));
				await browser.wait(`document.querySelector("${row(deployFix)}[data-active]") !== null`);
				await browser.reload();
				await browser.wait(
					`document.querySelector("${field(loose)}") !== null && document.querySelector("${field(deployFix)}") !== null`,
				);
				await reversed();
				await browser.size(PHONE);
				await browser.click("[data-coding-rail-open]");
				await browser.click(`[data-coding-drawer] ${row(loose)}`);
				await browser.wait(
					`document.querySelector("${field(loose)}")?.textContent.includes("Check release") && document.querySelector("${frame(deployFix)}") === null`,
				);
				await browser.size(DESKTOP);
				await browser.wait(
					`document.querySelector("${field(deployFix)}")?.textContent.includes("Review deployment")`,
				);
				await reversed();
				assert.deepEqual(browser.errors, []);
				assert.deepEqual(w.page.server.errors, []);
			} finally {
				await w.close();
			}
		},
	);

	await it(
		"keeps a neighbour's side view, leaves mention drops in the editor, and releases hidden presence",
		{ skip: BROWSER_SKIP },
		async () => {
			const w = await codingWorld(DESKTOP, "light", "owner", [SIDE]);
			try {
				const { page, deployFix, loose } = w;
				const { browser } = page;
				await recordFrames(page);
				await page.open(w.at([w.pi, w.p3, deployFix]));
				await browser.wait(`document.querySelector("${field(deployFix)}") !== null`);
				const editor = await browser.box(field(deployFix));
				const x = editor.x + editor.width / 2;
				const y = editor.y + editor.height / 2;
				// Pause at the field so Chromium delivers its dragover before the release.
				await browser.drag(row(loose), x, y, async () => {
					await new Promise((resolve) => {
						setTimeout(resolve, 100);
					});
					await browser.call("Input.dispatchMouseEvent", {
						type: "mouseMoved",
						x: x + 1,
						y,
						button: "left",
						buttons: 1,
					});
					await new Promise((resolve) => {
						setTimeout(resolve, 100);
					});
				});
				await frames(browser);
				assert.equal(await browser.evaluate(`document.querySelectorAll("[data-chip-kind='mention']").length`), 1);
				assert.equal(await browser.evaluate(`document.querySelectorAll("[data-coding-session]").length`), 1);
				await addView(page, NOTES);
				await browser.click("[data-side-go]");
				await browser.wait(`location.pathname.endsWith("/${NOTES}/start-next")`);
				const box = await browser.box(frame(deployFix));
				await browser.drag(row(loose), box.x + box.width - 30, box.y + box.height / 2);
				await browser.wait(`document.querySelector("${row(loose)}[data-active]") !== null`);
				await browser.reload();
				await browser.wait(
					`document.querySelector("${field(deployFix)}") !== null && document.querySelector("${field(loose)}") !== null`,
				);
				await browser.wait(
					`document.querySelector("${frame(deployFix)} [data-side-entry='notes']")?.dataset.sidePage === "start-next"`,
				);
				assert.equal(
					await browser.evaluate(
						`document.querySelector("${frame(deployFix)} [data-coding-area]")?.dataset.codingArea`,
					),
					`side:${NOTES}`,
				);
				await eventually(
					() => sentHolds(page),
					(holds) =>
						holds.some((hold) => hold.contract === SessionPresence.name && hold.params.includes(deployFix)),
				);
				const presence = (await sentHolds(page)).find(
					(hold) => hold.contract === SessionPresence.name && hold.params.includes(deployFix),
				);
				assert.ok(presence);
				await browser.click(`${tab(deployFix)} [role='tab']`);
				await browser.wait(`location.pathname.endsWith("/${NOTES}/start-next")`);
				const target = await browser.box(frame(deployFix));
				await browser.drag(`${tab(loose)} [role='tab']`, target.x + target.width / 2, target.y + target.height / 2);
				await browser.wait(`document.querySelector("${row(loose)}[data-active]") !== null`);
				await eventually(
					() => sentFrames(page),
					(events) => events.some((event) => event.kind === "release" && event.id === presence.id),
				);
				await w.store((store, ctx) =>
					store.setArchived({ parent: w.p3, workspace: deployFix, archived: true }, ctx),
				);
				await browser.wait(`document.querySelector("${row(deployFix)}") === null`);
				await browser.wait(`document.querySelector("${tab(deployFix)}") === null`);
				assert.equal(
					await browser.evaluate<boolean>(
						`location.pathname.includes(${JSON.stringify(loose)}) && document.querySelector("${frame(loose)}") !== null`,
					),
					true,
				);
				assert.deepEqual(browser.errors, []);
			} finally {
				await w.close();
			}
		},
	);
});
