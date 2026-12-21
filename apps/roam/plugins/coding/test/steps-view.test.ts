// The steps view in the coding app's session area (`plugins/transcript/steps-view.tsx`, opened by a run's line,
// `rows/activity-row.tsx`; Max's Ticker spec, "Opening the steps"), at a phone's width (a sheet over the transcript) and a
// desktop's (a pane beside the conversation), on a call `test/plugins/transcript-answer` writes as Durable would: a long
// output wraps at both widths, scrolling nothing sideways, cut to its first 12 lines until Show more
// opens it. A call after streaming answer text shows before it is committed; saved steps links work across detail
// levels. The line's press, its steps, a step's sections and a run going on, on page
// stand-ins: `steps-view.stand-ins.test.tsx` (ERNDL-1768). Skipped without `PI_ROAM_BROWSER_TESTS=1` and `CHROMIUM_BIN`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type JsonObject, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	BROWSER_SKIP,
	DESKTOP,
	type OpenedPage,
	PHONE,
	ROOT_CONVERSATION,
	type Viewport,
} from "@earendil-works/pi-roam/v1/testing";
import { address, areaWorld, noErrors } from "../../../test/coding-area.ts";
import type { CodingWorld } from "../../../test/coding-world.ts";
import { at, meOver } from "../../../test/page-tools.ts";
import { TranscriptAnswer } from "../../../test/plugins/transcript-answer/contract.ts";

/** The steps view's part: its pane is `side:<part>`, its address piece `~side/<part>/…`. */
const STEPS = "pi.transcript.steps";

/** The looks: a phone's width and a desktop's. */
const LOOKS: readonly { readonly name: string; readonly viewport: Viewport; readonly phone: boolean }[] = [
	{ name: "400", viewport: PHONE, phone: true },
	{ name: "1300", viewport: DESKTOP, phone: false },
];

/** A finished call to write: its tool, its arguments, its result's text, and whether it failed. */
type Written = { readonly tool: string; readonly args: JsonObject; readonly result: string; readonly isError?: true };

/** Writes `calls` into Deploy fix's main conversation, then the turn's `answer` when given. */
function write(w: CodingWorld, calls: readonly Written[], answer?: string): Promise<void> {
	return w.page.server.host.root(async (ctx) => {
		const writer = await ctx.get(TranscriptAnswer, { session: w.deployFix });
		for (const { tool, args, result, isError } of calls)
			await writer.call(
				{ tool, what: "", result, args: JSON.stringify(args), ...(isError === undefined ? {} : { isError }) },
				ctx,
			);
		if (answer !== undefined) await writer.answer({ text: answer }, ctx);
	}, context);
}

/** Starts or ends a run of Deploy fix's main conversation (the agent busy, or idle). */
function running(w: CodingWorld, on: boolean): Promise<void> {
	return w.page.server.host.root(async (ctx) => {
		const writer = await ctx.get(TranscriptAnswer, { session: w.deployFix });
		await writer.run({ conversation: ROOT_CONVERSATION, running: on }, ctx);
	}, context);
}

/** The run's line (the last one). */
const LINE = "[data-transcript-activity]";

/** An expression: the steps the view shows, in order, as `<tool>:<id>`. */
const SHOWN_STEPS = `[...document.querySelectorAll("[data-transcript-steps] [data-step]")].map((step) => step.dataset.transcriptStep + ":" + step.dataset.step)`;

/** The steps the view shows: each one's tool and id, in order. */
async function shownSteps(page: OpenedPage): Promise<readonly { readonly tool: string; readonly id: string }[]> {
	const steps = await page.browser.evaluate<string[]>(SHOWN_STEPS);
	return steps.map((step) => {
		const [tool = "", ...id] = step.split(":");
		return { tool, id: id.join(":") };
	});
}

/** The run the view shows (its `data-transcript-steps`). */
function shownRun(page: OpenedPage): Promise<string> {
	return page.browser.evaluate<string>(`document.querySelector("[data-transcript-steps]").dataset.transcriptSteps`);
}

/** Presses ↑ in the focused element: the line turns back one item. */
async function arrowUp(page: OpenedPage): Promise<void> {
	for (const type of ["rawKeyDown", "keyUp"] as const)
		await page.browser.call("Input.dispatchKeyEvent", {
			type,
			key: "ArrowUp",
			code: "ArrowUp",
			windowsVirtualKeyCode: 38,
		});
}

/** The line's item in front (its `data-value`). */
function front(page: OpenedPage): Promise<string> {
	return page.browser.evaluate<string>(`document.querySelector(${JSON.stringify(LINE)}).dataset.value`);
}

/** Changes transcript detail through the person's preference editor and waits for the saved choice. */
async function pickDetail(page: OpenedPage, level: 1 | 2 | 3 | 4): Promise<void> {
	const preference = "pi.transcript.detail";
	const choice = `[data-preference-choice="${preference}"]`;
	await page.open(meOver("/", "preferences"));
	await page.browser.click(choice);
	await page.browser.wait(
		`document.querySelector(${JSON.stringify(choice)})?.getAttribute("aria-expanded") === "true"`,
	);
	await page.browser.click(`[data-preference-options][data-open] [data-preference-option="${level}"]`);
	const label = ["Answers only", "Standard", "With thinking", "Every step"][level - 1];
	await page.browser.wait(
		`document.querySelector(${JSON.stringify(choice)})?.textContent.trim() === ${JSON.stringify(label)}`,
	);
}

/** The address opened by the run's line, as a reader saves it. */
function addressOf(page: OpenedPage): Promise<string> {
	return page.browser.evaluate("location.pathname + location.search");
}

for (const { name, viewport, phone } of LOOKS) {
	/** A desktop press gives this link. A phone opens a sheet without changing the address but can read the same link. */
	async function stepsLink(page: OpenedPage, path: readonly WorkspaceId[], ...spot: string[]): Promise<string> {
		const link = address(path, ["~side", STEPS, ROOT_CONVERSATION, ...spot]);
		await at(page, phone ? address(path) : link);
		return link;
	}

	describe(`the steps view at ${name} px`, { skip: BROWSER_SKIP }, () => {
		it("a long output wraps, scrolling nothing sideways, its first 12 lines until Show more", async () => {
			const { w } = await areaWorld(viewport);
			try {
				const { page } = w;
				const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
				const result = [`${"wide ".repeat(80)}end`, ...lines].join("\n");
				await write(w, [{ tool: "lookup", args: { command: "cat log" }, result }], "Looked.");
				await page.browser.click(LINE);
				await page.browser.wait(`${SHOWN_STEPS}.length === 1`);
				const [step] = (await shownSteps(page)).map((each) => each.id);
				const item = `[data-transcript-steps] [data-step="${step}"]`;
				await page.browser.click(`${item} button`);
				const output = `${item} section:last-of-type`;
				await page.browser.wait(`document.querySelector('${output} [data-step-code="cut"]') !== null`);
				// The step's panel opened for good: while it grows, Show more moves under the click.
				await page.browser.wait(
					`document.querySelector("[data-transcript-steps]").getAnimations({ subtree: true }).length === 0`,
				);
				// Nothing scrolls sideways, on a phone neither: the wide line takes several rows.
				const sideways = `[...document.querySelectorAll('${output} *')].filter((e) => e.scrollWidth > e.clientWidth + 1 && !["visible", "hidden", "clip"].includes(getComputedStyle(e).overflowX))`;
				const code = `document.querySelector('${output} code')`;
				assert.equal(await page.browser.evaluate(`${sideways}.length`), 0, "nothing scrolls sideways");
				assert.ok(
					await page.browser.evaluate(
						`${code}.getBoundingClientRect().height > 12 * parseFloat(getComputedStyle(${code}).lineHeight)`,
					),
					"the long line wraps",
				);
				const down = `[...document.querySelectorAll('${output} *')].some((e) => e.scrollHeight > e.clientHeight + 1 && !["visible", "hidden", "clip"].includes(getComputedStyle(e).overflowY))`;
				assert.equal(await page.browser.evaluate(down), false, "nothing scrolls down in the output");
				const drawn = `${code}.textContent.split("\\n").length`;
				assert.equal(await page.browser.evaluate(drawn), 12, "its first lines only");
				const box = `document.querySelector('${output} [data-step-code]')`;
				const toggle = `${output} button[aria-expanded]`;
				assert.equal(await page.browser.text(toggle), "Show more");
				await page.browser.click(toggle);
				await page.browser.wait(`${box}.dataset.stepCode === "open"`);
				assert.equal(await page.browser.evaluate(drawn), 41, "opened, all of it");
				assert.equal(await page.browser.text(toggle), "Show less");
				await page.browser.click(toggle);
				await page.browser.wait(`${box}.dataset.stepCode === "cut"`);
				noErrors(w);
			} finally {
				await w.close();
			}
		});

		it("opens the steps of a call streaming after answer text before it is committed", async () => {
			const { w, deployFix } = await areaWorld(viewport);
			try {
				const { page } = w;
				await write(w, [{ tool: "read", args: { path: "build.mjs" }, result: "export default {};" }]);
				await page.browser.click(`button${LINE}[data-value="done"]`);
				await page.browser.wait(`${SHOWN_STEPS}.length === 1`);
				const previousRun = await shownRun(page);
				await page.browser.back();
				await at(page, address(deployFix));
				if (phone) await page.browser.wait('document.querySelector("[data-transcript-steps]") === null');
				await running(w, true);
				await page.server.host.root(async (ctx) => {
					const writer = await ctx.get(TranscriptAnswer, { session: w.deployFix });
					await writer.step(
						{
							thinking: "The build needs checking.",
							text: "Checking the build.",
							tool: "bash",
							phase: "streaming",
						},
						ctx,
					);
				}, context);
				const line = `button${LINE}[data-active][data-value^="step-"]`;
				await page.browser.wait(`document.querySelector(${JSON.stringify(line)}) !== null`);
				const run = await page.browser.evaluate<string>(
					`document.querySelector(${JSON.stringify(line)}).dataset.value`,
				);
				await page.browser.click(line);
				const callLink = await stepsLink(page, deployFix, run);
				await page.browser.wait(`document.querySelector("[data-transcript-steps]")?.checkVisibility()`);
				assert.deepEqual(await shownSteps(page), [{ tool: "bash", id: run }], "only the after-text call is shown");
				const stepLink = address(deployFix, ["~side", STEPS, ROOT_CONVERSATION, previousRun, run]);
				await page.open(stepLink);
				await page.browser.wait(`document.querySelector('[data-step="${run}"][data-open]') !== null`);
				assert.deepEqual(
					await shownSteps(page),
					[{ tool: "bash", id: run }],
					"the live step wins over the saved run",
				);

				await pickDetail(page, 1);
				await page.open(callLink);
				await page.browser.wait(`${SHOWN_STEPS}.length === 3`);
				const merged = await shownSteps(page);
				assert.deepEqual(
					merged.map((step) => step.tool),
					["read", "thought", "bash"],
					"a saved live run anchor finds its call in the merged line at detail 1",
				);
				assert.deepEqual(merged.at(-1), { tool: "bash", id: run });
				if (!phone) await page.browser.wait(`document.querySelector('${LINE}[aria-expanded="true"]') !== null`);
				await page.open(stepLink);
				await page.browser.wait(`document.querySelector('[data-step="${run}"][data-open]') !== null`);
				assert.deepEqual(await shownSteps(page), merged, "the selected live call opens in the merged run");
				await pickDetail(page, 2);
				await page.open(stepLink);
				await page.browser.wait(
					`${SHOWN_STEPS}.length === 1 && document.querySelector('[data-step="${run}"][data-open]')`,
				);
				assert.deepEqual(
					await shownSteps(page),
					[{ tool: "bash", id: run }],
					"the selected live call opens in the split run",
				);
				noErrors(w);
			} finally {
				await w.close();
			}
		});

		it("reopens saved steps links after changing detail in either direction", async () => {
			const { w, deployFix } = await areaWorld(viewport);
			try {
				const { page } = w;
				await page.server.host.root(async (ctx) => {
					const writer = await ctx.get(TranscriptAnswer, { session: w.deployFix });
					await writer.step({ text: "Checking the build.", tool: "bash" }, ctx);
					await writer.step({ text: "Checking the logs.", tool: "read" }, ctx);
					await writer.call({ tool: "bash", what: "git status", result: "clean" }, ctx);
					await writer.answer({ text: "Checked." }, ctx);
				}, context);
				const line = `button${LINE}[data-value="done"]`;
				const note = `document.querySelector('[data-transcript-answer="note"]')`;
				await page.browser.wait(`document.querySelectorAll(${JSON.stringify(line)}).length === 2`);
				await page.browser.click(line);
				await page.browser.wait(`${SHOWN_STEPS}.length === 1`);
				const firstRun = await shownSteps(page);
				const callLink = await stepsLink(page, deployFix, firstRun[0]!.id);
				assert.equal(firstRun[0]?.tool, "bash");

				await pickDetail(page, 1);
				await page.open(callLink);
				await page.browser.wait(`${SHOWN_STEPS}.length === 5`);
				const merged = await shownSteps(page);
				assert.deepEqual(
					merged.map((step) => step.tool),
					["note", "bash", "note", "read", "bash"],
				);
				const [lead, first, secondNote, selected, newest] = merged;
				assert.deepEqual([first], firstRun, "the standard link still shows its call at detail 1");
				if (!phone) await page.browser.wait(`document.querySelector('${LINE}[aria-expanded="true"]') !== null`);

				await page.open(address(deployFix));
				await page.browser.wait(`document.querySelector('[data-transcript-answer="final"]') && ${note} === null`);
				await page.browser.click(line);
				await page.browser.wait(`${SHOWN_STEPS}.length === 5`);
				assert.equal(await shownRun(page), lead?.id);
				const noteLink = await stepsLink(page, deployFix, lead!.id);

				await page.open(address(deployFix));
				await page.browser.wait(`document.querySelector('[data-transcript-answer="final"]') && ${note} === null`);
				await page.browser.evaluate(`document.querySelector(${JSON.stringify(line)}).focus()`);
				await page.browser.wait(`document.querySelectorAll("${LINE} [data-semantic]").length > 1`);
				await arrowUp(page);
				await page.browser.wait(
					`document.querySelector(${JSON.stringify(LINE)}).dataset.value === ${JSON.stringify(newest?.id)}`,
				);
				await arrowUp(page);
				await page.browser.wait(
					`document.querySelector(${JSON.stringify(LINE)}).dataset.value === ${JSON.stringify(selected?.id)}`,
				);
				await page.browser.enter();
				const opened = `[data-transcript-steps] [data-step="${selected!.id}"][data-open]`;
				await page.browser.wait(`document.querySelector(${JSON.stringify(opened)}) !== null`);
				const stepLink = await stepsLink(page, deployFix, lead!.id, selected!.id);

				for (const level of [2, 3, 4] as const) {
					await pickDetail(page, level);
					await page.open(noteLink);
					await page.browser.wait(
						`${SHOWN_STEPS}.length === 1 && document.querySelector("[data-transcript-steps]")?.checkVisibility()`,
					);
					assert.deepEqual(
						await shownSteps(page),
						firstRun,
						`the note-led link still shows its call at detail ${level}`,
					);
					await page.open(stepLink);
					await page.browser.wait(
						`document.querySelector("[data-transcript-steps]")?.checkVisibility() && ${SHOWN_STEPS}.length > 0`,
					);
					assert.deepEqual(
						await shownSteps(page),
						[selected, newest],
						`the saved step selects its run at detail ${level}`,
					);
					assert.equal(
						await page.browser.evaluate(`document.querySelector(${JSON.stringify(opened)}) !== null`),
						true,
					);
					if (!phone && level === 2) {
						await page.browser.wait(
							`[...document.querySelectorAll("${LINE}")].map((line) => line.getAttribute("aria-expanded")).join() === "false,true"`,
						);
					}
					if (!phone && level === 4) {
						await page.browser.wait(
							`document.querySelector('[data-transcript-step-row][aria-expanded="true"]')?.dataset.value === ${JSON.stringify(selected!.id)}`,
						);
					}
				}

				// A note named as the opened step is gone at higher detail; the saved run still opens without it.
				await page.open(address(deployFix, ["~side", STEPS, ROOT_CONVERSATION, lead!.id, secondNote!.id]));
				await page.browser.wait(`${SHOWN_STEPS}.length === 1`);
				assert.deepEqual(await shownSteps(page), firstRun, "the run is the fallback for a missing step");

				await page.open(address(deployFix));
				await page.browser.click(`button[data-transcript-step-row][data-value="${selected!.id}"]`);
				await page.browser.wait(`document.querySelector(${JSON.stringify(opened)}) !== null`);
				const singleStepLink = await stepsLink(page, deployFix, selected!.id, selected!.id);
				await pickDetail(page, 1);
				await page.open(singleStepLink);
				await page.browser.wait(`${SHOWN_STEPS}.length === 5 && document.querySelector(${JSON.stringify(opened)})`);
				assert.deepEqual(await shownSteps(page), merged, "a detail 4 step opens in the merged run at detail 1");
				noErrors(w);
			} finally {
				await w.close();
			}
		});
	});
}

it("keeps the run highlighted when its selected thought is shown separately", { skip: BROWSER_SKIP }, async () => {
	const { w } = await areaWorld(DESKTOP);
	try {
		const { page } = w;
		await page.server.host.root(async (ctx) => {
			const writer = await ctx.get(TranscriptAnswer, { session: w.deployFix });
			await writer.call({ tool: "read", what: "build.mjs", result: "export default {};" }, ctx);
			await writer.step({ text: "", thinking: "Run the tests next.", tool: "bash" }, ctx);
			await writer.answer({ text: "Checked." }, ctx);
		}, context);
		const line = `button${LINE}[data-value="done"]`;
		await page.browser.wait(`document.querySelector(${JSON.stringify(line)}) !== null`);
		await page.browser.evaluate(`document.querySelector(${JSON.stringify(line)}).focus()`);
		await page.browser.wait(`document.querySelectorAll("${LINE} [data-semantic]").length > 1`);
		await arrowUp(page);
		await page.browser.wait(`document.querySelector("${LINE}").dataset.value !== "done"`);
		await arrowUp(page);
		await page.browser.wait(`document.querySelector("${LINE}").dataset.value.startsWith("t:")`);
		const thought = await front(page);
		const opened = `[data-transcript-steps] [data-step="${thought}"][data-open]`;
		await page.browser.enter();
		await page.browser.wait(`document.querySelector(${JSON.stringify(opened)}) !== null`);
		assert.deepEqual(
			(await shownSteps(page)).map((step) => step.tool),
			["read", "thought", "bash"],
		);
		const link = await addressOf(page);

		for (const level of [3, 4] as const) {
			await pickDetail(page, level);
			await page.open(link);
			const lines = level === 3 ? LINE : "[data-transcript-step-row]";
			await page.browser.wait(
				`document.querySelector(${JSON.stringify(opened)}) && document.querySelectorAll("${lines}").length === 2`,
			);
			await page.browser.wait(`document.querySelector("${lines}").getAttribute("aria-expanded") === "true"`);
			assert.deepEqual(
				await page.browser.evaluate(
					`[...document.querySelectorAll("${lines}")].map((line) => line.getAttribute("aria-expanded"))`,
				),
				["true", "false"],
				`the run's first call line stays pressed at detail ${level}`,
			);
		}
		noErrors(w);
	} finally {
		await w.close();
	}
});
