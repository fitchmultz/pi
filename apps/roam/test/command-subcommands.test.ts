// The command's plugin and restore verbs, from a checkout or the packed release.
// roam-test: heavy (launches a copy of Pi Roam or applies with builds)
// roam-test: parts 2

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it as each } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { encodeSnapshot } from "@earendil-works/chord/sync";
import {
	type Host,
	type KindName,
	type PiRoamPrincipal,
	type ThingId,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { BackupKind } from "@earendil-works/pi-roam/v1/backup";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	FileSystemSyncRemote,
	NodeExecutionEnv,
	OneThing,
	ServerRuntime,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { serverLog } from "../src/files.ts";
import { COMMAND } from "../src/install.ts";
import { ASK_MS, askServer } from "../src/local-socket.ts";
import { lastStartFailure } from "../src/start-result.ts";
import { ThingsStore } from "../src/things/contract.server.ts";
import { commandResult, concurrency, field, homeOf, type Ran, rowsOf, run } from "./command-fixture.ts";
import { copyApp } from "./copied.ts";
import { defined } from "./defined.ts";
import { storeWithWriter } from "./store-with-writer.ts";
import { envWithHome, manifestOf, piDirsIn, REQUIRED_BUILT_INS, temporaryHome, written } from "./support.ts";
import { inParts } from "./test-part.ts";
import { eventually } from "./until.ts";

const it = inParts(each);

/** Pi `pi`'s one thing of kind `kind`, once it is made (a seeded thing). */
async function oneOf(pi: { readonly host: Host<PiRoamPrincipal> }, kind: KindName): Promise<ThingId> {
	const one = await pi.host.get(OneThing, { kind }, context);
	try {
		return await until(one.thing, (thing) => thing !== "", within(`the one ${kind}`, context));
	} finally {
		one.release();
	}
}

/** A real Pi backed up to `folder` (its server store: the index), then gone; its backup device. */
async function backedUpTo(folder: string): Promise<string> {
	await mkdir(folder, { recursive: true });
	const old = await testServer({ plugins: [] }, context);
	try {
		const pi = await (await old.host.get(Things, {}, context)).pi({}, context);
		const machine = await oneOf(old, ThisDevice.name);
		const { person, name } = await (await old.host.get(ThingsStore, {}, context)).machineOwner({}, context);
		const client = await old.client({ kind: "person", person, name }, context);
		let target: string;
		try {
			const thing = await oneOf(old, BackupKind.name);
			const manage = withTicks(await client.get(BackupKind.contract, { workspace: pi, thing }, context), "manage");
			assert.ok(manage !== undefined, "the owner manages the backup");
			await manage.setTarget({ type: "folder", settings: { machine, path: folder } }, context);
			await manage.setEnabled(true, context);
			target = defined(manage.target.value).target;
		} finally {
			await client.close(context);
		}
		const store = (await old.host.registry(ServerRuntime, context)).value.store;
		// The server store's bookmark at the target, `server-<device>.json`: the backup's device names it.
		const targetDir = join(old.dataDir, "backup", target);
		const bookmark = await eventually(
			async () => (await readdir(targetDir)).find((file) => /^server-.+\.json$/.test(file)),
			(file) => file !== undefined,
		);
		await eventually(
			async () =>
				field(
					JSON.parse(await readFile(join(targetDir, defined(bookmark)), "utf8").catch(() => "{}")),
					"syncedHead",
				),
			(head) => head === store.lastSeq,
		);
		return defined(bookmark).slice("server-".length, -".json".length);
	} finally {
		await old.close(context);
	}
}

/** `pi-roam ...args` with `env`, `input` written to its stdin: what it printed and its exit code. */
async function withInput(args: readonly string[], env: NodeJS.ProcessEnv, input: string): Promise<Ran> {
	const child = spawn(process.execPath, [...COMMAND, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
	let out = "";
	child.stdout.on("data", (chunk: Buffer) => {
		out += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		out += chunk.toString();
	});
	child.stdin.end(input);
	const code = await new Promise<number>((done) => {
		child.once("exit", (exit) => done(exit ?? 1));
	});
	return { code, out };
}

await describe("the pi-roam command", { concurrency }, async () => {
	await Promise.all([
		it("loads the plugins of its own plugin root and of the family folder's, a plugin of one name from its own", async (t) => {
			const { home, roam, dataDir } = await homeOf(t, "release");
			// Spelled out, not taken from `PiDirs.plugins`: their order is what this case checks.
			const own = join(piDirsIn(home).config, "plugins");
			const family = join(home, ".config", "pi", "plugins");
			// A plugin `<folder>` answering `where` to its command `<folder>.where`, in the plugin root `root`.
			const plugin = async (root: string, folder: string, where: string) => {
				await written(join(root, folder, "plugin.json"), manifestOf(`roam-test-${folder}`));
				await written(
					join(root, folder, "server.ts"),
					`import { contribute, defineFacet, plugin } from "@earendil-works/pi-roam/v1";
import { ServerCommands } from "@earendil-works/pi-roam/v1/server";

export default defineFacet((host) => {
	contribute(host, plugin("roam-test-${folder}").id("where"), (self) => {
		self.contribute(ServerCommands, { name: "${folder}.where", run: async () => "${where}" });
	});
});
`,
				);
			};
			await plugin(own, "both", "own");
			await plugin(family, "both", "family");
			await plugin(family, "family", "family");
			// The command `family.problems`: the paths of the discovery's problems, as the Plugins page lists them.
			await written(join(family, "problems", "plugin.json"), manifestOf("roam-test-problems"));
			await written(
				join(family, "problems", "server.ts"),
				`import { contribute, defineFacet, plugin } from "@earendil-works/pi-roam/v1";
import { ServerCommands, ServerRuntime } from "@earendil-works/pi-roam/v1/server";

export default defineFacet((host) => {
	contribute(host, plugin("roam-test-problems").id("problems"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.contribute(ServerCommands, {
			name: "family.problems",
			run: async (ctx) => {
				const attached = await runtime.value.plugins.discovery({ advance: () => {}, end: () => {} }, ctx);
				attached?.detach();
				return attached?.value.problems.map(({ path }) => path) ?? null;
			},
		});
	});
});
`,
			);
			const started = await roam("--port", "0");
			assert.equal(started.code, 0, started.out);
			const answers: Record<string, unknown> = {};
			for (const folder of ["both", "family"]) {
				const reply = await askServer(dataDir, { kind: "command", name: `${folder}.where` }, ASK_MS);
				assert.ok(
					reply.kind === "answered" && reply.answer.kind === "answer",
					`${folder}.where unserved: ${JSON.stringify(reply)}`,
				);
				answers[folder] = reply.answer.value;
			}
			const expected = { both: "own", family: "family" };
			assert.deepEqual(answers, expected, "each command answers from the most specific folder holding its plugin");
			const problems = await askServer(dataDir, { kind: "command", name: "family.problems" }, ASK_MS);
			assert.deepEqual(
				problems,
				{ kind: "answered", answer: { kind: "answer", value: [] } },
				"the family's copy of both is shadowed: no problem the Plugins page would list as not loaded",
			);
			// The Pi's own copy gone, an apply loads the family folder's in its place.
			await rm(join(own, "both"), { recursive: true });
			const applied = await roam("apply");
			assert.equal(applied.code, 0, applied.out);
			const after = await askServer(dataDir, { kind: "command", name: "both.where" }, ASK_MS);
			assert.deepEqual(after, { kind: "answered", answer: { kind: "answer", value: "family" } });
		}),

		it("starts with a plugin of its own that fails, saying it fails by its manifest's name with the log, in status too, and no more once fixed and applied", async (t) => {
			const { home, roam } = await homeOf(t, "release");
			const own = join(piDirsIn(home).config, "plugins");
			// Its folder's name unlike its manifest's: the line names the manifest's.
			await written(join(own, "broken-folder", "plugin.json"), manifestOf("roam-test-broken"));
			const facet = join(own, "broken-folder", "server.ts");
			await written(facet, 'throw new Error("broken at evaluation");\nexport default {};\n');
			const line = `failing: roam-test-broken (the Plugins page, or ${serverLog(piDirsIn(home).state)})`;
			const started = await roam("--port", "0");
			assert.equal(started.code, 0, started.out);
			assert.ok(started.out.includes(line), started.out);
			const status = await roam("status");
			assert.match(status.out, /^\s+failing\s+roam-test-broken \(the Plugins page, or /m, status.out);
			await written(
				facet,
				'import { defineFacet } from "@earendil-works/pi-roam/v1";\nexport default defineFacet(() => {});\n',
			);
			const applied = await roam("apply");
			assert.equal(applied.code, 0, applied.out);
			const fixed = await roam("status");
			assert.ok(!fixed.out.includes("failing"), fixed.out);
		}),

		// Astra, review of the config paths: under umask 000 the server made the shared plugin root 0777, and every other
		// Pi's start then refused it.
		it("makes a missing plugin root private under the user's own folder, whatever the umask", async (t) => {
			const { home, roam, env } = await homeOf(t);
			// The family folder is the person's: a missing root is made only below a folder of theirs that exists.
			await mkdir(join(home, ".config", "pi"), { recursive: true, mode: 0o700 });
			const started = await run(
				"/bin/sh",
				["-c", 'umask 000; exec "$0" "$@"', process.execPath, ...COMMAND, "--port", "0"],
				{
					env,
					timeout: 60_000,
				},
			);
			assert.match(started.stdout, /port \d+/);
			const family = join(home, ".config", "pi", "plugins");
			assert.equal((await stat(family)).mode & 0o777, 0o700, "the made plugin root is private");
			assert.equal((await roam("--pi", "other", "--port", "0")).code, 0, "another Pi starts beside it");
			await roam("stop", "--pi", "other");
		}),

		it("installs a folder plugin source with --yes, lists it, refuses an install without a terminal, and on a stopped Pi", async (t) => {
			const { roam, home } = await homeOf(t, "release");
			const folder = join(home, "code", "mine");
			await mkdir(folder, { recursive: true });
			await writeFile(
				join(folder, "plugin.json"),
				JSON.stringify({ name: "ana.mine", version: "1.0.0", title: "Mine", description: "Mine." }),
			);
			await writeFile(
				join(folder, "server.ts"),
				'import { defineFacet } from "@earendil-works/pi-roam/v1";\nexport default defineFacet(() => {});\n',
			);
			const started = await roam("--port", "0");
			assert.equal(started.code, 0, started.out);
			// Not a terminal here: the question can't be asked.
			assert.match((await roam("plugin", "install", folder)).out, /not interactive: add --yes/);
			const installed = await roam("plugin", "install", folder, "--yes");
			assert.equal(installed.code, 0, installed.out);
			assert.match(installed.out, /^installed .*code\/mine/m);
			const listed: unknown = JSON.parse((await roam("plugin", "sources", "--json")).out);
			assert.deepEqual(
				rowsOf(listed, "sources").map((row) => field(row, "source")),
				[`dir:${await realpath(folder)}`],
			);
			await roam("stop");
			const stopped = await roam("plugin", "install", folder, "--yes");
			assert.deepEqual([stopped.code, /not running/.test(stopped.out)], [1, true], stopped.out);
		}),

		it("makes a plugin with `pi-roam plugin new`: here with no Pi running, through the running Pi's control plugin installed; never in a plugin root", async (t) => {
			const { roam, home } = await homeOf(t, "release");
			const code = join(home, "code");
			await mkdir(code, { recursive: true });
			const offline = await roam("plugin", "new", "~/code/first", "--name", "ana.first", "--description", "First.");
			assert.deepEqual(offline, {
				code: 0,
				out: `made ${join(await realpath(code), "first")}\nstart the Pi, then: pi-roam plugin install ${join(await realpath(code), "first")}\n`,
			});
			assert.ok((await readdir(join(code, "first"))).includes("plugin.json"));
			// The Pi's own root and the family's, made but empty, no Pi data yet: a folder in either is refused, written nowhere.
			const { plugins } = piDirsIn(home);
			for (const root of plugins) {
				await mkdir(root, { recursive: true });
				const refused = await roam(
					"plugin",
					"new",
					join(root, "inside"),
					"--name",
					"ana.inside",
					"--description",
					"D.",
				);
				assert.equal(refused.code, 1, refused.out);
				assert.match(
					refused.out,
					/is in or holds the plugin root .*: new makes a plugin as a source in a folder of its own/,
				);
				assert.deepEqual(await readdir(root), []);
			}
			const started = await roam("--port", "0");
			assert.equal(started.code, 0, started.out);
			const made = await roam(
				"plugin",
				"new",
				join(code, "second"),
				"--name",
				"ana.second",
				"--description",
				"Second.",
			);
			assert.equal(made.code, 0, made.out);
			assert.match(made.out, new RegExp(`^made ${join(await realpath(code), "second")}\n`));
			assert.match(made.out, /^installed /m);
			const listed: unknown = JSON.parse((await roam("plugin", "list", "--json")).out);
			assert.ok(
				rowsOf(listed, "plugins").some((row) => field(row, "name") === "ana.second"),
				"the made plugin is loaded",
			);
			// The running Pi's sources root: refused through its control plugin as by the command's own check.
			const sources = await roam(
				"plugin",
				"new",
				join(piDirsIn(home).data, "plugin-sources", "x"),
				"--name",
				"ana.x",
				"--description",
				"D.",
			);
			assert.deepEqual([sources.code, /holds the plugin root/.test(sources.out)], [1, true], sources.out);
			// The server's own refusal, asked directly (the command's check refused before asking): nothing written there.
			const { data } = piDirsIn(home);
			const direct = await askServer(
				data,
				{
					kind: "command",
					name: "plugin-new",
					args: { folder: join(data, "plugin-sources", "x"), name: "ana.x", description: "D." },
				},
				60_000,
			);
			assert.ok(
				direct.kind === "answered" &&
					direct.answer.kind === "failed" &&
					/holds the plugin root/.test(direct.answer.error),
				JSON.stringify(direct),
			);
			assert.ok(!(await readdir(join(data, "plugin-sources"))).includes("x"), "nothing made in the sources root");
			const again = await roam("plugin", "new", join(code, "second"), "--name", "ana.third", "--description", "D.");
			assert.deepEqual([again.code, /already exists/.test(again.out)], [1, true], again.out);
			assert.equal((await roam("plugin", "new", join(code, "x"), "--name", "ana.x")).code, 2, "no --description");
			assert.equal((await roam("status", "--name", "ana.x")).code, 2, "plugin new's flags only");
		}),

		it("turns a plugin off and on with `pi-roam plugin`, lists the plugins, and says a stopped Pi switches nothing", async (t) => {
			const { home, roam } = await homeOf(t, "release");
			const dir = join(piDirsIn(home, "default").plugins[0], "polls");
			await mkdir(dir, { recursive: true });
			await writeFile(
				join(dir, "plugin.json"),
				JSON.stringify({ name: "acme.polls", version: "1.0.0", title: "Polls", description: "Polls." }),
			);
			await writeFile(
				join(dir, "server.ts"),
				'import { defineFacet } from "@earendil-works/pi-roam/v1";\nexport default defineFacet(() => {});\n',
			);
			const started = await roam("--port", "0");
			assert.equal(started.code, 0, started.out);
			assert.match((await roam("plugin", "list")).out, /^yours\s+acme\.polls\s+on\s+1\.0\.0$/m);
			const off = await roam("plugin", "off", "acme.polls");
			assert.equal(off.code, 0, off.out);
			assert.match(off.out, /^acme\.polls {2}off$/m);
			const listed: unknown = JSON.parse((await roam("plugin", "list", "--json")).out);
			const polls = rowsOf(listed, "plugins").find((row) => field(row, "name") === "acme.polls");
			assert.deepEqual(field(polls, "switch"), {
				kind: "free",
				on: false,
				from: "app",
			});
			assert.deepEqual(await roam("plugin", "on", "acme.gone"), { code: 1, out: "acme.gone: no plugin has it\n" });
			assert.equal((await roam("plugin", "off", "Not A Name")).code, 1);
			assert.equal((await roam("plugin", "on", "acme.polls")).code, 0);
			await roam("stop");
			assert.deepEqual(await roam("plugin", "off", "acme.polls"), {
				code: 1,
				out: "pi-roam: not running: start it, or set it in pi.json's plugins.off\n",
			});
		}),

		it("checks a plugin's repository with `pi-roam plugin check`, no Pi asked; refuses a verb, words or flags it lacks", async (t) => {
			const { home, roam } = await homeOf(t);
			const hello = fileURLToPath(new URL("../examples/hello", import.meta.url));
			assert.deepEqual(await roam("plugin", "check", hello), { code: 0, out: `${hello}: no findings\n` });
			assert.deepEqual(await roam("plugin", "check", hello, "--json"), { code: 0, out: "[]\n" });
			const gone = join(home, "gone");
			assert.deepEqual(await roam("plugin", "check", gone), { code: 1, out: `pi-roam: ${gone} is no folder\n` });
			assert.equal((await roam("plugin")).code, 2);
			assert.equal((await roam("plugin", "bogus")).code, 2);
			assert.equal((await roam("plugin", "check", hello, "two")).code, 2);
			assert.equal((await roam("plugin", "check", hello, "--pi", "two")).code, 2);
			assert.equal((await roam("plugin", "check", hello, "--wait", "1")).code, 2);
			assert.equal((await roam("plugin", "list", "extra")).code, 2);
			assert.equal((await roam("status", "--only")).code, 2, "only plugin's verbs take --only");
			assert.equal((await roam("status", "extra")).code, 2, "only plugin takes words");
			assert.deepEqual(await readdir(home), [], "no Pi made");
		}),

		// A Pi in use is never written over: `--from` refuses a data directory that holds anything (below), the restore on
		// the Pi's page a Pi with sessions (`notNewPi`, the backup plugin's onboarding test).
		it("restore asks whose backup when a folder holds several Pis', and takes --from or --radius, not both", async (t) => {
			const { roam, home, env } = await homeOf(t);
			const folder = join(home, "backups");
			await mkdir(folder);
			const writer = await storeWithWriter();
			try {
				const remote = new FileSystemSyncRemote(new NodeExecutionEnv({ cwd: folder }), folder);
				await writer.add(1);
				// Two Pis' server stores, each with a published history (stand-ins: a restore takes any store).
				for (const device of ["aaa", "bbb"]) {
					const body = encodeSnapshot(writer.store.export(context));
					await remote.putBatch(`server-${device}`, 0, writer.store.lastSeq, device, body, context, {
						archive: true,
					});
				}
			} finally {
				await writer.close();
			}
			// No input to answer with (its stdin ends at once): it names both and ends.
			const which = await withInput(["restore", "--from", folder, "--pi", "two", "--port", "0"], env, "");
			assert.equal(which.code, 1, which.out);
			assert.match(which.out, /Restore which:/);
			assert.match(which.out, /aaa/);
			assert.match(which.out, /bbb/);
			assert.match(which.out, /no answer: the input ended/);
			await roam("stop", "--pi", "two");
			assert.equal((await roam("restore", "--from", folder, "--radius")).code, 2, "a folder or Radius, not both");
			assert.equal((await roam("status", "--from", folder)).code, 2, "--from is restore's only");
			assert.equal((await roam("status", "--radius")).code, 2, "--radius is restore's only");
		}),

		it("restore --from never writes over a Pi made before, also one with no session yet", async (t) => {
			const { roam, home } = await homeOf(t, "release");
			const folder = join(home, "backups");
			await backedUpTo(folder);
			// Started once and stopped: no session, but stores that may hold projects, notes, people and settings.
			const started = await roam("--pi", "two", "--port", "0");
			assert.equal(started.code, 0, started.out);
			await roam("stop", "--pi", "two");
			const used = await roam("restore", "--from", folder, "--pi", "two");
			assert.equal(used.code, 1, used.out);
			assert.match(used.out, /is not empty: restore --from makes a new Pi only/);
		}),

		it("restores a Pi a folder backed up and starts it: its port and its owner's sign-in link", async (t) => {
			const { roam, home } = await homeOf(t);
			const folder = join(home, "backups");
			await backedUpTo(folder);
			const restored = await roam("restore", "--from", folder, "--pi", "two", "--port", "0");
			assert.equal(restored.code, 0, restored.out);
			assert.match(restored.out, /restoring… the Pi restarts as the restored one/);
			assert.match(restored.out, /port \d+\. Open http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/#\S+$/m);
			assert.match((await roam("status", "--pi", "two")).out, /running/);
		}),

		it("restores through the new Pi: asks where, restarts as the restored one, its owner's link", async (t) => {
			const { home, env } = await homeOf(t);
			const folder = join(home, "backups");
			await backedUpTo(folder);
			// The answers: a folder, then its path; one Pi's backup there, so no question whose.
			const ran = await withInput(["restore", "--pi", "two", "--port", "0"], env, `1\n${folder}\n`);
			assert.equal(ran.code, 0, ran.out);
			assert.match(ran.out, /a new Pi on port \d+/);
			assert.match(ran.out, /restoring… the Pi restarts as the restored one/);
			assert.match(ran.out, /port \d+\. Open http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/#\S+$/m);
			const status = await withInput(["status", "--pi", "two"], env, "");
			assert.match(status.out, /running/);
		}),

		it("restores from a folder on a machine: the owner's machines, connect another… prints the page's link", async (t) => {
			const { home, env } = await homeOf(t);
			const folder = join(home, "backups");
			await backedUpTo(folder);
			// The answers: a folder on a machine; no Radius sign-in; connect another…, Enter (none connected); then the first
			// (a fresh Pi's only one: This device); its path.
			const input = `3\nn\n2\n\n1\n${folder}\n`;
			const ran = await withInput(["restore", "--pi", "two", "--port", "0"], env, input);
			assert.equal(ran.code, 0, ran.out);
			assert.match(ran.out, /Which machine:\n {2}1\) \S.*\n {2}2\) connect another…/);
			assert.match(
				ran.out,
				/Connect it in the new Pi: open http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/#\S+, then/,
			);
			assert.match(ran.out, /port \d+\. Open http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/#\S+$/m);
		}),

		it("says a required plugin that failed to start, by its name and not what it threw, from the start and in status", async (t) => {
			const copy = await copyApp();
			t.after(() => copy.remove());
			const home = await temporaryHome("pi-roam-home-");
			t.after(() => rm(home, { recursive: true, force: true }));
			const env = envWithHome(home);
			// The plugins Pi can't run without alone, the chrome's server facet throwing.
			await writeFile(
				join(copy.app, "plugins", "package.json"),
				JSON.stringify({ type: "module", chord: { plugins: [...REQUIRED_BUILT_INS] } }),
			);
			await writeFile(
				join(copy.app, "plugins", "chrome", "server.ts"),
				'import { defineFacet } from "@earendil-works/pi-roam/v1";\nexport default defineFacet(() => { throw new Error("chrome broken"); });\n',
			);
			const copied = (...args: string[]) => commandResult(copy.command, env, ...args);
			const line = "pi.chrome failed to start, and Pi can't run without it";
			const started = await copied("start", "--port", "0");
			assert.equal(started.code, 1, started.out);
			assert.ok(started.out.includes(line), started.out);
			assert.ok(!started.out.includes("chrome broken"), "what it threw is the log's alone");
			const kept = await lastStartFailure(piDirsIn(home).state);
			assert.deepEqual(kept?.failure, { code: "plugins", problems: [{ text: line }] });
			const status = await copied("status");
			assert.ok(status.out.includes(line), status.out);
		}),

		it("says a missing built-in plugins folder as a plugins refusal naming it, in start.json too", async (t) => {
			const copy = await copyApp();
			t.after(() => copy.remove());
			const home = await temporaryHome("pi-roam-home-");
			t.after(() => rm(home, { recursive: true, force: true }));
			const env = envWithHome(home);
			const shipped = join(copy.app, "plugins");
			await rename(shipped, join(copy.app, "plugins-away"));
			const started = await commandResult(copy.command, env, "start", "--port", "0");
			assert.equal(started.code, 1, "the start fails");
			const kept = await lastStartFailure(piDirsIn(home).state);
			assert.equal(kept?.failure.code, "plugins", JSON.stringify(kept));
			assert.ok(
				kept.failure.problems.some(
					({ text }) => text.includes(shipped) && text.includes("lists none of Pi's plugins"),
				),
				JSON.stringify(kept),
			);
		}),

		// An apply is the control plugin's command over the socket.
		it("applies the changed plugins with `pi-roam apply`, and fails on a Pi that does not run", async (t) => {
			const { roam } = await homeOf(t);
			assert.equal((await roam("apply")).code, 1);
			assert.equal((await roam("--port", "0")).code, 0);
			const applied = await roam("apply");
			assert.equal(applied.code, 0, applied.out);
			assert.match(applied.out, /^applied$/m);
		}),
	]);
});
