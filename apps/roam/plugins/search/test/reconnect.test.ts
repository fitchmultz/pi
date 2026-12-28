// Message search over the coding app's command menu when the browser links drop for real: a search call in flight
// fails with the link and runs again after the reconnect with its query and focus kept; results already shown keep
// their highlighted hit and are not searched again. Skipped without `PI_ROAM_BROWSER_TESTS=1` and `CHROMIUM_BIN`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { SessionSearch } from "@earendil-works/pi-roam/v1/search";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import {
	BROWSER_SKIP,
	DESKTOP,
	type OpenedPage,
	owner,
	PHONE,
	type Viewport,
} from "@earendil-works/pi-roam/v1/testing";
import { type CodingWorld, codingWorld } from "../../../test/coding-world.ts";
import { gatedFrames, gateFrames, heldFrames, recordFrames } from "../../../test/page-tools.ts";
import { TranscriptAnswer } from "../../../test/plugins/transcript-answer/contract.ts";
import { eventually } from "../../../test/until.ts";

const ANSWER = "test/plugins/transcript-answer";
const INPUT = "[data-command-menu] input";
const TOGGLE = "[data-command-menu-button]";
const DRAWER_OPEN = "[data-coding-rail-open]";

async function indexed(w: CodingWorld, query: string, count: number) {
	const server = w.page.server;
	const client = await server.client(await owner(server, context), context);
	try {
		const search = await client.get(SessionSearch, {}, context);
		return await eventually(
			() => search.search({ query, limit: 10 }, context),
			(hits) => hits.length === count,
		);
	} finally {
		await client.close(context);
	}
}

async function dropLinks(page: OpenedPage) {
	const signIn = await page.server.host.root(async (ctx) => {
		const rows = await (await ctx.get(SignIns, {})).rows.ofPersonByLastUse.page({ person: page.as.person }, 10, ctx);
		const pageSignIn = rows.items.at(0)?.signIn;
		if (pageSignIn === undefined) {
			throw new Error("the page has no sign-in");
		}
		return pageSignIn;
	}, context);
	(await page.server.host.registry(ServerRuntime, context)).value.closeLinks(signIn);
}

async function observeConnection(page: OpenedPage) {
	await page.browser.evaluate(`void (window.connectionLog = [], new MutationObserver(() => {
		const state = document.querySelector("[data-connection]")?.getAttribute("data-connection") ?? null;
		if (window.connectionLog.at(-1) !== state) window.connectionLog.push(state);
	}).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["data-connection"], childList: true }))`);
}

async function reconnect(page: OpenedPage) {
	await observeConnection(page);
	await dropLinks(page);
	await page.browser.wait(`window.connectionLog.includes("waiting") && window.connectionLog.at(-1) === null`);
}

async function openSearchPage(page: OpenedPage, viewport: Viewport) {
	const { browser } = page;
	await browser.wait(`document.querySelector(${JSON.stringify(viewport.phone ? DRAWER_OPEN : TOGGLE)}) !== null`);
	if (viewport.phone) {
		await browser.click(DRAWER_OPEN);
		await browser.wait('document.querySelector("[data-coding-drawer]") !== null');
	}
	await browser.click(TOGGLE);
	await browser.wait(`document.activeElement?.matches(${JSON.stringify(INPUT)})`);
	const command = '[data-command-row="Search messages…"]';
	await browser.wait(`document.querySelector(${JSON.stringify(command)}) !== null`);
	await browser.click(command);
	await browser.wait(`document.querySelector("[data-command-chip]")?.textContent === "Search messages"`);
	await browser.wait(`document.querySelector(${JSON.stringify(INPUT)})?.value === ""`);
	await browser.wait('document.body.textContent.includes("Search messages in all sessions")');
}

async function arrowDown(page: OpenedPage) {
	for (const type of ["keyDown", "keyUp"] as const) {
		await page.browser.call("Input.dispatchKeyEvent", {
			type,
			key: "ArrowDown",
			code: "ArrowDown",
			windowsVirtualKeyCode: 40,
		});
	}
}

async function searchAcrossReconnect(viewport: Viewport) {
	const w = await codingWorld(viewport, "light", "owner", [ANSWER]);
	try {
		const { browser, server } = w.page;
		const NEEDLE = "tanzanite";
		await server.host.root(async (ctx) => {
			const writer = await ctx.get(TranscriptAnswer, { session: w.deployFix });
			await writer.answer({ text: `The ${NEEDLE} rollout is ready.`, at: 1_000_000 }, ctx);
			await writer.answer({ text: `Later ${NEEDLE} notes.`, at: 2_000_000 }, ctx);
		}, context);
		await indexed(w, NEEDLE, 2);
		await recordFrames(w.page);
		await w.page.open(w.at([w.pi, w.loose]));
		await openSearchPage(w.page, viewport);
		// The search call is in flight and the link drops before its answer.
		await gateFrames(w.page, NEEDLE);
		await browser.type(INPUT, NEEDLE);
		await gatedFrames(w.page);
		assert.ok(
			(await heldFrames(w.page)).some(({ kind }) => kind === "call"),
			"a search call is in flight",
		);
		await observeConnection(w.page);
		await dropLinks(w.page);
		await browser.evaluate("window.gate.held.length = 0; window.gate.match = undefined");
		await browser.wait(`window.connectionLog.includes("waiting") && window.connectionLog.at(-1) === null`);
		// The page reconnects by itself and runs the failed search again, keeping the query and focus.
		await browser.wait('document.querySelectorAll("[data-search-hit]").length === 2');
		assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(INPUT)})?.value`), NEEDLE);
		assert.equal(await browser.evaluate(`document.activeElement?.matches(${JSON.stringify(INPUT)})`), true);
		// Choose a result, then drop the link again with the results shown.
		await arrowDown(w.page);
		const chosen = `document.querySelector("[data-search-hit][data-highlighted]")?.getAttribute("href")`;
		await browser.wait(`${chosen} !== undefined && ${chosen} !== null`);
		const before = await browser.evaluate<string | null>(chosen);
		if (before === null) {
			throw new Error("no highlighted result");
		}
		await reconnect(w.page);
		assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(INPUT)})?.value`), NEEDLE);
		assert.equal(await browser.evaluate(`document.activeElement?.matches(${JSON.stringify(INPUT)})`), true);
		assert.equal(await browser.evaluate<string | null>(chosen), before);
		assert.equal(await browser.evaluate('document.querySelectorAll("[data-search-hit]").length'), 2);
		assert.deepEqual(browser.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await w.close();
	}
}

const RETRIES = "retries a search lost with the link and keeps shown results and choice";

await describe("message search across a page reconnect", { skip: BROWSER_SKIP }, async () => {
	await Promise.all([
		it(`${RETRIES} (desktop)`, () => searchAcrossReconnect(DESKTOP)),
		it(`${RETRIES} (phone)`, () => searchAcrossReconnect(PHONE)),
	]);
});
