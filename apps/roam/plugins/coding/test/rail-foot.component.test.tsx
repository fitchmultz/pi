// The rail's foot (`rail-foot.tsx`) in a page of its own, with the chrome's page facet and the coding app drawing the
// address (so ⚙ opens Settings in it, as the page's view host does): only Settings and the stable sidebar disclosure,
// the drawer's with no disclosure; ⚙ for a reader present at Pi, opening Pi's Settings face in the app in one
// push, from an open sheet (the phone's drawer) a replace of the sheet's entry, pressed while open, closing on the next
// press; none for a reader inert at Pi. In the whole app and redesigned:
// `rail-foot-app.test.tsx`; the phone's real drawer: `rail-foot.test.ts`; the real collapse control:
// `app-frame.component.test.tsx`.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Sidebar } from "@earendil-works/elanor-react";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { DESKTOP, PHONE, targetPath, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import { type ComponentPage, closePage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { redirect, useSheet } from "@earendil-works/pi-roam/v1/web";
import { useRoute } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor } from "@testing-library/dom";
import { homeFolder } from "../../../test/component-world.node.ts";
import { codingRoute, SETTINGS as SETTINGS_ROUTE } from "../app-route.ts";
import { CodingApp, Project } from "../contract.ts";
import { RailFoot, type RailFootProps } from "../rail-foot.tsx";

/** Pi, the case's addresses at it. */
let pi: WorkspaceId;
let SETTINGS = "";
let START = "";
const APP = { kind: "app", app: CodingApp } as const;

/** The coding app's piece showing the focus's Settings face. */
const SETTINGS_PIECE = codingRoute.format(SETTINGS_ROUTE);

/** The expanded sidebar's frame. */
const SIDEBAR: RailFootProps["frame"] = { kind: "sidebar", collapsed: false };

/** As in the app, give the foot Close only when Global settings is open. */
function Foot({ frame = SIDEBAR }: { readonly frame?: RailFootProps["frame"] }) {
	const route = useRoute();
	const open = route.kind === "target" && route.target.workspace === pi && route.piece[0] === SETTINGS_PIECE[0];
	const foot = (
		<RailFoot closeGlobal={open ? () => redirect(START) : undefined} frame={frame} show={() => {}} shown="none" />
	);
	return frame.kind === "sidebar" ? <Sidebar.Root collapsed={frame.collapsed}>{foot}</Sidebar.Root> : foot;
}

/** The foot in a sheet, as the phone's drawer holds it: open at once. */
function Drawer() {
	const sheet = useSheet();
	return (
		<>
			<button type="button" onClick={() => sheet.open("drawer")}>
				Drawer
			</button>
			{sheet.isOpen("drawer") ? <Foot frame={{ kind: "drawer", close: sheet.close }} /> : null}
		</>
	);
}

/** The page at Pi in the coding app, as its owner, or as an Editor of p3 alone, whom Pi shows on the way there. */
function opened(viewport: Viewport, who: "owner" | "outsider" = "owner"): Promise<ComponentPage> {
	return componentPage({
		as: who,
		builtIns: ["chrome", "coding", "preferences", "things"],
		viewport,
		address: async (world, things) => {
			pi = world.pi;
			const by = { kind: "plugin", plugin: "test.maker" } as never;
			const p3 = await things.makeWorkspace({
				kind: Project.name,
				workspace: pi,
				name: "p3",
				input: { folder: await homeFolder("p3") },
				by,
			});
			if (who === "outsider")
				await things.setRole({
					workspace: p3,
					party: { kind: "person", person: world.person },
					role: "editor",
					source: by,
					by,
				});
			SETTINGS = targetPath([pi], { kind: "workspace", workspace: pi }, APP, SETTINGS_PIECE);
			START = targetPath([pi], { kind: "workspace", workspace: pi }, APP);
			return START;
		},
	});
}

/** ⚙, once drawn; its pressed state as `data-coding-pi-settings`. */
function gear(): HTMLElement | null {
	return document.querySelector("[data-coding-rail-foot] [data-coding-pi-settings]");
}

/** The foot's controls in order. */
function controls(): string[] {
	return [...document.querySelectorAll<HTMLElement>("[data-coding-rail-foot] > button")].map((e) =>
		e.dataset.codingRailCollapse !== undefined
			? "collapse"
			: e.dataset.codingPiSettings !== undefined
				? "⚙"
				: e.outerHTML.slice(0, 60),
	);
}

describe("the rail's foot", () => {
	let page: ComponentPage | undefined;
	afterEach(() => closePage());
	it("shows only Settings and Collapse in the expanded sidebar (desktop)", async () => {
		page = await opened(DESKTOP);
		page.render(<Foot />);
		await waitFor(() => assert.ok(gear() !== null, "⚙ drawn"));
		assert.deepEqual(controls(), ["⚙", "collapse"]);
		assert.ok(document.querySelector("[data-coding-rail-foot] a") === null, "no links in the foot");
		assert.ok(document.querySelector("[data-account]") === null, "no account: the title bar has it");
		assert.deepEqual(page.errors, []);
	});

	it("toggles Global settings without leaving a second start entry (desktop)", async () => {
		page = await opened(DESKTOP);
		page.render(<Foot />);
		await waitFor(() => assert.equal(gear()?.dataset.codingPiSettings, "off"));
		const before = page.moves.length;
		await page.user.click(gear()!);
		assert.deepEqual(page.moves.slice(before), [{ kind: "push", to: SETTINGS }], "Pi's Settings in one push");
		await waitFor(() => assert.equal(gear()?.dataset.codingPiSettings, "on"));
		await page.user.click(gear()!);
		// Replacing with the address below returns to that entry, so Back won't repeat the start.
		assert.deepEqual(page.moves.slice(before + 1), [
			{ kind: "replace", to: START },
			{ kind: "traverse", to: START },
		]);
		await waitFor(() => assert.equal(gear()?.getAttribute("aria-pressed"), "false"));
		assert.deepEqual(page.errors, []);
	});

	it("has no collapse control and no account in the drawer; ⚙ from it takes the drawer's entry (phone)", async () => {
		page = await opened(PHONE);
		page.render(<Drawer />);
		const start = navigation.currentEntry!.index;
		await page.user.click(await page.screen.findByText("Drawer"));
		await waitFor(() => assert.ok(gear() !== null, "the foot drawn in the drawer"));
		assert.equal(navigation.currentEntry!.index, start + 1, "the drawer is one entry");
		assert.deepEqual(controls(), ["⚙"]);
		assert.ok(document.querySelector("[data-account]") === null, "no account");
		const before = page.moves.length;
		await page.user.click(gear()!);
		assert.deepEqual(page.moves.slice(before), [{ kind: "replace", to: SETTINGS }], "the drawer's entry taken");
		assert.equal(navigation.currentEntry!.index, start + 1);
		assert.deepEqual(page.errors, []);
	});

	it("has no ⚙ for a reader inert at Pi (desktop)", async () => {
		page = await opened(DESKTOP, "outsider");
		page.render(<Foot />);
		await waitFor(() => assert.deepEqual(controls(), ["collapse"]));
		assert.deepEqual(page.errors, []);
	});

	it("keeps only ⚙ and Expand in the collapsed sidebar's foot (desktop)", async () => {
		page = await opened(DESKTOP);
		page.render(<Foot frame={{ kind: "sidebar", collapsed: true }} />);
		await waitFor(() => assert.ok(gear() !== null, "⚙ drawn"));
		assert.deepEqual(controls(), ["⚙", "collapse"]);
		assert.deepEqual(page.errors, []);
	});
});
