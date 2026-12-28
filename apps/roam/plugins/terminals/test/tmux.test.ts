// The terminals plugin's tmux actions (`Terminals.tmuxSessions`, `openTmux`) on Pi Roam's real server through a private
// tmux socket: a machine with tmux reports its live sessions by id and exact name (none before a server runs), a new
// session keeps any language or punctuation and starts in the chosen folder, attaching by id joins the existing session
// at machine home (even if its Roam folder is gone), a dotted name beside an underscore one either coexists or is refused
// by older tmux without attaching to it, and both calls need Use on the machine. The socket and HOME are the case's
// own; no live session is touched.

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { refused, within } from "@earendil-works/pi-roam/v1/testing";
import { eventually } from "../../../test/until.ts";
import type { TerminalId } from "../contract.ts";
import { access, as, attachTo, done, here, signedIn, someone, type World, world } from "./server-world.ts";
import { nativeTmux, type TmuxFixture, tmuxFixture } from "./tmux-fixture.ts";

const skip = nativeTmux() === undefined ? "tmux isn't installed on this machine" : false;

await describe("tmux sessions", { skip }, async () => {
	let tmuxServer: TmuxFixture | undefined;
	let testWorld: World | undefined;
	before(async () => {
		tmuxServer = await tmuxFixture();
		testWorld = await world();
	});
	after(async () => {
		try {
			if (testWorld !== undefined) {
				await done(testWorld);
			}
		} finally {
			await tmuxServer?.cleanup();
		}
	});
	const setup = () => {
		assert.ok(tmuxServer !== undefined && testWorld !== undefined);
		return { tmux: tmuxServer, stage: testWorld };
	};
	const sessions = async () => {
		const { stage } = setup();
		return as(stage, stage.owner, (terminals, ctx) => terminals.tmuxSessions({ machine: stage.device }, ctx));
	};
	const rowFor = async (terminal: TerminalId) => {
		const { stage } = setup();
		return as(stage, stage.owner, async (terminals, ctx) => {
			const list = await until(
				terminals.terminals,
				(value) => value.rows.some((row) => row.terminal === terminal),
				within("its terminal row", ctx),
			);
			const row = list.rows.find((each) => each.terminal === terminal);
			assert.ok(row !== undefined);
			return row;
		});
	};
	const attach = async (terminal: TerminalId) => {
		const { stage } = setup();
		const who = await signedIn(stage, stage.owner);
		const { url } = await as(stage, who, (terminals, ctx) => terminals.attach({ terminal }, ctx));
		const page = await attachTo(stage, url);
		await eventually(
			() => page.messages.length,
			(count) => count > 0,
		);
		return page;
	};
	const rowsOf = async () => {
		const { stage } = setup();
		return as(stage, stage.owner, (terminals, ctx) =>
			until(terminals.terminals, () => true, within("the terminal list", ctx)),
		);
	};

	await it("reports tmux available with no sessions before a server runs", async () => {
		assert.deepEqual(await sessions(), { available: true, sessions: [] });
	});

	await it("lists exact names and creates a new session with any language or punctuation in the chosen folder", async () => {
		const { tmux, stage } = setup();
		const existing = "existing café + 'quotes' $HOME";
		const long = `long-${"x".repeat(300)}`;
		tmux.create(existing);
		tmux.create(long);
		const listed = await sessions();
		assert.equal(listed.available, true);
		const names = new Set(listed.sessions.map((session) => session.name));
		assert.ok(names.has(existing));
		assert.ok(names.has(long));
		assert.ok(listed.sessions.every((session) => /^\$[0-9]+$/.test(session.id)));
		const name = "café + テスト 'x' $HOME; echo no";
		const opened = await as(stage, stage.owner, (terminals, ctx) =>
			terminals.openTmux({ at: here(stage), tmux: { kind: "new", name }, size: { cols: 80, rows: 24 } }, ctx),
		);
		await eventually(
			() => tmux.has(name),
			(has) => has,
		);
		assert.equal((await rowFor(opened.terminal)).name, name);
		const folder = tmux.run(["display-message", "-p", "-t", `=${name}:`, "#{pane_current_path}"]).trim();
		assert.equal(folder, stage.dir);
		const page = await attach(opened.terminal);
		page.socket.send(new TextEncoder().encode("echo TMUX-$((2+3))\r"));
		await eventually(
			() => page.text(),
			(text) => text.includes("TMUX-5"),
		);
		page.socket.close();
	});

	await it("creates tmux sessions with literal # and trailing ; in names and folders", async () => {
		const { tmux, stage } = setup();
		const cases = [
			{ name: "build##1", folder: join(stage.dir, "dir##x") },
			{ name: "work;", folder: join(stage.dir, "dir##x") },
			{ name: "#[a]", folder: join(stage.dir, "#[a]") },
		];
		const made: { readonly name: string; readonly folder: string; readonly terminal: TerminalId }[] = [];
		for (const each of cases) {
			await mkdir(each.folder, { recursive: true });
			const opened = await as(stage, stage.owner, (terminals, ctx) =>
				terminals.openTmux(
					{
						at: { machine: stage.device, folder: each.folder },
						tmux: { kind: "new", name: each.name },
						size: { cols: 80, rows: 24 },
					},
					ctx,
				),
			);
			made.push({ ...each, terminal: opened.terminal });
		}
		const listed = await sessions();
		for (const each of made) {
			assert.equal((await rowFor(each.terminal)).name, each.name);
			const session = listed.sessions.find((candidate) => candidate.name === each.name);
			assert.ok(session !== undefined, `tmux lists ${JSON.stringify(each.name)} exactly`);
			const cwd = tmux.run(["display-message", "-p", "-t", `=${session.id}:`, "#{pane_current_path}"]).trim();
			assert.equal(cwd, each.folder);
			const attached = await as(stage, stage.owner, (terminals, ctx) =>
				terminals.openTmux(
					{
						at: { machine: stage.device },
						tmux: { kind: "attach", id: session.id, name: session.name },
						size: { cols: 80, rows: 24 },
					},
					ctx,
				),
			);
			assert.equal((await rowFor(attached.terminal)).name, each.name);
		}
	});

	await it("lists and attaches sessions beyond the old 64 KiB stdout cutoff", async () => {
		const { tmux, stage } = setup();
		const longNames = Array.from({ length: 6 }, (_, index) => `beyond-${index}-${"x".repeat(15_000)}`);
		const listing = () => tmux.run(["list-sessions", "-F", "#{session_id}\t#{session_name}\t#{session_attached}"]);
		try {
			for (const name of longNames) {
				tmux.create(name);
			}
			const raw = listing();
			const last = longNames.at(-1);
			assert.ok(last !== undefined);
			assert.ok(raw.length > 64 * 1024);
			assert.ok(raw.indexOf(last) > 64 * 1024);
			const listed = await sessions();
			const byName = new Map(listed.sessions.map((session) => [session.name, session]));
			for (const name of longNames) {
				assert.ok(byName.has(name));
			}
			const target = byName.get(last);
			assert.ok(target !== undefined);
			const attached = await as(stage, stage.owner, (terminals, ctx) =>
				terminals.openTmux(
					{
						at: { machine: stage.device },
						tmux: { kind: "attach", id: target.id, name: target.name },
						size: { cols: 80, rows: 24 },
					},
					ctx,
				),
			);
			assert.equal((await rowFor(attached.terminal)).name, last);
		} finally {
			let remaining = "";
			try {
				remaining = listing();
			} catch {
				// No tmux server remains.
			}
			for (const line of remaining.split("\n").filter((entry) => entry !== "")) {
				const [id, name] = line.split("\t");
				if (longNames.includes(name)) {
					tmux.run(["kill-session", "-t", id]);
				}
			}
		}
	});

	await it("finds tmux as soon as either shell probe answers, without waiting for a stalled shell", async (t) => {
		const { tmux, stage } = setup();
		const keep = (await stage.server.host.registry(MachineConnections, context)).value;
		const machine = await keep.reach(stage.device, ThisDevice.name, context);
		assert.ok(machine !== undefined);
		const realExec = machine.env.exec.bind(machine.env);
		type ExecParameters = Parameters<typeof machine.env.exec>;
		let stalledAborted = false;
		t.mock.method(
			machine.env,
			"exec",
			(command: ExecParameters[0], options: ExecParameters[1], ctx: ExecParameters[2]) => {
				const argv = typeof command === "string" ? [command] : command;
				if (argv[0] === "tmux" && argv[1] === "-V") {
					return realExec([join(stage.dir, "missing-tmux"), "-V"], options, ctx);
				}
				if (argv[0] === "sh" && argv[1] === "-c" && argv[2]?.includes("for candidate")) {
					return Promise.resolve({ ok: true, value: { exitCode: 0 } });
				}
				if (argv[0] === "sh" && argv[1] === "-lc") {
					options?.onOutput?.(`${"p".repeat(5000)}\n`, ctx, { stream: "stdout" });
					options?.onOutput?.(`${tmux.native}\n`, ctx, { stream: "stdout" });
					return Promise.resolve({ ok: true, value: { exitCode: 0 } });
				}
				if (argv[0] === "sh" && argv[1] === "-c") {
					return new Promise<never>((_resolve, reject) => {
						const timer = setTimeout(() => reject(new Error("stalled probe was not aborted")), 1500);
						ctx.abortSignal?.addEventListener(
							"abort",
							() => {
								stalledAborted = true;
								clearTimeout(timer);
								reject(new Error("aborted"));
							},
							{ once: true },
						);
					});
				}
				return realExec(command, options, ctx);
			},
		);
		const started = Date.now();
		const listed = await sessions();
		const elapsed = Date.now() - started;
		assert.equal(listed.available, true);
		assert.ok(elapsed < 1000, `waited ${elapsed} ms for the stalled shell probe`);
		assert.equal(stalledAborted, true);
	});

	await it("attaches to an existing session by id and handles a dotted name beside an underscore one", async () => {
		const { tmux, stage } = setup();
		const existing = "shared café + 'q'";
		tmux.create(existing);
		await eventually(
			() => tmux.run(["capture-pane", "-p", "-t", `=${existing}:`]),
			(pane) => pane.trim() !== "",
		);
		tmux.run(["send-keys", "-t", `=${existing}:`, "echo EXISTING-$((6*7))", "Enter"]);
		await eventually(
			() => tmux.run(["capture-pane", "-p", "-t", `=${existing}:`]),
			(pane) => pane.includes("EXISTING-42"),
		);
		const listed = await sessions();
		const session = listed.sessions.find((each) => each.name === existing);
		assert.ok(session !== undefined);
		const attached = await as(stage, stage.owner, (terminals, ctx) =>
			terminals.openTmux(
				{
					at: { machine: stage.device },
					tmux: { kind: "attach", id: session.id, name: session.name },
					size: { cols: 80, rows: 24 },
				},
				ctx,
			),
		);
		assert.equal((await rowFor(attached.terminal)).name, existing);
		const page = await attach(attached.terminal);
		await eventually(
			() => page.text(),
			(text) => text.includes("EXISTING-42"),
		);
		page.socket.close();
		tmux.create("release_1");
		const countBefore = (await rowsOf()).rows.length;
		let dotted: { readonly terminal: TerminalId } | undefined;
		let refusal: unknown;
		try {
			dotted = await as(stage, stage.owner, (terminals, ctx) =>
				terminals.openTmux(
					{ at: here(stage), tmux: { kind: "new", name: "release.1" }, size: { cols: 80, rows: 24 } },
					ctx,
				),
			);
		} catch (error: unknown) {
			refusal = error;
		}
		if (dotted !== undefined) {
			// tmux >= 3.6 keeps `release.1` beside `release_1`.
			await eventually(
				() => tmux.has("release.1"),
				(has) => has,
			);
			assert.equal((await rowFor(dotted.terminal)).name, "release.1");
			assert.equal(tmux.has("release_1"), true);
			const afterList = await sessions();
			assert.ok(afterList.sessions.some((each) => each.name === "release.1"));
			assert.ok(afterList.sessions.some((each) => each.name === "release_1"));
		} else {
			// Older tmux refuses the normalized duplicate before attaching to `release_1`.
			assert.ok(refusal instanceof Error);
			assert.match(refusal.message, /terminals: tmux new-session "release\.1" failed: /);
			assert.match(refusal.message, /duplicate/i);
			assert.equal(tmux.has("release.1"), false);
			assert.equal(tmux.has("release_1"), true);
			assert.equal((await rowsOf()).rows.length, countBefore);
			const attachedClients = tmux.run(["display-message", "-p", "-t", "=release_1:", "#{session_attached}"]).trim();
			assert.equal(attachedClients, "0");
		}
	});

	await it("returns tmux's duplicate name error and opens no terminal", async () => {
		const { tmux, stage } = setup();
		tmux.create("duplicate");
		const countBefore = (await rowsOf()).rows.length;
		await assert.rejects(
			as(stage, stage.owner, (terminals, ctx) =>
				terminals.openTmux(
					{ at: here(stage), tmux: { kind: "new", name: "duplicate" }, size: { cols: 80, rows: 24 } },
					ctx,
				),
			),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /duplicate session: duplicate/);
				return true;
			},
		);
		assert.equal((await rowsOf()).rows.length, countBefore);
		assert.equal(tmux.list().filter((name) => name === "duplicate").length, 1);
	});

	await it("attaches to a session whose name has leading and trailing spaces", async () => {
		const { tmux, stage } = setup();
		const spaced = " padded ";
		tmux.create(spaced);
		const listed = await sessions();
		const session = listed.sessions.find((each) => each.name === spaced);
		assert.ok(session !== undefined);
		const opened = await as(stage, stage.owner, (terminals, ctx) =>
			terminals.openTmux(
				{
					at: { machine: stage.device },
					tmux: { kind: "attach", id: session.id, name: session.name },
					size: { cols: 80, rows: 24 },
				},
				ctx,
			),
		);
		assert.equal((await rowFor(opened.terminal)).name, spaced);
	});

	await it("needs Use on the machine for both listing and opening", async () => {
		const { stage } = setup();
		const ann = await signedIn(stage, await someone(stage, "Ann"));
		await access(stage, ann, "read");
		await as(stage, ann, async (terminals, ctx) => {
			await refused(terminals.tmuxSessions({ machine: stage.device }, ctx), "forbidden", "noUse");
			await refused(
				terminals.openTmux(
					{ at: here(stage), tmux: { kind: "new", name: "mine" }, size: { cols: 80, rows: 24 } },
					ctx,
				),
				"forbidden",
				"noUse",
			);
		});
	});

	await it("refuses an attach when the selected session exited or its id now names another session", async () => {
		const { tmux, stage } = setup();
		tmux.run(["kill-server"]);
		tmux.create("old");
		const oldListed = await sessions();
		const oldSession = oldListed.sessions.find((each) => each.name === "old");
		assert.ok(oldSession !== undefined);
		tmux.run(["kill-server"]);
		tmux.create("new");
		const afterRestart = await sessions();
		const recycled = afterRestart.sessions.find((each) => each.name === "new");
		assert.ok(recycled !== undefined);
		assert.equal(recycled.id, oldSession.id);
		const countBefore = (await rowsOf()).rows.length;
		await assert.rejects(
			as(stage, stage.owner, (terminals, ctx) =>
				terminals.openTmux(
					{
						at: { machine: stage.device },
						tmux: { kind: "attach", id: oldSession.id, name: oldSession.name },
						size: { cols: 80, rows: 24 },
					},
					ctx,
				),
			),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal(error.message, `terminals: tmux session ${oldSession.id} is "new", not "old"`);
				return true;
			},
		);
		assert.equal((await rowsOf()).rows.length, countBefore);
		assert.equal(tmux.run(["display-message", "-p", "-t", "=new:", "#{session_attached}"]).trim(), "0");
		tmux.run(["kill-server"]);
		const goneBefore = (await rowsOf()).rows.length;
		await assert.rejects(
			as(stage, stage.owner, (terminals, ctx) =>
				terminals.openTmux(
					{
						at: { machine: stage.device },
						tmux: { kind: "attach", id: oldSession.id, name: oldSession.name },
						size: { cols: 80, rows: 24 },
					},
					ctx,
				),
			),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal(error.message, `terminals: tmux session ${oldSession.id} is no longer running`);
				return true;
			},
		);
		assert.equal((await rowsOf()).rows.length, goneBefore);
	});
});
