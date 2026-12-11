// The steps view in the coding app's session area (`plugins/transcript/steps-view.tsx`, opened by a run's line,
// `rows/activity-row.tsx`; Max's Ticker spec, "Opening the steps"), at a phone's width (a view of the strip) and a
// desktop's (a pane beside the conversation), on calls `test/plugins/transcript-answer` writes as Durable would: a press
// on a run's line showing its summary opens the view at the run's end, a history step to
// `~side/pi.transcript.steps/<conversation>/<run>` (the run named by its first step's id), its steps in order, none
// opened; the line keeps `aria-expanded` while the view shows its run, and drops it once the view closes; a line turned
// back to a step opens the view at that step, opened (`/<step>` in the address); a step opens to its Input and Output as
// code, a failed one marked failed and opening to its Error, each described by its output's last line or its failure's
// first; while the run goes on, its new steps come into the open view; a call after streaming answer text shows
// before it is committed; saved steps links work across detail levels. Skipped without `P4_BROWSER_TESTS=1` and
// `CHROMIUM_BIN`.

import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type JsonObject } from "@earendil-works/p4/v1";
import {
	BROWSER_SKIP,
	DESKTOP,
	type OpenedPage,
	PHONE,
	ROOT_CONVERSATION,
	SHOTS,
	type Viewport,
} from "@earendil-works/p4/v1/testing";
import { address, areaWorld, moved, noErrors, sidePane } from "../../../test/coding-area.ts";
import type { CodingWorld } from "../../../test/coding-world.ts";
import { at, historyMoves } from "../../../test/page-tools.ts";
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

/** An expression: the labels and texts of step `id`'s opened sections. */
function sections(id: string): string {
	return `[...document.querySelectorAll('[data-transcript-steps] [data-step="${id}"] section')].map((section) => section.textContent)`;
}

/** Changes transcript detail through the person's preference editor and waits for the saved choice. */
async function pickDetail(page: OpenedPage, level: 1 | 2 | 3 | 4): Promise<void> {
	const preference = "pi.transcript.detail";
	const choice = `[data-preference-choice="${preference}"]`;
	await page.open("/me");
	await page.browser.wait('document.querySelector("[data-this-browser]") !== null');
	await page.browser.click(choice);
	await page.browser.wait(
		`document.querySelector(${JSON.stringify(choice)})?.getAttribute("aria-expanded") === "true"`,
	);
	await page.browser.click(`[data-preference-popup="${preference}"][data-open] [data-preference-option="${level}"]`);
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
	describe(`the steps view at ${name} px`, { skip: BROWSER_SKIP }, () => {
		it("a run's line opens its steps at the run's end, a history step to its address, and stays pressed while they show", async () => {
			const { w, deployFix } = await areaWorld(viewport);
			try {
				const { page } = w;
				await write(
					w,
					[
						{ tool: "read", args: { path: "build.mjs" }, result: "export default {};" },
						{ tool: "bash", args: { command: "npm test" }, result: "2 passed" },
					],
					"Fixed.",
				);
				await page.browser.wait(
					`document.querySelector(${JSON.stringify(`${LINE}[aria-expanded="false"]`)}) !== null`,
				);
				const seen = (await historyMoves(page)).length;
				await page.browser.click(LINE);
				await page.browser.wait(`${SHOWN_STEPS}.length === 2`);
				const steps = await shownSteps(page);
				assert.deepEqual(
					steps.map((step) => step.tool),
					["read", "bash"],
					"its steps in order",
				);
				const run = await shownRun(page);
				assert.equal(run, steps[0]!.id, "the run named by its first step");
				await at(page, address(deployFix, ["~side", STEPS, ROOT_CONVERSATION, run]));
				await moved(page, seen, ["pushState"], "the steps opened: a step");
				assert.equal(
					await page.browser.evaluate(
						`document.querySelector("[data-transcript-steps] [data-step][data-open]") === null`,
					),
					true,
					"at its end: no step opened",
				);
				await page.browser.wait(
					`document.querySelector(${JSON.stringify(LINE)}).getAttribute("aria-expanded") === "true"`,
				);
				await page.browser.settled("[data-transcript-steps]");
				await page.browser.screenshot(join(SHOTS, `steps-view-${name}.png`));
				await page.browser.click(
					phone
						? `[data-coding-chip-close='${sidePane(STEPS)}']`
						: `[data-coding-area] [data-pane-close='${sidePane(STEPS)}']`,
				);
				await at(page, address(deployFix));
				await page.browser.wait(
					`document.querySelector(${JSON.stringify(LINE)}).getAttribute("aria-expanded") === "false"`,
				);
				noErrors(w);
			} finally {
				await w.close();
			}
		});

		it("a line turned back to a step opens the view at that step, opened, its address naming it", async () => {
			const { w, deployFix } = await areaWorld(viewport);
			try {
				const { page } = w;
				await write(
					w,
					[
						{ tool: "read", args: { path: "build.mjs" }, result: "export default {};" },
						{ tool: "bash", args: { command: "npm test" }, result: "2 passed" },
						{ tool: "bash", args: { command: "git status" }, result: "clean" },
					],
					"Fixed.",
				);
				await page.browser.wait(`document.querySelector(${JSON.stringify(`${LINE}[data-value="done"]`)}) !== null`);
				// From the summary back past the newest step to the one before it.
				await page.browser.evaluate(`(document.querySelector(${JSON.stringify(LINE)}).focus(), true)`);
				// Focused, the line draws every item (before, only the one in front): each step's and the summary.
				await page.browser.wait(
					`document.querySelectorAll(${JSON.stringify(`${LINE} [data-semantic]`)}).length === 4`,
				);
				await arrowUp(page);
				await page.browser.wait(`document.querySelector(${JSON.stringify(LINE)}).dataset.value !== "done"`);
				const newest = await front(page);
				await arrowUp(page);
				await page.browser.wait(
					`document.querySelector(${JSON.stringify(LINE)}).dataset.value !== ${JSON.stringify(newest)}`,
				);
				const step = await front(page);
				await page.browser.enter();
				await page.browser.wait(`${SHOWN_STEPS}.length === 3`);
				const steps = await shownSteps(page);
				assert.deepEqual(
					steps.map((each) => each.id),
					[steps[0]!.id, step, newest],
					"the step turned to: the middle one",
				);
				await at(page, address(deployFix, ["~side", STEPS, ROOT_CONVERSATION, steps[0]!.id, step]));
				await page.browser.wait(
					`document.querySelector('[data-transcript-steps] [data-step="${step}"][data-open]') !== null`,
				);
				await page.browser.wait(
					`${sections(step)}.some((text) => text.startsWith("Input") && text.includes("npm test"))`,
				);
				noErrors(w);
			} finally {
				await w.close();
			}
		});

		it("a step opens to its Input and Output; a failed one is marked failed and opens to its Error", async () => {
			const { w } = await areaWorld(viewport);
			try {
				const { page } = w;
				await write(
					w,
					[
						{ tool: "bash", args: { command: "npm test" }, result: "building\n2 passed" },
						{
							tool: "bash",
							args: { command: "npm run lint" },
							result: "lint: 3 problems\nsrc/a.ts",
							isError: true,
						},
					],
					"Looked.",
				);
				await page.browser.click(LINE);
				await page.browser.wait(`${SHOWN_STEPS}.length === 2`);
				const [passed, failed] = (await shownSteps(page)).map((step) => step.id);
				const item = (id: string | undefined) => `[data-transcript-steps] [data-step="${id}"]`;
				// Each described by its output's last line, a failure by its first.
				assert.match(await page.browser.text(`${item(passed)} button`), /Ran npm test\s*2 passed/);
				assert.match(await page.browser.text(`${item(failed)} button`), /Ran npm run lint\s*lint: 3 problems/);
				assert.equal(
					await page.browser.evaluate(`document.querySelector('${item(failed)}').dataset.status`),
					"failed",
				);
				await page.browser.click(`${item(passed)} button`);
				await page.browser.wait(`${sections(passed!)}.length === 2`);
				const opened = await page.browser.evaluate<string[]>(sections(passed!));
				assert.ok(opened[0]?.startsWith("Input") && opened[0].includes("npm test"), `its input: ${opened[0]}`);
				assert.ok(
					opened[1]?.startsWith("Output") && opened[1].includes("building\n2 passed"),
					`its output: ${opened[1]}`,
				);
				await page.browser.click(`${item(failed)} button`);
				await page.browser.wait(
					`${sections(failed!)}.some((text) => text.startsWith("Error") && text.includes("lint: 3 problems"))`,
				);
				noErrors(w);
			} finally {
				await w.close();
			}
		});

		it("while the run goes on, its new steps come into the open view", async () => {
			const { w, deployFix } = await areaWorld(viewport);
			try {
				const { page } = w;
				await running(w, true);
				await write(w, [{ tool: "bash", args: { command: "npm test" }, result: "2 passed" }]);
				await page.browser.wait(`document.querySelector(${JSON.stringify(`${LINE}[data-active]`)}) !== null`);
				await page.browser.click(LINE);
				await page.browser.wait(`${SHOWN_STEPS}.length === 1`);
				const run = await shownRun(page);
				await write(w, [{ tool: "bash", args: { command: "git status" }, result: "clean" }]);
				await page.browser.wait(`${SHOWN_STEPS}.length === 2`);
				assert.equal(await shownRun(page), run, "the same run");
				assert.deepEqual(
					(await shownSteps(page)).map((step) => step.tool),
					["bash", "bash"],
				);
				await page.server.host.root(async (ctx) => {
					const writer = await ctx.get(TranscriptAnswer, { session: w.deployFix });
					await writer.step({ text: "", tool: "read", phase: "streaming" }, ctx);
				}, context);
				await page.browser.wait(`${SHOWN_STEPS}.length === 3`);
				const withLive = await shownSteps(page);
				const live = withLive[2]!;
				assert.equal(live.tool, "read");
				await page.open(address(deployFix, ["~side", STEPS, ROOT_CONVERSATION, run, live.id]));
				await page.browser.wait(`document.querySelector('[data-step="${live.id}"][data-open]') !== null`);
				assert.deepEqual(
					await shownSteps(page),
					withLive,
					"the before-text live step stays with its committed run",
				);
				await running(w, false);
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
				await at(page, address(deployFix, ["~side", STEPS, ROOT_CONVERSATION, run]));
				await page.browser.wait(`document.querySelector("[data-transcript-steps]")?.checkVisibility()`);
				assert.deepEqual(await shownSteps(page), [{ tool: "bash", id: run }], "only the after-text call is shown");
				const callLink = await addressOf(page);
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
				const callLink = await addressOf(page);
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
				const noteLink = await addressOf(page);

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
				const stepLink = await addressOf(page);
				assert.equal(stepLink, address(deployFix, ["~side", STEPS, ROOT_CONVERSATION, lead!.id, selected!.id]));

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
				const singleStepLink = await addressOf(page);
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
