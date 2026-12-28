// The coding plugin's listed session sections (Pinned and Parked): one shared section shell and Selection row adapter,
// with each section owning its source, readiness and empty state. Pinned stands above the tree; Parked stands below the
// tree and above Archive. Both draw nothing while empty, report the rows they draw to the tree, and use `RailRowView`
// so a replaced row look applies here too.

import { SideNavigation } from "@earendil-works/elanor-react";
import type { Context, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { memo, type ReactNode, useMemo } from "react";
import { type RailRow, RailRowView } from "./contract.web.ts";
import styles from "./rail.module.css";
import type { MarkedRow } from "./rail-data.tsx";
import type { RailModel } from "./rail-model.ts";
import { MoreItem } from "./rail-sections.tsx";

/** Which listed session section is drawn: Pinned or Parked. */
export type ListedKind = "pinned" | "parked";

/** A listed session section's shell: its label, rows through `RailRowView`, More, or the list's failure. */
export function ListedSection({
	kind,
	root,
	label,
	labelId,
	rows,
	more,
	moreAfter,
	error,
	model,
}: {
	readonly kind: ListedKind;
	readonly root: WorkspaceId;
	readonly label: string;
	readonly labelId: string;
	readonly rows: readonly MarkedRow[];
	readonly more: ((ctx: Context) => Promise<null>) | undefined;
	readonly moreAfter: boolean;
	readonly error: ReactNode | null;
	readonly model: RailModel;
}): ReactNode {
	const section = kind === "pinned" ? { "data-coding-pinned": root } : { "data-coding-parked": root };
	const labelMarker = kind === "pinned" ? { "data-coding-pinned-label": "" } : { "data-coding-parked-label": "" };
	return (
		<SideNavigation.Root aria-labelledby={labelId} {...section}>
			<SideNavigation.Group aria-labelledby={labelId} className={styles.listed} role="group">
				<SideNavigation.GroupLabel className={styles.groupLabel} {...labelMarker} id={labelId}>
					{label}
				</SideNavigation.GroupLabel>
				{error ?? (
					<SideNavigation.List>
						{rows.map((row) => (
							<ListedItem key={row.row} kind={kind} model={model} row={row} />
						))}
						{moreAfter && more !== undefined ? <MoreItem more={more} /> : null}
					</SideNavigation.List>
				)}
			</SideNavigation.Group>
		</SideNavigation.Root>
	);
}

/** A listed session's item: its row, made again only when its Selection row changes (so its line stays memoized). */
const ListedItem = memo(function ListedItem({
	kind,
	row,
	model,
}: {
	readonly kind: ListedKind;
	readonly row: MarkedRow;
	readonly model: RailModel;
}) {
	const railRow = useMemo(() => railRowOf(row), [row]);
	const item = kind === "pinned" ? { "data-coding-pinned-item": row.row } : { "data-coding-parked-item": row.row };
	return (
		<SideNavigation.Item {...item}>
			<RailRowView model={model} row={railRow} />
		</SideNavigation.Item>
	);
});

/**
 * A listed session's rail row: present (a Selection lists only rows its reader is present in) with the row's facts and
 * marks; its path its parent and itself, all a Selection's row names (`RailRow`).
 */
function railRowOf(row: MarkedRow): RailRow {
	const { touchedAt, attention, summary, marks } = row;
	return {
		kind: "workspace",
		workspace: row.row,
		workspaceKind: row.kind,
		name: row.name,
		path: [row.parent, row.row],
		presence: { kind: "present", touchedAt, attention, summary, marks },
		// A Selection's row says nothing of the place's own access: no mark here.
		access: undefined,
	};
}
