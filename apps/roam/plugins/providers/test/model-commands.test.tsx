// The menu's model commands (`model-commands.tsx`) in a page of its own, with the commands plugin's and the providers
// plugin's real page facets: Change model… and Thinking level… apply only while a holder mounts `ModelCommands`; Change
// model… lists the models grouped by provider, the provider in use first and the current model checked, ranks them with
// their provider's name while the query has words, and hands a pick of another model to the holder with its thinking
// level kept; Thinking level… shows only while the model reasons, the current level checked; of two holders on a page
// the one around the focus (its command scope) gets the pick; "model" typed lists Change model… first of the commands
// it matches as well, and Thinking level… by its search term; `ThinkingChoices` on another page says so for a model
// that doesn't reason, and for no model. The platform is Windows here, so `mod` is Ctrl.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	plugin,
	Translations,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type ModelChoice, THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { type Command, CommandScope, command, RowList, useCommand } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { menuClosed, pickRow as pick, menuRows as rows } from "../../../test/command-menu.ts";
import { onPlatform } from "../../../test/platform.ts";
import { worldPage } from "../../../test/world-page.tsx";
import {
	builtInKindOf,
	EnabledModels,
	type ModelId,
	type ModelInfo,
	ModelThinkingLevels,
	type ProviderId,
	type ProviderRows,
} from "../contract.ts";
import { ModelCommands, ModelPicker, ThinkingChoices, useChosenModel, useSessionModels } from "../contract.web.ts";
import { ModelPickerView } from "../model-picker.tsx";
import { configured, modelsJson, signedIn } from "./provider-case.node.ts";

const [anthropic, openai] = [ids.thing("anthropic"), ids.thing("openai")] as ProviderId[];

/** A model named `name`, reasoning or not. */
const model = (name: string, reasoning = false): ModelInfo => ({
	model: name.toLowerCase().replaceAll(" ", "-") as ModelId,
	name,
	reasoning,
	thinkingLevels: reasoning ? [...THINKING_LEVELS] : ["off"],
	contextWindow: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

/** A model with DeepSeek V4.1 Flash's levels on OpenCode Go (#13464): neither off, minimal, medium nor xhigh. */
const SPARSE: ModelInfo = { ...model("DeepSeek Flash", true), thinkingLevels: ["low", "high", "max"] };

/** Two providers, OpenAI's listed first (nearest last: the list's order). */
const ROWS: readonly ProviderRows[] = [
	{ provider: openai, name: "OpenAI", providerName: "OpenAI", models: [model("GPT Five", true), model("GPT Mini")] },
	{
		provider: anthropic,
		name: "Anthropic",
		providerName: "Anthropic",
		models: [model("Claude Sonnet", true), model("Claude Haiku")],
	},
];

const SONNET: ModelChoice = { provider: anthropic, model: "claude-sonnet" as ModelId, thinking: "low" };
const HAIKU: ModelChoice = { provider: anthropic, model: "claude-haiku" as ModelId, thinking: "low" };

/** What each holder was handed, by its name. */
const picked: { readonly holder: string; readonly choice: ModelChoice }[] = [];

/** A holder of a model choice among `models` in a command scope of its own, with a button to focus. */
function Holder({
	name,
	value,
	applied,
	models = ROWS,
	savedThinking = true,
}: {
	readonly name: string;
	readonly value: ModelChoice | null;
	readonly applied?: ModelChoice;
	readonly models?: readonly ProviderRows[] | undefined;
	readonly savedThinking?: boolean;
}) {
	return (
		<CommandScope>
			<button data-holder={name} type="button" />
			<ModelCommands
				applied={applied}
				models={models}
				onChange={(choice) => void picked.push({ holder: name, choice })}
				savedThinking={savedThinking}
				value={value}
			/>
		</CommandScope>
	);
}

const acme = plugin("acme.models");
const acmeMessages = acme.messages({ en: { add: "Add model…", levels: "Levels" } });

/** A test plugin's command matching "model" as well as Change model… does. */
const AddModel: Command = { id: acme.id("add"), title: acmeMessages.message("add") };

/** A test plugin's command answering a page of `ThinkingChoices`, as another plugin's would. */
const Levels: Command = { id: acme.id("levels"), title: acmeMessages.message("levels") };

const acmeFacet = defineFacet((_host, self) => {
	command(self, AddModel);
	command(self, Levels);
	self.contribute(Translations, acmeMessages.translations);
});

/** A holder whose scope handles the test plugin's Add model… too. */
function AddingHolder() {
	useCommand(AddModel, () => {});
	return <Holder name="a" value={SONNET} />;
}

/** A holder answering Levels with the thinking levels of `value`, in a command scope of its own. */
function LevelsHolder({ value }: { readonly value: ModelChoice | null }) {
	useCommand(Levels, () => ({ page: <ThinkingChoices models={ROWS} onPick={() => {}} value={value} /> }));
	return <button data-holder="levels" type="button" />;
}

const opened = () =>
	componentPage({
		builtIns: ["commands", "providers", "mentions", "transcript", "things", "preferences"],
		facets: [{ name: "acme-models", facet: acmeFacet }],
	});

/** The rows' texts: a title, then its hint. */
function texts(): readonly string[] {
	return Array.from(document.querySelectorAll("[data-command-menu] [data-command-row]"), (row) =>
		String(row.textContent),
	);
}

/** The group headings the menu shows. */
function groups(): readonly string[] {
	return Array.from(
		document.querySelectorAll("[data-command-menu] [data-command-group] > div:first-child"),
		(heading) => String(heading.textContent),
	);
}

/** The rows drawn with an icon: the checked one. */
function checked(): readonly string[] {
	return Array.from(document.querySelectorAll("[data-command-menu] [data-command-row]"))
		.filter((row) => row.querySelector("svg") !== null)
		.map((row) => String(row.getAttribute("data-command-row")));
}

/** Puts the focus in holder `name` (none: on nothing), then opens the menu, once its rows are there. */
async function openMenu(page: ComponentPage, name?: string): Promise<void> {
	if (name !== undefined) {
		await waitFor(() => assert.ok(document.querySelector(`[data-holder="${name}"]`) !== null, "the holder"));
		document.querySelector<HTMLElement>(`[data-holder="${name}"]`)?.focus();
	}
	// Every command there is: one that comes late moves the menu's rows.
	await page.loaded();
	await waitFor(async () => {
		if (document.querySelector("[data-command-menu]") === null) await page.user.keyboard("{Control>}k{/Control}");
		assert.ok(rows().length > 0, "the menu's rows");
	});
}

describe("the model commands", () => {
	onPlatform("Win32");

	it("shows the same ordered models in both lists, searches all accounts and uses the target's supported level", async () => {
		const { page, provider } = await worldPage(
			{ as: "owner", builtIns: ["commands", "providers", "mentions", "transcript", "things", "preferences"] },
			async () => {
				const endpoint = { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1" };
				return {
					provider: await modelsJson(
						{
							personal: {
								...endpoint,
								models: [
									{ id: "same", name: "Personal" },
									{ id: "accounts/a/extra", name: "Extra", reasoning: true },
									{ id: "other", name: "Other", reasoning: true },
								],
							},
							work: { ...endpoint, models: [{ id: "same", name: "Work" }] },
						},
						"personal",
					),
				};
			},
		);
		const enabled = await page.host.get(MyPreferences, { key: EnabledModels.name }, context);
		await enabled.set({ version: EnabledModels.version, value: ["work/same", "personal/same"] }, context);
		const levels = await page.host.get(MyPreferences, { key: ModelThinkingLevels.name }, context);
		await levels.set(
			{
				version: ModelThinkingLevels.version,
				value: { "personal/accounts/a/extra": "high", "personal/same": "max" },
			},
			context,
		);
		const value: ModelChoice = { provider, model: ids.model("other"), thinking: "low" };
		function Choices({ current = value }: { readonly current?: ModelChoice }) {
			const models = useSessionModels(page.pi, "new");
			if (models.kind !== "ready") return null;
			return (
				<>
					<Holder name="list" models={models.rows} value={current} />
					<ModelPicker
						models={models.rows}
						onChange={(choice) => picked.push({ holder: "picker", choice })}
						savedThinking
						value={value}
					/>
				</>
			);
		}
		page.render(<Choices />);
		await openMenu(page, "list");
		await pick(page, "Change model…");
		await waitFor(() => assert.deepEqual(rows(), ["Work", "Personal", "Other", "All models"]));
		assert.deepEqual(checked(), ["Other"]);
		await pick(page, "All models");
		await waitFor(() => assert.deepEqual(rows(), ["Extra", "Other", "Personal", "Work"]));
		await pick(page, "Personal");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [{ holder: "list", choice: { provider, model: "same", thinking: "low" } }]);
		page.render(<Choices current={picked[0]!.choice} />);
		await openMenu(page, "list");
		await pick(page, "Change model…");
		await pick(page, "All models");
		await pick(page, "Other");
		await waitFor(menuClosed);
		assert.deepEqual(picked.at(-1), { holder: "list", choice: value });
		const trigger = await page.screen.findByRole("combobox", { name: "Model" });
		await page.user.click(trigger);
		const names = () =>
			Array.from(document.querySelectorAll("[data-providers-model]"), (row) => row.firstChild?.textContent);
		await waitFor(() => assert.deepEqual(names(), ["Work", "Personal", "Other"]));
		await page.user.type(await page.screen.findByPlaceholderText("Search models"), "extra");
		await waitFor(() => assert.deepEqual(names(), ["Extra"]));
		await page.user.keyboard("{Enter}");
		await waitFor(() =>
			assert.deepEqual(picked.at(-1), {
				holder: "picker",
				choice: { provider, model: "accounts/a/extra", thinking: "high" },
			}),
		);
		await enabled.set({ version: EnabledModels.version, value: ["work/SAME"] }, context);
		await page.user.click(trigger);
		await waitFor(() => assert.deepEqual(names(), ["Other"]));
		await waitFor(() => assert.ok(document.activeElement?.matches("[data-providers-search]")));
		await page.user.tab();
		assert.ok(document.activeElement === page.screen.getByRole("button", { name: "All models" }));
		await page.user.keyboard("{Enter}");
		await waitFor(() => assert.deepEqual(names(), ["Extra", "Other", "Personal", "Work"]));
		await page.user.keyboard("{Escape}");
		page.render(<Holder name="empty" value={null} />);
		await openMenu(page, "empty");
		await pick(page, "Change model…");
		await waitFor(() => assert.deepEqual(rows(), ["All models"]));
		await pick(page, "All models");
		await waitFor(() => assert.deepEqual(rows(), ["Claude Haiku", "Claude Sonnet", "GPT Five", "GPT Mini"]));
	});

	it("uses the target's saved effort when a phone drawer picks before the effort preference arrives", async () => {
		const { page, provider } = await worldPage(
			{
				as: "owner",
				builtIns: ["commands", "providers", "mentions", "transcript", "things", "preferences"],
				viewport: PHONE,
			},
			async () => {
				const endpoint = { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1" };
				return {
					provider: await modelsJson(
						{
							personal: {
								...endpoint,
								models: [
									{ id: "same", name: "Personal" },
									{ id: "accounts/a/extra", name: "Extra", reasoning: true },
									{ id: "other", name: "Other", reasoning: true },
								],
							},
						},
						"personal",
					),
				};
			},
		);
		const levels = await page.host.get(MyPreferences, { key: ModelThinkingLevels.name }, context);
		await levels.set(
			{ version: ModelThinkingLevels.version, value: { "personal/accounts/a/extra": "high" } },
			context,
		);
		levels.release();
		const value: ModelChoice = { provider, model: ids.model("other"), thinking: "low" };
		const picked: ModelChoice[] = [];
		function PhonePicker() {
			const models = useSessionModels(page.pi, "new");
			if (models.kind !== "ready") return null;
			return (
				<RowList>
					<ModelPickerView
						models={models.rows}
						onChange={(choice) => picked.push(choice)}
						savedThinking
						value={value}
						variant="rows"
					/>
				</RowList>
			);
		}
		page.frames.gate(ModelThinkingLevels.name);
		page.render(<PhonePicker />);
		try {
			await page.user.click(await page.screen.findByRole("button", { name: /Model.*Other/ }));
			await waitFor(() =>
				assert.ok(
					page.frames
						.held()
						.some((frame) => frame.kind === "hold" && frame.params.includes(ModelThinkingLevels.name)),
				),
			);
			const plain = await waitFor(() => {
				const found = document.querySelector<HTMLElement>('[data-providers-models] [data-providers-model="same"]');
				assert.ok(found !== null, "the plain model row");
				return found;
			});
			assert.ok(
				!plain.hasAttribute("data-disabled") && plain.getAttribute("aria-disabled") !== "true",
				plain.outerHTML.slice(0, 180),
			);
			const active = document.querySelector<HTMLElement>('[data-providers-models] [data-providers-model="other"]');
			assert.ok(active !== null, "the active model row");
			assert.ok(
				!active.hasAttribute("data-disabled") && active.getAttribute("aria-disabled") !== "true",
				active.outerHTML.slice(0, 180),
			);
			const search = await page.screen.findByPlaceholderText("Search models");
			await page.user.type(search, "extra");
			const row = await waitFor(() => {
				const found = document.querySelector<HTMLElement>(
					'[data-providers-models] [data-providers-model="accounts/a/extra"]',
				);
				assert.ok(found !== null, "the extra model row");
				return found;
			});
			await page.user.click(row);
			assert.deepEqual(picked, [], "no pick before the effort preference answers");
		} finally {
			page.frames.release();
		}
		const row = await waitFor(() => {
			const found = document.querySelector<HTMLElement>(
				'[data-providers-models] [data-providers-model="accounts/a/extra"]',
			);
			assert.ok(found !== null, "the extra model row");
			assert.ok(!found.hasAttribute("data-disabled") && found.getAttribute("aria-disabled") !== "true");
			return found;
		});
		await page.user.click(row);
		await waitFor(() =>
			assert.deepEqual(picked, [{ provider, model: ids.model("accounts/a/extra"), thinking: "high" }]),
		);
	});

	it("waits for the effort preference in the command menu and then picks the target's saved level", async () => {
		const { page, provider } = await worldPage(
			{ as: "owner", builtIns: ["commands", "providers", "mentions", "transcript", "things", "preferences"] },
			async () => {
				const endpoint = { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1" };
				return {
					provider: await modelsJson(
						{
							personal: {
								...endpoint,
								models: [
									{ id: "same", name: "Personal" },
									{ id: "accounts/a/extra", name: "Extra", reasoning: true },
									{ id: "other", name: "Other", reasoning: true },
								],
							},
						},
						"personal",
					),
				};
			},
		);
		const levels = await page.host.get(MyPreferences, { key: ModelThinkingLevels.name }, context);
		await levels.set(
			{ version: ModelThinkingLevels.version, value: { "personal/accounts/a/extra": "high" } },
			context,
		);
		levels.release();
		const enabled = await page.host.get(MyPreferences, { key: EnabledModels.name }, context);
		await enabled.set({ version: EnabledModels.version, value: ["personal/accounts/a/extra"] }, context);
		enabled.release();
		const value: ModelChoice = { provider, model: ids.model("other"), thinking: "low" };
		function MenuChoices() {
			const models = useSessionModels(page.pi, "new");
			if (models.kind !== "ready") return null;
			return <Holder models={models.rows} name="menu" value={value} />;
		}
		picked.length = 0;
		page.frames.gate(ModelThinkingLevels.name);
		page.render(<MenuChoices />);
		try {
			await openMenu(page, "menu");
			await pick(page, "Change model…");
			await waitFor(() =>
				assert.ok(
					page.frames
						.held()
						.some((frame) => frame.kind === "hold" && frame.params.includes(ModelThinkingLevels.name)),
				),
			);
			const extra = await waitFor(() => {
				const found = document.querySelector<HTMLElement>('[data-command-menu] [data-command-row="Extra"]');
				assert.ok(found !== null, rows().join(", "));
				return found;
			});
			assert.ok(
				extra.hasAttribute("data-disabled") || extra.getAttribute("aria-disabled") === "true",
				extra.outerHTML.slice(0, 180),
			);
			const active = document.querySelector<HTMLElement>('[data-command-menu] [data-command-row="Other"]');
			assert.ok(active !== null, rows().join(", "));
			assert.ok(
				!active.hasAttribute("data-disabled") && active.getAttribute("aria-disabled") !== "true",
				active.outerHTML.slice(0, 180),
			);
			await page.user.click(extra);
			assert.deepEqual(picked, []);
		} finally {
			page.frames.release();
		}
		await waitFor(() => {
			const extra = document.querySelector<HTMLElement>('[data-command-menu] [data-command-row="Extra"]');
			assert.ok(extra !== null && !extra.hasAttribute("data-disabled"), extra?.outerHTML.slice(0, 180));
		});
		await pick(page, "Extra");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [
			{ holder: "menu", choice: { provider, model: ids.model("accounts/a/extra"), thinking: "high" } },
		]);
	});

	it("switches a custom Google model to GenerateContent and back from the command menu", async () => {
		const { page, provider } = await worldPage(
			{ as: "owner", builtIns: ["commands", "providers", "mentions", "transcript", "things", "preferences"] },
			async ({ pi, person }) => {
				const provider = await signedIn(builtInKindOf("google")!.name, { workspace: pi, person, name: "Gem" });
				await configured(provider, { models: [{ id: "custom-neon", api: "google-interactions" }] });
				return { provider };
			},
		);
		function GoogleHolder({ workspace }: { readonly workspace: WorkspaceId }) {
			const models = useSessionModels(workspace, "new");
			const model = "custom-neon" as ModelId;
			const chosen = useChosenModel(models.kind === "ready" ? models.rows : undefined, {
				provider,
				model,
				thinking: "high",
			});
			if (models.kind !== "ready") return null;
			const listed = models.rows.find((row) => row.provider === provider)?.models;
			return (
				<>
					{listed?.map((m) => (
						<span key={m.model} data-google-model={m.model} />
					))}
					{listed?.length === 0 ? <output>none listed</output> : null}
					<output>{chosen?.model.googleApi}</output>
					<Holder models={models.rows} name="google" value={{ provider, model, thinking: "high" }} />
				</>
			);
		}
		page.render(<GoogleHolder workspace={page.pi} />);
		await page.screen.findByText("interactions");
		for (const [label, route] of [
			["Generate content", "generate-content"],
			["Interactions", "interactions"],
		] as const) {
			await openMenu(page, "google");
			await page.user.type(document.querySelector<HTMLElement>("[data-command-menu] input")!, "/google-api");
			await pick(page, "Google API…");
			await pick(page, label);
			await waitFor(menuClosed);
			await page.screen.findByText(route);
		}
		// A session can keep using a model after the owner hides it from new choices.
		const listed = [...document.querySelectorAll<HTMLElement>("[data-google-model]")];
		await configured(provider, {
			overrides: Object.fromEntries(listed.map((row) => [row.dataset.googleModel!, { hidden: true }])),
		});
		await page.screen.findByText("none listed");
		await page.screen.findByText("interactions");
		await openMenu(page, "google");
		await pick(page, "Google API…");
		await waitFor(() => assert.deepEqual(checked(), ["Interactions"]));
		await pick(page, "Generate content");
		await waitFor(menuClosed);
		await page.screen.findByText("generate-content");
		await openMenu(page, "google");
		await pick(page, "Google API…");
		await waitFor(() => assert.deepEqual(checked(), ["Generate content"]));
		assert.ok(page.screen.getByText("none listed"));
	});

	it("shows persistent on a hidden pinned Astra and switches back to fixed effort without listing it", async () => {
		const model = "gpt-6.3-astra" as ModelId;
		const other = "gpt-6.3-astra-alt" as ModelId;
		const { page, provider } = await worldPage(
			{ as: "owner", builtIns: ["commands", "providers", "mentions", "transcript", "things", "preferences"] },
			async ({ pi, person }) => {
				const provider = await signedIn(builtInKindOf("openai")!.name, { workspace: pi, person, name: "OpenAI" });
				await configured(provider, {
					models: [
						{
							id: model,
							name: "GPT-6.3 Astra",
							api: "openai-responses",
							reasoning: true,
							compat: { supportsPersistentMode: true },
						},
						{ id: other, name: "GPT-6.3 Astra", api: "openai-responses", reasoning: true },
					],
					overrides: { [model]: { hidden: true } },
				});
				return { provider };
			},
		);
		const value: ModelChoice = { provider, model, thinking: "high", persistence: "persistent" };
		function AstraHolder() {
			const models = useSessionModels(page.pi, "new");
			if (models.kind !== "ready") return null;
			return (
				<>
					<output>
						{models.rows.some((row) => row.models.some((m) => m.model === model)) ? "listed" : "hidden"}
					</output>
					<ModelPicker models={models.rows} value={value} />
					<Holder models={models.rows} name="astra" value={value} />
				</>
			);
		}
		page.render(<AstraHolder />);
		await page.screen.findByText("hidden");
		await page.screen.findByText("persistent");
		await waitFor(() =>
			assert.equal(
				document.querySelector('[data-providers-picker="read"] [data-providers-name]')?.textContent,
				"GPT-6.3 Astra (gpt-6.3-astra)",
				"the pinned hidden model shares its name with a listed model",
			),
		);
		await openMenu(page, "astra");
		await pick(page, "Thinking level…");
		await waitFor(() => assert.deepEqual(checked(), ["persistent"]));
		await pick(page, "high");
		await waitFor(menuClosed);
		assert.deepEqual(picked.at(-1), { holder: "astra", choice: { ...value, persistence: "standard" } });
	});

	it("opts out of inherited persistent reasoning when selecting fixed effort", async () => {
		const page = await opened();
		const astra: ModelInfo = { ...model("GPT-6.3 Astra", true), persistent: { clocks: ["client"] } };
		const value: ModelChoice = { provider: openai, model: astra.model, thinking: "high" };
		page.render(
			<Holder
				models={[{ ...ROWS[0]!, models: [astra] }]}
				name="a"
				value={value}
				applied={{ ...value, persistence: "persistent" }}
			/>,
		);
		await openMenu(page, "a");
		await pick(page, "Thinking level…");
		await waitFor(() => assert.deepEqual(checked(), ["persistent"]));
		await pick(page, "low");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [{ holder: "a", choice: { ...value, thinking: "low", persistence: "standard" } }]);
	});

	it("chooses persistent reasoning without losing the previous effort on Astra", async () => {
		const page = await opened();
		const astra: ModelInfo = { ...model("GPT-6.3 Astra", true), persistent: { clocks: ["hosted", "client"] } };
		const value: ModelChoice = { provider: openai, model: astra.model, thinking: "high" };
		page.render(<Holder models={[{ ...ROWS[0]!, models: [astra] }]} name="a" value={value} />);
		await openMenu(page, "a");
		await pick(page, "Thinking level…");
		await waitFor(() => assert.deepEqual(rows(), [...THINKING_LEVELS, "persistent"]));
		await page.user.type(document.querySelector<HTMLElement>("[data-command-menu] input")!, "pers");
		await waitFor(() => assert.deepEqual(rows(), ["persistent"]));
		await page.user.keyboard("{Enter}");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [{ holder: "a", choice: { ...value, persistence: "persistent" } }]);
	});

	it("apply only while a holder mounts them", async () => {
		const page = await opened();
		page.render(<button data-holder="none" type="button" />);
		await openMenu(page);
		assert.ok(!rows().includes("Change model…") && !rows().includes("Thinking level…"), rows().join(", "));
	});

	it("list the models by provider, the one in use first, rank them while searching, and hand a pick over", async () => {
		const page = await opened();
		page.render(<Holder name="a" value={SONNET} />);
		await openMenu(page, "a");
		await pick(page, "Change model…");
		await waitFor(() => assert.deepEqual(groups(), ["Anthropic", "OpenAI"], "the provider in use first"));
		assert.deepEqual(rows(), ["Claude Haiku", "Claude Sonnet", "GPT Five", "GPT Mini"]);
		assert.deepEqual(checked(), ["Claude Sonnet"]);
		await page.user.type(document.querySelector<HTMLElement>("[data-command-menu] input")!, "gpt");
		await waitFor(() => assert.deepEqual(texts(), ["GPT FiveOpenAI", "GPT MiniOpenAI"], "each with its provider"));
		await pick(page, "GPT Five");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [
			{ holder: "a", choice: { provider: openai, model: "gpt-five" as ModelId, thinking: "low" } },
		]);
	});

	it("Enter picks the first fuzzy model match and keeps the level", async () => {
		const page = await opened();
		page.render(<Holder name="a" value={SONNET} />);
		await openMenu(page, "a");
		await pick(page, "Change model…");
		await waitFor(() => assert.deepEqual(groups(), ["Anthropic", "OpenAI"]));
		await page.user.type(document.querySelector<HTMLElement>("[data-command-menu] input")!, "oai/gt");
		await waitFor(() => assert.deepEqual(rows(), ["GPT Five", "GPT Mini"]));
		await page.user.keyboard("{Enter}");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [
			{ holder: "a", choice: { provider: openai, model: ids.model("gpt-five"), thinking: "low" } },
		]);
	});

	it("keeps both ids of a long shared name visible in a narrow Change model menu and picks by id", async () => {
		const page = await componentPage({
			builtIns: ["commands", "providers", "mentions", "transcript", "things", "preferences"],
			facets: [{ name: "acme-models", facet: acmeFacet }],
			viewport: { width: 320, height: 700, phone: true },
		});
		picked.length = 0;
		const bedrock = ids.thing("bedrock") as ProviderId;
		const withId = (id: string): ModelInfo => ({ ...model("gpt-oss-120b"), model: ids.model(id) });
		const models: ProviderRows[] = [
			{
				provider: bedrock,
				name: "Amazon Bedrock",
				providerName: "AWS",
				models: [withId("openai.gpt-oss-120b"), withId("openai.gpt-oss-120b-1:0")],
			},
		];
		page.render(<Holder models={models} name="a" value={null} />);
		await openMenu(page, "a");
		await pick(page, "Change model…");
		await waitFor(() =>
			assert.deepEqual(rows(), ["gpt-oss-120b (openai.gpt-oss-120b)", "gpt-oss-120b (openai.gpt-oss-120b-1:0)"]),
		);
		for (const label of document.querySelectorAll<HTMLElement>("[data-command-menu] [data-command-label]")) {
			assert.ok(
				label.scrollWidth <= label.clientWidth,
				`${label.textContent} is cut off (${label.scrollWidth} > ${label.clientWidth})`,
			);
		}
		await page.user.type(document.querySelector<HTMLElement>("[data-command-menu] input")!, "1:0");
		await waitFor(() => assert.equal(rows()[0], "gpt-oss-120b (openai.gpt-oss-120b-1:0)"));
		await page.user.keyboard("{Enter}");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [
			{
				holder: "a",
				choice: { provider: bedrock, model: ids.model("openai.gpt-oss-120b-1:0"), thinking: "medium" },
			},
		]);
	});

	it("offer the thinking levels only while the model reasons, the current one checked", async () => {
		const page = await opened();
		page.render(<Holder name="a" value={HAIKU} />);
		await openMenu(page, "a");
		assert.ok(rows().includes("Change model…") && !rows().includes("Thinking level…"), rows().join(", "));
		await page.user.keyboard("{Escape}");
		await waitFor(menuClosed);
		page.render(<Holder name="a" value={SONNET} />);
		await openMenu(page, "a");
		await pick(page, "Thinking level…");
		await waitFor(() => assert.deepEqual(rows(), ["off", "minimal", "low", "medium", "high", "xhigh", "max"]));
		assert.deepEqual(checked(), ["low"]);
		await pick(page, "high");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [{ holder: "a", choice: { ...SONNET, thinking: "high" } }]);
	});

	// #13464
	it("offer only the levels the model runs at, the one it uses checked: picked again, it writes nothing", async () => {
		const page = await opened();
		const value: ModelChoice = { provider: openai, model: SPARSE.model, thinking: "medium" };
		page.render(<Holder models={[{ ...ROWS[0]!, models: [SPARSE] }]} name="a" value={value} />);
		await openMenu(page, "a");
		await pick(page, "Thinking level…");
		await waitFor(() => assert.ok(rows().includes("high"), "the levels"));
		assert.deepEqual(rows(), ["low", "high", "max"]);
		assert.deepEqual(checked(), ["high"], "medium runs at high");
		await pick(page, "high");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [], "the level shown, picked again");
		await openMenu(page, "a");
		await pick(page, "Thinking level…");
		await waitFor(() => assert.ok(rows().includes("high"), "the levels"));
		assert.deepEqual(rows(), ["low", "high", "max"]);
		await pick(page, "low");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [{ holder: "a", choice: { ...value, thinking: "low" } }]);
	});

	// #13464
	it("offer every level for a model not offered, the choice's own checked", async () => {
		const page = await opened();
		page.render(<Holder name="a" value={{ provider: openai, model: SPARSE.model, thinking: "medium" }} />);
		await openMenu(page, "a");
		await pick(page, "Thinking level…");
		await waitFor(() => assert.ok(rows().includes("high"), "the levels"));
		assert.deepEqual(rows(), [...THINKING_LEVELS]);
		assert.deepEqual(checked(), ["medium"]);
	});

	it('list Change model… first for "model", and Thinking level… by its search term', async () => {
		const page = await opened();
		page.render(<AddingHolder />);
		await openMenu(page, "a");
		await page.user.type(document.querySelector<HTMLElement>("[data-command-menu] input")!, "model");
		await waitFor(() => {
			const shown = rows();
			assert.deepEqual(
				shown.filter((title) => ["Change model…", "Add model…", "Thinking level…"].includes(title)),
				["Change model…", "Add model…", "Thinking level…"],
				shown.join(", "),
			);
		});
	});

	it("say on another plugin's page of the levels that a model doesn't reason, or that there is none", async () => {
		const page = await opened();
		page.render(<LevelsHolder value={HAIKU} />);
		await openMenu(page, "levels");
		await pick(page, "Levels");
		await waitFor(() => assert.deepEqual(groups(), ["This model has no thinking levels."]));
		assert.deepEqual(rows(), []);
		await page.user.keyboard("{Escape}");
		await waitFor(menuClosed);
		page.render(<LevelsHolder value={null} />);
		await openMenu(page, "levels");
		await pick(page, "Levels");
		await waitFor(() => assert.deepEqual(groups(), ["No model chosen yet."]));
	});

	it("hand a pick to the holder around the focus, of two", async () => {
		const page = await opened();
		page.render(
			<>
				<Holder name="a" value={SONNET} />
				<Holder name="b" value={HAIKU} />
			</>,
		);
		// A, mounted first: the holder around the focus wins over the last mounted one.
		await openMenu(page, "a");
		await pick(page, "Thinking level…");
		await pick(page, "max");
		await waitFor(menuClosed);
		assert.deepEqual(picked, [{ holder: "a", choice: { ...SONNET, thinking: "max" } }]);
	});
});
