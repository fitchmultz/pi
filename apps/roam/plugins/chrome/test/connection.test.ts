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
					// Instrument WebSocket and observe exact connecting -> waiting transitions before stopping the server
					// so we can prove clicking Reconnect now triggers an immediate retry well under Chord's >= 4s backoff.
					await browser.evaluate(`(() => {
						const Orig = window.WebSocket;
						window.__roamReconnectAttempts = 0;
						window.__roamWaitingTransition = null;
						window.WebSocket = function (...args) {
							window.__roamReconnectAttempts += 1;
							return new Orig(...args);
						};
						window.WebSocket.prototype = Orig.prototype;
						let lastState = null;
						const record = () => {
							const el = document.querySelector("[data-connection]");
							const state = el?.dataset.connection ?? null;
							if (lastState === "connecting" && state === "waiting") {
								window.__roamWaitingTransition = {
									attempts: window.__roamReconnectAttempts,
									at: performance.now(),
								};
							}
							lastState = state;
						};
						new MutationObserver(record).observe(document.body, {
							subtree: true,
							childList: true,
							attributes: true,
							attributeFilter: ["data-connection"],
						});
						record();
					})()`);
					await page.server.stop(context);
					// Wait for a fresh connecting -> waiting transition once backoff is >= 4s (after 4 failed attempts).
					await browser.wait(
						`window.__roamWaitingTransition !== null && window.__roamWaitingTransition.attempts >= 4 && ${STATUS}?.dataset.connection === "waiting"`,
					);
					const icon = await browser.box("[data-connection] svg");
					const account = await browser.box("[data-title-bar] [data-account]");
					assert.equal(icon.width, 20);
					assert.equal(icon.height, 20);
					assert.equal(icon.y + icon.height / 2, account.y + account.height / 2);
					assert.equal(
						await browser.evaluate(`getComputedStyle(${STATUS}).pointerEvents`),
						"auto",
						"disconnected waiting status is interactive",
					);
					assert.equal(
						await browser.evaluate(`document.querySelector("[data-connection-reconnect]") !== null`),
						true,
						"shows Reconnect now button while offline",
					);
					// Snapshot attempt count, waiting timestamp, and current clock together immediately before clicking
					// so the elapsed time since entering waiting and click-to-retry interval are measured atomically.
					const snapshot = (await browser.evaluate(`({
						attempts: window.__roamReconnectAttempts,
						waitingAt: window.__roamWaitingTransition.at,
						now: performance.now(),
					})`)) as { readonly attempts: number; readonly waitingAt: number; readonly now: number };
					const sinceWaitingMs = snapshot.now - snapshot.waitingAt;
					assert.ok(
						sinceWaitingMs < 1500,
						`fresh waiting entry right before click (${String(sinceWaitingMs)}ms ago)`,
					);
					await browser.evaluate(`document.querySelector("[data-connection-reconnect]").click()`);
					await browser.wait(`window.__roamReconnectAttempts >= ${String(snapshot.attempts + 1)}`);
					const afterClick = Number(await browser.evaluate(`performance.now()`));
					const clickDelayMs = afterClick - snapshot.now;
					const totalSinceWaitingMs = afterClick - snapshot.waitingAt;
					assert.ok(
						clickDelayMs < 1000 && totalSinceWaitingMs < 2500,
						`Reconnect now triggered retry in ${String(clickDelayMs)}ms (${String(totalSinceWaitingMs)}ms into >=4s backoff)`,
					);
					assert.equal(
						await browser.evaluate(
							`${STATUS}.getAttribute("aria-label") === "Offline" || ${STATUS}.getAttribute("aria-label") === "Connecting…"`,
						),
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
