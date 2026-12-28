// One live reply to trusted worker code, outside Durable's entries, tasks and signals.

import { forbidden } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import { type SecretPromptOutcome, SessionSecretPrompts } from "../../../things/request-contract.ts";
import type { PersonId, WorkspaceId } from "../shared/ids.ts";
import { chord } from "./chord-scope.ts";

export type { SecretPromptOutcome };

/** Consume an answer in memory. Never put it in tool arguments, results, errors, or conversation state. */
export function promptSecretAsAgents(
	args: {
		readonly workspace?: WorkspaceId;
		readonly to: PersonId[];
		readonly title: string;
		readonly description: string;
		readonly inputMode?: "numeric";
		readonly expiresInMs?: number;
	},
	context: Context,
): Promise<SecretPromptOutcome> {
	return chord(async (ctx) => {
		const worker = ctx.principal;
		if (worker?.kind !== "worker") {
			throw forbidden("Only a session's worker can ask for a secret.");
		}
		const prompts = await ctx.get(SessionSecretPrompts, { session: worker.session });
		const { prompt } = await prompts.open({ ...args, expiresInMs: args.expiresInMs ?? 300_000 }, ctx);
		return prompts.wait({ prompt }, ctx);
	}, context);
}
