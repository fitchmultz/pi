// The project form's Private row (`project-make.tsx`, `PrivateChoice`): a sole owner of a single-person Pi keeps the
// choice without the hint saying whom Private keeps out; non-owners, an unknown people list and a multi-person Pi keep
// the hint and the choice. Never changes what Private means.

import assert from "node:assert/strict";
import { it } from "node:test";
import { AllPeople, Me } from "@earendil-works/pi-roam/v1";
import type { ComponentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { present, worldPage } from "../../../test/world-page.tsx";
import { ProjectMake } from "../project-make.tsx";

const BUILT_INS = [
	"things",
	"sessions",
	"providers",
	"preferences",
	"coding",
	"commands",
	"transcript",
	"mentions",
	"layout",
] as const;

const CHECKBOX = '[data-things-private-choice][role="checkbox"]';

/** The hint under Private as shown through its checked control's description, or `null` where none is shown. */
function hintShown(): string | null {
	const box = document.querySelector(CHECKBOX);
	const id = box?.getAttribute("aria-describedby");
	return id === null || id === undefined ? null : (document.getElementById(id)?.textContent ?? null);
}

/** Draws `ProjectMake` on `page.team` and waits until what it reads has landed and drawn. */
async function drawn(page: ComponentPage): Promise<void> {
	page.render(<ProjectMake blocked={false} onState={() => {}} workspace={page.team} />);
	await page.loaded();
	await present(CHECKBOX);
}

/** Presses the Private checkbox and waits until it is checked. */
async function togglesPrivate(page: ComponentPage): Promise<void> {
	const box = await present(CHECKBOX);
	assert.notEqual(box.getAttribute("aria-disabled"), "true", "Private is offered");
	await page.user.click(box);
	await waitFor(() => assert.equal(document.querySelector(CHECKBOX)?.getAttribute("aria-checked"), "true"));
}

/** Whether the page sent an All people hold, sent or held back by the gate. */
function askedAllPeople(page: ComponentPage): boolean {
	return (
		page.frames.holds().some(({ contract }) => contract === AllPeople.name) ||
		page.frames.held().some((frame) => frame.kind === "hold" && frame.contract === AllPeople.name)
	);
}

await it("a sole owner's Pi: Private keeps its choice without the hint", async () => {
	const { page } = await worldPage({ as: "owner", builtIns: [...BUILT_INS] }, async () => ({}));
	await drawn(page);
	assert.equal(askedAllPeople(page), true, "the owner asks All people");
	await waitFor(() => assert.equal(hintShown(), null));
	assert.equal(
		document.querySelector("[data-coding-project-make]")?.textContent.includes("Only you, Admins"),
		false,
		"no explanatory line",
	);
	await togglesPrivate(page);
});

await it("a multi-person Pi: Private keeps the hint and the choice", async () => {
	const { page } = await worldPage({ as: "owner", builtIns: [...BUILT_INS] }, async (at) => {
		await at.someone("Kim");
		return {};
	});
	await drawn(page);
	assert.equal(hintShown(), "Only you, Admins, and people you add here can see it.");
	await togglesPrivate(page);
});

await it("a non-owner: Private keeps the hint and choice without asking All people", async () => {
	const { page } = await worldPage({ as: "editor", builtIns: [...BUILT_INS] }, async () => ({}));
	await drawn(page);
	assert.equal(askedAllPeople(page), false, "All people, an owner's list, is not asked");
	assert.equal(hintShown(), "Only you, Admins, and people you add here can see it.");
	await togglesPrivate(page);
	assert.deepEqual(page.errors, []);
});

await it("an owner whose people list failed: Private keeps the hint and the choice", async () => {
	const { page } = await worldPage({ as: "owner", builtIns: [...BUILT_INS] }, async () => ({}));
	page.calls.refuseHolds(AllPeople, "Could not read people.");
	page.render(<ProjectMake blocked={false} onState={() => {}} workspace={page.team} />);
	await page.loaded();
	await present(CHECKBOX);
	assert.equal(hintShown(), "Only you, Admins, and people you add here can see it.");
	await togglesPrivate(page);
});

await it("an owner while the people list loads: Private keeps the hint until it is known to be one person", async () => {
	const { page } = await worldPage({ as: "owner", builtIns: [...BUILT_INS] }, async () => ({}));
	page.frames.gate(AllPeople.name);
	page.render(<ProjectMake blocked={false} onState={() => {}} workspace={page.team} />);
	await waitFor(() =>
		assert.ok(
			page.frames.held().some((frame) => frame.kind === "hold" && frame.contract === AllPeople.name),
			"All people is asked while the owner waits for its rows",
		),
	);
	await present(CHECKBOX);
	assert.equal(hintShown(), "Only you, Admins, and people you add here can see it.");
	await togglesPrivate(page);
	page.frames.release();
	await page.loaded();
	await waitFor(() => assert.equal(hintShown(), null));
});

await it("an owner while the reader is unknown: Private keeps the hint and does not ask All people yet", async () => {
	const { page } = await worldPage({ as: "owner", builtIns: [...BUILT_INS] }, async () => ({}));
	page.frames.gate(Me.name);
	page.render(<ProjectMake blocked={false} onState={() => {}} workspace={page.team} />);
	await present(CHECKBOX);
	assert.equal(askedAllPeople(page), false, "All people waits for the reader to be known as an owner");
	assert.equal(hintShown(), "Only you, Admins, and people you add here can see it.");
	await togglesPrivate(page);
	page.frames.release();
	await page.loaded();
	await waitFor(() => assert.equal(hintShown(), null));
});
