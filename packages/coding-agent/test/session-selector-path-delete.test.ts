import type * as ChildProcess from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { SessionInfo, SessionListProgress } from "../src/core/session-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";

const { trash } = vi.hoisted(() => ({
	trash: vi.fn<
		(args: string[], done: (error: ExecFileException | null, stdout: string, stderr: string) => void) => void
	>(),
}));
vi.mock("node:child_process", async (importOriginal) => {
	const childProcess = await importOriginal<typeof ChildProcess>();
	return {
		...childProcess,
		execFile: (
			file: string,
			args: string[],
			done: (error: ExecFileException | null, stdout: string, stderr: string) => void,
		) => (file === "trash" ? trash(args, done) : childProcess.execFile(file, args, done)),
	};
});

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (err: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => {};
	let reject: (err: unknown) => void = () => {};
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function flushPromises(): Promise<void> {
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

function stripAnsi(text: string): string {
	return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

function makeSession(overrides: Partial<SessionInfo> & { id: string }): SessionInfo {
	return {
		path: overrides.path ?? `/tmp/${overrides.id}.jsonl`,
		id: overrides.id,
		cwd: overrides.cwd ?? "",
		name: overrides.name,
		parentSessionPath: overrides.parentSessionPath,
		created: overrides.created ?? new Date(0),
		modified: overrides.modified ?? new Date(0),
		messageCount: overrides.messageCount ?? 1,
		firstMessage: overrides.firstMessage ?? "hello",
		allMessagesText: overrides.allMessagesText ?? "hello",
	};
}

function createSymlinkedSessionPaths(): {
	baseDir: string;
	parentAliasA: string;
	parentAliasB: string;
	childAliasB: string;
} {
	const baseDir = mkdtempSync(join(tmpdir(), "pi-session-selector-"));
	const realDir = join(baseDir, "real");
	const aliasADir = join(baseDir, "alias-a");
	const aliasBDir = join(baseDir, "alias-b");
	mkdirSync(realDir, { recursive: true });
	mkdirSync(aliasADir, { recursive: true });
	mkdirSync(aliasBDir, { recursive: true });

	const sharedDir = join(realDir, "sessions");
	mkdirSync(sharedDir, { recursive: true });
	const aliasASessions = join(aliasADir, "sessions");
	const aliasBSessions = join(aliasBDir, "sessions");
	symlinkSync(sharedDir, aliasASessions);
	symlinkSync(sharedDir, aliasBSessions);

	const parentRealPath = join(sharedDir, "parent.jsonl");
	const childRealPath = join(sharedDir, "child.jsonl");
	writeFileSync(parentRealPath, "parent\n");
	writeFileSync(childRealPath, "child\n");

	return {
		baseDir,
		parentAliasA: join(aliasASessions, "parent.jsonl"),
		parentAliasB: join(aliasBSessions, "parent.jsonl"),
		childAliasB: join(aliasBSessions, "child.jsonl"),
	};
}

const CTRL_D = "\x04";
const CTRL_BACKSPACE = "\x1b[127;5u";

describe("session selector path/delete interactions", () => {
	const keybindings = new KeybindingsManager();
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	beforeEach(() => {
		// Ensure test isolation: keybindings are a global singleton
		setKeybindings(new KeybindingsManager());
		trash.mockReset();
		trash.mockImplementation((_args, done) =>
			queueMicrotask(() => {
				done(Object.assign(new Error("trash unavailable"), { code: "ENOENT" }), "", "");
			}),
		);
	});

	beforeAll(() => {
		// session selector uses the global theme instance
		initTheme("dark");
	});
	it("does not treat Ctrl+Backspace as delete when search query is non-empty", async () => {
		const sessions = [makeSession({ id: "a" }), makeSession({ id: "b" })];

		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		const confirmationChanges: Array<string | null> = [];
		list.onDeleteConfirmationChange = (path) => confirmationChanges.push(path);

		list.handleInput("a");
		list.handleInput(CTRL_BACKSPACE);

		expect(confirmationChanges).toEqual([]);
	});

	it("enters confirmation mode on Ctrl+D even with a non-empty search query", async () => {
		const sessions = [makeSession({ id: "a" }), makeSession({ id: "b" })];

		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		const confirmationChanges: Array<string | null> = [];
		list.onDeleteConfirmationChange = (path) => confirmationChanges.push(path);

		list.handleInput("a");
		list.handleInput(CTRL_D);

		expect(confirmationChanges).toEqual([sessions[0]!.path]);
	});

	it("enters confirmation mode on Ctrl+Backspace when search query is empty", async () => {
		const sessions = [makeSession({ id: "a" }), makeSession({ id: "b" })];

		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		const confirmationChanges: Array<string | null> = [];
		list.onDeleteConfirmationChange = (path) => confirmationChanges.push(path);

		let deletedPath: string | null = null;
		list.onDeleteSession = async (sessionPath) => {
			deletedPath = sessionPath;
		};

		list.handleInput(CTRL_BACKSPACE);
		expect(confirmationChanges).toEqual([sessions[0]!.path]);

		list.handleInput("\r");
		expect(confirmationChanges).toEqual([sessions[0]!.path, null]);
		expect(deletedPath).toBe(sessions[0]!.path);
	});

	it("does not switch scope back to All when All load resolves after toggling back to Current", async () => {
		const currentSessions = [makeSession({ id: "current" })];
		const allDeferred = createDeferred<SessionInfo[]>();
		let allLoadCalls = 0;

		const selector = new SessionSelectorComponent(
			async () => currentSessions,
			async () => {
				allLoadCalls++;
				return allDeferred.promise;
			},
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		list.handleInput("\t"); // current -> all (starts async load)
		list.handleInput("\t"); // all -> current

		allDeferred.resolve([makeSession({ id: "all" })]);
		await flushPromises();

		expect(allLoadCalls).toBe(1);
		const output = selector.render(120).join("\n");
		expect(output).toContain("Resume Session (Current Folder)");
		expect(output).not.toContain("Resume Session (All)");
	});

	it("does not start redundant All loads when toggling scopes while All is already loading", async () => {
		const currentSessions = [makeSession({ id: "current" })];
		const allSessions = [makeSession({ id: "all" })];
		const allDeferred = createDeferred<SessionInfo[]>();
		let allLoadCalls = 0;

		const selector = new SessionSelectorComponent(
			async () => currentSessions,
			async (onProgress) => {
				allLoadCalls++;
				onProgress?.(1, 2, allSessions);
				return allDeferred.promise;
			},
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		list.handleInput("\t"); // current -> all (starts async load)
		list.handleInput("\t"); // all -> current
		list.handleInput("\t"); // current -> all again while load pending

		expect(allLoadCalls).toBe(1);
		expect(selector.getSessionList().getSelectedSessionPath()).toBe(allSessions[0]!.path);
		expect(selector.render(120).join("\n")).toContain("Loading");

		allDeferred.resolve(allSessions);
		await flushPromises();
	});

	it("aborts the load in flight when the selector is left", async () => {
		let allSignal: AbortSignal | undefined;
		let cancelled = false;

		const selector = new SessionSelectorComponent(
			async () => [makeSession({ id: "current" })],
			(_onProgress, signal) => {
				allSignal = signal;
				return createDeferred<SessionInfo[]>().promise;
			},
			() => {},
			() => {
				cancelled = true;
			},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		list.handleInput("\t"); // current -> all (starts async load)
		expect(allSignal?.aborted).toBe(false);
		list.handleInput("\x1b"); // Escape leaves the selector

		expect(cancelled).toBe(true);
		expect(allSignal?.aborted).toBe(true);
	});

	it("threads sessions when parent and child paths use different symlink aliases", async () => {
		const paths = createSymlinkedSessionPaths();
		tempDirs.push(paths.baseDir);

		const sessions = [
			makeSession({
				id: "parent",
				path: paths.parentAliasB,
				name: "Parent",
				modified: new Date("2026-01-01T00:00:00.000Z"),
			}),
			makeSession({
				id: "child",
				path: paths.childAliasB,
				parentSessionPath: paths.parentAliasA,
				name: "Child",
				modified: new Date("2025-12-31T00:00:00.000Z"),
			}),
		];

		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const output = stripAnsi(selector.render(120).join("\n"));
		expect(output).toContain("Parent");
		expect(output).toContain("└─ Child");
	});

	it("sorts threaded sessions by latest activity in their subtree", async () => {
		const parentOne = makeSession({
			id: "parent-one",
			name: "Parent one",
			modified: new Date("2026-01-02T00:00:00.000Z"),
		});
		const parentTwo = makeSession({
			id: "parent-two",
			name: "Parent two",
			modified: new Date("2026-01-01T00:00:00.000Z"),
		});
		const childTwo = makeSession({
			id: "child-two",
			name: "Child two",
			parentSessionPath: parentTwo.path,
			modified: new Date("2026-01-03T00:00:00.000Z"),
		});

		const selector = new SessionSelectorComponent(
			async () => [parentOne, parentTwo, childTwo],
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const output = stripAnsi(selector.render(120).join("\n"));
		const parentTwoIndex = output.indexOf("Parent two");
		const childTwoIndex = output.indexOf("└─ Child two");
		const parentOneIndex = output.indexOf("Parent one");

		expect(parentTwoIndex).toBeGreaterThanOrEqual(0);
		expect(childTwoIndex).toBeGreaterThan(parentTwoIndex);
		expect(parentOneIndex).toBeGreaterThan(childTwoIndex);
	});

	it("treats the current session as active across symlink aliases", async () => {
		const paths = createSymlinkedSessionPaths();
		tempDirs.push(paths.baseDir);

		const sessions = [makeSession({ id: "parent", path: paths.parentAliasB, name: "Parent" })];
		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
			paths.parentAliasA,
		);
		await flushPromises();

		const list = selector.getSessionList();
		const confirmationChanges: Array<string | null> = [];
		let errorMessage: string | undefined;
		list.onDeleteConfirmationChange = (path) => confirmationChanges.push(path);
		list.onError = (message) => {
			errorMessage = message;
		};

		list.handleInput(CTRL_D);

		expect(confirmationChanges).toEqual([]);
		expect(errorMessage).toBe("Cannot delete the currently active session");
	});

	it("waits for trash asynchronously, then unlinks and keeps the next session selected during reload", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-session-selector-"));
		tempDirs.push(dir);
		const sessions = [1, 2, 3, 4, 5].map((i) => {
			const path = join(dir, `s${i}.jsonl`);
			writeFileSync(path, "session\n");
			return makeSession({ id: `s${i}`, path, modified: new Date(10_000 - i * 1000) });
		});

		const { promise: postDeleteReload, resolve: resolvePostDeleteReload } = Promise.withResolvers<void>();
		const started = Promise.withResolvers<(error: ExecFileException, stdout: string, stderr: string) => void>();
		trash.mockImplementationOnce((_args, done) => started.resolve(done));

		const selector = new SessionSelectorComponent(
			async (onProgress) => {
				const remaining = sessions.filter((session) => existsSync(session.path));
				// The first partial list holds only the file that finished loading first, here the oldest
				onProgress?.(1, remaining.length, [remaining[remaining.length - 1]!]);
				onProgress?.(remaining.length, remaining.length, remaining);
				if (remaining.length < sessions.length) {
					resolvePostDeleteReload();
				}
				return remaining;
			},
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		list.handleInput("\x1b[B");
		expect(list.getSelectedSessionPath()).toBe(sessions[1]!.path);

		list.handleInput(CTRL_D);
		list.handleInput("\r");
		try {
			const finish = await started.promise;
			expect(trash).toHaveBeenCalledExactlyOnceWith([sessions[1]!.path], expect.any(Function));
			expect(existsSync(sessions[1]!.path)).toBe(true);
			finish(Object.assign(new Error("nonzero exit"), { code: 1 }), "", "could not trash");
			await postDeleteReload;
			await flushPromises();

			expect(existsSync(sessions[1]!.path)).toBe(false);
			expect(list.getSelectedSessionPath()).toBe(sessions[2]!.path);
			expect(selector.render(120).join("\n")).toContain("Session deleted");
		} finally {
			selector.dispose();
		}
	});

	it("reports trash stderr when the unlink fallback also fails", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-session-selector-"));
		tempDirs.push(dir);
		const sessionPath = join(dir, "replaced.jsonl");
		// Another program replaced the journal with a directory while the list was open.
		mkdirSync(sessionPath);
		trash.mockImplementationOnce((_args, done) =>
			queueMicrotask(() =>
				done(Object.assign(new Error("nonzero exit"), { code: 1 }), "", "permission denied\nignored"),
			),
		);
		const selector = new SessionSelectorComponent(
			async () => [makeSession({ id: "replaced", path: sessionPath })],
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		try {
			await selector.getSessionList().onDeleteSession?.(sessionPath);
			const rendered = stripAnsi(selector.render(240).join("\n"));
			expect(rendered).toContain("Failed to delete:");
			expect(rendered).toContain("(trash: permission denied)");
			expect(rendered).not.toContain("ignored");
			expect(existsSync(sessionPath)).toBe(true);
		} finally {
			selector.dispose();
		}
	});

	it.each([
		{ alias: false, open: "Enter" },
		{ alias: true, open: "click" },
	])(
		"blocks actions after closing and reopening the picker, then allows $open after deletion fails",
		async ({ alias, open }) => {
			const paths = createSymlinkedSessionPaths();
			tempDirs.push(paths.baseDir);
			const reopenedPath = alias ? paths.parentAliasB : paths.parentAliasA;
			const other = makeSession({ id: "other", name: "Other session" });
			const releaseTrash = Promise.withResolvers<void>();
			trash.mockImplementationOnce((_args, done) => {
				void releaseTrash.promise.then(() => done(Object.assign(new Error("nonzero exit"), { code: 1 }), "", ""));
			});

			const select = vi.fn();
			const cancel = vi.fn();
			const createSelector = (path: string) =>
				new SessionSelectorComponent(
					async () => [makeSession({ id: "parent", path, name: "Target session", modified: new Date(1) }), other],
					async () => [],
					select,
					cancel,
					() => {},
					() => {},
					{ keybindings, renameSession: async () => {} },
				);
			const first = createSelector(paths.parentAliasA);
			const list = first.getSessionList();
			const deleteSession = list.onDeleteSession!;
			let deleting: Promise<void> | undefined;
			list.onDeleteSession = (path) => {
				deleting = deleteSession(path);
				return deleting;
			};

			let selector = first;
			try {
				await flushPromises();
				selector.handleInput(CTRL_D);
				selector.handleInput("\r");
				expect(trash).toHaveBeenCalledExactlyOnceWith([paths.parentAliasA], expect.any(Function));
				selector.handleInput("\r");
				expect(select).not.toHaveBeenCalled();
				selector.handleInput("\x1b");
				expect(cancel).toHaveBeenCalledOnce();
				selector = createSelector(reopenedPath);
				await flushPromises();

				selector.handleInput("\r");
				expect(select).not.toHaveBeenCalled();

				selector.handleInput("\x12"); // Ctrl+R
				expect(selector.render(120).join("\n")).not.toContain("Rename Session");
				selector.handleInput(CTRL_D);
				expect(selector.render(120).join("\n")).not.toContain("Delete session?");
				expect(trash).toHaveBeenCalledOnce();

				selector.handleInput("\x1b[B");
				const lines = selector.render(120);
				const row = lines.findIndex((line) => line.includes("Target session"));
				expect(row).toBeGreaterThanOrEqual(0);
				const mouse = {
					button: "left" as const,
					x: 2,
					y: row,
					screenX: 2,
					screenY: row,
					width: 120,
					height: lines.length,
					shift: false,
					alt: false,
					ctrl: false,
					clickCount: 1,
				};
				selector.handleMouse({ ...mouse, type: "press" });
				expect(selector.getSessionList().getSelectedSessionPath()).toBe(other.path);
				selector.handleMouse({ ...mouse, type: "click" });
				expect(select).not.toHaveBeenCalled();

				// Replace the journal while trash is pending so its unlink fallback fails, too.
				rmSync(paths.parentAliasA);
				mkdirSync(paths.parentAliasA);
				releaseTrash.resolve();
				await deleting;

				selector.handleInput("\x1b[A");
				selector.handleInput("\x12");
				expect(selector.render(120).join("\n")).toContain("Rename Session");
				selector.handleInput("\x1b");
				selector.handleInput(CTRL_D);
				expect(selector.render(120).join("\n")).toContain("Delete session?");
				selector.handleInput("\r");
				expect(trash).toHaveBeenNthCalledWith(2, [reopenedPath], expect.any(Function));
				await vi.waitFor(() => expect(selector.render(120).join("\n")).toContain("Failed to delete:"));
				if (open === "Enter") {
					selector.handleInput("\r");
				} else {
					selector.render(120);
					selector.handleMouse({ ...mouse, type: "press" });
					selector.handleMouse({ ...mouse, type: "click" });
				}
				expect(select).toHaveBeenCalledExactlyOnceWith(reopenedPath);
			} finally {
				selector.dispose();
				releaseTrash.resolve();
				await deleting;
			}
		},
	);

	it.each(["loaded", "loading"])("removes a successfully deleted session from a reopened %s picker", async (state) => {
		const paths = createSymlinkedSessionPaths();
		tempDirs.push(paths.baseDir);
		const session = (path: string) => makeSession({ id: "parent", path, name: "Target session" });
		const releaseTrash = Promise.withResolvers<void>();
		trash.mockImplementationOnce((_args, done) => {
			void releaseTrash.promise.then(() => {
				rmSync(paths.parentAliasA);
				done(null, "", "");
			});
		});
		const cancel = vi.fn();
		const first = new SessionSelectorComponent(
			async () => [session(paths.parentAliasA)],
			async () => [],
			() => {},
			cancel,
			() => {},
			() => {},
			{ keybindings },
		);
		const list = first.getSessionList();
		const deleteSession = list.onDeleteSession!;
		let deleting: Promise<void> | undefined;
		list.onDeleteSession = (path) => {
			deleting = deleteSession(path);
			return deleting;
		};

		const releaseLoad = Promise.withResolvers<void>();
		const releaseReload = Promise.withResolvers<void>();
		const load = vi.fn(async (onProgress?: SessionListProgress, _signal?: AbortSignal) => {
			if (!existsSync(paths.parentAliasB)) {
				await releaseReload.promise;
				return [makeSession({ id: "child", path: paths.childAliasB, name: "Other session" })];
			}
			const snapshot = [session(paths.parentAliasB)];
			onProgress?.(1, 1, snapshot);
			if (state === "loading") {
				await releaseLoad.promise;
				// Simulate a loader returning a stale result even after cancellation.
				onProgress?.(1, 1, snapshot);
			}
			return snapshot;
		});
		const select = vi.fn();
		const render = vi.fn();
		let reopened: SessionSelectorComponent | undefined;
		try {
			await flushPromises();
			first.handleInput(CTRL_D);
			first.handleInput("\r");
			expect(trash).toHaveBeenCalledExactlyOnceWith([paths.parentAliasA], expect.any(Function));
			first.handleInput("\x1b");
			expect(cancel).toHaveBeenCalledOnce();

			reopened = new SessionSelectorComponent(
				load,
				async () => [],
				select,
				() => {},
				() => {},
				render,
				{ keybindings },
			);
			await flushPromises();
			const lines = reopened.render(120);
			const row = lines.findIndex((line) => line.includes("Target session"));
			expect(row).toBeGreaterThanOrEqual(0);
			const mouse = {
				button: "left" as const,
				x: 2,
				y: row,
				screenX: 2,
				screenY: row,
				width: 120,
				height: lines.length,
				shift: false,
				alt: false,
				ctrl: false,
				clickCount: 1,
			};
			reopened.handleMouse({ ...mouse, type: "press" });
			render.mockClear();
			releaseTrash.resolve();
			await deleting;
			expect(existsSync(paths.parentAliasB)).toBe(false);
			expect(load).toHaveBeenCalledTimes(2);
			expect(load.mock.calls[0]?.[1]?.aborted).toBe(state === "loading");
			// A press from the old frame must not activate the vanished row.
			reopened.handleMouse({ ...mouse, type: "click" });
			reopened.handleInput("\r");
			expect(select).not.toHaveBeenCalled();
			expect(render).toHaveBeenCalled();
			expect(reopened.render(120).join("\n")).not.toContain("Target session");

			releaseReload.resolve();
			await flushPromises();
			expect(reopened.render(120).join("\n")).toContain("Other session");
			// The old load finishes last and cannot overwrite the fresh rows.
			releaseLoad.resolve();
			await flushPromises();
			const finished = reopened.render(120).join("\n");
			expect(finished).not.toContain("Target session");
			expect(finished).toContain("Other session");
			reopened.handleInput("\r");
			expect(select).toHaveBeenCalledExactlyOnceWith(paths.childAliasB);
		} finally {
			reopened?.dispose();
			first.dispose();
			releaseTrash.resolve();
			releaseLoad.resolve();
			releaseReload.resolve();
			await deleting;
		}
	});

	it("finishes a confirmed delete without updating the picker after it closes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-session-selector-"));
		tempDirs.push(dir);
		const sessionPath = join(dir, "closed.jsonl");
		writeFileSync(sessionPath, "session\n");
		const load = vi.fn(async () => [makeSession({ id: "closed", path: sessionPath })]);
		const render = vi.fn();
		const selector = new SessionSelectorComponent(
			load,
			async () => [],
			() => {},
			() => {},
			() => {},
			render,
			{
				keybindings,
			},
		);
		await flushPromises();
		const deleting = selector.getSessionList().onDeleteSession?.(sessionPath);
		selector.dispose();
		render.mockClear();
		await deleting;
		expect(existsSync(sessionPath)).toBe(false);
		expect(load).toHaveBeenCalledOnce();
		expect(render).not.toHaveBeenCalled();
	});
});
