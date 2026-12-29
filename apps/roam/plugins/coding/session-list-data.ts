// Live session summaries shared by Needs you and session search.

import type { SelectionRow, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type PagedHold, useAction, useSelection } from "@earendil-works/pi-roam/v1/web";
import { useEffect } from "react";
import { CodingApp } from "./plugin.ts";
import type { MarkedRow } from "./rail-data.tsx";
import { AttentionSessions, RecentSessions } from "./session-lists.ts";

type SessionPages = {
	readonly list: PagedHold<MarkedRow>;
	readonly pending: boolean;
	readonly next: { readonly error: string | undefined; readonly retry: (() => void) | undefined };
};

export function useAttentionSessions(workspace: WorkspaceId): SessionPages {
	const list = useSelection(AttentionSessions, { workspace, screen: CodingApp });
	return useAllPages(list, true);
}

/** Read beyond the initial recent page only for an explicit search, so host matches find older sessions too. */
export function useRecentSessions(workspace: WorkspaceId, searching: boolean): SessionPages {
	const list = useSelection(RecentSessions, { workspace });
	return useAllPages(list, searching);
}

export function hostOf(summary: SelectionRow["summary"]): string | undefined {
	return typeof summary?.host === "string" ? summary.host : undefined;
}

function useAllPages(list: PagedHold<MarkedRow>, enabled: boolean): SessionPages {
	const more = useAction();
	const hasMore = list.kind === "ready" && list.moreAfter;
	useEffect(() => {
		if (enabled && hasMore && !more.pending && more.error === undefined) {
			more.run(list.more).catch(console.error);
		}
	}, [enabled, hasMore, list, more]);
	const listError = list.kind === "failed" ? list.error : undefined;
	const error = hasMore ? more.error : listError;
	return {
		list,
		pending: list.kind === "loading" || (enabled && hasMore && error === undefined),
		next: {
			error,
			retry: hasMore
				? () => {
						more.run(list.more).catch(console.error);
					}
				: undefined,
		},
	};
}
