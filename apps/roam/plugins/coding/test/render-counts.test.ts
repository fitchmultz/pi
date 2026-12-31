// On a real page, session reports and rail gestures only redraw the affected rows and levels. A shown session's
// report updates its pane status without redrawing the frame or area. Pin moves focus and keeps the section spacing.
// Skipped without `PI_ROAM_BROWSER_TESTS=1` and `CHROMIUM_BIN`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, epochNow, epochPlus, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { setRowFacts, Things } from "@earendil-works/pi-roam/v1/server";
import { ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { BROWSER_SKIP, DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { type CodingWorld, codingWorld } from "../../../test/coding-world.ts";
import { beforeLoad, frames } from "../../../test/transcript-page.ts";
import { Pinned } from "../pins.ts";

/**
 * Counts committed row, level, and shell work via React's DevTools hook (Profiler is off in the production build).
 */
const COUNT_RENDERS = `(() => {
	window.renders = {};
	window.levelChildren = {};
	const FUNCTIONS = new Set([0, 11, 14, 15]);
	const ANCHORS = ["data-coding-item", "data-coding-pinned-item", "data-coding-app", "data-coding-area", "data-coding-session"];
	const count = (part, value) => {
		const byValue = (window.renders[part] ??= {});
		byValue[value] = (byValue[value] ?? 0) + 1;
	};
	const anchorOf = (fiber) => {
		let node = fiber.child;
		for (let depth = 0; node !== null && depth < 12; depth++, node = node.child) {
			if (node.tag === 5 && node.memoizedProps !== null && typeof node.memoizedProps === "object") {
				const name = ANCHORS.find((key) => node.memoizedProps[key] !== undefined);
				return name === undefined ? undefined : [name, String(node.memoizedProps[name])];
			}
		}
		return undefined;
	};
	const walk = (next, prev) => {
		if (FUNCTIONS.has(next.tag) && (prev === null || (next.flags & 1) === 1)) {
			// TreeLevel gets the full level before filtering out pins. Record its committed input even
			// when LevelView skips rendering, so a test can wait for both the tree and the Selection.
			const held = next.memoizedProps?.level;
			if (held?.children && held.path) window.levelChildren[held.path.at(-1)] = held.children;
			const level = next.child?.memoizedProps?.["data-coding-level"];
			if (level !== undefined) count("level-view", level);
			// Key the memoized row line by its linked workspace. The line draws the status and fold
			// alongside the link, so its first DOM child doesn't reliably carry the row's identity.
			const { row, href } = next.memoizedProps ?? {};
			if (row?.kind === "workspace" && typeof href === "string") count("row-line", row.workspace);
			const found = anchorOf(next);
			if (found !== undefined) count(...found);
		}
		if (prev !== null && next.child === prev.child) return;
		for (let child = next.child; child !== null; child = child.sibling) walk(child, child.alternate);
	};
	window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
		renderers: new Map(), supportsFiber: true, isDisabled: false,
		inject() { return 1; }, checkDCE() {}, onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
		onCommitFiberRoot(_id, root) { walk(root.current, root.current.alternate); },
	};
})();`;

/** The renders counted under attribute `name` since the last reset, by its value. */
async function rendersOf(w: CodingWorld, name: string): Promise<Record<string, number>> {
	return (await w.page.browser.evaluate<Record<string, Record<string, number>>>("window.renders"))[name] ?? {};
}

/** Starts counting again, once the page is still. */
async function reset(w: CodingWorld): Promise<void> {
	await frames(w.page.browser, 4);
	await w.page.browser.evaluate("void (window.renders = {})");
}

/** Gives session `session` new facts: active now, working (its mark changes). */
async function report(w: CodingWorld, session: WorkspaceId): Promise<void> {
	await w.page.server.host.root(async (ctx) => {
		const facts = {
			touchedAt: epochPlus(epochNow(), 60_000),
			attention: "working",
			summary: { run: "busy", busy: 1, answeredAt: 0, main: ROOT_MAIN },
		} as const;
		await setRowFacts(await ctx.get(Things, {}), SessionWorkspace, { row: session, ...facts }, ctx);
	}, context);
}

describe("what the coding app renders again", { skip: BROWSER_SKIP }, () => {
	it("Pin draws only the session's own level and the Pinned section (desktop)", async () => {
		const w = await codingWorld(DESKTOP);
		try {
			const { browser } = w.page;
			await beforeLoad(browser, COUNT_RENDERS);
			await w.page.open(w.at([w.pi, w.p3, w.deployFix]));
			await browser.wait(
				`document.querySelector("[data-coding-session='${w.deployFix}'] [data-composer]") !== null`,
			);
			const row = `[data-coding-row='${w.loose}']`;
			await browser.wait(`document.querySelector("${row}") !== null`);
			await reset(w);
			await browser.evaluate(`document.querySelector("${row}").focus()`);
			await browser.click(`[data-coding-item='${w.loose}'] [data-coding-more]`);
			const pin = "[data-coding-menu] [data-coding-action='pi.coding.pin']";
			await browser.wait(`document.querySelector("${pin}") !== null`);
			await browser.click(pin);
			await browser.wait(`document.querySelector("[data-coding-pinned] ${row}") !== null`);
			await browser.wait(`document.querySelector("[data-coding-places] ${row}") === null`);
			const presence = `window.levelChildren["${w.pi}"]?.find(c => c.workspace === "${w.loose}")?.presence`;
			await browser.wait(`${presence}?.marks?.["${Pinned.name}"] === true`);
			assert.deepEqual(Object.keys(await rendersOf(w, "level-view")), [w.pi], "Pin renders only its level");
			assert.deepEqual(
				Object.keys(await rendersOf(w, "data-coding-pinned-item")),
				[w.loose],
				"Pinned draws its row",
			);
			assert.deepEqual(Object.keys(await rendersOf(w, "row-line")), [w.loose], "no unrelated row draws");
			assert.equal(
				await browser.evaluate(`document.activeElement?.matches("[data-coding-pinned] ${row}")`),
				true,
				"Pin hands focus to Pinned",
			);
			await reset(w);
			await report(w, w.loose);
			await browser.wait(
				`document.querySelector("[data-coding-pinned-item='${w.loose}'] [data-session-mark='working']") !== null`,
			);
			await browser.wait(`${presence}?.attention === "working"`);
			assert.deepEqual(await rendersOf(w, "level-view"), {}, "a pinned row's facts render no level");
			assert.deepEqual(await rendersOf(w, "data-coding-app"), {}, "a pinned row's facts render no frame");
			assert.deepEqual(Object.keys(await rendersOf(w, "row-line")), [w.loose], "only the pinned row draws");
			await browser.click("[data-coding-rail-options]");
			await browser.click("[data-coding-show-files='all']");
			await browser.wait('document.querySelector("[data-coding-things-label]") !== null');
			const nested = `[data-coding-level='${w.p3}'] > [role='group'] li`;
			await browser.wait(`document.querySelector("${nested}") !== null`);
			const [pinnedLabel, globalLabel, tree, global, inside] = await browser.evaluate<number[]>(`(() => {
				const box = (selector) => document.querySelector(selector).getBoundingClientRect();
				const textLeft = (selector) => {
					const range = document.createRange();
					range.selectNodeContents(document.querySelector(selector));
					return range.getBoundingClientRect().left;
				};
				return [
					textLeft("[data-coding-pinned-label]"),
					textLeft("[data-coding-things-label]"),
					box("[data-coding-places] [data-coding-item]").top - box("[data-coding-pinned-item]").bottom,
					box("[data-coding-things-label]").top - box("[data-coding-level='${w.pi}'] > ul").bottom,
					box("${nested}").top - box("[data-coding-item='${w.deployFix}']").bottom,
				];
			})()`);
			assert.ok(Math.abs(pinnedLabel - globalLabel) < 0.5, `Pinned at ${pinnedLabel}, Global at ${globalLabel}`);
			assert.ok(Math.abs(tree - 12) < 0.5, `Pinned to the tree: ${tree}px`);
			assert.ok(Math.abs(global - 12) < 0.5, `The root's rows to Global: ${global}px`);
			assert.ok(Math.abs(inside) < 0.5, `Session to unlabelled things: ${inside}px`);
			assert.deepEqual(browser.errors, []);
		} finally {
			await w.close();
		}
	});

	it("updates session status without rendering unrelated rows or the shown session's frame (desktop)", async () => {
		const w = await codingWorld(DESKTOP);
		try {
			const { browser } = w.page;
			await beforeLoad(browser, COUNT_RENDERS);
			await w.page.open(w.at([w.pi, w.p3, w.deployFix]));
			await browser.wait(
				`document.querySelector("[data-coding-session='${w.deployFix}'] [data-composer]") !== null`,
			);
			await browser.wait(`document.querySelector("[data-coding-row='${w.loose}']") !== null`);
			await reset(w);
			await report(w, w.loose);
			await browser.wait(
				`document.querySelector("[data-coding-item='${w.loose}'] [data-session-mark='working']") !== null`,
			);
			await frames(browser, 4);
			const items = await rendersOf(w, "data-coding-item");
			assert.deepEqual(
				Object.keys(items).filter((id) => id !== w.loose),
				[],
				`no other row's item: ${JSON.stringify(items)}`,
			);
			assert.deepEqual(Object.keys(await rendersOf(w, "row-line")), [w.loose], "only the reported row draws");
			// The shown session's pane status reads activity; the whole frame and area do not.
			await reset(w);
			await report(w, w.deployFix);
			await browser.wait(
				`document.querySelector("[data-coding-item='${w.deployFix}'] [data-session-mark='working']") !== null`,
			);
			await browser.wait(
				`document.querySelector("[data-coding-pane-header='${w.deployFix}'] [data-session-mark='working']") !== null`,
			);
			await frames(browser, 4);
			assert.deepEqual(
				Object.keys(await rendersOf(w, "row-line")),
				[w.deployFix],
				"only the shown session's rail row draws",
			);
			assert.deepEqual(await rendersOf(w, "data-coding-area"), {}, "the area draws nothing again");
			assert.deepEqual(await rendersOf(w, "data-coding-session"), {}, "the frame draws nothing again");
			assert.deepEqual(browser.errors, []);
			assert.deepEqual(w.page.server.errors, []);
		} finally {
			await w.close();
		}
	});

	it("renders each open level at most once for a rail click, no row's item but the two whose selection changed, and a fold the folded row alone (desktop)", async () => {
		const w = await codingWorld(DESKTOP);
		try {
			const { browser } = w.page;
			await beforeLoad(browser, COUNT_RENDERS);
			await w.page.open(w.at([w.pi, w.p3, w.deployFix]));
			await browser.wait(
				`document.querySelector("[data-coding-session='${w.deployFix}'] [data-composer]") !== null`,
			);
			await browser.wait(`document.querySelector("[data-coding-row='${w.loose}']") !== null`);
			// Loose ends seen once, so the counted click changes no row's facts (its read mark) besides the selection.
			await browser.click(`[data-coding-row='${w.loose}']`);
			await browser.wait(`document.querySelector("[data-coding-session='${w.loose}'] [data-composer]") !== null`);
			await browser.back();
			await browser.wait(
				`document.querySelector("[data-coding-session='${w.deployFix}'] [data-composer]") !== null`,
			);
			await reset(w);
			await browser.click(`[data-coding-row='${w.loose}']`);
			await browser.wait(`document.querySelector("[data-coding-session='${w.loose}'] [data-composer]") !== null`);
			await frames(browser, 4);
			const levels = await rendersOf(w, "level-view");
			for (const [level, count] of Object.entries(levels)) assert.ok(count <= 1, `level ${level}: ${count} renders`);
			const items = await rendersOf(w, "data-coding-item");
			assert.deepEqual(Object.keys(items), [], `no row's item: ${JSON.stringify(items)}`);
			const lines = await rendersOf(w, "row-line");
			assert.deepEqual(Object.keys(lines).sort(), [w.deployFix, w.loose].sort(), JSON.stringify(lines));
			// A fold: the folded row's line, and nothing of the other rows.
			await reset(w);
			await browser.click(`[data-coding-fold='${w.p3}']`);
			await browser.wait(`document.querySelector("[data-coding-row='${w.deployFix}']") === null`);
			await frames(browser, 4);
			assert.deepEqual(Object.keys(await rendersOf(w, "data-coding-item")), []);
			assert.deepEqual(Object.keys(await rendersOf(w, "row-line")), [w.p3]);
			assert.deepEqual(browser.errors, []);
		} finally {
			await w.close();
		}
	});
});
