// The harness plugin's tests' world: the shared harness world (`test/harness-world.ts`) on this plugin's own worker
// facet, loaded as a module of its files (a case may reach into them).

import type { Context, PiRoamPrincipal, PluginFacet } from "@earendil-works/pi-roam/v1";
import { type HarnessWorld, harnessWorld as shared, type WorldOptions } from "../../../test/harness-world.ts";
import type { Holding } from "../contract.worker.ts";
import type { HeldThing } from "../harness-part.ts";
import harnessWorker from "../worker.ts";

export {
	CHOICE,
	CODEMODE_OFF_HELD,
	codemodeHeld,
	FAUX,
	type HarnessWorld,
	type Held,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	PROVIDER_ID,
	pairOf,
	partFacet,
	SENDER,
	SETTINGS,
	thingsExtension,
	type WorldOptions,
} from "../../../test/harness-world.ts";

/** The harness plugin as a worker loads it: this plugin's module. */
export const HARNESS: PluginFacet<PiRoamPrincipal> = { name: "pi.harness", facet: harnessWorker };

/** Starts the harness on a test worker with the fixture, this plugin's worker facet its module (`HARNESS`). */
export function harnessWorld(context: Context, options: WorldOptions = {}): Promise<HarnessWorld> {
	return shared(context, { harness: HARNESS, ...options });
}

/** A gate that can only signal completion. */
export function gate(): PromiseWithResolvers<void> {
	return Promise.withResolvers();
}

/** Parts-only tests read the held id; the integration tests exercise the real reference. */
export function heldId(thing: string): HeldThing {
	return { thing } as unknown as HeldThing;
}

/** Parts-only tests read the two reference states and compare the pair by identity. */
export function pairStates(
	here: { value: { kind: string } },
	agent: { value: { kind: string } },
): Pick<Holding, "here" | "agent"> {
	return { here: { state: here }, agent: { state: agent } } as unknown as Pick<Holding, "here" | "agent">;
}
