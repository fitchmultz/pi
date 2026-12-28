// The transcript's picture viewer (`picture-viewer.tsx`, `rows/images.tsx`, `picture-urls.ts`) on a page, at a
// phone's width and a desktop's, on a message of five pictures the probe writes (`test/plugins/transcript-probe`): a
// picture opens the viewer only once every picture of its message settled, so the viewer steps through all five, also
// those whose bytes came late; and the open viewer keeps its pictures' URLs while the list lets their row go, releasing
// them once it closes. Skipped without `PI_ROAM_BROWSER_TESTS=1` and `CHROMIUM_BIN`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type Reference, sessionOf } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	DESKTOP,
	ids,
	type PageWorld,
	PHONE,
	pageWorld,
	type Viewport,
} from "@earendil-works/pi-roam/v1/testing";
import { gatedFrames, gateFrames, releaseFrames } from "../../../test/page-tools.ts";
import { TranscriptProbe } from "../../../test/plugins/transcript-probe/contract.ts";
import { loadAll } from "../../../test/transcript-page.ts";
import { eventually } from "../../../test/until.ts";
import { reportPdf } from "./media-samples.ts";

/** The probe plugin: its page shows a session's conversation. */
const PROBE = fileURLToPath(new URL("../../../test/plugins/transcript-probe/", import.meta.url));

/** A picture of the message that opens the viewer, once pressable. */
const CELL = "[data-transcript-images] button";

/** Whether the viewer shows. */
const SHOWN = `document.querySelector("[data-transcript-viewer]")?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true`;

/** The viewer's words: its count among them ("2 of 5"). */
const VIEWER_TEXT = `document.querySelector("[data-transcript-viewer]").textContent`;

/** A page world on the probe’s page showing a session of its own. */
async function pictures(viewport: Viewport) {
	const w = await pageWorld({ plugins: [PROBE], viewport });
	const { page } = w;
	await w.recordFrames();
	const session = sessionOf(
		await w.store((store, ctx) =>
			store.makeWorkspace(
				{
					kind: SessionWorkspace.name,
					workspace: w.team,
					name: "Pictures",
					input: {},
					by: { kind: "plugin", plugin: ids.plugin("test.maker") },
				},
				ctx,
			),
		),
	);
	const writer = (write: (probe: Reference<typeof TranscriptProbe>) => Promise<unknown>) =>
		page.server.host.root(async (ctx) => write(await ctx.get(TranscriptProbe, { session })), context);
	const say = (text: string, images?: number) =>
		writer((probe) =>
			probe.say({ from: { kind: "person", person: page.as.person, name: page.as.name }, text, images }, context),
		);
	const open = async () => {
		await page.open(`/probe?session=${session}&composer=0`);
		await w.shows("[data-transcript-scroller]");
	};
	await open();
	return { w, say, writer, open };
}

it("renders the signed PDF in Chromium under the page and response CSPs", { skip: BROWSER_SKIP }, async () => {
	const { w, writer } = await pictures(DESKTOP);
	try {
		const { browser, as } = w.page;
		await writer((probe) =>
			probe.say(
				{ from: { kind: "person", person: as.person, name: as.name }, text: "Report", pdf: btoa(reportPdf()) },
				context,
			),
		);
		await w.shows('[data-media-action="preview"]');
		await browser.click('[data-media-action="preview"]');
		const frame = 'iframe[title="report.pdf"]';
		await w.shows(frame);
		await browser.settled(frame);
		// Chromium renders the PDF in a separate process. The frame can load even when the viewer is blank.
		// Look for the green square drawn by the PDF itself, independent of the viewer's theme and zoom.
		await eventually(async () => {
			const clip = { ...(await browser.box(frame)), scale: 1 };
			const { data } = (await browser.call("Page.captureScreenshot", { format: "png", clip })) as { data: string };
			return browser.evaluate<boolean>(`(async () => {
				const image = new Image();
				image.src = "data:image/png;base64,${data}";
				await image.decode();
				const canvas = new OffscreenCanvas(image.width, image.height).getContext("2d");
				canvas.drawImage(image, 0, 0);
				const pixels = canvas.getImageData(0, 0, image.width, image.height).data;
				for (let i = 0; i < pixels.length; i += 4) {
					if (pixels[i] === 0 && pixels[i + 1] === 255 && pixels[i + 2] === 0) return true;
				}
				return false;
			})()`);
		}, Boolean);
		assert.deepEqual(browser.errors, []);
	} finally {
		await w.close();
	}
});

it(
	"renews a stale picture on open, saves only the new address, and retries a failed image",
	{ skip: BROWSER_SKIP },
	async () => {
		const { w, say } = await pictures(DESKTOP);
		const { page } = w;
		const { browser } = page;
		const picture = "img[data-image-viewer-picture]";
		try {
			await say("one", 1);
			await w.shows(CELL);
			await browser.evaluate(`(() => {
			window.original = document.querySelector('${CELL} img').src;
			const now = Date.now;
			Date.now = () => now() + 3600000;
			window.saves = [];
			HTMLAnchorElement.prototype.click = function() { window.saves.push(this.href); };
		})()`);
			await gateFrames(page, '"part":1');
			await browser.click(CELL);
			await browser.wait(SHOWN);
			await gatedFrames(page);
			await browser.click("[data-transcript-viewer-save]");
			assert.equal(await browser.evaluate("window.saves.length"), 0);
			await releaseFrames(page);
			await browser.wait(`window.saves.length === 1 && document.querySelector('${picture}')?.naturalWidth > 0`);
			assert.ok(
				await browser.evaluate(
					`window.saves[0] !== window.original && window.saves[0] === document.querySelector('${picture}').src`,
				),
			);
			await browser.evaluate(`document.querySelector('${picture}').dispatchEvent(new Event("error"))`);
			await w.shows("[data-transcript-viewer-retry]");
			await browser.click("[data-transcript-viewer-retry]");
			await browser.wait(
				`document.querySelector('${picture}')?.naturalWidth > 0 && document.querySelector('${picture}').src !== window.saves[0]`,
			);
			assert.deepEqual(browser.errors, []);
		} finally {
			await w.close();
		}
	},
);

/** Presses → in the viewer. */
async function next(w: PageWorld): Promise<void> {
	for (const type of ["rawKeyDown", "keyUp"] as const)
		await w.page.browser.call("Input.dispatchKeyEvent", {
			type,
			key: "ArrowRight",
			code: "ArrowRight",
			windowsVirtualKeyCode: 39,
		});
}

for (const viewport of [PHONE, DESKTOP]) {
	describe(`the picture viewer at ${viewport.phone ? 400 : 1300} px`, { skip: BROWSER_SKIP }, () => {
		// Astra must 2: a press snapshot only the pictures loaded then, so the late ones were never reachable.
		it("opens once every picture of the message settled, and steps through all of them, the late ones too", async () => {
			const { w, say } = await pictures(viewport);
			const { page } = w;
			try {
				// The second picture's bytes and every later ask held back.
				await gateFrames(page, '"part":2');
				await say("five", 5);
				await page.browser.wait(
					`window.gate.held.length > 0 && document.querySelectorAll('[data-transcript-image="loaded"]').length === 1`,
				);
				assert.equal(
					await page.browser.evaluate(`document.querySelectorAll(${JSON.stringify(CELL)}).length`),
					0,
					"nothing opens while a picture still loads",
				);
				await releaseFrames(page);
				await page.browser.wait(`document.querySelectorAll(${JSON.stringify(CELL)}).length === 4`);
				await page.browser.click(CELL);
				await page.browser.wait(SHOWN);
				await page.browser.wait(`${VIEWER_TEXT}.includes("1 of 5")`);
				for (const at of [2, 3, 4, 5]) {
					await next(w);
					await page.browser.wait(`${VIEWER_TEXT}.includes("${at} of 5")`);
				}
				assert.deepEqual(w.page.browser.errors, []);
			} finally {
				await w.close();
			}
		});

		// Astra must 3: the list letting the opener's row go released the open viewer's URLs.
		it("keeps the open viewer's pictures while the list lets their row go, and releases them once it closes", async () => {
			const { w, say, writer, open } = await pictures(viewport);
			const { page } = w;
			try {
				// The message, then more rows after it than the list keeps drawn at its end (`KEEP_ROWS` in
				// `list/plain-list.tsx`), the page opened anew on them.
				await say("five", 5);
				await writer((probe) =>
					probe.seed(
						{ from: { kind: "person", person: page.as.person, name: page.as.name }, count: 2000 },
						context,
					),
				);
				await open();
				await loadAll(page.browser);
				await page.browser.evaluate(`document.querySelector(${JSON.stringify(CELL)}).scrollIntoView()`);
				await page.browser.wait(`document.querySelectorAll(${JSON.stringify(CELL)}).length === 4`);
				await page.browser.evaluate(`window.picture = document.querySelector('${CELL} img').src`);
				assert.ok(
					await page.browser.evaluate("new URL(window.picture).pathname.startsWith('/x/pi.sessions/media/')"),
				);
				assert.equal(
					await page.browser.evaluate(`(async () => {
					const response = await fetch(window.picture, {headers:{Range:"bytes=0-7"}});
					return response.status === 206 && (await response.arrayBuffer()).byteLength === 8;
				})()`),
					true,
				);
				await page.browser.click(CELL);
				await page.browser.wait(SHOWN);
				// The reader back at the end (the viewer covers the list: a wheel turn down and a scroll by script), at rest
				// there: the oldest rows leave, the message's among them.
				await page.browser.evaluate(`(() => {
					const scroller = document.querySelector("[data-transcript-scroller]");
					scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
					scroller.scrollTop = scroller.scrollHeight;
				})()`);
				await page.browser.wait(`document.querySelector(${JSON.stringify(CELL)}) === null`);
				assert.equal(await page.browser.evaluate(SHOWN), true, "the viewer still open");
				await page.browser.wait(
					`Array.from(document.querySelectorAll("[data-transcript-viewer] img")).some(img => img.src === window.picture)`,
				);
				await page.browser.back();
				await page.browser.wait(`!(${SHOWN})`);
				await page.browser.wait(`!Array.from(document.images).some(img => img.src === window.picture)`);
				assert.deepEqual(w.page.browser.errors, []);
			} finally {
				await w.close();
			}
		});
	});
}
