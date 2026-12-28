// The skill mention type in the composer in a page of its own (`skill-mention-web.tsx`; `prompt-world.tsx`: the
// session working in `WORK`, holding the project skill `review`; the browser's `skill-mention-web.test.ts`,
// ERNDL-1768): `@` in the session's composer lists it, a pick is a chip of the skill type, sent as its part; on the
// start screen, before any session, `@` lists it too, where new sessions there start. The browser keeps the desktop's pick and send, the sent chip in the transcript.
// roam-test: server plugins/prompt/test/skill-service.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sessionOf } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { DESKTOP, ids, PHONE, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import type { Found } from "@earendil-works/pi-roam/v1/web/mentions";
import { waitFor } from "@testing-library/dom";
import { pick, write } from "../../../test/mentions-page.tsx";
import { present } from "../../../test/world-page.tsx";
import { SkillsKind } from "../contract.ts";
import type { SkillSubject } from "../skill-mention.ts";
import { ListedSkills } from "../skill-mention-web.tsx";
import { BundledSkills, SkillsList } from "../skills-list.ts";
import { promptComposer, promptPage, thisDevice, turned, WORK } from "./prompt-world.tsx";

/** The project skill's file, where the session works. */
const FILES = {
	[`${WORK}/.pi/skills/review/SKILL.md`]: "---\nname: review\ndescription: Reviews code.\n---\nReview it.\n",
};

/** Opens the composer `at` at `viewport` over it. */
const open = (viewport: Viewport, at: "session" | "start") => promptComposer({ viewport, at, files: FILES });

/** Waits until the field holds a chip of the skill type. */
const chipped = () =>
	waitFor(() =>
		assert.equal(
			document.querySelector('[data-message] [data-mention-type="pi.prompt.skill"]')?.textContent,
			"@review",
		),
	);

/** Observe the source's own reports, including `done` and machine failures the menu only shows on empty queries. */
async function reports() {
	const { page, session, work } = await promptPage({ files: FILES });
	const at = { kind: "at", machine: ids.thing(await thisDevice(page), Machine), folder: work } as const;
	const found: Found<SkillSubject>[] = [];
	const report = (result: Found<SkillSubject>) => {
		found.push(result);
	};
	const render = (place: "start" | "session") => {
		const where = place === "start" ? { workspace: session } : { workspace: session, session: sessionOf(session) };
		page.render(<ListedSkills where={where} scope={{ workspace: session }} at={at} report={report} query="" />);
	};
	return { page, found, render };
}

describe("a skill mention", () => {
	it("keeps looking for plugin skills when the filesystem is already warm", async () => {
		const { page, found, render } = await reports();
		const projectListed = () => assert.ok(found.at(-1)?.items.some(({ hint }) => hint === "Reviews code."));
		render("start");
		await waitFor(projectListed);
		found.length = 0;
		page.frames.gate(BundledSkills.name);
		try {
			render("session");
			await waitFor(projectListed);
			assert.equal(found.at(-1)?.done, false);
		} finally {
			page.frames.release();
		}
		await waitFor(() => assert.ok(found.at(-1)?.items.some(({ label }) => label === "lyrics")));
		assert.equal(found.at(-1)?.done, true);
	});

	it("keeps a filesystem failure visible while plugin skills load and after they arrive", async () => {
		const { page, found, render } = await reports();
		page.calls.refuseHolds(SkillsList, "machine offline");
		page.frames.gate(BundledSkills.name);
		try {
			render("session");
			await waitFor(() => assert.ok(found.at(-1)?.error));
			assert.equal(found.at(-1)?.done, false);
			assert.deepEqual(found.at(-1)?.items, []);
		} finally {
			page.frames.release();
		}
		await waitFor(() => assert.ok(found.at(-1)?.items.some(({ label }) => label === "lyrics")));
		assert.equal(found.at(-1)?.done, true);
		assert.ok(found.at(-1)?.error);
	});

	it("binds a plugin suggestion picked before a same-name project skill arrives", async () => {
		const { page, sent } = await open(DESKTOP, "session");
		page.frames.gate(SkillsList.name);
		try {
			await write(page, "use @revi");
			await pick(page, "review");
			await chipped();
		} finally {
			page.frames.release();
		}
		await page.user.click(await present("[data-composer-send]"));
		await waitFor(() => assert.equal(sent.length, 1));
		assert.deepEqual(
			sent[0]?.filter((part) => typeof part !== "string").map(({ subject }) => subject),
			[{ name: "review", source: "plugin" }],
		);
	});

	it("offers manual plugin skills in the first message before a session exists", async () => {
		const { page } = await open(DESKTOP, "start");
		await write(page, "use @lyri");
		await pick(page, "lyrics");
		await waitFor(() =>
			assert.equal(
				document.querySelector('[data-message] [data-mention-type="pi.prompt.skill"]')?.textContent,
				"@lyrics",
			),
		);
	});

	it("offers the worker's skills, including manual ones, behind enabled project and home skills", async () => {
		const { page, sent } = await promptComposer({
			viewport: DESKTOP,
			files: { ...FILES, ".config/pi/skills/commit/SKILL.md": "---\ndescription: Home commit.\n---\n" },
		});
		page.frames.gate(SkillsList.name);
		await write(page, "use @");
		const hint = (name: string, description: string) => {
			const rows = document.querySelectorAll(`[data-suggestions]:not([data-stale]) [data-suggestion="${name}"]`);
			assert.equal(rows.length, 1, `one ${name} suggestion`);
			assert.ok(rows[0]?.textContent?.includes(description), `expected ${description}`);
		};
		try {
			await waitFor(() => {
				assert.ok(page.frames.held().some((frame) => frame.kind === "hold" && frame.contract === SkillsList.name));
				hint("lyrics", "Write lyrics.");
				hint("review", "Plugin review.");
			});
		} finally {
			page.frames.release();
		}
		await waitFor(() => {
			hint("lyrics", "Write lyrics.");
			hint("guide", "Read the guide.");
			hint("review", "Reviews code.");
			hint("commit", "Home commit.");
		});
		await turned(page, SkillsKind, "project", false);
		await turned(page, SkillsKind, "user", false);
		await waitFor(() => {
			hint("review", "Plugin review.");
			hint("commit", "Plugin commit.");
		});
		await write(page, "lyri");
		await pick(page, "lyrics");
		await page.user.click(await present("[data-composer-send]"));
		await waitFor(() => assert.equal(sent.length, 1));
		assert.deepEqual(
			sent[0]?.filter((part) => typeof part !== "string"),
			[{ kind: "mention", type: "pi.prompt.skill", label: "lyrics", subject: { name: "lyrics", source: "plugin" } }],
		);
	});

	// The desktop's run stays in the browser: the sent chip in the transcript.
	it("is picked from the skills where the session works, and sent as a chip (phone)", async () => {
		const { page, sent } = await open(PHONE, "session");
		await write(page, "use @revi");
		await pick(page, "review");
		await chipped();
		await page.user.click(await present("[data-composer-send]"));
		await waitFor(() => assert.equal(sent.length, 1, "sent"));
		assert.deepEqual(
			sent[0]!.flatMap((part) => (typeof part === "string" ? [] : [{ type: part.type, label: part.label }])),
			[{ type: "pi.prompt.skill", label: "review" }],
			"the skill sent as its mention",
		);
	});

	for (const viewport of [DESKTOP, PHONE])
		it(`is listed on the start screen, before any session, where the session would work (${viewport.phone ? "phone" : "desktop"})`, async () => {
			const { page } = await open(viewport, "start");
			await write(page, "use @revi");
			await pick(page, "review");
			await chipped();
		});
});
