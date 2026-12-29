// The standalone SQLite index and its acknowledged cursors for each session's conversations.

import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EntryId } from "@earendil-works/pi-durable";
import { invalid, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { HistoryMatches, HistoryReadItem, HistoryReadQuery, HistoryRole } from "./contract.ts";
import { historyMatch } from "./history-query.ts";
import { GAP_TOKEN, messageMatch, splitCjk, TOKEN_BREAK, unsplitCjk } from "./message-query.ts";
import type {
	Batch,
	Candidate,
	HistoryAcrossMatches,
	HistoryAcrossQuery,
	HistoryQuery,
	HistorySessionQuery,
	HistoryStoredEntry,
	HistoryStoredRead,
	MatchQuery,
	Trim,
	VisibleMatchQuery,
} from "./own.server.ts";
import type { Bookmark } from "./own.ts";

type OpenPhase = "startup" | "running";

/** One connection, owned by the server's SearchIndex. Only startup may replace the file. */
export class SearchDatabase {
	readonly #database: DatabaseSync;
	readonly #generation = randomUUID();
	// Only repaired conversations need a different fence. Reopening the connection fences all conversations.
	readonly #repaired = new Map<SessionId, Map<ConversationKey, string>>();

	constructor(path: string, phase: OpenPhase) {
		this.#database = openDatabase(path, phase);
	}

	/** The last scanned entry in this conversation. Null means the whole session was deleted. */
	bookmark(session: SessionId, conversation: ConversationKey): Bookmark | null {
		const row = this.#database
			.prepare(`SELECT coalesce((SELECT through FROM cursors WHERE session = ? AND conversation = ?), 0) AS through
				WHERE NOT EXISTS (SELECT 1 FROM deleted_sessions WHERE session = ?)`)
			.get(session, conversation, session);
		if (row === undefined) return null;
		// The cursor is zero until the batch's schema-checked entry bound is written.
		return {
			generation: this.#repaired.get(session)?.get(conversation) ?? this.#generation,
			through: row.through as Bookmark["through"],
		};
	}

	/** Commits a scanned range once. A replay or a gap answers with the cursor already stored. */
	index({ session, conversation, generation, after, through, messages, toolMessages = [] }: Batch): Bookmark | null {
		const current = this.bookmark(session, conversation);
		if (current === null || generation !== current.generation) return null;
		// The batch schema checks its fields, not the relationship between their entry bounds.
		if (
			through < after ||
			messages.some(({ entry }) => entry <= after || entry > through) ||
			toolMessages.some(({ entry }) => entry <= after || entry > through)
		) {
			throw invalid("args", "search: messages must be within the indexed range");
		}
		if (after > current.through || through <= current.through) return current;
		const db = this.#database;
		write(db, () => {
			const insert = db.prepare(
				"INSERT INTO messages (session, conversation, entry, role, messageAt, text) VALUES (?, ?, ?, ?, ?, ?)",
			);
			for (const { entry, role, messageAt, text } of messages) {
				if (entry > current.through) insert.run(session, conversation, entry, role, messageAt, splitCjk(text));
			}
			if (toolMessages.length > 0) {
				const insertTool = db.prepare(
					"INSERT INTO tool_messages (session, conversation, entry, role, messageAt, text) VALUES (?, ?, ?, ?, ?, ?)",
				);
				for (const { entry, role, messageAt, text } of toolMessages) {
					if (entry > current.through) {
						insertTool.run(session, conversation, entry, role, messageAt, splitCjk(text));
					}
				}
			}
			db.prepare(`INSERT INTO cursors (session, conversation, through) VALUES (?, ?, ?)
				ON CONFLICT(session, conversation) DO UPDATE SET through = excluded.through`).run(
				session,
				conversation,
				through,
			);
		});
		return { generation, through };
	}

	/** Discards a lost transcript tail, but only from the same bookmark the worker compared. */
	trim({ session, conversation, bookmark, through }: Trim): Bookmark | null {
		const current = this.bookmark(session, conversation);
		if (current === null || current.generation !== bookmark.generation || current.through !== bookmark.through) {
			return null;
		}
		if (through >= current.through) throw invalid("args", "search: the trim must move the bookmark back");
		const generation = randomUUID();
		const db = this.#database;
		write(db, () => {
			db.prepare("DELETE FROM messages WHERE session = ? AND conversation = ? AND entry > ?").run(
				session,
				conversation,
				through,
			);
			db.prepare("DELETE FROM tool_messages WHERE session = ? AND conversation = ? AND entry > ?").run(
				session,
				conversation,
				through,
			);
			db.prepare("UPDATE cursors SET through = ? WHERE session = ? AND conversation = ?").run(
				through,
				session,
				conversation,
			);
		});
		const repaired = this.#repaired.get(session) ?? new Map<ConversationKey, string>();
		repaired.set(conversation, generation);
		this.#repaired.set(session, repaired);
		return { generation, through };
	}

	/** Reads ranked candidates, with the newest messages first among equal scores. */
	matches({ query, offset, limit }: MatchQuery): Candidate[] {
		const match = messageMatch(query);
		if (match === undefined) return [];
		const rows = this.#database
			.prepare(candidateQuery("", "LIMIT ? OFFSET ?"))
			.all({ marker: randomUUID() }, match, limit, offset);
		// The private, versioned schema only accepts the strict message columns written by index(); SQLite adds the snippet.
		return rows as unknown as Candidate[];
	}

	/** Finds each matching session once. No ranks or message text cross back into the server here. */
	matchingSessions(query: string): SessionId[] {
		const match = messageMatch(query);
		if (match === undefined) return [];
		const rows = this.#database.prepare(`SELECT DISTINCT m.session ${MATCH_FILTER}`).all(match);
		// The private schema accepts only session ids from schema-checked message batches.
		return rows.map(({ session }) => session as SessionId);
	}

	/** Ranks the current matches in authorized sessions, so a denied hit never takes a spot in the result. */
	visibleMatches({ query, sessions, limit }: VisibleMatchQuery): Candidate[] {
		const match = messageMatch(query);
		if (match === undefined || sessions.length === 0) return [];
		const rows = this.#database
			.prepare(candidateQuery("AND m.session IN (SELECT value FROM json_each(?))", "LIMIT ?"))
			.all({ marker: randomUUID() }, match, JSON.stringify(sessions), limit);
		// As in matches(), all columns come from the strict schema plus SQLite's snippet.
		return rows as unknown as Candidate[];
	}

	/** Ranks only hits of the calling conversation below its exclusive bound, then applies the limit. */
	history({ session, conversation, query, before, limit, includeToolResults = false }: HistoryQuery): HistoryMatches {
		const indexedThrough = this.bookmark(session, conversation)?.through ?? 0;
		const match = historyMatch(query);
		if (match === undefined) return { hits: [], more: false, indexedThrough };
		const bound = before ?? Number.MAX_SAFE_INTEGER;
		const rows = includeToolResults
			? this.#database
					.prepare(`WITH combined AS (
						SELECT m.entry AS entry, m.role AS role, ${MATCH_SNIPPET}, message_search.rank AS score, 0 AS source
						${MATCH_FILTER}
						AND m.session = ? AND m.conversation = ? AND m.entry < ?
						UNION ALL
						SELECT t.entry AS entry, t.role AS role, ${TOOL_MATCH_SNIPPET}, tool_search.rank AS score, 1 AS source
						${TOOL_MATCH_FILTER}
						AND t.session = ? AND t.conversation = ? AND t.entry < ?
					),
					dedup AS (
						SELECT entry, role, snippet, score,
							row_number() OVER (PARTITION BY entry ORDER BY score, source) AS rn
						FROM combined
					)
					SELECT entry, role, snippet
					FROM dedup
					WHERE rn = 1
					ORDER BY score, entry DESC
					LIMIT ?`)
					.all(match, session, conversation, bound, match, session, conversation, bound, limit + 1)
			: this.#database
					.prepare(`SELECT m.entry, m.role, ${MATCH_SNIPPET} ${MATCH_FILTER}
						AND m.session = ? AND m.conversation = ? AND m.entry < ?
						ORDER BY rank, m.entry DESC LIMIT ?`)
					.all(match, session, conversation, bound, limit + 1);
		// These columns come from the strict messages/tool_messages tables and the bounded SQLite snippet.
		const hits = rows.slice(0, limit) as unknown as HistoryMatches["hits"];
		return { hits, more: rows.length > limit, indexedThrough };
	}

	/** Finds each session with history matches (optionally including tool call arguments and results). */
	matchingHistorySessions({ query, includeToolResults = false }: HistorySessionQuery): SessionId[] {
		const match = historyMatch(query);
		if (match === undefined) return [];
		const rows = includeToolResults
			? this.#database
					.prepare(`SELECT DISTINCT session FROM (
						SELECT m.session AS session ${MATCH_FILTER}
						UNION ALL
						SELECT t.session AS session ${TOOL_MATCH_FILTER}
					)`)
					.all(match, match)
			: this.#database.prepare(`SELECT DISTINCT m.session ${MATCH_FILTER}`).all(match);
		return rows.map(({ session }) => session as SessionId);
	}

	/** Ranks history matches restricted strictly to authorized sessions. */
	historyAcross({ sessions, query, limit, includeToolResults = false }: HistoryAcrossQuery): HistoryAcrossMatches {
		const match = historyMatch(query);
		if (match === undefined || sessions.length === 0) return { hits: [], more: false };
		const sessionJson = JSON.stringify(sessions);
		const rows = includeToolResults
			? this.#database
					.prepare(`WITH combined AS (
						SELECT m.session AS session, m.conversation AS conversation, m.entry AS entry, m.role AS role,
							m.messageAt AS messageAt, ${MATCH_SNIPPET}, message_search.rank AS score, 0 AS source
						${MATCH_FILTER}
						AND m.session IN (SELECT value FROM json_each(?))
						UNION ALL
						SELECT t.session AS session, t.conversation AS conversation, t.entry AS entry, t.role AS role,
							t.messageAt AS messageAt, ${TOOL_MATCH_SNIPPET}, tool_search.rank AS score, 1 AS source
						${TOOL_MATCH_FILTER}
						AND t.session IN (SELECT value FROM json_each(?))
					),
					dedup AS (
						SELECT session, conversation, entry, role, messageAt, snippet, score,
							row_number() OVER (PARTITION BY session, entry ORDER BY score, source) AS rn
						FROM combined
					)
					SELECT session, conversation, entry, role, snippet
					FROM dedup
					WHERE rn = 1
					ORDER BY score, messageAt DESC, session, entry DESC
					LIMIT ?`)
					.all(match, sessionJson, match, sessionJson, limit + 1)
			: this.#database
					.prepare(`SELECT m.session, m.conversation, m.entry, m.role, ${MATCH_SNIPPET} ${MATCH_FILTER}
						AND m.session IN (SELECT value FROM json_each(?))
						ORDER BY rank, m.messageAt DESC, m.session, m.entry DESC LIMIT ?`)
					.all(match, sessionJson, limit + 1);
		const hits = rows.slice(0, limit) as unknown as HistoryAcrossMatches["hits"];
		return { hits, more: rows.length > limit };
	}

	/** Reads indexed entries (and optional surrounding neighbors) for already-authorized `(session, conversation, entry)` items. */
	historyRead({ items, around = 0, includeToolResults = false }: HistoryReadQuery): HistoryStoredRead {
		const db = this.#database;
		const selectMessage = db.prepare(
			"SELECT role, text FROM messages WHERE session = ? AND conversation = ? AND entry = ?",
		);
		const selectTool = db.prepare(
			"SELECT role, text FROM tool_messages WHERE session = ? AND conversation = ? AND entry = ?",
		);
		const selectBeforeMessages = db.prepare(
			"SELECT entry FROM messages WHERE session = ? AND conversation = ? AND entry < ? ORDER BY entry DESC LIMIT ?",
		);
		const selectAfterMessages = db.prepare(
			"SELECT entry FROM messages WHERE session = ? AND conversation = ? AND entry > ? ORDER BY entry ASC LIMIT ?",
		);
		const selectBeforeAll = db.prepare(
			`SELECT DISTINCT entry FROM (
				SELECT entry FROM messages WHERE session = ? AND conversation = ? AND entry < ?
				UNION
				SELECT entry FROM tool_messages WHERE session = ? AND conversation = ? AND entry < ?
			) ORDER BY entry DESC LIMIT ?`,
		);
		const selectAfterAll = db.prepare(
			`SELECT DISTINCT entry FROM (
				SELECT entry FROM messages WHERE session = ? AND conversation = ? AND entry > ?
				UNION
				SELECT entry FROM tool_messages WHERE session = ? AND conversation = ? AND entry > ?
			) ORDER BY entry ASC LIMIT ?`,
		);

		const loadEntry = (
			session: SessionId,
			conversation: ConversationKey,
			entry: EntryId,
			allowExplicitToolFallback: boolean,
		): HistoryStoredEntry | undefined => {
			const msg = selectMessage.get(session, conversation, entry) as { role: HistoryRole; text: string } | undefined;
			const tool =
				includeToolResults || (allowExplicitToolFallback && msg === undefined)
					? (selectTool.get(session, conversation, entry) as { role: HistoryRole; text: string } | undefined)
					: undefined;
			if (msg !== undefined && tool !== undefined) {
				return {
					session,
					conversation,
					entry,
					role: msg.role,
					text: `${unsplitCjk(msg.text)}\n${unsplitCjk(tool.text)}`,
				};
			}
			if (msg !== undefined) {
				return { session, conversation, entry, role: msg.role, text: unsplitCjk(msg.text) };
			}
			if (tool !== undefined) {
				return { session, conversation, entry, role: tool.role, text: unsplitCjk(tool.text) };
			}
			return undefined;
		};

		const groupOrder = new Map<string, number>();
		const found = new Map<string, HistoryStoredEntry>();
		const missing: HistoryReadItem[] = [];
		const missingSeen = new Set<string>();

		for (const item of items) {
			const groupKey = `${item.session}\0${item.conversation}`;
			const entryKey = `${groupKey}\0${item.entry}`;
			const record = loadEntry(item.session, item.conversation, item.entry, true);
			if (record === undefined) {
				if (!missingSeen.has(entryKey)) {
					missingSeen.add(entryKey);
					missing.push(item);
				}
				continue;
			}
			if (!groupOrder.has(groupKey)) groupOrder.set(groupKey, groupOrder.size);
			found.set(entryKey, record);
			if (around === 0) continue;
			const beforeRows = includeToolResults
				? selectBeforeAll.all(
						item.session,
						item.conversation,
						item.entry,
						item.session,
						item.conversation,
						item.entry,
						around,
					)
				: selectBeforeMessages.all(item.session, item.conversation, item.entry, around);
			const afterRows = includeToolResults
				? selectAfterAll.all(
						item.session,
						item.conversation,
						item.entry,
						item.session,
						item.conversation,
						item.entry,
						around,
					)
				: selectAfterMessages.all(item.session, item.conversation, item.entry, around);
			for (const row of [...beforeRows, ...afterRows]) {
				const neighborId = row.entry as EntryId;
				const neighborKey = `${groupKey}\0${neighborId}`;
				if (found.has(neighborKey)) continue;
				const neighbor = loadEntry(item.session, item.conversation, neighborId, false);
				if (neighbor !== undefined) found.set(neighborKey, neighbor);
			}
		}

		const entries = [...found.values()].sort((a, b) => {
			const leftGroup = groupOrder.get(`${a.session}\0${a.conversation}`) ?? 0;
			const rightGroup = groupOrder.get(`${b.session}\0${b.conversation}`) ?? 0;
			return leftGroup !== rightGroup ? leftGroup - rightGroup : a.entry - b.entry;
		});
		return { entries, missing };
	}

	/** Purges the session and fences every conversation, including ones whose first batch hasn't arrived. */
	remove(session: SessionId): void {
		const db = this.#database;
		write(db, () => {
			db.prepare("DELETE FROM messages WHERE session = ?").run(session);
			db.prepare("DELETE FROM tool_messages WHERE session = ?").run(session);
			db.prepare("DELETE FROM cursors WHERE session = ?").run(session);
			db.prepare("INSERT INTO deleted_sessions (session) VALUES (?) ON CONFLICT DO NOTHING").run(session);
		});
		this.#repaired.delete(session);
	}

	/** Closes the connection without discarding indexed history. */
	close(): void {
		if (this.#database.isOpen) this.#database.close();
	}
}

const MATCH_FILTER = `FROM message_search JOIN messages m ON m.rowid = message_search.rowid WHERE message_search MATCH ?`;
const TOOL_MATCH_FILTER = `FROM tool_search JOIN tool_messages t ON t.rowid = tool_search.rowid WHERE tool_search MATCH ?`;
const MATCH_SNIPPET = `substr(${excerptFromTable("message_search", "''")}, 1, 300) AS snippet`;
const TOOL_MATCH_SNIPPET = `substr(${excerptFromTable("tool_search", "''")}, 1, 300) AS snippet`;
const MATCH_FIELDS = "m.session, m.conversation, m.entry, m.role, m.messageAt";
const MATCH_ORDER = `ORDER BY rank, m.messageAt DESC, m.session, m.entry DESC`;

/** SQLite's excerpt with `marker` before each match, without the breaks `splitCjk` put into the stored text. */
function excerptFromTable(table: "message_search" | "tool_search", marker: string): string {
	const snippet = `snippet(${table}, 0, ${marker}, '', '…', 24)`;
	return `replace(replace(${snippet}, '${GAP_TOKEN}', ''), '${TOKEN_BREAK}', '')`;
}

/** Keep SQLite's whole excerpt when it fits. For oversized excerpts keep the first match in view. */
function candidateQuery(filter: string, page: string): string {
	// A fresh marker distinguishes SQLite's match starts from ordinary transcript text.
	return `WITH ranked AS MATERIALIZED (
		SELECT ${MATCH_FIELDS}, rank, ${excerptFromTable("message_search", "$marker")} AS marked
		${MATCH_FILTER} ${filter} ${MATCH_ORDER} ${page}
	), excerpt AS (
		SELECT *, replace(marked, $marker, '') AS text, instr(marked, $marker) AS firstMatch FROM ranked
	)
	SELECT ${MATCH_FIELDS},
		CASE
			WHEN length(text) <= 300 THEN text
			WHEN firstMatch <= 49 THEN substr(text, 1, 300)
			ELSE '…' || substr(text, firstMatch - 48, 299)
		END AS snippet
	FROM excerpt m ${MATCH_ORDER}`;
}

/**
 * Bump when the schema, the selection of indexed text or `splitCjk` changes. Upgrade the previous format in place:
 * a rebuild would lose every session whose worker never opens again, such as an archived one.
 */
const FORMAT = 3;
/** Format 2: `splitCjk` applied to `messages`, without the `tool_messages` table. */
const SPLIT_NO_TOOLS_FORMAT = 2;
/** Format 1: the same `messages` schema without `splitCjk` or `tool_messages`. */
const UNSPLIT_FORMAT = 1;

function openDatabase(path: string, phase: OpenPhase): DatabaseSync {
	const existing = existsSync(path);
	if (!existing) {
		if (phase === "running") throw new Error("search: index is missing; restart the server to create it");
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	}
	let db = connect(path);
	try {
		const format = existing ? db.prepare("PRAGMA user_version").get()?.user_version : undefined;
		const compatible = format === FORMAT || format === SPLIT_NO_TOOLS_FORMAT || format === UNSPLIT_FORMAT;
		if (existing && !compatible) {
			if (phase === "running") throw new Error("search: index format changed; restart the server to rebuild it");
			db.close();
			eraseFiles(path);
			db = connect(path);
		}
		db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
		if (format === UNSPLIT_FORMAT) upgradeFormat1(db);
		else if (format === SPLIT_NO_TOOLS_FORMAT) upgradeFormat2(db);
		else if (!compatible) write(db, () => db.exec(SCHEMA));
		return db;
	} catch (error) {
		if (db.isOpen) db.close();
		throw error;
	}
}

/** Splits the messages a format 1 index stored and adds `tool_messages`, keeping cursors and deletions. */
function upgradeFormat1(db: DatabaseSync): void {
	// The column is a strict, non-null TEXT.
	db.function("split_cjk", { deterministic: true }, (text) => splitCjk(text as string));
	// One transaction, version included: splitting is not idempotent, so an interrupted upgrade starts over.
	write(db, () =>
		db.exec(`
			CREATE TRIGGER messages_split AFTER UPDATE ON messages BEGIN
				INSERT INTO message_search (message_search, rowid, text) VALUES ('delete', old.rowid, old.text);
				INSERT INTO message_search (rowid, text) VALUES (new.rowid, new.text);
			END;
			UPDATE messages SET text = split_cjk(text) WHERE split_cjk(text) <> text;
			DROP TRIGGER messages_split;
			${TOOL_SCHEMA}
			PRAGMA user_version = ${FORMAT};
		`),
	);
}

/** Adds `tool_messages` to a format 2 index in place, keeping all existing messages, cursors and deletions. */
function upgradeFormat2(db: DatabaseSync): void {
	write(db, () =>
		db.exec(`
			${TOOL_SCHEMA}
			PRAGMA user_version = ${FORMAT};
		`),
	);
}

function connect(path: string): DatabaseSync {
	// Make the file private before SQLite can create its journal with the same mode.
	closeSync(openSync(path, "a", 0o600));
	chmodSync(path, 0o600);
	return new DatabaseSync(path);
}

function eraseFiles(path: string): void {
	// Removing sidecars first prevents an interrupted erase from leaving a journal for a future new file.
	for (const suffix of ["-wal", "-shm", "-journal", ""]) rmSync(`${path}${suffix}`, { force: true });
}

function write(db: DatabaseSync, changes: () => void): void {
	db.exec("BEGIN IMMEDIATE");
	try {
		changes();
		db.exec("COMMIT");
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}

const TOOL_SCHEMA = `
	CREATE TABLE tool_messages (
		rowid INTEGER PRIMARY KEY, session TEXT NOT NULL, conversation TEXT NOT NULL, entry INTEGER NOT NULL,
		role TEXT NOT NULL, messageAt INTEGER NOT NULL, text TEXT NOT NULL,
		UNIQUE (session, entry)
	) STRICT;
	CREATE VIRTUAL TABLE tool_search USING fts5(text, content='tool_messages', content_rowid='rowid');
	CREATE TRIGGER tool_messages_insert AFTER INSERT ON tool_messages BEGIN
		INSERT INTO tool_search (rowid, text) VALUES (new.rowid, new.text);
	END;
	CREATE TRIGGER tool_messages_delete AFTER DELETE ON tool_messages BEGIN
		INSERT INTO tool_search (tool_search, rowid, text) VALUES ('delete', old.rowid, old.text);
	END;
`;

// Entry IDs are unique in a Durable session; a fork's inherited entries still belong to their original conversation.
// External content keeps one copy of the text, as `splitCjk` answers it: FTS reads it again to cut excerpts. The triggers
// update FTS in the cursor's own transaction.
const SCHEMA = `
	CREATE TABLE messages (
		rowid INTEGER PRIMARY KEY, session TEXT NOT NULL, conversation TEXT NOT NULL, entry INTEGER NOT NULL,
		role TEXT NOT NULL, messageAt INTEGER NOT NULL, text TEXT NOT NULL,
		UNIQUE (session, entry)
	) STRICT;
	CREATE TABLE cursors (
		session TEXT NOT NULL, conversation TEXT NOT NULL, through INTEGER NOT NULL,
		PRIMARY KEY (session, conversation)
	) STRICT;
	CREATE TABLE deleted_sessions (session TEXT PRIMARY KEY) STRICT;
	CREATE VIRTUAL TABLE message_search USING fts5(text, content='messages', content_rowid='rowid');
	CREATE TRIGGER messages_insert AFTER INSERT ON messages BEGIN
		INSERT INTO message_search (rowid, text) VALUES (new.rowid, new.text);
	END;
	CREATE TRIGGER messages_delete AFTER DELETE ON messages BEGIN
		INSERT INTO message_search (message_search, rowid, text) VALUES ('delete', old.rowid, old.text);
	END;
	${TOOL_SCHEMA}
	PRAGMA user_version = ${FORMAT};
`;
