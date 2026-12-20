import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { type SessionInfo, type SessionListProgress, SessionManager } from "../src/core/session-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import * as paths from "../src/utils/paths.ts";

function useProgressTimers(): void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
}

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

	it("batches All snapshots, resolves each path once and finishes with the complete threaded order", async () => {
		const parent = makeSession("batch-parent", "parent row", 1);
		const other = makeSession("batch-other", "other row", 2);
		const child = { ...makeSession("batch-child", "child row", 3), parentSessionPath: parent.path };
		const rows = [child, other, parent];
		const expected = (await createSelector(rows, [])).render(120);
		const canonicalize = vi.spyOn(paths, "canonicalizePath");
		const done = Promise.withResolvers<SessionInfo[]>();
		let progress!: SessionListProgress;
		const selector = new SessionSelectorComponent(
			async () => [],
			(callback) => {
				progress = callback!;
				return done.promise;
			},
			() => {},
			() => {},
			() => {},
			() => {},
		);
		await flushPromises();
		useProgressTimers();
		selector.handleInput("\t");
		const list = selector.getSessionList();
		const updates = vi.spyOn(list, "setSessions");
		progress(1, 100);
		progress(2, 100, [parent]);
		expect(list.getSelectedSessionPath()).toBe(parent.path);
		for (let i = 3; i <= 90; i++) progress(i, 100, [other, parent]);
		progress(91, 100);
		expect(updates).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(50);
		expect(list.getSelectedSessionPath()).toBe(other.path);
		expect(selector.render(120).join("\n")).toContain("91/100");
		progress(100, 100, rows);
		done.resolve(rows);
		await flushPromises();
		expect(list.render(120)).toEqual(expected);
		expect(list.getSelectedSessionPath()).toBe(parent.path);
		vi.advanceTimersByTime(100);
		expect(updates).toHaveBeenCalledTimes(3);
		for (const row of rows) expect(canonicalize.mock.calls.filter(([path]) => path === row.path)).toHaveLength(1);
		selector.dispose();
	});

	it("reports a delayed tree failure and stops publishing even if the loader ignores cancellation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-selector-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(join(dir, "broken.jsonl"), '{"type":"session","id":"broken","parentSession":{}}\n');
		const malformed = await SessionManager.listAllSummaries(dir);
		expect(malformed).toHaveLength(1);
		const first = makeSession("first", "first row", 1);
		const done = Promise.withResolvers<SessionInfo[]>();
		let progress!: SessionListProgress;
		let signal!: AbortSignal;
		const selector = new SessionSelectorComponent(
			async () => [],
			(callback, loadSignal) => {
				progress = callback!;
				signal = loadSignal!;
				return done.promise;
			},
			() => {},
			() => {},
			() => {},
			() => {},
		);
		await flushPromises();
		useProgressTimers();
		selector.handleInput("\t");
		progress(1, 3, [first]);
		progress(2, 3, [first, ...malformed]);
		expect(selector.getSessionList().getSelectedSessionPath()).toBe(first.path);
		expect(() => vi.advanceTimersByTime(50)).not.toThrow();
		await flushPromises();
		expect(signal.aborted).toBe(true);
		expect(selector.render(120).join("\n")).toContain("Failed to load sessions:");
		progress(3, 3, [first]);
		done.resolve([first]);
		await flushPromises();
		vi.advanceTimersByTime(50);
		expect(selector.getSessionList().getSelectedSessionPath()).toBeUndefined();
		selector.dispose();
	});

	it("coalesces All search snapshots and publishes every final match before the next frame", async () => {
		const rows = Array.from({ length: 6 }, (_, i) => makeSession(`search-${i}`, `row ${i}`, i));
		const matches = rows.map((row) => ({ ...row, allMessagesText: "needle" }));
		const done = Promise.withResolvers<SessionInfo[]>();
		let progress!: SessionListProgress;
		const selector = new SessionSelectorComponent(
			async () => [],
			async () => rows,
			() => {},
			() => {},
			() => {},
			() => {},
			{
				allFullTextLoader: (callback) => {
					progress = callback!;
					return done.promise;
				},
			},
		);
		selector.handleInput("\t");
		await flushPromises();
		useProgressTimers();
		const list = selector.getSessionList();
		const updates = vi.spyOn(list, "setSessions");
		for (const char of "needle") selector.handleInput(char);
		for (let i = 1; i <= 4; i++) progress(i, 6, matches.slice(0, i));
		expect(updates).toHaveBeenCalledOnce();
		expect(list.getSelectedSessionPath()).toBe(rows[0]!.path);
		vi.advanceTimersByTime(50);
		expect(list.render(120).join("\n")).toContain("row 3");
		progress(5, 6, matches.slice(0, 5));
		done.resolve(matches);
		await flushPromises();
		const rendered = list.render(120).join("\n");
		for (const row of rows) expect(rendered).toContain(row.firstMessage);
		vi.advanceTimersByTime(100);
		expect(updates).toHaveBeenCalledTimes(3);
		selector.dispose();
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
		useProgressTimers();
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
		vi.advanceTimersByTime(50);
		const renderedDuringHydration = selector.render(120).join("\n");
		expect(renderedDuringHydration).toContain("First Prompt Match");
		expect(renderedDuringHydration).toContain("Unrelated Title");

		// Cancelling aborts the in-flight full-text loader cleanly.
		fullTextProgress?.(3, 3, [unrelatedFullBase]);
		const updates = vi.spyOn(list, "setSessions");
		expect(fullTextSignal?.aborted).toBe(false);
		list.handleInput("\x1b");
		expect(fullTextSignal?.aborted).toBe(true);
		vi.advanceTimersByTime(100);
		expect(updates).not.toHaveBeenCalled();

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
