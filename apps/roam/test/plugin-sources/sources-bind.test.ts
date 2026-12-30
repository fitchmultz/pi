// SourcesBase.bind (`src/plugin-sources/plugin-sources.ts`) follower retention and teardown:
// - Retains both `config.attach` and `binding.marks` handles and detaches them on `close()` or the returned detach.
// - Detaches prior handles when rebound.
// - Detaches the already-attached `config` handle when `binding.marks` rejects.

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type PluginMarks } from "@earendil-works/pi-roam/v1";
import { standInConfig } from "@earendil-works/pi-roam/v1/testing";
import { KINDS } from "../../src/app.ts";
import { pluginRows } from "../../src/plugin-rows.ts";
import { SourcesBase, type SourcesBinding } from "../../src/plugin-sources/plugin-sources.ts";
import { folders } from "./sources-server.ts";

const dirs = folders();
after(() => dirs.clean());

const EMPTY_MARKS: PluginMarks = {
	dirty: [],
	install: [],
	restart: [],
	set: false,
	base: [],
};

function makeBinding(marks: SourcesBinding["marks"]): SourcesBinding {
	return {
		store: {
			publishSources: async () => ({ records: [] }),
			readSources: async () => ({ app: [], records: [] }),
		},
		change: async () => ({ kind: "delivered", sources: [], switched: [], record: null }),
		plugins: () => [],
		candidates: () => [],
		required: () => [],
		rows: () =>
			pluginRows(
				{ discovery: { plugins: [], shadowed: [], problems: [] }, verdicts: [], rows: [], locations: new Map() },
				{ kinds: {} },
			),
		marks,
	};
}

await describe("SourcesBase.bind follower teardown", async () => {
	await it("detaches both config and marks handles on close, on rebind, and on partial bind failure", async () => {
		const base = await dirs.temp();
		const baseConfig = standInConfig();
		const configDetaches: number[] = [];
		const marksDetaches: number[] = [];

		const config: typeof baseConfig = {
			...baseConfig,
			attach: (file) => async (observer, ctx) => {
				const attached = await baseConfig.attach(file)(observer, ctx);
				if (attached === undefined) {
					return;
				}
				const idx = configDetaches.length;
				configDetaches.push(0);
				return {
					value: attached.value,
					detach: () => {
						configDetaches[idx] = (configDetaches[idx] ?? 0) + 1;
						attached.detach();
					},
				};
			},
		};

		const sources = new SourcesBase({
			root: `${base}/links`,
			copies: `${base}/copies`,
			home: base,
			version: "1.0.0",
			kinds: Object.keys(KINDS),
			hostPackages: new Set(),
			npm: undefined,
			policy: { admin: [], admits: () => true },
			config,
			roots: [],
			piFile: `${base}/pi.json`,
			log: () => {},
			step: () => {},
		});

		const marksOk: SourcesBinding["marks"] = async () => {
			const idx = marksDetaches.length;
			marksDetaches.push(0);
			return {
				value: EMPTY_MARKS,
				detach: () => {
					marksDetaches[idx] = (marksDetaches[idx] ?? 0) + 1;
				},
			};
		};

		const detachFirst = await sources.bind(makeBinding(marksOk), context);
		assert.deepEqual(configDetaches, [0]);
		assert.deepEqual(marksDetaches, [0]);

		// Rebinding detaches both prior handles before attaching the new pair.
		const detachSecond = await sources.bind(makeBinding(marksOk), context);
		assert.deepEqual(configDetaches, [1, 0], "prior config handle detached on rebind");
		assert.deepEqual(marksDetaches, [1, 0], "prior marks handle detached on rebind");

		// Calling the returned detach tears down the active pair idempotently.
		detachSecond();
		detachSecond();
		detachFirst();
		assert.deepEqual(configDetaches, [1, 1], "active config handle detached once");
		assert.deepEqual(marksDetaches, [1, 1], "active marks handle detached once");

		// Partial bind failure: `binding.marks` rejecting detaches the already-attached config handle.
		await assert.rejects(
			sources.bind(
				makeBinding(async () => {
					throw new Error("marks unavailable");
				}),
				context,
			),
			/marks unavailable/,
		);
		assert.deepEqual(configDetaches, [1, 1, 1], "config handle detached when binding.marks rejects");
	});
});
