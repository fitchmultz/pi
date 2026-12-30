// Session and request destinations in the command palette, searchable by session name or machine.

import {
	type ArchivedRow,
	type EpochMs,
	PI_WORKSPACE,
	type RolePlaceMatch,
	type SessionId,
	sessionOf,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import { SessionMention, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	AddIcon,
	ChatBubbleIcon,
	ErrorLine,
	InboxIcon,
	UnarchiveIcon,
	useAction,
	useArchived,
	useLinks,
	useMe,
	useMessages,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import {
	CommandGroup,
	CommandItem,
	type PaletteMatch,
	type PaletteSourceProps,
	useCommandMenuQuery,
} from "@earendil-works/pi-roam/v1/web/commands";
import { askOf, TimeAgo, useSessionSearch } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactElement, useCallback, useLayoutEffect, useMemo } from "react";
import { useInbox, useInboxPage, useWaitingRequests, waitingRequestsPending } from "./inbox-data.ts";
import { messages } from "./messages.ts";
import { APP_SCREEN, type MarkedRow } from "./rail-data.tsx";
import { inboxDestination, requestPrompt } from "./rail-inbox.tsx";
import { hostOf, useAttentionSessions, useRecentSessions } from "./session-list-data.ts";
import { OpenSessionSplit } from "./session-splits.ts";

const INFO = ["info"] as const;
const NO_READ = [] as const;
const RECENT = 8;
const EMPTY: readonly MarkedRow[] = [];

const SESSION_PALETTE = {
	enriches: SessionMention.name,
	actionsFor: SessionWorkspace.name,
};

export function SessionPalette(props: PaletteSourceProps): ReactElement | null {
	const pi = useWorkspace(PI_WORKSPACE, INFO);
	const { report } = props;
	useLayoutEffect(() => {
		if (pi.kind !== "ready") {
			report({ ...SESSION_PALETTE, pending: pi.kind === "loading" });
		}
	}, [pi.kind, report]);
	return pi.kind === "ready" ? <Destinations {...props} root={pi.held.data.info.workspace} /> : null;
}

function Destinations({
	root,
	query,
	focusedWorkspace,
	action,
	report,
}: PaletteSourceProps & { readonly root: WorkspaceId }) {
	const links = useLinks();
	const { t } = useMessages(messages);
	const {
		matches: matchingRequests,
		pending: waitingPending,
		retry: retryWaiting,
		error: waitingError,
	} = usePaletteRequests(query);
	const { list: attention, pending: attentionPending, next: moreAttention } = useAttentionSessions(root);
	const { list: recent, pending: recentPending, next } = useRecentSessions(root);
	const search = useSessionSearch(query);
	const matches = search.kind === "ready" ? search.held.data.matches : undefined;
	const asked = attention.kind === "ready" ? attention.rows : EMPTY;
	const recentRows = recent.kind === "ready" ? recent.rows : EMPTY;
	const split = useMemo(() => action(OpenSessionSplit), [action]);
	const pending = waitingPending || (query === "" ? recentPending || attentionPending : search.kind === "loading");
	const attentionError = attention.kind === "unavailable" ? (attention.why ?? t("notAvailable")) : moreAttention.error;
	const failed = [waitingError, query === "" ? next.error : undefined, attentionError].some(
		(error) => error !== undefined,
	);
	const open = useCallback((id: SessionId) => links.open({ kind: "workspace", workspace: id }), [links]);
	const needsTitle = messages.message("needsYou");
	const recentTitle = messages.message("recentSessions");
	const results = useMemo(() => {
		const urgent: PaletteMatch[] = [];
		const sessions: PaletteMatch[] = [];
		const addSession = (choice: Choice, score: number) => {
			const { session } = choice;
			const group = choice.attention ? urgent : sessions;
			group.push({
				key: session,
				title: messages.message(choice.attention ? "needsYou" : "sessionResults"),
				score,
				row: (
					<SessionChoice
						choice={choice}
						key={session}
						open={open}
						split={session === focusedWorkspace ? undefined : split}
					/>
				),
			});
		};
		if (query === "") {
			const inNeed = new Set(asked.map(({ row }) => row));
			for (const row of asked) {
				addSession(listedSession(row, true), 1);
			}
			for (const row of recentRows.filter((each) => !inNeed.has(each.row)).slice(0, RECENT)) {
				addSession(listedSession(row, false, row.touchedAt), 1);
			}
		} else {
			for (const [at, { place, score }] of (matches ?? []).entries()) {
				addSession(matchedSession(place), score - at / 1_000);
			}
		}
		for (const request of matchingRequests) {
			const prompt = requestPrompt(request);
			urgent.push({
				key: request.request,
				title: messages.message("needsYou"),
				score: rankLabel(query, `${prompt} ${request.asker} ${request.place}`),
				row: (
					<CommandItem
						icon={InboxIcon}
						itemId={request.request}
						key={request.request}
						title={prompt === "" ? request.asker : prompt}
						hint={request.place}
						detail={<TimeAgo at={request.raisedAt} />}
						onPick={() => links.open({ kind: "workspace", workspace: root }, inboxDestination(request.request))}
					/>
				),
			});
		}
		return { urgent, sessions, matches: query === "" ? undefined : [...urgent, ...sessions] };
	}, [asked, recentRows, focusedWorkspace, matchingRequests, matches, query, open, split, links, root]);
	useLayoutEffect(
		() => report({ ...SESSION_PALETTE, matches: results.matches, pending, failed }),
		[report, results.matches, pending, failed],
	);
	return (
		<>
			{query === "" && results.urgent.length > 0 ? (
				<CommandGroup title={needsTitle}>{results.urgent.map(({ row }) => row)}</CommandGroup>
			) : null}
			{query === "" && results.sessions.length > 0 ? (
				<CommandGroup title={recentTitle}>{results.sessions.map(({ row }) => row)}</CommandGroup>
			) : null}
			<SearchRetry error={waitingError} label={t("inboxRetry")} retry={retryWaiting} />
			{query === "" ? <SearchRetry {...next} /> : null}
			<SearchRetry error={attentionError} retry={moreAttention.retry} />
		</>
	);
}

function usePaletteRequests(query: string) {
	const { t } = useMessages(messages);
	const me = useMe();
	const person = me?.kind === "person" ? me.person : undefined;
	const inbox = useInbox(person, false);
	const waiting = useInboxPage(
		inbox.load,
		"waiting",
		inbox.hold.kind === "ready" && inbox.connected ? "waiting" : undefined,
	);
	const requests = useWaitingRequests(waiting, inbox, true);
	const matches = useMemo(
		() =>
			query === ""
				? requests
				: requests.filter(
						(request) => rankLabel(query, `${requestPrompt(request)} ${request.asker} ${request.place}`) > 0,
					),
		[query, requests],
	);
	const retry = inbox.hold.kind === "failed" ? inbox.retake : waiting.retry;
	const error = retry === undefined ? undefined : t("inboxLoadFailed");
	const unavailable = person !== undefined && (!inbox.connected || inbox.hold.kind === "unavailable");
	return {
		matches,
		pending: waitingRequestsPending(inbox, waiting),
		retry: unavailable ? undefined : retry,
		error: unavailable ? t("inboxUnavailable") : error,
	};
}

/** Resolves active split choices for `SplitPicker` from recents or live search. */
function useSplitCandidates(root: WorkspaceId, except: SessionId, query: string) {
	const { list: recent, pending: recentPending, next } = useRecentSessions(root);
	const search = useSessionSearch(query, except);
	if (query === "") {
		const recentRows = recent.kind === "ready" ? recent.rows : EMPTY;
		return {
			rows: recentRows.filter(({ row }) => row !== except).map((row) => listedSession(row, false)),
			pending: recentPending,
			error: next.error,
			retry: next.retry,
		};
	}
	const matches = search.kind === "ready" ? search.held.data.matches : [];
	return {
		rows: matches.map(({ place }) => matchedSession(place)),
		pending: search.kind === "loading",
		error: search.kind === "failed" ? search.error : undefined,
		retry: undefined,
	};
}

/** The same search used by a pane header's explicit Split button, with New session and Archive fallback. */
export function SplitPicker({
	root,
	except,
	open,
	onNewSession,
}: {
	readonly root: WorkspaceId;
	readonly except: SessionId;
	readonly open: (session: SessionId) => void;
	readonly onNewSession?: () => void;
}): ReactElement {
	const query = useCommandMenuQuery().trim();
	const { t } = useMessages(messages);
	const { rows, pending, error, retry } = useSplitCandidates(root, except, query);
	const newLabel = t("newSession");
	const showNew = onNewSession !== undefined && (query === "" || rankLabel(query, newLabel) > 0);
	const showArchiveFallback = error === undefined && rows.length === 0 && !pending;
	return (
		<>
			<CommandGroup title={messages.message(query === "" ? "recentSessions" : "sessionResults")}>
				{rows.map((choice) => (
					<SessionChoice choice={choice} key={choice.session} open={open} />
				))}
				{showNew ? (
					<CommandItem
						icon={AddIcon}
						itemId="pi.coding.split-new-session"
						title={newLabel}
						onPick={onNewSession}
					/>
				) : null}
				<SearchRetry error={error} retry={retry} />
				{error === undefined && rows.length === 0 && !showNew ? (
					<p>{t(pending ? "loading" : "noSplitSessions")}</p>
				) : null}
			</CommandGroup>
			{showArchiveFallback ? <ArchivedSplitFallback open={open} query={query} root={root} /> : null}
		</>
	);
}

/** Restorable archived sessions offered in Split when no other active sessions match. */
function ArchivedSplitFallback({
	root,
	query,
	open,
}: {
	readonly root: WorkspaceId;
	readonly query: string;
	readonly open: (session: SessionId) => void;
}): ReactElement | null {
	const archived = useArchived(root, APP_SCREEN);
	if (archived.kind !== "ready") {
		return null;
	}
	const rows = archived.rows.filter(
		(row) => row.kind === SessionWorkspace.name && (query === "" || rankLabel(query, row.name) > 0),
	);
	if (rows.length === 0) {
		return null;
	}
	return (
		<CommandGroup title={messages.message("archive")}>
			{rows.map((row) => (
				<ArchivedSplitChoice key={row.workspace} open={open} row={row} />
			))}
		</CommandGroup>
	);
}

/** Restores an archived session (where its parent grants Move) and opens it straight into a split pane. */
function ArchivedSplitChoice({
	row,
	open,
}: {
	readonly row: ArchivedRow;
	readonly open: (session: SessionId) => void;
}): ReactElement | null {
	const { t } = useMessages(messages);
	const parent = useWorkspace(row.parent, NO_READ);
	const held = parent.kind === "ready" ? parent.held : undefined;
	const move = held?.can.move;
	const action = useAction(held);
	if (move === undefined) {
		return null;
	}
	return (
		<CommandItem
			icon={UnarchiveIcon}
			itemId={`archived:${row.workspace}`}
			title={row.name}
			hint={t("restore")}
			detail={<TimeAgo at={row.archivedAt} />}
			onPick={() => {
				action
					.run(async (ctx) => {
						await move.archiveWorkspace({ workspace: row.workspace, archived: false }, ctx);
						open(sessionOf(row.workspace));
					})
					.catch(() => undefined);
			}}
		/>
	);
}

function SearchRetry({
	error,
	label,
	retry,
}: {
	readonly error: string | undefined;
	readonly label?: string;
	readonly retry: (() => void) | undefined;
}) {
	const { t } = useMessages(messages);
	return error === undefined ? null : (
		<>
			<ErrorLine text={error} />
			{retry === undefined ? null : <CommandItem title={label ?? t("retrySearch")} onContinue={retry} />}
		</>
	);
}

type Choice = {
	readonly session: SessionId;
	readonly name: string;
	readonly attention: boolean;
	readonly hint: string;
	readonly recent?: EpochMs | undefined;
};

function listedSession(row: MarkedRow, attention: boolean, recent?: EpochMs): Choice {
	return {
		session: sessionOf(row.row),
		name: row.name,
		attention,
		hint: [attention ? askOf(row) : undefined, hostOf(row.summary)].filter(Boolean).join(" · "),
		recent,
	};
}

function matchedSession(place: RolePlaceMatch["place"]): Choice {
	const attention = place.activity?.attention === "needs-you";
	const project = place.path.length > 2 ? place.path.at(-2)?.name : undefined;
	return {
		session: sessionOf(place.workspace),
		name: place.name,
		attention,
		hint: [attention ? place.terms?.ask : undefined, project, place.terms?.host].filter(Boolean).join(" · "),
	};
}

function SessionChoice({
	choice,
	open,
	split,
}: {
	readonly choice: Choice;
	readonly open: (session: SessionId) => void;
	readonly split?: ((session: SessionId) => unknown) | undefined;
}) {
	const { session, name, hint, attention, recent } = choice;
	return (
		<CommandItem
			icon={attention ? InboxIcon : ChatBubbleIcon}
			itemId={session}
			title={name}
			hint={hint === "" ? undefined : hint}
			detail={recent === undefined ? undefined : <TimeAgo at={recent} />}
			onPick={() => open(session)}
			onSplit={
				split === undefined
					? undefined
					: () => {
							split(session);
						}
			}
		/>
	);
}
