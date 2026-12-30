// Swarm report tiles format figures in the reader's locale, omit redundant "Done" labels on completed tiles while
// keeping explicit non-done labels, deduplicate the preview header, and scroll the selected preview into view.

import assert from "node:assert/strict";
import { it } from "node:test";
import { sessionOf } from "@earendil-works/pi-roam/v1";
import { inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { componentOf, type EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { worldPage } from "../../../test/world-page.tsx";
import { OpenConversationProvider, SenderLine } from "../contract.web.ts";
import { MessageSenderLine } from "../message-sender.tsx";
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

await it("omits done status text on completed tiles, deduplicates the preview header, and scrolls the preview into view", async () => {
	const { page, session } = await worldPage(
		{ builtIns: ["things", "translations"], components: [componentOf(SenderLine, MessageSenderLine)] },
		async (world) => ({
			session: sessionOf(await world.place("Swarm Preview", world.team, SessionWorkspace)),
		}),
	);
	const opened: string[] = [];
	const doneDraft = inputDraft(
		{ kind: "subagent", conversation: ids.conversation("1"), name: "reviewer", outcome: "answered" },
		"All checks passed.",
		[],
	);
	const failedDraft = inputDraft(
		{ kind: "subagent", conversation: ids.conversation("2"), name: "scout", outcome: "failed" },
		"Timed out waiting for response",
		[],
	);
	const entries: EntryRecord[] = [
		{ ...rowEntry(1, doneDraft.entry.kind, doneDraft.content), data: doneDraft.entry.data },
		{ ...rowEntry(2, failedDraft.entry.kind, failedDraft.content), data: failedDraft.entry.data },
	];
	const scrollCalls: unknown[] = [];
	const originalDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
	Object.defineProperty(Element.prototype, "scrollIntoView", {
		configurable: true,
		writable: true,
		value(this: Element, arg?: boolean | ScrollIntoViewOptions) {
			if (this.hasAttribute("data-swarm-preview")) {
				scrollCalls.push(arg);
			}
		},
	});
	try {
		page.render(
			<OpenConversationProvider value={(conversation) => opened.push(conversation)}>
				<TranscriptContext value={rowContext({ session })}>
					<SwarmReportsRowView entries={entries} />
				</TranscriptContext>
			</OpenConversationProvider>,
		);
		await page.loaded();
		await page.user.click(page.screen.getByRole("button", { name: /Swarm/ }));
		const doneTile = await waitFor(() => {
			const tile = document.querySelector<HTMLElement>('[data-swarm-tile="reviewer"]');
			assert.ok(tile !== null);
			return tile;
		});
		const failedTile = document.querySelector<HTMLElement>('[data-swarm-tile="scout"]');
		assert.ok(failedTile !== null);
		assert.equal(
			doneTile.querySelector("[data-swarm-tile-status]"),
			null,
			"done tiles omit visible redundant Done text",
		);
		assert.equal(
			doneTile.querySelector('[data-swarm-tile-status-sr="done"]')?.textContent,
			"Done",
			"done tiles keep screen-reader status text",
		);
		assert.equal(
			page.screen.getByRole("button", { name: /reviewer.*Done/ }),
			doneTile,
			"done tile accessible name includes completion status",
		);
		assert.equal(
			failedTile.querySelector('[data-swarm-tile-status="failed"]')?.textContent,
			"Failed",
			"non-done tiles keep explicit status text",
		);

		await page.user.click(doneTile);
		const preview = await waitFor(() => {
			const node = document.querySelector<HTMLElement>('[data-swarm-preview="reviewer"]');
			assert.ok(node !== null);
			return node;
		});
		const openButtons = [...preview.querySelectorAll<HTMLElement>("button")].filter(
			(button) => (button.getAttribute("aria-label") ?? button.textContent.trim()) === "Open reviewer",
		);
		assert.equal(openButtons.length, 1, "one unified Open reviewer button inside preview");
		await waitFor(() => assert.equal(scrollCalls.length, 1, "scrolls selected preview into view"));
		assert.deepEqual(scrollCalls[0], {
			block: "nearest",
			behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
		});
		const openButton = openButtons.at(0);
		assert.ok(openButton !== undefined);
		await page.user.click(openButton);
		assert.deepEqual(opened, [ids.conversation("1")]);
	} finally {
		if (originalDescriptor !== undefined) {
			Object.defineProperty(Element.prototype, "scrollIntoView", originalDescriptor);
		} else {
			Reflect.deleteProperty(Element.prototype, "scrollIntoView");
		}
	}
});
