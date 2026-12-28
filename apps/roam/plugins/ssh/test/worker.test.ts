// A background worker facet (prompt loads, file MCP servers) has its own context, not a Durable task's. Exercise
// the real session harness and target admission; only ssh is a stand-in, running pi-env in a disposable home.

import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids, within } from "@earendil-works/pi-roam/v1/testing";
import { envPathsOn } from "@earendil-works/pi-roam/v1/worker";
import { MachineFetches, MachineProcesses, MachineUploads } from "@earendil-works/pi-roam/v1/worker/environments";
import { atEnd, caseFolder } from "../../../test/case-end.ts";
import { talked } from "../../../test/program.ts";
import { e2eWorld, output } from "./e2e-world.ts";

const SSH = `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
[ "$2" = sandbox.invalid ] || exit 1
shift 2
export HOME="\${0%/*}"
cd "$HOME" || exit 1
exec sh -c "$*"
`;

await it("a background facet can resolve an SSH environment and use its program, fetch, and uploads", async (t) => {
	const home = await caseFolder(t, "pi-roam-ssh-worker-");
	const path = process.env.PATH;
	assert.ok(path !== undefined);
	atEnd(t, () => {
		process.env.PATH = path;
	});
	await writeFile(join(home, "ssh"), SSH, { mode: 0o700 });
	process.env.PATH = `${home}:${path}`;
	const w = await e2eWorld();
	atEnd(t, () => w.close());
	const machine = await w.make("Sandbox", {
		address: { host: "sandbox.invalid" },
		hostKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMJisdjhOE8uazpIcQL5GaHK6ZUG4lN3O0mlesuTlkOQ"],
		signIn: { kind: "system" },
	});
	await w.h.held(machine, (held) => held.granted.has("work"), within("Work on Sandbox", context));
	const harness = await w.h.harness(context);
	await harness.ready(context);
	const env = await harness.env({ machine, folder: ids.folder(home) }, context);
	assert.ok(env, "the harness gave the SSH environment");
	assert.equal(await output(env, ["sh", "-c", 'printf %s "$HOME"']), home);

	const programs = await w.h.host.registry(MachineProcesses, context);
	assert.deepEqual(await talked((options) => programs.value.start(env, options, context)), {
		output: `${home}\nhi there\n`,
		code: 0,
	});
	const uploads = await w.h.host.registry(MachineUploads, context);
	assert.equal(await uploads.value.folder(env, context), envPathsOn(process.platform, {}, home).uploads);
	await using server = createServer((_request, response) => response.end("from Sandbox"));
	await once(server.listen(0, "127.0.0.1"), "listening");
	const address = server.address();
	assert.ok(address !== null && typeof address !== "string");
	const fetches = await w.h.host.registry(MachineFetches, context);
	const response = await fetches.value.fetch(env, context)(`http://127.0.0.1:${address.port}`);
	assert.equal(await response.text(), "from Sandbox");
});
