// Real pointer drags: native link drags from the rail, then layout tab drags across the nested session area.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { BROWSER_SKIP, DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { codingWorld } from "../../../test/coding-world.ts";
import { frames } from "../../../test/transcript-page.ts";

const row = (session: SessionId) => `[data-coding-row='${session}']`;
const frame = (session: SessionId) => `[data-coding-session='${session}']`;
const field = (session: SessionId) => `${frame(session)} [data-composer-field]`;
const tab = (session: SessionId) => `[data-pane-tab='${session}']`;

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
			await browser.wait(`document.querySelector("${field(deployFix)}")?.textContent.includes("Review deployment")`);
			await reversed();
			assert.deepEqual(browser.errors, []);
			assert.deepEqual(w.page.server.errors, []);
		} finally {
			await w.close();
		}
	},
);
