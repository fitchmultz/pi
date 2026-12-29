// The keeper's pure parts (`models-keeper.ts`): a layer's raw entries are the `providers` record itself, by file key
// (an entry named `constructor` or `__proto__` is found as its own key only); each entry is kept as a provider of the
// built-in kind its key names (named as pi-ai names it), with its native APIs and base URL when known, else as a
// compatible endpoint with no prepared data; a bad entry is that entry's refusal, value-free, never a rejection of
// the layer; an entry's `oauth` is omitted and noted; a built-in provider that can't load waits; the entry's `update`
// gets the checked entry.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LayerEntry, LayerValue } from "@earendil-works/pi-roam/v1/server";
import { CompatibleKind } from "../contract.ts";
import type { ModelsFileValue } from "../models-file-schema.ts";
import { type EntryUpdate, layerEntries, pointerOf, rawEntriesOf } from "../models-keeper.ts";

const ANTHROPIC = {
	kind: "built-in",
	providerType: "anthropic",
	apis: new Set(["anthropic-messages"]),
	baseUrl: "https://api.anthropic.com",
} as const;

/** A built-in kind's check: Anthropic's native route, or none (its provider can't load). */
const loads = async (providerType: string) => (providerType === "anthropic" ? ANTHROPIC : undefined);

/** A value no refusal may hold. */
const SENTINEL = "sk-SENTINEL-4242";

/** The entries `update` was made for, in order. */
const updated: unknown[] = [];
const update: EntryUpdate = (entry) => {
	updated.push(entry);
	return async () => {};
};

/** The Pi's layer holding `providers`. */
const pi = (providers: Record<string, unknown>): LayerValue<ModelsFileValue, ModelsFileValue> => ({
	layer: "pi",
	value: { providers },
});

/** The kept entry of `entry`, asserting it is one. */
function kept(entry: LayerEntry | undefined) {
	assert.ok(entry?.kind === "entry", `kept, not ${entry?.kind}`);
	return entry;
}

describe("a layer's raw entries", () => {
	it("are the providers record itself, by file key, own keys only", () => {
		const providers = JSON.parse('{ "constructor": { "apiKey": "x" }, "__proto__": { "apiKey": "y" } }');
		const raw = rawEntriesOf(pi(providers));
		assert.equal(raw, providers, "the record itself");
		assert.ok(Object.hasOwn(raw, "constructor") && Object.hasOwn(raw, "__proto__"));
		assert.equal(Object.hasOwn(rawEntriesOf(pi({})), "constructor"), false, "an inherited name is no entry");
	});
});

describe("a layer's entries", () => {
	it("keeps a built-in provider's entry as its kind, named as pi-ai names it, and any other as a compatible endpoint", async () => {
		const ollama = {
			baseUrl: "http://localhost:11434/v1",
			api: "openai-completions",
			apiKey: "ollama",
			models: [{ id: "qwen2.5-coder:7b" }],
		};
		const entries = await layerEntries(
			pi({ anthropic: { baseUrl: "https://proxy.example", apiKey: "!cat key" }, ollama }),
			loads,
			update,
		);
		const anthropic = kept(entries.get("anthropic")).entry;
		assert.equal(anthropic.thingKind, "pi.providers.anthropic");
		assert.equal(anthropic.name, "Anthropic");
		assert.deepEqual(anthropic.prepared, {
			defaultApis: ["anthropic-messages"],
			defaultBaseUrl: "https://api.anthropic.com",
		});
		assert.deepEqual(anthropic.input, {});
		const compatible = kept(entries.get("ollama")).entry;
		assert.equal(compatible.thingKind, CompatibleKind.name);
		assert.equal(compatible.name, "ollama");
		assert.deepEqual(compatible.prepared, {});
	});

	it("honors a configured display name on built-in and compatible entries while keeping the file key", async () => {
		const entries = await layerEntries(
			pi({
				anthropic: { name: "Work Anthropic", baseUrl: "https://proxy.example" },
				ollama: {
					name: "Local Ollama",
					baseUrl: "http://localhost:11434/v1",
					api: "openai-completions",
					models: [{ id: "qwen2.5-coder:7b" }],
				},
			}),
			loads,
			update,
		);
		const anthropic = kept(entries.get("anthropic")).entry;
		assert.equal(anthropic.key, "anthropic");
		assert.equal(anthropic.name, "Work Anthropic");
		assert.equal(anthropic.managedName, "Anthropic");
		const compatible = kept(entries.get("ollama")).entry;
		assert.equal(compatible.key, "ollama");
		assert.equal(compatible.name, "Local Ollama");
		assert.equal(compatible.managedName, "ollama");
	});

	it("accepts a built-in entry that only sets a custom display name", async () => {
		const entries = await layerEntries(pi({ anthropic: { name: "Renamed Anthropic" } }), loads, update);
		const anthropic = kept(entries.get("anthropic")).entry;
		assert.equal(anthropic.key, "anthropic");
		assert.equal(anthropic.name, "Renamed Anthropic");
	});

	it("refuses a display name the things layer refuses before preparing an update", async () => {
		updated.length = 0;
		const entries = await layerEntries(
			pi({ anthropic: { name: "a".repeat(201), baseUrl: "https://proxy.example" } }),
			loads,
			update,
		);
		const entry = entries.get("anthropic");
		assert.ok(entry?.kind === "refused");
		assert.deepEqual(updated, [], "the refused entry updates nothing");
	});

	it("refuses a bad entry value-free and keeps the others", async () => {
		const entries = await layerEntries(
			pi({
				anthropic: { baseUrl: 5, apiKey: SENTINEL },
				ollama: { baseUrl: "http://localhost:11434/v1", api: "openai-completions", apiKey: SENTINEL },
				"a/b~c": { baseUrl: "http://x.example", api: "openai-completions", models: [{ id: "m" }] },
			}),
			loads,
			update,
		);
		for (const key of ["anthropic", "ollama"]) {
			const entry = entries.get(key);
			assert.ok(entry?.kind === "refused", `${key} refused`);
			assert.equal(entry.reason.includes("SENTINEL"), false, "value-free");
		}
		const ollama = entries.get("ollama");
		assert.equal(ollama?.kind === "refused" ? ollama.reason : "", "Lists no models.");
		assert.equal(kept(entries.get("a/b~c")).entry.thingKind, CompatibleKind.name);
		assert.equal(pointerOf("a/b~c"), "/providers/a~1b~0c", "its pointer escaped");
	});

	it("applies an entry without its oauth, said in its note, and updates with the checked entry", async () => {
		updated.length = 0;
		const entries = await layerEntries(
			pi({ anthropic: { oauth: "radius", baseUrl: "https://proxy.example" } }),
			loads,
			update,
		);
		const entry = entries.get("anthropic");
		assert.equal(
			entry?.kind === "entry" ? entry.note : undefined,
			"OAuth sign-ins are made in the app: oauth isn't applied.",
		);
		assert.deepEqual(updated, [{ baseUrl: "https://proxy.example" }]);
	});

	it("waits while a built-in provider can't be loaded", async () => {
		const entries = await layerEntries(pi({ openai: { baseUrl: "https://proxy.example" } }), loads, update);
		assert.equal(entries.get("openai")?.kind, "waiting");
	});

	it("refuses a literal key in the administrator's layer", async () => {
		const entries = await layerEntries(
			{ layer: "admin", value: { providers: { anthropic: { apiKey: SENTINEL } } } },
			loads,
			update,
		);
		const entry = entries.get("anthropic");
		assert.ok(entry?.kind === "refused");
		assert.equal(entry.reason.includes("SENTINEL"), false);
	});
});
