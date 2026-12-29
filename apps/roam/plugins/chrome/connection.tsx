// The page's connection to its server, separate from the host's machine status.
// When disconnected/waiting, the status becomes interactive with a Reconnect now button that immediately wakes
// Chord's connection loop to retry without waiting out the backoff timer.

import { Button } from "@earendil-works/elanor-react";
import type { ConnectionState } from "@earendil-works/pi-roam/v1";
import { CloudOffIcon, CloudSyncIcon, PageConnection, useMessages, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { messages } from "./messages.ts";
import styles from "./top-bar.module.css";

const SHOWN = {
	connecting: { word: "connecting", Icon: CloudSyncIcon },
	waiting: { word: "offline", Icon: CloudOffIcon },
} as const;

/** Keep the live region mounted and empty until a disconnect, so its first change is announced too. */
export function ConnectionStatus() {
	const { t } = useMessages(messages);
	const state: ConnectionState | undefined = useRegistry(PageConnection);
	const disconnected = state === "connected" ? undefined : state;
	const shown = disconnected === undefined ? undefined : SHOWN[disconnected];
	const text = shown && t(shown.word);
	const interactive = disconnected === "waiting";
	const reconnect = () => {
		window.dispatchEvent(new Event("online"));
	};
	return (
		<output
			className={styles.status}
			data-connection={disconnected}
			data-connection-interactive={interactive ? "" : undefined}
			aria-label={text}
			aria-live="polite"
		>
			{shown && <shown.Icon />}
			{text && <span className={styles.label}>{text}</span>}
			{interactive ? (
				<Button
					aria-label={t("reconnectNow")}
					className={styles.reconnect}
					data-connection-reconnect=""
					density="compact"
					hierarchy="tertiary"
					onClick={reconnect}
				>
					<span className={styles.reconnectLabel}>{t("reconnectNow")}</span>
				</Button>
			) : null}
		</output>
	);
}
