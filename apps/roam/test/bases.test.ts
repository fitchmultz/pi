// Built-in plugin code must stay out of Pi Roam's bases: editing a plugin or its contract reloads its facets, not the
// base. The browser entry assembles the page base and the shipped locale chunks. Check inputs under apps/roam,
// including dependencies installed there.

import assert from "node:assert/strict";
import { relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { buildBase, nodeBaseInputs, processConditions, WEB_PREFIX } from "@earendil-works/chord/surfaces";
import { WEB_ENTRY, WORKER } from "../src/install.ts";

/** This checkout's `apps/roam`. */
const APP = fileURLToPath(new URL("..", import.meta.url));

/** Of a base's files, Pi Roam's own, relative to `apps/roam`, sorted. */
function ownFiles(inputs: ReadonlyMap<string, string>): string[] {
	return [...inputs.keys()]
		.filter((path) => !relative(APP, path).startsWith(".."))
		.map((path) => relative(APP, path))
		.sort();
}

// These packages install under apps/roam to resolve Pi Roam's version of the Marked peer, and with it
// Elanor's React and Markdown.
const PINNED = [
	"node_modules/@earendil-works/elanor-markdown/",
	"node_modules/@earendil-works/elanor-react/",
	"node_modules/marked/",
	"node_modules/marked-cjk-friendly/",
];

// The browser entry wires in the catalog loaders; the translations web facet still builds as a separate plugin.
const PAGE_ASSEMBLY = new Set([
	"entries/page.ts",
	"plugins/translations/catalog-facet.ts",
	"plugins/translations/catalog-loaders.ts",
]);

/** Checks that a base's own files are the base's: under `src/` (and the page's pinned packages), no plugin's. */
function assertBase(files: readonly string[]): void {
	for (const file of files) {
		assert.ok(file.startsWith("src/") || PINNED.some((pinned) => file.startsWith(pinned)), `${file} is no base file`);
	}
}

describe("the bases", () => {
	it("the page's bundle reads only base files and the shipped locale assembly", async () => {
		const base = await buildBase(WEB_ENTRY, "browser", WEB_PREFIX, {}, context);
		assertBase(
			ownFiles(base.inputs).filter(
				(file) => !PAGE_ASSEMBLY.has(file) && !file.startsWith("plugins/translations/catalogs/"),
			),
		);
		const ai = fileURLToPath(new URL("../../../packages/ai/", import.meta.url));
		assert.deepEqual(
			[...base.inputs.keys()]
				.map((file) => relative(ai, file))
				.filter((file) => /^(src|dist)[/\\]auth[/\\]/.test(file)),
			[],
			"no pi-ai auth modules in the page's build",
		);
	});

	it("the session workers' base reads the base's files only", async () => {
		const inputs = await nodeBaseInputs(WORKER.entry, processConditions(WORKER.execArgv, undefined), context);
		assertBase(ownFiles(inputs));
	});

	it("the server's own code reads the base's files only", async () => {
		const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
		const inputs = await nodeBaseInputs(bin, processConditions(["--conditions=source"], undefined), context);
		assertBase(ownFiles(inputs));
	});
});
