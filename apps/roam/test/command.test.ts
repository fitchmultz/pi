// The command's start, login, configuration, listing, and path output in isolated Pi homes.
// roam-test: heavy (launches a copy of Pi Roam or applies with builds)
// roam-test: parts 2

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer, type Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { describe, it as each, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { FAILED_STARTS, serverLog } from "../src/files.ts";
import { COMMAND } from "../src/install.ts";
import { pipeOf } from "../src/local-pipe.ts";
import { serverSocket, supervisorSocket, takeSocket } from "../src/local-socket.ts";
import { lastStartFailure } from "../src/start-result.ts";
import { concurrency, homeOf, run } from "./command-fixture.ts";
import { homeEnv, launchPi, OTHER_ADDRESS, piDirsIn, pisDirsIn, statusAt } from "./support.ts";
import { inParts } from "./test-part.ts";
import { eventually } from "./until.ts";

const it = inParts(each);

/** The status of the owner link's post of `token` to `address`:`port` as the page at `https://<host>` sends it. */
function ownerPost(address: string, port: number, host: string, token: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const headers = { host, origin: `https://${host}`, "content-type": "application/json" };
		const path = "/_pi-roam/sign-in/owner/";
		const sent = request({ host: address, port, path, method: "POST", headers }, (answer) => {
			answer.resume();
			resolve(String(answer.statusCode));
		});
		sent.on("error", reject);
		sent.end(JSON.stringify({ token }));
	});
}

describe("the pi-roam command", { concurrency }, () => {
	it("starts a Pi in the background once, says its port and a fresh owner link (the sign-in plugin's), says it runs, and stops it", async (t) => {
		const { roam, configDir } = await homeOf(t);
		const first = await roam("--port", "0");
		assert.equal(first.code, 0, first.out);
		const port =
			/^Pi Roam on .*, port (\d+)\. Open (http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/#\S+)$/m.exec(
				first.out,
			);
		assert.ok(port !== null, first.out);
		// A second start finds it running: the same port, and a new owner link.
		const second = await roam();
		const again = new RegExp(`port ${port[1]}\\. Open (\\S+)$`, "m").exec(second.out);
		assert.ok(again !== null, second.out);
		assert.notEqual(again[1], port[2]);
		const status = await roam("status", "--pi", "default");
		assert.equal(status.code, 0);
		assert.match(status.out, /running/);
		assert.match(status.out, new RegExp(`port\\s+${port[1]}`));
		assert.match(status.out, /version\s+\d/);
		// A Pi first started with `--port` is listed (its data folder holds the server's), keeping no port.
		assert.match((await roam("list")).out, new RegExp(`default\\s+running\\s+${port[1]}`));
		await assert.rejects(access(join(configDir, "pi.json")), "a start writes no config");
		assert.equal((await roam("stop")).out.trim(), "stopped");
		const after = await roam("status");
		assert.equal(after.code, 1);
		assert.match(after.out, /not running/);
		assert.match((await roam("list")).out, /^default\s+stopped\s+8799/m, "the stopped Pi stays listed");
	});

	it("gets into a Pi with `pi-roam login`: starts it, a fresh link each time, a flag wanted without a terminal", async (t) => {
		const { roam } = await homeOf(t);
		const link = /^Open (http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/#\S+)$/m;
		const stopped = await roam("logout");
		assert.deepEqual([stopped.code, /not running/.test(stopped.out)], [1, true], "logout starts no Pi");
		const first = await roam("login", "--link", "--port", "0");
		assert.equal(first.code, 0, first.out);
		const second = await roam("login", "--link");
		assert.equal(second.code, 0, second.out);
		const firstLink = link.exec(first.out)?.[1];
		const secondLink = link.exec(second.out)?.[1];
		assert.ok(firstLink, first.out);
		assert.ok(secondLink, second.out);
		assert.notEqual(secondLink, firstLink);
		const unsaid = await roam("login");
		assert.deepEqual([unsaid.code, /add --radius/.test(unsaid.out)], [1, true], unsaid.out);
		assert.equal((await roam("logout")).out, "Not signed in to Radius.\n");
		assert.equal((await roam("login", "--link", "--radius")).code, 2, "one way");
		assert.equal((await roam("status", "--link")).code, 2, "--link is login's only");
	});

	it("keeps a named Pi's port across starts, lists the Pis and restarts one", async (t) => {
		const { home, roam } = await homeOf(t);
		const started = await roam("--pi", "two");
		assert.equal(started.code, 0, started.out);
		const port = /port (\d+)\. Open \S+$/m.exec(started.out)?.[1];
		assert.ok(port !== undefined);
		// The port it picked is kept in its data folder before it says it listens; nothing is written into its config.
		const kept = JSON.parse(await readFile(join(piDirsIn(home, "two").data, "port.json"), "utf8")) as {
			port?: number;
		};
		assert.equal(String(kept.port), port);
		await assert.rejects(access(join(piDirsIn(home, "two").config, "pi.json")), "no pi.json is written");
		const list = await roam("list");
		assert.match(list.out, new RegExp(`two\\s+running\\s+${port}`));
		const restarted = await roam("restart", "--pi", "two");
		assert.equal(restarted.code, 0, restarted.out);
		assert.match(restarted.out, new RegExp(`port ${port}\\. Open \\S+$`, "m"));
		await roam("stop", "--pi", "two");
		assert.match((await roam("list")).out, new RegExp(`two\\s+stopped\\s+${port}`));
	});

	it("starts a --dir Pi in the background with all of it in its directory, its log there too, and stops it", async (t) => {
		const { home, roam } = await homeOf(t, "release");
		const dir = join(home, "elsewhere");
		// Stopped before the home's own cleanup removes the home, which runs first.
		try {
			const started = await roam("--dir", dir, "--port", "0");
			assert.equal(started.code, 0, started.out);
			assert.match((await roam("status", "--dir", dir)).out, /^running$/m);
			assert.match(await readFile(join(dir, "logs", "server.log"), "utf8"), /supervisor: the server starts/);
			await access(join(dir, "server", "store.sqlite"));
			await assert.rejects(access(join(dir, "pi.json")), "a start writes no config");
			await assert.rejects(access(join(dir, "port.json")), "a start with --port keeps no port");
			await assert.rejects(access(pisDirsIn(home).data));
			assert.equal((await roam("stop", "--dir", dir)).out.trim(), "stopped");
		} finally {
			await roam("stop", "--dir", dir, "--wait", "1");
		}
	});

	it("says why a start was refused, its config file or folder and reason, also in `pi-roam status` once the supervisor gave up", async (t) => {
		const { home, roam, configDir } = await homeOf(t, "release");
		const file = join(configDir, "pi.json");
		await mkdir(configDir, { recursive: true, mode: 0o700 });
		await writeFile(file, "{}");
		await chmod(file, 0o666);
		const refused = await roam("--port", "0");
		assert.equal(refused.code, 1, refused.out);
		const why = new RegExp(`${file}: owned by uid \\d+, mode 666: others may write it; chmod o-w it`);
		assert.match(refused.out, why, "the start says the file and why");
		const status = await roam("status");
		assert.match(status.out, /last start\s+failed/, "status says the last start failed");
		assert.match(status.out, why, "status says why");
		await chmod(file, 0o600);
		// Opus, code review: a config folder others may write to refused the start as "other", its reason in the log only.
		await chmod(configDir, 0o777);
		const folder = await roam("--port", "0");
		assert.equal(folder.code, 1, folder.out);
		const reason = "owned by uid \\d+, mode 777: others may write it";
		assert.match(folder.out, new RegExp(`${configDir} holds what Pi Roam reads and runs: ${reason}`), "the folder");
		const foreground = await roam("server", "--port", "0");
		assert.equal(foreground.code, 1, foreground.out);
		assert.match(
			foreground.out,
			new RegExp(`pi-roam: ${configDir}: ${reason}`),
			"a config refusal: the folder and why",
		);
		await chmod(configDir, 0o700);
		const started = await roam("--port", "0");
		assert.equal(started.code, 0, started.out);
		assert.equal(await lastStartFailure(piDirsIn(home).state), undefined, "a start that listens forgets the failure");
	});

	it("says the config with no server and from a running one, its check failing on what wasn't applied", async (t) => {
		const { roam, configDir } = await homeOf(t);
		const marker = "SECRET-MARKER-0ffl1ne";
		await mkdir(configDir, { recursive: true, mode: 0o700 });
		await writeFile(join(configDir, "pi.json"), '{\n  // mine\n  "colour": "red",\n}');
		await writeFile(
			join(configDir, "mcp.json"),
			JSON.stringify({ mcpServers: { x: { url: `https://x/?k=${marker}` } } }),
		);
		const offline = await roam("config", "check", "--json");
		assert.equal(offline.code, 1, "a check of a config with an entry not applied exits 1");
		const said = JSON.parse(offline.out) as {
			v: number;
			files: { name: string; entries: { at: string; status: string }[]; unchecked?: string }[];
		};
		assert.equal(said.v, 1);
		assert.deepEqual(
			said.files.find(({ name }) => name === "pi.json")?.entries.map(({ at, status }) => [at, status]),
			[["/", "not-applied"]],
			"an unknown key is reported, not applied",
		);
		assert.match(said.files.find(({ name }) => name === "mcp.json")?.unchecked ?? "", /not checked offline/);
		assert.doesNotMatch(offline.out, new RegExp(marker), "nothing of a value offline");
		// Clean, with a part only a running server reports (the plugin sources'): offline it waits for none.
		await writeFile(join(configDir, "pi.json"), '{ "plugins": { "sources": [] } }');
		const clean = await roam("config", "check", "--json");
		assert.equal(clean.code, 0, `a clean config checks: ${clean.out}`);
		const cleanSaid = JSON.parse(clean.out) as { pending: string[]; files: { name: string; unchecked?: string }[] };
		assert.deepEqual(cleanSaid.pending, [], "no reporter pending offline");
		assert.match(
			cleanSaid.files.find(({ name }) => name === "pi.json")?.unchecked ?? "",
			/not checked offline: pi\.json's \/plugins\/sources \(pi\.plugin-sources\)/,
		);
		const started = await roam("--port", "0");
		assert.equal(started.code, 0, started.out);
		const online = await roam("config", "check", "--json");
		assert.equal(online.code, 0, online.out);
		assert.equal((JSON.parse(online.out) as { checked: boolean }).checked, true, "the running server's check");
		assert.match((await roam("config")).out, /^pi\.json$/m);
	});

	it("lists the Pis as one JSON object: the text's Pis in its order, their states and ports, none never started", async (t) => {
		const { home, roam } = await homeOf(t, "release");
		const running = await roam("--port", "0");
		assert.equal(running.code, 0, running.out);
		const port = Number(/port (\d+)\. Open \S+$/m.exec(running.out)?.[1]);
		const two = await roam("--pi", "two");
		assert.equal(two.code, 0, two.out);
		// The server keeps its picked port before it says it listens; stopped, the list reads it from there.
		const kept = JSON.parse(await readFile(join(piDirsIn(home, "two").data, "port.json"), "utf8")) as {
			port?: number;
		};
		assert.equal((await roam("stop", "--pi", "two")).out.trim(), "stopped");
		// A data directory with no config and nothing holding its sockets: a Pi that never started.
		await mkdir(join(pisDirsIn(home).data, "never"), { recursive: true, mode: 0o700 });
		const json = await roam("list", "--json");
		assert.equal(json.code, 0, json.out);
		assert.deepEqual(JSON.parse(json.out), {
			v: 1,
			pis: [
				{ name: "default", state: "running", port, dataDir: piDirsIn(home).data },
				{ name: "two", state: "stopped", port: kept.port, dataDir: piDirsIn(home, "two").data },
			],
		});
		const width = Math.max(String(port).length, String(kept.port).length);
		assert.equal(
			(await roam("list")).out,
			[
				`default  running  ${String(port).padEnd(width)}  ${piDirsIn(home).data}`,
				`two      stopped  ${String(kept.port).padEnd(width)}  ${piDirsIn(home, "two").data}`,
				"",
			].join("\n"),
		);
	});

	// Astra, code review: the list read the port by hand from a pi.json the start refuses whole, and named a port the
	// next start doesn't take.
	it("lists a stopped Pi's port as its next start takes it: none from a pi.json the reader refuses", async (t) => {
		const { home, roam } = await homeOf(t, "release");
		const dirs = piDirsIn(home, "other");
		await mkdir(dirs.config, { recursive: true, mode: 0o700 });
		await mkdir(join(dirs.data, "server"), { recursive: true, mode: 0o700 });
		await writeFile(join(dirs.config, "pi.json"), '{ "port": 9000, "plugins": { "off": false } }');
		await writeFile(join(dirs.data, "port.json"), '{ "port": 9001 }');
		const json = await roam("list", "--json");
		assert.equal(json.code, 0, json.out);
		const listed = JSON.parse(json.out) as { pis: { name: string; port?: number }[] };
		assert.equal(
			listed.pis.find(({ name }) => name === "other")?.port,
			9001,
			"the picked port, as the start takes it",
		);
	});

	it("gives a Pi's data directory as its real path once it was accepted, else as built", async (t) => {
		const { home, roam } = await homeOf(t, "release");
		// The Pis' data folder, a link to a folder elsewhere. "two" is accepted; "bad" too, then fails on its malformed
		// picked port; "loose" resolves and is refused (not private), its error naming the real path.
		const folder = pisDirsIn(home).data;
		const real = join(home, "real");
		// Each started once: its data folder holds the server's.
		for (const name of ["bad", "loose", "two"])
			await mkdir(join(real, name, "server"), { recursive: true, mode: 0o700 });
		await chmod(join(real, "loose"), 0o755);
		await mkdir(dirname(folder), { recursive: true, mode: 0o700 });
		await symlink(real, folder);
		const config = piDirsIn(home, "two").config;
		await mkdir(config, { recursive: true, mode: 0o700 });
		await writeFile(join(config, "pi.json"), JSON.stringify({ port: 51234 }));
		await writeFile(join(real, "bad", "port.json"), "{");
		const json = await roam("list", "--json");
		assert.equal(json.code, 0, json.out);
		const listed = JSON.parse(json.out) as {
			pis: { name: string; state: string; dataDir: string; error?: string }[];
		};
		assert.deepEqual(
			listed.pis.map(({ name, state, dataDir }) => [name, state, dataDir]),
			[
				["bad", "unknown", join(real, "bad")],
				["loose", "unknown", join(folder, "loose")],
				["two", "stopped", join(real, "two")],
			],
		);
		const refused = listed.pis[1]?.error ?? "";
		assert.ok(refused.includes(`the data directory ${join(real, "loose")} is not private`), refused);
	});

	// An empty list reads as every Pi gone: only a missing folder is no Pi. A file where the folder goes fails on every
	// account (root reads a folder it may not).
	it("fails the list when it cannot read the Pis' folder, never saying there is no Pi", async (t) => {
		const { home, roam } = await homeOf(t, "release");
		const folder = pisDirsIn(home).data;
		await mkdir(dirname(folder), { recursive: true, mode: 0o700 });
		await writeFile(folder, "");
		for (const args of [["list", "--json"], ["list"]]) {
			const failed = await roam(...args);
			assert.equal(failed.code, 1, failed.out);
			assert.match(failed.out, /^pi-roam: cannot list the Pis in .*ENOTDIR/m);
			assert.doesNotMatch(failed.out, /"pis"|no Pi yet/);
		}
	});

	// Valid JSON has no lone surrogate: a strict parser (Swift's JSONDecoder) refuses it, and with it the whole list.
	it("gives a diagnostic cut inside a character as well-formed JSON", async (t) => {
		const { roam, dataDir } = await homeOf(t, "release");
		await mkdir(dataDir, { recursive: true, mode: 0o700 });
		// An answer Pi Roam does not understand, quoted in its error cut at 200 UTF-16 units: between the emoji's halves.
		const head = '{"kind":"odd","text":"';
		const answer = { kind: "odd", text: `${"a".repeat(199 - head.length)}\u{1F600} and more` };
		assert.equal(JSON.stringify(answer).charCodeAt(199), 0xd83d);
		const odd = await takeSocket(serverSocket(dataDir), context, async () => answer);
		t.after(() => (odd.kind === "taken" ? odd.socket.release() : undefined));
		const json = await roam("list", "--json");
		assert.equal(json.code, 0, json.out);
		assert.doesNotMatch(json.out, /\\ud83d/i);
		const error = `pi-roam: ${serverSocket(dataDir)} answered ${JSON.stringify(answer).slice(0, 199)}\ufffd`;
		assert.deepEqual(JSON.parse(json.out), {
			v: 1,
			pis: [{ name: "default", state: "unknown", dataDir, error }],
		});
		assert.equal((await roam("list")).out, `default  unknown  -  ${error}\n`);
	});

	it("lists no Pi as an empty JSON list", async (t) => {
		const { roam } = await homeOf(t, "release");
		const json = await roam("list", "--json");
		assert.equal(json.code, 0, json.out);
		assert.equal(json.out, '{"v":1,"pis":[]}\n');
	});

	it("refuses a command line it does not understand", async (t) => {
		const { roam } = await homeOf(t, "release");
		assert.equal((await roam("bogus")).code, 2);
		assert.equal((await roam("--pi", "Not A Name")).code, 2);
		assert.equal((await roam("status", "--port", "1")).code, 2);
		assert.equal((await roam("status", "--wait", "1")).code, 2);
		assert.equal((await roam("stop", "--when-idle")).code, 2);
		assert.equal((await roam("stop", "--replacing", "12")).code, 2);
		assert.equal((await roam("restart", "--when-idle", "--replacing", "12")).code, 2);
		assert.equal((await roam("status", "--json")).code, 2);
		assert.equal((await roam("list", "--json", "--pi", "two")).code, 2);
		assert.equal((await roam("status", "--host", "0.0.0.0")).code, 2, "--host is a start's only");
		assert.equal((await roam("--host", "192.168.1.5")).code, 2, "loopback or every interface, nothing between");
		assert.equal((await roam("--host", "::")).code, 2);
		assert.equal((await roam("status", "--public-host", "pi.example.com")).code, 2, "--public-host: a start's");
		for (const name of ["localhost", "a.localhost:80", "127.0.0.5", "a@b", "[::1]", "pi_example.com"])
			assert.equal((await roam("--public-host", name)).code, 2, `${name}: no host name a proxy forwards`);
		assert.equal((await roam("--public-host", "pi.example.com:99999")).code, 2, "a port past 65535");
	});

	it("refuses a --public-host naming loopback or no address in any spelling the URL parser makes one", async (t) => {
		const { roam } = await homeOf(t, "release");
		for (const name of ["127.1", "2130706433", "0x7f.0.0.1", "0", "LOCALHOST.", "A.Localhost.:8443"])
			assert.equal((await roam("--public-host", name)).code, 2, `${name}: loopback or no address`);
	});

	it("a start admits the browser host of its public URL", async (t) => {
		const { roam } = await homeOf(t, "release");
		const started = await roam("--port", "0", "--public-host", "pi.example.com:08443");
		assert.equal(started.code, 0, started.out);
		const port = Number(/port (\d+)/.exec(started.out)?.[1]);
		assert.match(started.out, /^or through the proxy: https:\/\/pi\.example\.com:8443\/\S+$/m, "the link at it");
		assert.match((await roam("status")).out, /^\s+start's hosts\s+pi\.example\.com:8443$/m);
		// What a browser at https://pi.example.com:08443/ sends: the port as the URL parser writes it.
		const browser = { headers: { origin: "https://pi.example.com:8443" } };
		assert.equal(
			await statusAt("127.0.0.1", port, "pi.example.com:8443", browser),
			"200",
			"the browser's host admitted",
		);
	});

	it("starts with --host and --public-host handed to its server: every interface, the host name admitted, the owner link there too, signing in through it", async (t) => {
		const { roam } = await homeOf(t);
		const started = await roam("--port", "0", "--host", "0.0.0.0", "--public-host", "Pi.Example.com:443");
		assert.equal(started.code, 0, started.out);
		const line = /port (\d+) on every IPv4 interface \(0\.0\.0\.0\)\. Open http:\/\/127\.0\.0\.1:\d+(\/\S+)$/m.exec(
			started.out,
		);
		assert.ok(line !== null, started.out);
		const proxied = /^or through the proxy: https:\/\/pi\.example\.com(\/\S+)$/m.exec(started.out);
		assert.equal(proxied?.[1], line[2], "one link, at either origin, on a line of its own");
		const port = Number(line[1]);
		const status = await roam("status");
		assert.match(status.out, /^\s+listens on\s+0\.0\.0\.0 \(every IPv4 interface\)$/m);
		assert.match(status.out, /^\s+start's hosts\s+pi\.example\.com$/m);
		const address = OTHER_ADDRESS ?? "127.0.0.1";
		assert.equal(await statusAt(address, port, "pi.example.com"), "200", "the start's host name is admitted");
		assert.equal(await statusAt(address, port, "other.example"), "403");
		// The owner link's token, posted as its page at the host name does: a sign-in through the proxy.
		const token = new URL(`https://pi.example.com${line[2]}`).hash.slice(1);
		assert.equal(await ownerPost(address, port, "pi.example.com", token), "200", "the owner link signs in there");
		const login = await roam("login", "--link", "--public-host", "pi.example.com");
		assert.match(login.out, /^or through the proxy: https:\/\/pi\.example\.com\/\S+#\S+$/m, "a later link there too");
		// Asked otherwise than it runs: refused with the way to change it, the server as it was.
		const local = await roam("--host", "127.0.0.1");
		const refusal = /runs already on 0\.0\.0\.0, not --host 127\.0\.0\.1: pi-roam restart with them/;
		assert.match(local.out, refusal, "a start asking for another --host is refused");
		assert.equal(local.code, 1, local.out);
		const another = await roam("--public-host", "other.example.com");
		assert.equal(another.code, 1, another.out);
		assert.match(another.out, /runs already without --public-host other\.example\.com/);
		assert.equal((await roam()).code, 0, "a start that asks nothing of it finds it running");
		const same = await roam("restart");
		assert.equal(same.code, 0, same.out);
		assert.match(same.out, /on every IPv4 interface/, "a restart that names no listen flag keeps the start's");
		assert.match(same.out, /^or through the proxy: https:\/\/pi\.example\.com\/\S+#\S+$/m, "its host name too");
		const restarted = await roam("restart", "--port", String(port));
		assert.equal(restarted.code, 0, restarted.out);
		assert.doesNotMatch(restarted.out, /every IPv4 interface|through the proxy/, "a restart with another drops them");
		assert.match((await roam("restart")).out, new RegExp(`port ${port}\\.`), "a plain one keeps the port given");
	});

	it("listens where pi.json's host says, --host before it, reports it against where the server listens, and holds one it doesn't take", async (t) => {
		const { roam, configDir } = await homeOf(t);
		await mkdir(configDir, { recursive: true, mode: 0o700 });
		await writeFile(join(configDir, "pi.json"), '{ "host": "0.0.0.0" }');
		const hostEntry = async () => {
			const said = JSON.parse((await roam("config", "--json")).out) as {
				files: { name: string; entries: { at: string; status: string }[] }[];
			};
			return said.files.find(({ name }) => name === "pi.json")?.entries.find(({ at }) => at === "/host")?.status;
		};
		const started = await roam("--port", "0");
		assert.equal(started.code, 0, started.out);
		assert.match(started.out, /on every IPv4 interface \(0\.0\.0\.0\)/, "pi.json's host");
		assert.equal(await hostEntry(), "applied");
		const restarted = await roam("restart", "--port", "0", "--host", "127.0.0.1");
		assert.equal(restarted.code, 0, restarted.out);
		assert.doesNotMatch(restarted.out, /every IPv4 interface/, "--host before pi.json's");
		assert.equal(await hostEntry(), "next-start", "pi.json's host applies at the next start");
		await roam("stop");
		// A pi.json that doesn't validate is held, as with a bad port: the start keeps to loopback, the config says why.
		await writeFile(join(configDir, "pi.json"), '{ "host": "192.168.1.5" }');
		const held = await roam("--port", "0");
		assert.equal(held.code, 0, held.out);
		assert.doesNotMatch(held.out, /every IPv4 interface/, "a listen address it doesn't take: loopback");
		assert.match((await roam("config")).out, /\/host/, "the config names the bad listen address");
	});

	it("prints the owner link at --public-host in the foreground too", async (t) => {
		const env = await homeEnv(t);
		const dataDir = join(env.HOME!, "pi");
		const child = spawn(
			process.execPath,
			[...COMMAND, "server", "--dir", dataDir, "--port", "0", "--public-host", "pi.example.com"],
			{ env, stdio: ["ignore", "pipe", "inherit"] },
		);
		const exited = new Promise((resolve) => child.once("exit", resolve));
		t.after(async () => {
			child.kill("SIGTERM");
			await exited;
		});
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		await eventually(
			() => out,
			(text) => /^or through the proxy: https:\/\/pi\.example\.com\/\S+#\S+$/m.test(text),
		);
	});

	it("says where a Pi keeps its files and its plugin roots, as lines and as JSON, and makes none of them", async (t) => {
		const { home, roam } = await homeOf(t);
		const { config, plugins, data, state, cache } = piDirsIn(home, "work");
		const log = serverLog(state);
		const { sources, copies } = { sources: join(data, "plugin-sources"), copies: join(data, "plugin-copies") };
		const json = await roam("paths", "--pi", "work", "--json");
		assert.equal(json.code, 0, json.out);
		assert.deepEqual(JSON.parse(json.out), { config, plugins, data, state, cache, log, sources, copies });
		const lines = await roam("paths", "--pi", "work");
		assert.deepEqual(lines.out.trim().split("\n"), [
			`config   ${config}`,
			`plugins  ${plugins[0]}`,
			`plugins  ${plugins[1]}`,
			`data     ${data}`,
			`state    ${state}`,
			`cache    ${cache}`,
			`log      ${log}`,
			`sources  ${sources}`,
			`copies   ${copies}`,
		]);
		const dir = join(home, "one");
		const one = JSON.parse((await roam("paths", "--dir", dir, "--json")).out) as unknown;
		assert.deepEqual(one, {
			config: dir,
			plugins: [join(dir, "plugins")],
			data: dir,
			state: dir,
			cache: join(dir, "cache"),
			log: join(dir, "logs", "server.log"),
			sources: join(dir, "plugin-sources"),
			copies: join(dir, "plugin-copies"),
		});
		assert.deepEqual(await readdir(home), [], "paths makes nothing");
	});

	it("refuses a second server on a data directory that has one", async (t) => {
		const { roam } = await homeOf(t, "release");
		assert.equal((await roam("--port", "0")).code, 0);
		const second = await roam("server", "--port", "0");
		assert.equal(second.code, 1);
		assert.match(second.out, /another server runs/);
	});

	it("says the starts that died before the server served, which its supervisor handed it", async (t) => {
		const home = await homeOf(t);
		const failed = [{ at: Date.parse("2026-12-15T15:43:57.000Z"), exit: "exit 1" }];
		await launchPi(COMMAND, "default", home.dataDir, { ...home.env, [FAILED_STARTS]: JSON.stringify(failed) }).then(
			(server) => t.after(() => void server.kill("SIGKILL")),
		);
		const status = await home.roam("status");
		assert.match(
			status.out,
			/^ {2}failed starts {3}1 before this one: exit 1 at 2026-12-15T15:43:57\.000Z \(the log says why\)$/m,
		);
	});

	it("says the status of a server that reports no failed starts (an older checkout's)", async (t) => {
		const home = await homeOf(t);
		await mkdir(home.dataDir, { recursive: true, mode: 0o700 });
		// The status an older server answers: no `failedStarts`.
		const older = {
			kind: "running",
			pid: process.pid,
			workers: [],
			port: 2333,
			version: "0.0.1",
			startedAt: 1,
			applying: null,
		};
		const held = await takeSocket(serverSocket(home.dataDir), context, async () => older);
		assert.ok(held.kind === "taken");
		// Released before the case's teardown, whose stop would kill the pid it answers: this test's own.
		try {
			const status = await home.roam("status");
			assert.equal(status.code, 0, status.out);
			assert.match(status.out, /^running\n/);
			assert.doesNotMatch(status.out, /failed starts/);
		} finally {
			await held.socket.release();
		}
	});

	it("waits for a start that says its steps, printing each new one once", async (t) => {
		const { env, dataDir } = await homeOf(t);
		await mkdir(dataDir, { recursive: true, mode: 0o700 });
		const named = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => named.kill("SIGKILL"));
		// A stand-in supervisor (so the command spawns none) and a server that says two steps, then runs.
		const supervisor = await takeSocket(supervisorSocket(dataDir), context, async () => ({
			kind: "supervising",
			pid: named.pid,
			server: named.pid,
		}));
		const steps = ["installing npm:@acme/tools", "installing npm:@acme/tools", "loading the plugins"];
		const server = await takeSocket(serverSocket(dataDir), context, async (request) => {
			const { kind } = request as { readonly kind: string };
			if (kind !== "status") return { kind: "unknown", name: "owner-link" };
			const step = steps.shift();
			return step === undefined
				? {
						kind: "running",
						pid: named.pid,
						workers: [],
						port: 4242,
						version: "test",
						startedAt: 0,
						applying: null,
						failedStarts: [],
						failing: [],
					}
				: { kind: "starting", pid: named.pid, workers: [], step };
		});
		// Released before the home's cleanup, which would otherwise ask these stand-ins to stop and kill.
		const ran = await run(process.execPath, [...COMMAND, "--port", "0"], { env, timeout: 60_000 }).finally(
			async () => {
				if (server.kind === "taken") await server.socket.release();
				if (supervisor.kind === "taken") await supervisor.socket.release();
			},
		);
		assert.match(ran.stdout, /port 4242/);
		assert.deepEqual(
			ran.stderr.split("\n").filter((line) => line.startsWith("starting: ")),
			["starting: installing npm:@acme/tools", "starting: loading the plugins"],
			"each new step said once",
		);
	});

	// Astra, review round 3 (nit): with no server, a supervisor that did not answer read as "starting".
	it("says a supervisor that does not answer does not, instead of starting (slow)", async (t) => {
		const { roam, dataDir, configDir } = await homeOf(t, "release");
		await mkdir(dataDir, { recursive: true, mode: 0o700 });
		await mkdir(configDir, { recursive: true, mode: 0o700 });
		await writeFile(join(configDir, "pi.json"), "{}");
		// Held, answering nothing: as a hung supervisor.
		const silent = await takeSocket(supervisorSocket(dataDir), context);
		assert.equal(silent.kind, "taken");
		// Release before the home's cleanup: a stop on this stand-in would wait out another unanswered ask.
		const [status, list, json] = await Promise.all([roam("status"), roam("list"), roam("list", "--json")]).finally(
			() => silent.socket.release(),
		);
		assert.deepEqual([status.code, status.out.split("\n")[0]], [1, "supervisor not answering"]);
		assert.match(list.out, /^default\s+supervisor not answering\s/m);
		// The JSON's state is a code programs match, apart from the text's label.
		const listed = JSON.parse(json.out) as { pis: { name: string; state: string }[] };
		assert.deepEqual(
			listed.pis.map(({ name, state }) => ({ name, state })),
			[{ name: "default", state: "supervisorNotAnswering" }],
		);
	});

	// Windows only: there another process may hold a channel's pipe name (local-pipe.ts); a POSIX socket is proven by
	// its file.
	it(
		"says a holder that could not prove it is this Pi's by its code in the JSON, its label in the text",
		{
			skip: process.platform !== "win32",
		},
		async (t) => {
			const { roam, dataDir, configDir } = await homeOf(t, "release");
			await mkdir(dataDir, { recursive: true, mode: 0o700 });
			await mkdir(configDir, { recursive: true, mode: 0o700 });
			await writeFile(join(configDir, "pi.json"), "{}");
			const said = async () => {
				const [list, json] = await Promise.all([roam("list"), roam("list", "--json")]);
				const listed = JSON.parse(json.out) as { pis: { name: string; state: string }[] };
				return { text: list.out, codes: listed.pis.map(({ name, state }) => ({ name, state })) };
			};
			await unprovenHolder(t, supervisorSocket(dataDir));
			const supervisor = await said();
			assert.match(
				supervisor.text,
				/^default\s+supervisor's pipe held by a process that could not prove it is this Pi's\s/m,
			);
			assert.deepEqual(supervisor.codes, [{ name: "default", state: "supervisorUnproven" }]);
			await unprovenHolder(t, serverSocket(dataDir));
			const server = await said();
			assert.match(server.text, /^default\s+held by a process that could not prove it is this Pi's server\s/m);
			assert.deepEqual(server.codes, [{ name: "default", state: "unproven" }]);
		},
	);

	// Astra, review round 2 (S2): of two `pi-roam` started at once on an empty Pi, the one whose supervisor lost the
	// socket to the other's said "the server did not start".
	it("starts once when two `pi-roam` start the Pi at once; both print its port", async (t) => {
		const { roam } = await homeOf(t, "release");
		const both = await Promise.all([roam("--port", "0"), roam("--port", "0")]);
		const ports = both.map(({ code, out }) => {
			assert.equal(code, 0, out);
			const port = /port (\d+)\. Open \S+$/m.exec(out)?.[1];
			assert.ok(port, out);
			return port;
		});
		assert.equal(ports[0], ports[1]);
	});

	// Opus, review round 2 (N12): the server's log kept a looser mode it had.
	it("keeps the server's log private, also when it existed looser", async (t) => {
		const { roam, log } = await homeOf(t, "release");
		await mkdir(dirname(log), { recursive: true });
		await writeFile(log, "");
		await chmod(log, 0o644);
		assert.equal((await roam("--port", "0")).code, 0);
		assert.equal((await stat(log)).mode & 0o777, 0o600);
	});

	it("warns once in the server's log for each environment variable set by its name before the rename", async (t) => {
		const { roam, env, log } = await homeOf(t, "release");
		env.P4_RADIUS_GATEWAY = "not an origin";
		env.P4_PI_ENV_DAEMONS = "/nowhere";
		assert.equal((await roam("--port", "0")).code, 0);
		const warned = (text: string) => [...text.matchAll(/warning: (pi-roam: P4_\w+ is no longer read; set \w+)$/gm)];
		const text = await eventually(
			() => readFile(log, "utf8"),
			(read) => warned(read).length >= 2,
		);
		assert.deepEqual(
			warned(text).map(([, line]) => line),
			[
				"pi-roam: P4_RADIUS_GATEWAY is no longer read; set PI_ROAM_RADIUS_GATEWAY",
				"pi-roam: P4_PI_ENV_DAEMONS is no longer read; set PI_ROAM_PI_ENV_DAEMONS",
			],
		);
	});

	it("fails at once when the server cannot start, without waiting out its start time", async (t) => {
		const { roam } = await homeOf(t, "release");
		const busy = createServer();
		await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
		try {
			const port = (busy.address() as { readonly port: number }).port;
			const failed = await roam("--port", String(port));
			assert.equal(failed.code, 1);
			// The early end says why, from the failure the supervisor kept; waiting out the start's 30 s would say it is still
			// starting (ERNDL-1412: an upper bound on the elapsed time, 15 s, then 30 s, failed under four suites at once on a
			// busy machine).
			assert.match(
				failed.out,
				new RegExp(`did not start:\\n {2}cannot listen on 127\\.0\\.0\\.1:${port}: the port is in use\\nsee `),
				"the start says why it failed",
			);
		} finally {
			busy.close();
		}
	});
});

/**
 * Another process's hold of the pipe of the channel `path` (Windows), until the case ends: it answers each nonce with a
 * proof made of no key, beside a key file it did not write, so it never proves it is this Pi's.
 */
async function unprovenHolder(t: TestContext, path: string): Promise<void> {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.setEncoding("utf8");
		socket.on("data", () => socket.write(`${"0".repeat(64)}\n`));
	});
	await new Promise<void>((resolve) => server.listen(pipeOf(path), resolve));
	await writeFile(join(dirname(path), `${basename(path, ".sock")}.key`), "a".repeat(64));
	t.after(() => {
		for (const socket of sockets) socket.destroy();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
}
