// A cold start applies Pi's session defaults from `pi.json` on an SSH machine (`defaults-policy.ts`): the SSH
// connector is available while the plugins load, and placing the folder waits for its access object, so the
// initial policy push succeeds without a later file change. A real server, real Chord and a disposable sshd.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { makeThing, OneThing, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner as machineOwner, type TestServer, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { harnessBuiltIns } from "../../../test/support.ts";
import { valueHooksOf } from "../../../test/things/kind-server.ts";
import { eventually } from "../../../test/until.ts";
import { SshHost } from "../contract.ts";
import { SshDraft } from "../own.ts";
import { SSHD_SKIP, startSshd } from "./sshd.ts";

/** Pi's session defaults seed in `server`. */
function seedOf(server: TestServer) {
	return server.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: SessionDefaultsKind.name });
		const id = await until(one.thing, (thing) => thing !== "", within("the defaults seed", ctx));
		return ids.thing(id, SessionDefaultsKind);
	}, context);
}

await it(
	"Pi's session defaults from pi.json on cold start apply an SSH folder location during plugin load",
	{ skip: SSHD_SKIP },
	async (t) => {
		const sshd = await startSshd();
		const cleanup: { server?: TestServer; dir?: string } = {};
		t.after(async () => {
			try {
				if (cleanup.server !== undefined) {
					await cleanup.server.close(context);
				}
			} finally {
				try {
					await sshd.close();
				} finally {
					if (cleanup.dir !== undefined) {
						await rm(cleanup.dir, { recursive: true, force: true });
					}
				}
			}
		});
		const dir = await mkdtemp(join(tmpdir(), "pi-roam-cold-defaults-"));
		cleanup.dir = dir;
		let server = await testServer({ leaveOut: harnessBuiltIns("ssh") }, context);
		cleanup.server = server;
		const file = join(dir, "key");
		execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file]);
		const key = await readFile(file, "utf8");
		const publicKey = (await readFile(`${file}.pub`, "utf8")).trim();
		await sshd.authorize(publicKey);
		const folder = join(sshd.home, "work");
		await mkdir(folder, { recursive: true });
		const owner = await machineOwner(server, context);
		const workspace = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const staged = await server.host.root(
			async (ctx) => (await ctx.get(SshDraft, { workspace, machine: "" })).stageKey({ key }, ctx),
			context,
			{ principal: owner },
		);
		const box = await server.host.root(async (ctx) => {
			const made = await makeThing(
				await ctx.get(Things, {}),
				SshHost,
				{
					workspace,
					name: "Build box",
					input: {
						address: { host: "127.0.0.1", port: sshd.port, user: userInfo().username },
						hostKeys: [sshd.hostKey],
						signIn: { kind: "pasted", handle: staged.handle },
					},
					by: { kind: "person", person: owner.person },
				},
				ctx,
			);
			return made.thing;
		}, context);
		const hooks = await valueHooksOf(server.host, SessionDefaultsKind.name);
		const beforeSeed = await seedOf(server);
		assert.equal((await hooks.read(beforeSeed)).location, null);
		const location = { kind: "folder" as const, location: { machine: box, folder } };
		const kinds = { [SessionDefaultsKind.name]: { value: { location } } };
		// Stopped first: no watcher applies the file before the cold server starts.
		await server.stop(context);
		await writeFile(join(server.dataDir, "pi.json"), JSON.stringify({ kinds }), { mode: 0o600 });
		server = await server.restart(context);
		cleanup.server = server;
		const runtime = await server.host.registry(ServerRuntime, context);
		const check = () => runtime.value.config.check(within("the config check", context));
		const locationEntry = async () => {
			const answer = await check();
			assert.equal(answer.checked, true);
			const piFile = answer.files.find(({ name }) => name === "pi.json");
			assert.ok(piFile !== undefined);
			return { piFile, entry: piFile.entries.find(({ at }) => at === "/kinds/pi.sessions.defaults/value") };
		};
		await eventually(
			async () => (await locationEntry()).entry?.status,
			(status) => status === "applied",
		);
		const { piFile, entry } = await locationEntry();
		assert.deepEqual(piFile.problems, []);
		assert.deepEqual(piFile.pending, []);
		assert.deepEqual(entry === undefined ? undefined : [entry.status, entry.text, entry.effective], [
			"applied",
			"location: pushed",
			location,
		]);
		const afterHooks = await valueHooksOf(server.host, SessionDefaultsKind.name);
		const afterSeed = await seedOf(server);
		assert.deepEqual((await afterHooks.read(afterSeed)).location, location);
		assert.deepEqual(server.errors, []);
	},
);
