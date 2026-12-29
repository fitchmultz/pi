// The list's Stop running action: one person's Stop per running child, with no holds before the press.

import {
	type Context,
	forbidden,
	type Host,
	type PiRoamPrincipal,
	type SessionId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { AgentConversation, type SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { messages } from "./messages.ts";

/** Attempts each running child's Stop independently, then reports the first refusal. */
export async function stopAgents(
	host: Host<PiRoamPrincipal>,
	session: SessionId,
	running: readonly SubagentRow[],
	ctx: Context,
): Promise<void> {
	const results = await Promise.allSettled(
		running.map(async ({ conversation }) => {
			const child = await host.get(AgentConversation, { session, conversation }, ctx);
			try {
				const stoppable = withTicks(child, "stop");
				if (stoppable === undefined) {
					throw forbidden("subagents: no Stop on the conversation", { message: messages.message("stopRevoked") });
				}
				await stoppable.abort(ctx);
			} finally {
				child.release();
			}
		}),
	);
	const refused = results.find((result) => result.status === "rejected");
	if (refused !== undefined) {
		const reason: unknown = refused.reason;
		throw reason instanceof Error ? reason : new Error(String(reason));
	}
}
