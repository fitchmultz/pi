// Live session summaries shared by Needs you and session search.

import type { SelectionRow, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type PagedHold, useAction, useSelection } from "@earendil-works/pi-roam/v1/web";
import { useEffect } from "react";
import { CodingApp } from "./plugin.ts";
import type { MarkedRow } from "./rail-data.tsx";
import { AttentionSessions, RecentSessions } from "./session-lists.ts";

type MoreSessions = { readonly error: string | undefined; readonly retry: (() => void) | undefined };

export function useAttentionSessions(workspace: WorkspaceId): {
	readonly list: PagedHold<MarkedRow>;
	readonly next: MoreSessions;
} {
	const list = useSelection(AttentionSessions, { workspace, screen: CodingApp });
	return { list, next: useAllPages(list, true) };
}

/** Read beyond the initial recent page only for an explicit search, so host matches find older sessions too. */
export function useRecentSessions(
	workspace: WorkspaceId,
	searching: boolean,
): {
	readonly list: PagedHold<MarkedRow>;
	readonly pending: boolean;
	readonly next: MoreSessions;
} {
	const list = useSelection(RecentSessions, { workspace });
	const next = useAllPages(list, searching);
	return {
		list,
		pending:
			list.kind === "loading" || (searching && list.kind === "ready" && list.moreAfter && next.error === undefined),
		next,
	};
}

export function hostOf(summary: SelectionRow["summary"]): string | undefined {
	return typeof summary?.host === "string" ? summary.host : undefined;
}

function useAllPages<R>(list: PagedHold<R>, enabled: boolean) {
	const more = useAction();
	useEffect(() => {
		if (enabled && list.kind === "ready" && list.moreAfter && !more.pending && more.error === undefined) {
			more.run(list.more).catch(console.error);
		}
	}, [enabled, list, more]);
	return {
		error: more.error,
		retry:
			list.kind === "ready" && list.moreAfter
				? () => {
						more.run(list.more).catch(console.error);
					}
				: undefined,
	};
}
