// Coding's desktop session grid shares the title row only when every top group fits. Its bands move together
// and never move down for a new tab. Within a session, the pane header keeps + reachable above narrow view tabs.
// Skipped without PI_ROAM_BROWSER_TESTS=1 and CHROMIUM_BIN.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Me, type SessionId, sessionOf, type ThingId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { BROWSER_SKIP, DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { address, areaWorld, makeDocument, noErrors, thingPane, writeCall } from "../../../test/coding-area.ts";
import { type CodingWorld, codingWorld } from "../../../test/coding-world.ts";
import { PAINTED } from "../../../test/page-tools.ts";
import { BY } from "../../../test/things/kind-server.ts";
import { type Area, setTitlebarArea } from "../../../test/titlebar-area.ts";

/** A window as wide as a laptop's, the rail expanded beside the session. */
const VIEWPORT = { ...DESKTOP, width: 1440 } as const;

/** Minimum continuous span per top group at the default text size (`.bandMinimum`). */
const LEAST_FREE = 200;

/** The layout's tree as the area stores it: a group, or a split of shares. */
type Node =
	| { kind: "group"; paneGroup: string; tabs: readonly string[]; active: string; pending: null }
	| { kind: "split"; direction: "row" | "column"; children: readonly Node[]; sizes: readonly number[] };

/** A group of `tabs` named by its `n`, its last tab active. */
function group(n: number, tabs: readonly string[]): Node {
	return {
		kind: "group",
		paneGroup: `g-${n.toString(16).padStart(16, "0")}`,
		tabs,
		active: tabs.at(-1)!,
		pending: null,
	};
}

/** The transcript's pane. */
const TRANSCRIPT = "transcript";
const SESSION_LAYOUT = "[data-coding-sessions] [data-title-row]";

/** The coding world open at Deploy fix with `count` documents, a card in its conversation opening each. */
async function world(count: number): Promise<{ readonly w: CodingWorld; readonly things: readonly ThingId[] }> {
	const { w } = await areaWorld(VIEWPORT);
	try {
		const things: ThingId[] = [];
		for (let n = 0; n < count; n += 1) things.push(await makeDocument(w, `Notes ${n + 1}`));
		for (const thing of things) await writeCall(w, "thing_open", thing);
		await w.page.browser.wait(`document.querySelectorAll("[data-thing-open]").length === ${count}`);
		return { w, things };
	} catch (error) {
		await w.close();
		throw error;
	}
}

/**
 * Stores Deploy fix's area as `tree` (holding views of `things`), the group `last` taking the next view opened.
 * The area's record exists once a view was opened: its first thing's, by its card.
 */
async function store(w: CodingWorld, things: readonly ThingId[], tree: Node, last: string): Promise<string> {
	const { browser } = w.page;
	let key = await browser.evaluate<string | null>(
		`Object.keys(localStorage).find((k) => k.includes(":pi.coding.area:")) ?? null`,
	);
	if (key === null) {
		await browser.click(`[data-thing-open='${things[0]}']`);
		await browser.wait(`document.querySelector("[data-pane-tab='${thingPane(things[0]!)}']") !== null`);
		key = await browser.evaluate<string>(`Object.keys(localStorage).find((k) => k.includes(":pi.coding.area:"))`);
	}
	const views = Object.fromEntries(things.map((thing) => [thingPane(thing), { kind: "thing", thing, piece: [] }]));
	const record = { version: 1, lastUse: Date.now(), value: { tree, views, lastThing: last, unseen: [] } };
	await browser.evaluate(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(record))})`);
	return key;
}

/** Sets up the desktop grid by splitting two real sessions, then stores the test's arrangement. */
async function showSessions(w: CodingWorld, tree: Node, area?: Area): Promise<void> {
	const { browser } = w.page;
	const url = w.at([w.pi, w.p3, w.deployFix]);
	const frame = `[data-coding-session="${w.deployFix}"]`;
	const loose = `[data-coding-row="${w.loose}"]`;
	await w.page.open(url);
	await browser.wait(`document.querySelector('${frame} [data-composer]') && document.querySelector('${loose}')`);
	const bounds = await browser.box(frame);
	await browser.drag(loose, bounds.x + bounds.width - 40, bounds.y + bounds.height / 2);
	const key = `Object.keys(localStorage).find(key => key.includes(":pi.coding.session-grid:"))`;
	await browser.wait(`${key} !== undefined`);
	await browser.evaluate(`(() => {
		const key = ${key};
		const record = JSON.parse(localStorage.getItem(key));
		localStorage.setItem(key, JSON.stringify({ ...record, value: ${JSON.stringify(tree)} }));
	})()`);
	await w.page.open(url);
	await browser.wait(`document.querySelector("${SESSION_LAYOUT}") !== null`);
	await setTitlebarArea(browser, area);
}

/** Makes extra sessions in the rail without opening their workers. */
function makeSessions(w: CodingWorld, count: number): Promise<SessionId[]> {
	return w.store(async (store, ctx) => {
		const sessions: SessionId[] = [];
		for (let i = 0; i < count; i++) {
			const id = await store.makeWorkspace(
				{ kind: SessionWorkspace.name, workspace: w.pi, name: `Release checklist ${i + 1}`, input: {}, by: BY },
				ctx,
			);
			sessions.push(sessionOf(id));
		}
		return sessions;
	});
}

/** The row, the composition's decision and each top band with its group, as drawn. */
type Drawn = {
	readonly row: { readonly top: number; readonly bottom: number };
	/** The tab's height and its inset from the band's edge. */
	readonly tabHeight: number;
	readonly tabInset: number;
	readonly place: string | null;
	readonly bands: readonly {
		readonly top: number;
		readonly bottom: number;
		readonly groupTop: number;
		/** Each of its tabs' top and bottom. */
		readonly tabs: readonly { readonly top: number; readonly bottom: number }[];
		readonly groupLeft: number;
		readonly groupRight: number;
		/** The controls' actual right edge, without clamping it to the band's bounds. */
		readonly controlsRight: number;
	}[];
};

/** Reads `Drawn` off the page. */
function drawn(w: CodingWorld): Promise<Drawn> {
	return w.page.browser.evaluate<Drawn>(`(() => {
		const bar = document.querySelector("[data-title-bar]").getBoundingClientRect();
		const root = document.querySelector("${SESSION_LAYOUT}");
		const bands = [...root.querySelectorAll("[data-pane-tabs][data-top-band]")].map((band) => {
			const box = band.getBoundingClientRect();
			const group = band.parentElement.getBoundingClientRect();
			const controls = [...band.querySelectorAll("[data-coding-add], [data-pane-group-menu]")];
			const controlsRight = Math.max(...controls.map(child => child.getBoundingClientRect().right));
			const tabs = [...band.querySelectorAll("[data-pane-tab]")].map((tab) => { const own = tab.getBoundingClientRect(); return { top: own.top, bottom: own.bottom }; });
			return { top: box.top, bottom: box.bottom, tabs, groupTop: group.top, groupLeft: group.left, groupRight: group.right, controlsRight };
		});
		const probe = document.createElement("div");
		probe.style.position = "absolute";
		root.append(probe);
		probe.style.blockSize = "calc(var(--tab-height) - 2 * var(--semantic-dimension-space-padding-xx-small))";
		const tabHeight = probe.getBoundingClientRect().height;
		probe.style.blockSize = "var(--semantic-dimension-space-padding-xx-small)";
		const tabInset = probe.getBoundingClientRect().height;
		probe.remove();
		return { row: { top: bar.top, bottom: bar.bottom }, tabHeight, tabInset, place: root.getAttribute("data-title-row"), bands };
	})()`);
}

/** Width left above the last top group after the shell's reservation, chrome's slots and their gap. */
function freeOverLastGroup(w: CodingWorld): Promise<number> {
	return w.page.browser.evaluate<number>(`(() => {
		const bar = document.querySelector("[data-title-bar]");
		const gap = parseFloat(getComputedStyle(bar).columnGap) || 0;
		const lefts = [...bar.querySelectorAll("[data-title-bar-slot]")]
			.filter(slot => slot.getBoundingClientRect().width > 0)
			.map(slot => slot.getBoundingClientRect().left);
		const bands = document.querySelectorAll("${SESSION_LAYOUT} [data-pane-tabs][data-top-band]");
		const group = bands[bands.length - 1].parentElement.getBoundingClientRect();
		return Math.min(group.right, Math.min(...lefts) - gap) - group.left;
	})()`);
}

/** Leave `free` px above the last group by reserving the row's right end, as the Radius shell does. */
async function areaLeaving(w: CodingWorld, free: number): Promise<Area> {
	// Measured with the area's end far from the window's: the bar keeps no padding there, as with every area below.
	const probe: Area = { x: 0, y: 0, width: VIEWPORT.width - 200, height: 52 };
	await setTitlebarArea(w.page.browser, probe);
	const now = await freeOverLastGroup(w);
	return { ...probe, width: probe.width - (now - free) };
}

/** Asserts every top band lies in the row and every top group's content starts at the row's bottom. */
function assertUp(seen: Drawn, what: string): void {
	assert.equal(seen.place, "up", what);
	assert.ok(seen.bands.length > 0, `${what}: top bands`);
	for (const band of seen.bands) {
		assert.equal(Math.round(band.top), Math.round(seen.row.top), `${what}: a band from the row's top`);
		assert.equal(Math.round(band.bottom), Math.round(seen.row.bottom), `${what}: to the row's bottom`);
		for (const tab of band.tabs) {
			assert.equal(Math.round(tab.bottom - tab.top), Math.round(seen.tabHeight), `${what}: a tab of its own height`);
			assert.equal(
				Math.round(tab.bottom + seen.tabInset),
				Math.round(seen.row.bottom),
				`${what}: the tab's bottom inset stays inside the row`,
			);
		}
		assert.equal(Math.round(band.groupTop), Math.round(seen.row.bottom), `${what}: its group below the row`);
	}
}

/** All top bands start in their groups, below the reserved row, without any left-over clearance. */
function assertDown(seen: Drawn, what: string): void {
	assert.equal(seen.place, "down", what);
	assert.ok(seen.bands.length > 0, `${what}: top bands`);
	for (const band of seen.bands) {
		assert.equal(band.top, band.groupTop, `${what}: a band in its group`);
		assert.equal(band.groupTop, seen.row.bottom, `${what}: below the row`);
		assert.ok(band.controlsRight <= band.groupRight + 0.5, `${what}: controls inside the group`);
	}
}

describe("the session's grid in the window's top row", { skip: BROWSER_SKIP }, () => {
	it("puts every top band in the row, every top group's content from its bottom, in a browser and an app's window", async () => {
		const w = await codingWorld(VIEWPORT);
		try {
			const [extra] = await makeSessions(w, 1);
			const tree: Node = {
				kind: "split",
				direction: "row",
				children: [
					group(1, [w.deployFix]),
					{
						kind: "split",
						direction: "column",
						children: [group(2, [w.loose]), group(3, [extra!])],
						sizes: [0.5, 0.5],
					},
				],
				sizes: [0.5, 0.5],
			};
			const areas: readonly (Area | undefined)[] = [
				undefined,
				{ x: 190, y: 0, width: VIEWPORT.width - 190, height: 52 },
				{ x: 0, y: 0, width: VIEWPORT.width - 146, height: 48 },
			];
			await showSessions(w, tree);
			for (const area of areas) {
				await setTitlebarArea(w.page.browser, area);
				const seen = await drawn(w);
				assertUp(seen, JSON.stringify(area ?? "browser"));
				// The left group and the right column's first: the lower group's band stays with its group.
				assert.equal(seen.bands.length, 2, "two top bands");
			}
			noErrors(w);
		} finally {
			await w.close();
		}
	});

	it("shows and keeps the stored tabs and split when Me answers after the frame mounts", async () => {
		const { w, things } = await world(2);
		try {
			const { browser } = w.page;
			const tabs = things.map(thingPane);
			const tree: Node = {
				kind: "split",
				direction: "row",
				children: [group(1, tabs), group(2, [TRANSCRIPT])],
				sizes: [0.4, 0.6],
			};
			const key = await store(w, things, tree, "g-0000000000000001");
			// Only Me waits: the frame's other holds must reach the server for the session to open.
			await browser.call("Page.addScriptToEvaluateOnNewDocument", {
				source: `const send = WebSocket.prototype.send;
					WebSocket.prototype.send = function (data) {
						if (new TextDecoder().decode(data).includes(${JSON.stringify(Me.name)})) {
							window.sendMe = () => send.call(this, data);
							return;
						}
						return send.call(this, data);
					};`,
			});
			await w.page.open(address([w.pi, w.p3, w.deployFix]));
			await browser.wait(
				`window.sendMe && document.querySelector("[data-coding-frame-loading], [data-coding-area]") !== null`,
			);
			await browser.evaluate("window.sendMe()");
			const saved = `JSON.parse(localStorage.getItem(${JSON.stringify(key)})).value`;
			await browser.wait(`${saved}.recent?.[0] === "${TRANSCRIPT}"`);
			assert.deepEqual(await browser.evaluate(`${saved}.tree`), tree, "the address updated focus, not the split");
			await browser.wait(`document.querySelectorAll("[data-pane-tab]").length === 3`);
			assert.deepEqual(
				await browser.evaluate(`[...document.querySelectorAll("[data-pane-tab]")].map(tab => tab.dataset.paneTab)`),
				[...tabs, TRANSCRIPT],
			);
			noErrors(w);
		} finally {
			await w.close();
		}
	});

	it("keeps the pane header's + menu reachable when view tabs are in a narrow group", async () => {
		const { w, things } = await world(3);
		try {
			const tree: Node = {
				kind: "split",
				direction: "row",
				children: [group(1, [thingPane(things[0]!), thingPane(things[1]!)]), group(2, [TRANSCRIPT])],
				sizes: [0.1, 0.9],
			};
			const { browser } = w.page;
			await browser.size({ ...VIEWPORT, width: 900 });
			await store(w, things.slice(0, 2), tree, "g-0000000000000001");
			await w.page.open(address([w.pi, w.p3, w.deployFix], ["~thing", things[1]!]));
			const add = "[data-coding-pane-header] [data-coding-add='g-0000000000000001']";
			await browser.wait(`document.querySelector("${add}") !== null`);
			const band = "[data-pane-group='g-0000000000000001'] [data-pane-tabs]";
			await browser.wait(`document.querySelector("${band} [data-cut]") !== null`);
			const { y } = await browser.box(band);
			const bar = await browser.box("[data-title-bar]");
			assert.ok(y >= bar.y + bar.height, "view tabs remain below the window controls");
			await browser.click(add);
			const unopened = `[data-coding-add-thing='${things[2]}']`;
			await browser.settled(unopened);
			assert.equal(await browser.evaluate(`document.querySelectorAll("[data-coding-add-thing]").length`), 1);
			await browser.click(unopened);
			await browser.wait(`document.querySelector("[data-coding-area='${thingPane(things[2]!)}']") !== null`);
			assert.equal(await browser.evaluate(`document.querySelectorAll("[data-pane-tab]").length`), 4);
			noErrors(w);
		} finally {
			await w.close();
		}
	});

	it("requires 200 px free above each top group, even when the rest of the row is empty", async () => {
		const w = await codingWorld(VIEWPORT);
		try {
			const tree: Node = {
				kind: "split",
				direction: "row",
				children: [group(1, [w.deployFix]), group(2, [w.loose])],
				sizes: [0.6, 0.4],
			};
			await showSessions(w, tree);
			for (const [free, place] of [
				[0, "down"],
				[LEAST_FREE - 1, "down"],
				[LEAST_FREE + 1, "up"],
				[LEAST_FREE - 1, "down"],
			] as const) {
				await setTitlebarArea(w.page.browser, await areaLeaving(w, free));
				const left = await freeOverLastGroup(w);
				assert.ok(Math.abs(left - free) < 1, `the row leaves ${free} px: ${left}`);
				const seen = await drawn(w);
				assert.equal(seen.bands.length, 2);
				if (place === "up") assertUp(seen, `${free} px free`);
				else assertDown(seen, `${free} px free`);
			}
			noErrors(w);
		} finally {
			await w.close();
		}
	});

	it("lowers the bands when the tabs outgrow a fixed shell row and raises them again on reset", async () => {
		const w = await codingWorld(VIEWPORT);
		try {
			const tree = group(1, [w.loose, w.deployFix]);
			await showSessions(w, tree, { x: 0, y: 0, width: VIEWPORT.width - 80, height: 48 });
			const { browser } = w.page;
			await browser.click("[data-coding-rail-collapse]");
			await browser.wait('document.querySelector("[data-coding-sidebar][data-collapsed]") !== null');
			for (const size of [125, 150, 200, 100]) {
				await browser.evaluate(`void (document.documentElement.style.fontSize = "${size}%")`);
				await browser.evaluate(PAINTED);
				const seen = await drawn(w);
				assert.equal(seen.row.bottom - seen.row.top, 48, "the host row stays fixed");
				assert.ok((await freeOverLastGroup(w)) > (LEAST_FREE * size) / 100, "width alone would allow it");
				if (size <= 125) assertUp(seen, `${size}%`);
				else {
					assertDown(seen, `${size}%`);
					assert.equal(
						await browser.evaluate(`(() => {
							const band = document.querySelector("${SESSION_LAYOUT} [data-pane-tabs]");
							const { left, right } = band.getBoundingClientRect();
							const y = ${seen.row.bottom} + 1;
							for (let x = left + 1; x < right - 1; x++)
								if (!document.elementFromPoint(x, y)?.closest("[data-pane-tabs]")) return false;
							return true;
						})()`),
						true,
						`${size}%: presses below the title row reach the band`,
					);
				}
			}
			noErrors(w);
		} finally {
			await w.close();
		}
	});

	it("never moves the bands down for a tab added, however many no longer fit", async () => {
		const w = await codingWorld(VIEWPORT);
		try {
			const [extra, ...added] = await makeSessions(w, 6);
			const tree: Node = {
				kind: "split",
				direction: "row",
				children: [group(1, [w.deployFix]), group(2, [extra!, w.loose])],
				sizes: [0.6, 0.4],
			};
			await showSessions(w, tree);
			// The row leaving just over the least free space: the narrow group's band has room for its two tabs at most.
			await setTitlebarArea(w.page.browser, await areaLeaving(w, LEAST_FREE + 20));
			assertUp(await drawn(w), "before");
			const { browser } = w.page;
			const strip = "[data-pane-group='g-0000000000000002'] [data-pane-tabs]";
			const tab = (session: SessionId) => `${strip} [data-pane-tab='${session}']`;
			await browser.click(`${tab(w.loose)} [role='tab']`);
			await browser.wait(
				`document.querySelector("${tab(w.loose)}[data-active]") !== null && location.pathname.endsWith("/${w.loose}")`,
			);
			await browser.evaluate(`(() => {
				window.titleRowPlaces = [];
				new MutationObserver((records) => {
					for (const record of records) {
						window.titleRowPlaces.push(record.oldValue, record.target.getAttribute("data-title-row"));
					}
				}).observe(document.querySelector("${SESSION_LAYOUT}"), { attributes: true, attributeOldValue: true, attributeFilter: ["data-title-row"] });
			})()`);
			for (const session of added) {
				await browser.click(`[data-coding-row='${session}']`);
				await browser.wait(`document.querySelector("${tab(session)}[data-pane-pending]") !== null`);
				// Keep the preview, as a double-click does. It can be past the visible end of the strip.
				await browser.evaluate(
					`document.querySelector("${tab(session)} [role='tab']").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`,
				);
				await browser.wait(`document.querySelector("${tab(session)}:not([data-pane-pending])") !== null`);
				await browser.evaluate(PAINTED);
			}
			assert.equal(
				await browser.evaluate(`document.querySelectorAll("${strip} [data-pane-tab]").length`),
				7,
				"every tab in the narrow group",
			);
			assert.equal(
				await browser.evaluate(`document.querySelector("${strip} [data-cut]") !== null`),
				true,
				"its tabs cut, scrolling",
			);
			assertUp(await drawn(w), "after");
			assert.deepEqual(
				[...new Set(await browser.evaluate<(string | null)[]>("window.titleRowPlaces"))].filter((p) => p !== "up"),
				[],
				"never down",
			);
			noErrors(w);
		} finally {
			await w.close();
		}
	});
});
