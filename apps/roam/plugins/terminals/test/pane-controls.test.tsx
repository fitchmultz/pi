// The Terminals pane's actions in a page (`pane-controls.ts`), over a session's real terminals on This device, which the
// person may use there: New opens where the pane says it opens; a terminal opened shows only while the person stayed on the
// terminal shown when they asked for it; Kill of a busy one asks only while they stayed where they killed it from; an
// ended tmux terminal's Reattach asks to attach to its saved session at its saved folder, falls back to a fresh shell
// only for tmux refusals, and keeps the ended terminal and Reattach on other open failures.
// roam-test: server plugins/terminals/test/terminals.server.ts

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { invalid, PluginError, type SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { ComponentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { useAction, type ViewRoute } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { useMemo, useRef, useState } from "react";
import { absent, present } from "../../../test/world-page.tsx";
import type { TerminalId } from "../contract.ts";
import type { MachineRows } from "../location-words.ts";
import { messages } from "../messages.ts";
import {
	type TerminalRow,
	Terminals,
	TMUX_ATTACH_CHANGED,
	TMUX_ATTACH_FAILED,
	TMUX_ATTACH_GONE,
	TMUX_MISSING,
	type TmuxSessionId,
	type TmuxSessionName,
	type TmuxSessionRef,
} from "../own.ts";
import { DEFAULT_SIZE, type PaneTerminals, usePaneControls } from "../pane-controls.ts";
import { TerminalFooter } from "../terminal-footer.tsx";
import { TerminalsPane } from "../terminals-pane.tsx";
import { useViewConnection } from "../view-connection.ts";
import { closeTerminal, typeAsAgents } from "./terminals-case.node.ts";
import { terminalsPage } from "./terminals-page.tsx";

/** Each terminal the pane's route went to or replaced with, in order. */
let moves: (TerminalId | undefined)[] = [];
beforeEach(() => {
	moves = [];
});

/** The pane at a route of its own, starting at `start`. */
function Routed({ start, session }: { readonly start: TerminalId | undefined; readonly session: SessionId }) {
	const [value, setValue] = useState(start);
	const route = useMemo(
		(): ViewRoute<TerminalId | undefined> => ({
			value,
			inner: [],
			go: (to) => {
				moves.push(to);
				setValue(to);
			},
			replace: (to) => {
				moves.push(to);
				setValue(to);
			},
		}),
		[value],
	);
	return <TerminalsPane conversation={"c1" as never} route={route} session={session} />;
}

/** The arguments of the page's calls of `method` on the session's terminals. */
const calls = (page: ComponentPage, method: string) =>
	page.calls.log
		.filter((call) => call.contract === Terminals.name && call.method === method)
		.map(({ args }) => args[0]);

const item = (terminal: TerminalId) => `[data-terminals-item="${terminal}"]`;

/** Presses New, once it can be pressed (where the session works is known). */
async function pressNew(page: ComponentPage): Promise<void> {
	await page.user.click(await present("[data-terminals-new]:not(:disabled)"));
}

/** Presses `terminal`'s Kill, which its row shows under the pointer. */
async function pressKill(page: ComponentPage, terminal: TerminalId): Promise<void> {
	await page.user.hover(await present(item(terminal)));
	await page.user.click(await present(`[data-terminals-kill="${terminal}"]`));
}

/** The terminals the list shows, in order. */
const listed = () =>
	Array.from(document.querySelectorAll<HTMLElement>("[data-terminals-item]"), (each) => each.dataset.terminalsItem);

describe("the Terminals pane's actions", () => {
	// Page audit: New said the session's location but asked the server for its own choice, the main conversation's
	// reported location (the place moved from while a run goes on).
	it("opens New where the pane says it opens", async () => {
		const { page, session, where } = await terminalsPage();
		page.render(<Routed session={session} start={undefined} />);
		await pressNew(page);
		await waitFor(() => assert.equal(calls(page, "open").length, 1));
		assert.deepEqual((calls(page, "open")[0] as { readonly at?: unknown }).at, where);
		// It shows: opened there.
		await waitFor(() => assert.equal(moves.length, 1));
	});

	// Page audit: New's answer moved the pane to the new terminal although the person had shown another meanwhile.
	it("shows a terminal opened only while the person stayed on the one shown when they asked", async () => {
		const { page, session, terminals } = await terminalsPage({ count: 2 });
		const [t1, t2] = terminals as [TerminalId, TerminalId];
		page.render(<Routed session={session} start={t1} />);
		const open = page.calls.hold(Terminals, "open");
		await pressNew(page);
		await open.made;
		await page.user.click(await present(item(t2)));
		await waitFor(() => assert.deepEqual(moves, [t2]));
		open.release();
		await waitFor(() => assert.equal(listed().length, 3, "the new one listed"));
		await page.loaded();
		assert.deepEqual(moves, [t2]);
		// Asked again and stayed: it shows.
		await pressNew(page);
		await waitFor(() => assert.equal(listed().length, 4));
		await waitFor(() => assert.equal(moves.length, 2));
		assert.deepEqual(moves, [t2, listed().at(-1)]);
	});

	// Page audit (round 2): a route naming a closed terminal (an earlier tool card's "Open terminal 2") showed another.
	it("says a terminal is no longer there instead of showing another as it", async () => {
		const { page, session, terminals } = await terminalsPage({ count: 2 });
		await closeTerminal(session, terminals[1]!);
		page.render(<Routed session={session} start={terminals[1]} />);
		await page.screen.findByText("This terminal no longer exists.");
	});

	// Page audit (round 2): Kill on A, a switch to B while it asked, and A's late busy answer opened A's question over B.
	it("asks about a busy terminal only while the person stayed where they killed it from", async () => {
		const { page, session, terminals } = await terminalsPage({ count: 2 });
		const [t1, t2] = terminals as [TerminalId, TerminalId];
		// A program in front of its shell: Kill answers that it is busy.
		await typeAsAgents(session, t1, "echo busy; exec 3<&0; cat <&3", "busy");
		page.render(<Routed session={session} start={t1} />);
		const close = page.calls.hold(Terminals, "close");
		await pressKill(page, t1);
		await close.made;
		await page.user.click(await present(item(t2)));
		await waitFor(() => assert.deepEqual(moves, [t2]));
		close.release();
		await page.loaded();
		assert.ok(listed().includes(t1), "not killed: it was busy");
		assert.ok(absent("[data-terminals-busy]"), "no question");
		// Killed again from where the person is: asked.
		await pressKill(page, t1);
		await present("[data-terminals-busy]");
	});
});

const REATTACH_ORIGINAL = ids.folder("/work/original");
const REATTACH_MOVED = ids.folder("/work/moved");
const REATTACH_TMUX = { id: "$3" as TmuxSessionId, name: "café" as TmuxSessionName } as const;

type RecordedCall = { readonly method: "open" | "openTmux" | "close"; readonly args: unknown };

type FakeBehavior = {
	readonly open?: (args: unknown) => Promise<{ readonly terminal: TerminalId }>;
	readonly openTmux?: (args: unknown) => Promise<{ readonly terminal: TerminalId }>;
};

/** A fake `Terminals` with its calls kept in order; `open`/`openTmux` answer fresh ids unless `behavior` says. */
function fakeTerminals(behavior: FakeBehavior = {}) {
	const calls: RecordedCall[] = [];
	let next = 0;
	const fresh = () => `new-${++next}` as TerminalId;
	const terminals = {
		open: (...all: unknown[]) => {
			calls.push({ method: "open", args: all[0] });
			return behavior.open === undefined ? Promise.resolve({ terminal: fresh() }) : behavior.open(all[0]);
		},
		openTmux: (...all: unknown[]) => {
			calls.push({ method: "openTmux", args: all[0] });
			return behavior.openTmux === undefined ? Promise.resolve({ terminal: fresh() }) : behavior.openTmux(all[0]);
		},
		close: (...all: unknown[]) => {
			calls.push({ method: "close", args: all[0] });
			return Promise.resolve({ kind: "closed" });
		},
	} as unknown as PaneTerminals;
	return { terminals, calls };
}

/** An ended terminal `terminal` at the saved folder, with `tmux` when given. */
function reattachRow(terminal: string, machine: MachineId, tmux?: TmuxSessionRef): TerminalRow {
	return {
		terminal: terminal as TerminalId,
		number: 1,
		name: "café",
		location: { machine, folder: REATTACH_ORIGINAL },
		opener: { kind: "person", person: ids.person("ann") },
		openedAt: ids.epochMs(1),
		run: { kind: "ended", at: ids.epochMs(2), exitCode: 0 },
		...(tmux === undefined ? {} : { tmux }),
	};
}

/** One ended terminal's footer and its route log, over fake `terminals`, in a pane working elsewhere. */
function ReattachHarness({
	session,
	terminals,
	row,
	went,
}: {
	readonly session: SessionId;
	readonly terminals: PaneTerminals;
	readonly row: TerminalRow;
	readonly went: (TerminalId | undefined)[];
}) {
	const action = useAction();
	const connection = useViewConnection();
	const body = useRef<HTMLDivElement>(null);
	const route = useMemo<ViewRoute<TerminalId | undefined>>(
		() => ({
			value: row.terminal,
			inner: [],
			go: (to) => went.push(to),
			replace: (to) => went.push(to),
		}),
		[went, row.terminal],
	);
	const machine = row.location.machine;
	const machines: MachineRows = [
		{
			machine,
			name: "This device",
			sortName: "this device",
			access: "use",
			agentsWork: true,
			status: "ready",
		},
	];
	const { controls, error } = usePaneControls({
		session,
		terminals,
		action,
		route,
		body,
		where: { kind: "somewhere", location: { machine, folder: REATTACH_MOVED } },
		machines,
		openTmuxSheet: () => {},
	});
	return (
		<>
			<TerminalFooter controls={controls} row={row} connection={connection} />
			<output data-reattach-error={row.terminal}>{error ?? ""}</output>
		</>
	);
}

const reattachFooter = (row: TerminalRow) => `[data-terminals-footer="${row.terminal}"]`;

describe("the Terminals pane's Reattach action", () => {
	let page: ComponentPage;
	let session: SessionId;
	let machine: MachineId;

	beforeEach(async () => {
		const found = await terminalsPage();
		page = found.page;
		session = found.session;
		machine = found.where.machine;
	});

	it("reattaches to the saved tmux session at the ended terminal's saved folder, not the session's moved folder", async () => {
		const row = reattachRow("old", machine, REATTACH_TMUX);
		const fake = fakeTerminals({
			openTmux: () => Promise.resolve({ terminal: "reattached" as TerminalId }),
		});
		const went: (TerminalId | undefined)[] = [];
		page.render(<ReattachHarness session={session} terminals={fake.terminals} row={row} went={went} />);
		await page.user.click(await present(`${reattachFooter(row)} [data-terminals-reattach]`));
		await waitFor(() => assert.deepEqual(went, ["reattached" as TerminalId]));
		assert.equal(fake.calls[0]?.method, "openTmux");
		assert.deepEqual(fake.calls[0]?.args, {
			at: { machine, folder: REATTACH_ORIGINAL },
			tmux: { kind: "attach", id: REATTACH_TMUX.id, name: REATTACH_TMUX.name },
			size: DEFAULT_SIZE,
		});
		assert.deepEqual(fake.calls[1], { method: "close", args: { terminal: row.terminal } });
		assert.equal(fake.calls.length, 2);
		assert.equal(document.querySelector(`[data-reattach-error="${row.terminal}"]`)?.textContent, "");
	});

	it("falls back to a fresh shell in the saved folder only for tmux missing, gone, changed or unverifiable", async () => {
		const refusals = [TMUX_MISSING, TMUX_ATTACH_GONE, TMUX_ATTACH_CHANGED, TMUX_ATTACH_FAILED] as const;
		const rows = refusals.map((code) => reattachRow(`old-${code}`, machine, REATTACH_TMUX));
		const fakes = refusals.map((code) =>
			fakeTerminals({
				openTmux: () => Promise.reject(new PluginError(code, `refused: ${code}`)),
			}),
		);
		const went = refusals.map(() => [] as (TerminalId | undefined)[]);
		page.render(
			rows.map((row, index) => {
				const fake = fakes[index];
				const moved = went[index];
				if (fake === undefined || moved === undefined) {
					throw new Error("missing fake");
				}
				return (
					<ReattachHarness
						key={row.terminal}
						session={session}
						terminals={fake.terminals}
						row={row}
						went={moved}
					/>
				);
			}),
		);
		for (const [index, row] of rows.entries()) {
			const fake = fakes[index];
			const moved = went[index];
			if (fake === undefined || moved === undefined) {
				throw new Error("missing fake");
			}
			await page.user.click(await present(`${reattachFooter(row)} [data-terminals-reattach]`));
			await waitFor(() => assert.deepEqual(moved, ["new-1" as TerminalId]));
			assert.equal(fake.calls[0]?.method, "openTmux", `${row.terminal}: tries tmux first`);
			assert.deepEqual(fake.calls[0]?.args, {
				at: { machine, folder: REATTACH_ORIGINAL },
				tmux: { kind: "attach", id: REATTACH_TMUX.id, name: REATTACH_TMUX.name },
				size: DEFAULT_SIZE,
			});
			assert.equal(fake.calls[1]?.method, "open", `${row.terminal}: opens a fresh shell`);
			assert.deepEqual(fake.calls[1]?.args, {
				at: { machine, folder: REATTACH_ORIGINAL },
				size: DEFAULT_SIZE,
			});
			assert.deepEqual(fake.calls[2], { method: "close", args: { terminal: row.terminal } });
			assert.equal(fake.calls.length, 3);
		}
	});

	it("falls back to the machine's home when tmux and the saved folder are both gone", async () => {
		const row = reattachRow("old", machine, REATTACH_TMUX);
		const fake = fakeTerminals({
			openTmux: () => Promise.reject(new PluginError(TMUX_ATTACH_GONE, "gone")),
			open: (args) => {
				const at = args as { readonly at: { readonly folder?: unknown } };
				return at.at.folder === undefined
					? Promise.resolve({ terminal: "home" as TerminalId })
					: Promise.reject(
							invalid("args", `terminals: the folder ${REATTACH_ORIGINAL} can't be placed: not found`, {
								message: messages.message("folderMissing", REATTACH_ORIGINAL),
							}),
						);
			},
		});
		const went: (TerminalId | undefined)[] = [];
		page.render(<ReattachHarness session={session} terminals={fake.terminals} row={row} went={went} />);
		await page.user.click(await present(`${reattachFooter(row)} [data-terminals-reattach]`));
		await waitFor(() => assert.deepEqual(went, ["home" as TerminalId]));
		assert.deepEqual(
			fake.calls.map(({ method }) => method),
			["openTmux", "open", "open", "close"],
		);
		assert.deepEqual(fake.calls[1]?.args, {
			at: { machine, folder: REATTACH_ORIGINAL },
			size: DEFAULT_SIZE,
		});
		assert.deepEqual(fake.calls[2]?.args, {
			at: { machine },
			size: DEFAULT_SIZE,
		});
		assert.deepEqual(fake.calls[3], { method: "close", args: { terminal: row.terminal } });
		assert.equal(document.querySelector(`[data-reattach-error="${row.terminal}"]`)?.textContent, "");
	});

	it("preserves the ended row when the fresh shell fails for a reason other than its folder", async () => {
		const row = reattachRow("old", machine, REATTACH_TMUX);
		const fake = fakeTerminals({
			openTmux: () => Promise.reject(new PluginError(TMUX_ATTACH_GONE, "gone")),
			open: () => Promise.reject(new Error("terminal daemon unavailable")),
		});
		const went: (TerminalId | undefined)[] = [];
		page.render(<ReattachHarness session={session} terminals={fake.terminals} row={row} went={went} />);
		await page.user.click(await present(`${reattachFooter(row)} [data-terminals-reattach]`));
		await waitFor(() =>
			assert.equal(
				document.querySelector(`[data-reattach-error="${row.terminal}"]`)?.textContent,
				"terminal daemon unavailable",
			),
		);
		assert.deepEqual(
			fake.calls.map(({ method }) => method),
			["openTmux", "open"],
		);
		assert.deepEqual(went, []);
		assert.ok(
			document.querySelector(`${reattachFooter(row)} [data-terminals-reattach]`),
			"Reattach stays when the fresh shell fails",
		);
	});

	it("preserves the ended row when a dropped connection interrupts saved-folder placement", async () => {
		const row = reattachRow("old", machine, REATTACH_TMUX);
		const fake = fakeTerminals({
			openTmux: () => Promise.reject(new PluginError(TMUX_ATTACH_GONE, "gone")),
			open: () => Promise.reject(new PluginError("internal", "placing a folder: connection lost")),
		});
		const went: (TerminalId | undefined)[] = [];
		page.render(<ReattachHarness session={session} terminals={fake.terminals} row={row} went={went} />);
		await page.user.click(await present(`${reattachFooter(row)} [data-terminals-reattach]`));
		await waitFor(() =>
			assert.equal(
				document.querySelector(`[data-reattach-error="${row.terminal}"]`)?.textContent,
				"placing a folder: connection lost",
			),
		);
		assert.deepEqual(
			fake.calls.map(({ method }) => method),
			["openTmux", "open"],
		);
		assert.deepEqual(fake.calls[1]?.args, {
			at: { machine, folder: REATTACH_ORIGINAL },
			size: DEFAULT_SIZE,
		});
		assert.deepEqual(went, []);
		assert.ok(
			document.querySelector(`${reattachFooter(row)} [data-terminals-reattach]`),
			"Reattach stays after a dropped placement",
		);
	});

	it("keeps the ended terminal and its Reattach action on any other open failure", async () => {
		const row = reattachRow("old", machine, REATTACH_TMUX);
		const failures = [
			new PluginError("pi.terminals.other", "terminal open failed (plugin)"),
			new Error("terminal open failed (generic)"),
		];
		let attempt = 0;
		const fake = fakeTerminals({
			openTmux: () => {
				const failure = failures[attempt] ?? failures[1];
				attempt += 1;
				return Promise.reject(failure);
			},
		});
		const went: (TerminalId | undefined)[] = [];
		page.render(<ReattachHarness session={session} terminals={fake.terminals} row={row} went={went} />);
		await page.user.click(await present(`${reattachFooter(row)} [data-terminals-reattach]`));
		await waitFor(() =>
			assert.equal(
				document.querySelector(`[data-reattach-error="${row.terminal}"]`)?.textContent,
				"terminal open failed (plugin)",
			),
		);
		assert.ok(
			document.querySelector(`${reattachFooter(row)} [data-terminals-reattach]`),
			"Reattach stays after a plugin failure",
		);
		await page.user.click(await present(`${reattachFooter(row)} [data-terminals-reattach]`));
		await waitFor(() =>
			assert.equal(
				document.querySelector(`[data-reattach-error="${row.terminal}"]`)?.textContent,
				"terminal open failed (generic)",
			),
		);
		assert.ok(
			document.querySelector(`${reattachFooter(row)} [data-terminals-reattach]`),
			"Reattach stays after a generic failure",
		);
		assert.deepEqual(
			fake.calls.map(({ method }) => method),
			["openTmux", "openTmux"],
		);
		assert.deepEqual(went, []);
	});

	it("offers Start again here to a plain ended terminal and no Reattach", async () => {
		const row = reattachRow("plain", machine);
		const fake = fakeTerminals();
		page.render(<ReattachHarness session={session} terminals={fake.terminals} row={row} went={[]} />);
		await present(`${reattachFooter(row)} [data-terminals-again]`);
		assert.ok(absent(`${reattachFooter(row)} [data-terminals-reattach]`), "no Reattach on a plain ended terminal");
	});
});
