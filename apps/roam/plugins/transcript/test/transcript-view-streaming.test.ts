// The transcript on a page: text reveal, reduced motion, thinking room, in-place handover, and folded reports.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids, SHOTS } from "@earendil-works/pi-roam/v1/testing";
import { attributeValues, recordAttribute } from "../../../test/page-tools.ts";
import { frames, scrolled, TO_END_SHOWN, wheel } from "../../../test/transcript-page.ts";
import { describeTranscriptLooks, LONG, PAINTED_MOVES, REPORT, REPORTER, rested } from "./transcript-view-world.ts";

await describeTranscriptLooks(
	"the transcript on a page: streaming, reveal, thinking, and folded reports",
	async ({ look, world }) => {
		for (const streaming of [false, true]) {
			await it(
				`a slow scroll up past folded messages and reports${streaming ? " while an answer streams" : ""}, and the keyboard going down, move the rows only by the scroll`,
				{ skip: !look.viewport.phone },
				async () => {
					const w = world();
					const folded = await w.session(`Folded${streaming ? ", streaming" : ""}`);
					const long = Array.from({ length: 40 }, (_, i) => `Line ${i} of a long message about the list.`).join(
						"\n",
					);
					await w.writer(folded, async (probe) => {
						for (let i = 0; i < 6; i++) {
							await probe.seed({ from: w.reader, count: 8 }, context);
							await probe.say({ from: w.reader, text: `${long}\n(${i})` }, context);
							await probe.seed({ from: w.reader, count: 4 }, context);
							await probe.say({ from: REPORTER, text: `${REPORT}\n(${i})` }, context);
						}
						await probe.seed({ from: w.reader, count: 8 }, context);
					});
					await w.show(folded);
					await w.shows("[data-composer]");
					await rested(w);
					const streamed = streaming
						? w.writer(folded, (probe) =>
								probe.stream(
									{ text: LONG, deltas: 300, every: 40, commit: false, startedAt: ids.epochMs(Date.now()) },
									context,
								),
							)
						: Promise.resolve();
					if (streaming) {
						await w.shows("[data-transcript-answer]");
					}
					try {
						await frames(w.page.browser, 3);
						await w.page.browser.evaluate<unknown>(PAINTED_MOVES);
						const top = (): Promise<number> =>
							w.page.browser.evaluate<number>(`document.querySelector("[data-transcript-scroller]").scrollTop`);
						for (let i = 0; i < 40; i++) {
							await wheel(w.page.browser, -15);
							await frames(w.page.browser, 1);
						}
						const before = await w.page.browser.evaluate<number>("window.wheelTop");
						assert.ok(before - (await top()) >= 400, `the list scrolled up: ${before} to ${await top()}`);
						await rested(w);
						const scrolling = await w.page.browser.evaluate<number[]>("window.paintedMoves");
						assert.equal(
							await w.page.browser.evaluate<number>("window.paintedBlank"),
							0,
							"no blank frame while scrolling",
						);
						assert.ok(
							scrolling.every((move) => move >= -1 && move <= 24),
							`the rows moved by the scroll only: ${JSON.stringify(scrolling.filter((move) => move < -1 || move > 24))}`,
						);
						const field = await w.page.browser.box("[data-composer] [contenteditable]");
						const tapped = { x: field.x + field.width / 2, y: field.y + field.height / 2 };
						await w.page.browser.call("Input.dispatchTouchEvent", {
							type: "touchStart",
							touchPoints: [tapped],
						});
						await w.page.browser.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
						await w.page.browser.size({ ...look.viewport, height: 480 });
						await w.page.browser.wait("visualViewport.height === 480");
						await rested(w);
						await w.page.browser.evaluate<unknown>("(window.paintedMoves = [], window.paintedBlank = 0)");
						for (const height of [540, 600, 660, 720, 780, look.viewport.height]) {
							await w.page.browser.size({ ...look.viewport, height });
							await frames(w.page.browser, 1);
						}
						await w.page.browser.wait(`visualViewport.height === ${look.viewport.height}`);
						await rested(w);
						const closing = await w.page.browser.evaluate<number[]>("window.paintedMoves");
						assert.equal(
							await w.page.browser.evaluate<number>("window.paintedBlank"),
							0,
							"no blank frame as the keyboard went down",
						);
						assert.ok(
							closing.every((move) => Math.abs(move) <= 1),
							`no row moved as the keyboard went down: ${JSON.stringify(closing)}`,
						);
					} finally {
						await streamed;
					}
				},
			);
		}

		await it("a step's thinking streaming after tool calls: the list is as tall as its rows, and no to-end button at the end", async () => {
			const w = world();
			const steps = await w.session("Steps");
			await w.show(steps);
			await w.writer(steps, (probe) => probe.say({ from: w.reader, text: "look around where are you?" }, context));
			await w.writer(steps, (probe) => probe.stream({ text: LONG, deltas: 20, every: 50 }, context));
			await w.page.browser.wait(`document.body.textContent.includes("Paragraph 23")`);
			for (const what of ["pwd", "ls"]) {
				await w.writer(steps, (probe) => probe.call({ tool: "bash", what, result: "/home" }, context));
			}
			await w.writer(steps, (probe) =>
				probe.stream(
					{
						text: "",
						thinking: "Where am I? The folder, then its files. ".repeat(40),
						deltas: 4,
						commit: false,
					},
					context,
				),
			);
			await w.page.browser.wait(
				`document.querySelector("[data-transcript-thought]")?.textContent.includes("Where am I?") === true`,
			);
			await frames(w.page.browser, 3);
			const state = await scrolled(w.page.browser);
			const blank = await w.page.browser.evaluate<number>(
				`(() => { const s = document.querySelector("[data-transcript-scroller]"); const last = [...s.querySelectorAll("[data-row-key]")].at(-1); return s.getBoundingClientRect().top + s.scrollHeight - s.scrollTop - last.getBoundingClientRect().bottom; })()`,
			);
			assert.ok(blank <= 1, `no blank below the rows: scrollHeight ${state.height}, ${blank} px below the last row`);
			assert.equal(state.atEnd, true, "following the end");
			assert.equal(await w.page.browser.evaluate<boolean>(`!(${TO_END_SHOWN})`), true, "no to-end button");
			await w.writer(steps, (probe) => probe.busy({ on: false }, context));
		});

		await it("writes in an answer and a thought arriving while the reader watches; shows them at once opened again", async () => {
			const w = world();
			const written = await w.session("Written");
			await w.show(written);
			await w.writer(written, async (probe) => {
				await probe.say({ from: w.reader, text: "think first" }, context);
				await probe.call({ tool: "bash", what: "pwd", result: "/home" }, context);
			});
			const thought = `document.querySelector("[data-transcript-thought]")`;
			await w.writer(written, (probe) =>
				probe.stream(
					{
						text: "",
						thinking: `**Plan:** read \`build.mjs\`.\n\n${"Then the theme. ".repeat(20)}`,
						deltas: 1,
						commit: false,
					},
					context,
				),
			);
			await w.page.browser.wait(`${thought}?.querySelector("[data-revealing]") != null`);
			assert.ok(
				(await w.page.browser.evaluate<string>(`${thought}.textContent`)).startsWith(
					"Plan: read build.mjs.\nThen the theme.",
				),
			);
			await w.page.browser.evaluate<boolean>(
				`(window.writtenFrames = [], (function frame() {
					const answer = document.querySelector('[data-transcript-answer="final"]');
					if (answer !== null) window.writtenFrames.push({
						writing: answer.querySelector("[data-revealing]") !== null,
						hidden: [...(CSS.highlights.get("elanor-reveal-hidden") ?? [])].some((range) => !range.collapsed),
						foot: answer.querySelector("button") !== null,
					});
					if (answer === null || answer.querySelector("button") === null) requestAnimationFrame(frame);
				})(), true)`,
			);
			const text = "The theme moved to src/ui/, so I pointed the import there. ".repeat(12);
			await w.writer(written, (probe) => probe.stream({ text, deltas: 1 }, context));
			await w.page.browser.wait(
				`document.querySelector('[data-transcript-answer="final"]')?.querySelector("button") != null`,
			);
			const seen =
				await w.page.browser.evaluate<{ writing: boolean; hidden: boolean; foot: boolean }[]>(
					"window.writtenFrames",
				);
			assert.ok(
				seen.some((frame) => frame.writing && frame.hidden),
				`written in: ${JSON.stringify(seen.slice(0, 3))}`,
			);
			assert.deepEqual(
				seen.filter((frame) => frame.writing && frame.foot),
				[],
				"no foot while it is written",
			);
			assert.equal(
				await w.page.browser.evaluate<unknown>(`document.querySelector("[data-revealing]")`),
				null,
				"all written",
			);
			await recordAttribute(w.page, "data-revealing");
			await w.show(written);
			await w.shows('[data-transcript-answer="final"] button');
			await frames(w.page.browser, 4);
			assert.deepEqual(await attributeValues(w.page, "data-revealing"), [], "nothing written in on opening");
		});

		await it(
			"shows text as it streams under reduced motion and the footer without a fade on completion",
			{ skip: look.viewport.phone },
			async () => {
				const w = world();
				const reduced = await w.session("Reduced");
				await w.show(reduced);
				await w.page.browser.call("Emulation.setEmulatedMedia", {
					features: [{ name: "prefers-reduced-motion", value: "reduce" }],
				});
				try {
					await w.writer(reduced, async (probe) => {
						await probe.say({ from: w.reader, text: "answer slowly" }, context);
						await probe.busy({ on: true }, context);
					});
					await w.shows("[data-transcript-working]");
					const startedAt = ids.epochMs(Date.now());
					const answer = `document.querySelector("[data-transcript-answer] [data-transcript-markdown]")`;
					for (const text of ["Half of the answer,", "Half of the answer, still streaming."]) {
						await w.writer(reduced, (probe) =>
							probe.stream({ text, startedAt, deltas: 1, commit: false }, context),
						);
						await w.page.browser.wait(`${answer}?.textContent === ${JSON.stringify(text)}`);
						assert.ok(
							await w.page.browser.evaluate<boolean>(
								`![...(CSS.highlights.get("elanor-reveal-hidden") ?? [])].some((range) => !range.collapsed)`,
							),
							"no hidden letters while streaming",
						);
						await w.page.browser.wait(
							`${answer}.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
						);
						assert.ok(await w.gone("[data-transcript-answer-foot]"), "no footer before completion");
					}
					await w.writer(reduced, (probe) =>
						probe.stream(
							{ text: "Half of the answer, still streaming. Now whole.", startedAt, deltas: 1 },
							context,
						),
					);
					await w.page.browser.wait(`document.querySelector("[data-revealing]") === null`);
					await w.shows('[data-transcript-answer="final"] button');
					const foot = `document.querySelector("[data-transcript-answer-foot][data-arrived]")`;
					assert.ok(
						await w.page.browser.evaluate<boolean>(`${foot}.closest("[data-handover]") !== null`),
						"the answer replaced the waiting line",
					);
					assert.equal(
						await w.page.browser.evaluate<string>(`getComputedStyle(${foot}).animationName`),
						"none",
						"no footer fade",
					);
					assert.ok(
						await w.page.browser.evaluate<boolean>(
							`${foot}.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
						),
					);
				} finally {
					await w.page.browser.call("Emulation.setEmulatedMedia", { features: [] });
				}
			},
		);

		await it("keeps a longer thought's room in its line until the run is over, then the end comes down", async () => {
			const w = world();
			const kept = await w.session("Kept");
			await w.show(kept);
			await w.writer(kept, async (probe) => {
				await probe.say({ from: w.reader, text: "think long" }, context);
				await probe.call({ tool: "bash", what: "pwd", result: "/home" }, context);
			});
			const thought = `document.querySelector("[data-transcript-thought]")`;
			const line = `document.querySelector("[data-transcript-activity]")`;
			const at = ids.epochMs(Date.now() + 2_000_000);
			const long = Array.from({ length: 5 }, (_, i) => `Line ${i} of a long thought about the theme.`).join("\n");
			await w.writer(kept, (probe) =>
				probe.stream({ text: "", thinking: long, deltas: 1, commit: false, startedAt: at }, context),
			);
			await w.page.browser.wait(`${thought}?.textContent.includes("Line 4") === true`);
			await w.page.browser.wait(
				`![...(CSS.highlights.get("elanor-reveal-hidden") ?? [])].some((range) => !range.collapsed)`,
			);
			await frames(w.page.browser, 4);
			const tall = await scrolled(w.page.browser);
			const lineTop = await w.page.browser.evaluate<number>(`${line}.getBoundingClientRect().top`);
			await w.writer(kept, (probe) =>
				probe.stream(
					{ text: "", thinking: "Short now.", deltas: 1, commit: false, startedAt: ids.epochMs(at + 1) },
					context,
				),
			);
			await w.page.browser.wait(`${thought}?.textContent === "Short now."`);
			await frames(w.page.browser, 4);
			const short = await scrolled(w.page.browser);
			assert.ok(short.height >= tall.height, `the room held: ${short.height} >= ${tall.height}`);
			assert.ok(
				Math.abs((await w.page.browser.evaluate<number>(`${line}.getBoundingClientRect().top`)) - lineTop) <= 1,
				"the line stays",
			);
			assert.equal(short.atEnd, true);
			await w.writer(kept, (probe) => probe.busy({ on: false }, context));
			await w.page.browser.wait(`${thought} === null`);
			await frames(w.page.browser, 4);
			assert.equal((await scrolled(w.page.browser)).atEnd, true, "at the end once closed");
		});

		await it("puts a turn's lone answer where its waiting line stood, fading in over it", async () => {
			const w = world();
			const placed = await w.session("Placed");
			await w.show(placed);
			await w.writer(placed, async (probe) => {
				await probe.say({ from: w.reader, text: "just answer" }, context);
				await probe.busy({ on: true }, context);
			});
			const line = `document.querySelector("[data-transcript-activity]")`;
			await w.page.browser.wait(`${line}?.textContent.includes("Working") === true`);
			await frames(w.page.browser, 4);
			const box = `(element) => { const r = element.getBoundingClientRect(); return { top: r.top, height: r.height }; }`;
			const waited = await w.page.browser.evaluate<{ top: number; height: number }>(`(${box})(${line})`);
			await w.writer(placed, (probe) =>
				probe.stream(
					{ text: "The theme moved, so I pointed the import there.", deltas: 1, commit: false },
					context,
				),
			);
			const alone = `document.querySelector("[data-transcript-alone]")`;
			await w.page.browser.wait(`${alone} !== null`);
			assert.equal(
				await w.page.browser.evaluate<string>(`${alone}.dataset.handover`),
				"",
				"it came over the line on screen",
			);
			assert.equal(
				await w.page.browser.evaluate<number>(
					`document.querySelectorAll("[data-transcript-activity]:not([data-transcript-handover] *)").length`,
				),
				0,
				"no line of its own",
			);
			const placedAt = async (): Promise<void> => {
				const answer = await w.page.browser.evaluate<{ top: number; height: number }>(`(${box})(${alone})`);
				const first = await w.page.browser.evaluate<{ top: number; height: number }>(
					`(() => { const p = document.querySelector("[data-transcript-alone] [data-transcript-markdown] > :first-child"); const r = p.getBoundingClientRect(); return { top: r.top + parseFloat(getComputedStyle(p).paddingTop), height: parseFloat(getComputedStyle(p).lineHeight) }; })()`,
				);
				assert.ok(Math.abs(answer.top - waited.top) <= 1, `where the line stood: ${answer.top}, ${waited.top}`);
				assert.ok(answer.height >= waited.height - 1, `at least the line's height: ${answer.height}`);
				const middle = first.top + first.height / 2;
				assert.ok(
					Math.abs(middle - (waited.top + waited.height / 2)) <= 1,
					`its first line in the middle of the line's: ${middle}`,
				);
			};
			await placedAt();
			await w.page.browser.wait(`document.querySelector("[data-transcript-handover]")?.childElementCount === 0`);
			await w.writer(placed, (probe) =>
				probe.stream({ text: "The theme moved, so I pointed the import there.", deltas: 1 }, context),
			);
			await w.shows('[data-transcript-answer="final"][data-transcript-alone]');
			await placedAt();
			await w.page.browser.screenshot(`${SHOTS}/transcript-in-place-${look.name}-${look.scheme}.png`);
		});

		await it("keeps streaming text visible across OS and app color-scheme changes without replaying revealed text", async () => {
			const w = world();
			const themed = await w.session("Themed");
			await w.show(themed);
			const opposite = look.scheme === "dark" ? "light" : "dark";
			const startedAt = ids.epochMs(Date.now());
			const first = "## Summary for request #1\n\nStarted streaming response for theme check...";
			const second = `${first} Continued after theme switch.`;
			const staleTints = `(() => {
				return [...document.querySelectorAll("[data-transcript-answer] *")]
					.map((el) => ({ reveal: el.style.getPropertyValue("--text-reveal-color"), color: getComputedStyle(el).color }))
					.filter((entry) => entry.reveal !== "" && entry.reveal !== entry.color);
			})()`;
			const activeFades = `(() => {
				const names = ["elanor-reveal-fade-0", "elanor-reveal-fade-1", "elanor-reveal-fade-2", "elanor-reveal-fade-3", "elanor-reveal-fade-4", "elanor-reveal-fade-5"];
				return names.flatMap((name) => [...(CSS.highlights.get(name) ?? [])].filter((range) => !range.collapsed).map((range) => range.toString()));
			})()`;
			const activeHidden = `(() => [...(CSS.highlights.get("elanor-reveal-hidden") ?? [])].filter((range) => !range.collapsed).map((range) => range.toString()))()`;
			try {
				await w.writer(themed, (probe) =>
					probe.say({ from: w.reader, text: "stream across theme switch" }, context),
				);
				await w.writer(themed, (probe) =>
					probe.stream({ text: first, deltas: 1, commit: false, startedAt }, context),
				);
				await w.page.browser.wait(
					`document.querySelector("[data-transcript-answer]")?.textContent?.includes("theme check...") === true`,
				);
				await w.page.browser.wait(`(${activeHidden}).length === 0`);
				await w.page.browser.wait(
					`[...document.querySelectorAll("[data-transcript-answer] *")].some((el) => el.style.getPropertyValue("--text-reveal-color") !== "")`,
				);
				// Switch OS color scheme while the stream is still open (`complete: false`).
				await w.page.browser.colorScheme(opposite);
				await w.page.browser.wait(`(${staleTints}).length === 0 && (${activeFades}).length === 0`);
				assert.deepEqual(
					await w.page.browser.evaluate<string[]>(activeHidden),
					[],
					"no already-revealed text hidden again",
				);
				// Continue streaming into the same paragraph and verify new reveal tints use the new color scheme.
				await w.writer(themed, (probe) =>
					probe.stream({ text: second, deltas: 1, commit: false, startedAt }, context),
				);
				await w.page.browser.wait(
					`document.querySelector("[data-transcript-answer]")?.textContent?.includes("Continued after theme switch.") === true`,
				);
				await w.page.browser.wait(`(${activeHidden}).length === 0`);
				await w.page.browser.wait(
					`[...document.querySelectorAll("[data-transcript-answer] *")].some((el) => el.style.getPropertyValue("--text-reveal-color") !== "")`,
				);
				assert.deepEqual(
					await w.page.browser.evaluate<unknown[]>(staleTints),
					[],
					"new chunks tint in the new OS scheme",
				);
				// Switch explicit app preference (`data-color-scheme`) back to `look.scheme`.
				await w.page.browser.evaluate(
					`document.documentElement.dataset.colorScheme = ${JSON.stringify(look.scheme)}`,
				);
				await w.page.browser.wait(`(${staleTints}).length === 0 && (${activeFades}).length === 0`);
				assert.deepEqual(
					await w.page.browser.evaluate<string[]>(activeHidden),
					[],
					"no replay on app theme change",
				);
				// Commit and verify footer controls and active selection survive subsequent theme switches untouched.
				await w.writer(themed, (probe) => probe.stream({ text: second, deltas: 1, startedAt }, context));
				await w.page.browser.wait(`document.querySelector("[data-revealing]") === null`);
				await w.shows('[data-transcript-answer="final"] button');
				await w.page.browser.evaluate(`(() => {
					const p = document.querySelector("[data-transcript-answer='final'] p");
					const range = document.createRange();
					range.selectNodeContents(p);
					const sel = getSelection();
					sel.removeAllRanges();
					sel.addRange(range);
				})()`);
				await w.page.browser.evaluate(`document.documentElement.dataset.colorScheme = ${JSON.stringify(opposite)}`);
				await frames(w.page.browser, 3);
				assert.equal(
					await w.page.browser.evaluate<boolean>(
						`getSelection().toString().includes("Continued after theme switch.")`,
					),
					true,
					"selection on settled answer stays intact across theme change",
				);
				assert.equal(
					await w.page.browser.evaluate<boolean>(
						`document.querySelector('[data-transcript-answer="final"] button') !== null`,
					),
					true,
					"footer copy control stays mounted",
				);
			} finally {
				await w.page.browser.evaluate("delete document.documentElement.dataset.colorScheme");
				await w.page.browser.colorScheme(look.scheme);
			}
		});
	},
);
