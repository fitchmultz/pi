// The transcript on a page: display, senders, selection, media, cards, and read-tracking rules.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids, SHOTS } from "@earendil-works/pi-roam/v1/testing";
import { defined } from "../../../test/defined.ts";
import { frames, loadAll, TO_END, TO_END_SHOWN, wheel } from "../../../test/transcript-page.ts";
import { describeTranscriptLooks, observed, rested, settled } from "./transcript-view-world.ts";

await describeTranscriptLooks(
	"the transcript on a page: display, selection, media, cards, and shown tracking",
	async ({ look, world, deploy, seeded }) => {
		await it("shows the newest rows at the end, a person's message and answers", async () => {
			const w = world();
			await w.show(deploy());
			await w.shows("[data-transcript-answer]");
			await w.shows("[data-transcript-user]");
			await w.page.browser.wait(
				`(() => { const s = document.querySelector("[data-transcript-scroller]");
					return s.scrollHeight - s.clientHeight - s.scrollTop <= 4; })()`,
			);
			await w.page.browser.screenshot(`${SHOTS}/transcript-${look.name}-${look.scheme}.png`);
		});

		await it("draws the reader's and the answer's timestamps in matching colour and tabular digits", async () => {
			const w = world();
			const session = await w.session("Timestamps");
			await w.writer(session, async (probe) => {
				await probe.say({ from: w.reader, text: "Did the build pass?" }, context);
				await probe.stream({ text: "Both builds pass now, locally and in CI.", deltas: 1 }, context);
			});
			await w.show(session);
			const time = async (selector: string): Promise<{ right: number; color: string; digits: string }> => {
				await w.shows(selector);
				return w.page.browser.evaluate<{ right: number; color: string; digits: string }>(
					`(() => {
						const stamp = document.querySelector(${JSON.stringify(selector)});
						const style = getComputedStyle(stamp);
						return { right: stamp.getBoundingClientRect().right, color: style.color, digits: style.fontVariantNumeric };
					})()`,
				);
			};
			const user = await time('[data-transcript-user="own"] time');
			const answer = await time('[data-transcript-answer="final"] time');
			await w.page.browser.screenshot(`${SHOTS}/timestamp-${look.name}-${look.scheme}.png`);
			assert.equal(user.digits, "tabular-nums");
			assert.deepEqual({ color: answer.color, digits: answer.digits }, { color: user.color, digits: user.digits });
		});

		await it(
			"draws the reader's own message at the end side named You, anyone else's at the start under its sender line",
			{ skip: look.viewport.phone === true },
			async () => {
				const w = world();
				const senders = await w.session("Senders");
				const leo = await w.person("Leo", w.team);
				await w.writer(senders, async (probe) => {
					await probe.say({ from: w.reader, text: "mine" }, context);
					await probe.say(
						{ from: { kind: "person", person: leo, name: "Leo (then)" }, text: "from Leo" },
						context,
					);
					await probe.say(
						{ from: { kind: "person", person: ids.person("gone"), name: "Mara" }, text: "from Mara" },
						context,
					);
					const report = { kind: "subagent", conversation: ids.conversation("3"), name: "reviewer" } as const;
					await probe.say({ from: { ...report, outcome: "answered" }, text: "looks fine" }, context);
					await probe.say(
						{
							from: { kind: "agent", session: ids.session("s2"), name: "Deploy fix" },
							text: "from a coordinator",
						},
						context,
					);
					await probe.say({ from: { ...report, outcome: "failed" }, text: "no model" }, context);
					await probe.say({ text: "continue" }, context);
				});
				await w.show(senders);
				await w.page.browser.click("[data-updates-toggle]");
				await w.page.browser.wait(`document.querySelectorAll("[data-transcript-user]").length === 7`);
				await w.page.browser.wait(
					`[...document.querySelectorAll("[data-transcript-sender]")].some((e) => e.textContent === "Leo")`,
				);
				const rows = await w.page.browser.evaluate<
					{ align: string | null; label: string | null; sender: string | null; status: boolean; said: string }[]
				>(
					`[...document.querySelectorAll("[data-transcript-user]")].map((row) => ({
						align: row.getAttribute("data-align"),
						label: row.getAttribute("aria-label"),
						sender: row.querySelector("[data-transcript-sender]")?.textContent ?? null,
						status: row.querySelector("time")?.previousElementSibling !== null,
						said: [...row.querySelectorAll("p")].map((p) => p.textContent).join(" "),
					}))`,
				);
				assert.deepEqual(
					rows.map(({ align, label, sender, said }) => ({ align, label, sender, said })),
					[
						{ align: "end", label: "You", sender: null, said: "mine" },
						{ align: "start", label: null, sender: "Leo", said: "from Leo" },
						{ align: "start", label: null, sender: "Mara", said: "from Mara" },
						{ align: "start", label: null, sender: "reviewer", said: "looks fine" },
						{ align: "start", label: null, sender: "Deploy fix", said: "from a coordinator" },
						{ align: "start", label: null, sender: "reviewer · failed", said: "no model" },
						{ align: "start", label: null, sender: "Agent", said: "continue" },
					],
					"each message by its sender, the sender block never shown",
				);
				const firstRow = defined(rows[0], "first sender row");
				assert.equal(firstRow.status, true, "the reader's own has the status room before its time");
				assert.ok(
					rows.slice(1).every(({ status }) => !status),
					"nobody else's has it",
				);
				const robots = await w.page.browser.evaluate<number>(
					`document.querySelectorAll(
						'[data-transcript-sender="subagent"] svg, [data-transcript-sender="agent"] svg',
					).length`,
				);
				assert.equal(robots, 4, "a robot before each agent's name");
				assert.equal(
					await w.page.browser.evaluate<number>(
						`document.querySelectorAll("[data-transcript-agent-output] [data-transcript-markdown]").length`,
					),
					2,
					"a report's words as Markdown",
				);
				await w.page.browser.screenshot(`${SHOTS}/transcript-senders-${look.name}-${look.scheme}.png`);
			},
		);

		await it("selects what was said and answered, their times, code and the draft; never the page, a message's or an answer's chrome; the cursor follows", async () => {
			const w = world();
			await w.show(deploy());
			await w.shows('[data-transcript-answer="final"] [data-transcript-markdown] [data-code-snippet] button');
			await w.shows("[data-transcript-user] time");
			await w.shows("[data-composer] [data-message]");
			const selects = await w.page.browser.evaluate<Record<string, string | null>>(
				`(() => {
					const answer = [...document.querySelectorAll('[data-transcript-answer="final"]')].at(-1);
					const user = document.querySelector("[data-transcript-user]");
					const of = (element) => (element === null ? null : getComputedStyle(element).userSelect);
					const code = document.body.appendChild(document.createElement("code"));
					const button = document.body.appendChild(document.createElement("button"));
					const label = button.appendChild(document.createElement("code"));
					const drawn = {
						cursor: getComputedStyle(answer.querySelector("[data-transcript-markdown] p")).cursor,
						page: of(document.body),
						answer: of(answer.querySelector("[data-transcript-markdown] p")),
						answerCode: of(answer.querySelector("[data-transcript-markdown] [data-code-snippet] code")),
						answerCodeCopy: of(answer.querySelector("[data-transcript-markdown] [data-code-snippet] button")),
						answerTime: of(answer.querySelector("time")),
						answerCopy: of(answer.querySelector('[aria-label="Copy answer"]')),
						said: of(user.querySelector("p")),
						saidTime: of(user.querySelector("time")),
						draft: of(document.querySelector("[data-composer] [data-message]")),
						code: of(code),
						buttonCode: of(label),
					};
					code.remove();
					button.remove();
					return drawn;
				})()`,
			);
			assert.deepEqual(selects, {
				cursor: "auto",
				page: "none",
				answer: "text",
				answerCode: "text",
				answerCodeCopy: "none",
				answerTime: "text",
				answerCopy: "none",
				said: "text",
				saidTime: "text",
				draft: "text",
				code: "text",
				buttonCode: "none",
			});
		});

		await it("a selection dragged past the lower edge keeps every row it spans, and copies them all", async () => {
			const w = world();
			const far = await w.session("Selected far");
			await w.writer(far, async (probe) => {
				for (let i = 0; i < 60; i++) {
					await probe.say(
						{ from: w.reader, text: `Selected message ${i}: the build fails on CI but not here.` },
						context,
					);
				}
			});
			await w.show(far);
			await w.shows("[data-composer]");
			await loadAll(w.page.browser);
			await w.page.browser.evaluate<number>(`document.querySelector("[data-transcript-scroller]").scrollTop = 300`);
			const list = await rested(w);
			const start = await w.page.browser.evaluate<{ x: number; y: number; text: string; bottom: number }>(
				`(() => {
					const s = document.querySelector("[data-transcript-scroller]");
					const box = s.getBoundingClientRect();
					const said = [...s.querySelectorAll("[data-transcript-user] p")].find((p) => { const r = p.getBoundingClientRect(); return r.top > box.top + 40 && r.bottom < box.bottom - 80; });
					const range = document.createRange();
					range.setStart(said.firstChild, 0);
					range.setEnd(said.firstChild, 1);
					const r = range.getBoundingClientRect();
					return { x: r.left + 1, y: r.top + r.height / 2, text: said.textContent, bottom: box.bottom };
				})()`,
			);
			const browser = w.page.browser;
			const mouse = (type: string, x: number, y: number): Promise<unknown> =>
				browser.call("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, clickCount: 1 });
			await mouse("mousePressed", start.x, start.y);
			await mouse("mouseMoved", start.x + 20, start.y + 10);
			const below = start.bottom + 24;
			let top = list.top;
			for (let i = 0; i < 600 && top - list.top < 3 * list.client; i++) {
				await mouse("mouseMoved", start.x + 40 + (i % 2), below);
				await frames(browser, 1);
				top = await browser.evaluate<number>(`document.querySelector("[data-transcript-scroller]").scrollTop`);
			}
			await browser.call("Input.dispatchMouseEvent", {
				type: "mouseReleased",
				x: start.x + 40,
				y: below,
				button: "left",
				buttons: 0,
				clickCount: 1,
			});
			assert.ok(top - list.top >= 3 * list.client, `the drag scrolled the list: ${list.top} to ${top}`);
			const spanned = await browser.evaluate<{ first: number; last: number; missing: string[]; selected: string }>(
				`(() => {
					const s = document.querySelector("[data-transcript-scroller]");
					const box = s.getBoundingClientRect();
					const said = [...s.querySelectorAll("[data-transcript-user] p")];
					const first = said.findIndex((p) => p.textContent === ${JSON.stringify(start.text)});
					const last = said.findLastIndex((p) => p.getBoundingClientRect().bottom < box.bottom - 40);
					const selected = getSelection().toString();
					const missing = said.slice(first, last + 1).map((p) => p.textContent).filter((text) => !selected.includes(text));
					return { first, last, missing, selected };
				})()`,
			);
			assert.ok(spanned.first >= 0, "the first message is still drawn");
			assert.ok(spanned.last - spanned.first >= 6, `messages spanned: ${spanned.first} to ${spanned.last}`);
			assert.deepEqual(spanned.missing, [], "every message spanned is selected");
			await browser.evaluate<boolean>(
				`(document.addEventListener("copy", () => { window.copied = getSelection().toString(); }, { once: true }), true)`,
			);
			await browser.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "c", commands: ["copy"] });
			await browser.call("Input.dispatchKeyEvent", { type: "keyUp", key: "c" });
			await browser.wait("window.copied !== undefined");
			assert.equal(
				await browser.evaluate<string>("window.copied"),
				spanned.selected,
				"the copy holds the whole selection",
			);
			await browser.evaluate<boolean>("(getSelection().removeAllRanges(), true)");
		});

		await it("Copy on an answer leaves the focus in the draft", async () => {
			const w = world();
			const copying = await w.session("Copying");
			const text = `Copy **this** verbatim (${look.name}, ${look.scheme})`;
			await w.writer(copying, (probe) => probe.stream({ text, deltas: 1 }, context));
			await w.show(copying);
			const b = w.page.browser;
			const copy = '[data-transcript-answer="final"] [aria-label="Copy answer"]';
			await w.shows(copy);
			await w.shows("[data-composer] [data-message]");
			await b.call("Browser.grantPermissions", {
				browserContextId: b.context,
				origin: new URL(await b.evaluate<string>("location.href")).origin,
				permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
			});
			await b.type("[data-message]", "my draft");
			if (look.viewport.phone === true) {
				const [x, y] = await b.evaluate<[number, number]>(
					`(() => { const r = document.querySelector(${JSON.stringify(copy)}).getBoundingClientRect();
						return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
				);
				await b.call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
				await b.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			} else {
				const opacity = `getComputedStyle(document.querySelector(${JSON.stringify(copy)})).opacity`;
				await b.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
				await b.wait(`${opacity} === "0"`);
				const { x, y, width, height } = await b.box(copy);
				await b.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + width / 2, y: y + height / 2 });
				await b.wait(`${opacity} === "1"`);
				await b.click(copy);
			}
			await w.shows('[data-transcript-answer="final"] [data-copy-state="copied"]');
			assert.equal(await b.evaluate<string>("navigator.clipboard.readText()"), text);
			assert.equal(
				await b.evaluate<boolean>(`document.querySelector("[data-message]").contains(document.activeElement)`),
				true,
				"Copy kept the focus in the draft",
			);
			assert.equal(await b.evaluate<string>(`document.querySelector("[data-message]").innerText`), "my draft");
		});

		await it(
			"on a touch screen the answer's Copy and Quote stand side by side, each a finger's target, on top",
			{ skip: look.viewport.phone === true ? false : "a touch screen's rule" },
			async () => {
				const w = world();
				await w.show(deploy());
				await w.shows('[data-transcript-answer="final"] [data-transcript-quote]');
				const foot = await w.page.browser.evaluate<
					{
						label: string | null;
						box: [number, number, number, number];
						hit: string | null | undefined;
						reach: (string | null | undefined)[];
					}[]
				>(
					`[...[...document.querySelectorAll('[data-transcript-answer="final"]')].at(-1).querySelectorAll("button:not([data-transcript-fork])")]
						.filter((button) => button.closest("[data-code-snippet]") === null)
						.map((button) => {
							button.scrollIntoView({ block: "center" });
							const r = button.getBoundingClientRect();
							const at = (dx, dy) => document.elementFromPoint(r.x + r.width / 2 + dx, r.y + r.height / 2 + dy)?.closest("button")?.getAttribute("aria-label");
							return { label: button.getAttribute("aria-label"), box: [r.x, r.y, r.width, r.height],
								hit: at(0, 0), reach: [at(-21.5, -21.5), at(21.5, -21.5), at(-21.5, 21.5), at(21.5, 21.5)] };
						})`,
				);
				const copy = defined(foot[0], "Copy button");
				const quote = defined(foot[1], "Quote button");
				assert.deepEqual(
					foot.map((each) => each.label),
					["Copy answer", "Quote"],
				);
				assert.ok(copy.box[0] + copy.box[2] <= quote.box[0], `Copy and Quote overlap: ${JSON.stringify(foot)}`);
				for (const each of foot) {
					assert.ok(each.box[2] < 44, `Elanor's size, not a finger's square: ${JSON.stringify(each)}`);
					assert.equal(each.hit, each.label, `a tap at its middle lands on it: ${JSON.stringify(each)}`);
					assert.deepEqual(
						each.reach,
						[each.label, each.label, each.label, each.label],
						`a finger's target, 44px square at least: ${JSON.stringify(each)}`,
					);
				}
			},
		);

		await it("draws a person's message as Ramiz's: pictures above the text, Show more, its time; a lone picture at its shape", async () => {
			const w = world();
			const pictures = await w.session("Pictures");
			const long = Array.from({ length: 40 }, (_, i) => `line ${i} of a long message`).join("\n");
			await w.writer(pictures, async (probe) => {
				await probe.say({ from: w.reader, text: "one picture", images: 1 }, context);
				await probe.say({ from: w.reader, text: "five pictures", images: 5 }, context);
				await probe.say({ from: w.reader, text: long }, context);
			});
			await w.show(pictures);
			await w.page.browser.wait(`document.querySelectorAll("[data-transcript-user]").length === 3`);
			const shown = await w.page.browser.evaluate<
				{
					text: string;
					order: string[];
					images: { alt: string; loading: string; width: string | null }[];
					more: string;
					time: string;
					showMore: boolean;
				}[]
			>(
				`[...document.querySelectorAll("[data-transcript-user]")].map((row) => ({
					text: row.textContent,
					order: [...row.querySelectorAll("[data-transcript-images], p")].map((e) => e.tagName),
					images: [...row.querySelectorAll("img")].map((img) => ({ alt: img.alt, loading: img.loading, width: img.getAttribute("width") })),
					more: row.querySelector("[data-transcript-images]")?.textContent ?? "",
					time: row.querySelector("time")?.textContent ?? "",
					showMore: [...row.querySelectorAll("button")].some((b) => b.textContent.includes("Show more")),
				}))`,
			);
			const one = defined(shown[0], "one-picture row");
			const five = defined(shown[1], "five-pictures row");
			const longOne = defined(shown[2], "long-message row");
			assert.deepEqual(one.images, [{ alt: "Image 1 of 1", loading: "lazy", width: "1280" }]);
			assert.deepEqual(one.order, ["DIV", "P"], "the pictures above the text");
			assert.equal(five.images.length, 4, "at most four cells");
			assert.deepEqual(
				five.images.map((image) => [image.alt, image.width]),
				[1, 2, 3, 4].map((n) => [`Image ${n} of 5`, null]),
				"several pictures are squares the grid sizes",
			);
			assert.match(five.more, /\+1/);
			assert.match(one.time, /^\d{2}:\d{2}$/, "sent today: its time of day");
			assert.equal(longOne.showMore, true, "a long message folds under Show more");
		});

		await it("a message's picture opens the viewer on it, stepping through all its pictures; Back closes it", async () => {
			const w = world();
			const viewer = await w.session("Viewer");
			await w.writer(viewer, (probe) => probe.say({ from: w.reader, text: "five pictures", images: 5 }, context));
			await w.show(viewer);
			const cell = `[data-transcript-user] [data-transcript-images] button`;
			await w.page.browser.wait(`document.querySelectorAll(${JSON.stringify(cell)}).length === 4`);
			const index = (await w.page.browser.history()).index;
			await w.page.browser.click(cell);
			const shown = `document.querySelector("[data-transcript-viewer]")?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true`;
			await w.page.browser.wait(shown);
			const count = `document.querySelector("[data-transcript-viewer]").textContent`;
			await w.page.browser.wait(`${count}.includes("1 of 5")`);
			for (const at of [2, 3, 4, 5]) {
				for (const type of ["rawKeyDown", "keyUp"] as const) {
					await w.page.browser.call("Input.dispatchKeyEvent", {
						type,
						key: "ArrowRight",
						code: "ArrowRight",
						windowsVirtualKeyCode: 39,
					});
				}
				await w.page.browser.wait(`${count}.includes("${at} of 5")`);
			}
			await w.page.browser.back();
			await w.page.browser.wait(`!(${shown})`);
			assert.equal((await w.page.browser.history()).index, index, "Back closed the viewer");
		});

		await it("a partial answer reports nothing shown; its committed answer does once on screen", async () => {
			const w = world();
			const partial = await w.session("Partial");
			await w.page.open(`/probe?session=${partial}`);
			await w.shows("[data-transcript-edge='start']");
			await w.writer(partial, (probe) =>
				probe.stream({ text: "partial only", deltas: 1, commit: false, startedAt: ids.epochMs(777) }, context),
			);
			await w.page.browser.wait(`document.body.textContent.includes("partial only")`);
			await frames(w.page.browser, 4);
			assert.deepEqual(await w.page.browser.evaluate<number[]>("window.transcriptShown"), []);
			await w.writer(partial, (probe) =>
				probe.stream({ text: "partial only, now whole", deltas: 1, startedAt: ids.epochMs(777) }, context),
			);
			await w.page.browser.wait("window.transcriptShown.includes(777)");
		});

		await it("a card's Result keeps its call and renders not at a later run's start and end", async () => {
			const w = world();
			const same = await w.session("Same call");
			await w.writer(same, async (probe) => {
				await probe.call({ tool: "probe_tool", what: "the sky", result: "blue" }, context);
				await probe.stream({ text: "Looked.", deltas: 1 }, context);
			});
			await w.show(same);
			await w.shows("[data-probe-result]");
			const results = "Object.values(window.probeResults)[0]";
			const before = await w.page.browser.evaluate<number>(`${results}.renders`);
			await w.writer(same, async (probe) => {
				await probe.busy({ on: true }, context);
				await probe.queue({ from: w.reader, text: "and the sea?" }, context);
			});
			await w.page.browser.wait(
				`[...document.querySelectorAll("[data-transcript-user]")].some((row) => row.textContent.includes("and the sea?"))`,
			);
			await w.writer(same, async (probe) => {
				await probe.busy({ on: false }, context);
				await probe.stream({ text: "Also blue.", deltas: 1 }, context);
			});
			await w.page.browser.wait(
				`document.querySelector("[data-transcript]")?.textContent.includes("Also blue.") === true`,
			);
			assert.equal(
				await w.page.browser.evaluate<number>(`${results}.renders`),
				before,
				"the result drew nothing again",
			);
			assert.equal(
				await w.page.browser.evaluate<number>(`${results}.calls.size`),
				1,
				"a card's Result keeps its call while the call is unchanged",
			);
		});

		await it("a card's describe gets one call object for an unchanged step of the activity line", async () => {
			const w = world();
			const described = await w.session("Described");
			await w.writer(described, (probe) =>
				probe.slot({ tool: "probe_tool", what: "the sky", status: "running", output: "first" }, context),
			);
			await w.show(described);
			await w.page.browser.wait(
				`document.querySelector("[data-transcript-activity] [data-current]")?.textContent.includes("the sky")`,
			);
			const calls = await w.page.browser.evaluate<{ readonly total: number; readonly distinct: number }>(
				`(() => {
					const sky = (window.describeCalls ?? []).filter((call) => call.args.value.what === "the sky");
					return { total: sky.length, distinct: new Set(sky).size };
				})()`,
			);
			assert.ok(calls.total >= 2, "the icon and the words both read the call");
			assert.equal(calls.distinct, 1, "describe gets one call object for the step");
			await w.writer(described, (probe) => probe.busy({ on: false }, context));
		});

		await it(
			"a result whose call isn't loaded gets the generic words, never its tool's card's result",
			{ skip: look.viewport.phone === true },
			async () => {
				const w = world();
				const orphan = await w.session("Orphan");
				await w.writer(orphan, async (probe) => {
					await probe.orphan({ tool: "probe_tool", result: "lone" }, context);
					await probe.stream({ text: "Alone.", deltas: 1 }, context);
				});
				await w.show(orphan);
				await w.page.browser.wait(`document.body.textContent.includes("Alone.")`);
				assert.match(await w.page.browser.text("[data-transcript-activity] [data-current]"), /^Used probe_tool/);
				assert.equal(await w.gone("[data-probe-result]"), true, "an orphan result drew its tool's card");
			},
		);

		await it("shown for another session, a transcript reports that session's answers, also older ones", async () => {
			const w = world();
			const older = await w.session("Older");
			const newer = await w.session("Newer");
			await w.writer(older, (probe) =>
				probe.stream({ text: "An old answer.", deltas: 1, startedAt: ids.epochMs(1000) }, context),
			);
			await w.writer(newer, (probe) => probe.stream({ text: "A new answer.", deltas: 1 }, context));
			await w.show(older, newer);
			await w.page.browser.wait("window.transcriptShown.at(-1) === 1000");
			await w.page.browser.click("[data-probe-switch]");
			await w.page.browser.wait(`document.body.textContent.includes("A new answer.")`);
			await w.page.browser.wait("window.transcriptShown.at(-1) > 1000");
			await w.page.browser.click("[data-probe-switch]");
			await w.page.browser.wait(`document.body.textContent.includes("An old answer.")`);
			await w.page.browser.evaluate<boolean>(observed("An old answer.", true));
			assert.equal(
				await w.page.browser.evaluate<number>("window.transcriptShown.at(-1)"),
				1000,
				"the other session's answer reported",
			);
		});

		await it("reports an answer shown once, nothing while scrolled up or hidden, again for a newer one", async () => {
			const w = world();
			const shown = await seeded("Shown", 80);
			await w.show(shown);
			await w.shows("[data-composer]");
			await settled(w);
			await w.page.browser.wait(
				`window.transcriptShown.at(-1) === Date.parse([...document.querySelectorAll('[data-transcript-answer="final"] time')].at(-1)?.getAttribute("datetime"))`,
			);
			const reported = (): Promise<number[]> => w.page.browser.evaluate<number[]>("window.transcriptShown");
			const first = await reported();
			assert.deepEqual(
				[...first].sort((a, b) => a - b),
				first,
				"only newer answers",
			);
			await wheel(w.page.browser, -3000);
			await w.page.browser.wait(
				`(() => { const s = document.querySelector("[data-transcript-scroller]");
					return ${TO_END_SHOWN}
						&& s.scrollHeight - s.scrollTop - s.clientHeight > s.clientHeight; })()`,
			);
			const height = await w.page.browser.evaluate<number>(
				`document.querySelector("[data-transcript-scroller]").scrollHeight`,
			);
			await w.writer(shown, (probe) => probe.stream({ text: "A newer answer.", deltas: 2 }, context));
			await w.page.browser.wait(
				`document.querySelector("[data-transcript-scroller]").scrollHeight > ${height}
					&& [...document.querySelectorAll("[data-transcript-answer]")]
						.every((answer) => !answer.textContent.includes("A newer answer.") || answer.dataset.transcriptAnswer === "final")`,
			);
			await w.page.browser.evaluate<boolean>(observed("A newer answer.", false));
			assert.deepEqual(await reported(), first, "nothing new while scrolled up");
			await w.page.browser.click(TO_END);
			await w.page.browser.wait(`window.transcriptShown.length === ${first.length + 1}`);
			await w.page.browser.evaluate<unknown>(`window.setVisibility("hidden")`);
			await w.writer(shown, (probe) => probe.stream({ text: "The newest answer.", deltas: 2 }, context));
			await w.page.browser.wait(`document.body.textContent.includes("The newest answer.")`);
			await w.page.browser.evaluate<boolean>(observed("The newest answer.", true));
			assert.equal((await reported()).length, first.length + 1, "nothing while the page is hidden");
			await w.page.browser.evaluate<unknown>(`window.setVisibility("visible")`);
			await w.page.browser.wait(`window.transcriptShown.length === ${first.length + 2}`);
		});
	},
	{ seedDeploy: true },
);
