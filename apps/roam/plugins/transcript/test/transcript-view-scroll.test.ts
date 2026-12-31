// The transcript on a page: following the end, resize/overflow layout, gestures, bounces, and paint/render costs.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids, SHOTS } from "@earendil-works/pi-roam/v1/testing";
import { defined } from "../../../test/defined.ts";
import {
	backToTheEnd,
	beforeLoad,
	frames,
	rest,
	scrolled,
	TO_END,
	TO_END_SHOWN,
	wheel,
} from "../../../test/transcript-page.ts";
import {
	describeTranscriptLooks,
	LONG,
	PAINTED_GAPS,
	rested,
	settled,
	shortFrames,
	showCounting,
} from "./transcript-view-world.ts";

await describeTranscriptLooks(
	"the transcript on a page: following, layout, gestures, and render cost",
	async ({ look, world, deploy, seeded, openSeeded }) => {
		await it("a height-only resize at the end keeps the newest row at the end", async () => {
			const w = world();
			await w.show(deploy());
			await settled(w);
			const initial = await scrolled(w.page.browser);
			assert.equal(
				initial.atEnd,
				true,
				`settled at the end: ${initial.height - initial.top - initial.client} px below the viewport`,
			);
			try {
				// Resize the visible list, leaving room for the composer at either viewport size.
				await w.page.browser.evaluate<string>(
					`document.querySelector("[data-probe-page]").style.height = "calc(100dvh - 80px)"`,
				);
				const shrunk = await rested(w);
				assert.ok(
					shrunk.client > 0 && shrunk.client < initial.client,
					`visible, shorter list: ${initial.client} → ${shrunk.client} px`,
				);
				assert.equal(
					shrunk.atEnd,
					true,
					`shrunk: the end ${shrunk.height - shrunk.top - shrunk.client} px below the viewport`,
				);
			} finally {
				await w.page.browser.evaluate<string>(
					`document.querySelector("[data-probe-page]").style.height = "100dvh"`,
				);
			}
		});

		await it("follows its end as the room at its end grows (the dock's line coming in)", async () => {
			const w = world();
			await w.show(deploy());
			await w.shows("[data-transcript-answer]");
			await frames(w.page.browser, 4);
			assert.equal((await scrolled(w.page.browser)).atEnd, true, "settled at the end");
			const list = `document.querySelector("[data-transcript-scroller]").parentElement`;
			try {
				await w.page.browser.evaluate<unknown>(`${list}.style.setProperty("--transcript-dock-overlap", "40px")`);
				await frames(w.page.browser, 5);
				const grown = await scrolled(w.page.browser);
				assert.equal(
					grown.atEnd,
					true,
					`room at the end grown: the end ${grown.height - grown.top - grown.client} px below the viewport`,
				);
			} finally {
				await w.page.browser.evaluate<string>(`${list}.style.removeProperty("--transcript-dock-overlap")`);
			}
		});

		await it("never scrolls sideways: at 390 and 412 px with a phone's density and its keyboard up, and a pane just wider than the column", async () => {
			const w = world();
			await w.show(deploy());
			await w.shows('[data-row-key^="act:"]');
			const b = w.page.browser;
			const sideways = (): Promise<{ scroll: number; client: number }> =>
				b.evaluate<{ scroll: number; client: number }>(
					`(() => { const s = document.querySelector("[data-transcript-scroller]"); return { scroll: s.scrollWidth, client: s.clientWidth }; })()`,
				);
			try {
				if (look.viewport.phone) {
					for (const [width, height] of [
						[390, 844],
						[412, 915],
						[390, 420],
						[412, 460],
					] as const) {
						await b.call("Emulation.setDeviceMetricsOverride", {
							width,
							height,
							deviceScaleFactor: 2.625,
							mobile: true,
						});
						await frames(b, 6);
						const { scroll, client } = await sideways();
						assert.ok(scroll <= client, `${width}x${height}: ${scroll} px wide in ${client} px`);
					}
				} else {
					const column = await b.evaluate<number>(
						`Number.parseFloat(getComputedStyle(document.querySelector("[data-transcript-scroller]").firstElementChild).maxWidth)`,
					);
					await b.evaluate<string>(`document.querySelector("[data-probe-page]").style.width = "${column + 4}px"`);
					await frames(b, 6);
					const { scroll, client } = await sideways();
					assert.ok(scroll <= client, `a ${column + 4} px pane: ${scroll} px wide in ${client} px`);
				}
			} finally {
				await b.evaluate<string>(`document.querySelector("[data-probe-page]").style.width = ""`);
				await b.size(look.viewport);
			}
		});

		await it("stays at the end on every painted frame (opening, a new entry, streaming); a new entry renders only its row", async () => {
			const w = world();
			const session = await seeded("Painted");
			const id = await beforeLoad(w.page.browser, PAINTED_GAPS);
			await showCounting(w, session);
			await settled(w);
			assert.deepEqual(await shortFrames(w), [], "opening: frames short of the end (px)");
			const before = new Set((await scrolled(w.page.browser)).rows.map((row) => row.key));
			const field = await w.page.browser.evaluate<{ x: number; y: number }>(
				`(() => { const r = document.querySelector("[data-composer] [data-message]").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
			);
			await w.page.browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...field });
			await frames(w.page.browser, 2);
			await w.page.browser.evaluate<unknown>(
				"(window.rowRenders = {}, window.rowUpdates = {}, window.paintedGaps = [])",
			);
			await w.writer(session, (probe) => probe.say({ from: w.reader, text: "one new entry" }, context));
			await w.page.browser.wait(`document.body.textContent.includes("one new entry")`);
			await frames(w.page.browser, 10);
			assert.deepEqual(await shortFrames(w), [], "a new entry: frames short of the end (px)");
			const rendered = Object.keys(await w.page.browser.evaluate<Record<string, number>>("window.rowRenders"));
			assert.ok(rendered.length > 0, "the new row rendered");
			const updated = Object.keys(await w.page.browser.evaluate<Record<string, number>>("window.rowUpdates"));
			assert.deepEqual(
				updated.filter((key) => before.has(key)),
				[],
				`rows drawn before rendered again: ${JSON.stringify(updated)}`,
			);
			await w.page.browser.evaluate<unknown>("window.paintedGaps = []");
			await w.page.browser.click("[data-message]");
			await w.page.browser.call("Input.insertText", { text: "a\nb\nc\nd\ne" });
			await frames(w.page.browser, 10);
			assert.deepEqual(await shortFrames(w), [], "the composer grows: frames short of the end (px)");
			await w.page.browser.evaluate<unknown>(
				`for (const key of Object.keys(localStorage)) if (key.includes(":pi.transcript.draft:")) localStorage.removeItem(key)`,
			);
			await w.page.browser.evaluate<unknown>("(window.paintedGaps = [], window.paintedHeights = [])");
			const painted = LONG.replaceAll("Paragraph", "Painted paragraph");
			await w.writer(session, (probe) => probe.stream({ text: painted, deltas: 30, every: 50 }, context));
			await w.page.browser.wait(`document.body.textContent.includes("Painted paragraph 23")`);
			await frames(w.page.browser, 10);
			const heights = await w.page.browser.evaluate<number[]>("window.paintedHeights");
			const grew = heights.filter((height, i) => i > 0 && height > heights[i - 1]).length;
			assert.ok(grew >= 8, `streaming: the answer grew in frames of its own (${grew})`);
			assert.deepEqual(await shortFrames(w), [], "streaming: frames short of the end (px)");
			await w.page.browser.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: id });
		});

		await it("a streamed answer renders its own row once per frame at most, and no committed row", async () => {
			const w = world();
			const session = await w.session("Stream renders");
			await w.writer(session, async (probe) => {
				await probe.seed({ from: w.reader, count: 120 }, context);
				await probe.stream({ text: "Build checked.", deltas: 1 }, context);
			});
			await showCounting(w, session);
			await settled(w);
			const before = new Set((await scrolled(w.page.browser)).rows.map((row) => row.key));
			await w.page.browser.evaluate<unknown>(
				"(window.rowRenders = {}, window.rowUpdates = {}, window.rowMounts = {}, window.frameCount = 0)",
			);
			await w.writer(session, (probe) => probe.stream({ text: LONG, deltas: 500 }, context));
			await w.page.browser.wait(`document.body.textContent.includes("Paragraph 23")`);
			await frames(w.page.browser);
			const { renders, updates, mounts, drawn } = await w.page.browser.evaluate<{
				renders: Record<string, number>;
				updates: Record<string, number>;
				mounts: Record<string, number>;
				drawn: number;
			}>(
				"({ renders: window.rowRenders, updates: window.rowUpdates, mounts: window.rowMounts, drawn: window.frameCount })",
			);
			const streamed = defined((await scrolled(w.page.browser)).rows.at(-1), "streamed answer row").key;
			assert.ok(streamed.startsWith("a:") && !before.has(streamed), `the streamed answer last: ${streamed}`);
			const others = Object.entries(updates).filter(
				([key]) => key !== streamed && before.has(key) && !Object.hasOwn(mounts, key),
			);
			assert.deepEqual(others, [], `no committed row rendered: ${JSON.stringify(updates)}`);
			const streamedRenders = defined(renders[streamed], "streamed row render count");
			assert.ok(streamedRenders <= drawn + 2, `${streamedRenders} renders in ${drawn} frames`);
		});

		await it("a run's line: a new step renders only the line, a streamed thought only its Detail", async () => {
			const w = world();
			const run = await w.session("Run");
			await showCounting(w, run);
			await w.writer(run, async (probe) => {
				await probe.say({ from: w.reader, text: "look around" }, context);
				await probe.call({ tool: "lookup", what: "pwd", result: "/home" }, context);
				await probe.busy({ on: true }, context);
			});
			const line = `document.querySelector("[data-transcript-activity]")`;
			await w.shows("[data-transcript-activity][data-active] [data-tool-card-icon]");
			assert.deepEqual(
				await w.page.browser.evaluate<{ mark: boolean; icon: boolean }>(
					`({ mark: ${line}.querySelector("[data-transcript-working]").checkVisibility(), icon: ${line}.querySelector("[data-tool-card-icon]").checkVisibility() })`,
				),
				{ mark: true, icon: false },
			);
			const key = await w.page.browser.evaluate<string>(`${line}.closest("[data-row-key]").dataset.rowKey`);
			const before = new Set((await scrolled(w.page.browser)).rows.map((row) => row.key));
			await w.page.browser.evaluate<unknown>(
				"(window.rowUpdates = {}, window.lineUpdates = {}, window.thoughtUpdates = {})",
			);
			await w.writer(run, (probe) => probe.call({ tool: "lookup", what: "ls", result: "a" }, context));
			await w.page.browser.wait(`${line}.querySelector("[data-current]").textContent.includes("lookup ls")`);
			await frames(w.page.browser, 4);
			const stepped = Object.keys(await w.page.browser.evaluate<Record<string, number>>("window.rowUpdates"));
			assert.deepEqual(
				stepped.filter((each) => before.has(each)),
				[key],
				`a new step: rows drawn before rendered again: ${JSON.stringify(stepped)}`,
			);
			const at = ids.epochMs(Date.now() + 1_000_000);
			const words = `Where am I? ${"The folder, then its files. ".repeat(30)}Enough thinking.`;
			await w.writer(run, (probe) =>
				probe.stream({ text: "", thinking: "Where am I? ", deltas: 1, commit: false, startedAt: at }, context),
			);
			await w.page.browser.wait(
				`document.querySelector("[data-transcript-thought]")?.textContent.includes("Where am I?") === true`,
			);
			await frames(w.page.browser, 4);
			await w.page.browser.evaluate<unknown>(
				"(window.rowUpdates = {}, window.lineUpdates = {}, window.thoughtUpdates = {})",
			);
			await w.writer(run, (probe) =>
				probe.stream({ text: "", thinking: words, deltas: 40, commit: false, startedAt: at }, context),
			);
			await w.page.browser.wait(
				`document.querySelector("[data-transcript-thought]").textContent.includes("Enough thinking.")`,
			);
			await frames(w.page.browser, 4);
			await w.page.browser.screenshot(`${SHOTS}/transcript-thinking-${look.name}-${look.scheme}.png`);
			const { thought, lines, renders, updates } = await w.page.browser.evaluate<{
				thought: Record<string, number>;
				lines: Record<string, number>;
				renders: Record<string, number>;
				updates: Record<string, number>;
			}>(
				"({ thought: window.thoughtUpdates, lines: window.lineUpdates, renders: window.rowRenders, updates: window.rowUpdates })",
			);
			assert.ok((thought[key] ?? 0) > 1, `the Detail rendered per token: ${JSON.stringify(thought)}`);
			assert.equal(lines[key], undefined, `the line rendered for a token: ${JSON.stringify(lines)}`);
			const others = [
				...Object.keys(updates).filter((each) => each !== key && before.has(each)),
				...Object.keys(renders).filter((each) => !before.has(each)),
			];
			assert.deepEqual(others, [], `other rows rendered or mounted: ${JSON.stringify(renders)}`);
			await w.writer(run, (probe) =>
				probe.stream({ text: "Done.", thinking: words, deltas: 2, commit: false, startedAt: at }, context),
			);
			await w.page.browser.wait(
				`${line}.dataset.active === undefined && document.querySelector("[data-transcript-thought]") === null`,
			);
			assert.equal(
				await w.page.browser.text("[data-transcript-activity] [data-current]"),
				"Used lookup 2 times, 3 steps",
			);
			await w.writer(run, (probe) => probe.busy({ on: false }, context));
		});

		await it("follows the end; scrolled away it stays; the to-end button glides it back; a shorter row brings the end down", async () => {
			const w = world();
			const session = await seeded("Follow");
			const id = await beforeLoad(w.page.browser, PAINTED_GAPS);
			await w.show(session);
			await w.writer(session, (probe) => probe.stream({ text: LONG, deltas: 20 }, context));
			await w.page.browser.wait(`document.body.textContent.includes("Paragraph 23")`);
			await frames(w.page.browser);
			assert.equal((await scrolled(w.page.browser)).atEnd, true, "followed the streamed answer");
			await wheel(w.page.browser, -600);
			await w.page.browser.wait(TO_END_SHOWN);
			assert.deepEqual(
				await w.page.browser.evaluate<[string | null, number]>(
					`(() => { const b = document.querySelector(${JSON.stringify(TO_END)}); return [b.getAttribute("aria-label"), b.tabIndex]; })()`,
				),
				["Jump to latest", 0],
				"named, and in the tab order while away",
			);
			const away = await rested(w);
			await w.page.browser.wait(
				`getComputedStyle(document.querySelector("[data-transcript-to-end]")).opacity === "1"`,
			);
			await w.page.browser.screenshot(`${SHOTS}/transcript-to-end-${look.name}-${look.scheme}.png`);
			const reading = defined(
				away.rows.find((row) => row.top + row.height > 0),
				"visible row while scrolled away",
			);
			await w.writer(session, (probe) => probe.say({ from: w.reader, text: "one more" }, context));
			await w.page.browser.wait(`document.body.textContent.includes("one more")`);
			await frames(w.page.browser);
			const still = (await scrolled(w.page.browser)).rows.find((row) => row.key === reading.key);
			assert.ok(still !== undefined && Math.abs(still.top - reading.top) <= 1, "nothing moved while scrolled away");
			await w.page.browser.evaluate<boolean>(
				`(window.field = document.querySelector("[data-composer] textarea, [data-composer] [contenteditable]"), window.field.focus(), true)`,
			);
			await backToTheEnd(w.page.browser);
			assert.equal((await scrolled(w.page.browser)).atEnd, true);
			assert.equal(
				await w.page.browser.evaluate<boolean>(`document.activeElement === window.field`),
				true,
				"the focus stayed",
			);
			assert.equal(
				await w.page.browser.evaluate<number>(`document.querySelector("[data-transcript-to-end] button").tabIndex`),
				-1,
				"out of the tab order once hidden",
			);
			await w.writer(session, (probe) =>
				probe.stream({ text: `${LONG}\n\nHeld long.`, deltas: 4, commit: false }, context),
			);
			await w.page.browser.wait(`document.body.textContent.includes("Held long.")`);
			await frames(w.page.browser);
			await w.writer(session, (probe) => probe.stream({ text: "Short now.", deltas: 1, commit: false }, context));
			await w.page.browser.wait(`!document.body.textContent.includes("Held long.")`);
			await frames(w.page.browser);
			assert.equal((await scrolled(w.page.browser)).atEnd, true, "at the end, no blank below the rows");
			await w.page.browser.evaluate<unknown>(
				"(window.paintedGaps = [], window.paintedHeights = [], window.paintedTops = [])",
			);
			const filling = `Short now.\n\n${LONG.replaceAll("Paragraph", "Filling paragraph").split("\n\n").slice(0, 10).join("\n\n")}`;
			await w.writer(session, (probe) =>
				probe.stream({ text: filling, deltas: 20, every: 50, commit: false }, context),
			);
			await w.page.browser.wait(`document.body.textContent.includes("Filling paragraph 9")`);
			await frames(w.page.browser, 4);
			const tops = await w.page.browser.evaluate<number[]>("window.paintedTops");
			const down = tops.flatMap((top, i) => (i > 0 && top < tops[i - 1] - 1 ? [tops[i - 1] - top] : []));
			assert.deepEqual(down, [], "the answer grows: frames moving the rows down (px)");
			await w.writer(session, (probe) => probe.busy({ on: false }, context));
			await w.page.browser.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: id });
		});

		await it("stays at the end when a streamed answer commits at the same measured height", async () => {
			const w = world();
			const session = await w.session("Streamed note");
			await w.show(session);
			const browser = w.page.browser;
			const startedAt = ids.epochMs(700);
			await w.writer(session, (probe) => probe.stream({ text: LONG, deltas: 1, commit: false, startedAt }, context));
			const row = `document.querySelector('[data-row-key="a:700"]')`;
			await browser.wait(`${row}?.textContent.includes("Paragraph 23")`);
			await browser.wait(`![...(CSS.highlights.get("elanor-reveal-hidden") ?? [])].some(range => !range.collapsed)`);
			const measured = await browser.evaluate<number>(`(() => {
				const row = ${row};
				const height = row.getBoundingClientRect().height;
				row.style.blockSize = height + "px";
				return height;
			})()`);
			assert.ok(measured > 100, "the streamed text has a measured height");
			await frames(browser);
			await w.writer(session, (probe) =>
				probe.slot({ tool: "lookup", what: "pwd", status: "running", output: "", text: LONG, startedAt }, context),
			);
			await browser.wait(`${row}?.dataset.scrollAnchor.startsWith("entry:")`);
			await frames(browser, 4);
			assert.equal(await browser.evaluate<number>(`${row}.getBoundingClientRect().height`), measured);
			assert.equal((await scrolled(browser)).atEnd, true, "still at the end");
		});

		await it("a reader's wheel turn whose scroll comes after a pin's scroll ended leaves the end", async () => {
			const w = world();
			const { at } = await openSeeded("Late wheel");
			assert.equal(at.atEnd, true, "at the end");
			await w.page.browser.evaluate<unknown>(
				`(() => {
					const page = document.querySelector("[data-probe-page]");
					const s = document.querySelector("[data-transcript-scroller]");
					const shorter = () => { page.style.height = (page.offsetHeight - 40) + "px"; };
					new ResizeObserver((_, observer) => {
						observer.disconnect();
						s.dispatchEvent(new WheelEvent("wheel", { deltaY: -300 }));
						s.addEventListener("scrollend", () => {
							s.addEventListener("scrollend", () => { shorter(); window.lateWheel = true; }, { once: true });
							s.scrollTop -= 300;
						}, { once: true });
					}).observe(s);
					shorter();
				})()`,
			);
			await w.page.browser.wait(
				`window.lateWheel === true && (${TO_END_SHOWN} || (() => { const s = document.querySelector("[data-transcript-scroller]"); return s.scrollHeight - s.clientHeight - s.scrollTop <= 4; })())`,
			);
			assert.equal(
				await w.page.browser.evaluate<boolean>(TO_END_SHOWN),
				true,
				"the reader's late wheel turn left the end",
			);
		});

		await it("a scroll neither the reader's nor its own, off the end it follows, is pinned back", async () => {
			const w = world();
			const { at } = await openSeeded("Bounce");
			assert.equal(at.atEnd, true, "at the end");
			await w.page.browser.evaluate<unknown>(
				`(() => {
					const s = document.querySelector("[data-transcript-scroller]");
					const rows = s.querySelectorAll("[data-row-key]");
					const last = rows[rows.length - 1];
					window.oldEnd = s.scrollHeight - s.clientHeight;
					const foot = document.createElement("div");
					foot.style.blockSize = "48px";
					last.append(foot);
				})()`,
			);
			await frames(w.page.browser);
			assert.equal((await scrolled(w.page.browser)).atEnd, true, "the growth followed");
			await w.page.browser.evaluate<number>(
				`document.querySelector("[data-transcript-scroller]").scrollTop = window.oldEnd`,
			);
			const after = await rested(w);
			assert.equal(await w.page.browser.evaluate<boolean>(TO_END_SHOWN), false, "still following the end");
			assert.equal(after.atEnd, true, `back at the end (${after.height - after.client - after.top} px short)`);
		});

		await it("a reader's small move up near the end leaves the end", async () => {
			const w = world();
			const { at } = await openSeeded("Small move up");
			assert.equal(at.atEnd, true, "at the end");
			const top = await w.page.browser.evaluate<number>(
				`(() => {
					const s = document.querySelector("[data-transcript-scroller]");
					s.dispatchEvent(new WheelEvent("wheel", { deltaY: -2 }));
					s.scrollTop -= 2;
					return s.scrollTop;
				})()`,
			);
			await frames(w.page.browser, 3);
			assert.equal((await scrolled(w.page.browser)).top, top, "the list stayed where the reader moved it");
			assert.equal(await w.page.browser.evaluate<boolean>(TO_END_SHOWN), true, "away from the end");
		});

		await it("a wheel turned down short of an end that grows meanwhile keeps following it", async () => {
			const w = world();
			const { at } = await openSeeded("Wheel down");
			assert.equal(at.atEnd, true, "at the end");
			const grow = `(() => { const last = [...document.querySelectorAll("[data-transcript-scroller] [data-row-key]")].at(-1); last.style.paddingBottom = (Number.parseFloat(last.style.paddingBottom || "0") + 30) + "px"; return true; })()`;
			for (let i = 0; i < 8; i++) {
				await w.page.browser.evaluate<boolean>(grow);
				await wheel(w.page.browser, 3);
				await frames(w.page.browser, 1);
			}
			await w.page.browser.wait(
				`(() => { const s = document.querySelector("[data-transcript-scroller]"); return s.scrollHeight - s.clientHeight - s.scrollTop <= 4; })()`,
			);
			assert.equal(await w.page.browser.evaluate<boolean>(TO_END_SHOWN), false, "no to-end button");
		});

		await it("a scroll up without the reader's input (a row brought into view) leaves the end", async () => {
			const w = world();
			await openSeeded("Into view");
			await settled(w);
			assert.equal((await scrolled(w.page.browser)).atEnd, true, "at the end");
			// Bring an earlier answer into view without jumping to the loaded edge and starting a page load.
			const movedUp = await w.page.browser.evaluate<boolean>(
				`(() => {
					const s = document.querySelector("[data-transcript-scroller]");
					const top = s.getBoundingClientRect().top;
					const target = [...s.querySelectorAll("[data-transcript-answer]")].findLast((answer) => answer.getBoundingClientRect().bottom < top);
					const before = s.scrollTop;
					target.scrollIntoView({ block: "start" });
					return s.scrollTop < before;
				})()`,
			);
			assert.equal(movedUp, true, "bringing an earlier answer into view moved the viewport up");
			await rested(w);
			assert.equal(await w.page.browser.evaluate<boolean>(TO_END_SHOWN), true, "jump to latest is shown");
			await w.page.browser.evaluate<boolean>(
				`([...document.querySelectorAll("[data-transcript-scroller] [data-row-key]")].at(-1).style.paddingBottom = "200px", true)`,
			);
			assert.equal((await rested(w)).atEnd, false, "stayed where the row was brought into view");
		});

		await it("a jump far from the drawn rows draws them in the frame of its scroll", async () => {
			const w = world();
			await openSeeded("Jump drawn", 120);
			const drawn = await w.page.browser.evaluate<number>(
				`new Promise((resolve) => {
					const s = document.querySelector("[data-transcript-scroller]");
					s.addEventListener("scroll", () => requestAnimationFrame(() => {
						const box = s.getBoundingClientRect();
						resolve([...s.querySelectorAll("[data-row-key]")].filter((row) => { const r = row.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; }).length);
					}), { once: true });
					s.dispatchEvent(new KeyboardEvent("keydown", { key: "Home" }));
					s.scrollTop = Math.round(s.scrollHeight / 3);
				})`,
			);
			assert.ok(drawn > 0, "rows in the viewport in the frame of the jump");
		});

		await it("from the end, the reader's jump to the first pixel leaves the end", async () => {
			const w = world();
			const { at } = await openSeeded("Jump to the top");
			assert.equal(at.atEnd, true, "at the end");
			await w.page.browser.evaluate<boolean>(
				`(() => {
					const s = document.querySelector("[data-transcript-scroller]");
					s.dispatchEvent(new KeyboardEvent("keydown", { key: "Home" }));
					s.scrollTop = 0;
					return true;
				})()`,
			);
			await w.page.browser.wait(TO_END_SHOWN);
			assert.equal((await rested(w)).atEnd, false, "stayed where the reader jumped");
		});

		await it("a press that stops the to-end glide leaves the button working", async () => {
			const w = world();
			await openSeeded("Stopped glide");
			await wheel(w.page.browser, -3000);
			await w.page.browser.wait(TO_END_SHOWN);
			await rest(w.page.browser);
			await w.page.browser.evaluate<boolean>(
				`new Promise((resolve) => {
					const s = document.querySelector("[data-transcript-scroller]");
					document.querySelector(${JSON.stringify(TO_END)}).click();
					requestAnimationFrame(() => {
						s.dispatchEvent(new PointerEvent("pointerdown"));
						resolve(true);
					});
				})`,
			);
			assert.equal((await rested(w)).atEnd, false, "the glide stopped short of the end");
			assert.equal(await w.page.browser.evaluate<boolean>(TO_END_SHOWN), true, "the button shows");
			await backToTheEnd(w.page.browser);
			assert.equal((await scrolled(w.page.browser)).atEnd, true, "and takes the list to the end");
		});

		await it("shows no outline after a press on its text and a key", async () => {
			const w = world();
			const pressed = await w.session("Pressed list");
			await w.writer(pressed, (probe) => probe.stream({ text: "Press here.", deltas: 1 }, context));
			await w.show(pressed);
			const b = w.page.browser;
			await b.click("[data-transcript-scroller] [data-transcript-answer] p");
			await b.enter();
			assert.deepEqual(
				await b.evaluate<{ keyed: boolean; outline: string }>(
					`(() => { const list = document.querySelector("[data-transcript-scroller]");
						return { keyed: list.matches(":focus-visible"), outline: getComputedStyle(list).outlineStyle }; })()`,
				),
				{ keyed: true, outline: "none" },
			);
		});
	},
	{ seedDeploy: true },
);
