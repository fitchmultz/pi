// Shared fixtures for queries joining team rows to session columns.

import { BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import { arr, bool, hostKind, int, local, method, obj, queries, str } from "../../../src/contracts/index.ts";
import {
	createHost,
	defineFacet,
	type FacetHost,
	type Host,
	type HostError,
	type Self,
	type StoreSelf,
} from "../../../src/host/index.ts";
import { defineColumns } from "../../../src/store/column-set.ts";
import { eq } from "../../../src/store/expression.ts";
import { host as hostColumn } from "../../../src/store/host-column.ts";
import { query } from "../../../src/store/query.ts";
import type { ChordStore } from "../../../src/store/store.ts";
import { defineTable } from "../../../src/store/table.ts";

/** The test session host kind. */
export const Session = hostKind("session", { id: str() });
/** The column set published by the sessions table. */
export const SessionColumns = defineColumns("sessions.columns", {
	columns: { id: hostColumn(Session), app: str(), title: str(), lastTouch: int() },
	key: ["id"],
});
/** The sessions table and its exposed columns. */
export const Rows = defineTable("rows", {
	version: 1,
	columns: { ...SessionColumns.columns, cwd: str({ default: "/" }) },
	key: ["id"],
	exposes: SessionColumns,
});
/** The contract for the sessions store. */
export const Sessions = local("app.sessions", {
	version: 1,
	params: {},
	members: {
		put: method(obj({ id: str(), app: str(), title: str(), lastTouch: int() })),
		touch: method(obj({ id: str(), at: int() })),
	},
});

/** Team membership rows joined against the session columns. */
export const TeamRows = defineTable("team-rows", {
	version: 1,
	columns: { team: str(), session: hostColumn(Session) },
	key: ["team", "session"],
});
/** A session projected into the team query. */
export const TeamItem = obj({ session: str(), title: str(), touched: int() });
/** The contract publishing team membership and its named query. */
export const Club = local("app.club", {
	version: 1,
	params: {},
	members: {
		teams: queries(TeamItem, { ofTeam: obj({ team: str() }) }),
		add: method(obj({ team: str(), session: str() })),
	},
});
/** A team reader backed by the joined query. */
export const TeamPage = local("app.team-page", {
	version: 1,
	params: { team: str() },
	members: { sessions: obj({ rows: arr(TeamItem), more: bool() }) },
});

/**
 * The sessions' store: the publisher of the column set. `table` is the version its code declares; `declare` adds
 * what a test needs of its factory (a native).
 */
export function serveSessions(
	h: FacetHost,
	table: typeof Rows = Rows,
	declare: (self: StoreSelf) => void = () => {},
): void {
	h.serve(Sessions, (_, self) => {
		declare(self);
		const rows = self.table(table);
		return {
			put: async ({ id, ...rest }, ctx) => {
				await self.tx(async (tx) => tx.put(rows, { id: Session({ id }), ...rest }), ctx);
				return null;
			},
			touch: async ({ id, at }, ctx) => {
				await self.tx(async (tx) => tx.update(rows, { id: Session({ id }) }, { lastTouch: at }), ctx);
				return null;
			},
		};
	});
}

/** The club: its team rows joined with the sessions' column set, and a page per team. */
export function serveClub(h: FacetHost, declare?: (self: Self) => unknown): void {
	h.serve(Club, (_, self) => {
		const table = self.table(TeamRows);
		return {
			teams: self.queries(
				table,
				{
					map: (row, session) => {
						const { title, lastTouch } = session;
						if (typeof title !== "string" || typeof lastTouch !== "number") {
							throw new Error("invalid projected session columns");
						}
						return {
							session: row.session.params.id,
							title,
							touched: lastTouch,
						};
					},
					partnerReads: ["title", "lastTouch"],
				},
				{
					ofTeam: ({ team }: { team: string }) =>
						query(TeamRows)
							.where((t) => eq(t.team, team))
							.join(SessionColumns, (t) => ({ id: t.session }))
							.where((_t, session) => eq(session.app, "club"))
							.orderBy((_t, session) => session.lastTouch, "desc"),
				},
			),
			add: async ({ team, session }, ctx) => {
				await self.tx(async (tx) => tx.put(table, { team, session: Session({ id: session }) }), ctx);
				return null;
			},
		};
	});
	// Stage the supplied declaration before wiring the normal reader.
	h.serve(TeamPage, ({ team }, self) => {
		declare?.(self);
		return { sessions: self.liveQuery(self.get(Club, {}).teams.ofTeam, { team }, { first: 10 }) };
	});
}

/** A plugin of a test host. */
export type Plugin = { readonly name: string; readonly facet: ReturnType<typeof defineFacet> };

/** The sessions' plugin at a table version: only the publisher's code changes in these reloads. */
export const publisher = (table = Rows): Plugin => ({
	name: "@test/sessions",
	facet: defineFacet((h) => serveSessions(h, table)),
});

/** A host with both plugins, three sessions (two of the club) and a team of the first two. */
export async function hosted(
	store: ChordStore,
): Promise<{ readonly host: Host; readonly errors: HostError[]; readonly club: Plugin }> {
	const errors: HostError[] = [];
	const host = createHost({ store, onError: (error) => errors.push(error) });
	const club: Plugin = { name: "@test/club", facet: defineFacet((h) => serveClub(h)) };
	await host.load([publisher(), club], context);
	const sessions = await host.get(Sessions, {}, context);
	const teams = await host.get(Club, {}, context);
	for (const [index, app] of ["club", "club", "family"].entries()) {
		await sessions.put({ id: `s${index}`, app, title: `t${index}`, lastTouch: index }, context);
		await teams.add({ team: "u12", session: `s${index}` }, context);
	}
	return { host, errors, club };
}
