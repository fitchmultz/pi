// Show me around under a new session's composer (`ShowAroundPart`, `show-around.tsx`) in the coding app's start
// composer placed at Pi and at a project (`test/coding-page.tsx`, `test/plugins/coding-start-probe`): the chip links to
// the coding track on a new Pi; an existing project or session below Pi takes it away from Pi's composer, a project's
// new-session composer has none, making the first session while the start screen shows takes it away, and archiving
// the only session keeps it away; the row under the composer takes no room when it draws nothing. Desktop and phone.

import assert from "node:assert/strict";
import { it } from "node:test";
import { sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, PHONE, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import { homePath } from "@earendil-works/pi-roam/v1/web";
import { codingPage } from "../../../test/coding-page.tsx";
import startProbe from "../../../test/plugins/coding-start-probe/web.tsx";
import { present } from "../../../test/world-page.tsx";
import { OnboardingApp } from "../contract.ts";

const START = "[data-coding-start-composer]";
const CHIP = `${START} [data-onboarding-show-around='coding']`;
const BELOW = "[data-composer-below]";
const BUILT_INS = ["home", "onboarding"] as const;
const PROBE = [{ name: "coding-start-probe", facet: startProbe }] as const;

/** The coding app's start composer, placed by the probe app at the last workspace of `path`. */
const startAt = (path: readonly WorkspaceId[]) => `/w/${path.join("/")}?app=roam-coding-start-probe.app`;

/** A fresh Pi with no workspaces below it, at the coding app's start screen. */
function newPi(viewport: Viewport) {
	return codingPage(
		{ viewport, conversations: true, builtIns: BUILT_INS, facets: PROBE },
		async ({ pi, p3, loose, things }) => {
			await things.removeWorkspace({ workspace: p3 });
			await things.removeWorkspace({ workspace: loose });
			return { address: startAt([pi]) };
		},
	);
}

/** No Show me around chip, and the row under the composer is hidden. */
function absentChip(): void {
	assert.ok(document.querySelector("[data-onboarding-show-around]") === null, "no chip");
	const below = document.querySelector<HTMLElement>(BELOW);
	assert.ok(below !== null, "the composer's below slot is registered");
	assert.equal(getComputedStyle(below).display, "none", "the empty row takes no room");
}

for (const viewport of [PHONE, DESKTOP]) {
	const form = viewport.phone ? "phone" : "desktop";

	await it(`offers Show me around under a new Pi's start composer, linking to the coding track (${form})`, async () => {
		const { page, pi } = await newPi(viewport);
		await present(CHIP);
		await page.loaded();
		const shown = await present(CHIP);
		assert.match(shown.textContent, /Show me around/);
		assert.equal(shown.tagName, "A");
		assert.equal(shown.getAttribute("href"), homePath(["coding"], OnboardingApp));
		assert.ok(shown.closest(BELOW) !== null, "in the row under the composer");
		assert.ok(shown.closest(`[data-coding-start-composer='${pi}']`) !== null, "under Pi's start composer");
		assert.notEqual(getComputedStyle(await present(BELOW)).display, "none", "the row shows");
	});

	await it(`draws nothing under a returning Pi's start composer with an existing project and sessions (${form})`, async () => {
		const { page } = await codingPage(
			{ viewport, conversations: true, builtIns: BUILT_INS, facets: PROBE },
			(world) => ({ address: startAt([world.pi]) }),
		);
		await present(`${START} [data-message]`);
		await page.loaded();
		absentChip();
	});

	await it(`draws nothing under an existing project's new-session composer (${form})`, async () => {
		const { page, p3 } = await codingPage(
			{ viewport, conversations: true, builtIns: BUILT_INS, facets: PROBE },
			(world) => ({ address: startAt([world.pi, world.p3]) }),
		);
		await present(`[data-coding-start-composer='${p3}'] [data-message]`);
		await page.loaded();
		absentChip();
	});

	await it(`takes Show me around away when the first session is made while a new Pi's start screen shows (${form})`, async () => {
		const { page, pi } = await newPi(viewport);
		await present(CHIP);
		await page.loaded();
		await page.things.makeWorkspace({
			workspace: pi,
			kind: SessionWorkspace.name,
			name: "Loose ends",
			input: {},
			by: { kind: "person", person: page.person },
		});
		await page.loaded();
		absentChip();
	});

	await it(`keeps Show me around away while the only session is archived or restored (${form})`, async () => {
		const { page, pi } = await newPi(viewport);
		await present(CHIP);
		await page.loaded();
		const session = sessionOf(
			await page.things.makeWorkspace({
				workspace: pi,
				kind: SessionWorkspace.name,
				name: "Only session",
				input: {},
				by: { kind: "person", person: page.person },
			}),
		);
		await page.loaded();
		absentChip();
		await page.things.setArchived({ workspace: session, parent: pi, archived: true });
		await page.loaded();
		absentChip();
		await page.things.setArchived({ workspace: session, parent: pi, archived: false });
		await page.loaded();
		absentChip();
	});
}
