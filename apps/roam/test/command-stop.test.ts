// Clean stop, idle stop, and forced stop, including unresponsive socket holders.
// roam-test: heavy (launches a copy of Pi Roam or applies with builds)

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, chmod, mkdir, readdir, readFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { processLock, processLockState } from "@earendil-works/chord/workers";
import { SUPERVISOR } from "../src/install.ts";
import { exchange, serverSocket, supervisorSocket, takeSocket } from "../src/local-socket.ts";
import { concurrency, field, foreground, homeOf, reaped, rowsOf } from "./command-fixture.ts";
import { defined } from "./defined.ts";
import { alive } from "./support.ts";
import { eventually } from "./until.ts";

await describe("the pi-roam command", { concurrency }, async () => {
	await Promise.all([
		it("kills a server that does not stop, with its supervisor, and says so (slow)", async (t) => {
			const { roam, pids } = await homeOf(t, "release");
			assert.equal((await roam("--port", "0")).code, 0);
			const { pid, supervisor } = await pids();
			process.kill(pid, "SIGSTOP");
			const stopped = await roam("stop", "--wait", "1");
			assert.equal(stopped.out.trim(), "killed", stopped.out);
			await reaped(pid, defined(supervisor));
		}),

		it("stop --when-idle ends only the named server and its supervisor, leaving the next start to their owner", async (t) => {
			const { roam, pids, dataDir, withProbe } = await homeOf(t);
			await withProbe();
			assert.equal((await roam("--port", "0")).code, 0);
			const before = await pids();
			assert.ok(before.supervisor !== undefined);
			const stop = (pid: number) => roam("stop", "--when-idle", "--replacing", String(pid));
			const other = await stop(before.supervisor);
			assert.equal(other.code, 1, other.out);
			assert.match(other.out, /not stopped/);
			assert.deepEqual(await pids(), before);
			assert.deepEqual(await exchange(serverSocket(dataDir), { kind: "command", name: "probe.commit" }), {
				kind: "answered",
				answer: { kind: "answer", value: null },
			});
			assert.deepEqual(await stop(before.pid), { code: 0, out: "stopped\n" });
			await reaped(before.pid, before.supervisor);
			assert.equal((await stop(before.pid)).code, 1);
			assert.match((await roam("status")).out, /^not running$/m);
			const store = new DatabaseSync(join(dataDir, "server", "store.sqlite"), { readOnly: true });
			try {
				assert.equal(store.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
				const row = store.prepare('SELECT session FROM "roam-test-probe.agents:roam-test-probe.answers"').get();
				assert.equal(row?.session, "committed");
			} finally {
				store.close();
			}
		}),

		it("stop --when-idle keeps a queued restart helper from taking the old server during shutdown", async (t) => {
			const { roam, dataDir } = await homeOf(t);
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			const turn = `pi-roam-restart:${dataDir}`;
			const seen: string[] = [];
			// Until both sockets disappear a helper could still find its target and launch a detached replacement.
			let stopSeen = false;
			let supervisorSeen = false;
			const server = await takeSocket(serverSocket(dataDir), context, async (request) => {
				if (field(request, "kind") === "command") {
					if (!stopSeen) {
						stopSeen = true;
						seen.push(`stop: ${await processLockState(turn, context)}`);
					}
					return { kind: "answer", value: "stopping" };
				}
				setImmediate(() => {
					if (server.kind === "taken") {
						server.socket.release().catch((error: unknown) => t.diagnostic(String(error)));
					}
				});
				return {
					kind: "running",
					pid: process.pid,
					workers: [],
					port: 1,
					host: "127.0.0.1",
					publicHosts: [],
					version: "test",
					build: null,
					startedAt: 0,
					applying: null,
					failedStarts: [],
					failing: [],
				};
			});
			assert.ok(server.kind === "taken");
			const supervisor = await takeSocket(supervisorSocket(dataDir), context, async (request) => {
				if (field(request, "kind") !== "status") {
					return { kind: "invalid" };
				}
				if (!supervisorSeen) {
					supervisorSeen = true;
					seen.push(`supervisor: ${await processLockState(turn, context)}`);
				}
				setImmediate(() => {
					if (supervisor.kind === "taken") {
						supervisor.socket.release().catch((error: unknown) => t.diagnostic(String(error)));
					}
				});
				return { kind: "supervising", pid: process.pid, server: process.pid };
			});
			assert.ok(supervisor.kind === "taken");
			try {
				assert.deepEqual(
					await roam("stop", "--when-idle", "--replacing", String(process.pid), "--wait", "2.2345"),
					{
						code: 0,
						out: "stopped\n",
					},
				);
				assert.deepEqual(seen, ["stop: held", "supervisor: held"]);
				assert.equal(await processLockState(turn, context), "free");
			} finally {
				await server.socket.release();
				await supervisor.socket.release();
			}
		}),

		it("stop --when-idle leaves a worker started since status serving the same session", async (t) => {
			const { roam, pids, withProbe, dataDir } = await homeOf(t);
			await withProbe();
			assert.equal((await roam("--port", "0")).code, 0);
			const before = await pids();
			assert.deepEqual(before.workers, []);
			const command = (name: string) => exchange(serverSocket(dataDir), { kind: "command", name }, 60_000);
			await command("probe.start");
			const active = await pids();
			assert.equal(active.workers.length, 1);
			assert.deepEqual(await roam("stop", "--when-idle", "--replacing", String(before.pid)), {
				code: 3,
				out: "busy\n",
			});
			assert.deepEqual(await pids(), active);
			assert.deepEqual(await command("probe.script"), {
				kind: "answered",
				answer: { kind: "answer", value: { ok: true, text: "2,4,6" } },
			});
		}),

		it("stop --when-idle never sends an unconditional stop to an older server", async (t) => {
			const { roam, dataDir } = await homeOf(t);
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			const requests: unknown[] = [];
			const held = await takeSocket(serverSocket(dataDir), context, async (request) => {
				requests.push(request);
				return { kind: "unknown", name: "stop-when-idle" };
			});
			assert.ok(held.kind === "taken");
			try {
				const refused = await roam("stop", "--when-idle", "--replacing", String(process.pid));
				assert.equal(refused.code, 1, refused.out);
				assert.deepEqual(requests, [{ kind: "command", name: "stop-when-idle", args: process.pid }]);
			} finally {
				await held.socket.release();
			}
		}),

		// Opus, review round 2 (B1, M16): nothing failed when the server's socket answered a stop without stopping.
		it("stops a foreground server on its socket's command, cleanly", async (t) => {
			const home = await homeOf(t);
			const server = await foreground(t, home);
			const refused = await home.roam("stop", "--when-idle", "--replacing", String(server.pid));
			assert.equal(refused.code, 1, refused.out);
			assert.match(refused.out, /no supervisor/);
			// Not "killed": the server stopped on its own within the wait.
			const stopped = await home.roam("stop", "--wait", "5");
			assert.equal(stopped.out.trim(), "stopped", stopped.out);
			await eventually(
				() => alive(server.pid),
				(lives) => !lives,
			);
		}),

		// Astra, review round 4 (open point a of round 3): the case above checks only that the server went. On the raw
		// socket a stop is answered `stopping` or, when the close ended the socket first, not at all (no order is promised),
		// never left hanging; the server exits 0 and frees its socket.
		it("ends on a stop asked on its socket, answering `stopping` or nothing, and exits 0", async (t) => {
			const home = await homeOf(t);
			const server = await foreground(t, home);
			const reply = await exchange(serverSocket(home.dataDir), { kind: "command", name: "stop" });
			assert.notEqual(reply.kind, "silent");
			if (reply.kind === "answered") {
				assert.deepEqual(reply.answer, { kind: "answer", value: "stopping" });
			}
			assert.equal(await server.exited, 0);
			assert.deepEqual(await exchange(serverSocket(home.dataDir), { kind: "status" }), { kind: "none" });
		}),

		// Sol (S1), Astra (S1) and Opus (S5), review round 2: a foreground server that did not answer was reported "not
		// running" with exit 0 while it still held the data directory, and `pi-roam list` threw on it.
		it("says a hung foreground server does not answer, never that it is gone: stop and start fail, status and list say so (slow)", async (t) => {
			const home = await homeOf(t);
			const server = await foreground(t, home);
			process.kill(server.pid, "SIGSTOP");
			// None of these commands can change the hung server: let their unanswered asks wait together.
			const [stopped, status, list, json, start] = await Promise.all([
				home.roam("stop", "--wait", "1"),
				home.roam("status"),
				home.roam("list"),
				home.roam("list", "--json"),
				home.roam(),
			]);
			assert.equal(stopped.code, 1, stopped.out);
			assert.match(stopped.out, /does not answer.*it was not stopped/);
			assert.ok(alive(server.pid));
			assert.deepEqual([status.code, status.out.split("\n")[0]], [1, "not answering"]);
			assert.match(list.out, /^default\s+not answering\s/m);
			assert.equal(field(rowsOf(JSON.parse(json.out), "pis")[0], "state"), "notAnswering");
			// A start says so at once, not after its start time with "see the log" (Opus N4, Fable nit 3, review round 3).
			assert.equal(start.code, 1, start.out);
			assert.match(start.out, /the server on .* does not answer/);
			// `--wait 0` would disable the asks' timeouts, and a wait under 1 s kill a healthy server unasked (Opus, review
			// round 3, N8): refused.
			assert.equal((await home.roam("stop", "--wait", "0")).code, 2);
			assert.equal((await home.roam("stop", "--wait", "0.5")).code, 2);
			process.kill(server.pid, "SIGCONT");
			assert.equal((await home.roam("stop")).out.trim(), "stopped");
		}),

		// Astra, review round 3 (B1): workers lead process groups of their own, so the kill of the supervisor's group left a
		// stuck worker alive, holding its store and its session's lock, after `pi-roam stop` said "killed".
		it("kills a session worker that does not stop along with its server, by the pids the server answers (slow)", async (t) => {
			const { roam, pids, withProbe, dataDir } = await homeOf(t);
			await withProbe();
			const first = await roam("--port", "0");
			assert.equal(first.code, 0, first.out);
			const started = await exchange(serverSocket(dataDir), { kind: "command", name: "probe.start" }, 60_000);
			assert.equal(started.kind, "answered", JSON.stringify(started));
			const { workers } = await pids();
			assert.equal(workers.length, 1);
			const worker = workers[0];
			process.kill(worker, "SIGSTOP");
			// The server's close waits 5 s for the stuck worker: longer than the wait.
			const stopped = await roam("stop", "--wait", "1");
			assert.equal(stopped.out.trim(), "killed", stopped.out);
			await eventually(
				() => alive(worker),
				(lives) => !lives,
			);
		}),

		// nobody asked again, and the wait ended in a kill. A stand-in on the socket answers as such a server does.
		it("asks a server that starts again to stop until it runs its commands, and kills nothing", async (t) => {
			const { roam, dataDir } = await homeOf(t, "release");
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			// The pid the stand-in names: a process the kill would hit, never this one.
			const named = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
			t.after(() => named.kill("SIGKILL"));
			let stops = 0;
			let running = false;
			const status = () =>
				running
					? { kind: "running", pid: named.pid, workers: [], port: 1, version: "test", startedAt: 0, failing: [] }
					: { kind: "starting", pid: named.pid, workers: [] };
			const taken = await takeSocket(serverSocket(dataDir), context, async (request) => {
				if (field(request, "kind") === "status") {
					return status();
				}
				stops++;
				if (!running) {
					// Its commands are there from now on: the next ask runs.
					const answer = status();
					running = true;
					return answer;
				}
				setImmediate(() => {
					if (taken.kind === "taken") {
						taken.socket.release().catch((error: unknown) => t.diagnostic(String(error)));
					}
				});
				return { kind: "answer", value: "stopping" };
			});
			t.after(() => (taken.kind === "taken" ? taken.socket.release() : undefined));
			const stopped = await roam("stop", "--wait", "3");
			assert.equal(stopped.out.trim(), "stopped", stopped.out);
			assert.equal(stops, 2);
			assert.ok(alive(defined(named.pid)));
		}),

		// Opus, review round 3 (S2): on Linux any local user can hold the abstract socket that guards a take; a start then
		// waited for ever, silently, and every `pi-roam` left a supervisor behind.
		it("fails a start whose take guard stays held, naming the guard (slow)", async (t) => {
			const { roam, dataDir } = await homeOf(t, "release");
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			const guard = await processLock(`pi-roam-socket:${serverSocket(dataDir)}`, context);
			t.after(() => guard.release());
			const failed = await roam("server", "--port", "0");
			assert.equal(failed.code, 1, failed.out);
			assert.match(failed.out, /take guard of .*server\.sock stayed held for 10 s/);
		}),

		// Astra, review round 4 (S3): a background start whose supervisor could not take its socket said "see the log", and
		// the log said nothing: the supervisor's stderr goes nowhere.
		it("fails a background start whose supervisor's take guard stays held, its log naming the guard (slow)", async (t) => {
			const { roam, dataDir, log } = await homeOf(t, "release");
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			const guard = await processLock(`pi-roam-socket:${supervisorSocket(dataDir)}`, context);
			t.after(() => guard.release());
			const failed = await roam("--port", "0");
			assert.equal(failed.code, 1, failed.out);
			assert.ok(failed.out.includes(`did not start: it exited; see ${log}`), failed.out);
			assert.match(
				await readFile(log, "utf8"),
				/supervisor: could not take .*supervisor\.sock: .*take guard of .*supervisor\.sock stayed held for 10 s/,
			);
		}),

		// Astra, review round 4 (nit): the kill asked the server and the supervisor at once and signalled both once the slower
		// had answered: with a server that did not answer, the supervisor's pid was 5 s old by then. The stand-in supervisor
		// names one process while an ask of the server is under way and another once none is: only the second may die.
		it("kills each holder by the pid it answered after the other's ask ended, never by one answered meanwhile (slow)", async (t) => {
			const { roam, dataDir } = await homeOf(t, "release");
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			// Leaders of process groups of their own, as a supervisor is.
			const makeProcess = () => {
				const named = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
					detached: true,
					stdio: "ignore",
				});
				t.after(() => named.kill("SIGKILL"));
				return named;
			};
			const stale = makeProcess();
			const fresh = makeProcess();
			const died = new Promise<void>((resolve) => {
				fresh.once("exit", () => resolve());
			});
			// A server that does not answer, its asks under way tracked.
			const asking = new Set<Socket>();
			const server = createServer((socket) => {
				asking.add(socket);
				// Read (and dropped): a socket nobody reads never sees its peer close.
				socket.resume();
				socket.on("error", () => {});
				socket.once("close", () => asking.delete(socket));
			});
			await new Promise<void>((resolve) => {
				server.listen(serverSocket(dataDir), resolve);
			});
			const supervisor = await takeSocket(supervisorSocket(dataDir), context, async (request) => {
				if (field(request, "kind") !== "status") {
					return { kind: "stopping" };
				}
				// An ask of the server that ended right before this one may be seen closing only in the next turn.
				if (asking.size > 0) {
					await new Promise((resolve) => {
						setImmediate(resolve);
					});
				}
				return { kind: "supervising", pid: (asking.size > 0 ? stale : fresh).pid, server: null };
			});
			const release = async () => {
				for (const socket of asking) {
					socket.destroy();
				}
				await new Promise((resolve) => {
					server.close(resolve);
				});
				if (supervisor.kind === "taken") {
					await supervisor.socket.release();
				}
			};
			t.after(() => (server.listening ? release() : undefined));
			// Killed, both holders go: the stop ends.
			const released = died.then(release);
			const stopped = await roam("stop", "--wait", "1");
			assert.equal(stopped.out.trim(), "killed", stopped.out);
			await released;
			assert.ok(
				alive(defined(stale.pid)),
				"the pid answered while the server's ask was under way was not signalled",
			);
		}),

		// Astra (S2) and Opus (S6), review round 2: a stop the supervisor answered before it had started its server was
		// ignored; it started the server afterwards and ran on.
		it("a supervisor asked to stop while it starts ends without starting its server", async (t) => {
			const { home } = await homeOf(t);
			const dataDir = join(home, "supervised");
			await mkdir(dataDir, { mode: 0o700 });
			const started = join(home, "started");
			// A "server" that marks its start and never ends: only a stop ends the supervisor then.
			const server = [
				"-e",
				`require("node:fs").writeFileSync(${JSON.stringify(started)}, ""); setInterval(() => {}, 1000)`,
			];
			// Holding the guard of the supervisor's socket keeps it before its socket is in place, listening on its
			// temporary name (`local-socket.ts`): the stop reaches it there, at the earliest moment it can.
			const guard = await processLock(`pi-roam-socket:${supervisorSocket(dataDir)}`, context);
			const supervisor = spawn(process.execPath, [...SUPERVISOR, dataDir, dataDir, ...server], { stdio: "ignore" });
			t.after(() => supervisor.kill("SIGKILL"));
			const exited = new Promise<number | null>((resolve) => {
				supervisor.once("exit", resolve);
			});
			try {
				// Asked again until it listens: the file is there from the bind on, before the listen (Fable, review round 3,
				// nit 2).
				const reply = await eventually(
					async () => {
						const temporary = (await readdir(dataDir)).find((name) => name.startsWith("."));
						return temporary === undefined
							? undefined
							: await exchange(join(dataDir, temporary), { kind: "stop" });
					},
					(found) => found?.kind === "answered",
				);
				assert.deepEqual(reply, { kind: "answered", answer: { kind: "stopping" } });
			} finally {
				await guard.release();
			}
			assert.equal(await exited, 0);
			await assert.rejects(access(started), { code: "ENOENT" });
		}),

		// have written to, and `stop` signalled the pids their answers named.
		it("refuses to ask the sockets of a data directory that is not private", async (t) => {
			const { roam, dataDir } = await homeOf(t, "release");
			assert.equal((await roam("--port", "0")).code, 0);
			await chmod(dataDir, 0o755);
			try {
				for (const command of ["status", "stop", "apply"]) {
					const refused = await roam(command);
					assert.equal(refused.code, 1, command);
					assert.match(refused.out, /is not private/, command);
				}
			} finally {
				await chmod(dataDir, 0o700);
			}
		}),
	]);
});
