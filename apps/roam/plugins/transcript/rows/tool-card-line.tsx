// Shares the tool title, status, and elapsed time across transcript rows and step summaries.

import { useRender } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import type { ReactElement } from "react";
import type { ToolCardLineProps } from "../contract.web.ts";
import { messages } from "../messages.ts";
import styles from "./rows.module.css";

/** The same title layout in a transcript row, ticker item, or steps disclosure. */
export function ToolCardLineView({
	icon,
	children,
	summary,
	durationMs,
	status,
	end,
	render,
}: ToolCardLineProps): ReactElement {
	const { t } = useMessages(messages);
	const line = {
		className: `${styles.toolLine} ${styles.toolLineSize}`,
		"data-tool-card-line": "" as const,
		"data-status": status,
		children: (
			<>
				<span className={styles.toolIcon} data-tool-card-icon="" aria-hidden="true">
					{icon}
				</span>
				<span className={styles.toolTitle} data-tool-card-title="">
					{children}
				</span>
				{summary === undefined ? null : (
					<span
						className={styles.toolSummary}
						data-tool-card-summary=""
						data-step-failure={status === "error" || status === "interrupted" ? "" : undefined}
						data-step-ended={status === "cancelled" || status === "parked" ? "" : undefined}
					>
						<span className={styles.hidden}>, </span>
						{summary}
					</span>
				)}
				{durationMs === undefined ? null : (
					<span className={styles.toolTime} data-step-time="">
						<span className={styles.hidden}>, </span>
						{t("stepTime", durationMs)}
					</span>
				)}
				{end === undefined ? null : (
					<span className={styles.toolEnd} data-tool-disclosure="" aria-hidden="true">
						{end}
					</span>
				)}
			</>
		),
	};
	return useRender({ defaultTagName: "span", render, props: line });
}
