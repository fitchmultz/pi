// The skills' Settings part at a place (`skills-form.tsx`) on the real server (`prompt-world.tsx`), ten project skills listed where a session
// works: one skill's description changing draws that skill's row alone, though every listing arrives as new
// objects (a row takes its skill's fields); a switch turned with nothing it offers changing draws no row. At each place
// of that world: from a session the skills its agent gets under the switches,
// each its name, description and file, project ones first, then the files left out, listed where the session works;
// at Global This device's home's, a switch turned off taking its skills out; at a project where its defaults start new
// sessions. The part in a browser on the real server: `skills-form.test.ts` (the session's list on a phone).
// roam-test: server plugins/prompt/test/skill-service.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineFacet, PluginInfo, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { DESKTOP, ids, PHONE, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import type { ComponentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { PluginTexts, ThingPart, useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor, within } from "@testing-library/dom";
import { asAgent } from "../../../test/component-world.node.ts";
import { BY, gone, present } from "../../../test/world-page.tsx";
import { useSwitchesInEffect } from "../composer-place.tsx";
import { type SkillsId, SkillsKind } from "../contract.ts";
import { HOME_FOLDER } from "../listed-location.ts";
import { SKILLS_READ, SkillsSettings } from "../skills-form.tsx";
import { BundledSkills, InstalledPluginSkills, SkillsList } from "../skills-list.ts";
import { retitleContributor, shipWorkerOnlySkill, write } from "./prompt-case.node.ts";
import {
	listedAt,
	NO_ROUTE,
	promptPage,
	reads,
	rowLines,
	seeded,
	setsOf,
	thisDevice,
	turned,
	WORK,
} from "./prompt-world.tsx";

/** A skill's file, `name` its folder's; without a description where there is none. */
const skill = (description?: string, more = "") =>
	description === undefined ? "Do it.\n" : `---\ndescription: ${description}\n${more}---\nDo it.\n`;

/** Pi's skills' part as a place's Settings face draws it at `place` (read only below Pi). */
function PartAt({
	place,
	skills,
	pi,
}: {
	readonly place: WorkspaceId;
	readonly skills: SkillsId;
	readonly pi: WorkspaceId;
}) {
	const hold = useThing(SkillsKind, place, skills, SKILLS_READ);
	return hold.kind === "ready" ? (
		<SkillsSettings
			held={hold.held}
			readOnly={place !== pi}
			kept={null}
			route={NO_ROUTE}
			thing={skills}
			workspace={place}
		/>
	) : null;
}

/** Draws the seeded Skills part at `place`. */
async function showAt(page: ComponentPage, place: WorkspaceId) {
	const skills = await seeded(page, SkillsKind);
	page.render(<PartAt pi={page.pi} place={place} skills={skills} />);
	await page.loaded();
}

/** The part drawn at `at` over `files`, all it lists there. */
async function open(
	at: "pi" | "project" | "session",
	files: Readonly<Record<string, string>>,
	viewport: Viewport = DESKTOP,
) {
	const world = await promptPage({ files, viewport });
	const { page, home } = world;
	await showAt(page, world[at]);
	return { ...world, full: (path: string) => `${home}/${path}` };
}

describe("the skills a place's Settings list, on the page", () => {
	/** Ten project skills' files, the first one's description `first`. */
	const ten = (first: string) =>
		Object.fromEntries(
			Array.from({ length: 10 }, (_, n) => [
				`${WORK}/.agents/skills/skill-${n}/SKILL.md`,
				skill(n === 0 ? first : `Skill ${n}`),
			]),
		);

	it("draws only the skill that changed, and no row for a switch that changes nothing shown", async () => {
		const { page, full } = await open("session", ten("Reviews a change"));
		await waitFor(() => assert.equal(document.querySelectorAll("[data-skills-skill]").length, 10));
		page.rendered("SkillRow");
		await write(ten("Reviews a change, line by line"));
		await page.screen.findByText(/line by line/);
		await page.loaded();
		assert.deepEqual(page.rendered("SkillRow"), [full(`${WORK}/.agents/skills/skill-0/SKILL.md`)]);
		page.rendered("Skills");
		await turned(page, SkillsKind, "user", false);
		await waitFor(() => assert.notEqual(page.rendered("Skills").length, 0));
		await page.loaded();
		assert.deepEqual(page.rendered("SkillRow"), [], "the user's switch offers none of them");
	});

	it("keeps skipped files and their sources when no skill can be mentioned", async () => {
		const name = "x".repeat(201);
		const named = `---\nname: ${name}\ndescription: Reviews\n---\nDo it.\n`;
		const entry = `${WORK}/.agents/skills/skill-0/SKILL.md`;
		const duplicate = ".config/pi/skills/review/SKILL.md";
		const { page, full } = await open("session", { [entry]: named, [duplicate]: named });
		await page.screen.findByRole("heading", { name: "Skipped skills" });
		assert.ok(page.screen.queryByText("No skills apply here.") === null);
		assert.deepEqual(
			[...document.querySelectorAll("[data-skills-skipped]")].map((row) => row.textContent),
			[
				`Project skills · ${full(entry)}\nIts name is too long to mention with @.`,
				`Home folder skills · ${full(duplicate)}\nIts name is taken by ${full(entry)}.`,
			],
		);
	});

	it("says which skill the agent gets only when mentioned", async () => {
		await open("session", {
			...ten("Reviews"),
			[`${WORK}/.agents/skills/skill-9/SKILL.md`]: skill("Skill 9", "disable-model-invocation: true\n"),
		});
		await waitFor(() =>
			assert.equal(document.querySelectorAll("[data-skills-skill][data-skills-mention-only]").length, 1),
		);
		assert.match(
			document.querySelector('[data-skills-skill="skill-9"]')?.textContent ?? "",
			/Only when mentioned with @/,
		);
	});
});

/** The working folder's project skill and a file left out, the user's. */
const REVIEW = `${WORK}/.pi/skills/review/SKILL.md`;
const BARE = `${WORK}/.pi/skills/bare/SKILL.md`;
const COMMIT = ".config/pi/skills/commit/SKILL.md";
const FILES = { [REVIEW]: skill("Reviews code."), [BARE]: skill(), [COMMIT]: skill("Writes commits.") };
const GERMAN_TITLES = {
	language: "de",
	builtIns: ["things", "translations"],
	facets: [
		{
			name: "test-skill-titles",
			facet: defineFacet((_host, self) => {
				self.contribute(PluginTexts, [
					{
						locale: "de",
						plugins: {
							"acme.bundled-skills": { title: "Mitgelieferte Werkzeuge" },
							"acme.session-skills": { title: "Sitzungswerkzeuge" },
						},
					},
				]);
			}),
		},
	],
};

describe("plugin skills in Settings", () => {
	it("shows installed plugin skills by plugin title at Global with no filesystem skills", async () => {
		const { page } = await open("pi", {});
		const plugins = within(await page.screen.findByRole("region", { name: "Plugin skills" }));
		const bundled = within(plugins.getByRole("region", { name: "Bundled Skills" }));
		// The catalog can already be visible while the filesystem scan still checks for name conflicts.
		await gone('[data-skills-state="reading"]');
		assert.deepEqual(
			bundled
				.getAllByRole("listitem")
				.map((row) => row.querySelector("[data-skills-plugin-skill]")?.textContent?.split("\n").slice(0, 2)),
			[
				["@lyrics", "Write lyrics."],
				["@guide", "Read the guide."],
				["@review", "Plugin review."],
				["@commit", "Plugin commit."],
				["x".repeat(201), "A long name."],
			],
		);
		assert.ok(
			plugins.queryByRole("region", { name: "Session Tools" }) === null,
			"Global doesn't have a session worker",
		);
		assert.ok(page.screen.queryByText("No skills apply here.") === null);
	});

	it("marks the plugin skill that is only used when mentioned", async () => {
		const { page } = await open("pi", {});
		const plugins = within(await page.screen.findByRole("region", { name: "Plugin skills" }));
		const mentionOnly = await plugins.findByText(/Only when mentioned with @\./);
		assert.equal(
			mentionOnly.closest("[data-skills-plugin-skill]")?.getAttribute("data-skills-plugin-skill"),
			"lyrics",
		);
	});

	it("updates per-skill exposure between Default, Auto, and Mention only for filesystem and plugin skills", async () => {
		const { page } = await open("pi", FILES);
		await present('[data-skills-skill="commit"]');
		const commitControl = within(await present('[data-skills-exposure="commit"]'));
		await page.user.click(commitControl.getByRole("button", { name: "Mention only" }));
		await waitFor(() =>
			assert.ok(document.querySelector('[data-skills-skill="commit"]')?.hasAttribute("data-skills-mention-only")),
		);
		assert.match(
			document.querySelector('[data-skills-skill="commit"]')?.textContent ?? "",
			/Only when mentioned with @\./,
		);

		const lyricsControl = within(await present('[data-skills-exposure="lyrics"]'));
		assert.ok(
			document.querySelector('[data-skills-plugin-skill="lyrics"]')?.hasAttribute("data-skills-mention-only"),
		);
		await page.user.click(lyricsControl.getByRole("button", { name: "Auto" }));
		await waitFor(() =>
			assert.ok(
				!document.querySelector('[data-skills-plugin-skill="lyrics"]')?.hasAttribute("data-skills-mention-only"),
			),
		);
		await page.user.click(lyricsControl.getByRole("button", { name: "Default" }));
		await waitFor(() =>
			assert.ok(
				document.querySelector('[data-skills-plugin-skill="lyrics"]')?.hasAttribute("data-skills-mention-only"),
			),
		);
	});

	it("localizes installed titles without per-plugin holds", async () => {
		const { page, pi } = await promptPage(GERMAN_TITLES);
		await showAt(page, pi);
		const contributor = within(await page.screen.findByRole("region", { name: "Mitgelieferte Werkzeuge" }));
		assert.ok(contributor.getByText(/Read the guide\./).checkVisibility());
		assert.deepEqual(listedAt(page, PluginInfo), []);
	});

	it("shows why a plugin skill cannot be mentioned without offering its name", async () => {
		const name = "x".repeat(201);
		await open("pi", {});
		const row = `[data-skills-plugin-skill="${name}"]`;
		assert.deepEqual(await rowLines(row), [name, "A long name.", "Its name is too long to mention with @."]);
		assert.ok(!(await present(row)).hasAttribute("data-skills-mention-only"));
	});

	it("lists plugin skills for new sessions when a nearer filesystem settings thing applies", async () => {
		const { page, project, home } = await promptPage({ files: FILES }, async ({ project, thing }) => {
			await thing(SkillsKind, "Project skills", project);
			return {};
		});
		const review = '[data-skills-plugin-skill="review"]';
		const skills = await seeded(page, SkillsKind);
		page.frames.gate(SkillsList.name);
		try {
			page.render(<PartAt pi={page.pi} place={project} skills={skills} />);
			assert.ok((await present('[data-skills-state="other"]')).checkVisibility());
			assert.deepEqual(await rowLines(review), ["review", "Plugin review."], "shown while checking the file list");
		} finally {
			page.frames.release();
		}
		await reads(review, `review\nPlugin review.\nIts name is taken by ${home}/${REVIEW}.`);
		const plugins = within(page.screen.getByRole("region", { name: "Plugin skills" }));
		assert.ok(plugins.getByText(/^@guide /).checkVisibility());
		assert.ok(
			document.querySelector("[data-skills-heading]") === null,
			"no filesystem list shown for the other thing",
		);
		assert.ok(page.screen.queryByText("No skills apply here.") === null);
	});

	it("shows the session's plugin skills alongside the status for no machine", async () => {
		const { page, session } = await promptPage();
		await asAgent(sessionOf(session), "moveLocation", { location: null });
		await showAt(page, session);
		assert.ok(page.screen.getByText("This session works on no machine.").checkVisibility());
		const sessionSkill = '[data-skills-plugin-skill="walkthrough"]';
		const mentionOnly = '[data-skills-plugin-skill="lyrics"]';
		assert.deepEqual(await rowLines(sessionSkill), ["walkthrough", "Walk through the session."]);
		assert.deepEqual(await rowLines(mentionOnly), ["lyrics", "Write lyrics."]);
		assert.ok(!(await present(mentionOnly)).hasAttribute("data-skills-mention-only"));
		assert.deepEqual(listedAt(page, SkillsList), [], "no filesystem location to hold");
		assert.ok(page.screen.queryByText("No skills apply here.") === null);
	});

	it("shows plugin skills without confirming mentions when filesystem access is lost", async () => {
		const { page, pi } = await promptPage({ as: "outsider" });
		const skills = await seeded(page, SkillsKind);
		await showAt(page, pi);
		const lyrics = '[data-skills-plugin-skill="lyrics"]';
		await reads(lyrics, "@lyrics\nWrite lyrics.\nOnly when mentioned with @.");

		const party = { kind: "person", person: page.person } as const;
		await page.things.setRole({ workspace: pi, thing: skills, party, role: "viewer", source: BY, by: BY });
		await page.things.setRole({ workspace: pi, party, role: "viewer", source: BY, by: BY });
		assert.ok((await page.screen.findByText("The skills couldn't be read.")).checkVisibility());
		assert.deepEqual(await rowLines(lyrics), ["lyrics", "Write lyrics."]);

		await page.things.unsetRole({ workspace: pi, party });
		assert.ok((await page.screen.findByText("The skills on this machine can't be shown.")).checkVisibility());
		assert.deepEqual(await rowLines(lyrics), ["lyrics", "Write lyrics."]);
	});

	it("does not confirm a plugin mention when a viewer can only read the session folder", async () => {
		const { page, pi, session, home } = await promptPage({ as: "outsider", files: FILES });
		await showAt(page, session);
		const commit = '[data-skills-plugin-skill="commit"]';
		await reads(commit, `commit\nPlugin commit.\nIts name is taken by ${home}/${COMMIT}.`);

		const party = { kind: "person", person: page.person } as const;
		await page.things.setRole({ workspace: pi, party, role: "viewer", source: BY, by: BY });
		await gone('[data-skills-skill="commit"]');
		assert.ok((await present('[data-skills-skill="review"]')).checkVisibility());
		assert.deepEqual(await rowLines(commit), ["commit", "Plugin commit."]);
	});

	it("reports a refused plugin skills read instead of claiming the session has no skills", async () => {
		const { page, session } = await promptPage();
		page.calls.refuseHolds(BundledSkills, "the worker's plugin skills are unavailable");
		await showAt(page, session);
		assert.ok(page.screen.getByText("The plugin skills couldn't be read.").checkVisibility());
		assert.ok(page.screen.queryByText("No skills apply here.") === null);
	});

	it("shows the manifest title of a worker contributor missing from server discovery", async () => {
		await shipWorkerOnlySkill();
		const { page, session } = await promptPage();
		await showAt(page, session);
		const skills = within(page.screen.getByRole("region", { name: "Plugin skills" }));
		await present('[data-skills-plugin-skill="field-guide"]');
		const contributor = within(await skills.findByRole("region", { name: "Worker-Only Tools" }));
		assert.ok(contributor.getByText("Open the field guide.", { exact: false }).checkVisibility());
	});

	it("shows worker skills before the installed titles arrive, then localizes matching titles", async () => {
		const { page, session } = await promptPage({
			...GERMAN_TITLES,
			builtIns: [...GERMAN_TITLES.builtIns, "preferences", "transcript", "mentions", "prompt"],
		});
		const skills = await seeded(page, SkillsKind);
		page.frames.gate(InstalledPluginSkills.name);
		let walkthrough: HTMLElement;
		try {
			page.render(<ThingPart part="Settings" readOnly thing={skills} workspace={session} />);
			await waitFor(() =>
				assert.ok(
					page.frames
						.held()
						.some((frame) => frame.kind === "hold" && frame.contract === InstalledPluginSkills.name),
					"the installed-title hold is pending",
				),
			);
			const sessionTools = within(await page.screen.findByRole("region", { name: "Session Tools" }));
			walkthrough = sessionTools.getByText(/Walk through the session\./);
			assert.ok(walkthrough.checkVisibility());
			const bundled = within(page.screen.getByRole("region", { name: "Bundled Skills" }));
			assert.ok(bundled.getByText(/Read the guide\./).checkVisibility());
		} finally {
			page.frames.release();
		}
		const translated = await page.screen.findByRole("region", { name: "Sitzungswerkzeuge" });
		assert.ok(translated.contains(walkthrough) && walkthrough.checkVisibility());
		assert.ok((await page.screen.findByRole("region", { name: "Mitgelieferte Werkzeuge" })).checkVisibility());
		assert.deepEqual(listedAt(page, PluginInfo), [], "no per-plugin title holds");
		assert.equal(listedAt(page, InstalledPluginSkills).length, 1, "one server hold for all worker titles");
	});

	it("keeps the loaded worker's title when discovery applies a different one", async () => {
		const name = ids.plugin("acme.session-skills");
		const { page, session } = await promptPage(GERMAN_TITLES);
		await showAt(page, session);
		const translated = await page.screen.findByRole("region", { name: "Sitzungswerkzeuge" });
		const walkthrough = within(translated).getByText(/Walk through the session\./);
		await retitleContributor(name, "Installed Session Tools");
		const original = await page.screen.findByRole("region", { name: "Session Tools" });
		assert.ok(original.contains(walkthrough), "the existing skill row keeps the loaded worker's title");
		assert.ok(page.screen.getByRole("region", { name: "Mitgelieferte Werkzeuge" }).checkVisibility());
	});
});

// The browser's `skills-form.test.ts` keeps the session's list on a phone.
describe("the skills a place's Settings list, at each place", () => {
	const heading = async () => (await present("[data-skills-heading]")).textContent;

	it("lists the session's filesystem, skipped, and plugin skills separately (desktop)", async () => {
		const { page, session, work, full } = await open("session", FILES);
		assert.deepEqual(await rowLines('[data-skills-skill="review"]'), [
			"@review · Project skills",
			"Reviews code.",
			full(REVIEW),
		]);
		assert.deepEqual(await rowLines('[data-skills-skill="commit"]'), [
			"@commit · Home folder skills",
			"Writes commits.",
			full(COMMIT),
		]);
		assert.equal(await heading(), "Skills for this session");
		assert.deepEqual(
			page.screen.getAllByRole("heading", { level: 3 }).map((item) => item.textContent),
			["Skills for this session", "Skipped skills", "Plugin skills"],
		);
		assert.ok(page.screen.getAllByRole("switch").every((row) => row.hasAttribute("data-disabled")));
		assert.deepEqual(await rowLines(`[data-skills-skipped="${full(BARE)}"]`), [
			`Project skills · ${full(BARE)}`,
			"No description.",
		]);
		assert.deepEqual(
			[...document.querySelectorAll<HTMLElement>("[data-skills-skill]")].map((row) => row.dataset.skillsSkill),
			["review", "commit"],
			"project skills first",
		);
		assert.deepEqual(
			listedAt(page, SkillsList),
			[{ workspace: session, machine: await thisDevice(page), folder: work }],
			"where the session works",
		);
		const plugins = within(page.screen.getByRole("region", { name: "Plugin skills" }));
		const bundled = within(await plugins.findByRole("region", { name: "Bundled Skills" }));
		assert.ok(bundled.getByText(/^@guide /).checkVisibility());
		assert.deepEqual(await rowLines('[data-skills-plugin-skill="review"]'), [
			"review",
			"Plugin review.",
			`Its name is taken by ${full(REVIEW)}.`,
		]);
		assert.deepEqual(await rowLines('[data-skills-plugin-skill="commit"]'), [
			"commit",
			"Plugin commit.",
			`Its name is taken by ${full(COMMIT)}.`,
		]);
		const worker = within(await plugins.findByRole("region", { name: "Session Tools" }));
		assert.ok(worker.getByText(/^@walkthrough /).checkVisibility());
	});

	for (const viewport of [DESKTOP, PHONE]) {
		const form = viewport.phone ? "phone" : "desktop";

		it(`at Global, lists the home's skills and takes the user's out once their switch is turned off (${form})`, async () => {
			const { page, pi } = await open("pi", FILES, viewport);
			await present('[data-skills-skill="commit"]');
			assert.equal(await heading(), "Skills for new sessions");
			assert.deepEqual(
				listedAt(page, SkillsList),
				[{ workspace: pi, machine: await thisDevice(page), folder: HOME_FOLDER }],
				"This device's home",
			);
			await page.user.click(await present('[data-skills-switch="user"]'));
			await gone('[data-skills-skill="commit"]');
			assert.deepEqual(setsOf(page), [{ user: false }], "the user's switch turned off");
			await gone("[data-skills-switch][data-disabled]");
			await page.user.click(await present('[data-skills-switch="project"]'));
			await page.loaded();
			assert.deepEqual(setsOf(page), [{ user: false }, { project: false }]);
			const plugins = within(page.screen.getByRole("region", { name: "Plugin skills" }));
			assert.ok(plugins.getByText(/^@commit /).checkVisibility());
			assert.ok(page.screen.queryByText("No skills apply here.") === null);
			assert.ok(!document.querySelector("[data-error-line]"));
		});

		it(`lists what new sessions get at a project, where its defaults start them (${form})`, async () => {
			const { page, project, work } = await open("project", FILES, viewport);
			await present('[data-skills-skill="review"]');
			assert.equal(await heading(), "Skills for new sessions");
			assert.deepEqual(
				listedAt(page, SkillsList),
				[{ workspace: project, machine: await thisDevice(page), folder: work }],
				"where its defaults start",
			);
		});
	}
});

describe("the switches in effect, for the @ and / sources", () => {
	/** What `useSwitchesInEffect` answers, as text. */
	function Probe({ pi }: { readonly pi: WorkspaceId }) {
		const state = useSwitchesInEffect(pi, SkillsKind);
		return <p data-probe={state.kind}>{state.kind === "failed" ? state.error : ""}</p>;
	}

	it("say a switch that can't be read, so a source ends with why instead of searching for good", async () => {
		const { page, pi } = await promptPage();
		page.calls.refuseHolds(SkillsKind.contract, "the switch can't be read");
		page.render(<Probe pi={pi} />);
		await waitFor(() => assert.equal(document.querySelector<HTMLElement>("[data-probe]")?.dataset.probe, "failed"));
		assert.ok((document.querySelector("[data-probe]")?.textContent ?? "") !== "", "with its words");
	});
});
