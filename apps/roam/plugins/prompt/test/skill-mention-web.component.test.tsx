// The skill mention type in the composer in a page of its own (`skill-mention-web.tsx`; `prompt-world.tsx`: the
// session working in `WORK`, holding the project skill `review`; the browser's `skill-mention-web.test.ts`,
// ERNDL-1768): `@` in the session's composer lists it, a pick is a chip of the skill type, sent as its part; on the
// start screen, before any session, `@` lists it too, where new sessions there start. The browser keeps the desktop's pick and send, the sent chip in the transcript.
// roam-test: server plugins/prompt/test/skill-service.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DESKTOP, PHONE, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import { waitFor } from "@testing-library/dom";
import { pick, write } from "../../../test/mentions-page.tsx";
import { present } from "../../../test/world-page.tsx";
import { SkillsKind } from "../contract.ts";
import { SkillsList } from "../skills-list.ts";
import { promptComposer, turned, WORK } from "./prompt-world.tsx";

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

describe("a skill mention", () => {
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
			[{ kind: "mention", type: "pi.prompt.skill", label: "lyrics", subject: { name: "lyrics" } }],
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
