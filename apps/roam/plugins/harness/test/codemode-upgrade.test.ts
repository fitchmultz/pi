// Verifies that the upgraded code mode opens v1 settings and still serves v1 clients without changing the models switch.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, defineFacet, until, withTicks } from "@earendil-works/pi-roam/v1";
import { thingInterface, thingServer } from "@earendil-works/pi-roam/v1/server";
import { kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { BY } from "../../../test/things/kind-server.ts";
import { SPACES, TestArea } from "../../../test/things/kinds.ts";
import { world } from "../../../test/things/world.ts";
import { AgentTools } from "../agent-tools-interface.ts";
import { CodemodeKind, CodemodeKindV1, CodemodeStateV1 } from "../codemode-kind.ts";
import { harnessPlugin } from "../plugin.ts";
import harnessServer from "../server.ts";

const legacy = { enabled: true, maxOutputTokens: 12_500, disabled: ["manage" as const] };
const legacyDefaults = { enabled: true, maxOutputTokens: 6_000, disabled: [] };
const ValueV1 = harnessPlugin.thingValue(CodemodeKindV1, "settings", {
	version: 1,
	schema: CodemodeStateV1,
	empty: legacyDefaults,
});

const serverV1 = defineFacet((host) => {
	thingInterface(host, AgentTools);
	thingServer(host, CodemodeKindV1, {
		values: [ValueV1],
		making: async ({ thing, input }, ctx) => {
			await ValueV1.start(thing, { ...legacyDefaults, ...input }, ctx);
		},
		implement: ({ self, thing }) => {
			const value = ValueV1.at(self, thing);
			return {
				enabled: () => self.derive([value.value], ([state]) => state.enabled),
				maxOutputTokens: () => self.derive([value.value], ([state]) => state.maxOutputTokens),
				disabled: () => self.derive([value.value], ([state]) => state.disabled),
				switchCodemode: async () => {
					throw new Error("not used");
				},
				configure: async () => {
					throw new Error("not used");
				},
				switchTool: async () => {
					throw new Error("not used");
				},
			};
		},
	});
});

await it("reopens a v1 code mode value and lets v1 holders edit manage without changing models", async () => {
	const old = await kindServer({ name: harnessPlugin.name, root: "", server: serverV1 }, CodemodeKindV1, context, [
		SPACES,
	]);
	try {
		const workspace = await old.things.makeWorkspace(
			{ kind: TestArea.name, workspace: old.pi, name: "Legacy", input: {}, by: BY },
			context,
		);
		const editor = await old.person("Editor", workspace);
		const thing = await old.thingIn(workspace, "Legacy mode", legacy);
		await old.world.stop(context);
		const next = await world(context, [{ name: harnessPlugin.name, facet: harnessServer }], { at: old.world.path });
		try {
			await next.host.root(
				async (ctx) => {
					const edit = withTicks(await ctx.get(CodemodeKind.contract, { workspace, thing }), "edit");
					const v1 = withTicks(await ctx.get(CodemodeKindV1.contract, { workspace, thing }), "edit");
					assert.ok(edit && v1);
					assert.deepEqual(
						{
							enabled: edit.enabled.value,
							maxOutputTokens: edit.maxOutputTokens.value,
							disabled: edit.disabled.value,
						},
						legacy,
					);
					assert.deepEqual(await edit.switchTool({ tool: "models", on: false }, ctx), ["manage", "models"]);
					assert.deepEqual(await v1.switchTool({ tool: "manage", on: true }, ctx), []);
					await until(
						edit.disabled,
						(off) => off.length === 1 && off[0] === "models",
						within("v2 models switch kept", ctx),
					);
					await until(v1.disabled, (off) => off.length === 0, within("v1 reads only manage", ctx));
				},
				context,
				{ principal: editor },
			);
		} finally {
			await next.close(context);
		}
	} finally {
		await old.close();
	}
});
