// Live session summaries shared by Needs you and session search.

import type { SelectionRow, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type PagedHold, useAction, useScreenId, useSelection } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useId, useState } from "react";
import { CodingApp } from "./plugin.ts";
import type { MarkedRow } from "./rail-data.tsx";
import { AttentionSessions, RecentSessions } from "./session-lists.ts";

type SessionPages = {
	readonly list: PagedHold<MarkedRow>;
	readonly pending: boolean;
	readonly next: { readonly error: string | undefined; readonly retry: (() => void) | undefined };
};

export function useAttentionSessions(workspace: WorkspaceId): SessionPages {
	return useAllPages(AttentionSessions, workspace, CodingApp, true);
}

/** Read beyond the initial recent page only for an explicit search, so host matches find older sessions too. */
export function useRecentSessions(workspace: WorkspaceId, searching: boolean): SessionPages {
	return useAllPages(RecentSessions, workspace, useScreenId(), searching);
}

export function hostOf(summary: SelectionRow["summary"]): string | undefined {
	return typeof summary?.host === "string" ? summary.host : undefined;
}

function useAllPages(
	selection: typeof AttentionSessions,
	workspace: WorkspaceId,
	screen: string,
	enabled: boolean,
): SessionPages {
	const id = useId();
	const [attempt, setAttempt] = useState(0);
	// A failed first hold needs a new window, even if another consumer still holds the original one.
	const list = useSelection(selection, { workspace, screen: attempt === 0 ? screen : `${screen}:${id}:${attempt}` });
	const more = useAction();
	const hasMore = list.kind === "ready" && list.moreAfter;
	useEffect(() => {
		if (enabled && hasMore && !more.pending && more.error === undefined) {
			more.run(list.more).catch(console.error);
		}
	}, [enabled, hasMore, list, more]);
	const listError = list.kind === "failed" ? list.error : undefined;
	const error = hasMore ? more.error : listError;
	let retry: (() => void) | undefined;
	if (list.kind === "failed") {
		retry = () => setAttempt((before) => before + 1);
	} else if (hasMore) {
		retry = () => {
			more.run(list.more).catch(console.error);
		};
	}
	return {
		list,
		pending: list.kind === "loading" || (enabled && hasMore && error === undefined),
		next: { error, retry },
	};
}
