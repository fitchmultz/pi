// The Models act's rows (`models-act.tsx`) in a page: the Session defaults row names their model and the thinking level it
// runs at, which may not be the one saved, and writes nothing. A personal shortlist keeps the catalog reachable.
// roam-test: plugins src/api/v1/testing/faux-model-provider

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, type ThingId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import {
	builtInKindOf,
	EnabledModels,
	type ModelId,
	type ModelInfo,
	ModelThinkingLevels,
} from "@earendil-works/pi-roam/v1/providers";
import { SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { SettingsIcon } from "@earendil-works/pi-roam/v1/web";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { waitFor } from "@testing-library/dom";
import { apiKeyProvider } from "../../../test/api-key-provider.node.ts";
import { modelProvider } from "../../../test/component-world.node.ts";
import { ownerCalls } from "../../../test/owner-calls.node.ts";
import { worldPage } from "../../../test/world-page.tsx";
import type { GlobalThing } from "../contract.web.ts";
import { useGlobalThings } from "../global-things.ts";
import { ModelsRows } from "../models-act.tsx";

/** DeepSeek V4.1 Flash on OpenCode Go (#13464): it has no medium. */
const FLASH = "deepseek-v4.1-flash" as ModelId;

/** The Session defaults thing `thing` as Home lists it. */
const shown = (thing: ThingId): GlobalThing => ({
	thing,
	kind: SessionDefaultsKind.name,
	name: "Session defaults",
	Icon: SettingsIcon,
	effect: { kind: "on" },
	badge: "none",
	defaults: true,
});

/** The model as the page has it, once it has. */
let flash: ModelInfo | undefined;
function Flash({ pi }: { readonly pi: WorkspaceId }) {
	const offered = useSessionModels(pi, "new");
	if (offered.kind === "ready")
		flash = offered.rows.flatMap(({ models }) => models).find(({ model }) => model === FLASH);
	return null;
}

function Overview({ pi, initial }: { readonly pi: WorkspaceId; readonly initial: (name: string) => void }) {
	const things = useGlobalThings(pi);
	return things.kind === "ready" ? (
		<div
			ref={(node) => {
				if (node) initial(node.textContent ?? "");
			}}
		>
			<ModelsRows defaults={undefined} onDefaults={() => {}} pi={pi} providers={things.providers} />
		</div>
	) : null;
}

function ModelsReady({ pi }: { readonly pi: WorkspaceId }) {
	const offered = useSessionModels(pi, "new");
	return <output data-test-models={offered.kind} />;
}

it("Home lists models in preference order, not account names, without hiding the catalog or editing defaults", async () => {
	const page = await componentPage({
		as: "owner",
		builtIns: [
			"things",
			"preferences",
			"coding",
			"sessions",
			"providers",
			"transcript",
			"mentions",
			"commands",
			"layout",
		],
	});
	await modelProvider(page.pi, page.person, "Google");
	const pref = await page.host.get(MyPreferences, { key: EnabledModels.name }, context);
	const set = (value: string[]) => pref.set({ version: EnabledModels.version, value }, context);
	await set(["faux/faux-thinking", "faux/faux-1", "faux/faux-thinking"]);
	const seen: string[] = [];
	page.render(<Overview pi={page.pi} initial={(name) => seen.push(name)} />);
	const ids = () =>
		Array.from(document.querySelectorAll("[data-home-model]"), (row) => row.getAttribute("data-home-model"));
	await waitFor(() => assert.deepEqual(ids(), ["faux-thinking", "faux-1"]));
	assert.match(seen[0] ?? "", /Session defaults/);
	assert.doesNotMatch(seen[0] ?? "", /Google/);
	await set(["faux/faux-thinking"]);
	await waitFor(() => assert.deepEqual(ids(), ["faux-thinking"]));
	(await page.screen.findByRole("button", { name: /faux-thinking/ })).focus();
	await page.user.tab();
	assert.ok(document.activeElement === page.screen.getByRole("button", { name: "All models" }));
	await page.user.keyboard("{Enter}");
	const search = await page.screen.findByPlaceholderText("Search models");
	await page.user.type(search, "faux-1");
	await waitFor(() => assert.deepEqual(ids(), ["faux-thinking", "faux-1"]));
	await page.user.click(await page.screen.findByRole("button", { name: /faux-1/ }));
	await waitFor(() =>
		assert.match(
			document.querySelector("[data-coding-start-composer] [data-providers-model-trigger]")?.textContent ?? "",
			/^faux-1/,
		),
	);
	await page.user.keyboard("{Escape}");
	await waitFor(() => assert.ok(document.querySelector("[data-coding-start-composer]") === null));
	await page.user.click(await page.screen.findByRole("button", { name: /faux-thinking/ }));
	await waitFor(() =>
		assert.match(
			document.querySelector("[data-coding-start-composer] [data-providers-model-trigger]")?.textContent ?? "",
			/^faux-thinking/,
		),
	);
	await page.user.keyboard("{Escape}");
	await waitFor(() => assert.ok(document.querySelector("[data-coding-start-composer]") === null));
	await set(["google/faux-1"]);
	await waitFor(() => assert.deepEqual(ids(), []));
	assert.ok(document.querySelector("[data-home-provider]") === null);
	await page.user.click(await page.screen.findByRole("button", { name: "All models" }));
	await waitFor(() => assert.ok(ids().includes("faux-1")));
	await page.user.keyboard("{Escape}");
	await page.user.click(await page.screen.findByRole("button", { name: "All model providers" }));
	await page.screen.findByRole("button", { name: /Google/ });
	assert.deepEqual(
		page.calls.log.filter(({ method }) => method === "setFields"),
		[],
	);
});

it("uses the configured level when starting from Home after a slow effort preference read", async () => {
	const page = await componentPage({
		as: "owner",
		builtIns: [
			"things",
			"preferences",
			"coding",
			"sessions",
			"providers",
			"transcript",
			"mentions",
			"commands",
			"layout",
		],
	});
	await modelProvider(page.pi, page.person, "Google");
	const enabled = await page.host.get(MyPreferences, { key: EnabledModels.name }, context);
	await enabled.set({ version: EnabledModels.version, value: ["faux/faux-thinking", "faux/faux-1"] }, context);
	enabled.release();
	const levels = await page.host.get(MyPreferences, { key: ModelThinkingLevels.name }, context);
	await levels.set({ version: ModelThinkingLevels.version, value: { "faux/faux-thinking": "high" } }, context);
	levels.release();
	page.render(<ModelsReady pi={page.pi} />);
	await waitFor(() =>
		assert.equal(document.querySelector("[data-test-models]")?.getAttribute("data-test-models"), "ready"),
	);
	page.frames.gate(ModelThinkingLevels.name);
	page.render(<Overview pi={page.pi} initial={() => {}} />);
	try {
		await waitFor(() =>
			assert.ok(
				page.frames
					.held()
					.some((frame) => frame.kind === "hold" && frame.params.includes(ModelThinkingLevels.name)),
			),
		);
		assert.ok(document.querySelector("[data-home-provider]") === null, "no provider wall before preferences arrive");
		const row = await waitFor(() => {
			const found = document.querySelector<HTMLButtonElement>('[data-home-model="faux-thinking"]');
			assert.ok(found !== null, "the reasoning model row");
			return found;
		});
		assert.equal(row.disabled, true, "the reasoning model waits for its configured effort");
		const plain = await waitFor(() => {
			const found = document.querySelector<HTMLButtonElement>('[data-home-model="faux-1"]');
			assert.ok(found !== null, "the non-reasoning model row");
			return found;
		});
		assert.equal(plain.disabled, false, "a non-reasoning model waits for no effort");
		await page.screen.findByRole("button", { name: "Session defaults" });
	} finally {
		page.frames.release();
	}
	await waitFor(() =>
		assert.ok(document.querySelector<HTMLButtonElement>('[data-home-model="faux-thinking"]')?.disabled === false),
	);
	await page.user.click(await page.screen.findByRole("button", { name: /faux-thinking/ }));
	await waitFor(() =>
		assert.match(
			document.querySelector("[data-coding-start-composer] [data-providers-model-trigger]")?.textContent ?? "",
			/^faux-thinking/,
		),
	);
	assert.match(
		document.querySelector("[data-coding-start-composer] [data-providers-thinking]")?.textContent ?? "",
		/high/,
	);
});

describe("the Models act's Session defaults row", () => {
	it("names the level the model runs at, writing nothing", async () => {
		const { page, defaults } = await worldPage({ as: "owner", builtIns: ["things"] }, async ({ pi, things }) => {
			const provider = await apiKeyProvider(pi, builtInKindOf("opencode-go")!.name, "OpenCode");
			const defaults = (await things.placesIn(pi))
				.map((place) => idOf(SessionDefaultsKind, place))
				.find((id) => id !== undefined)!;
			await ownerCalls(SessionDefaultsKind.name, { workspace: pi, thing: defaults }, "setFields", {
				model: { provider, model: FLASH, thinking: "medium" },
			});
			return { defaults };
		});
		page.render(
			<>
				<Flash pi={page.pi} />
				<ModelsRows defaults={shown(defaults)} onDefaults={() => {}} pi={page.pi} providers={[]} />
			</>,
		);
		// The model's id and saved level show until the models load.
		await waitFor(() => assert.ok(flash !== undefined, "the models loaded"));
		assert.deepEqual(flash!.thinkingLevels, ["low", "high", "max"], "no medium");
		await waitFor(() =>
			assert.equal(
				document.querySelector("[data-home-defaults-row] [id]")?.textContent,
				`${flash!.name} ·\u00a0high`,
			),
		);
		assert.deepEqual(
			page.calls.log.filter(({ method }) => method === "setFields"),
			[],
		);
	});

	it("omits thinking level for non-reasoning models while keeping off on reasoning models", async () => {
		const page = await componentPage({
			as: "owner",
			builtIns: [
				"things",
				"preferences",
				"coding",
				"sessions",
				"providers",
				"transcript",
				"mentions",
				"commands",
				"layout",
			],
		});
		const provider = (await modelProvider(page.pi, page.person, "Local QA")) as ThingId;
		const defaults = (await page.things.placesIn(page.pi))
			.map((place) => idOf(SessionDefaultsKind, place))
			.find((id) => id !== undefined)!;
		await ownerCalls(SessionDefaultsKind.name, { workspace: page.pi, thing: defaults }, "setFields", {
			model: { provider, model: "faux-1" as ModelId, thinking: "medium" },
		});
		page.render(<ModelsRows defaults={shown(defaults)} onDefaults={() => {}} pi={page.pi} providers={[]} />);
		await waitFor(() => assert.equal(document.querySelector("[data-home-defaults-row] [id]")?.textContent, "faux-1"));
		await ownerCalls(SessionDefaultsKind.name, { workspace: page.pi, thing: defaults }, "setFields", {
			model: { provider, model: "faux-thinking" as ModelId, thinking: "off" },
		});
		await waitFor(() =>
			assert.equal(document.querySelector("[data-home-defaults-row] [id]")?.textContent, "faux-thinking ·\u00a0off"),
		);
	});
});
