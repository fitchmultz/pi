// The transcript on a page: history anchoring, paging, trimming, WebKit/non-anchoring, visibility, and row GC.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { defined } from "../../../test/defined.ts";
import { gateFrames, releaseFrames } from "../../../test/page-tools.ts";
import {
	backToTheEnd,
	beforeLoad,
	EDGE_SHOWN,
	frames,
	leaveTheEnd,
	loadAll,
	NO_ANCHORING,
	type Scrolled,
	scrolled,
	TO_END_SHOWN,
	wheel,
} from "../../../test/transcript-page.ts";
import {
	assertRowKept,
	describeTranscriptLooks,
	LONG,
	rested,
	settled,
	toTheLoadedStart,
	waitEdgeIdle,
	waitNoTransform,
	wheelToEdgeLoading,
} from "./transcript-view-world.ts";

const START_SHOWN = `${EDGE_SHOWN} && document.querySelector('[data-transcript-edge="start"]') !== null`;

await describeTranscriptLooks(
	"the transcript on a page: anchoring, paging, trimming, and visibility",
	async ({ world, seeded, openSeeded }) => {
		await it("jumping back to a band drawn before draws it", async () => {
			const w = world();
			const session = await seeded("Jump band");
			await w.show(session);
			await loadAll(w.page.browser);
			const target = Math.floor((await scrolled(w.page.browser)).height * 0.6);
			for (const where of [target, 0, target, 0, target]) {
				await w.page.browser.evaluate<number>(
					`document.querySelector("[data-transcript-scroller]").scrollTop = ${where}`,
				);
				await frames(w.page.browser, 5);
				const at = await scrolled(w.page.browser);
				assert.ok(
					at.rows.some((row) => row.top < at.client && row.top + row.height > 0),
					`a row drawn in the viewport at ${at.top}`,
				);
			}
		});

		await it("back at the end lets go of the oldest rows but those selected, and draws them again scrolling up", async () => {
			const w = world();
			const big = await seeded("Two thousand", 2000);
			await w.show(big);
			await loadAll(w.page.browser);
			assert.ok(await w.page.browser.evaluate<boolean>(START_SHOWN), "the conversation's start is visible");
			const all = (await scrolled(w.page.browser)).rows.length;
			assert.ok(all > 500, `every loaded row drawn: ${all}`);
			const held = await w.page.browser.evaluate<string>(
				`(() => { const rows = document.querySelectorAll("[data-transcript-scroller] [data-row-key]"); const row = rows[20]; getSelection().selectAllChildren(row); return row.dataset.rowKey; })()`,
			);
			await backToTheEnd(w.page.browser);
			await w.page.browser.wait(
				`document.querySelectorAll('[data-transcript-scroller] [data-row-key]').length < ${all}`,
			);
			assert.equal(
				await w.page.browser.evaluate<boolean>(`document.querySelector('[data-row-key="${held}"]') !== null`),
				true,
				"the selected row kept",
			);
			await w.page.browser.evaluate<boolean>("(getSelection().removeAllRanges(), true)");
			await wheel(w.page.browser, 50);
			await w.page.browser.wait(
				`document.querySelectorAll('[data-transcript-scroller] [data-row-key]:not([data-row-key="edge"])').length <= 30`,
			);
			assert.ok((await scrolled(w.page.browser)).atEnd, "still at the end");
			assert.equal(
				await w.page.browser.evaluate<boolean>(`document.querySelector('[data-row-key="${held}"]') === null`),
				true,
				"the old rows left",
			);
			await loadAll(w.page.browser);
			const redrawn = (await scrolled(w.page.browser)).rows;
			assert.equal(redrawn.length, all, "every row drawn again");
			assert.ok(
				redrawn.some((row) => row.key === held),
				"the previously trimmed row drawn again",
			);
		});

		await it("keeps the first visible row in place as an earlier page arrives", async () => {
			const w = world();
			const long = await seeded("Anchored", 600);
			await w.show(long);
			await frames(w.page.browser, 3);
			await gateFrames(w.page, '"descending"');
			await wheelToEdgeLoading(w);
			const before = defined(
				(await rested(w)).rows.find((row) => row.top + row.height > 0),
				"first visible row",
			);
			await releaseFrames(w.page);
			await waitEdgeIdle(w);
			await frames(w.page.browser, 3);
			const after = await scrolled(w.page.browser);
			assertRowKept(after, before, "the first visible row kept its place");
			const keys = after.rows.map((row) => row.key).join();
			await frames(w.page.browser, 2);
			assert.equal((await scrolled(w.page.browser)).rows.map((row) => row.key).join(), keys);
		});

		await it("a reader at the top of the loaded rows keeps their place as an earlier page arrives", async () => {
			const w = world();
			const long = await seeded("At the top", 600);
			await w.show(long);
			await frames(w.page.browser, 3);
			await gateFrames(w.page, '"descending"');
			const before = await toTheLoadedStart(w);
			const first = defined(
				before.rows.find((row) => row.key !== "edge" && row.top >= 0 && row.top < before.client),
				"first visible row at top",
			);
			await releaseFrames(w.page);
			await waitEdgeIdle(w);
			await waitNoTransform(w);
			const after = await rested(w);
			assertRowKept(after, first, "the first visible row kept its place");
			assert.ok(
				after.top - before.top > after.client,
				`scrolled down by the page that arrived: ${before.top} px, then ${after.top} px`,
			);
		});

		await it("a reader at the top of the loaded rows, a run's row first, keeps their place as an earlier page arrives", async () => {
			const w = world();
			const long = await w.session("Long runs");
			await w.writer(long, (probe) => probe.seed({ from: w.reader, count: 1225, callsPerTurn: 10 }, context));
			await w.show(long);
			await frames(w.page.browser, 3);
			const runFirst = `document.querySelector('[data-row-key="edge"] + [data-row-key="act:edge"]') !== null`;
			let before: Scrolled | undefined;
			for (let i = 0; i < 20 && before === undefined; i++) {
				await gateFrames(w.page, '"descending"');
				const atTop = await toTheLoadedStart(w);
				if (await w.page.browser.evaluate<boolean>(runFirst)) {
					before = atTop;
				} else {
					await releaseFrames(w.page);
					await waitEdgeIdle(w);
					await rested(w);
				}
			}
			const atRun = defined(before, "window starting inside a run");
			const kept = defined(
				atRun.rows.find((row) => row.key !== "edge" && row.key !== "act:edge" && row.top >= 0),
				"row after run row",
			);
			const run = await w.page.browser.evaluate<string>(
				`document.querySelector('[data-row-key="act:edge"]').dataset.scrollAnchor`,
			);
			await releaseFrames(w.page);
			await waitEdgeIdle(w);
			await waitNoTransform(w);
			const after = await rested(w);
			assertRowKept(after, kept, "the row after the run's kept its place");
			assert.ok(
				after.top - atRun.top > after.client,
				`scrolled down by the page that arrived: ${atRun.top} px, then ${after.top} px`,
			);
			assert.notEqual(
				await w.page.browser.evaluate<string>(
					`document.querySelector('[data-scroll-anchor="${run}"]').dataset.rowKey`,
				),
				"act:edge",
				"the run's row took another key (the run before it took its key)",
			);
		});

		await it("a jump near the loaded start keeps its first row as more rows are drawn and an earlier page arrives", async () => {
			const w = world();
			await openSeeded("Jumped", 600);
			await gateFrames(w.page, '"descending"');
			await w.page.browser.evaluate<boolean>(
				`(() => {
					const s = document.querySelector("[data-transcript-scroller]");
					s.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
					s.scrollTop = Math.round(s.clientHeight * 1.5);
					return true;
				})()`,
			);
			await w.page.browser.wait(
				`document.querySelector("[data-transcript-edge]")?.dataset.transcriptEdge === "loading"`,
			);
			const before = defined(
				(await rested(w)).rows.find((row) => row.key !== "edge" && row.top + row.height > 0),
				"first visible row after jump",
			);
			await releaseFrames(w.page);
			await waitEdgeIdle(w);
			assertRowKept(await rested(w), before, "the first visible row kept its place");
		});

		await it("scrolling up past a row far taller than its estimate draws each step and reaches the top", async () => {
			const w = world();
			const errorsBefore = w.page.browser.errors.length;
			const tall = await w.session("Tall answer,");
			await w.writer(tall, async (probe) => {
				await probe.seed({ from: w.reader, count: 10 }, context);
				const paragraphs = Array.from({ length: 300 }, (_, i) => `Line ${i}.`).join("\n\n");
				await probe.stream({ text: paragraphs, deltas: 1 }, context);
				await probe.seed({ from: w.reader, count: 60 }, context);
			});
			await w.show(tall);
			await settled(w);
			await leaveTheEnd(w.page.browser);
			let tallDrawn = false;
			let at = await scrolled(w.page.browser);
			for (let step = 0; step < 120 && at.top > 0; step++) {
				await w.page.browser.evaluate<number>(
					`document.querySelector("[data-transcript-scroller]").scrollTop -= 300`,
				);
				await frames(w.page.browser);
				at = await scrolled(w.page.browser);
				assert.ok(
					at.rows.some((row) => row.key !== "edge" && row.top < at.client && row.top + row.height > 0),
					`a row drawn in the viewport at ${at.top}`,
				);
				tallDrawn ||= await w.page.browser.evaluate<boolean>(`document.body.textContent.includes("Line 299.")`);
			}
			assert.equal(at.top, 0, "the top reached");
			assert.ok(await w.page.browser.evaluate<boolean>(START_SHOWN), "the conversation's start is visible");
			assert.ok(tallDrawn, "the tall answer drawn on the way");
			assert.deepEqual(w.page.browser.errors.slice(errorsBefore), []);
		});

		await it("keeps the first visible row in place while a finger is down, and after it lifts", async () => {
			const w = world();
			const long = await seeded("Anchored, touched", 600);
			await w.show(long);
			await frames(w.page.browser, 3);
			await gateFrames(w.page, '"descending"');
			await wheelToEdgeLoading(w);
			const before = defined(
				(await rested(w)).rows.find((row) => row.top + row.height > 0),
				"first visible row before touch",
			);
			await w.page.browser.evaluate<boolean>(
				`document.querySelector("[data-transcript-scroller]").dispatchEvent(new Event("touchstart"))`,
			);
			await releaseFrames(w.page);
			await waitEdgeIdle(w);
			await frames(w.page.browser, 3);
			assertRowKept(
				await scrolled(w.page.browser),
				before,
				"the first visible row kept its place with a finger down",
			);
			await w.page.browser.evaluate<boolean>(
				`document.querySelector("[data-transcript-scroller]").dispatchEvent(new Event("touchend"))`,
			);
			await waitNoTransform(w);
			assertRowKept(
				await scrolled(w.page.browser),
				before,
				"the first visible row kept its place once the finger lifted",
			);
		});

		await it("where a glide keeps no row, draws rows above only once the reader's scroll rests, their row in place", async () => {
			const w = world();
			const webkit = await beforeLoad(
				w.page.browser,
				`(() => { const supports = CSS.supports.bind(CSS); CSS.supports = (property, value) => value === "-apple-system-body" ? true : value === undefined ? supports(property) : supports(property, value); })()`,
			);
			try {
				const { at } = await openSeeded("Glide keeps no row", 600);
				const drawn = at.rows.length;
				await w.page.browser.evaluate<boolean>(
					`(() => { const s = document.querySelector("[data-transcript-scroller]"); s.dispatchEvent(new Event("touchstart")); s.scrollTop = 600; return true; })()`,
				);
				await w.page.browser.wait(TO_END_SHOWN);
				await frames(w.page.browser, 5);
				const moving = await scrolled(w.page.browser);
				assert.equal(moving.rows.length, drawn, "no row drawn above while the reader moves the list");
				const before = defined(
					moving.rows.find((row) => row.key !== "edge" && row.top + row.height > 0),
					"first visible row during glide",
				);
				await w.page.browser.evaluate<boolean>(
					`document.querySelector("[data-transcript-scroller]").dispatchEvent(new Event("touchend"))`,
				);
				await w.page.browser.wait(
					`document.querySelectorAll("[data-transcript-scroller] [data-row-key]").length > ${drawn}`,
				);
				assertRowKept(await rested(w), before, "the reader's row kept its place as rows came above it");
			} finally {
				await w.page.browser.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: webkit });
			}
		});

		await it("without the browser's anchoring, keeps the first visible row in place as an earlier page arrives under a finger, and as it turns for a run", async () => {
			const w = world();
			const style = await beforeLoad(w.page.browser, NO_ANCHORING);
			try {
				const { session: long } = await openSeeded("No anchoring", 600);
				const reversed = `document.querySelector("[data-transcript-scroller]").dataset.reversed !== undefined`;
				assert.equal(await w.page.browser.evaluate<boolean>(reversed), true, "standing on its end");
				await gateFrames(w.page, '"descending"');
				await toTheLoadedStart(w);
				await w.page.browser.evaluate<boolean>(
					`(() => { const s = document.querySelector("[data-transcript-scroller]"); s.scrollTop = s.clientHeight - s.scrollHeight + 600; return true; })()`,
				);
				const before = defined(
					(await rested(w)).rows.find((row) => row.key !== "edge" && row.top + row.height > 0),
					"first visible row without anchoring",
				);
				await w.page.browser.evaluate<boolean>(
					`document.querySelector("[data-transcript-scroller]").dispatchEvent(new Event("touchstart"))`,
				);
				await releaseFrames(w.page);
				await waitEdgeIdle(w);
				await frames(w.page.browser, 3);
				assertRowKept(
					await scrolled(w.page.browser),
					before,
					"the page arrived above with no move while the finger is down",
				);
				await w.page.browser.evaluate<boolean>(
					`document.querySelector("[data-transcript-scroller]").dispatchEvent(new Event("touchend"))`,
				);
				assertRowKept(await rested(w), before, "the first visible row kept its place once the finger lifted");
				await w.writer(long, (probe) => probe.busy({ on: true }, context));
				await w.page.browser.wait(`!(${reversed})`);
				assertRowKept(await rested(w), before, "the first visible row kept its place as it turned for the run");
				await w.writer(long, (probe) => probe.busy({ on: false }, context));
				await w.page.browser.wait(reversed);
				assertRowKept(await rested(w), before, "the first visible row kept its place as it turned back");
			} finally {
				await w.page.browser.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: style });
			}
		});

		await it("lets go of the rows scrolled out of the DOM (collected)", async () => {
			const w = world();
			const scrolledOut = await seeded("Scrolled out", 600);
			await w.show(scrolledOut);
			await w.page.browser.evaluate<unknown>(
				`(() => { window.rowRefs = []; new MutationObserver(() => {
					for (const e of document.querySelectorAll("[data-transcript-user]")) if (!e.dataset.held) {
					e.dataset.held = ""; window.rowRefs.push(new WeakRef(e)); } }).observe(document.body, {
					subtree: true, childList: true }); })()`,
			);
			await loadAll(w.page.browser);
			await backToTheEnd(w.page.browser);
			await w.page.browser.wait(
				`document.querySelectorAll('[data-transcript-scroller] [data-row-key]:not([data-row-key="edge"])').length <= 30`,
			);
			await frames(w.page.browser, 3);
			await w.page.browser.call("HeapProfiler.collectGarbage");
			const alive = await w.page.browser.evaluate<number>(
				"window.rowRefs.filter((ref) => { const e = ref.deref(); return e !== undefined && !e.isConnected; }).length",
			);
			assert.equal(alive, 0, `${alive} unmounted rows still held`);
		});

		await it("loads earlier pages while following with less than a viewport above; the top edge keeps its height", async () => {
			const w = world();
			const tools = await w.session("Many calls");
			await w.writer(tools, async (probe) => {
				for (let i = 0; i < 30; i++) {
					await probe.say({ from: w.reader, text: `earlier message ${i}` }, context);
				}
				await probe.seed({ from: w.reader, count: 301, callsPerTurn: 300 }, context);
			});
			await w.show(tools);
			await w.page.browser.wait(
				`(() => { const list = document.querySelector("[data-transcript-scroller]"); return list.scrollTop >= list.clientHeight || document.querySelector("[data-transcript-edge]")?.dataset.transcriptEdge === "start"; })()`,
			);
			await loadAll(w.page.browser);
			const heights = await w.page.browser.evaluate<number[]>(
				`[...document.querySelectorAll("[data-transcript-edge]")].map((e) => e.getBoundingClientRect().height)`,
			);
			const edge = await w.page.browser.box("[data-transcript-edge]");
			assert.equal(edge.height, 32, `the top edge: ${JSON.stringify(heights)}`);
		});

		await it("a conversation shown again lays out at its rows' own heights; a row drawn while hidden is seen once shown", async () => {
			const w = world();
			const session = await seeded("Hidden");
			const other = await seeded("Other", 40);
			await w.show(session, other);
			// Committed prompts gain a footer once the session's actions are available.
			await w.shows('[data-transcript-action="fork"]');
			await settled(w);
			const first = await scrolled(w.page.browser);
			await w.page.browser.click("[data-probe-switch]");
			await w.shows("[data-transcript-scroller] [data-row-key]");
			await frames(w.page.browser, 3);
			await w.page.browser.click("[data-probe-switch]");
			await w.shows('[data-transcript-action="fork"]');
			const again = await scrolled(w.page.browser);
			await frames(w.page.browser, 3);
			assert.equal(
				(await scrolled(w.page.browser)).height,
				again.height,
				"laid out at once, no height changing after",
			);
			// Offscreen prompts can still have the browser's remembered height from before their actions arrived.
			const visibleHeights = ({ client, rows }: Scrolled) =>
				rows
					.filter((row) => row.key !== "edge" && row.top < client && row.top + row.height > 0)
					.map(({ key, height }) => ({ key, height }));
			const expected = visibleHeights(first);
			assert.ok(expected.length > 0, "the original conversation has visible content");
			assert.deepEqual(visibleHeights(again), expected);
			await w.page.browser.click("[data-probe-hide]");
			await frames(w.page.browser, 2);
			await w.writer(session, (probe) => probe.stream({ text: LONG, deltas: 10 }, context));
			await frames(w.page.browser, 3);
			const unseen = `document.querySelectorAll("[data-transcript-scroller] [data-row-key]:not([data-seen])").length`;
			assert.ok((await w.page.browser.evaluate<number>(unseen)) > 0, "a row drawn while hidden is not marked seen");
			await w.page.browser.click("[data-probe-hide]");
			await w.page.browser.wait(`${unseen} === 0`);
		});
	},
);
