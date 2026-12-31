// Checks that a worker retries unreadable plugin manifests and publishes only changes to display identity.

import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { WorkerPluginIdentity } from "@earendil-works/pi-roam/v1/worker";
import { workerPluginIdentities } from "../src/worker.ts";
import { recording } from "./observer.ts";

await it("retries an unreadable worker manifest on the next reload and publishes only changed identities", async (t) => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-worker-identity-")));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const plugin = ids.pluginPath("tools");
	const name = ids.plugin("acme.tools");
	const identities = workerPluginIdentities();
	const observer = recording<readonly WorkerPluginIdentity[]>();
	const attached = await identities.attach(observer, context);
	assert.ok(attached);
	t.after(() => attached.detach());
	const runs = new Map([[plugin, { dir, digest: "first" }]]);
	await identities.take(runs);
	const before = observer.values.length;

	await writeFile(join(dir, "plugin.json"), JSON.stringify({ name, title: "Session Tools" }));
	await identities.take(runs);
	assert.deepEqual(observer.values.slice(before), [[{ plugin, manifest: { name, title: "Session Tools" } }]]);
	assert.equal(before, 0, "the unreadable manifest did not change the identities");

	await identities.take(new Map([[plugin, { dir, digest: "reloaded" }]]));
	assert.equal(observer.values.length, 1, "same display identity despite new code");
});
