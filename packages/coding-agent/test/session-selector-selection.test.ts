import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { SessionInfo, SessionListProgress } from "../src/core/session-manager.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

async function flushPromises(): Promise<void> {
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

function makeSession(id: string, text: string, modified: number): SessionInfo {
	return {
		path: `/tmp/${id}.jsonl`,
		id,
		cwd: "",
		created: new Date(0),
		modified: new Date(modified),
		messageCount: 1,
		firstMessage: text,
		allMessagesText: text,
	};
}

async function createSelector(sessions: SessionInfo[], selected: string[]) {
	const selector = new SessionSelectorComponent(
		async () => sessions,
		async () => [],
		(path) => selected.push(path),
		() => {},
		() => {},
		() => {},
		{ keybindings: new KeybindingsManager() },
	);
	await flushPromises();
	return selector.getSessionList();
}

describe("session selector search selection", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	// Regression test for #12245: the /login fix applied to /resume.
	it("selects the best match after typing a query, even after scrolling", async () => {
		const sessions = [
			makeSession("login", "fix login", 6000),
			makeSession("logout", "fix logout", 5000),
			makeSession("refactor", "refactor", 4000),
			makeSession("docs", "docs", 3000),
			makeSession("tests", "tests", 2000),
		];
		const selected: string[] = [];
		const list = await createSelector(sessions, selected);

		for (let i = 0; i < 4; i++) list.handleInput("\x1b[B");
		expect(list.getSelectedSessionPath()).toBe("/tmp/tests.jsonl");
		for (const char of "fix") list.handleInput(char);
		list.handleInput("\r");

		expect(selected).toEqual(["/tmp/login.jsonl"]);
	});

	it("keeps the selection when a cursor key leaves the query unchanged", async () => {
		const sessions = [makeSession("login", "fix login", 6000), makeSession("logout", "fix logout", 5000)];
		const list = await createSelector(sessions, []);

		for (const char of "fix") list.handleInput(char);
		list.handleInput("\x1b[B");
		list.handleInput("\x1b[D"); // Left

		expect(list.getSelectedSessionPath()).toBe("/tmp/logout.jsonl");
	});

	it("keeps the top row selected when sessions arrive after typing a query", async () => {
		const sessions = [makeSession("login", "fix login", 6000), makeSession("docs", "docs", 3000)];
		const list = await createSelector(sessions, []);

		list.handleInput("\x1b[B");
		for (const char of "fix") list.handleInput(char);
		list.setSessions([makeSession("newer", "fix newer", 7000), ...sessions], false);

		expect(list.getSelectedSessionPath()).toBe("/tmp/newer.jsonl");
	});

	it("triggers full-text hydration lazily on non-empty query, merges by path without flickering out summary matches, and aborts on cancel", async () => {
		const summaryMatch: SessionInfo = {
			path: "/tmp/summary-match.jsonl",
			id: "summary-match",
			cwd: "/workspace/project",
			name: "First Prompt Match",
			created: new Date(0),
			modified: new Date(9000),
			messageCount: 4,
			firstMessage: "design alpha service",
			allMessagesText: "",
			isSummary: true,
		};
		const deepOnlySummary: SessionInfo = {
			path: "/tmp/deep-only.jsonl",
			id: "deep-only",
			cwd: "/workspace/other",
			name: "Unrelated Title",
			created: new Date(0),
			modified: new Date(8000),
			messageCount: 10,
			firstMessage: "initial setup",
			allMessagesText: "",
			isSummary: true,
		};
		const unrelatedSummary: SessionInfo = {
			path: "/tmp/unrelated.jsonl",
			id: "unrelated",
			cwd: "/workspace/third",
			name: "Third Task",
			created: new Date(0),
			modified: new Date(7000),
			messageCount: 2,
			firstMessage: "nothing here",
			allMessagesText: "",
			isSummary: true,
		};

		let fullTextProgress: SessionListProgress | undefined;
		let fullTextSignal: AbortSignal | undefined;
		let resolveFullText: ((sessions: SessionInfo[]) => void) | undefined;
		const currentFullTextLoader = vi.fn((onProgress?: SessionListProgress, signal?: AbortSignal) => {
			fullTextProgress = onProgress;
			fullTextSignal = signal;
			return new Promise<SessionInfo[]>((resolve) => {
				resolveFullText = resolve;
			});
		});

		const selector = new SessionSelectorComponent(
			async () => [summaryMatch, deepOnlySummary, unrelatedSummary],
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				keybindings: new KeybindingsManager(),
				currentFullTextLoader,
			},
		);
		await flushPromises();

		// Full-text hydration is NOT triggered while the search query is empty.
		expect(currentFullTextLoader).not.toHaveBeenCalled();

		const list = selector.getSessionList();
		for (const char of "alpha") {
			list.handleInput(char);
		}

		// Typing a non-empty query triggers full-text hydration lazily exactly once.
		expect(currentFullTextLoader).toHaveBeenCalledOnce();
		expect(list.getSelectedSessionPath()).toBe("/tmp/summary-match.jsonl");
		expect(selector.render(120).join("\n")).toContain("First Prompt Match");

		// Partial progress arrives for unrelatedSummary first (does NOT include summaryMatch yet).
		// Merging by path must preserve summaryMatch so it never flickers out while full text hydrates.
		const { isSummary: _u, ...unrelatedFullBase } = unrelatedSummary;
		const { isSummary: _d, ...deepFullBase } = deepOnlySummary;
		fullTextProgress?.(1, 3, [
			{
				...unrelatedFullBase,
				allMessagesText: "nothing here still unrelated",
			},
		]);
		expect(list.getSelectedSessionPath()).toBe("/tmp/summary-match.jsonl");
		expect(selector.render(120).join("\n")).toContain("First Prompt Match");

		// Partial progress arrives for deepOnlySummary with "alpha" deep in allMessagesText,
		// omitting isSummary just like SessionManager.list() / buildSessionInfo() in production.
		fullTextProgress?.(2, 3, [
			{
				...unrelatedFullBase,
				allMessagesText: "nothing here still unrelated",
			},
			{
				...deepFullBase,
				allMessagesText: "initial setup and later a deep discussion about alpha migration",
			},
		]);
		const renderedDuringHydration = selector.render(120).join("\n");
		expect(renderedDuringHydration).toContain("First Prompt Match");
		expect(renderedDuringHydration).toContain("Unrelated Title");

		// Cancelling aborts the in-flight full-text loader cleanly.
		expect(fullTextSignal?.aborted).toBe(false);
		list.handleInput("\x1b");
		expect(fullTextSignal?.aborted).toBe(true);

		resolveFullText?.([]);
		await flushPromises();
	});

	it("hydrates All scope on Tab when a search query is active and aborts in-flight hydration on select or dispose", async () => {
		const currentSummary = makeSession("curr", "current match", 5000);
		const allSummary = makeSession("global-item", "initial global prompt", 6000);

		let allFullTextSignal: AbortSignal | undefined;
		const allFullTextLoader = vi.fn((_onProgress?: SessionListProgress, signal?: AbortSignal) => {
			allFullTextSignal = signal;
			return new Promise<SessionInfo[]>(() => {});
		});

		const selected: string[] = [];
		const selector = new SessionSelectorComponent(
			async () => [currentSummary],
			async () => [allSummary],
			(path) => selected.push(path),
			() => {},
			() => {},
			() => {},
			{
				keybindings: new KeybindingsManager(),
				allFullTextLoader,
			},
		);
		await flushPromises();

		const list = selector.getSessionList();
		for (const char of "global") {
			list.handleInput(char);
		}
		expect(allFullTextLoader).not.toHaveBeenCalled();

		// Toggle to All scope while non-empty search query is present -> triggers allFullTextLoader
		list.handleInput("\t");
		await flushPromises();
		expect(allFullTextLoader).toHaveBeenCalledOnce();
		expect(allFullTextSignal?.aborted).toBe(false);

		// Selecting the session aborts the in-flight full-text hydration
		list.handleInput("\r");
		expect(selected).toEqual(["/tmp/global-item.jsonl"]);
		expect(allFullTextSignal?.aborted).toBe(true);
	});
});
