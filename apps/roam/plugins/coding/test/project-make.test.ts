// The project's make form (`project-make.tsx`), its Folder row the folder picker. Its machine (Astra's round-1 case of
// ERNDL-1537): a folder the reader picked on another machine (the box, one of their recent folders there) stays picked
// when that machine's row leaves the live list (here its box is removed): the row says the machine is no longer here,
// and the make sends it, so the server's machine rule refuses it; the project is never made on This device instead.
// Its model, at both widths: the one shown (the nearest defaults the person reads) is sent, never left to the server's
// nearest defaults, which may be ones the person can't read, and Make waits while the nearest readable defaults are
// listed but not read yet. Its name: a folder picked after opening and cancelling the name still proposes its basename,
// while a name typed and kept is used instead, also after reopening it and cancelling at Escape when it matches the
// folder's proposal. Its Private row: on a sole owner's single-person Pi it has no hint, and the checkbox still makes
// the project Private.

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { FIRST_DEFAULTS, SessionDefaultsKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	DESKTOP,
	type OpenedPage,
	PHONE,
	pageWorld,
	SHOTS,
	type Viewport,
} from "@earendil-works/pi-roam/v1/testing";
import { type CodingWorld, codingWorld } from "../../../test/coding-world.ts";
import { homeFolder } from "../../../test/home-folder.ts";
import {
	commandRow,
	gateFrames,
	heldFrames,
	menuClosed,
	pickHome,
	releaseFrames,
	THINGS_PROBE,
} from "../../../test/page-tools.ts";
import { CodingBox } from "../../../test/plugins/coding-box/contract.ts";
import { FolderBox } from "../../../test/plugins/folder-box/contract.ts";
import { SERVER_NAME } from "../../../test/support.ts";
import { BY } from "../../../test/things/kind-server.ts";
import { eventually } from "../../../test/until.ts";

/** A model no new session's agents are offered anywhere: a make that starts with it is refused. */
const NOT_OFFERED = { provider: "no-such-provider", model: "no-such-model", thinking: "off" } as ModelChoice;

/** The box test plugin (paths from `apps/roam`). */
const CODING_BOX = "test/plugins/coding-box";

/** The Folder row's picker. */
const FOLDER = "[data-coding-folder] [data-sessions-location]";

/** The make step's Make. */
const MAKE = "[data-things-make-go]";

/** Opens the project form from the desktop rail's New menu or the phone rail's command palette. */
async function openProject(w: CodingWorld, viewport: Viewport = DESKTOP): Promise<void> {
	const { browser } = w.page;
	await w.page.open(w.at([w.pi]));
	if (viewport.phone) {
		await browser.click("main [data-command-menu-button]");
		await browser.type("[data-command-menu] input", "New project");
		await browser.click(commandRow("New project…"));
	} else {
		await browser.wait(`document.querySelector("[data-coding-new-more]")?.checkVisibility() === true`);
		await browser.click("[data-coding-new-more]");
		await browser.click("[data-coding-new-entry='pi.coding.project']");
	}
	await browser.wait(`document.querySelector(${JSON.stringify(FOLDER)})?.textContent === "Choose"`);
}

/** Projects made by the case, besides the world's own p3. */
async function projectNames(w: CodingWorld): Promise<string[]> {
	return w.store(async (store, ctx) =>
		(await store.children(w.pi, ctx))
			.filter((row) => row.kind === "pi.coding.project" && row.workspace !== w.p3)
			.map((row) => row.name)
			.sort(),
	);
}

/** Whether project `name` was made Private (`undefined`: no such project). */
async function projectPrivate(w: CodingWorld, name: string): Promise<boolean | undefined> {
	return w.store(async (store, ctx) => {
		const row = (await store.children(w.pi, ctx)).find(
			(child) => child.kind === "pi.coding.project" && child.name === name,
		);
		return row?.private;
	});
}

/** Picks the home of This device in the make form's Folder row, once the home is known. */
async function pickHomeIn(page: OpenedPage): Promise<void> {
	await page.browser.wait(`document.querySelector(${JSON.stringify(FOLDER)}) !== null`);
	await pickHome(page.browser, FOLDER);
	await page.browser.wait(`document.querySelector(${JSON.stringify(FOLDER)})?.textContent.startsWith("~ · ")`);
}

describe("a project's machine", { skip: BROWSER_SKIP }, () => {
	it("keeps a picked machine whose row went: shown gone, sent, refused, never This device (desktop)", async () => {
		const w = await codingWorld(DESKTOP, "light", "owner", [CODING_BOX]);
		try {
			const { browser } = w.page;
			const box = await w.store((store, ctx) =>
				store.make({ kind: CodingBox.name, workspace: w.pi, name: "Build box", input: {}, by: BY }, ctx),
			);
			// Anna's session at /build on the box: the box's /build is among her recent folders there.
			const location = { machine: box, folder: "/build" };
			await w.store((store, ctx) =>
				store.makeWorkspace(
					{
						kind: SessionWorkspace.name,
						workspace: w.pi,
						name: "Build",
						input: { location: { kind: "folder", location } },
						by: { kind: "person", person: w.page.as.person },
					},
					ctx,
				),
			);
			await openProject(w);
			// The machine's chip pressed away lists the machines; the box's recent /build is picked there.
			await browser.click(FOLDER);
			await browser.settled('[data-command-menu] [data-command-chip="own"]');
			await browser.click('[data-command-menu] [data-command-chip="own"]');
			await browser.settled(commandRow("Build box"));
			await browser.click(commandRow("Build box"));
			await browser.settled(commandRow("/build"));
			await browser.click(commandRow("/build"));
			await menuClosed(browser);
			await browser.wait(`document.querySelector(${JSON.stringify(FOLDER)})?.textContent === "/build · Build box"`);
			await w.store((store, ctx) => store.remove({ workspace: w.pi, thing: box }, ctx));
			await browser.wait(
				`document.querySelector(${JSON.stringify(FOLDER)})?.textContent === "/build · a machine no longer here"`,
			);
			await browser.wait(`document.querySelector("${MAKE}:not([disabled])") !== null`);
			await browser.click(MAKE);
			// The make's end: its refusal in the sheet, or (wrongly) the project made and opened.
			const refusal = `document.querySelector("[data-things-add-thing] [data-error-line]")`;
			await browser.wait(`${refusal} !== null || document.querySelector("[data-coding-project]") !== null`);
			assert.deepEqual(await projectNames(w), [], "a gone machine's project was made on This device");
			assert.ok(await browser.evaluate<boolean>(`${refusal} !== null`), "the make was refused");
			assert.deepEqual(browser.errors, []);
		} finally {
			await w.close();
		}
	});
});

describe("a project's folder", { skip: BROWSER_SKIP }, () => {
	it("browses three levels in one menu and keeps an edited name instead of the folder name", async () => {
		const w = await codingWorld(DESKTOP);
		try {
			const { browser } = w.page;
			await homeFolder(w.page.server, "Projects/AI/pi-ecosystem");
			await openProject(w);
			await browser.click("[data-things-make-name-open]");
			await browser.evaluate(`document.querySelector("[data-things-make-name]").select()`);
			await browser.call("Input.insertText", { text: "My tools" });
			await browser.enter();
			await browser.click(FOLDER);
			for (const title of ["Browse…", "~/Projects", "~/Projects/AI", "~/Projects/AI/pi-ecosystem"]) {
				await browser.settled(commandRow(title));
				await browser.click(commandRow(title));
			}
			const use = commandRow("Use ~/Projects/AI/pi-ecosystem/");
			await browser.settled(use);
			assert.equal(await browser.evaluate(`document.querySelector("${MAKE}").disabled`), true);
			await browser.click(use);
			await menuClosed(browser);
			await browser.wait(
				`document.querySelector(${JSON.stringify(FOLDER)})?.textContent.startsWith("~/Projects/AI/pi-ecosystem · ")`,
			);
			await browser.wait(`document.querySelector("${MAKE}:not([disabled])") !== null`);
			await browser.click(MAKE);
			await browser.wait(`document.querySelector("[data-coding-project]") !== null`);
			assert.deepEqual(await projectNames(w), ["My tools"]);
			assert.deepEqual(browser.errors, []);
		} finally {
			await w.close();
		}
	});

	it("opens on the default machine and browses its default folder without selecting it", async () => {
		const w = await pageWorld({ plugins: [THINGS_PROBE, "test/plugins/folder-box"], viewport: DESKTOP });
		try {
			const { browser, server } = w.page;
			const machine = await w.store((store, ctx) =>
				store.make({ kind: FolderBox.name, workspace: w.team, name: "Build box", input: {}, by: BY }, ctx),
			);
			const folder = await homeFolder(server, "box/Projects");
			await homeFolder(server, "box/Projects/code");
			const location = { kind: "folder", location: { machine, folder } };
			await w.store((store, ctx) =>
				store.make(
					{
						kind: SessionDefaultsKind.name,
						workspace: w.team,
						name: "Defaults",
						by: BY,
						input: { defaults: { ...FIRST_DEFAULTS, location } },
					},
					ctx,
				),
			);
			await w.probe("add-start", { w: w.team, start: "pi.coding.project" });
			await browser.wait(`document.querySelector(${JSON.stringify(FOLDER)})?.textContent === "Choose"`);
			await browser.click(FOLDER);
			await browser.settled(commandRow("~/Projects at Build box"));
			await browser.settled(commandRow("Browse…"));
			assert.equal(await browser.evaluate(`document.querySelector("${MAKE}").disabled`), true);
			await browser.click(commandRow("Browse…"));
			await browser.settled(commandRow("~/Projects/code"));
			await browser.click(commandRow("Use ~/Projects/"));
			await menuClosed(browser);
			await browser.wait(
				`document.querySelector(${JSON.stringify(FOLDER)})?.textContent === "~/Projects · Build box"`,
			);
			await browser.wait(`document.querySelector("${MAKE}:not([disabled])") !== null`);
			assert.deepEqual(browser.errors, []);
		} finally {
			await w.close();
		}
	});

	for (const viewport of [DESKTOP, PHONE]) {
		const form = viewport.phone ? "phone" : "desktop";
		it(`proposes the folder's name for a browsed folder and Home when unedited (${form})`, async () => {
			const w = await codingWorld(viewport);
			try {
				const { browser } = w.page;
				// Folders enough in home and in the one browsed to that each listing fills the menu: it grows as one is drawn
				// after a short list or its loading line.
				const home = w.page.server.home;
				for (let at = 0; at < 30; at++) {
					await mkdir(join(home, `folder-${String(at).padStart(2, "0")}`), { recursive: true });
					await mkdir(join(home, "work", `part-${String(at).padStart(2, "0")}`), { recursive: true });
				}
				await mkdir(join(home, "m5"), { recursive: true });
				/**
				 * Makes a project with its name shown as `name`, its folder picked by `pick`, the Folder row
				 * then reading `shown`. Its Private row has no hint for this sole owner, and `privately` ticks it.
				 */
				const project = async (
					pick: () => Promise<void>,
					shown: string,
					named: { readonly name: string; readonly privately?: boolean },
				) => {
					await openProject(w, viewport);
					await browser.wait(
						`document.querySelector('[data-things-private-choice][role="checkbox"]')?.getAttribute("aria-describedby") === null`,
					);
					assert.ok(
						await browser.evaluate<boolean>(
							`(() => { const box = document.querySelector("[data-things-private-choice]"); return box !== null && box.getAttribute("aria-disabled") !== "true" && !document.querySelector("[data-coding-project-make]")?.textContent?.includes("Only you, Admins"); })()`,
						),
						"a sole owner's Private row keeps its checkbox without the hint",
					);
					if (named.privately === true) {
						await browser.click("[data-things-private-choice]");
						await browser.wait(
							`document.querySelector("[data-things-private-choice]")?.getAttribute("aria-checked") === "true"`,
						);
					}
					await pick();
					await browser.wait(
						`document.querySelector(${JSON.stringify(FOLDER)})?.textContent === ${JSON.stringify(shown)}`,
					);
					await browser.wait(
						`document.querySelector("[data-things-make-name-open]")?.textContent === ${JSON.stringify(named.name)}`,
					);
					await browser.wait(`document.querySelector("${MAKE}:not([disabled])") !== null`);
					await browser.click(MAKE);
					await browser.wait(`document.querySelector("[data-coding-project]") !== null`);
				};
				// An explicit name (`work`) survives picking the folder of the same name, reopening the name and cancelling
				// at Escape: browsing on to m5 keeps `work`. Browse… (home's subfolders, as the path typed), the path typed
				// on to `work`, its row pressed: a press as a person's, at its box; the make sheet stays under the menu.
				await project(
					async () => {
						await browser.click("[data-things-make-name-open]");
						await browser.wait(`document.activeElement === document.querySelector("[data-things-make-name]")`);
						await browser.evaluate(`document.querySelector("[data-things-make-name]").select()`);
						await browser.call("Input.insertText", { text: "work" });
						await browser.enter();
						await browser.click(FOLDER);
						await browser.settled(commandRow("Browse…"));
						await browser.click(commandRow("Browse…"));
						await browser.wait(`document.querySelector("[data-command-menu] input")?.value === "~/"`);
						await browser.type("[data-command-menu] input", "work");
						await browser.settled(commandRow("~/work"));
						await browser.click(commandRow("~/work"));
						await browser.settled(commandRow("Use ~/work/"));
						await browser.click(commandRow("Use ~/work/"));
						await menuClosed(browser);
						await browser.wait(
							`document.querySelector(${JSON.stringify(FOLDER)})?.textContent === ${JSON.stringify(`~/work · ${SERVER_NAME}`)}`,
						);
						await browser.wait(`document.querySelector("[data-things-make-name-open]")?.textContent === "work"`);
						await browser.click("[data-things-make-name-open]");
						await browser.wait(`document.activeElement === document.querySelector("[data-things-make-name]")`);
						await browser.evaluate(`document.querySelector("[data-things-make-name]").select()`);
						await browser.call("Input.insertText", { text: "discard me" });
						await browser.wait(`document.querySelector("[data-things-make-name]")?.value === "discard me"`);
						await browser.escape();
						await browser.wait(`document.querySelector("[data-things-make-name-open]")?.textContent === "work"`);
						await browser.click(FOLDER);
						await browser.wait(`document.querySelector("[data-command-menu] input") !== null`);
						await browser.type("[data-command-menu] input", "~/m5");
						await browser.settled(commandRow("~/m5"));
						await browser.click(commandRow("~/m5"));
						await browser.settled(commandRow("Use ~/m5/"));
						await browser.click(commandRow("Use ~/m5/"));
						await menuClosed(browser);
					},
					`~/m5 · ${SERVER_NAME}`,
					{ name: "work" },
				);
				await project(() => pickHomeIn(w.page), `~ · ${SERVER_NAME}`, { name: basename(home) });
				// Opening the name, cancelling it at Escape, then browsing to m5: the folder's basename proposes the name,
				// and Private still makes it Private.
				await project(
					async () => {
						await browser.click("[data-things-make-name-open]");
						await browser.wait(`document.activeElement === document.querySelector("[data-things-make-name]")`);
						await browser.escape();
						await browser.wait(`document.querySelector("[data-things-make-name-open]") !== null`);
						await browser.click(FOLDER);
						await browser.settled(commandRow("Browse…"));
						await browser.click(commandRow("Browse…"));
						await browser.wait(`document.querySelector("[data-command-menu] input")?.value === "~/"`);
						await browser.type("[data-command-menu] input", "m5");
						await browser.settled(commandRow("~/m5"));
						await browser.click(commandRow("~/m5"));
						await browser.settled(commandRow("Use ~/m5/"));
						await browser.click(commandRow("Use ~/m5/"));
						await menuClosed(browser);
					},
					`~/m5 · ${SERVER_NAME}`,
					{ name: "m5", privately: true },
				);
				assert.deepEqual(await projectNames(w), ["m5", "work", basename(home)].sort());
				assert.equal(await projectPrivate(w, "m5"), true, "Private at the make still makes the project Private");
				assert.deepEqual(browser.errors, []);
			} finally {
				await w.close();
			}
		});
	}
});

describe("a project's model", { skip: BROWSER_SKIP }, () => {
	it("is sent as shown, also where the nearest defaults are ones the person can't read (desktop)", async () => {
		const w = await pageWorld({ plugins: [THINGS_PROBE], viewport: DESKTOP });
		try {
			const { browser } = w.page;
			// Nested's own defaults start sessions with a model nobody is offered, but this Editor can't read them (a None
			// row on them): the form shows Pi's (none), and a make leaving the model to the server would be refused.
			const nested = await w.workspace("Nested", w.team);
			const defaults = { model: NOT_OFFERED, shared: true, location: null, opensWith: null };
			const unreadable = await w.store((store, ctx) =>
				store.make(
					{
						kind: SessionDefaultsKind.name,
						workspace: nested,
						name: "Managed only",
						by: BY,
						input: { defaults },
					},
					ctx,
				),
			);
			await w.role(w.party, "none", { workspace: nested, thing: unreadable });
			await w.recordFrames();
			await w.probe("add-start", { w: nested, start: "pi.coding.project" });
			await pickHomeIn(w.page);
			await browser.screenshot(join(SHOTS, "project-make-desktop.png"));
			await browser.wait(`document.querySelector("${MAKE}:not([disabled])") !== null`);
			// Team's readable defaults come while the page's read of them is held back: Make waits for what it will show.
			await gateFrames(w.page, "");
			const readable = await w.store((store, ctx) =>
				store.make(
					{
						kind: SessionDefaultsKind.name,
						workspace: w.team,
						name: "Readable",
						by: BY,
						input: { defaults: { ...defaults, model: null } },
					},
					ctx,
				),
			);
			try {
				await eventually(
					() => heldFrames(w.page),
					(frames) => frames.some((frame) => frame.kind === "hold" && frame.params.includes(readable)),
				);
				await browser.wait(`document.querySelector("${MAKE}[disabled]") !== null`);
			} finally {
				await releaseFrames(w.page);
			}
			await browser.wait(`document.querySelector("${MAKE}:not([disabled])") !== null`);
			await browser.click(MAKE);
			await browser.wait(
				`document.querySelector("[data-added]").textContent !== "" || document.querySelector("[data-error-line]") !== null`,
			);
			assert.ok(await w.gone("[data-error-line]"), "made with the model shown (none), not refused for another");
		} finally {
			await w.close();
		}
	});
});
