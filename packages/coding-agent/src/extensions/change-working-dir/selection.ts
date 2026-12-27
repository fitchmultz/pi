import { isAbsolute } from "node:path";
import { replaceControlCharacters } from "@earendil-works/pi-tui/primitives";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { registerCwdContext } from "./cwd-context.ts";
import { accessibleDirectory, escapeControl, operationPath, tildify } from "./native-paths.ts";

const ENTRY_TYPE = "change-working-dir";

export const RESOLVE_CWD = "pi-change-working-dir:resolve-execution-cwd";
export const SET_CWD = "pi-change-working-dir:set-execution-cwd";
export const EXECUTION_CWD_CHANGED = "pi-change-working-dir:execution-cwd-changed";

/** The directory-selection state machine: current directory, journal persistence, and restore. */
export interface Selection {
	current: (ctx: ExtensionContext) => string;
	/** Attach to the event's session; true when this session was already attached. */
	attach: (ctx: ExtensionContext) => boolean;
	change: (path: unknown, ctx: ExtensionContext, clear?: boolean) => string;
	/** Attach and restore on `session_tree`, emitting a change event when the effective cwd differs from the prior branch. */
	restoreTree: (ctx: ExtensionContext, oldLeafId: string | null) => void;
	restore: (ctx: ExtensionContext) => void;
	context: () => ExtensionContext | undefined;
	reset: () => void;
}

type SavedSelection = { valid: false; dir: undefined } | { valid: true; dir: string | undefined };

interface RestoredSelection {
	directory: string | undefined;
	saved: string | undefined;
	valid: boolean;
	notice: string | undefined;
}

interface JournalSelection {
	saved: string | undefined;
	valid: boolean;
}

interface SelectionState {
	session: ExtensionContext | undefined;
	/** The selected directory; absent means the session directory. */
	directory: string | undefined;
	journal: JournalSelection;
}

function unattached(): SelectionState {
	return { session: undefined, directory: undefined, journal: { saved: undefined, valid: true } };
}

function attachState(state: SelectionState, ctx: ExtensionContext): { state: SelectionState; reused: boolean } {
	if (state.session?.sessionManager !== ctx.sessionManager) {
		return { state: { ...unattached(), session: ctx }, reused: false };
	}
	return { state: { ...state, session: ctx }, reused: true };
}

function applyTarget(state: SelectionState, target: string | undefined): { state: SelectionState; record: boolean } {
	if (target === state.directory && target === state.journal.saved && state.journal.valid) {
		return { state, record: false };
	}
	return {
		state: { ...state, directory: target, journal: { saved: target, valid: true } },
		record: true,
	};
}

function savedSelection(entry: unknown, data: unknown): SavedSelection {
	if (entry !== undefined && (data === null || typeof data !== "object")) {
		return { valid: false, dir: undefined };
	}
	const dir: unknown = typeof data === "object" && data !== null && "dir" in data ? data.dir : undefined;
	if (dir === undefined) {
		return { valid: true, dir: undefined };
	}
	if (typeof dir !== "string" || !isAbsolute(dir)) {
		return { valid: false, dir: undefined };
	}
	return { valid: true, dir };
}

export function restoreFromEntry(
	sessionManager: ExtensionContext["sessionManager"],
	cwd: string,
	leafId?: string,
): RestoredSelection {
	const entry = sessionManager
		.getBranch(leafId, { images: "defer" })
		.findLast((item) => item.type === "custom" && item.customType === ENTRY_TYPE);
	const custom = entry?.type === "custom" ? entry : undefined;
	const data: unknown = custom === undefined ? undefined : custom.data;
	const saved = savedSelection(custom, data);
	if (!saved.valid) {
		return {
			directory: undefined,
			saved: undefined,
			valid: false,
			notice: "Ignoring an invalid saved working directory; using the session directory.",
		};
	}
	if (saved.dir === undefined) {
		return { directory: undefined, saved: undefined, valid: true, notice: undefined };
	}
	return availability(cwd, saved.dir);
}

function availability(cwd: string, saved: string): RestoredSelection {
	const target = accessibleDirectory(saved);
	if (target !== undefined && escapeControl(target) === target) {
		return {
			directory: target === cwd ? undefined : target,
			saved,
			valid: true,
			notice: undefined,
		};
	}
	return {
		directory: undefined,
		saved,
		valid: true,
		notice: `Saved working directory unavailable or unsupported; using the session directory: ${escapeControl(saved)}`,
	};
}

function admittedTarget(path: string, current: string): string {
	const requested = operationPath(path, current);
	const target = accessibleDirectory(requested);
	if (target === undefined) {
		throw new Error(`Not an accessible directory: ${escapeControl(requested)}`);
	}
	if (escapeControl(target) !== target) {
		throw new Error(`Directory paths with control characters are not supported: ${escapeControl(target)}`);
	}
	return target;
}

function previousTreeCwd(
	alreadyAttached: boolean,
	currentCwd: string,
	ctx: ExtensionContext,
	oldLeafId: string | null,
): string {
	if (alreadyAttached) {
		return currentCwd;
	}
	if (oldLeafId === null) {
		return ctx.cwd;
	}
	return restoreFromEntry(ctx.sessionManager, ctx.cwd, oldLeafId).directory ?? ctx.cwd;
}

export function createSelection(pi: ExtensionAPI): Selection {
	let state = unattached();

	const current = (ctx: ExtensionContext): string => state.directory ?? ctx.cwd;
	const updateStatus = (ctx: ExtensionContext): void => {
		if (ctx.hasUI) {
			ctx.ui.setStatus(
				"cwd",
				state.directory === undefined ? undefined : `cwd: ${replaceControlCharacters(tildify(state.directory))}`,
			);
		}
	};
	const record = registerCwdContext(pi, (ctx) => {
		attach(ctx);
		return current(ctx);
	});

	const emitChanged = (ctx: ExtensionContext): void => {
		pi.events.emit(EXECUTION_CWD_CHANGED, { sessionManager: ctx.sessionManager, cwd: current(ctx) });
	};

	const restore = (ctx: ExtensionContext): void => {
		const saved = restoreFromEntry(ctx.sessionManager, ctx.cwd);
		state = {
			...state,
			directory: saved.directory,
			journal: { saved: saved.saved, valid: saved.valid },
		};
		if (saved.notice !== undefined && ctx.hasUI) {
			ctx.ui.notify(replaceControlCharacters(saved.notice), "warning");
		}
		updateStatus(ctx);
		record(ctx, current(ctx), { kind: "restore", notice: saved.notice });
	};

	const restoreTree = (ctx: ExtensionContext, oldLeafId: string | null): void => {
		const alreadyAttached = state.session?.sessionManager === ctx.sessionManager;
		const previous = previousTreeCwd(alreadyAttached, current(ctx), ctx, oldLeafId);
		if (attach(ctx)) {
			restore(ctx);
		}
		if (current(ctx) !== previous) {
			emitChanged(ctx);
		}
	};

	const change = (path: unknown, ctx: ExtensionContext, clear = false): string => {
		attach(ctx);
		const previous = current(ctx);
		if (typeof path !== "string" || path === "") {
			throw new Error("Path is required");
		}
		const target = admittedTarget(path, previous);
		const next = applyTarget(state, clear || target === ctx.cwd ? undefined : target);
		state = next.state;
		if (next.record) {
			// Native appends are accepted in memory before journal I/O; never retry the append.
			try {
				pi.appendEntry(ENTRY_TYPE, { dir: state.directory });
			} finally {
				updateStatus(ctx);
				record(ctx, current(ctx), { kind: "change" });
				if (current(ctx) !== previous) {
					emitChanged(ctx);
				}
			}
		}
		return current(ctx);
	};

	function attach(ctx: ExtensionContext): boolean {
		const next = attachState(state, ctx);
		state = next.state;
		if (!next.reused) {
			restore(ctx);
		}
		return next.reused;
	}

	function reset(): void {
		state = unattached();
	}

	return {
		current,
		attach,
		change,
		restore,
		restoreTree,
		context: () => state.session,
		reset,
	};
}
