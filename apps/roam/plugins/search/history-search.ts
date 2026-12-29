// Serves worker history search and cross-session reads over the server's search index, enforcing live session read
// permissions and same-workspace isolation for `all: true` without ever starting a sibling session worker.

import {
	allow,
	type Ctx,
	callerKeyOf,
	constant,
	deny,
	type FacetHost,
	invalid,
	isChordError,
	Locate,
	NOT_ASKED,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import {
	type HistoryMatches,
	type HistoryQuery,
	type HistoryReadEntry,
	type HistoryReadItem,
	type HistoryReadQuery,
	type HistoryReadResult,
	SearchHistory,
} from "./contract.ts";
import { SearchIndex } from "./own.server.ts";

/** Bounds concurrent live permission holds during a cross-session search or read. */
const ACCESS_BATCH = 16;

type ServerHost = ServerRuntime["host"];

type CallerScope = {
	readonly session: SessionId;
	readonly parent: WorkspaceId | undefined;
	readonly title: string | undefined;
};

/** Serves `SearchHistory` on `host`, admitting session workers only. */
export function serveHistorySearch(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		SearchHistory,
		(_params, _principal, { session }, self) => {
			const index = self.get(SearchIndex, {});
			const runtime = self.registry(ServerRuntime);
			return {
				search: (query, ctx) => searchHistory(runtime.value.host, index, session, query, ctx),
				read: (query, ctx) => readHistory(runtime.value.host, index, session, query, ctx),
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker"
						? allow({ session: principal.session })
						: deny("search: a session's worker only"),
				),
			accepts: {
				1: {
					methods: {
						search: {
							args: (old) => old,
							result: (res) => ({
								...res,
								hits: res.hits
									.filter(
										(hit): hit is typeof hit & { readonly role: "user" | "assistant" } =>
											hit.role !== "toolResult",
									)
									.map(({ entry, role, snippet }) => ({ entry, role, snippet })),
							}),
						},
					},
				},
			},
		},
	);
}

async function searchHistory(
	serverHost: ServerHost,
	index: Reference<typeof SearchIndex>,
	callerSession: SessionId,
	query: HistoryQuery,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<HistoryMatches> {
	if (query.all !== true) {
		return index.history({ ...query, session: callerSession }, ctx);
	}
	if (query.before !== undefined) {
		throw invalid("args", "search: before cannot be used with all: true");
	}

	const saved = await index.bookmark({ session: callerSession, conversation: query.conversation }, ctx);
	let indexedThrough: HistoryMatches["indexedThrough"] = 0;
	if (saved !== null) {
		indexedThrough = query.includeToolResults === true ? (saved.toolThrough ?? saved.through) : saved.through;
	}
	return serverHost.root(async (serverCtx) => {
		const callerPlace = await locateSessionWorkspace(callerSession, undefined, serverCtx);
		const scope: CallerScope = { session: callerSession, parent: callerPlace?.parent, title: callerPlace?.title };
		const candidates = await index.matchingHistorySessions(
			{
				query: query.query,
				...(query.includeToolResults === undefined ? {} : { includeToolResults: query.includeToolResults }),
			},
			serverCtx,
		);
		const visible = new Set((await resolveTitles(scope, candidates, serverCtx)).keys());
		return searchVisibleSessions(index, scope, visible, query, indexedThrough, serverCtx);
	}, ctx);
}

async function searchVisibleSessions(
	index: Reference<typeof SearchIndex>,
	scope: CallerScope,
	visible: Set<SessionId>,
	query: HistoryQuery,
	indexedThrough: HistoryMatches["indexedThrough"],
	serverCtx: Ctx<PiRoamPrincipal>,
): Promise<HistoryMatches> {
	while (visible.size > 0) {
		const found = await index.historyAcross(
			{
				query: query.query,
				sessions: [...visible],
				limit: query.limit,
				...(query.includeToolResults === undefined ? {} : { includeToolResults: query.includeToolResults }),
			},
			serverCtx,
		);
		const matchedSessions = [...new Set(found.hits.map(({ session }) => session))];
		const titles = await resolveTitles(scope, matchedSessions, serverCtx);
		if (titles.size === matchedSessions.length) {
			const hits: HistoryMatches["hits"] = [];
			for (const hit of found.hits) {
				const sessionTitle = titles.get(hit.session);
				if (sessionTitle !== undefined) {
					hits.push({
						entry: hit.entry,
						role: hit.role,
						snippet: hit.snippet,
						session: hit.session,
						conversation: hit.conversation,
						sessionTitle,
					});
				}
			}
			return { hits, more: found.more, indexedThrough };
		}
		for (const candidate of matchedSessions) {
			if (!titles.has(candidate)) {
				visible.delete(candidate);
			}
		}
	}
	return { hits: [], more: false, indexedThrough };
}

async function readHistory(
	serverHost: ServerHost,
	index: Reference<typeof SearchIndex>,
	callerSession: SessionId,
	query: HistoryReadQuery,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<HistoryReadResult> {
	return serverHost.root(async (serverCtx) => {
		const callerPlace = await locateSessionWorkspace(callerSession, undefined, serverCtx);
		const scope: CallerScope = { session: callerSession, parent: callerPlace?.parent, title: callerPlace?.title };
		const requestedSessions = [...new Set(query.items.map(({ session }) => session))];
		const initialTitles = await resolveTitles(scope, requestedSessions, serverCtx);

		const authorized: HistoryReadItem[] = [];
		const denied: HistoryReadItem[] = [];
		for (const item of query.items) {
			if (initialTitles.has(item.session)) {
				authorized.push(item);
			} else {
				denied.push(item);
			}
		}
		if (authorized.length === 0) {
			return { entries: [], missing: query.items };
		}

		const stored = await index.historyRead(
			{
				items: authorized,
				...(query.around === undefined ? {} : { around: query.around }),
				...(query.includeToolResults === undefined ? {} : { includeToolResults: query.includeToolResults }),
				...(query.budget === undefined ? {} : { budget: query.budget }),
			},
			serverCtx,
		);
		const returnedSessions = [...new Set(stored.entries.map(({ session }) => session))];
		const verifiedTitles = await resolveTitles(scope, returnedSessions, serverCtx);
		const entries: HistoryReadEntry[] = [];
		for (const entry of stored.entries) {
			const sessionTitle = verifiedTitles.get(entry.session);
			if (sessionTitle !== undefined) {
				entries.push({
					session: entry.session,
					sessionTitle,
					conversation: entry.conversation,
					entry: entry.entry,
					role: entry.role,
					text: entry.text,
				});
			}
		}

		const missing: HistoryReadItem[] = [...denied, ...stored.missing];
		const missingKeys = new Set(missing.map(itemKey));
		for (const item of authorized) {
			if (verifiedTitles.has(item.session)) {
				continue;
			}
			const key = itemKey(item);
			if (!missingKeys.has(key)) {
				missingKeys.add(key);
				missing.push(item);
			}
		}
		return { entries, missing, ...(stored.truncated === true ? { truncated: true } : {}) };
	}, ctx);
}

function itemKey({ session, conversation, entry }: HistoryReadItem): string {
	return `${session}\0${conversation}\0${entry}`;
}

async function resolveTitles(
	scope: CallerScope,
	sessions: readonly SessionId[],
	ctx: Ctx<PiRoamPrincipal>,
): Promise<Map<SessionId, string>> {
	const titles = new Map<SessionId, string>();
	for (let at = 0; at < sessions.length; at += ACCESS_BATCH) {
		ctx.abortSignal?.throwIfAborted();
		const batch = sessions.slice(at, at + ACCESS_BATCH);
		const resolved = await Promise.all(
			batch.map(async (candidate) => [candidate, await readableSessionTitle(scope, candidate, ctx)] as const),
		);
		for (const [candidate, title] of resolved) {
			if (title !== null) {
				titles.set(candidate, title);
			}
		}
	}
	return titles;
}

/**
 * Returns `candidate`'s live session title if `scope.session` may read it in the same parent workspace, else `null`.
 * `scope.session` itself is always readable by its own worker.
 */
async function readableSessionTitle(
	scope: CallerScope,
	candidate: SessionId,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<string | null> {
	if (candidate === scope.session) {
		return scope.title ?? "";
	}
	if (scope.parent === undefined) {
		return null;
	}
	const access = await ctx.get(SessionAccess, {
		session: candidate,
		callerKey: callerKeyOf({ kind: "agent", session: scope.session }),
	});
	try {
		const given = hasRead(access);
		if (given === null) {
			return null;
		}
		const located = await locateSessionWorkspace(candidate, given.agentThing, ctx);
		if (located === null || located.parent !== scope.parent || hasRead(access) === null) {
			return null;
		}
		return located.title;
	} finally {
		access.release();
	}
}

function hasRead(access: Reference<typeof SessionAccess>) {
	const given = access.state.value.kind === "live" ? access.answer.value : null;
	return given?.ticks.includes("read") === true ? given : null;
}

async function locateSessionWorkspace(
	session: SessionId,
	thing: ThingId | undefined,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<{ readonly title: string; readonly parent: WorkspaceId | undefined } | null> {
	try {
		const locate = await ctx.get(Locate, {
			...NOT_ASKED,
			workspace: session,
			...(thing === undefined ? {} : { thing }),
		});
		try {
			const located = locate.state.value.kind === "live" ? locate.located.value : null;
			if (located?.kind !== "ready") {
				return null;
			}
			const title = located.path.at(-1)?.name;
			if (title === undefined) {
				return null;
			}
			return { title, parent: located.path.at(-2)?.workspace };
		} finally {
			locate.release();
		}
	} catch (error) {
		if (isChordError(error) && error.code === "forbidden") {
			return null;
		}
		throw error;
	}
}
