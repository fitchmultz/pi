// `TerminalTools { session }` (`tools-object.ts`, `output-wait.ts`), on Pi Roam's real server through this machine's
// pi-env daemon, held as the session's own worker. Pins: only the session's own worker is admitted; a terminal opens
// with its command typed once the prompt is out, read from its start; a keyed write is done once, also when its caller
// gave up halfway (a worker's restart), and a rerun reads again; a read or a send reads from a given offset
// (`cursor`'s); a call names a terminal by window or by id; reads answer the output since the last read, after a wait
// for quiet, a match (case ignored when asked), the program's end, or a timeout (no error); tmux keys reach the program
// in its modes (C-c stops a job); a new terminal opens only on a machine one of the session's conversations works on,
// with Work there; the agents' running terminals are bounded. Its declaration changes only with its version.
//
// One server for the file's cases: each case works in a session, project and folder of its own (its terminals, keys,
// roles and bound are the session's), and none changes what they share (Pi, This device, the server's plugins).

import assert from "node:assert/strict";
import { once } from "node:events";
import { after, afterEach, before, beforeEach, describe, it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { RemoteTerminal } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { ids, refused, type TestServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { BY } from "../../../test/things/kind-server.ts";
import { eventually } from "../../../test/until.ts";
import { liveHost, RunningTerminalsRegistry } from "../host.ts";
import { TerminalTools } from "../own.ts";
import type { RunningTerminal } from "../running.ts";
import { CLOSE_RESTART, INPUT_CHUNK } from "../socket-protocol.ts";
import {
	as,
	asAgents,
	attachTo,
	closeServer,
	keptIn,
	leave,
	sessionOn,
	signedIn,
	terminalsServer,
	type World,
} from "./server-world.ts";

let server: TestServer;
let w: World;

before(async () => {
	server = await terminalsServer();
});

after(async () => {
	if (server !== undefined) await closeServer(server);
});

beforeEach(async () => {
	w = await sessionOn(server);
});

afterEach(() => leave(w));

/** Window 1 as the model names it. */
const W1 = { kind: "window", window: 1 } as const;

/** A short wait for quiet output. */
const QUIET = { until: "quiet", quietMs: 300, timeoutMs: 20_000 } as const;

/** Waits until the plain output matches `pattern`. */
const match = (pattern: string, ignoreCase = false) =>
	({ until: "match", pattern, ignoreCase, timeoutMs: 60_000 }) as const;

/** Opens window 1 at the session's location as the agents, under key `key`. */
function open(key = "open-1", command?: string) {
	return asAgents(w, (tools, ctx) =>
		tools.open(
			{
				key,
				location: { machine: w.device, folder: ids.folder(w.dir) },
				...(command === undefined ? {} : { command }),
				wait: command === undefined ? QUIET : match("ready-\\d"),
			},
			ctx,
		),
	);
}

/** The live terminal host served by the test server. */
async function terminalHost() {
	const registry = await server.host.registry(RunningTerminalsRegistry, context);
	return liveHost(await until(registry, (value) => value.kind === "live", context));
}

/** Window 1's real attachment; only the daemon's next attach is held, not the server or the PTY. */
async function detach(t: TestContext) {
	const host = await terminalHost();
	const [running] = host.ofSession(w.session);
	assert.ok(running?.attachment);
	const keeper = await server.host.registry(MachineConnections, context);
	const machine = await keeper.value.reach(w.device, ThisDevice.name, context);
	assert.ok(machine?.terminals);
	const attach = machine.terminals.attach;
	const reconnect = Promise.withResolvers<void>();
	t.after(() => reconnect.resolve());
	t.mock.method(machine.terminals, "attach", async (options: Parameters<typeof attach>[0]) => {
		await reconnect.promise;
		return attach(options);
	});
	running.attachment.detach();
	await eventually(
		() => running.reachable,
		(reachable) => !reachable,
	);
	return { running, reconnect: reconnect.resolve };
}

/** Observe a call entering the real input path, including whether it ends before any attachment can take it. */
function observeWrite(t: TestContext, running: RunningTerminal) {
	const next = Promise.withResolvers<{ readonly written: Promise<void> }>();
	const write = running.write.bind(running);
	t.mock.method(running, "write", (...args: Parameters<typeof write>) => {
		const written = write(...args);
		next.resolve({ written });
		return written;
	});
	return next.promise;
}

/** Inject loss of the response only, after the real daemon has confirmed the first write. */
function loseInputAcknowledgement(t: TestContext, attachment: RemoteTerminal) {
	const write = attachment.write.bind(attachment);
	t.mock.method(
		attachment,
		"write",
		async (data: Uint8Array | string) => {
			await write(data);
			throw new Error("lost input acknowledgement");
		},
		{ times: 1 },
	);
}

/** Let the first real write reach the machine, then hold its response. */
function holdInputAcknowledgement(t: TestContext, attachment: RemoteTerminal) {
	const write = attachment.write.bind(attachment);
	const accepted = Promise.withResolvers<void>();
	const response = Promise.withResolvers<void>();
	t.after(() => response.resolve());
	t.mock.method(
		attachment,
		"write",
		async (data: Uint8Array | string) => {
			await write(data);
			accepted.resolve();
			return response.promise;
		},
		{ times: 1 },
	);
	return { accepted: accepted.promise, response };
}

/** A program that counts what reached its raw PTY, without shell line limits or echo. */
async function rawCounter() {
	const { waited } = await open(
		"open-1",
		`stty raw -echo; exec "${process.execPath}" -e 'let n = 0; process.stdin.on("data", bytes => { for (const b of bytes) { if (b === 33) console.log("bytes-" + n); else n++; } }); console.log("ready-" + 1);'`,
	);
	assert.equal(waited, "match");
}

/** A browser-signed attach socket before the optional input acknowledgement negotiation. */
async function terminalViewer(t: TestContext, running: RunningTerminal) {
	const person = await signedIn(w, w.owner);
	const { url } = await as(w, person, (terminals, ctx) => terminals.attach({ terminal: running.row.terminal }, ctx));
	const viewer = await attachTo(w, url);
	t.after(() => viewer.socket.close());
	await eventually(
		() => viewer.messages.length,
		(count) => count > 0,
	);
	return viewer;
}

/** The server has processed earlier frames when it answers this control ping or initiates a close. */
function frameFence({ socket, closed }: Awaited<ReturnType<typeof terminalViewer>>): Promise<"pong" | number> {
	const pong = once(socket, "pong").then(() => "pong" as const);
	socket.ping();
	return Promise.race([pong, closed]);
}

/** Asks the raw program for its count after earlier input on the same terminal. */
function byteCount() {
	return asAgents(w, (tools, ctx) =>
		tools.send({ key: "marker", target: W1, keys: ["!"], wait: match("^bytes-\\d+$") }, ctx),
	);
}

describe("admission", () => {
	it("admits the session's own worker only", async () => {
		await refused(
			w.server.host.root(async (ctx) => void (await ctx.get(TerminalTools, { session: w.session })), context, {
				principal: w.owner,
			}),
		);
		await refused(
			w.server.host.root(async (ctx) => void (await ctx.get(TerminalTools, { session: w.session })), context, {
				principal: { kind: "worker", session: ids.session("another") },
			}),
		);
	});
});

describe("opening", () => {
	it("types the command once the prompt is out and reads from the start", async () => {
		const read = await open("open-1", "echo ready-$((1+2))");
		assert.equal(read.window, 1);
		assert.equal(read.running, true);
		assert.equal(read.waited, "match");
		assert.match(read.output, /ready-3/);
		const { windows } = await asAgents(w, (tools, ctx) => tools.list({}, ctx));
		assert.deepEqual(
			windows.map(({ window, opener, location }) => ({ window, opener, location })),
			[{ window: 1, opener: "agent", location: { machine: w.device, folder: w.dir } }],
		);
	});

	it("opens once per key: a rerun reads the terminal the first opened", async () => {
		const first = await open("same");
		const again = await open("same");
		assert.equal(again.terminal, first.terminal);
		assert.equal((await keptIn(w)).length, 1);
	});

	it("does not reopen and retype a command whose input acknowledgement was lost", async (t) => {
		const host = await terminalHost();
		const openWindow = host.open.bind(host);
		t.mock.method(host, "open", async (...args: Parameters<typeof openWindow>) => {
			const opened = await openWindow(...args);
			assert.ok(opened.attachment);
			loseInputAcknowledgement(t, opened.attachment);
			return opened;
		});
		await assert.rejects(open("same", "echo ready-$((1+2))"), /lost input acknowledgement/);
		const read = await asAgents(w, (tools, ctx) => tools.read({ target: W1, wait: match("^ready-3$") }, ctx));
		assert.match(read.output, /^ready-3$/m, "the first command actually ran");
		await asAgents(w, (tools, ctx) =>
			refused(
				tools.open({ key: "same", location: { machine: w.device, folder: ids.folder(w.dir) } }, ctx),
				"invalid",
				"interrupted",
			),
		);
		assert.equal((await keptIn(w)).length, 1);
	});

	it("finishes an open whose caller gave up, and a rerun with its key reads it", async () => {
		const gaveUp = new AbortController();
		const cut = asAgents(w, (tools, ctx) =>
			tools.open(
				{
					key: "cut",
					location: { machine: w.device, folder: ids.folder(w.dir) },
					command: "sleep 1000",
					wait: match("never-printed"),
				},
				withAbortSignal(gaveUp.signal, ctx),
			),
		);
		await eventually(
			() => keptIn(w),
			(kept) => kept.length === 1,
		);
		gaveUp.abort();
		await assert.rejects(cut);
		const again = await asAgents(w, (tools, ctx) =>
			tools.open(
				{
					key: "cut",
					location: { machine: w.device, folder: ids.folder(w.dir) },
					wait: { until: "quiet", quietMs: 300, timeoutMs: 20_000 },
				},
				ctx,
			),
		);
		assert.equal(again.window, 1);
		const { windows } = await asAgents(w, (tools, ctx) => tools.list({}, ctx));
		assert.deepEqual(
			windows.map(({ window, foreground }) => ({ window, foreground })),
			[{ window: 1, foreground: "sleep" }],
		);
	});

	it("refuses a machine no conversation of the session works on", async () => {
		const elsewhere = { machine: ids.thing("elsewhere", Machine), folder: ids.folder(w.dir) };
		await asAgents(w, (tools, ctx) =>
			refused(tools.open({ key: "k", location: elsewhere, wait: QUIET }, ctx), "invalid", "notWorkedOn"),
		);
	});

	it("refuses a machine the agents may not work on", async () => {
		await w.server.host.root(async (ctx) => {
			const things = await thingsStore(w.server.host, ctx);
			const party = { kind: "agent", session: w.session } as const;
			await things.setRole({ workspace: w.session, party, role: "none", source: BY, by: BY }, ctx);
		}, context);
		await refused(open("k"));
	});

	it("bounds the agents' running terminals", async () => {
		for (let at = 1; at <= 8; at++) await open(`open-${at}`);
		await refused(open("open-9"), "invalid", "tooManyTerminals");
	});
});

describe("sending", () => {
	it("waits for reattachment, survives a caller restart, and delivers a large send once", async (t) => {
		await rawCounter();
		const { running, reconnect } = await detach(t);
		const next = observeWrite(t, running);
		const keys = ["x".repeat(32 * 1024), "x".repeat(33 * 1024)];
		const send = (signal?: AbortSignal) =>
			asAgents(w, (tools, ctx) =>
				tools.send(
					{ key: "send-reconnect", target: W1, keys },
					signal === undefined ? ctx : withAbortSignal(signal, ctx),
				),
			);
		const caller = new AbortController();
		const cut = send(caller.signal);
		const { written } = await Promise.race([next, cut.then(() => assert.fail("send returned without writing"))]);
		const atTurnEnd = new Promise<string>((resolve) => setImmediate(resolve, "waiting"));
		assert.equal(
			await Promise.race([written.then(() => "sent"), atTurnEnd]),
			"waiting",
			"input acknowledged offline",
		);
		caller.abort();
		await assert.rejects(cut);
		const retry = send();
		reconnect();
		await retry;
		const marker = await asAgents(w, (tools, ctx) =>
			tools.send({ key: "marker", target: W1, keys: ["!"], wait: match("^bytes-\\d+$") }, ctx),
		);
		assert.match(marker.output, /^bytes-66560$/m, "the PTY got all 65 KiB exactly once, then the marker");
	});

	it("rejects even a small unsent write if its terminal closes offline", async (t) => {
		await rawCounter();
		const { running } = await detach(t);
		const next = observeWrite(t, running);
		const send = asAgents(w, (tools, ctx) => tools.send({ key: "small", target: W1, keys: ["x"] }, ctx));
		void send.catch(() => {});
		await next;
		await asAgents(w, (tools, ctx) => tools.close({ key: "close", target: W1 }, ctx));
		await assert.rejects(send, /terminal input ended/i);
	});

	it("does not repeat a send whose input acknowledgement was lost", async (t) => {
		await rawCounter();
		const host = await terminalHost();
		const [running] = host.ofSession(w.session);
		assert.ok(running?.attachment);
		loseInputAcknowledgement(t, running.attachment);
		const send = () => asAgents(w, (tools, ctx) => tools.send({ key: "same", target: W1, keys: ["once"] }, ctx));
		await assert.rejects(send(), /lost input acknowledgement/);
		await assert.rejects(send(), /effect couldn't be confirmed/, "an unconfirmed input must not be retried");
		const marker = await asAgents(w, (tools, ctx) =>
			tools.send({ key: "marker", target: W1, keys: ["!"], wait: match("^bytes-\\d+$") }, ctx),
		);
		assert.match(marker.output, /^bytes-4$/m, "one write reached the program");
	});

	it("keeps a legacy viewer's large input through reattachment but drops input of a disconnected viewer", async (t) => {
		await rawCounter();
		const { running, reconnect } = await detach(t);
		const abandoned = await terminalViewer(t, running);
		const live = await terminalViewer(t, running);
		const first = observeWrite(t, running);
		abandoned.socket.send(Buffer.from("discard"));
		await first;
		abandoned.socket.close();
		await abandoned.closed;
		const next = observeWrite(t, running);
		live.socket.send(Buffer.alloc(INPUT_CHUNK, 0x78));
		const { written } = await next;
		reconnect();
		await written;
		assert.match((await byteCount()).output, /^bytes-1048576$/m, "the PTY got the live viewer's full paste only");
	});

	it("does not dispatch more input from a legacy socket after losing its first write's response", async (t) => {
		await rawCounter();
		const host = await terminalHost();
		const [running] = host.ofSession(w.session);
		assert.ok(running?.attachment);
		const { accepted, response } = holdInputAcknowledgement(t, running.attachment);
		const viewer = await terminalViewer(t, running);
		for (const frame of ["FIRST", "SECOND", "THIRD"]) viewer.socket.send(Buffer.from(frame));
		assert.equal(await frameFence(viewer), "pong");
		await accepted;
		response.reject(new Error("lost input acknowledgement"));
		assert.equal(await viewer.closed, CLOSE_RESTART);
		assert.match((await byteCount()).output, /^bytes-5$/m, "queued input escaped from an interrupted viewer");
	});

	it("interrupts a legacy producer that sends a second waiting paste and accepts new input after reconnect", async (t) => {
		await rawCounter();
		const { running, reconnect } = await detach(t);
		const viewer = await terminalViewer(t, running);
		const paste = Buffer.alloc(INPUT_CHUNK, 0x78);
		for (let i = 0; i < 4; i++) viewer.socket.send(paste);
		assert.equal(await frameFence(viewer), CLOSE_RESTART, "unchecked input was accepted during an outage");
		reconnect();
		await eventually(
			() => running.reachable,
			(reachable) => reachable,
		);
		const retry = await terminalViewer(t, running);
		retry.socket.send(Buffer.from("retry"));
		assert.equal(await frameFence(retry), "pong");
		assert.match((await byteCount()).output, /^bytes-5$/m, "abandoned paste was sent on a different socket");
	});

	it("lets a legacy browser paste again and type while the previous paste drains", async (t) => {
		await rawCounter();
		const host = await terminalHost();
		const [running] = host.ofSession(w.session);
		assert.ok(running?.attachment);
		const { accepted, response } = holdInputAcknowledgement(t, running.attachment);
		const viewer = await terminalViewer(t, running);
		const paste = Buffer.alloc(INPUT_CHUNK, 0x78);
		viewer.socket.send(paste);
		await accepted;
		viewer.socket.send(paste);
		viewer.socket.send(Buffer.from("typing"));
		assert.equal(await frameFence(viewer), "pong");
		response.resolve();
		assert.match((await byteCount()).output, /^bytes-2097158$/m, "a supported paste or keystroke was lost");
	});

	it("streams a paste of multiple full frames from an acknowledging browser", async (t) => {
		await rawCounter();
		const { running, reconnect } = await detach(t);
		const viewer = await terminalViewer(t, running);
		const { socket } = viewer;
		socket.send('{"type":"inputAck"}');
		const paste = Buffer.alloc(INPUT_CHUNK, 0x78);
		let acks = 0;
		socket.on("message", (data, binary) => {
			if (!binary && data.toString() === '{"type":"inputAck"}') acks++;
		});
		socket.send(paste);
		assert.equal(await frameFence(viewer), "pong");
		assert.equal(acks, 0, "the pending write was acknowledged while detached");
		reconnect();
		await eventually(
			() => acks,
			(count) => count === 1,
		);
		for (let count = 2; count <= 4; count++) {
			socket.send(paste);
			await eventually(
				() => acks,
				(received) => received === count,
			);
		}
		assert.match((await byteCount()).output, /^bytes-4194304$/m);
	});

	it("types once per key: a rerun reads again and types nothing", async () => {
		await open();
		const send = () =>
			asAgents(w, (tools, ctx) =>
				tools.send(
					{ key: "send-1", target: W1, keys: ["echo once-$((3+4))", "Enter"], wait: match("once-7") },
					ctx,
				),
			);
		const first = await send();
		assert.equal(first.waited, "match");
		assert.match((await send()).output, /once-7/, "the rerun reads from where the first's output began");
		await asAgents(w, (tools, ctx) => tools.read({ target: W1, wait: QUIET }, ctx));
		const { output } = await asAgents(w, (tools, ctx) => tools.capture({ target: W1, scrollback: 100 }, ctx));
		assert.equal(output.split("once-7").length - 1, 1, "the line ran once");
	});

	it("sends tmux keys in the terminal's modes: C-c stops a job", async () => {
		await open();
		await asAgents(w, (tools, ctx) => tools.send({ key: "s", target: W1, keys: ["sleep 600", "Enter"] }, ctx));
		await eventually(
			() => asAgents(w, (tools, ctx) => tools.list({}, ctx)),
			({ windows }) => windows[0]?.foreground === "sleep",
		);
		await asAgents(w, (tools, ctx) => tools.send({ key: "c", target: W1, keys: ["C-c"], wait: QUIET }, ctx));
		await eventually(
			() => asAgents(w, (tools, ctx) => tools.list({}, ctx)),
			({ windows }) => windows[0]?.foreground === undefined,
		);
	});

	it("refuses a key with a modifier no key has", async () => {
		await open();
		await asAgents(w, (tools, ctx) =>
			refused(tools.send({ key: "k", target: W1, keys: ["C-\u0001"] }, ctx), "invalid", "unknownKey"),
		);
	});
});

describe("reading", () => {
	it("answers the output since the last read only", async () => {
		await open();
		await asAgents(w, (tools, ctx) =>
			tools.send({ key: "a", target: W1, keys: ["echo first-$((1+1))", "Enter"], wait: match("first-2") }, ctx),
		);
		const second = await asAgents(w, (tools, ctx) =>
			tools.send({ key: "b", target: W1, keys: ["echo second-$((1+2))", "Enter"], wait: match("second-3") }, ctx),
		);
		assert.doesNotMatch(second.output, /first-2/);
		const quiet = await asAgents(w, (tools, ctx) => tools.read({ target: W1, wait: QUIET }, ctx));
		assert.doesNotMatch(quiet.output, /second-3/);
	});

	it("reads from a given offset (a rerun's memo), the cursor saying where the next read starts", async () => {
		await open();
		const before = await asAgents(w, (tools, ctx) => tools.cursor({ target: W1 }, ctx));
		const sent = await asAgents(w, (tools, ctx) =>
			tools.send({ key: "a", target: W1, keys: ["echo memo-$((5+5))", "Enter"], wait: match("memo-10") }, ctx),
		);
		const after = await asAgents(w, (tools, ctx) => tools.cursor({ target: W1 }, ctx));
		assert.equal(after.terminal, before.terminal);
		assert.ok(after.offset > before.offset, "the read moved the cursor");
		const again = await asAgents(w, (tools, ctx) =>
			tools.send({ key: "a", target: W1, keys: ["echo memo-$((5+5))", "Enter"], from: before.offset }, ctx),
		);
		assert.match(again.output, /memo-10/);
		assert.equal(sent.terminal, again.terminal);
		const reread = await asAgents(w, (tools, ctx) => tools.read({ target: W1, from: before.offset }, ctx));
		assert.match(reread.output, /memo-10/);
	});

	it("names a terminal by its id: a reused window number reaches the new terminal, the id the old one or none", async () => {
		const first = await open("first");
		await asAgents(w, (tools, ctx) => tools.close({ key: "close-first", target: W1 }, ctx));
		const second = await open("second");
		assert.equal(second.window, 1, "the number is reused");
		const byNumber = await asAgents(w, (tools, ctx) => tools.cursor({ target: W1 }, ctx));
		assert.equal(byNumber.terminal, second.terminal);
		const byId = { kind: "terminal", terminal: second.terminal } as const;
		assert.equal((await asAgents(w, (tools, ctx) => tools.read({ target: byId }, ctx))).terminal, second.terminal);
		const gone = { kind: "terminal", terminal: first.terminal } as const;
		await asAgents(w, (tools, ctx) => refused(tools.read({ target: gone }, ctx), "invalid", "noWindow"));
	});

	it("matches ignoring case when asked", async () => {
		await open();
		const read = await asAgents(w, (tools, ctx) =>
			tools.send({ key: "a", target: W1, keys: ["echo LOUD", "Enter"], wait: match("^loud$", true) }, ctx),
		);
		assert.equal(read.waited, "match");
	});

	it("waits for the program's end and answers its exit code", async () => {
		await open();
		const read = await asAgents(w, (tools, ctx) =>
			tools.send(
				{ key: "a", target: W1, keys: ["exit 5", "Enter"], wait: { until: "exit", timeoutMs: 60_000 } },
				ctx,
			),
		);
		assert.equal(read.waited, "exit");
		assert.equal(read.running, false);
		assert.equal(read.exitCode, 5);
	});

	it("answers what is there after a timeout, no error", async () => {
		await open();
		const read = await asAgents(w, (tools, ctx) =>
			tools.read({ target: W1, wait: { until: "match", pattern: "never", ignoreCase: false, timeoutMs: 200 } }, ctx),
		);
		assert.equal(read.waited, "timeout");
	});

	it("refuses a pattern that is no regular expression", async () => {
		await open();
		await asAgents(w, (tools, ctx) =>
			refused(
				tools.read({ target: W1, wait: { until: "match", pattern: "(", ignoreCase: false, timeoutMs: 100 } }, ctx),
				"invalid",
				"badPattern",
			),
		);
	});
});

describe("closing", () => {
	it("kills the program once per key", async () => {
		await open();
		const close = () => asAgents(w, (tools, ctx) => tools.close({ key: "close-1", target: W1 }, ctx));
		const first = await close();
		assert.equal(first.window, 1);
		assert.deepEqual(await close(), first);
		assert.deepEqual(await keptIn(w), []);
	});
});

describe("the declaration", () => {
	it("changes only with its version: 1 tells a machine that can't tell what is in front of a shell", () => {
		const { name, version, fingerprint } = TerminalTools;
		assert.deepEqual([name, version, fingerprint], ["pi.terminals.terminal-tools", 1, "bca4cea3a5789df6"]);
	});
});
