// The person's search of session transcripts, and a session worker's search of its own conversations' history (the
// context tools' `search`). Raw index data is not part of this contract.

import type { EntryId } from "@earendil-works/pi-durable";
import {
	arr,
	bool,
	EpochMs,
	evolve,
	int,
	KindName,
	lit,
	method,
	obj,
	oneOf,
	opt,
	PersonId,
	QUERY_MAX,
	Server,
	SessionId,
	type Static,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { searchPlugin } from "./plugin.ts";

// The plugin's message catalog, for translations.
export { messages } from "./messages.ts";

/** Current session metadata, independent of the indexed text. */
export const SearchPlace = obj({
	title: str(),
	path: arr(obj({ workspace: WorkspaceId, kind: KindName, name: str() })),
	placement: obj({ kind: lit("live") }),
});

/** Current session metadata, with only permitted ancestor names in its path. */
export type SearchPlace = Static<typeof SearchPlace>;

/** The exact stored entry a match represents, plus its message time and snippet. */
export const MatchFields = {
	session: SessionId,
	conversation: ConversationKey,
	entry: int<EntryId>({ min: 1 }),
	role: oneOf("user", "assistant"),
	messageAt: EpochMs,
	snippet: str(),
};

const SearchHit = obj({ ...MatchFields, place: SearchPlace });

/** A result addresses the exact committed transcript entry. */
export type SearchHit = Static<typeof SearchHit>;

const SearchQuery = obj({ query: str({ max: QUERY_MAX }), limit: int({ min: 1, max: 100 }) });

/** The search terms and maximum number of accessible matches to return. */
export type SearchQuery = Static<typeof SearchQuery>;

/** Searches message text only, as the person holding this object, without reaching a worker. */
export const SessionSearch = searchPlugin.remote("sessions", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ person: PersonId }),
	methods: { search: method(SearchQuery, arr(SearchHit)) },
});

/** A Durable entry id of a conversation's history, as a history search takes and answers it. */
export const HistoryEntryId = int<EntryId>({ min: 1, max: Number.MAX_SAFE_INTEGER });

/**
 * A qualified entry id addressing a committed entry in another conversation or readable sibling session:
 * `<session>:<conversation>:<entry>`. Parsed from the right because `conversation` and `entry` are strictly digits.
 */
export const CrossSessionEntryId = str({ min: 5, max: 256, pattern: "^.+:[1-9][0-9]*:[1-9][0-9]*$" });

/** An entry reference accepted by history `read`: a local conversation entry id or a qualified cross-session id. */
export const HistoryItemId = union([HistoryEntryId, CrossSessionEntryId]);

/** An entry reference accepted by history `read` (see `HistoryItemId`). */
export type HistoryItemId = Static<typeof HistoryItemId>;

/** Formats a cross-session or cross-conversation entry reference for history search hits and reads. */
export function formatCrossSessionEntryId(session: SessionId, conversation: ConversationKey, entry: EntryId): string {
	return `${session}:${conversation}:${entry}`;
}

const CROSS_SESSION_ENTRY_PATTERN = /^(.+):([1-9][0-9]*):([1-9][0-9]*)$/;

/** Parses a qualified `<session>:<conversation>:<entry>` history reference; `undefined` if malformed or out of range. */
export function parseCrossSessionEntryId(
	id: string,
): { readonly session: SessionId; readonly conversation: ConversationKey; readonly entry: EntryId } | undefined {
	const match = CROSS_SESSION_ENTRY_PATTERN.exec(id);
	if (match === null) return undefined;
	const [, session, conversation, entryText] = match;
	if (session === undefined || conversation === undefined || entryText === undefined || conversation.length > 20) {
		return undefined;
	}
	const entry = Number(entryText);
	if (!Number.isSafeInteger(entry) || entry < 1) return undefined;
	return {
		session: session as SessionId,
		conversation: conversation as ConversationKey,
		entry: entry as EntryId,
	};
}

/** The roles a history search or read can return. */
export const HistoryRole = oneOf("user", "assistant", "toolResult");

/** The role of a history entry (see `HistoryRole`). */
export type HistoryRole = Static<typeof HistoryRole>;

const HistoryQueryFieldsV1 = {
	query: str({ min: 1, max: 500 }),
	before: opt(HistoryEntryId),
	conversation: ConversationKey,
	limit: int({ min: 1, max: 20 }),
};

/**
 * The fields of one worker's history search: every term of `query` required, only entries below `before` (none: all;
 * rejected with `all: true`), at most `limit` hits, optionally including tool call arguments and tool results
 * (`includeToolResults`), and optionally across all conversations and caller-readable sibling sessions in the same
 * workspace (`all`). The server attaches the worker's session.
 */
export const HistoryQueryFields = {
	...HistoryQueryFieldsV1,
	includeToolResults: opt(bool()),
	all: opt(bool()),
};

/** A history search (see `HistoryQueryFields`). */
export const HistoryQuery = obj(HistoryQueryFields);

/** A history search (see `HistoryQuery`). */
export type HistoryQuery = Static<typeof HistoryQuery>;

const HistoryHitV1 = obj({ entry: HistoryEntryId, role: oneOf("user", "assistant"), snippet: str() });

/**
 * One hit of a history search: the entry, who spoke (or `toolResult`), a bounded quote near the match, and for
 * `all: true` searches the session, conversation, and live session title.
 */
export const HistoryHit = obj({
	entry: HistoryEntryId,
	role: HistoryRole,
	snippet: str(),
	session: opt(SessionId),
	conversation: opt(ConversationKey),
	sessionTitle: opt(str()),
});

const HistoryMatchesV1 = obj({
	hits: arr(HistoryHitV1, { max: 20 }),
	more: bool(),
	indexedThrough: int<EntryId | 0>({ min: 0 }),
});

/**
 * A history search's hits, best first; whether more matched past the limit; and how far the index scanned the
 * conversation (`indexedThrough`: an entry id, 0 for none), so the caller tells "no match" from "not indexed yet".
 */
export const HistoryMatches = obj({
	hits: arr(HistoryHit, { max: 20 }),
	more: bool(),
	indexedThrough: int<EntryId | 0>({ min: 0 }),
});

/** A history search's answer (see `HistoryMatches`). */
export type HistoryMatches = Static<typeof HistoryMatches>;

/** One `(session, conversation, entry)` target requested in a cross-session history read. */
export const HistoryReadItem = obj({
	session: SessionId,
	conversation: ConversationKey,
	entry: HistoryEntryId,
});

/** One target of a cross-session history read (see `HistoryReadItem`). */
export type HistoryReadItem = Static<typeof HistoryReadItem>;

/** Default maximum quoted characters returned by a single cross-session history read. */
export const HISTORY_READ_BUDGET = 50_000;

/** Requests indexed entries from other conversations or readable sibling sessions in the same workspace. */
export const HistoryReadQuery = obj({
	items: arr(HistoryReadItem, { min: 1, max: 20 }),
	around: opt(int({ min: 0, max: 5 })),
	includeToolResults: opt(bool()),
	budget: opt(int({ min: 1, max: HISTORY_READ_BUDGET })),
});

/** A cross-session history read request (see `HistoryReadQuery`). */
export type HistoryReadQuery = Static<typeof HistoryReadQuery>;

/** One indexed entry returned by a cross-session history read. */
export const HistoryReadEntry = obj({
	session: SessionId,
	sessionTitle: str(),
	conversation: ConversationKey,
	entry: HistoryEntryId,
	role: HistoryRole,
	text: str(),
});

/** One indexed entry from a cross-session history read (see `HistoryReadEntry`). */
export type HistoryReadEntry = Static<typeof HistoryReadEntry>;

/** The entries readable by the caller and any requested items that were absent or not accessible. */
export const HistoryReadResult = obj({
	entries: arr(HistoryReadEntry),
	missing: arr(HistoryReadItem),
	truncated: opt(bool()),
});

/** A cross-session history read answer (see `HistoryReadResult`). */
export type HistoryReadResult = Static<typeof HistoryReadResult>;

const SearchHistoryV1 = searchPlugin.remote("history", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	methods: { search: method(obj(HistoryQueryFieldsV1), HistoryMatchesV1) },
});

/**
 * A session worker's search and cross-session read of indexed history (version 2 adds `includeToolResults`,
 * `all: true` across caller-readable sibling sessions in the same workspace, and `read` for matched cross-session
 * entry ids; only a worker may hold it).
 */
export const SearchHistory = evolve(SearchHistoryV1, (edit) =>
	edit.method("search", HistoryQuery, HistoryMatches).addMethod("read", HistoryReadQuery, HistoryReadResult),
);
