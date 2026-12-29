// The built-in rail footer: Settings and a stable sidebar disclosure.

import { Sidebar, Stack } from "@earendil-works/elanor-react";
import { DockToRightIcon, SettingsIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import styles from "./coding.module.css";
import { messages } from "./messages.ts";
import rail from "./rail.module.css";
import type { RailFootModel } from "./rail-foot.tsx";
import { RailIconButton } from "./rail-icon-button.tsx";

export function RailFootViewImpl({ model }: { readonly model: RailFootModel }) {
	const { t } = useMessages(messages);
	const { frame, settings } = model;
	const compact = frame.kind === "sidebar" && frame.collapsed;
	return (
		<Stack
			align="center"
			className={`${rail.controls} ${styles.railFoot}`}
			data-coding-rail-foot=""
			direction={compact ? "column" : "row"}
			gap="small"
		>
			{settings === undefined ? null : (
				<RailIconButton
					aria-pressed={settings.pressed}
					data-coding-pi-settings={settings.pressed ? "on" : "off"}
					label={t("settings")}
					onClick={settings.toggle}
					side={compact ? "inline-end" : "top"}
				>
					<SettingsIcon />
				</RailIconButton>
			)}
			{frame.kind === "sidebar" ? (
				<Sidebar.Trigger
					aria-expanded={!compact}
					aria-label={t(compact ? "expandRail" : "collapseRail")}
					// biome-ignore lint/a11y/useValidAriaValues: the disclosure announces aria-expanded instead.
					aria-pressed={undefined}
					className={styles.collapse}
					data-coding-rail-collapse=""
				>
					<DockToRightIcon aria-hidden="true" />
				</Sidebar.Trigger>
			) : null}
		</Stack>
	);
}
