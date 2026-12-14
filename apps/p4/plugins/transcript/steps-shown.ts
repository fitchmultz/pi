// Which runs the steps views of a session show, kept in a page slot per session: each steps view adds its own entry
// while it shows a run (by its `useId`, so two views of one session, in two areas or two frames, each keep theirs) and
// takes only its own away when it stops, also when a plugin reload unmounts it; each run's line reads whether a steps
// view shows its run, for its pressed look (Max's Ticker spec: "The line keeps its pressed background, so it is clear
// which run the view is about"), and re-renders only when that changes. Two views of one session showing different
// runs both mark their lines in each area: the slot knows views, not areas.

import type { SessionId } from "@earendil-works/p4/v1";
import type { ConversationKey } from "@earendil-works/p4/v1/harness";
import { slotOf, useHost, usePageSlot } from "@earendil-works/p4/v1/web";
import { useEffect, useId, useSyncExternalStore } from "react";
import { transcriptWeb } from "./web-plugin.ts";

/** A run a steps view shows: the view (its `useId`), the run's conversation and its resolved step's id (`stepId`). */
type ShownRun = { readonly viewer: string; readonly conversation: ConversationKey; readonly step: string };

/** None shown. */
const NONE: readonly ShownRun[] = [];

/** The runs each session's steps views show, by session. */
const StepsShown = transcriptWeb.pageSlot<readonly ShownRun[]>("steps-shown-runs", { initial: NONE });

/** Marks the run containing `step` of `conversation` shown by the calling steps view of `session` while it shows it. */
export function useShowRun(session: SessionId, conversation: ConversationKey, step: string | undefined): void {
	const viewer = useId();
	const [, set] = usePageSlot(StepsShown, session);
	// Its entry replaced in one set when it shows another run (the line it left and the line it shows render once each),
	// taken away when the view goes.
	useEffect(() => {
		set((before) => {
			const others = before.filter((each) => each.viewer !== viewer);
			return step === undefined ? others : [...others, { viewer, conversation, step }];
		});
	}, [set, viewer, conversation, step]);
	useEffect(() => () => set((before) => before.filter((each) => each.viewer !== viewer)), [set, viewer]);
}

/** Whether a steps view shows this call or a step on this line of the conversation. */
export function useRunShown(
	session: SessionId,
	conversation: ConversationKey,
	line: string | ((step: string) => boolean),
): boolean {
	const slot = slotOf(useHost(), StepsShown, session);
	return useSyncExternalStore(slot.subscribe, () =>
		slot
			.read()
			.some(
				(each) =>
					each.conversation === conversation && (typeof line === "string" ? each.step === line : line(each.step)),
			),
	);
}
