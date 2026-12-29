// A workspace's Settings face's rows (`workspace-settings.tsx`, target §20, the one rule for every row) in a page (`things-page.tsx`: the things probe), at a phone's width: of an override kind only the nearest one
// shows, the one from above with its source until one living here overrides it, live. A kind's things past one as one
// row folding open in place: `workspace-settings.component.test.tsx`. In a browser (`settings-rows.test.ts`): the rows'
// sheets on the real store, and the desktop's run of the override (ERNDL-1768).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Button } from "@earendil-works/elanor-react";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { DocumentKind } from "@earendil-works/pi-roam/v1/markdown-documents";
import { AgentsFilesKind } from "@earendil-works/pi-roam/v1/prompt";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { SettingsIcon } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { ActionRow, ChoiceRow, RowList } from "../rows.tsx";
import { FACE } from "./share-selectors.ts";
import { BY, thingsPage } from "./things-page.tsx";

it("PIF-466: a Settings row has a 44px target on a wide touch screen", async () => {
	const page = await componentPage({ builtIns: ["things"], viewport: { ...DESKTOP, width: 900, phone: true } });
	page.render(
		<RowList>
			<ActionRow Icon={SettingsIcon} label="Configure" onChoose={() => undefined} />
		</RowList>,
	);
	assert.ok(matchMedia("(pointer: coarse)").matches);
	const row = await page.screen.findByRole("button", { name: "Configure" });
	const { width, height } = row.getBoundingClientRect();
	assert.ok(width >= 44 && height >= 44, `Settings row: ${width} × ${height}`);
});

it("PIF-466: a Settings row leaves room for a translated Reset action and its menu", async () => {
	const page = await componentPage({ builtIns: ["things"], viewport: PHONE });
	const name = "A long name for the inherited setting being overridden";
	page.render(
		<RowList>
			<ChoiceRow
				Icon={undefined}
				aside={<Button hierarchy="tertiary">Zurücksetzen</Button>}
				more={{ label: "More options", onChoose: () => undefined }}
				name={name}
				onChoose={() => undefined}
			/>
		</RowList>,
	);
	assert.ok(matchMedia("(pointer: coarse)").matches);
	const row = (await page.screen.findByRole("button", { name })).getBoundingClientRect();
	const reset = page.screen.getByRole("button", { name: "Zurücksetzen" }).getBoundingClientRect();
	const more = page.screen.getByRole("button", { name: "More options" }).getBoundingClientRect();
	assert.ok(reset.width > 48 && reset.height >= 44, "the translated action is wider than an icon");
	assert.ok(row.right <= reset.left && reset.right <= more.left, "all three targets have their own space");
});

describe("a workspace's Settings rows (phone)", () => {
	it("identifies the source of each disabled item with the same name before enabling it", async () => {
		const { page, teamDraft } = await thingsPage({ viewport: PHONE }, async ({ pi, team, things, thing, place }) => {
			const w = await place("Project");
			const draft = async (workspace: WorkspaceId) => {
				const made = await thing(DocumentKind, "Draft", workspace);
				await things.setSwitch({ workspace: w, item: { kind: "thing", thing: made }, shown: false });
				return made;
			};
			await draft(pi);
			return { probe: "settings", w, teamDraft: await draft(team) };
		});
		const open = await waitFor(() => {
			const button = document.querySelector('[data-things-hidden-here="2"] [data-things-hidden-open]');
			assert.ok(button);
			return button;
		});
		await page.user.click(open);
		await waitFor(() => assert.ok(document.querySelector("[data-things-show]")));
		const team = page.screen.getByRole("button", { name: "Reset: Draft (from Team)" });
		const global = page.screen.getByRole("button", { name: "Reset: Draft (from Everywhere)" });
		assert.match(team.closest("li")!.textContent, /from Team/);
		assert.match(global.closest("li")!.textContent, /from Everywhere/);
		await page.user.click(team);
		await waitFor(() =>
			assert.deepEqual(
				page.calls.log.filter(({ method }) => method === "hideThing").map(({ args }) => args),
				[[{ thing: teamDraft, shown: true }]],
			),
		);
	});

	it("only the nearest override shows, with its source until overridden locally (phone)", async () => {
		const { page, w, teamFiles } = await thingsPage({ viewport: PHONE }, async ({ thing, place }) => ({
			probe: "settings",
			w: await place("Project"),
			teamFiles: await thing(AgentsFilesKind, "Team files"),
		}));
		const inherited = `${FACE} [data-things-row="${teamFiles}"]`;
		await waitFor(() =>
			assert.match(
				document.querySelector(inherited)?.textContent ?? "",
				/^Team files \(from Team\)/,
				"Team's, from Team",
			),
		);
		const { name: kind } = AgentsFilesKind;
		const localFiles = await page.things.make({ kind, workspace: w, name: "Local files", input: {}, by: BY });
		const row = `${FACE} [data-things-row="${localFiles}"]`;
		await waitFor(() =>
			assert.match(document.querySelector(row)?.textContent ?? "", /^Local files/, "the local one"),
		);
		assert.match(document.querySelector(row)?.textContent ?? "", /overridden/, "marks the local override");
		assert.ok(document.querySelector(`[data-things-reset="${localFiles}"]`) !== null, "offers Reset on the override");
		assert.ok(document.querySelector(inherited) === null, "the one from above no longer shows");
	});
});
