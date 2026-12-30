// ThingsStore `self.open` failure teardown (`src/things/store.ts`):
// Chord's `NativeHandle.close` does not invoke the close callback when `open` rejects, so any already-attached
// `config`/`discovery`/`applied` followers and `absenceRevision` must be detached and reset before rethrowing.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	openStore,
	type PiRoamPrincipal,
	Server,
	sqliteBackend,
} from "@earendil-works/pi-roam/v1";
import { standInConfig } from "@earendil-works/pi-roam/v1/testing";
import { runtimeFacet } from "../../src/api/v1/testing/things-host.ts";
import { callerKey, SERVER } from "../../src/app.ts";
import { idlePluginsView } from "../../src/idle-plugins-view.ts";
import { PluginFailures } from "../../src/plugin-failures.ts";
import { AccessHandles, ThingsStore } from "../../src/things/contract.server.ts";
import thingsServerFacet from "../../src/things/server.ts";

await describe("ThingsStore self.open failure teardown", async () => {
	let host: ReturnType<typeof createHost<PiRoamPrincipal>> | undefined;
	let store: Awaited<ReturnType<typeof openStore>> | undefined;

	afterEach(async () => {
		await host?.close(context);
		host = undefined;
		await store?.close(context);
		store = undefined;
	});

	await it("detaches config and discovery followers and resets absence state when open rejects mid-setup", async () => {
		const baseConfig = standInConfig();
		const basePlugins = idlePluginsView(new PluginFailures());
		let configAttaches = 0;
		let configDetached = 0;
		let discoveryAttaches = 0;
		let discoveryDetached = 0;
		let appliedAttempts = 0;

		const config: typeof baseConfig = {
			...baseConfig,
			attach: (file) => async (observer, ctx) => {
				const attached = await baseConfig.attach(file)(observer, ctx);
				if (attached === undefined) {
					return;
				}
				configAttaches++;
				return {
					value: attached.value,
					detach: () => {
						configDetached++;
						attached.detach();
					},
				};
			},
		};

		const runtime = runtimeFacet(config, undefined, {
			...basePlugins,
			discovery: async () => {
				discoveryAttaches++;
				return {
					value: { plugins: [], problems: [] },
					detach: () => {
						discoveryDetached++;
					},
				};
			},
			applied: async () => {
				appliedAttempts++;
				if (appliedAttempts === 1) {
					throw new Error("applied attach failed");
				}
				return {
					value: { kinds: {} },
					detach: () => {},
				};
			},
		});

		store = await openStore(sqliteBackend(await openNodeSqliteDatabase(":memory:")), context);
		host = createHost<PiRoamPrincipal>({
			address: Server(),
			principal: SERVER,
			principalKey: callerKey,
			store,
			onError: () => {},
		});
		await host.load(
			[
				{ name: "runtime", facet: runtime.facet },
				{ name: "pi.things", facet: thingsServerFacet },
			],
			context,
		);

		// First attempt fails at `applied` attach; Chord retries and succeeds on attempt 2.
		await host.get(ThingsStore, {}, context);
		assert.equal(appliedAttempts, 2, "ThingsStore retried after first open failure");
		assert.equal(configAttaches, 2, "config attached once per attempt");
		assert.equal(discoveryAttaches, 2, "discovery attached once per attempt");
		assert.equal(configDetached, 1, "failed attempt detached its config follower before retry");
		assert.equal(discoveryDetached, 1, "failed attempt detached its discovery follower before retry");

		const handles = (await host.registry(AccessHandles, context)).value;
		assert.equal(
			handles?.pluginAbsence(),
			undefined,
			"idlePluginsView discovery: null leaves pluginAbsence undefined",
		);

		await host.close(context);
		host = undefined;
		assert.equal(configDetached, 2, "live attempt detached its config follower on close");
		assert.equal(discoveryDetached, 2, "live attempt detached its discovery follower on close");
	});
});
