// The rail hosts the command menu independently of message search.

import assert from "node:assert/strict";
import { it } from "node:test";
import { SelectionList } from "@earendil-works/pi-roam/v1";
import { ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, ids } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { componentOf } from "@earendil-works/pi-roam/v1/web";
import { CommandMenuButton, PaletteContent, type PaletteSourceProps } from "@earendil-works/pi-roam/v1/web/commands";
import { waitFor } from "@testing-library/dom";
import { useCallback, useLayoutEffect, useState } from "react";
import { at, codingPage } from "../../../test/coding-page.tsx";
import { menuClosed, menuRows, openMenu, pickRow } from "../../../test/command-menu.ts";
import { onPlatform } from "../../../test/platform.ts";
import { absent, present } from "../../../test/world-page.tsx";
import { SearchSection } from "../rail-search.tsx";
import { RecentSessions } from "../session-lists.ts";
import { SessionPalette } from "../session-palette.tsx";

onPlatform("Win32");

it("places the menu button even when no plugin serves the menu opener", async () => {
	const page = await componentPage({
		builtIns: [],
		components: [componentOf(CommandMenuButton, () => <span>Custom search</span>)],
	});
	page.render(<SearchSection />);
	await page.screen.findByText("Custom search");
});

it("without Search, the rail and keyboard still offer commands and sessions across projects", async () => {
	const { page, pi, p3, deployFix } = await codingPage({ builtIns: ["sessions"] }, ({ pi, loose }) => ({
		address: at([pi, loose]),
	}));
	await page.screen.findByRole("button", { name: "Search Pi" });
	await page.loaded();
	await openMenu(page, "New session");
	const commands = menuRows();
	assert.ok(!commands.includes("Search messages…"));
	await page.user.keyboard("{Escape}");
	await waitFor(menuClosed);
	await page.user.click(page.screen.getByRole("button", { name: "Search Pi" }));
	const input = await waitFor(() => {
		const field = document.querySelector<HTMLInputElement>("[data-command-menu] input");
		assert.ok(field && field === document.activeElement);
		return field;
	});
	assert.deepEqual(menuRows(), commands);
	assert.ok(absent("[data-coding-search]"));
	await page.user.type(input, "deploy");
	await waitFor(() => assert.ok(menuRows().includes("Deploy fix")));
	await page.loaded();
	assert.ok(!menuRows().some((title) => title.startsWith("Search messages")));
	assert.ok(absent("[data-command-more]"));
	const sessions = page.screen.getByRole("group", { name: "Sessions" });
	const session = sessions.querySelector('[data-command-row="Deploy fix"]');
	assert.match(session?.querySelector("[data-command-hint]")?.textContent ?? "", /\bp3\b/u);
	assert.ok(session?.querySelector("time") === null, "session titles omit timestamps");
	await pickRow(page, "Deploy fix");
	await waitFor(() => assert.equal(location.pathname, at([pi, p3, deployFix]).split("?")[0]));
});

it("finds an older session by host without paging through recents in the palette or Split picker", async () => {
	const { page } = await codingPage({ viewport: DESKTOP, builtIns: ["sessions"] }, async (world) => {
		const { pi, p3, deployFix, loose, session, things } = world;
		await things.setFacts({
			row: loose,
			kind: SessionWorkspace.name,
			touchedAt: ids.epochMs(1),
			summary: { run: "idle", busy: 0, answeredAt: 0, main: ROOT_MAIN, host: "deep-buildbox" },
		});
		for (let i = 0; i < 50; i++) {
			await session(`Newer ${i}`);
		}
		return { address: at([pi, p3, deployFix]) };
	});
	await page.loaded();
	await openMenu(page);
	assert.ok(!menuRows().includes("Loose ends"), "the older session is outside recents");
	await page.user.type(await present("[data-command-menu] input"), "deep-buildbox");
	const match = '[data-command-row="Loose ends"]';
	await present(match);
	await page.user.keyboard("{Escape}");
	await waitFor(menuClosed);
	await page.user.click(await present("[data-coding-pane-split]"));
	await page.user.type(await present("[data-command-menu] input"), "deep-buildbox");
	await present(match);
	await page.loaded();
	assert.deepEqual(
		page.calls.log.filter(
			({ contract, method, params }) =>
				contract === SelectionList.name &&
				method === "more" &&
				(params as { selection: string }).selection === RecentSessions.name,
		),
		[],
		"typing neither query should fetch more unfiltered recents",
	);
});

it("offers Split for another session but not the session already in focus", async () => {
	const { page } = await codingPage({ viewport: DESKTOP, builtIns: ["sessions"] }, ({ pi, p3, deployFix }) => ({
		address: at([pi, p3, deployFix]),
	}));
	await page.loaded();
	await openMenu(page, "Deploy fix");
	const current = await present('[data-command-row="Deploy fix"]');
	const other = await present('[data-command-row="Loose ends"]');
	assert.ok(other.querySelector("kbd"), "another session offers Split");
	assert.ok(current.querySelector("kbd") === null, "the active session cannot split against itself");
	await page.user.type(await present("[data-command-menu] input"), "deploy");
	const match = await present('[data-command-row="Deploy fix"]');
	assert.ok(match.querySelector("kbd") === null, "search results omit Split for the active session too");
});

it("keeps the keyboard selection when a session result gains palette actions", async () => {
	let enrich: () => void = () => {
		throw new Error("palette did not open");
	};
	function DelayedPalette({ report, ...props }: PaletteSourceProps) {
		const [ready, setReady] = useState(false);
		useLayoutEffect(() => {
			enrich = () => setReady(true);
		}, []);
		const delay = useCallback<PaletteSourceProps["report"]>(
			(value) => report(ready ? value : { ...value, matches: undefined }),
			[ready, report],
		);
		return <SessionPalette {...props} report={delay} />;
	}
	const { page, pi, p3, deployFix, deployNote } = await codingPage(
		{
			viewport: DESKTOP,
			builtIns: ["sessions"],
			components: [componentOf(PaletteContent, DelayedPalette, { replaces: true })],
		},
		async ({ pi, p3, loose, session }) => ({
			address: at([pi, loose]),
			deployNote: await session("Deploy note", p3),
		}),
	);
	await page.loaded();
	await openMenu(page, "New session");
	await page.user.type(await present("[data-command-menu] input"), "deploy");
	await present('[data-command-row="Deploy fix"]');
	await present('[data-command-row="Deploy note"]');
	await page.user.keyboard("{ArrowDown}");
	const highlighted = "[data-command-row][data-highlighted]";
	const active = await present(highlighted);
	const title = active.getAttribute("data-command-row");
	assert.ok(title === "Deploy fix" || title === "Deploy note");
	const group = active.closest("[data-command-group]");
	assert.ok(group !== null, "the Go to match has a section");
	enrich();
	await present(`[data-command-row="${title}"] kbd`);
	await waitFor(() => {
		const row = document.querySelector(highlighted);
		assert.equal(row?.getAttribute("data-command-row"), title);
		assert.ok(row?.closest("[data-command-group]") === group, "the result keeps its section");
	});
	await page.user.keyboard("{Enter}");
	const session = title === "Deploy fix" ? deployFix : deployNote;
	await waitFor(() => assert.equal(location.pathname, at([pi, p3, session]).split("?")[0]));
});
