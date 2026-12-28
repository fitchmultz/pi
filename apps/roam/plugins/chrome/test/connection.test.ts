// The connection to the server (`connection.tsx`) in Chromium. Only the desktop shows the status label, but the
// accessibility tree gives it at both widths. Skipped without `PI_ROAM_BROWSER_TESTS=1` and `CHROMIUM_BIN`.
// roam-test: service worker (the offline status with the server gone)

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { BROWSER_SKIP, DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { chromePage, statusNames } from "./chrome-page.ts";

const STATUS = `document.querySelector("[data-connection]")`;

describe("the connection status", { skip: BROWSER_SKIP }, () => {
	for (const viewport of [DESKTOP, PHONE])
		it(`shows nothing while connected, then a named cloud when the server stops (${viewport.phone ? "phone" : "desktop"})`, async () => {
			await chromePage(
				"anna",
				async (page) => {
					await page.open("/");
					const { browser } = page;
					await browser.wait(`document.querySelector("[data-title-bar] [data-account]") !== null`);
					assert.equal(await browser.evaluate(`${STATUS} === null`), true);
					const end = await browser.box('[data-title-bar-slot="end"]');
					assert.equal(end.width, (await browser.box("[data-title-bar] [data-account]")).width, "no idle gap");
					await page.server.stop(context);
					await browser.wait(`${STATUS} !== null`);
					const icon = await browser.box("[data-connection] svg");
					const status = await browser.box("[data-connection]");
					const account = await browser.box("[data-title-bar] [data-account]");
					assert.equal(icon.width, 20);
					assert.equal(icon.height, 20);
					assert.equal(icon.y + icon.height / 2, account.y + account.height / 2);
					assert.equal(status.width === icon.width, viewport.phone);
					assert.equal(await browser.evaluate(`getComputedStyle(${STATUS}).pointerEvents`), "none");
					assert.equal(
						await browser.evaluate(`${STATUS}.textContent === ${STATUS}.getAttribute("aria-label")`),
						true,
					);
					// Astra, ERNDL-1271 round 1, should 8: a status names itself only by its label, not by its text.
					const names = await statusNames(page);
					assert.ok(
						names.some((name) => name === "Offline" || name === "Connecting…"),
						JSON.stringify(names),
					);
					// The page logs its link's failures while the server is gone.
					page.browser.errors.splice(0);
				},
				{ viewport },
			);
		});

	for (const viewport of [DESKTOP, PHONE])
		it(`starts offline at home in the loading shell and draws the page once the network returns (${viewport.phone ? "phone" : "desktop"})`, async () => {
			await chromePage(
				"anna",
				async (page) => {
					const { browser } = page;
					await page.open("/");
					await browser.wait(`document.querySelector("[data-frame]")?.dataset.frame === "app"`);
					await browser.wait("navigator.serviceWorker.controller !== null");
					assert.deepEqual(page.browser.errors, [], "nothing logged before going offline");
					await browser.call("Network.enable");
					await browser.call("Network.emulateNetworkConditions", {
						offline: true,
						latency: 0,
						downloadThroughput: -1,
						uploadThroughput: -1,
					});
					await page.open("/");
					await browser.wait(`document.querySelector("[data-connection]")?.dataset.connection === "waiting"`);
					const shell = `document.querySelector("[data-shell-loading]")`;
					assert.equal(await browser.evaluate(`${shell} !== null`), true, "the loading shell is drawn");
					assert.equal(await browser.evaluate(`document.querySelector("[data-frame]")?.dataset.frame`), "loading");
					assert.equal(
						await browser.evaluate(
							`document.querySelector("[data-top-bar], [data-title-bar], [data-corner-button]") === null`,
						),
						true,
						"no chrome during the first load",
					);
					assert.equal(
						await browser.evaluate(`${shell}.querySelector("[data-connection]")?.getAttribute("aria-label")`),
						"Offline",
						"the chrome's own connection status",
					);
					assert.equal(
						await browser.evaluate(
							`${shell}.querySelector("[data-connection] svg").checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
						),
						true,
						"the offline cloud shows",
					);
					assert.equal(
						await browser.evaluate(`[...${shell}.querySelectorAll("p")].map((p) => p.textContent).join(" ")`),
						"Check that Pi is running and reachable from this device. This page reconnects on its own.",
					);
					assert.equal(
						await browser.evaluate(`document.body.innerText.trim().length > 0`),
						true,
						"the page is not blank",
					);
					await browser.evaluate("void (window.sameDocument = true)");
					await browser.call("Network.emulateNetworkConditions", {
						offline: false,
						latency: 0,
						downloadThroughput: -1,
						uploadThroughput: -1,
					});
					await browser.wait(
						`document.querySelector("[data-shell-loading]") === null && document.querySelector("[data-frame]")?.dataset.frame === "app"`,
					);
					assert.equal(
						await browser.evaluate("window.sameDocument === true"),
						true,
						"the page recovers without a reload",
					);
					assert.equal(await browser.evaluate(`document.querySelector("[data-connection]") === null`), true);
					assert.deepEqual(page.browser.errors, [], "nothing unexpected logged during offline recovery");
				},
				{ viewport },
			);
		});
});
