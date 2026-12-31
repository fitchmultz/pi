// Connects the /fork command to branch creation and selection in the shared session.

import type { EntryId } from "@earendil-works/pi-durable";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type AgentConversation,
	type AgentKind,
	FORK_COMMAND,
	type SendPart,
} from "@earendil-works/pi-roam/v1/sessions";
import { type Access, type Result, useAction } from "@earendil-works/pi-roam/v1/web";
import { useMemo } from "react";
import { saidText } from "./chips.tsx";

export function forkAsked(parts: readonly SendPart[]): boolean {
	return saidText(parts).trimEnd() === `/${FORK_COMMAND}`;
}

export type BranchFeed = Access<typeof AgentConversation, "configure">;
type Configure = Access<typeof AgentKind.contract, "configure">;
type BranchActions = {
	readonly select: (conversation: ConversationKey) => Promise<Result<null>>;
	readonly fork: (at?: EntryId) => Promise<Result<null>>;
};

/** Keep both holds alive while the worker creates the branch and the server publishes it as main. */
export function useBranchActions(
	feed: BranchFeed | undefined,
	configure: Configure | undefined,
): { readonly pending: boolean; readonly actions: BranchActions | undefined } {
	const creating = useAction(feed);
	const choosing = useAction(configure);
	return {
		pending: creating.pending,
		actions: useMemo(() => {
			if (feed === undefined || configure === undefined) {
				return;
			}
			return {
				select: (conversation: ConversationKey) =>
					choosing.overlap((ctx) => configure.setMain({ conversation }, ctx)),
				fork: async (at?: EntryId) => {
					const result = await creating.run(() =>
						choosing.overlap(async (ctx) => {
							const conversation = await feed.fork(at === undefined ? {} : { at }, ctx);
							return configure.setMain({ conversation }, ctx);
						}),
					);
					return result.kind === "done" ? result.value : result;
				},
			};
		}, [feed, configure, creating, choosing]),
	};
}
