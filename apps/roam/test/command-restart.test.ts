// Supervision and restart, including concurrent or interrupted commands on real processes.
// roam-test: heavy (launches a copy of Pi Roam or applies with builds)

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { FAILED_STARTS, isFailedStarts, RESTART_EXIT } from "../src/files.ts";
import { isHandOver } from "../src/hand-over.ts";
import { COMMAND, SUPERVISOR } from "../src/install.ts";
import { exchange, serverSocket, supervisorSocket, takeSocket } from "../src/local-socket.ts";
import { lastStartFailure } from "../src/start-result.ts";
import { concurrency, field, foreground, homeOf, reaped, run, runningOn } from "./command-fixture.ts";
import { copyApp } from "./copied.ts";
import { defined } from "./defined.ts";
import { supervisedPi } from "./supervised.ts";
import { alive, piDirsIn, pisDirsIn, temporaryHome } from "./support.ts";
import { eventually } from "./until.ts";

/**
 * Runs a supervisor whose server's first start crashes after it listened (the next ones run until a `SIGTERM`, as
 * Pi Roam's server does), asks it to stop once its log matches `seen`, and checks the end state whichever way the stop
 * and the restart interleaved: the supervisor exits 0, every server it started is gone, both sockets are free, and no
 * server started after the stop was answered.
 */
async function stoppedAfterCrash(t: TestContext, seen: RegExp): Promise<void> {
	const { home } = await homeOf(t);
	const dataDir = join(home, "supervised");
	await mkdir(dataDir, { mode: 0o700 });
	const crashed = join(home, "crashed");
	const server = [
		"-e",
		`const fs = require("node:fs");
		const first = !fs.existsSync(${JSON.stringify(crashed)});
		if (first) fs.writeFileSync(${JSON.stringify(crashed)}, "");
		process.on("SIGTERM", () => process.exit(0));
		process.send({ kind: "listening", port: 1 }, () => first && process.exit(1));
		setInterval(() => {}, 1000);`,
	];
	const supervisor = spawn(process.execPath, [...SUPERVISOR, dataDir, dataDir, ...server], { stdio: "ignore" });
	t.after(() => supervisor.kill("SIGKILL"));
	const exited = new Promise<number | null>((resolve) => {
		supervisor.once("exit", resolve);
	});
	const log = join(dataDir, "logs", "server.log");
	await eventually(
		() => readFile(log, "utf8"),
		(text) => seen.test(text),
	);
	const reply = await exchange(supervisorSocket(dataDir), { kind: "stop" });
	const answered = Date.now();
	assert.deepEqual(reply, { kind: "answered", answer: { kind: "stopping" } });
	assert.equal(await exited, 0);
	const starts = [...(await readFile(log, "utf8")).matchAll(/^(\S+) supervisor: the server starts \(pid (\d+)\)$/gm)];
	const pids = starts.map(([, , pid]) => Number(pid));
	t.after(() => {
		for (const pid of pids) {
			if (alive(pid)) {
				process.kill(pid, "SIGKILL");
			}
		}
	});
	assert.ok(starts.length >= 1);
	for (const [line, at] of starts) {
		assert.ok(Date.parse(at) <= answered, `started after the stop: ${line}`);
	}
	for (const pid of pids) {
		assert.ok(!alive(pid), `server ${pid} still runs`);
	}
	for (const path of [supervisorSocket(dataDir), serverSocket(dataDir)]) {
		assert.deepEqual(await exchange(path, { kind: "status" }), { kind: "none" }, path);
	}
}

/**
 * Node's arguments of a stand-in server whose `n`th start (counted in a file in `home`) runs `starts[n]`, the last one
 * for every start after (`fs` is `node:fs`); one that serves runs until a `SIGTERM`.
 */
function standIn(home: string, starts: readonly string[]): string[] {
	const count = join(home, "starts");
	return [
		"-e",
		`const fs = require("node:fs");
		const n = fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)}, "utf8")) : 0;
		fs.writeFileSync(${JSON.stringify(count)}, String(n + 1));
		process.on("SIGTERM", () => process.exit(0));
		setInterval(() => {}, 1000);
		switch (Math.min(n, ${starts.length - 1})) {
			${starts.map((code, at) => `case ${at}: { ${code} break; }`).join("\n")}
		}`,
	];
}

await describe("the pi-roam command", { concurrency }, async () => {
	await Promise.all([
		describe("the supervisor", { concurrency }, async () => {
			await Promise.all([
				it("starts a server that asked to restart again at once, as no crash", async (t) => {
					const { home } = await homeOf(t);
					const dataDir = join(home, "restarting");
					await mkdir(dataDir, { mode: 0o700 });
					const asked = join(home, "asked");
					// A stand-in server: it listens, and the first one asks to restart (exits `RESTART_EXIT`); the next one runs.
					const server = [
						"-e",
						`const fs = require("node:fs");
				const first = !fs.existsSync(${JSON.stringify(asked)});
				if (first) fs.writeFileSync(${JSON.stringify(asked)}, "");
				process.on("SIGTERM", () => process.exit(0));
				process.send({ kind: "listening", port: 1 }, () => first && process.exit(${RESTART_EXIT}));
				setInterval(() => {}, 1000);`,
					];
					const supervisor = spawn(process.execPath, [...SUPERVISOR, dataDir, dataDir, ...server], {
						stdio: "ignore",
					});
					t.after(() => supervisor.kill("SIGKILL"));
					const exited = new Promise<number | null>((resolve) => {
						supervisor.once("exit", resolve);
					});
					const text = await eventually(
						() => readFile(join(dataDir, "logs", "server.log"), "utf8").catch(() => ""),
						(now) => [...now.matchAll(/the server starts/g)].length === 2,
					);
					assert.match(text, /the server restarts/, "the supervisor says the server restarts");
					// A crash's wait says "starting it again in …": a restart has none.
					assert.doesNotMatch(text, /starting it again in/, "a restart the server asked for waits for nothing");
					await exchange(supervisorSocket(dataDir), { kind: "stop" });
					assert.equal(await exited, 0);
				}),

				it("ends at a first start that exits as a restart before it served: only a serving server asks for one", async (t) => {
					const { home } = await homeOf(t);
					const dataDir = join(home, "early-restart");
					await mkdir(dataDir, { mode: 0o700 });
					// A second start would end at once: a supervisor that started the server again ends too, and leaves nothing.
					const server = standIn(home, [`process.exit(${RESTART_EXIT});`, "process.exit(0);"]);
					const supervisor = spawn(process.execPath, [...SUPERVISOR, dataDir, dataDir, ...server], {
						stdio: "ignore",
					});
					t.after(() => supervisor.kill("SIGKILL"));
					const code = await new Promise<number | null>((resolve) => {
						supervisor.once("exit", resolve);
					});
					const log = await readFile(join(dataDir, "logs", "server.log"), "utf8");
					assert.equal([...log.matchAll(/the server starts/g)].length, 1, "one start, not started again at once");
					assert.equal(code, RESTART_EXIT, "it ends with the start's exit");
				}),

				it("starts a server that died before it served again, bounded, once a start served, and hands it the failed starts (slow)", async (t) => {
					const { home } = await homeOf(t);
					const dataDir = join(home, "failing");
					await mkdir(dataDir, { mode: 0o700 });
					const handed = join(home, "handed.json");
					// A stand-in server: the first start serves and asks to restart; the next two die before they serve (a checkout
					// that does not load); the fourth writes the failed starts it was handed and serves.
					const server = standIn(home, [
						`process.send({ kind: "listening", port: 1 }, () => process.exit(${RESTART_EXIT}));`,
						"process.exit(1);",
						"process.exit(1);",
						`fs.writeFileSync(${JSON.stringify(handed)}, process.env.${FAILED_STARTS} ?? "none");
				process.send({ kind: "listening", port: 1 });`,
					]);
					const supervisor = spawn(process.execPath, [...SUPERVISOR, dataDir, dataDir, ...server], {
						stdio: "ignore",
					});
					t.after(() => supervisor.kill("SIGKILL"));
					const exited = new Promise<number | null>((resolve) => {
						supervisor.once("exit", resolve);
					});
					const failed: unknown = JSON.parse(
						await Promise.race([
							eventually(
								() => readFile(handed, "utf8").catch(() => ""),
								(text) => text !== "",
							),
							exited.then((code) =>
								assert.fail(`the supervisor ended (${String(code)}) instead of starting the server again`),
							),
						]),
					);
					assert.ok(isFailedStarts(failed));
					assert.deepEqual(
						failed.map(({ exit }) => exit),
						["exit 1", "exit 1"],
						"the serving start got the two failed ones",
					);
					const log = await readFile(join(dataDir, "logs", "server.log"), "utf8");
					const tries = [
						...log.matchAll(/died before it served \(exit 1\); starting it again in (\d+) ms \((\d) of 5\)/g),
					];
					assert.deepEqual(
						tries.map(([, wait, of]) => [Number(wait), Number(of)]),
						[
							[1000, 1],
							[2000, 2],
						],
					);
					await exchange(supervisorSocket(dataDir), { kind: "stop" });
					assert.equal(await exited, 0);
				}),

				it("keeps a start's reported failure in the state folder when it gives up, and removes it once a start listens", async (t) => {
					const { home } = await homeOf(t);
					const dataDir = join(home, "refused");
					await mkdir(dataDir, { mode: 0o700 });
					const failure = {
						code: "config",
						problems: [{ path: "/etc/pi/pi.json", at: "/radius", text: "not supported" }],
					};
					// A stand-in server: the first start reports why it failed and exits; the next one listens.
					const server = standIn(home, [
						`process.send({ kind: "start-failed", failure: ${JSON.stringify(failure)} }, () => process.exit(1));`,
						'process.send({ kind: "listening", port: 1 });',
					]);
					const first = spawn(process.execPath, [...SUPERVISOR, dataDir, dataDir, ...server], { stdio: "ignore" });
					t.after(() => first.kill("SIGKILL"));
					assert.equal(
						await new Promise((resolve) => {
							first.once("exit", resolve);
						}),
						1,
						"no start served: it ends",
					);
					assert.deepEqual(
						(await lastStartFailure(dataDir))?.failure,
						failure,
						"kept before the supervisor ended",
					);
					const second = spawn(process.execPath, [...SUPERVISOR, dataDir, dataDir, ...server], {
						stdio: "ignore",
					});
					t.after(() => second.kill("SIGKILL"));
					const exited = new Promise<number | null>((resolve) => {
						second.once("exit", resolve);
					});
					await eventually(
						() => lastStartFailure(dataDir),
						(kept) => kept === undefined,
					);
					await exchange(supervisorSocket(dataDir), { kind: "stop" });
					assert.equal(await exited, 0);
				}),

				it("counts only a server's listening message as served", async (t) => {
					const { home } = await homeOf(t);
					const dataDir = join(home, "unsaid");
					await mkdir(dataDir, { mode: 0o700 });
					// A stand-in server that sends another message, then dies: no start served, so the supervisor ends.
					const server = standIn(home, ['process.send("listening", () => process.exit(1));']);
					const supervisor = spawn(process.execPath, [...SUPERVISOR, dataDir, dataDir, ...server], {
						stdio: "ignore",
					});
					t.after(() => supervisor.kill("SIGKILL"));
					const log = join(dataDir, "logs", "server.log");
					// Counted as served, the start's death would be a crash, started again: the log would say so, the supervisor stay.
					let code: number | null | undefined;
					supervisor.once("exit", (exited) => {
						code = exited;
					});
					const seen = await eventually(
						async () => ({ code, text: await readFile(log, "utf8").catch(() => "") }),
						({ code: exited, text }) => exited !== undefined || /starting it again/.test(text),
					);
					assert.equal(seen.code, 1, "an old-style message is no listen");
					const text = await readFile(log, "utf8");
					assert.equal([...text.matchAll(/the server starts/g)].length, 1, "started once, not again as a crash");
				}),

				it("gives up after five tries of a start that dies before it serves, and ends", async (t) => {
					const { home } = await homeOf(t);
					const dataDir = join(home, "giving-up");
					await mkdir(dataDir, { mode: 0o700 });
					// Short first delay: the case above checks the real waits, this one the count and exit code.
					const entry = fileURLToPath(new URL("./quick-supervisor.ts", import.meta.url));
					const server = standIn(home, [
						`process.send({ kind: "listening", port: 1 }, () => process.exit(${RESTART_EXIT}));`,
						// The same exit before listening counts against the bound, like the other failed starts.
						`process.exit(${RESTART_EXIT});`,
						"process.exit(3);",
					]);
					const supervisor = spawn(process.execPath, ["--conditions=source", entry, dataDir, ...server], {
						stdio: "ignore",
					});
					t.after(() => supervisor.kill("SIGKILL"));
					const exited = new Promise<number | null>((resolve) => {
						supervisor.once("exit", resolve);
					});
					const starts = (text: string) => [...text.matchAll(/the server starts/g)].length;
					// Given up, or an eighth start: one more than the bound.
					const log = await eventually(
						() => readFile(join(dataDir, "logs", "server.log"), "utf8").catch(() => ""),
						(text) => /giving up/.test(text) || starts(text) > 7,
					);
					assert.equal(starts(log), 7, "the first, the restart's and five tries, no more");
					assert.match(log, /died before it served \(exit 75\); starting it again in \d+ ms \(1 of 5\)/);
					assert.match(log, /died before it served 6 times in a row; giving up/);
					assert.equal(await exited, 3, "it ends with the last start's exit");
				}),
			]);
		}),

		it("restarts a crashed server on the directories its start resolved, also once a link to them leads elsewhere (slow)", async (t) => {
			const { home, roam } = await homeOf(t);
			const [first, second] = [join(home, "first"), join(home, "second")];
			for (const dir of [first, second]) {
				await mkdir(dir, { mode: 0o700 });
			}
			// The data directories' base (`~/.local/share`, `~/Library/Application Support`), a link.
			const base = dirname(dirname(pisDirsIn(home).data));
			const inBase = relative(base, piDirsIn(home).data);
			await mkdir(dirname(base), { recursive: true });
			await symlink(first, base);
			const [dataDir, elsewhere] = [join(first, inBase), join(second, inBase)];
			try {
				assert.equal((await roam("--port", "0")).code, 0);
				const pid = await runningOn(dataDir);
				await rm(base);
				await symlink(second, base);
				process.kill(defined(pid), "SIGKILL");
				const [here, there] = await eventually(
					async () => [await runningOn(dataDir), await runningOn(elsewhere)],
					([original, moved]) => (original !== undefined && original !== pid) || moved !== undefined,
				);
				assert.ok(
					here !== undefined && there === undefined,
					"the restarted server opened the directories its start resolved",
				);
			} finally {
				// Stopped by its data directories: the home's own stop follows the link elsewhere by now.
				for (const dir of [dataDir, elsewhere]) {
					await roam("stop", "--dir", dir, "--wait", "1");
				}
			}
		}),

		it("clears the sockets a killed server and supervisor left, at the next start", async (t) => {
			const { roam, pids, dataDir } = await homeOf(t, "release");
			assert.equal((await roam("--port", "0")).code, 0);
			const { pid, supervisor } = await pids();
			process.kill(defined(supervisor), "SIGKILL");
			process.kill(pid, "SIGKILL");
			await reaped(pid, defined(supervisor));
			await access(join(dataDir, "server.sock"));
			assert.match((await roam("status")).out, /not running/);
			const again = await roam("--port", "0");
			assert.equal(again.code, 0, again.out);
		}),

		// Opus, review round 2 (N8): a kill was reported as "stopped".

		// An agent's `pi-roam restart` ends with its session's worker once the server stops: the Pi stayed down.
		it(
			"restarts though what ran the command is killed once the old server went, as an agent's command is",
			{
				// Its shell and what it runs as one process group; Windows has none (a job object there).
				skip: process.platform === "win32",
			},
			async (t) => {
				const { roam, pids, env, dataDir, log } = await homeOf(t);
				assert.equal((await roam("--port", "0")).code, 0);
				const { pid } = await pids();
				// A process group of its own, as an agent's command has.
				const restart = spawn(process.execPath, [...COMMAND, "restart"], { env, detached: true, stdio: "ignore" });
				const ended = new Promise<unknown>((resolve) => {
					restart.once("exit", (_code, signal) => resolve(signal));
				});
				await eventually(
					() => alive(pid),
					(lives) => !lives,
				);
				process.kill(-defined(restart.pid), "SIGKILL");
				assert.equal(await ended, "SIGKILL", "the command had not finished");
				await eventually(
					() => runningOn(dataDir),
					(now) => now !== undefined && now !== pid,
				);
				assert.ok((await pids()).supervisor !== undefined, "the new server runs under a supervisor");
				assert.match(
					await readFile(log, "utf8"),
					/supervisor: a restart is asked: its helper runs/,
					"not the command's own",
				);
			},
		),

		// Astra, code review: a helper that came late stopped the server another restart had started.
		it("replaces only the server it was asked to: two restarts at once leave one new server, a late helper leaves it", async (t) => {
			const { home, roam, pids, env, log } = await homeOf(t);
			assert.equal((await roam("--port", "0")).code, 0);
			const old = await pids();
			const both = await Promise.all([roam("restart"), roam("restart")]);
			assert.deepEqual(
				both.map(({ code }) => code),
				[0, 0],
				both.map(({ out }) => out).join("\n"),
			);
			const now = await pids();
			assert.notEqual(now.pid, old.pid);
			const late = { dirs: piDirsIn(home), listen: {}, waitMs: 5000, target: [old.pid, old.supervisor] };
			await run(process.execPath, [...COMMAND, "restart"], {
				env: { ...env, PI_ROAM_HAND_OVER: JSON.stringify(late) },
				timeout: 60_000,
			});
			assert.equal((await pids()).pid, now.pid, "the late helper's target was gone: nothing done");
			assert.equal((await readFile(log, "utf8")).match(/restart: the old server: stopped/g)?.length, 1, "one stop");
		}),

		it("restarts with --replacing only the server it names: not another, not a stopped Pi", async (t) => {
			const { roam, pids } = await homeOf(t);
			assert.equal((await roam("--port", "0")).code, 0);
			const { pid } = await pids();
			const other = await roam("restart", "--replacing", String(process.pid));
			assert.equal(other.code, 1, other.out);
			assert.match(other.out, /not restarted: process \d+ does not run the Pi any more/);
			assert.equal((await pids()).pid, pid, "the server runs on");
			assert.equal((await roam("restart", "--replacing", String(pid))).code, 0);
			assert.notEqual((await pids()).pid, pid);
			await roam("stop");
			const stopped = await roam("restart", "--replacing", String(pid));
			assert.equal(stopped.code, 1, stopped.out);
			assert.match((await roam("status")).out, /^not running$/m, "a stop stays a stop");
		}),

		// Astra, code review: a helper replaced the server started after the one --replacing named, and took a server that had
		// not answered for a new one.
		it("hands its helper what it may replace: all that runs the Pi, a server only its supervisor names too, or --replacing alone", async (t) => {
			const { roam, dataDir } = await homeOf(t, "release");
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			const targets: unknown[] = [];
			// Its pids are no live process's: nothing here signals them.
			const supervisor = await takeSocket(supervisorSocket(dataDir), context, async (request) => {
				if (field(request, "kind") === "status") {
					return { kind: "supervising", pid: 999_998, server: 999_999, command: ["server"] };
				}
				const helper = field(request, "helper");
				assert.ok(isHandOver(helper));
				targets.push(field(JSON.parse(defined(helper.env.PI_ROAM_HAND_OVER)), "target"));
				return { kind: "handed-over", pid: 999_997 };
			});
			assert.ok(supervisor.kind === "taken");
			try {
				await roam("restart");
				await roam("restart", "--replacing", "999999");
			} finally {
				// Before the case's teardown, whose stop would ask it.
				await supervisor.socket.release();
			}
			assert.deepEqual(targets, [[999_998, 999_999], [999_999]]);
		}),

		// Astra, code review: such a restart went on and replaced whoever answered later, or started a stopped Pi.
		it("refuses a restart while what runs the Pi does not say who it is (slow)", async (t) => {
			const { roam, dataDir, log } = await homeOf(t, "release");
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			const silent = await takeSocket(supervisorSocket(dataDir), context);
			assert.ok(silent.kind === "taken");
			let refused: Awaited<ReturnType<typeof roam>>;
			try {
				refused = await roam("restart");
			} finally {
				await silent.socket.release();
			}
			assert.equal(refused.code, 1, refused.out);
			assert.match(refused.out, /not restarted: what runs the Pi on .* does not answer/);
			assert.ok(!existsSync(log), "no helper ran");
		}),

		it("restarts a server no supervisor runs, starting the helper itself, and leaves it supervised", async (t) => {
			const home = await homeOf(t);
			const server = await foreground(t, home);
			const restarted = await home.roam("restart", "--port", "0");
			assert.equal(restarted.code, 0, restarted.out);
			assert.match(restarted.out, /port \d+\. Open \S+$/m);
			assert.equal(await server.exited, 0, "the old one stopped cleanly");
			const { pid, supervisor } = await home.pids();
			assert.ok(pid !== server.pid && supervisor !== undefined);
		}),

		it("starts a Pi that does not run on a restart, saying so", async (t) => {
			const { roam } = await homeOf(t);
			const restarted = await roam("restart", "--port", "0");
			assert.equal(restarted.code, 0, restarted.out);
			assert.match(restarted.out, /^not running$[\s\S]*^Pi Roam on /m);
		}),

		// Opus, ERNDL-1843 W1 review: a restart started a server its config would refuse.
		it("refuses to restart while the start would refuse the Pi's config, and leaves the server running", async (t) => {
			const { roam, configDir } = await homeOf(t);
			const file = join(configDir, "pi.json");
			await mkdir(configDir, { recursive: true, mode: 0o700 });
			await writeFile(file, "{}");
			const started = await roam("--port", "0");
			assert.equal(started.code, 0, started.out);
			await chmod(file, 0o666);
			const refused = await roam("restart");
			assert.equal(refused.code, 1, refused.out);
			assert.match(refused.out, /not restarted: the start would refuse its config; the server keeps running/);
			assert.match(refused.out, new RegExp(`${file}: owned by uid \\d+, mode 666: others may write it`));
			assert.match((await roam("status")).out, /running/, "the server still runs");
			await chmod(file, 0o600);
		}),

		it("refuses to restart onto a checkout the server would not start on, before it stops anything", async (t) => {
			const copy = await copyApp();
			// Its own directory, which the Pi's teardown removes once the Pi stopped.
			const dataDir = await temporaryHome("pi-roam-unbuilt-");
			// The copy goes after the Pi's teardown, which stops it with the copy's command.
			const pi = await supervisedPi(t, copy.command, dataDir, 60_000).finally(() => t.after(() => copy.remove()));
			const before = await pi.serverPid();
			const refused = (why: RegExp) => (error: { stderr?: string }) => {
				assert.match(
					error.stderr ?? "",
					/^pi-roam: not restarted: the server would not start on the checkout as it is$/m,
				);
				assert.match(error.stderr ?? "", why, "refused, saying why");
				return true;
			};
			// The lockfile names a package nobody installed: `npm ci` was not run since it changed.
			const lockfile = join(copy.app, "..", "..", "package-lock.json");
			const locked = await readFile(lockfile, "utf8");
			const more: unknown = JSON.parse(locked);
			const packages = field(more, "packages");
			assert.ok(typeof packages === "object" && packages !== null);
			Reflect.set(packages, "node_modules/not-installed", { version: "1.0.0" });
			await writeFile(lockfile, JSON.stringify(more));
			await assert.rejects(
				pi.roam("restart"),
				refused(/installed packages differ from package-lock\.json \(not-installed\): run `npm ci/),
			);
			assert.equal(await pi.serverPid(), before, "the server still runs");

			await writeFile(lockfile, locked);
			const supervisor = join(copy.app, "src", "supervisor.ts");
			await writeFile(supervisor, `${await readFile(supervisor, "utf8")}\nexport const ;\n`);
			await assert.rejects(
				pi.roam("restart"),
				refused(/the supervisor's code does not load \(\S+ exited with 1\): SyntaxError/),
			);
			assert.equal(await pi.serverPid(), before, "the server still runs under its supervisor");
		}),

		// Astra, review round 4 (open point b of round 3): a stop after a crash is a stop, not a crash. Asked once the wait
		// is announced, it may come during the wait or after the server started again; asked once the server started again,
		// it ends that server. Either way the end state holds (`stoppedAfterCrash`).
		...(
			[
				[
					"once the wait after the crash is announced",
					/the server exited with 1; starting it again in 1000 ms/,
					"",
				],
				[
					"once the server started again",
					/starting it again in 1000 ms\n.* supervisor: the server starts/,
					" (slow)",
				],
			] as const
		).map(([when, seen, suffix]) =>
			it(`a supervisor stopped ${when} exits 0, leaves nothing running and starts nothing after${suffix}`, (t) =>
				stoppedAfterCrash(t, seen)),
		),

		// Opus, review round 2 (B1, M23; N7): the supervisor's wait after a crash, doubled for each crash in a row. Read
		// from the supervisor's log, whose times are the supervisor's own: the test's polling adds nothing to them.

		it("waits 1 s before starting a crashed server again, then 2 s after the next crash (slow)", async (t) => {
			const { roam, pids, log: logFile } = await homeOf(t);
			assert.equal((await roam("--port", "0")).code, 0);
			const { pid: first, supervisor } = await pids();
			let pid = first;
			for (const _ of [1, 2]) {
				process.kill(pid, "SIGKILL");
				const restarted = await pids(pid);
				assert.equal(restarted.supervisor, supervisor);
				pid = restarted.pid;
			}
			const log = await readFile(logFile, "utf8");
			const said = [
				...log.matchAll(
					/^(\S+) supervisor: (?:the server exited with \d+; starting it again in (\d+) ms|the server starts)/gm,
				),
			];
			const lines = said.map((match) => {
				const delay = match.at(2);
				return { at: Date.parse(match[1]), delay: delay === undefined ? undefined : Number(delay) };
			});
			// Started, crashed, started, crashed, started.
			assert.deepEqual(
				lines.map(({ delay }) => delay),
				[undefined, 1000, undefined, 2000, undefined],
			);
			for (const index of [1, 3]) {
				const waited = lines[index + 1].at - lines[index].at;
				const delay = defined(lines[index].delay);
				assert.ok(waited >= delay, `waited ${waited} ms of ${delay} ms`);
			}
		}),

		// Sol, review round 2 (S2): a failed store left the server answering "running" on a closed host.
		it("ends a server whose store failed, and its supervisor starts it again (slow)", async (t) => {
			const { roam, pids, withProbe, dataDir, log: logFile } = await homeOf(t);
			await withProbe();
			const first = await roam("--port", "0");
			assert.equal(first.code, 0, first.out);
			const { pid, supervisor } = await pids();
			// Another connection holds the store's write lock: the server's next commit fails after SQLite's busy wait.
			const blocker = new DatabaseSync(join(dataDir, "server", "store.sqlite"), { timeout: 0 });
			blocker.exec("BEGIN IMMEDIATE");
			try {
				// The probe's command commits.
				await exchange(serverSocket(dataDir), { kind: "command", name: "probe.commit" }, 30_000);
			} finally {
				blocker.exec("ROLLBACK");
				blocker.close();
			}
			const after = await pids(pid);
			assert.equal(after.supervisor, supervisor);
			const log = await readFile(logFile, "utf8");
			assert.match(log, /storage_failed/);
			assert.match(log, /the server exited with 1/);
		}),
	]);

	// Opus (N10) and Astra (S6), review round 2: `stop` and `status` asked the sockets of a data directory others could
});
