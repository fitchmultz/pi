// The coding plugin's Pinned rail section (target §20, "The rail"), a contribution to `CodingRailSections` like any
// plugin's: the sessions the reader pinned anywhere below the rail's root (`PinnedSessions`), the newest activity
// first, a page at a time, under its label ("Pinned", a group's label as the root's things' "Global"), each a row
// through `RailRowView` at the root's depth (its menu with Unpin, its mark, its time, its link). It reports the rows it
// draws to the tree, which leaves those sessions out until they leave the list. Nothing at all, no label either, while
// there are no pins: so the section draws its own label rather than taking the registry's heading, which is drawn
// whatever a section draws. The list is the app's, held for the app's life: the rail stays mounted (a phone's drawer
// keeps it while closed), and its screen is the app's, not the history entry's, so a move in the app opens no new list.

import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ErrorLine, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useId } from "react";
import { messages } from "./messages.ts";
import { useSessionMarksSource, useShownPins } from "./rail-data.tsx";
import { ListedSection } from "./rail-listed.tsx";
import type { RailModel } from "./rail-model.ts";

/** The Pinned section, or nothing (see the file's head). */
export function PinnedSection({ root, model }: { readonly root: WorkspaceId; readonly model: RailModel }) {
	const { t } = useMessages(messages);
	const label = useId();
	const pinned = useSessionMarksSource().usePinned(root);
	useShownPins(pinned.kind === "ready" ? pinned.rows : undefined);
	// A guest can reach a session through an inert root but cannot list pins there. Offer no Pin in that rail.
	if (pinned.kind === "loading" || pinned.kind === "unavailable") return null;
	if (pinned.kind === "ready" && pinned.rows.length === 0) return null;
	const error = pinned.kind === "failed" ? <ErrorLine text={pinned.error} /> : null;
	return (
		<ListedSection
			error={error}
			kind="pinned"
			label={t("pinned")}
			labelId={label}
			model={model}
			more={pinned.kind === "ready" ? pinned.more : undefined}
			moreAfter={pinned.kind === "ready" && pinned.moreAfter}
			root={root}
			rows={pinned.kind === "ready" ? pinned.rows : []}
		/>
	);
}
