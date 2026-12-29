// Returning Home Launchpad (`launchpad.tsx`): renders the primary New session CTA, quick Settings link,
// Recent sessions quick-jump list, and Projects quick-jump list using real workspace & session holds.

import assert from "node:assert/strict";
import { it } from "node:test";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { waitFor } from "@testing-library/dom";
import { present, worldPage } from "../../../test/world-page.tsx";
import { Launchpad } from "../launchpad.tsx";

await it("Home Launchpad shows New session CTA, Settings link, Recent sessions, and Projects", async () => {
	const { page, project, session } = await worldPage({ as: "owner", builtIns: ["things"] }, async (tree) => {
		const madeProject = await tree.place("Apollo", tree.pi);
		const madeSession = await tree.place("Ship checklist", madeProject, SessionWorkspace);
		return { project: madeProject, session: madeSession };
	});
	let openedCoding = 0;
	page.render(
		<Launchpad
			onOpenCoding={() => {
				openedCoding += 1;
			}}
			pi={page.pi}
		/>,
	);
	const newSession = await present("[data-home-new-session]");
	assert.equal(newSession.textContent, "New session");
	const settingsLink = await present("[data-home-settings]");
	assert.equal(settingsLink.textContent, "Settings");
	assert.equal(settingsLink.getAttribute("href")?.includes("/settings") === true, true);
	const recentRow = await present(`[data-home-recent-session="${session}"]`);
	assert.match(recentRow.textContent, /Ship checklist/);
	assert.match(recentRow.textContent, /Apollo/);
	const projectRow = await present(`[data-home-project="${project}"]`);
	assert.match(projectRow.textContent, /Apollo/);
	// Without Coding's StartComposer mounted, clicking New session calls onOpenCoding.
	await page.user.click(newSession);
	await waitFor(() => assert.equal(openedCoding, 1));
});
