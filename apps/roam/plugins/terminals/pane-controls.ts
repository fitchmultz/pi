// What the Terminals pane's parts act through: the pane's actions over the session's `Terminals` (`usePaneControls`).
// A new terminal shows unless the person showed another terminal (or left the pane) while it opened. Kill's `busy` is
// asked about only while the person is still where they asked from. A Kill of the shown terminal leaves the route
// naming none, so the pane shows the next one, not "gone". What the parts offer follows the person's access to each
// machine as the session's machine list says it (`accessTo`): Use opens, types and kills; Read only watches.

import { type Context, isChordError, PluginError, type SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineAccess, MachineId } from "@earendil-works/pi-roam/v1/environments";
import { type Action, messageOf, type PlainAccess, type Result, type ViewRoute } from "@earendil-works/pi-roam/v1/web";
import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TerminalId } from "./contract.ts";
import type { MachineRows } from "./location-words.ts";
import { messages } from "./messages.ts";
import {
	type TerminalPlace,
	type TerminalRow,
	type Terminals,
	TMUX_ATTACH_CHANGED,
	TMUX_ATTACH_FAILED,
	TMUX_ATTACH_GONE,
	TMUX_MISSING,
	type TmuxTarget,
} from "./own.ts";
import { cellsFor } from "./screen.ts";
import type { SessionWhere } from "./session-location.ts";
import { schemeOf } from "./terminal-theme.ts";

/** The pane's actions and what its parts show of where terminals open. */
export type PaneControls = {
	readonly session: SessionId;
	/** Where the session works: where New opens. */
	readonly where: SessionWhere;
	/** The machines the person is let in on in the session (`undefined` while they load). */
	readonly machines: MachineRows | undefined;
	/** Whether an action is under way: New and the lines' buttons wait. */
	readonly pending: boolean;
	/** Opens a new terminal at `at` and shows it (a step). */
	readonly open: (at: TerminalPlace) => void;
	/** Opens the tmux session sheet. */
	readonly openTmuxSheet: () => void;
	/** Opens a terminal attached to tmux target `tmux` at `at` and shows it (a step). */
	readonly openTmux: (at: TerminalPlace, tmux: TmuxTarget) => Promise<Result<TerminalId>>;
	/** Shows `terminal` (a step). */
	readonly show: (terminal: TerminalId) => void;
	/** Kills `row`'s terminal (removes it once ended); answers busy first while a job runs in it. */
	readonly kill: (row: TerminalRow) => void;
	/** Opens a new terminal where ended `row` ran, in its place. */
	readonly again: (row: TerminalRow) => void;
	/**
	 * Reattaches ended `row` to the tmux session it attached to, in its place; when that session is gone or can't be
	 * verified, opens a fresh shell where `row` ran instead.
	 */
	readonly reattach: (row: TerminalRow) => void;
};

/**
 * What the pane's hold reads of the session's `Terminals`: the list and the running terminals' screens, both in its
 * first answer. The holder gives the screens to the parts that show them (`PaneScreensProvider`); the pane itself
 * reads none of them.
 */
export const PANE_READ = ["terminals", "screens"] as const;

/** The session's `Terminals` as the pane calls them: every member plain. */
export type PaneTerminals = PlainAccess<typeof Terminals>;

/**
 * What the pane's actions act on: the session's `Terminals` and their calls' state (`useAction` of the pane's hold),
 * the pane's route and body, where the session works.
 */
export type PaneSetup = {
	readonly session: SessionId;
	readonly terminals: PaneTerminals;
	readonly action: Action;
	readonly route: ViewRoute<TerminalId | undefined>;
	/** The pane's body: a new terminal's size is the cells it holds. */
	readonly body: RefObject<HTMLElement | null>;
	readonly where: SessionWhere;
	readonly machines: MachineRows | undefined;
	/** Opens the tmux session sheet. */
	readonly openTmuxSheet: () => void;
};

/** A terminal Kill found busy, by id: the job in front of its shell (`""`: the machine can't tell whether one runs). */
export type Busy = { readonly terminal: TerminalId; readonly program: string };

/** The size a terminal opens at when the pane can't be measured (its page, alone at it, sizes it to its box). */
export const DEFAULT_SIZE = { cols: 80, rows: 24 };

/**
 * The pane's actions over `setup` (one object while what they act on and whether one is under way stay, so the parts
 * given them keep their props), the last one's refusal in words, and the terminal Kill found busy until the pane's
 * question about it is `answered`.
 */
export function usePaneControls(setup: PaneSetup): {
	readonly controls: PaneControls;
	readonly error: string | undefined;
	readonly busy: Busy | undefined;
	readonly answered: () => void;
} {
	const { session, terminals, action, route, body, where, machines, openTmuxSheet } = setup;
	const { pending, run } = action;
	const [busy, setBusy] = useState<Busy>();
	// The terminal shown now, as a visit: a new one at each switch, none once the pane is gone. A terminal opened shows
	// only while the visit it was asked from is still the current one.
	const visit = useRef<{ readonly shown: TerminalId | undefined }>(undefined);
	useLayoutEffect(() => {
		const now = { shown: route.value };
		visit.current = now;
		return () => {
			if (visit.current === now) visit.current = undefined;
		};
	}, [route.value]);
	const controls = useMemo((): PaneControls => {
		// A new terminal at `at`, sized to the pane and in the page's light or dark: its id.
		const openNew = async (at: TerminalPlace, ctx: Context) => {
			const box = body.current;
			const size = box === null ? DEFAULT_SIZE : cellsFor(box);
			const scheme = box === null ? {} : { scheme: schemeOf(box) };
			return (await terminals.open({ at, size, ...scheme }, ctx)).terminal;
		};
		const openNewTmux = async (at: TerminalPlace, tmux: TmuxTarget, ctx: Context) => {
			const box = body.current;
			const size = box === null ? DEFAULT_SIZE : cellsFor(box);
			const scheme = box === null ? {} : { scheme: schemeOf(box) };
			return (await terminals.openTmux({ at, tmux, size, ...scheme }, ctx)).terminal;
		};
		return {
			session,
			where,
			machines,
			pending,
			open: async (at) => {
				const from = visit.current;
				const opened = await run((ctx) => openNew(at, ctx));
				if (opened.kind === "done" && from !== undefined && visit.current === from) route.go(opened.value);
			},
			openTmuxSheet,
			openTmux: async (at, tmux) => {
				const from = visit.current;
				const opened = await run((ctx) => openNewTmux(at, tmux, ctx));
				if (opened.kind === "done" && from !== undefined && visit.current === from) route.go(opened.value);
				return opened;
			},
			show: (terminal) => route.go(terminal),
			kill: async (row) => {
				const from = visit.current;
				const closed = await run((ctx) => terminals.close({ terminal: row.terminal }, ctx));
				if (closed.kind !== "done" || from === undefined || visit.current !== from) return;
				if (closed.value.kind === "busy") setBusy({ terminal: row.terminal, program: closed.value.program });
				else if (from.shown === row.terminal) route.replace(undefined);
			},
			again: async (row) => {
				const from = visit.current;
				const again = await run(async (ctx) => {
					const terminal = await openNew(row.location, ctx);
					// The ended one gives way to the new one in place: the person moved past its screen.
					await terminals.close({ terminal: row.terminal }, ctx);
					return terminal;
				});
				if (again.kind === "done" && from !== undefined && visit.current === from) route.replace(again.value);
			},
			reattach: async (row) => {
				const from = visit.current;
				const again = await run(async (ctx) => {
					let terminal: TerminalId;
					if (row.tmux !== undefined) {
						try {
							terminal = await openNewTmux(
								{ machine: row.location.machine, folder: row.location.folder },
								{ kind: "attach", id: row.tmux.id, name: row.tmux.name },
								ctx,
							);
						} catch (error) {
							if (!tmuxRefused(error)) throw error;
							// The tmux session ended or isn't available: a fresh shell here is the fallback.
							try {
								terminal = await openNew(row.location, ctx);
							} catch (folderError) {
								if (!folderUnplaced(folderError)) throw folderError;
								// The saved folder is gone or unusable: a fresh shell at the machine's home still opens.
								terminal = await openNew({ machine: row.location.machine }, ctx);
							}
						}
					} else {
						terminal = await openNew(row.location, ctx);
					}
					await terminals.close({ terminal: row.terminal }, ctx);
					return terminal;
				});
				if (again.kind === "done" && from !== undefined && visit.current === from) route.replace(again.value);
			},
		};
	}, [session, where, machines, pending, run, terminals, route, body, openTmuxSheet]);
	const answered = useCallback(() => setBusy(undefined), []);
	return { controls, error: action.error, busy, answered };
}

/** The person's access to `machine` in the session, as its machine list says (`undefined` while the list loads). */
export function accessTo(controls: PaneControls, machine: MachineId): MachineAccess | undefined {
	const rows = controls.machines;
	if (rows === undefined) return undefined;
	return rows.find((row) => row.machine === machine)?.access ?? "none";
}

/** Whether New may open a terminal where the session works: it works somewhere, on a machine the person may use. */
export function opensHere(controls: PaneControls): boolean {
	const { where } = controls;
	return where.kind === "somewhere" && accessTo(controls, where.location.machine) === "use";
}

/**
 * The machines a new terminal may open on beside the session's own (`undefined` while they load): the ones the person
 * may use there, but the session's.
 */
export function otherMachines(controls: PaneControls): MachineRows | undefined {
	const own = controls.where.kind === "somewhere" ? controls.where.location.machine : undefined;
	return controls.machines?.filter((row) => row.access === "use" && row.machine !== own);
}

/**
 * The machines a tmux session may be opened on in the session: those the person may use, the session's own first when
 * usable, then the others in the session's machine list order.
 */
export function usableMachines(controls: PaneControls): MachineRows {
	const rows = controls.machines?.filter((row) => row.access === "use") ?? [];
	const own = controls.where.kind === "somewhere" ? controls.where.location.machine : undefined;
	const at = own === undefined ? -1 : rows.findIndex((row) => row.machine === own);
	const first = at > 0 ? rows[at] : undefined;
	return first === undefined ? rows : [first, ...rows.slice(0, at), ...rows.slice(at + 1)];
}

/** The tmux attach refusals that fall back to a fresh shell (tmux absent, session gone or changed, unverifiable). */
const TMUX_ATTACH_REFUSALS: ReadonlySet<string> = new Set([
	TMUX_MISSING,
	TMUX_ATTACH_GONE,
	TMUX_ATTACH_CHANGED,
	TMUX_ATTACH_FAILED,
]);

/** Whether `error` is a tmux attach refusal that a fresh shell can replace; other open failures keep the ended row. */
function tmuxRefused(error: unknown): boolean {
	return error instanceof PluginError && TMUX_ATTACH_REFUSALS.has(error.code);
}

/** The terminal server's refusals for a folder that is missing, not a folder, or unreadable. */
const FOLDER_REFUSALS: ReadonlySet<string> = new Set(["folderMissing", "notAFolder", "folderUnreadable"]);

/** Whether `error` is the terminal server refusing the saved folder as missing, not a folder, or unreadable. */
function folderUnplaced(error: unknown): boolean {
	if (!isChordError(error, "invalid") || error.reason !== "args") return false;
	const message = messageOf(error);
	return message !== undefined && message.namespace === messages.namespace && FOLDER_REFUSALS.has(message.key);
}
