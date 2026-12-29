// Session and request destinations in the command palette, searchable by session name or machine.

import { PI_WORKSPACE, type SessionId, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import { SessionMention, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ChatBubbleIcon,
	ErrorLine,
	InboxIcon,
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
import { askOf, TimeAgo } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactElement, useCallback, useLayoutEffect, useMemo } from "react";
import { useInbox, useInboxPage, useWaitingRequests, waitingRequestsPending } from "./inbox-data.ts";
import { messages } from "./messages.ts";
import type { MarkedRow } from "./rail-data.tsx";
import { inboxDestination, requestPrompt } from "./rail-inbox.tsx";
import { hostOf, useAttentionSessions, useRecentSessions } from "./session-list-data.ts";
import { OpenSessionSplit } from "./session-splits.ts";

const INFO = ["info"] as const;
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

function Destinations({ root, query, action, report }: PaletteSourceProps & { readonly root: WorkspaceId }) {
	const links = useLinks();
	const { t } = useMessages(messages);
	const {
		matches: matchingRequests,
		pending: waitingPending,
		retry: retryWaiting,
		error: waitingError,
	} = usePaletteRequests(query);
	const { list: attention, pending: attentionPending, next: moreAttention } = useAttentionSessions(root);
	const { list: recent, pending: recentPending, next } = useRecentSessions(root, query !== "");
	const asked = attention.kind === "ready" ? attention.rows : EMPTY;
	const recentRows = recent.kind === "ready" ? recent.rows : EMPTY;
	const split = useMemo(() => action(OpenSessionSplit), [action]);
	const { needs, matches } = useMemo(() => {
		const inNeed = new Set(asked.map(({ row }) => row));
		return {
			needs: filterSessions(asked, query),
			matches:
				query === ""
					? recentRows.filter(({ row }) => !inNeed.has(row)).slice(0, RECENT)
					: filterSessions(recentRows, query).filter(({ row }) => !inNeed.has(row)),
		};
	}, [asked, recentRows, query]);
	const pending = recentPending || attentionPending || waitingPending;
	const attentionError = attention.kind === "unavailable" ? (attention.why ?? t("notAvailable")) : moreAttention.error;
	const failed = [waitingError, next.error, attentionError].some((error) => error !== undefined);
	const open = useCallback((id: SessionId) => links.open({ kind: "workspace", workspace: id }), [links]);
	const needsTitle = messages.message("needsYou");
	const sessionsTitle = messages.message(query === "" ? "recentSessions" : "sessionResults");
	const results = useMemo(() => {
		const urgent: PaletteMatch[] = needs.map((row) => ({
			key: row.row,
			title: messages.message("needsYou"),
			score: scoreSession(row, query),
			row: <SessionChoice row={row} attention key={row.row} open={open} split={split} />,
			withHint: (project) => (
				<SessionChoice row={row} attention key={row.row} open={open} project={project} split={split} />
			),
		}));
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
		const sessions: PaletteMatch[] = matches.map((row) => ({
			key: row.row,
			title: messages.message("sessionResults"),
			score: scoreSession(row, query),
			row: <SessionChoice row={row} key={row.row} open={open} recent={query === ""} split={split} />,
			withHint: (project) => <SessionChoice row={row} key={row.row} open={open} project={project} split={split} />,
		}));
		return { urgent, sessions, matches: query === "" ? undefined : [...urgent, ...sessions] };
	}, [needs, matchingRequests, matches, query, open, split, links, root]);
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
				<CommandGroup title={sessionsTitle}>{results.sessions.map(({ row }) => row)}</CommandGroup>
			) : null}
			<SearchRetry error={waitingError} label={t("inboxRetry")} retry={retryWaiting} />
			<SearchRetry {...next} />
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

/** The same search used by a pane header's explicit Split button. */
export function SplitPicker({
	root,
	except,
	open,
}: {
	readonly root: WorkspaceId;
	readonly except: SessionId;
	readonly open: (session: SessionId) => void;
}): ReactElement {
	const query = useCommandMenuQuery().trim();
	const { t } = useMessages(messages);
	const { list: recent, pending, next } = useRecentSessions(root, query !== "");
	const rows = useMemo(
		() =>
			recent.kind === "ready"
				? filterSessions(
						recent.rows.filter(({ row }) => row !== except),
						query,
					)
				: [],
		[recent, except, query],
	);
	const retry = next.error === undefined ? null : <SearchRetry {...next} />;
	return (
		<CommandGroup title={messages.message(query === "" ? "recentSessions" : "sessionResults")}>
			{rows.map((row) => (
				<SessionChoice row={row} key={row.row} open={open} />
			))}
			{retry}
			{retry === null && rows.length === 0 ? <p>{t(pending ? "loading" : "noSplitSessions")}</p> : null}
		</CommandGroup>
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

function SessionChoice({
	row,
	attention,
	open,
	project,
	recent = false,
	split,
}: {
	readonly row: MarkedRow;
	readonly attention?: true;
	readonly open: (session: SessionId) => void;
	readonly project?: string;
	readonly recent?: boolean;
	readonly split?: ((session: SessionId) => unknown) | undefined;
}) {
	const hint = [attention ? askOf(row) : undefined, project, hostOf(row.summary)].filter(Boolean).join(" · ");
	return (
		<CommandItem
			icon={attention ? InboxIcon : ChatBubbleIcon}
			itemId={row.row}
			title={row.name}
			hint={hint === "" ? undefined : hint}
			detail={recent ? <TimeAgo at={row.touchedAt} /> : undefined}
			onPick={() => open(sessionOf(row.row))}
			onSplit={
				split === undefined
					? undefined
					: () => {
							split(sessionOf(row.row));
						}
			}
		/>
	);
}

function filterSessions(rows: readonly MarkedRow[], query: string): readonly MarkedRow[] {
	if (query === "") {
		return rows;
	}
	return rows
		.map((row) => ({
			row,
			score: scoreSession(row, query),
		}))
		.filter(({ score }) => score > 0)
		.sort((a, b) => b.score - a.score)
		.map(({ row }) => row);
}

function scoreSession(row: MarkedRow, query: string): number {
	return Math.max(
		rankLabel(query, row.name),
		rankLabel(query, hostOf(row.summary) ?? ""),
		rankLabel(query, askOf(row) ?? ""),
	);
}
