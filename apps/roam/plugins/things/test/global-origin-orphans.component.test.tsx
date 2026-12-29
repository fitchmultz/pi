// Global Settings plugin origin labeling, detail headers, disabled-plugin fixed-thing hiding, and permanently
// uninstalled orphan removal on a real server (`global-origin-server.ts`).
// roam-test: server plugins/things/test/global-origin-server.ts

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	defineFacet,
	type KindName,
	obj,
	plugin,
	type ThingId,
	Translations,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { AgentTools } from "@earendil-works/pi-roam/v1/harness";
import { ModelToolsKind } from "@earendil-works/pi-roam/v1/model-tools";
import { DESKTOP } from "@earendil-works/pi-roam/v1/testing";
import { Settings, ShapesIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { absent, BY, gone, present, worldPage } from "../../../test/world-page.tsx";
import { corruptCustomManifest, switchPlugin, uninstallCustomPlugin } from "./global-origin-case.node.ts";

const forgePlugin = plugin("acme.forge");
const gitPlugin = plugin("acme.git");
const customPlugin = plugin("acme.custom");

const ForgeTools = forgePlugin.thing("tools", {
	version: 1,
	implements: AgentTools,
	override: true,
	input: obj({}),
	ticks: { use: { label: { namespace: "acme.forge", key: "use", params: [] }, atLeast: viewer } },
});

const GitHubAccounts = gitPlugin.thing("accounts", {
	version: 1,
	override: true,
	input: obj({}),
	ticks: { use: { label: { namespace: "acme.git", key: "use", params: [] }, atLeast: viewer } },
});

const CustomTools = customPlugin.thing("tools", {
	version: 1,
	implements: AgentTools,
	override: true,
	input: obj({}),
	ticks: { use: { label: { namespace: "acme.custom", key: "use", params: [] }, atLeast: viewer } },
});

const CustomPlain = customPlugin.thing("plain", {
	version: 1,
	input: obj({}),
	ticks: { use: { label: { namespace: "acme.custom", key: "use", params: [] }, atLeast: viewer } },
});

const forgeMessages = forgePlugin.messages({ en: { toolsTitle: "Forge tools" } });
const gitMessages = gitPlugin.messages({ en: { accountsTitle: "GitHub accounts" } });
const customMessages = customPlugin.messages({ en: { toolsTitle: "Custom Suite" } });

const EXTRA_PAGES = defineFacet((_host, self) => {
	self.contribute(Translations, [
		...forgeMessages.translations,
		...gitMessages.translations,
		...customMessages.translations,
	]);
	thingPage(self, ForgeTools, {
		title: forgeMessages.message("toolsTitle"),
		icon: ShapesIcon,
		configuration: true,
		views: [],
	});
	thingPage(self, GitHubAccounts, {
		title: gitMessages.message("accountsTitle"),
		icon: ShapesIcon,
		configuration: true,
		views: [],
	});
	thingPage(self, CustomTools, {
		title: customMessages.message("toolsTitle"),
		icon: ShapesIcon,
		configuration: true,
		views: [],
	});
});

async function seedId(
	placesIn: () => Promise<readonly { readonly thing: ThingId; readonly kind: KindName }[]>,
	kind: KindName,
): Promise<ThingId> {
	return waitFor(async () => {
		const found = (await placesIn()).find((row) => row.kind === kind);
		assert.ok(found !== undefined, `seed ${kind} created`);
		return found.thing;
	});
}

await it("labels installed and own plugins inside the Agent tools fold, supports origin search, and attributes detail headers", async () => {
	const { page, forgeTools, gitAccounts, customTools, modelTools, device } = await worldPage(
		{
			as: "owner",
			viewport: DESKTOP,
			builtIns: ["things", "preferences", "transcript", "harness", "model-tools", "environments"],
			facets: [{ name: "extra-pages", facet: EXTRA_PAGES }],
		},
		async ({ pi, things }) => {
			const places = () => things.placesIn(pi);
			const forge = await seedId(places, ForgeTools.name);
			const git = await seedId(places, GitHubAccounts.name);
			const custom = await seedId(places, CustomTools.name);
			const model = await seedId(places, ModelToolsKind.name);
			const machine = await seedId(places, ThisDevice.name);
			await things.rename({ thing: machine, name: "build-server" });
			return { forgeTools: forge, gitAccounts: git, customTools: custom, modelTools: model, device: machine };
		},
	);

	page.render(<Settings target={{ kind: "workspace", workspace: page.pi }} />);
	const fold = await present(`[data-things-interface-group="${AgentTools.name}"]`);
	await page.loaded();
	await page.user.click(fold);

	// Inside Agent tools fold: installed & your-own plugins always show clear origin; built-in stays quiet.
	// Exact folded-name equality ensures a short plugin title ("Git") is NOT hidden on "GitHub accounts".
	await waitFor(() => {
		assert.match(
			document.querySelector(`[data-things-kind-item="${forgeTools}"]`)?.textContent ?? "",
			/Forge tools.*From Acme Forge · Installed/,
			"installed plugin tagged with title and origin inside Agent tools fold",
		);
		assert.match(
			document.querySelector(`[data-things-row="${gitAccounts}"]`)?.textContent ?? "",
			/GitHub accounts.*From Git · Installed/,
			"substring plugin title ('Git') is preserved on 'GitHub accounts' row",
		);
		assert.match(
			document.querySelector(`[data-things-kind-item="${customTools}"]`)?.textContent ?? "",
			/Custom Suite.*Your own/,
			"own plugin whose title matches name shows origin without repeating title",
		);
		const builtInText = document.querySelector(`[data-things-kind-item="${modelTools}"]`)?.textContent ?? "";
		assert.doesNotMatch(builtInText, /Built-in/, "built-in row stays quiet in list");
	});

	// Origin search finds installed plugin settings directly.
	const search = await present("[data-things-list] input[type=search]");
	search.focus();
	await page.user.keyboard("Installed");
	await present(`[data-things-row="${forgeTools}"]`);
	assert.ok(absent(`[data-things-row="${modelTools}"]`), "search for Installed excludes built-in settings");

	// Detail Head stays uncluttered; subtle plugin source attribution renders in `[data-things-plugin-source]`.
	page.render(<Settings target={{ kind: "thing", workspace: page.pi, thing: forgeTools }} />);
	await waitFor(() => {
		assert.match(document.querySelector("[data-things-head]")?.textContent ?? "", /in Everywhere/);
		assert.equal(
			document.querySelector('[data-things-plugin-source="installed"]')?.textContent,
			"From Acme Forge · Installed",
			"installed plugin attributed subtly below Head",
		);
	});

	page.render(<Settings target={{ kind: "thing", workspace: page.pi, thing: gitAccounts }} />);
	await waitFor(() => {
		assert.match(document.querySelector("[data-things-head]")?.textContent ?? "", /in Everywhere/);
		assert.equal(
			document.querySelector('[data-things-plugin-source="installed"]')?.textContent,
			"From Git · Installed",
			"substring plugin title ('Git') is preserved for 'GitHub accounts'",
		);
	});

	page.render(<Settings target={{ kind: "thing", workspace: page.pi, thing: modelTools }} />);
	await waitFor(() => {
		const head = document.querySelector("[data-things-head]")?.textContent ?? "";
		assert.match(head, /Model tools/);
		assert.match(head, /in Everywhere/);
		assert.ok(
			document.querySelector("[data-things-plugin-source]") === null,
			"built-in plugin whose title matches kind omits redundant plugin source line",
		);
	});

	page.render(<Settings target={{ kind: "thing", workspace: page.pi, thing: device }} />);
	await waitFor(() => {
		assert.match(document.querySelector("[data-things-head]")?.textContent ?? "", /Roam server · in Everywhere/);
		assert.equal(
			document.querySelector('[data-things-plugin-source="earendil"]')?.textContent,
			"From Machines",
			"built-in plugin with distinct title shows subtle From <Plugin> line",
		);
	});
});

await it("hides disabled plugin fixed things and restores on re-enable; uninstalled orphans show Plugin not installed + Delete and gate Move", async () => {
	const { page, customTools, customPlain } = await worldPage(
		{
			as: "owner",
			viewport: DESKTOP,
			builtIns: ["things", "preferences", "transcript", "harness", "model-tools"],
			facets: [{ name: "extra-pages", facet: EXTRA_PAGES }],
		},
		async ({ pi, things }) => {
			const tools = await seedId(() => things.placesIn(pi), CustomTools.name);
			const plain = await things.make({
				kind: CustomPlain.name,
				workspace: pi,
				name: "Loose item",
				input: {},
				by: BY,
			});
			return { customTools: tools, customPlain: plain };
		},
	);

	// Render Global Settings and open Agent tools fold.
	page.render(<Settings target={{ kind: "workspace", workspace: page.pi }} />);
	const fold = await present(`[data-things-interface-group="${AgentTools.name}"]`);
	await page.loaded();
	await page.user.click(fold);
	await present(`[data-things-kind-item="${customTools}"]`);

	// Disable `acme.custom`: fixed thing disappears from Global Settings without deleting DB record.
	await switchPlugin("acme.custom", false);
	await gone(`[data-things-kind-item="${customTools}"]`);
	assert.ok((await page.things.thing(customTools)) !== undefined, "DB record preserved while disabled");

	// Re-enable `acme.custom`: fixed thing reappears intact with the same ID.
	await switchPlugin("acme.custom", true);
	await present(`[data-things-kind-item="${customTools}"]`);

	// Break `acme.custom`'s manifest while keeping its folder on disk: fixed setting is unavailable and still
	// renameable in its title, must NOT offer Delete or render an empty Manage heading.
	await corruptCustomManifest();
	page.render(<Settings target={{ kind: "thing", workspace: page.pi, thing: customTools }} />);
	await present("[data-things-head] [data-things-rename-open]");
	await page.loaded();
	assert.ok(absent("[data-things-uninstalled-plugin]"), "broken plugin still on disk is not marked uninstalled");
	assert.ok(absent("[data-things-delete]"), "broken plugin fixed thing cannot be deleted");
	assert.ok(absent("[data-things-manage]"), "no Manage list on broken-plugin renameable fixed setting");
	assert.doesNotMatch(
		document.querySelector("[data-things-thing-settings]")?.textContent ?? "",
		/\bManage\b/,
		"no empty Manage heading on broken-plugin renameable fixed setting",
	);

	// Permanently uninstall `acme.custom`: open ThingSettings for its fixed orphan.
	// Active policy restriction in global-origin-server.ts marks unregistered kinds with `blocked.reason === "unregistered"`,
	// which must not duplicate the dedicated "Plugin not installed" notice anywhere (top-level or under Manage).
	await uninstallCustomPlugin();
	page.render(<Settings target={{ kind: "thing", workspace: page.pi, thing: customTools }} />);
	await waitFor(() =>
		assert.equal(document.querySelector("[data-things-uninstalled-plugin]")?.textContent, "Plugin not installed"),
	);
	assert.ok(absent("[data-things-fixed-line]"), "no generic fixed lock line on uninstalled orphan");
	assert.ok(
		absent('[data-things-blocked-line="unregistered"]'),
		"no duplicate unregistered notice under Manage or top",
	);
	assert.ok(absent("[data-things-move-open]"), "no Move on uninstalled fixed orphan");
	const del = await present("[data-things-delete]");
	await page.user.click(del);
	await page.user.click(await present("[data-things-confirm-delete] [data-things-confirm-go]"));
	await waitFor(async () => assert.equal(await page.things.thing(customTools), undefined, "orphan deleted"));

	// Non-fixed unregistered thing: Move is gated on row.available, while Delete + Plugin not installed remain without duplicate notice.
	page.render(<Settings target={{ kind: "thing", workspace: page.pi, thing: customPlain }} />);
	await waitFor(() =>
		assert.equal(document.querySelector("[data-things-uninstalled-plugin]")?.textContent, "Plugin not installed"),
	);
	await present("[data-things-delete]");
	assert.ok(
		absent('[data-things-blocked-line="unregistered"]'),
		"no duplicate unregistered notice on non-fixed orphan",
	);
	assert.ok(absent("[data-things-move-open]"), "Move gated on row.available for unregistered non-fixed thing");
});
