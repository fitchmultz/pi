// Swarm report tiles use the transcript figures' number formats, including after the reader changes locale.

import { it } from "node:test";
import { sessionOf } from "@earendil-works/pi-roam/v1";
import { inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { worldPage } from "../../../test/world-page.tsx";
import { SwarmReportsRowView } from "../rows/swarm-row.tsx";
import { TranscriptContext } from "../transcript-context.ts";
import { rowContext, rowEntry } from "./transcript-page.tsx";

await it("formats report tokens and sub-cent USD in the reader's locale", async () => {
	const { page, session } = await worldPage({ builtIns: ["things", "translations"] }, async (world) => ({
		session: sessionOf(await world.place("Review", world.team, SessionWorkspace)),
	}));
	const entries: EntryRecord[] = [];
	for (const [index, name] of ["reviewer", "scout"].entries()) {
		const id = index + 1;
		const draft = inputDraft(
			{ kind: "subagent", conversation: ids.conversation(String(id)), name, outcome: "answered" },
			"Done",
			[],
			{ kind: "probe.report", data: { usage: { totalTokens: 12_345, cost: { total: 0.00041 } } } },
		);
		entries.push({ ...rowEntry(id, draft.entry.kind, draft.content), data: draft.entry.data });
	}
	page.render(
		<TranscriptContext value={rowContext({ session })}>
			<SwarmReportsRowView entries={entries} />
		</TranscriptContext>,
	);
	await page.loaded();
	await page.user.click(page.screen.getByRole("button", { name: /Swarm/ }));
	await page.screen.findAllByText(/12\.3K tok · \$0\.00041/);
	page.setLanguage("de");
	await page.screen.findAllByText(/12,3 Tsd\. tok · 0,00041 \$/);
});
