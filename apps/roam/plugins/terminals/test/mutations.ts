// The mutation check (testing.md rule 12; `test/mutate.ts`) for the terminals plugin's rules of who may do what: a
// person with Read alone on a terminal's machine watches it (their keys dropped, their acknowledgements kept, never
// driving the size), attaches with Read but opens, closes, renames, sizes and colours only with Use, a resize of an
// ended drive sizes nothing, an ended program's screen keeps its size, a close or open cut while it waited does
// nothing, the mouse merely moving takes no size, and an attached socket ends when every access goes and is attached
// again when the access changes or can't be followed, taking no key and no drive once it began to close; an
// unconfirmed agent send isn't repeated, an interrupted viewer cannot send more of its queue, and a legacy paste
// burst that won't drain interrupts the socket; the pane's
// view starts over at a change of access, and a watcher pans over a screen larger than the pane. Its server cases need
// the pi-env daemon (`npm --prefix packages/env run build:daemon`), its pane cases `PI_ROAM_BROWSER_TESTS=1` and
// `CHROMIUM_BIN`. Run by hand, not by `npm test`:
//   node --conditions=source --disable-warning=ExperimentalWarning plugins/terminals/test/mutations.ts [--rule=<rule>...]

import { type Mutation, mutate } from "../../../test/mutate.ts";

const T = "plugins/terminals";
const VIEWER = [`${T}/test/viewer.test.ts`];
const OBJECT = [`${T}/test/terminals-object.test.ts`];
// In a browser: `PI_ROAM_BROWSER_TESTS=1` and `CHROMIUM_BIN`.
const WATCHING = [`${T}/test/pane-watching.test.ts`];
const PANE = [`${T}/test/pane.test.ts`];
const ATTACH = [`${T}/test/attach.test.ts`];

/** The mutations, one per rule. */
const MUTATIONS: readonly Mutation[] = [
	{
		rule: "a watcher's keys don't take the drive",
		file: `${T}/viewer.ts`,
		find: 'if (this.#access !== "use") return;',
		replace: "",
		tests: VIEWER,
		fails: "a watcher's input took the drive",
	},
	{
		rule: "a watcher never drives the terminal's size",
		file: `${T}/running.ts`,
		find: "if (alone?.uses) this.#drive(alone);",
		replace: "if (alone !== undefined) this.#drive(alone);",
		tests: VIEWER,
		fails: "a watcher drove the terminal",
	},
	{
		rule: "a resize of an ended drive sizes nothing",
		file: `${T}/running.ts`,
		find: "if (this.#driver?.drive === drive) this.resize(cols, rows);",
		replace: "this.resize(cols, rows);",
		tests: VIEWER,
		fails: "a resize of an ended drive sized the terminal",
	},
	{
		rule: "a resize needs Use on the machine",
		file: `${T}/terminals-object.ts`,
		find: "const resizing = await usable(terminal, ctx);",
		replace: "const resizing = find(terminal);",
		tests: OBJECT,
	},
	{
		rule: "colours need Use on the machine",
		file: `${T}/terminals-object.ts`,
		find: "(await usable(terminal, ctx)).theme({ foreground, background });",
		replace: "find(terminal).theme({ foreground, background });",
		tests: OBJECT,
	},
	{
		rule: "a close cut while it asked the machine kills nothing",
		file: `${T}/terminals-object.ts`,
		find: `// Cut while the machine was asked: the call was answered already, nothing is killed.
					ctx.abortSignal?.throwIfAborted();`,
		replace: "",
		tests: OBJECT,
	},
	{
		rule: "a person with Read attaches, one with no access is refused",
		file: `${T}/terminals-object.ts`,
		find: 'if (machineAccess(caller, answer) === "none") {',
		replace: 'if (machineAccess(caller, answer) !== "use") {',
		tests: OBJECT,
	},
	{
		rule: "an attach is refused to a person with no access to the machine",
		file: `${T}/terminals-object.ts`,
		find: 'if (machineAccess(caller, answer) === "none") {',
		replace: 'if (caller.kind === "server") {',
		tests: OBJECT,
	},
	{
		rule: "opening needs Use on the machine",
		file: `${T}/terminals-object.ts`,
		find: "await checkUse(things, session, at.machine, caller, ctx);",
		replace: "// opening needs Use: check removed",
		tests: OBJECT,
	},
	{
		rule: "an attached socket ends for good once every access goes",
		file: `${T}/attach.ts`,
		find: 'if (now === "none") lost.abort();',
		replace: 'if (now === "none") socket.close(CLOSE_ACCESS, "access");',
		tests: OBJECT,
	},
	{
		rule: "an attached socket ends to be attached again when the access changes",
		file: `${T}/attach.ts`,
		find: 'else if (now !== access) socket.close(CLOSE_ACCESS, "access");',
		replace: "",
		tests: OBJECT,
	},
	{
		rule: "a view refused for want of access starts over when the access changes",
		file: `${T}/terminals-pane.tsx`,
		// The source's template literal, spelled in pieces: no placeholder in a string here.
		find: "key={`$" + "{shown.terminal}:$" + "{access}`}",
		replace: "key={shown.terminal}",
		tests: WATCHING,
	},
	{
		rule: "a watcher's screen larger than the pane pans",
		file: `${T}/terminal-session.ts`,
		find: 'area.toggleAttribute("data-pans", area.scrollWidth > area.clientWidth || area.scrollHeight > area.clientHeight);',
		replace: "",
		tests: WATCHING,
	},
	{
		rule: "an attached socket is attached again when a read of the rule fails",
		file: `${T}/attach.ts`,
		find: `if (call.kind === "failed") {
			socket.close(CLOSE_ACCESS, "access");`,
		replace: 'if (call.kind === "failed") {',
		tests: ATTACH,
		fails: "a failed read left the socket open",
	},
	{
		rule: "an attached socket is attached again when its watch of the rule ended",
		file: `${T}/attach.ts`,
		find: 'if (ended.kind !== "stopped") socket.close(CLOSE_ACCESS, "access");',
		replace: "",
		tests: ATTACH,
		fails: "an ended watch left the socket open",
	},
	{
		rule: "an open cut before its row is written opens nothing",
		file: `${T}/host.ts`,
		find: "opening.cut?.throwIfAborted();",
		replace: "",
		tests: OBJECT,
	},
	{
		rule: "an ended program's final screen keeps its size",
		file: `${T}/running.ts`,
		find: "if (this.#closed || this.ended || (this.#vt.cols === cols && this.#vt.rows === rows)) return;",
		replace: "if (this.#closed || (this.#vt.cols === cols && this.#vt.rows === rows)) return;",
		tests: VIEWER,
		fails: "an ended terminal was resized",
	},
	{
		rule: "the mouse merely moving takes no size",
		file: `${T}/terminal-session.ts`,
		find: "if (this.#drive !== undefined) this.#report(bytes);",
		replace: "this.#report(bytes);",
		tests: PANE,
		fails: "a move of Ben's mouse took the size",
	},
	{
		rule: "new input from a closing socket doesn't take the drive",
		file: `${T}/viewer.ts`,
		find: `		if (!this.#open()) return;
		if (binary) {`,
		replace: "		if (binary) {",
		tests: VIEWER,
		fails: "a closing socket drove",
	},
	{
		rule: "queued input is not sent once a socket starts closing",
		file: `${T}/running.ts`,
		find: 'if (!viewer.uses) throw new Error("Terminal viewer closed");',
		replace: "",
		tests: VIEWER,
		fails: "a closing viewer's queued input reached the program",
	},
	{
		rule: "an unconfirmed agent send isn't repeated",
		file: `${T}/host.ts`,
		find: "if (!started) await this.#store.dropCall({ session, key }, ctx);",
		replace: "await this.#store.dropCall({ session, key }, ctx);",
		tests: [`${T}/test/tools-object.test.ts`],
		fails: "an unconfirmed input must not be retried",
	},
	{
		rule: "a failed viewer write stops queued input before the next write",
		file: `${T}/running.ts`,
		find: "if (this.#writing === input) input.hooks?.interrupted?.();",
		replace: "",
		tests: [`${T}/test/tools-object.test.ts`],
		fails: "queued input escaped from an interrupted viewer",
	},
	{
		rule: "a detached viewer with an unconfirmed write can't pass queued input to the next attachment",
		file: `${T}/running.ts`,
		find: "this.#writing?.hooks?.interrupted?.();",
		replace: "",
		tests: VIEWER,
		fails: "the next attachment took part of the interrupted input",
	},
	{
		rule: "legacy input interrupts on a second waiting large paste",
		file: `${T}/viewer.ts`,
		find: "if (this.#legacyPaste) return undefined;",
		replace: "",
		tests: [`${T}/test/tools-object.test.ts`],
		fails: "unchecked input was accepted during an outage",
	},
	{
		rule: "a closing socket is never handed the drive",
		file: `${T}/viewer.ts`,
		find: 'return this.#access === "use" && this.#open() && !this.#inputLife.signal.aborted;',
		replace: 'return this.#access === "use";',
		tests: VIEWER,
		fails: "a closing socket took a drive",
	},
];

await mutate(MUTATIONS);
