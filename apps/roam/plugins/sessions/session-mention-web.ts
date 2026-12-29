// Sessions on the page (target §18, "Mentions on the page"): a group of their own in the `@` list, the sessions right
// below the place a source looks in (`useSessionsHere`: a session's siblings, a place's own
// sessions, so a workspace chip lists that place's), named ones the person is present in, the composer's own session
// left out. Each is labelled by its name. A bare `@` lists them newest first; a typed query only those it matches by a
// word, a prefix or a substring (`rankLabel` 50 or more), never letters merely in order, the newest first among equal
// matches. Cmd+K searches the names, hosts and asks of all sessions the reader has a role in, on the server.

import {
	type EpochMs,
	type FacetSelf,
	PI_WORKSPACE,
	QUERY_MAX,
	type RolePlaceMatch,
	type RolePlaceRow,
	SearchRolePlaces,
	type SessionId,
	sessionOf,
} from "@earendil-works/pi-roam/v1";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import { ChatBubbleIcon, ForumIcon, useHeld } from "@earendil-works/pi-roam/v1/web";
import { mentionType, type SourceItem, type SourceProps } from "@earendil-works/pi-roam/v1/web/mentions";
import { createElement, useEffect, useState } from "react";
import { SessionMention, type SessionSubject, SessionWorkspace } from "./contract.ts";
import { messages } from "./messages.ts";
import { useSessionsHere } from "./sessions-here.ts";

/** Registers sessions on the page: a group of their own. */
export function sessionMentionPage(self: FacetSelf): void {
	mentionType(self, SessionMention, {
		title: messages.message("sessionsTitle"),
		icon: ChatBubbleIcon,
		source: SessionSource,
		open: ({ session }) => ({ kind: "target", target: { kind: "workspace", workspace: session } }),
		describe: () => messages.message("sessionMention"),
	});
}

/** Only opening a session searches across projects. Composer mentions stay scoped to the current place. */
export function SessionSource(props: SourceProps<SessionSubject>) {
	return createElement(props.purpose === "open" ? AllSessions : LocalSessions, props);
}

const SEARCH_PAUSE_MS = 150;
const MATCHES = ["matches"] as const;

/** A bounded search shared by Go to and Coding. Each hold asks for only the settled query. */
export function useSessionSearch(query: string, except?: SessionId) {
	const wanted = query.trim().slice(0, QUERY_MAX);
	const [settled, setSettled] = useState("");
	useEffect(() => {
		const timer = setTimeout(() => setSettled(wanted), SEARCH_PAUSE_MS);
		return () => clearTimeout(timer);
	}, [wanted]);
	return useHeld(
		SearchRolePlaces,
		wanted !== "" && wanted === settled
			? {
					under: PI_WORKSPACE,
					kind: SessionWorkspace.name,
					query: wanted,
					fields: "host,ask",
					except: except ?? PI_WORKSPACE,
				}
			: undefined,
		MATCHES,
	);
}

function AllSessions({ query, report }: SourceProps<SessionSubject>) {
	const found = useSessionSearch(query);
	const matches = found.kind === "ready" ? found.held.data.matches : undefined;
	useEffect(() => {
		// Report pending immediately so the other sources can show their answers while typing.
		if (query.trim() === "") return report({ query, items: [], done: true });
		if (found.kind === "loading") return report({ query, items: [], done: false });
		if (found.kind === "failed") return report({ query, items: [], done: true, error: found.error });
		const items = matches?.map(openableSession) ?? [];
		report({ query, items, done: true });
	}, [query, found, matches, report]);
	return null;
}

function openableSession({ place, score }: RolePlaceMatch, at: number): SourceItem<SessionSubject> {
	const session = sessionOf(place.workspace);
	const project = place.path.length > 2 ? place.path.at(-2)?.name : undefined;
	const hint = [project, place.terms?.host].filter(Boolean).join(" · ");
	return {
		key: session,
		subject: { session },
		label: place.name,
		icon: ForumIcon,
		...(hint === "" ? {} : { hint }),
		score: score - at / 1_000,
	};
}

function LocalSessions({ query, where, scope, report }: SourceProps<SessionSubject>) {
	const here = useSessionsHere(scope.workspace);
	useEffect(() => {
		switch (here.kind) {
			// Still loading: the list waits for it, so its group takes its place.
			case "loading":
				return report({ query, items: [], done: false });
			// The place or its list refused: nothing found.
			case "none":
				return report({ query, items: [], done: true });
			case "failed":
				return report({ query, items: [], done: true, error: here.error });
			case "ready":
				return report({ query, items: matchingSessions(here.rows, query, where.session), done: true });
		}
	}, [query, here, where.session, report]);
	return null;
}

type SessionName = {
	readonly session: SessionId;
	readonly name: string;
	readonly touchedAt: EpochMs;
	readonly path?: RolePlaceRow["path"];
};

/** The lowest score a typed query lists: a substring (`rankLabel`'s 50), a word or a prefix; not letters in order. */
const MATCH_MIN = 50;

/**
 * How many items a source reports at most: the mentions plugin's bound per source (its `topItems`, not in its
 * contract).
 */
const ITEMS_MAX = 20;

/**
 * The sessions of `rows` for `query`, `own` (the composer's session) left out: every one for a bare query, else those
 * it matches by a word, a prefix or a substring; the best first, the newest first among equal matches. At most 20.
 */
export function matchingSessions(
	rows: readonly SessionName[],
	query: string,
	own: SessionId | undefined,
): readonly SourceItem<SessionSubject>[] {
	const trimmed = query.trim();
	const bare = trimmed === "";
	const found: { readonly row: SessionName; readonly score: number }[] = [];
	for (const row of rows) {
		if (row.session === own) continue;
		const score = rankLabel(trimmed, row.name);
		if (bare || score >= MATCH_MIN) found.push({ row, score });
	}
	found.sort((a, b) => b.score - a.score || b.row.touchedAt - a.row.touchedAt);
	// Each score nudged below the one before it (by less than any two of `rankLabel`'s whole scores differ), so the
	// group, which orders equal scores by label, keeps this order.
	return found.slice(0, ITEMS_MAX).map(({ row: { session, name, path }, score }, at) => {
		// Paths run from Pi to the session. Only show the immediate parent when it isn't Pi.
		const hint = path && path.length > 2 ? path.at(-2)?.name : undefined;
		return {
			key: session,
			subject: { session },
			label: name,
			...(path && { icon: ForumIcon }),
			...(hint && { hint }),
			score: score - at / 1_000,
		};
	});
}
