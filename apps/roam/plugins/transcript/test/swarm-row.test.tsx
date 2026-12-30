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
import { InternalUpdatesRowView, QueuedUpdateStrip } from "../rows/swarm-row.tsx";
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
			<InternalUpdatesRowView kind="swarm-reports" entries={entries} />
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
					<InternalUpdatesRowView kind="swarm-reports" entries={entries} />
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
		assert.ok(
			doneTile.querySelector("[data-swarm-tile-status]") === null,
			"done tiles omit visible redundant Done text",
		);
		assert.equal(
			doneTile.querySelector('[data-swarm-tile-status-sr="done"]')?.textContent,
			"Done",
			"done tiles keep screen-reader status text",
		);
		assert.ok(
			page.screen.getByRole("button", { name: /reviewer.*Done/ }) === doneTile,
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

await it("renders single and mixed internal updates collapsed behind an Activity strip and expands natively", async () => {
	const { page, session } = await worldPage(
		{ builtIns: ["things", "translations"], components: [componentOf(SenderLine, MessageSenderLine)] },
		async (world) => ({
			session: sessionOf(await world.place("Activity Strip", world.team, SessionWorkspace)),
		}),
	);
	const opened: string[] = [];
	const subagentDraft = inputDraft(
		{ kind: "subagent", conversation: ids.conversation("7"), name: "reviewer", outcome: "answered" },
		"Review complete: looks solid.",
		[],
	);
	const agentDraft = inputDraft(
		{ kind: "agent", session: ids.session("s2"), name: "Deploy fix" },
		"Intercom message from coordinator.",
		[],
	);
	const pluginDraft = inputDraft(
		{ kind: "plugin", plugin: ids.plugin("fitchmultz.background"), name: "Background command" },
		"Background build exited 0.",
		[],
	);
	const singleEntry: EntryRecord = {
		...rowEntry(1, subagentDraft.entry.kind, subagentDraft.content),
		data: subagentDraft.entry.data,
	};
	const mixedEntries: EntryRecord[] = [
		singleEntry,
		{ ...rowEntry(2, agentDraft.entry.kind, agentDraft.content), data: agentDraft.entry.data },
		{ ...rowEntry(3, pluginDraft.entry.kind, pluginDraft.content), data: pluginDraft.entry.data },
	];
	page.render(
		<OpenConversationProvider value={(conversation) => opened.push(conversation)}>
			<TranscriptContext value={rowContext({ session })}>
				<InternalUpdatesRowView kind="updates" entries={[singleEntry]} />
				<InternalUpdatesRowView kind="updates" entries={mixedEntries} />
				<QueuedUpdateStrip
					author={{ kind: "agent", session: ids.session("s2"), name: "Deploy fix" }}
					note="Queued (follow-up)"
				>
					<p data-queued-inner="">Pending intercom payload</p>
				</QueuedUpdateStrip>
			</TranscriptContext>
		</OpenConversationProvider>,
	);
	await page.loaded();
	const toggles = [...document.querySelectorAll<HTMLButtonElement>("[data-updates-toggle]")];
	assert.equal(toggles.length, 3);
	assert.ok(
		toggles.every((button) => button.getAttribute("aria-expanded") === "false"),
		"all collapsed by default",
	);
	assert.equal(document.querySelectorAll("[data-updates-list]").length, 0, "inner content hidden while collapsed");
	assert.match(toggles[0].textContent, /Activity · reviewer.*Done/);
	assert.match(toggles[1].textContent, /Activity · 3 updates.*1 done/);
	assert.match(toggles[2].textContent, /Activity · Deploy fix.*Agent.*Queued \(follow-up\)/);

	// German localization works cleanly for Activity headers too.
	page.setLanguage("de");
	await waitFor(() => {
		assert.match(toggles[0].textContent, /Aktivität · reviewer/);
		assert.match(toggles[1].textContent, /Aktivität · 3 Aktualisierungen/);
	});
	page.setLanguage("en");
	await waitFor(() => assert.match(toggles[0].textContent, /Activity · reviewer/));

	// Clicking expands each strip natively with full inner content and actions.
	await page.user.click(toggles[0]);
	await waitFor(() =>
		assert.match(document.querySelector("[data-updates-list]")?.textContent ?? "", /Review complete: looks solid\./),
	);
	const openReviewer = document.querySelector<HTMLElement>('[data-transcript-sender-open="7"]');
	assert.ok(openReviewer !== null, "preserves open-subagent sender action inside expanded Activity strip");
	await page.user.click(openReviewer);
	assert.deepEqual(opened, [ids.conversation("7")]);
	await page.user.click(toggles[2]);
	await waitFor(() =>
		assert.equal(document.querySelector("[data-queued-inner]")?.textContent, "Pending intercom payload"),
	);
});

await it("preserves open state, toggle focus, and first-report preview when 1 report grows into 2+ swarm-reports, and reveals only the targeted entry inside updates", async () => {
	const { page, session } = await worldPage(
		{ builtIns: ["things", "translations"], components: [componentOf(SenderLine, MessageSenderLine)] },
		async (world) => ({
			session: sessionOf(await world.place("Strip Continuity", world.team, SessionWorkspace)),
		}),
	);
	const report1Draft = inputDraft(
		{ kind: "subagent", conversation: ids.conversation("11"), name: "reviewer", outcome: "answered" },
		"First report body.",
		[],
	);
	const report2Draft = inputDraft(
		{ kind: "subagent", conversation: ids.conversation("12"), name: "scout", outcome: "answered" },
		"Second report body.",
		[],
	);
	const entry1: EntryRecord = {
		...rowEntry(10, report1Draft.entry.kind, report1Draft.content),
		data: report1Draft.entry.data,
	};
	const entry2: EntryRecord = {
		...rowEntry(11, report2Draft.entry.kind, report2Draft.content),
		data: report2Draft.entry.data,
	};
	page.render(
		<TranscriptContext value={rowContext({ session })}>
			<InternalUpdatesRowView kind="updates" entries={[entry1]} />
		</TranscriptContext>,
	);
	await page.loaded();
	const toggle = document.querySelector<HTMLButtonElement>("[data-updates-toggle]");
	assert.ok(toggle !== null);
	toggle.focus();
	await page.user.click(toggle);
	await waitFor(() => assert.equal(toggle.getAttribute("aria-expanded"), "true"));

	// Growing from 1 report (updates) to 2 reports (swarm-reports) keeps the same toggle element, focus, and open preview.
	page.render(
		<TranscriptContext value={rowContext({ session })}>
			<InternalUpdatesRowView kind="swarm-reports" entries={[entry1, entry2]} />
		</TranscriptContext>,
	);
	await waitFor(() => assert.ok(document.querySelector('[data-transcript-swarm="reports"]') !== null));
	const upgradedToggle = document.querySelector<HTMLButtonElement>("[data-swarm-toggle]");
	assert.ok(upgradedToggle === toggle, "toggle button DOM element stays mounted");
	assert.equal(upgradedToggle.getAttribute("aria-expanded"), "true", "stays expanded across upgrade");
	assert.ok(document.activeElement === upgradedToggle, "preserves keyboard focus on toggle");
	assert.match(
		document.querySelector('[data-swarm-preview="reviewer"]')?.textContent ?? "",
		/First report body\./,
		"keeps the already-open first report visible in preview",
	);

	// Deep-link reveal inside a multi-entry updates strip opens the strip and marks the targeted entry for PlainList reveal.
	const agentDraft = inputDraft(
		{ kind: "agent", session: ids.session("s2"), name: "Deploy fix" },
		"Targeted agent message.",
		[],
	);
	const entry3: EntryRecord = {
		...rowEntry(12, agentDraft.entry.kind, agentDraft.content),
		data: agentDraft.entry.data,
	};
	page.render(
		<TranscriptContext value={rowContext({ session })}>
			<InternalUpdatesRowView kind="updates" entries={[entry1, entry3]} expand={{ entry: 12 }} />
		</TranscriptContext>,
	);
	await waitFor(() => {
		const target = document.querySelector<HTMLElement>('[data-updates-entry="12"]');
		assert.ok(target !== null, "renders targeted update entry marker for PlainList reveal");
		assert.match(target.textContent, /Targeted agent message\./);
	});
});
