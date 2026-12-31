// A case-local tool that records which facet generation completed its call.

import { BACKGROUND_CONTEXT as context, defineFacet, obj, untilAborted } from "@earendil-works/pi-roam/v1";
import { fauxAssistantMessage, fauxText, fauxToolCall, type SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "../contract.worker.ts";
import { defineTool } from "../harness-part.ts";
import { thingHarness } from "../thing-harness.ts";
import { type OpenRuntimeWorld, testNames } from "./runtime-world.ts";
import {
	gate as completion,
	FAUX,
	type HarnessWorld,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	SENDER,
	SETTINGS,
	type WorldOptions,
} from "./world.ts";

/** The kind whose tool the test model calls. */
export const Tools = testNames.thing("tools", { version: 1, ticks: {}, input: obj({}) });

/** Builds a tool and its gates for one case, shared with fresh facet generations on reload or restart. */
type ToolOptions = { waits?: boolean; at?: string; facets?: WorldOptions["facets"] };

export function runtimeTools(open: OpenRuntimeWorld): {
	open: (options?: ToolOptions) => Promise<HarnessWorld>;
	entered: () => Promise<void>;
	release: () => void;
	generation: () => number;
	submit: (harness: OpenHarness, requestId: string) => Promise<SubmissionId>;
} {
	let generation = 0;
	let gate = completion();
	let entered = completion();
	return {
		open: (options: ToolOptions = {}) => {
			const facet = defineFacet((_host, self) => {
				const version = ++generation;
				const tool = defineTool({
					name: "tools_run",
					direct: true,
					description: "Runs.",
					parameters: obj({}),
					execute: async (_args, _api, ctx) => {
						entered.resolve();
						if (options.waits !== false) {
							await Promise.race([gate.promise, untilAborted(ctx)]);
						}
						return { output: [{ type: "text", text: `v${version}` }] };
					},
				});
				thingHarness(self, Tools, () => ({ tools: [tool] }));
			});
			return open(context, {
				holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Tools.name]: [] }),
				settings: SETTINGS,
				facets: [{ name: "test.tools", facet }, ...(options.facets ?? [])],
				...(options.at === undefined ? {} : { at: options.at }),
			});
		},
		entered: () => entered.promise,
		release: () => gate.resolve(),
		generation: () => generation,
		submit: (harness: OpenHarness, requestId: string) => {
			gate = completion();
			entered = completion();
			FAUX.setResponses([
				fauxAssistantMessage([fauxToolCall("tools_run", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("done")]),
			]);
			return harness.submit(undefined, { text: "run", requestId, author: SENDER }, context);
		},
	};
}
