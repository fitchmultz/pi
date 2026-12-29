// The harness plugin on the server: the agent tools interface registered with the things layer (`thingInterface`,
// target §7), the code mode kind served (`thingServer`, target §4) over its value per thing, and the places and things
// tools (`places-tools.ts`, their switches a value per thing).

import { defineFacet, type Static } from "@earendil-works/pi-roam/v1";
import { thingInterface, thingServer } from "@earendil-works/pi-roam/v1/server";
import { AgentTools } from "./agent-tools-interface.ts";
import { type CodemodeDisabled, CodemodeKind, CodemodeState, FIRST_CODEMODE } from "./codemode-kind.ts";
import { servePlacesTools } from "./places-tools.ts";
import { harnessPlugin } from "./plugin.ts";
import { MANAGE } from "./tool-switches.ts";

/**
 * Each code mode thing's switch, values and switches off, a value per thing: written by the kind's `making` from its
 * input, each change in the value's transaction (two changes at once both hold), retired with its thing by the base.
 * Not `codemode`: that name, `pi.harness.codemode`, is the kind's own.
 */
const CodemodeValue = harnessPlugin.thingValue(CodemodeKind, "settings", {
	version: 2,
	schema: CodemodeState,
	empty: FIRST_CODEMODE,
	// Old values have no `models` entry, so model calls default to on.
	migrate: (old) => old as Static<typeof CodemodeState>,
});

/** The older contract only knows the `manage` switch. */
function manageOff(names: readonly string[]): (typeof MANAGE)[] {
	return names.includes(MANAGE) ? [MANAGE] : [];
}

export default defineFacet((host) => {
	thingInterface(host, AgentTools);
	servePlacesTools(host);
	thingServer(host, CodemodeKind, {
		values: [CodemodeValue],
		accepts: {
			1: { state: { disabled: manageOff }, methods: { switchTool: { args: (old) => old, result: manageOff } } },
		},
		implement: ({ thing, self }) => {
			const value = CodemodeValue.at(self, thing);
			const stored = value.value;
			return {
				enabled: () => self.derive([stored], ([{ enabled }]) => enabled),
				maxOutputTokens: () => self.derive([stored], ([{ maxOutputTokens }]) => maxOutputTokens),
				disabled: () => self.derive([stored], ([{ disabled }]) => disabled),
				switchCodemode: async ({ on }, ctx) => {
					await value.update((now) => {
						now.enabled = on;
						return now;
					}, ctx);
					return on;
				},
				configure: async (change, ctx) => {
					// The values as this change wrote them, the others as the value held them then.
					let written = FIRST_CODEMODE.maxOutputTokens;
					await value.update((now) => {
						written = change.maxOutputTokens ?? now.maxOutputTokens;
						now.maxOutputTokens = written;
						return now;
					}, ctx);
					return { maxOutputTokens: written };
				},
				switchTool: async ({ tool, on }, ctx) => {
					let written: Static<typeof CodemodeDisabled> = [];
					await value.update((now) => {
						const off = new Set(now.disabled);
						if (on) off.delete(tool);
						else off.add(tool);
						written = [...off];
						now.disabled = written;
						return now;
					}, ctx);
					return written;
				},
			};
		},
		making: async ({ thing, input }, ctx) => {
			await CodemodeValue.start(
				thing,
				{
					enabled: input.enabled ?? FIRST_CODEMODE.enabled,
					maxOutputTokens: input.maxOutputTokens ?? FIRST_CODEMODE.maxOutputTokens,
					disabled: [...new Set(input.disabled)],
				},
				ctx,
			);
		},
	});
});
