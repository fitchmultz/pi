// A session pane's command bar; views may add tabs below it.

import { IconButton, Tooltip } from "@earendil-works/elanor-react";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	CallSplitIcon,
	CheckIcon,
	CloseIcon,
	Menu,
	MoreHorizIcon,
	SettingsIcon,
	useLinks,
	useMessages,
	useNames,
	usePopup,
	useWatch,
	useWorkspace,
	ViewColumn2Icon,
} from "@earendil-works/pi-roam/v1/web";
import { useOpenCommandMenu } from "@earendil-works/pi-roam/v1/web/commands";
import { markOf, reasonOf } from "@earendil-works/pi-roam/v1/web/sessions";
import { createContext, type ReactElement, type ReactNode } from "react";
import { SessionHere } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { useRequestAt } from "./rail-inbox.tsx";
import styles from "./session-grid.module.css";
import type { LayoutPreset } from "./session-layout.ts";
import { hostOf } from "./session-list-data.ts";
import { SplitPicker } from "./session-palette.tsx";
import { SESSION_SETTINGS_DESTINATION } from "./session-settings-route.ts";
import { SessionStatusMark } from "./session-status.tsx";

export type PaneControls = {
	readonly root: WorkspaceId;
	readonly reserveTitleRow: boolean;
	readonly preset: LayoutPreset | undefined;
	readonly canEqualize: boolean;
	readonly paneCount: number;
	readonly close: () => void;
	readonly split: (session: SessionId) => void;
	readonly layout: (preset: LayoutPreset) => void;
	readonly equalize: () => void;
	readonly reopen: (() => void) | undefined;
};

export const DesktopPane = createContext<PaneControls | undefined>(undefined);

const INFO = ["info"] as const;
const ACTIVITY = ["info", "activity"] as const;
const PRESETS = [
	["single", "layoutSingle", 1],
	["columns", "layoutColumns", 2],
	["grid", "layoutGrid", 3],
] as const;

export function PaneHeader({
	session,
	controls,
	add,
}: {
	readonly session: SessionId;
	readonly controls: PaneControls;
	readonly add: ReactNode;
}): ReactElement {
	const { t } = useMessages(messages);
	const links = useLinks();
	const menu = useOpenCommandMenu();
	const { name, context, status, reason } = usePaneHeading(session);
	const layoutPopup = usePopup();
	const actionsPopup = usePopup();
	const splitLabel = t("split");
	const layoutLabel = t("layout");
	const actionsLabel = t("actions", name);
	const openSplit =
		menu === undefined
			? undefined
			: () =>
					menu({
						title: splitLabel,
						page: <SplitPicker except={session} open={controls.split} root={controls.root} />,
					});
	return (
		<header className={styles.paneHeader} data-coding-pane-header={session}>
			<SessionStatusMark reason={reason} status={status} />
			<div className={styles.paneIdentity}>
				<h2 className={styles.paneName} title={name}>
					{name}
				</h2>
				{context === "" ? null : (
					<span className={styles.paneContext} title={context}>
						{context}
					</span>
				)}
			</div>
			<SessionHere session={session} />
			{add}
			{openSplit === undefined ? null : (
				<Tooltip.Root>
					<Tooltip.Trigger
						render={
							<IconButton
								aria-label={splitLabel}
								data-coding-pane-split=""
								density="compact"
								hierarchy="tertiary"
								onClick={openSplit}
							/>
						}
					>
						<CallSplitIcon />
					</Tooltip.Trigger>
					<Tooltip.Portal>
						<Tooltip.Positioner>
							<Tooltip.Popup data-coding-tip="">{splitLabel}</Tooltip.Popup>
						</Tooltip.Positioner>
					</Tooltip.Portal>
				</Tooltip.Root>
			)}
			<Menu.Root popup={layoutPopup}>
				<Tooltip.Root disabled={layoutPopup.open}>
					<Tooltip.Trigger
						render={
							<Menu.Trigger
								render={
									<IconButton
										aria-label={layoutLabel}
										data-coding-layout=""
										density="compact"
										hierarchy="tertiary"
									/>
								}
							/>
						}
					>
						<ViewColumn2Icon />
					</Tooltip.Trigger>
					<Tooltip.Portal>
						<Tooltip.Positioner>
							<Tooltip.Popup data-coding-tip="">{layoutLabel}</Tooltip.Popup>
						</Tooltip.Positioner>
					</Tooltip.Portal>
				</Tooltip.Root>
				<Menu.Portal>
					<Menu.Positioner align="end" sideOffset={4}>
						<Menu.Popup data-coding-layout-popup="">
							{PRESETS.map(([preset, label, required]) => {
								const needsSplit = preset === "columns" && controls.paneCount === 1;
								return (
									<Menu.Item
										aria-checked={controls.preset === preset}
										disabled={needsSplit ? openSplit === undefined : controls.paneCount < required}
										icon={controls.preset === preset ? <CheckIcon /> : undefined}
										key={preset}
										onClick={needsSplit ? openSplit : () => controls.layout(preset)}
										role="menuitemradio"
										data-coding-layout-preset={preset}
									>
										{t(label)}
									</Menu.Item>
								);
							})}
							<Menu.Separator />
							<Menu.Item
								disabled={!controls.canEqualize}
								onClick={controls.equalize}
								data-coding-layout-equalize=""
							>
								{t("equalizeLayout")}
							</Menu.Item>
							<Menu.Item
								disabled={controls.reopen === undefined}
								onClick={controls.reopen}
								data-coding-layout-reopen=""
							>
								{t("reopenPane")}
							</Menu.Item>
						</Menu.Popup>
					</Menu.Positioner>
				</Menu.Portal>
			</Menu.Root>
			<Menu.Root popup={actionsPopup}>
				<Tooltip.Root disabled={actionsPopup.open}>
					<Tooltip.Trigger
						render={
							<Menu.Trigger
								render={
									<IconButton
										aria-label={actionsLabel}
										data-coding-pane-actions=""
										density="compact"
										hierarchy="tertiary"
									/>
								}
							/>
						}
					>
						<MoreHorizIcon />
					</Tooltip.Trigger>
					<Tooltip.Portal>
						<Tooltip.Positioner>
							<Tooltip.Popup data-coding-tip="">{actionsLabel}</Tooltip.Popup>
						</Tooltip.Positioner>
					</Tooltip.Portal>
				</Tooltip.Root>
				<Menu.Portal>
					<Menu.Positioner align="end" sideOffset={4}>
						<Menu.Popup>
							<Menu.LinkItem
								closeOnClick
								href={links.href({ kind: "workspace", workspace: session }, SESSION_SETTINGS_DESTINATION)}
								icon={<SettingsIcon />}
							>
								{t("openSettings")}
							</Menu.LinkItem>
							<Menu.Item icon={<CloseIcon />} onClick={controls.close} data-coding-close-pane="">
								{t("closePane")}
							</Menu.Item>
						</Menu.Popup>
					</Menu.Positioner>
				</Menu.Portal>
			</Menu.Root>
		</header>
	);
}

function usePaneHeading(session: SessionId) {
	const { t } = useMessages(messages);
	const names = useNames();
	const { info, project, row, unavailable } = usePaneRow(session);
	const projectName = project === undefined ? undefined : names.place(project.kind, project.name);
	const host = hostOf(row?.summary ?? null);
	const status = row === undefined ? "idle" : markOf(row);
	const request = useRequestAt(session);
	return {
		name: info?.name ?? t(unavailable ? "notAvailable" : "loading"),
		context: [projectName, host].filter(Boolean).join(" · "),
		parent: info?.parent ?? undefined,
		status: status !== "failed" && request !== undefined ? ("needs-you" as const) : status,
		reason: row === undefined ? undefined : reasonOf(row),
	};
}

function usePaneRow(session: SessionId) {
	const held = useWorkspace(session, ACTIVITY);
	const { info, activity } = held.kind === "ready" ? held.held.data : {};
	const parent = useWorkspace(info?.parent ?? undefined, INFO);
	const project = parent.kind === "ready" ? parent.held : undefined;
	// The parent's child row carries the viewer's marks, just as it does in the rail.
	const presence = useWatch(project?.plain.children)?.rows.find(({ workspace }) => workspace === session)?.presence;
	return {
		info,
		project: project?.data.info,
		row: presence?.kind === "present" ? presence : activity && { ...activity, marks: {} },
		unavailable: held.kind === "unavailable",
	};
}
