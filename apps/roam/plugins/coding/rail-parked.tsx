// The coding plugin's Parked rail section (target §20, "The rail"), below the tree and above Archive: the sessions the
// reader parked anywhere below the rail's root (`ParkedSessions`), the newest activity first, a page at a time, under
// its label ("Parked"). It reports the rows it draws to the tree, which leaves those sessions out of the active tree
// until they leave the list. Nothing at all, no label either, while there are no parked sessions. The list is the app's,
// held for the app's life, like Pinned's.

import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ErrorLine, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useId } from "react";
import { messages } from "./messages.ts";
import { useSessionMarksSource, useShownParked } from "./rail-data.tsx";
import { ListedSection } from "./rail-listed.tsx";
import type { RailModel } from "./rail-model.ts";

/** The Parked section, or nothing (see the file's head). */
export function ParkedSection({ root, model }: { readonly root: WorkspaceId; readonly model: RailModel }): ReactNode {
	const { t } = useMessages(messages);
	const label = useId();
	const parked = useSessionMarksSource().useParked(root);
	useShownParked(parked.kind === "ready" ? parked.rows : undefined);
	// A guest can reach a session through an inert root but cannot list parked sessions there. Offer no Park in that rail.
	if (parked.kind === "loading" || parked.kind === "unavailable") {
		return null;
	}
	if (parked.kind === "ready" && parked.rows.length === 0) {
		return null;
	}
	const error = parked.kind === "failed" ? <ErrorLine text={parked.error} /> : null;
	return (
		<ListedSection
			error={error}
			kind="parked"
			label={t("parked")}
			labelId={label}
			model={model}
			more={parked.kind === "ready" ? parked.more : undefined}
			moreAfter={parked.kind === "ready" && parked.moreAfter}
			root={root}
			rows={parked.kind === "ready" ? parked.rows : []}
		/>
	);
}
