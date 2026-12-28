// The project form when its models are cached but a nearer set of defaults has yet to arrive.
// roam-test: plugins src/api/v1/testing/faux-model-provider

import assert from "node:assert/strict";
import { it } from "node:test";
import { FIRST_DEFAULTS, SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";
import { waitFor } from "@testing-library/dom";
import { modelProvider } from "../../../test/component-world.node.ts";
import { worldPage } from "../../../test/world-page.tsx";
import { ProjectMake } from "../project-make.tsx";

await it("keeps the project model loading while the nearest defaults are pending", async () => {
	const { page, addDefaults } = await worldPage(
		{
			as: "owner",
			builtIns: [
				"things",
				"sessions",
				"providers",
				"preferences",
				"coding",
				"commands",
				"transcript",
				"mentions",
				"layout",
			],
		},
		async (world) => {
			const provider = await modelProvider(world.pi, world.person, "Faux");
			const model = { provider, model: "faux-thinking", thinking: "high" };
			return {
				addDefaults: () =>
					world.thing(SessionDefaultsKind, "Defaults", world.team, { defaults: { ...FIRST_DEFAULTS, model } }),
			};
		},
	);
	page.render(<ProjectMake blocked={false} onState={() => {}} workspace={page.team} />);
	const trigger = () => document.querySelector("[data-providers-model-trigger]")?.textContent ?? "";
	await waitFor(() => assert.equal(trigger(), "Choose a model"));
	await page.loaded();
	page.frames.gate("");
	try {
		const defaults = await addDefaults();
		await waitFor(() =>
			assert.ok(page.frames.held().some((frame) => frame.kind === "hold" && frame.params.includes(defaults))),
		);
		assert.ok(document.querySelector("[data-providers-picker='loading']"), trigger());
	} finally {
		page.frames.release();
	}
	await waitFor(() => assert.match(trigger(), /^faux-thinking/));
});
