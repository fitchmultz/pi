// Recovery belongs to the current selection: a failed fetch can be retried without a locale change or reload.

import assert from "node:assert/strict";
import { it } from "node:test";
import { followCatalog } from "../catalog-loaders.ts";
import type { LanguageTexts } from "../languages.ts";

await it("loads the same locale after a transient failure and reconnect", async () => {
	const first = Promise.withResolvers<LanguageTexts>();
	const published = Promise.withResolvers<LanguageTexts>();
	const german: LanguageTexts = {
		locale: "de",
		name: "German",
		catalogs: [],
		pluginTexts: { locale: "de", plugins: {} },
	};
	let online = true;
	let attempts = 0;
	const active = followCatalog(
		new Map([["de", () => (++attempts === 1 ? first.promise : Promise.resolve(german))]]),
		() => online,
		(catalog) => {
			if (catalog !== undefined) {
				published.resolve(catalog);
			}
		},
		(_locale, error) => assert.fail(String(error)),
	);
	try {
		active.select("de");
		online = false;
		first.reject(new Error("connection lost"));
		await Promise.resolve();
		active.select("de");
		assert.equal(attempts, 1, "reapplying the same locale doesn't loop while offline");
		online = true;
		active.reconnected();
		assert.equal(attempts, 2, "the failed request doesn't block another try");
		assert.equal(await published.promise, german);
	} finally {
		active.stop();
	}
});
