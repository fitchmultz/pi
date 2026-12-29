// Model picker and Change model…: folded fields and row identity, provider order, and which matches come first.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type ModelInfo, ModelProvider, type ProviderId, type ProviderRows } from "../contract.ts";
import { groupedModels, type ListedModel, listedProviders, rankedModels, switchedModel } from "../model-list.ts";

const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model = (id: string, name: string): ModelInfo => ({
	model: ids.model(id),
	name,
	reasoning: false,
	thinkingLevels: ["off"],
	contextWindow: 1,
	cost: COST,
});
const provider = (id: string): ProviderId => ids.thing(id, ModelProvider);

const ANTHROPIC = provider("a");
const OPENAI = provider("o");
const OPENROUTER = provider("r");
const MISTRAL = provider("m");
const EMPTY = provider("e");

/** Nearest last, as the hooks answer: OpenRouter is the nearest; one provider offers no model. */
const ROWS: readonly ProviderRows[] = [
	{
		provider: ANTHROPIC,
		name: "Anthropic",
		providerName: "Anthropic",
		models: [model("sonnet-5", "Claude Sonnet 5"), model("opus-4-1", "Claude Opus 4.1")],
	},
	{ provider: MISTRAL, name: "Mistral", providerName: "Mistral", models: [model("large", "Mistral Large")] },
	{ provider: EMPTY, name: "Empty", providerName: "Empty", models: [] },
	{ provider: OPENAI, name: "OpenAI", providerName: "OpenAI", models: [model("gpt-5", "GPT-5")] },
	{
		provider: OPENROUTER,
		name: "OpenRouter",
		providerName: "OpenRouter",
		models: [model("claude-opus", "Anthropic: Claude Opus")],
	},
];

const LISTED = listedProviders(ROWS);
const NONE: ReadonlyMap<ProviderId, number> = new Map();

describe("listedProviders", () => {
	it("lists each provider thing apart in the rows' order, its models by name, leaving out a provider offering none", () => {
		assert.deepEqual(
			LISTED.map((group) => [group.providerLabel, group.models.map((each) => each.info.name)]),
			[
				["Anthropic", ["Claude Opus 4.1", "Claude Sonnet 5"]],
				["Mistral", ["Mistral Large"]],
				["OpenAI", ["GPT-5"]],
				["OpenRouter", ["Anthropic: Claude Opus"]],
			],
		);
	});

	it("folds each name's and id's words once, as the search does", () => {
		const opus = LISTED[0]!.models[0]!;
		assert.equal(opus.nameText, "claude opus 4 1");
		assert.equal(opus.idText, "opus 4 1");
		assert.equal(opus.literalId, "opus-4-1");
		assert.equal(LISTED[3]!.providerText, "openrouter");
	});

	it("names a model by its id too only while its provider offers another with the same name", () => {
		const google = provider("google");
		const listed = listedProviders([
			{
				provider: google,
				name: "Google",
				providerName: "Google",
				models: [
					model("gemini-helium", "Gemini Helium"),
					model("gemini-4-helium", "Gemini Helium"),
					model("gemini-4-neon", "Gemini Neon"),
				],
			},
		]);
		const labels = Object.fromEntries(listed[0]!.models.map((each) => [each.info.model, each.label]));
		assert.deepEqual(labels, {
			"gemini-4-helium": "Gemini Helium (gemini-4-helium)",
			"gemini-helium": "Gemini Helium (gemini-helium)",
			"gemini-4-neon": "Gemini Neon",
		});
		const single = listedProviders([
			{
				provider: google,
				name: "Google",
				providerName: "Google",
				models: [model("gemini-helium", "Gemini Helium")],
			},
		]);
		const alone = single[0]!.models[0]!;
		assert.equal(alone.label, "Gemini Helium");
		const paired = listedProviders(
			[
				{
					provider: google,
					name: "Google",
					providerName: "Google",
					models: [alone.info, model("gemini-4-helium", "Gemini Helium")],
				},
			],
			single,
		);
		const pairedAlone = paired[0]!.models.find((each) => each.info.model === "gemini-helium")!;
		assert.equal(pairedAlone.info, alone.info, "the model record keeps its identity");
		assert.equal(pairedAlone.label, "Gemini Helium (gemini-helium)");
		assert.notEqual(pairedAlone, alone, "a model made ambiguous lists anew");
	});

	it("keeps two accounts of one provider apart, each headed by its own name, each model with its own key", () => {
		const second = provider("a2");
		const listed = listedProviders([...ROWS, { ...ROWS[0]!, provider: second, name: "Personal Anthropic" }]);
		assert.deepEqual(
			listed.filter((group) => group.models[0]?.info.name === "Claude Opus 4.1").map((group) => group.providerLabel),
			["Anthropic", "Personal Anthropic"],
		);
		assert.equal(listed.at(-1)!.accountText, "personal anthropic");
		assert.equal(listed.at(-1)!.providerText, "anthropic");
		// "snnt" also occurs across "Personal Anthropic"; the model match should win.
		const found = rankedModels(listed, "prsnl/snnt")!;
		assert.equal(found[0]?.info.model, "sonnet-5");
		assert.ok(found.every((row) => row.provider === second));
		assert.deepEqual(
			rankedModels(groupedModels(listed, NONE, second), "anthropic/sonnet")?.map((row) => row.provider),
			[second, ANTHROPIC],
		);
		const keys = listed.flatMap((group) => group.models.map((each) => each.key));
		assert.equal(new Set(keys).size, keys.length);
	});

	it("keeps each model's listed object while its row (the list keeps an unchanged one) and its provider's name stay", () => {
		const opus = LISTED[0]!.models[0]!;
		const again = listedProviders(
			ROWS.map((row) => ({ ...row })),
			LISTED,
		);
		assert.deepEqual(
			again.flatMap((group) =>
				group.models.filter((each, at) => each !== LISTED.find((g) => g.provider === group.provider)!.models[at]),
			),
			[],
			"every model kept",
		);
		const [first, ...rest] = ROWS[0]!.models;
		const changed = listedProviders(
			[{ ...ROWS[0]!, models: [{ ...first!, name: `${first!.name} (new)` }, ...rest] }],
			LISTED,
		);
		assert.notEqual(
			changed[0]!.models.find((each) => each.info.model === first!.model),
			LISTED[0]!.models.find((each) => each.info.model === first!.model),
			"a model with a new row listed anew",
		);
		assert.ok(
			rest.every((info) =>
				changed[0]!.models.some((each) => each.info === info && LISTED[0]!.models.includes(each)),
			),
			"the others kept",
		);
		const relabelled = listedProviders([{ ...ROWS[0]!, name: "Work Anthropic" }], LISTED);
		assert.notEqual(relabelled[0]!.models[0], opus, "a provider renamed lists its models anew");
	});
});

describe("groupedModels", () => {
	it("puts the provider in use first, then the recently chosen, then the rest nearest first", () => {
		const recent = new Map([[OPENAI, 20]]);
		assert.deepEqual(
			groupedModels(LISTED, recent, MISTRAL).map((group) => group.provider),
			[MISTRAL, OPENAI, OPENROUTER, ANTHROPIC],
			"in use, then recent, then nearest first",
		);
	});

	it("orders the recently chosen by when, the most recent first", () => {
		const recent = new Map([
			[ANTHROPIC, 30],
			[OPENAI, 20],
			[OPENROUTER, 10],
		]);
		assert.deepEqual(
			groupedModels(LISTED, recent, undefined).map((group) => group.provider),
			[ANTHROPIC, OPENAI, OPENROUTER, MISTRAL],
		);
	});

	it("keeps each group's models, folded words and keys as listed: an order changes nothing else", () => {
		const groups = groupedModels(LISTED, NONE, ANTHROPIC);
		assert.equal(groups[0], LISTED[0]);
	});
});

describe("rankedModels", () => {
	const groups = groupedModels(LISTED, NONE, ANTHROPIC);
	const ranked = (query: string) => rankedModels(groups, query)?.map((each) => each.info.model);

	it("leaves a blank or punctuation-only query grouped", () => {
		assert.equal(ranked(""), undefined);
		assert.equal(ranked(" / ... "), undefined);
	});

	it("matches every term in one field, in any order, but never assembles a term across fields", () => {
		assert.deepEqual(ranked("opus 4"), ["opus-4-1"]);
		assert.deepEqual(ranked("pus"), ["opus-4-1", "claude-opus"]);
		assert.deepEqual(ranked("snnt"), ["sonnet-5"]);
		assert.deepEqual(ranked("snnt/anth"), ["sonnet-5"]);
		assert.deepEqual(ranked("anth snnt"), ["sonnet-5"]);
		assert.deepEqual(ranked("snnt openai"), []);
		assert.deepEqual(ranked("anthsnnt"), []);
		assert.deepEqual(ranked("openrouter"), ["claude-opus"]);
	});

	it("prefers a display name starting with the query, or the provider named over a proxy", () => {
		assert.deepEqual(ranked("claude"), ["opus-4-1", "sonnet-5", "claude-opus"]);
		// With OpenRouter's group first, its "Anthropic: Claude Opus" still ranks after the names starting with "claude".
		assert.deepEqual(
			rankedModels(groupedModels(LISTED, NONE, OPENROUTER), "claude")?.map((each) => each.info.model),
			["opus-4-1", "sonnet-5", "claude-opus"],
			"a name starting with the query first",
		);
		assert.deepEqual(ranked("anthropic"), ["opus-4-1", "sonnet-5", "claude-opus"]);
		assert.equal(ranked("anthropic/claude-opus")?.[0], "opus-4-1");
		assert.deepEqual(ranked("large"), ["large"]);
		assert.deepEqual(ranked("gpt 5"), ["gpt-5"]);
	});

	it("prefers an exact model id over another model with the same name", () => {
		const google = listedProviders([
			{
				provider: provider("google"),
				name: "Google",
				providerName: "Google",
				models: [model("gemini-4-helium", "Gemini Helium"), model("gemini-helium", "Gemini Helium")],
			},
		]);
		for (const query of ["gemini-helium", "google/gemini-helium", "Gemini Helium (gemini-helium)"]) {
			assert.equal(rankedModels(google, query)?.[0]?.info.model, "gemini-helium", query);
		}
		for (const query of ["gemini-4-helium", "google/gemini-4-helium", "Gemini Helium (gemini-4-helium)"]) {
			assert.equal(rankedModels(google, query)?.[0]?.info.model, "gemini-4-helium", query);
		}
		assert.equal(rankedModels(google, "helium")?.length, 2);
	});

	it("leads with literal and qualified exact ids while keeping display-name ties in provider order", () => {
		const listed = listedProviders([
			{
				provider: provider("bedrock"),
				name: "Amazon Bedrock",
				providerName: "Bedrock",
				providerKey: "amazon-bedrock",
				models: [model("us.anthropic.claude-opus-4-6-v1", "Claude Opus 4.6")],
			},
			{
				provider: provider("anthropic"),
				name: "Anthropic",
				providerName: "Anthropic",
				providerKey: "anthropic",
				models: [model("claude-opus-4-6", "Claude Opus 4.6")],
			},
		]);
		const ids = (query: string) => rankedModels(listed, query)?.map((each) => each.info.model);
		assert.deepEqual(
			ids("Claude Opus 4.6"),
			["us.anthropic.claude-opus-4-6-v1", "claude-opus-4-6"],
			"display-name ties keep provider order",
		);
		assert.equal(ids("claude-opus-4-6")?.[0], "claude-opus-4-6", "a literal model id beats a display-name tie");
		assert.equal(
			ids("anthropic/claude-opus-4-6")?.[0],
			"claude-opus-4-6",
			"a provider-qualified id picks its provider",
		);
	});

	it("gives a qualified id priority over another provider's bare slash id and keeps shared exact ids in provider order", () => {
		const xai = provider("xai");
		const gateway = provider("gateway");
		const listed = listedProviders([
			{
				provider: gateway,
				name: "Gateway",
				providerName: "Gateway",
				providerKey: "gateway",
				models: [model("xai/grok", "xai Grok")],
			},
			{
				provider: xai,
				name: "xAI",
				providerName: "xAI",
				providerKey: "xai",
				models: [model("grok", "Grok")],
			},
		]);
		const ids = (query: string) => rankedModels(listed, query)?.map((each) => each.info.model);
		assert.equal(ids("xai/grok")?.[0], "grok", "the qualified id wins");
		const shared = listedProviders([
			{
				provider: gateway,
				name: "Gateway",
				providerName: "Gateway",
				providerKey: "gateway",
				models: [model("shared-2.5-pro", "Shared 2.5 Pro")],
			},
			{
				provider: xai,
				name: "xAI",
				providerName: "xAI",
				providerKey: "xai",
				models: [model("shared-2.5-pro", "Shared 2.5 Pro")],
			},
		]);
		assert.deepEqual(
			rankedModels(shared, "shared-2.5-pro")?.map((each) => each.provider),
			[gateway, xai],
			"a shared exact id keeps provider order",
		);
		assert.equal(
			rankedModels(shared, "xai/shared-2.5-pro")?.[0]?.provider,
			xai,
			"a qualified shared id picks its provider",
		);
	});

	it("treats a space between a provider and its exact model id like a slash", () => {
		const kimi = provider("kimi-coding");
		const listed = listedProviders([
			{
				provider: kimi,
				name: "Kimi For Coding",
				providerName: "Kimi For Coding",
				providerKey: "kimi-coding",
				models: [
					model("kimi-for-coding", "kimi-for-coding"),
					model("kimi-for-coding-highspeed", "Kimi For Coding HighSpeed"),
				],
			},
		]);
		for (const separator of [" ", "/"]) {
			assert.equal(
				rankedModels(listed, `kimi-coding${separator}kimi-for-coding`)?.[0]?.info.model,
				"kimi-for-coding",
				`provider and exact id separated by ${separator === " " ? "space" : "slash"}`,
			);
		}
	});

	it("keeps version digits together and finds the model with the version on either side", () => {
		const versions = listedProviders([
			{
				...ROWS[0]!,
				models: [
					model("claude-opus-4-5", "Claude Opus 4.5"),
					model("claude-opus-4-6", "Claude Opus 4.6"),
					model("claude-opus-5-5", "Claude Opus 5.5"),
					model("claude-sonnet-4-6", "Claude Sonnet 4.6"),
					model("gpt-5.2-codex", "Code"),
				],
			},
		]);
		const idsFor = (query: string) => rankedModels(versions, query)?.map((each) => each.info.model);
		assert.deepEqual(idsFor("opus 5.5"), ["claude-opus-5-5"]);
		assert.deepEqual(idsFor("opus46"), ["claude-opus-4-6"]);
		assert.deepEqual(idsFor("46opus"), ["claude-opus-4-6"]);
		assert.deepEqual(idsFor("gpt52"), ["gpt-5.2-codex"]);
		assert.deepEqual(idsFor("codex52"), ["gpt-5.2-codex"]);
		assert.deepEqual(idsFor("52codex"), ["gpt-5.2-codex"]);
	});

	it("prefers the model word before version digits to letters scattered across a namespaced id", () => {
		const router = listedProviders([
			{
				...ROWS[4]!,
				models: [
					model("anthropic/claude-sonnet-4.6", "Anthropic: Claude Sonnet 4.6"),
					model("anthropic/claude-opus-4.6", "Anthropic: Claude Opus 4.6"),
				],
			},
		]);
		for (const query of ["openrouter/opus46", "opus46", "46opus"])
			assert.equal(rankedModels(router, query)?.[0]?.info.model, "anthropic/claude-opus-4.6", query);
		assert.equal(rankedModels(router, "snnt46")?.[0]?.info.model, "anthropic/claude-sonnet-4.6");
	});

	it("ranks literal matches ahead of scattered ones without hiding shorthand matches", () => {
		const mixed = listedProviders([
			{
				...ROWS[1]!,
				models: [model("glm-5.3:batch", "GLM"), model("ministral-3b", "Ministral 3B")],
			},
		]);
		assert.deepEqual(
			rankedModels(mixed, "3b")?.map((each) => each.info.model),
			["ministral-3b", "glm-5.3:batch"],
		);
	});

	it("among equal matches keeps the groups' order, then the name", () => {
		assert.deepEqual(ranked("c"), ["opus-4-1", "sonnet-5", "claude-opus"], "equal ranks in the groups' order");
	});

	it("folds no model's name or id while searching: only the query's words are new", () => {
		let reads = 0;
		const counted = groups.map((group) => ({
			...group,
			models: group.models.map((each) => ({
				...each,
				get info() {
					reads++;
					return each.info;
				},
			})),
		}));
		assert.equal(rankedModels(counted, "claude")?.length, 3);
		assert.equal(rankedModels(counted, "snnt")?.length, 1);
		assert.equal(reads, 0, "a search read no model's name or id");
	});

	it("folds case and accents as names fold", () => {
		assert.deepEqual(ranked("SÖNNET"), ["sonnet-5"]);
	});
});

describe("switchedModel", () => {
	const P = provider("p");
	const sparse: ModelInfo = {
		...model("flash", "Flash"),
		reasoning: true,
		thinkingLevels: ["low", "high", "max"],
	};
	const full: ModelInfo = {
		...model("full", "Full"),
		reasoning: true,
		thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
	};
	const plain = model("plain", "Plain");
	const listed = listedProviders([
		{ provider: P, name: "P", providerName: "P", providerKey: "p", models: [sparse, full, plain] },
	])[0]!.models;
	const find = (id: string) => listed.find((each) => each.info.model === id)!;
	const switched = (value: ModelChoice | null, next: ListedModel, levels: Parameters<typeof switchedModel>[2]) => {
		const choice = switchedModel(value, next, levels);
		assert.ok(choice !== undefined, "a switch");
		return choice;
	};

	it("keeps the latest saved thinking away from a model running at a supported fallback", () => {
		// The sparse model runs medium as high, but the saved choice is still medium for the next model that has it.
		const value = { provider: P, model: sparse.model, thinking: "medium" as const };
		assert.deepEqual(switched(value, find("full"), {}), {
			provider: P,
			model: full.model,
			thinking: "medium",
		});
	});

	it("keeps reasoning intent through a non-reasoner, even one with a configured level", () => {
		const value = { provider: P, model: full.model, thinking: "high" as const };
		const nonReasoner = switched(value, find("plain"), { "p/plain": "max" });
		assert.deepEqual(nonReasoner, { provider: P, model: plain.model, thinking: "high" });
		assert.deepEqual(switched(nonReasoner, find("full"), {}), {
			provider: P,
			model: full.model,
			thinking: "high",
		});
	});

	it("uses a reasoning target's configured level at a level it runs at", () => {
		const value = { provider: P, model: full.model, thinking: "low" as const };
		assert.deepEqual(switched(value, find("flash"), { "p/flash": "medium" }), {
			provider: P,
			model: sparse.model,
			thinking: "high",
		});
		assert.deepEqual(switched(value, find("flash"), { "p/flash": "max" }), {
			provider: P,
			model: sparse.model,
			thinking: "max",
		});
	});

	it("waits for saved levels on a qualified reasoning target, except a reselect or a target using none", () => {
		const value = { provider: P, model: full.model, thinking: "low" as const };
		assert.equal(switchedModel(value, find("flash"), undefined), undefined);
		assert.equal(switchedModel(value, find("full"), undefined), value, "a reselect");
		assert.deepEqual(switched(value, find("plain"), undefined), {
			provider: P,
			model: plain.model,
			thinking: "low",
		});
		const unqualified = listedProviders([{ provider: P, name: "P", providerName: "P", models: [sparse] }])[0]!
			.models[0]!;
		assert.deepEqual(switched(null, unqualified, undefined), {
			provider: P,
			model: sparse.model,
			thinking: "medium",
		});
	});

	it("keeps the prior thinking level when saved levels are not used (shared defaults)", () => {
		const value = { provider: P, model: full.model, thinking: "high" as const };
		assert.deepEqual(switched(value, find("flash"), null), {
			provider: P,
			model: sparse.model,
			thinking: "high",
		});
	});
});
