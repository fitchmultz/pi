import type { Context } from "@earendil-works/chord/context";
import { obj } from "@earendil-works/pi-schema";
import { defineTool } from "../harness/define.ts";
import type { ToolExecutionApi, ToolRegistration } from "../harness/types.ts";
import type { EntryId } from "../types.ts";

export const STAY_SILENT_TOOL_NAME = "stay_silent";
const parameters = obj({});

export type StaySilentDecision = { kind: "accept"; reply?: EntryId } | { kind: "refuse"; reason: string };

/** A model-only tool that ends a successful batch quietly when the host's guard accepts it. */
export function createStaySilentTool(
	decide: (api: ToolExecutionApi, context: Context) => StaySilentDecision | Promise<StaySilentDecision>,
): ToolRegistration<typeof parameters> {
	return defineTool({
		name: STAY_SILENT_TOOL_NAME,
		description:
			"End this turn without a follow-up once all sibling tools succeed. Reply visibly first on a direct user turn. " +
			"Call when waiting on active background work or after a routine check-in. " +
			"If any sibling errors, Pi continues the turn automatically. Never batch with tools whose output you need to read.",
		parameters,
		callers: ["model"],
		executionMode: "after-batch",
		replay: "safe",
		async execute(_args, api, context) {
			const decision = await decide(api, context);
			return decision.kind === "accept"
				? {
						output: [{ type: "text", text: "Silent turn accepted." }],
						control: { silent: true, ...(decision.reply === undefined ? {} : { silentReply: decision.reply }) },
					}
				: { output: [{ type: "text", text: decision.reason }], isError: true };
		},
	});
}
