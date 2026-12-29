// The coding plugin's look for session rows in the rail (its `CodingRailRows` entry, target §20).

import { sessionOf, Workspace } from "@earendil-works/pi-roam/v1";
import {
	AgentConversation,
	ROOT_MAIN,
	type SessionSummary,
	messages as sessionsMessages,
} from "@earendil-works/pi-roam/v1/sessions";
import { type PreHold, useMessages } from "@earendil-works/pi-roam/v1/web";
import { askOf, markOf, reasonOf, TimeAgo, useFailureWords } from "@earendil-works/pi-roam/v1/web/sessions";
import { preHoldSessionComposer } from "@earendil-works/pi-roam/v1/web/transcript";
import type { RailRow } from "./contract.web.ts";
import { messages } from "./messages.ts";
import styles from "./rail.module.css";
import { requestPrompt, useRequestAt } from "./rail-inbox.tsx";
import { SessionStatusMark } from "./session-status.tsx";

/**
 * A session's status, with a pending request visible only to the person it was projected for.
 */
export function useRowActivity(row: RailRow) {
	const presence = row.kind === "workspace" && row.presence.kind === "present" ? row.presence : undefined;
	const request = useRequestAt(row.kind === "workspace" ? row.workspace : undefined);
	const mark = presence === undefined ? "idle" : markOf(presence);
	const status = request !== undefined && mark !== "failed" ? "needs-you" : mark;
	const ask = (presence === undefined ? undefined : askOf(presence)) ?? (request && requestPrompt(request));
	return { presence, status, ask };
}

/** A session row's fixed status slot at its leading edge. */
export function SessionRowMark({ row }: { readonly row: RailRow }) {
	const { presence, status } = useRowActivity(row);
	return <SessionStatusMark reason={presence === undefined ? undefined : reasonOf(presence)} status={status} />;
}

/** A session row's line: how long ago it was last active, current to the minute (none before any activity). */
export function SessionTime({ row }: { readonly row: RailRow }) {
	const { t } = useMessages(messages);
	const { presence, status } = useRowActivity(row);
	if (presence === undefined) return null;
	const jobs = presence.summary?.backgroundJobs;
	return (
		<>
			{status === "idle" ? (
				<TimeAgo at={presence.touchedAt} className={styles.sessionTime} data-coding-session-time="" />
			) : null}
			{typeof jobs === "number" ? (
				<span data-coding-background-jobs={jobs}>{t("backgroundCount", jobs)}</span>
			) : null}
		</>
	);
}

/**
 * A failed row's failure in its mark's words ("Failed: <reason>"), for its menu's note and its link's description: on a
 * desktop ⋯ takes the mark's place while the row is hovered, so the mark's tooltip is out of a pointer's reach there.
 * `null` for a row that didn't fail.
 */
export function useFailure(row: RailRow): string | null {
	const { t } = useMessages(sessionsMessages);
	const failed = row.kind === "workspace" && row.presence.kind === "present" && markOf(row.presence) === "failed";
	const reason = failed ? reasonOf(row.presence) : undefined;
	const why = useFailureWords(reason === undefined ? undefined : { reason }) ?? reason;
	if (!failed) return null;
	return why === undefined ? t("markFailed") : t("markFailedWhy", why);
}

/**
 * What a press on a session row holds ahead of the session's screen: its workspace with its row facts (where the frame
 * reads its main conversation, `useMainConversation`), that conversation (the transcript's and the composer's feed) and
 * what the composer reads first (`preHoldSessionComposer`), so they answer while the page still locates the address.
 * Its main conversation is the row's summary's, as the frame's.
 */
export function preholdSession(row: RailRow, preHold: PreHold): void {
	if (row.kind !== "workspace" || row.presence.kind !== "present") return;
	// Cast: the things layer checks a session's summary against its kind's in use, `SessionSummary`.
	const main = (row.presence.summary as SessionSummary | null)?.main ?? ROOT_MAIN;
	const session = sessionOf(row.workspace);
	preHold(Workspace, { workspace: row.workspace }, ROW_FACTS);
	preHold(AgentConversation, { session, conversation: main }, NO_READ);
	preHoldSessionComposer(preHold, session, main);
}

/** What the frame reads of the session's workspace for its main conversation: its row facts. */
const ROW_FACTS = ["activity"] as const;

/** The conversation's feed, held reading no member (as the transcript and the composer hold it). */
const NO_READ = [] as const;
