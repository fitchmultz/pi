// Send with its menu of Steer and Queue (Max's Composer spec, "Sending while the agent works"), and with chat mode the
// other way (Send to Pi, Send to people).

import { Button, Composer, KeyboardKey, KeyboardShortcut } from "@earendil-works/elanor-react";
import type { SendTo, WhenBusy } from "@earendil-works/pi-roam/v1/sessions";
import { ContextMenu, useMessages, usePopup } from "@earendil-works/pi-roam/v1/web";
import { Fragment, useMemo, useRef } from "react";
import styles from "./composer.module.css";
import { messages } from "./messages.ts";
import { useTouch } from "./touch.ts";

/** The items' keys as a Mac or an iPad names them: symbols side by side. */
const APPLE_KEYS = { send: ["↵"], queue: ["⌥", "↵"], other: ["⌘", "↵"], separator: "" };

/** The items' keys as other keyboards name them: names joined by "+". */
const OTHER_KEYS = { send: ["Enter"], queue: ["Alt", "Enter"], other: ["Ctrl", "Enter"], separator: "+" };

/**
 * Send (or Steer while Pi works and the draft targets Pi) with its menu: each item names its action and recipient
 * unambiguously, matching Enter, Alt+Enter, and Mod+Enter across direct mode and chat mode.
 */
export function SendMenu({
	sendAs,
	other,
	disabled,
	working,
	targetsAgent,
}: {
	readonly sendAs: (whenBusy: WhenBusy, to?: SendTo, fromClick?: boolean) => void;
	readonly other: SendTo | undefined;
	/** Nothing is written: Send is disabled and the menu doesn't open. */
	readonly disabled: boolean;
	/** Whether the agent is currently working. */
	readonly working: boolean;
	/** Whether the default Send / Enter action targets Pi (false in chat mode without @Pi). */
	readonly targetsAgent: boolean;
}) {
	const { t } = useMessages(messages);
	const touch = useTouch();
	const actions = Composer.useActions();
	const opened = usePopup();
	// Read in the same event as the change: the press a long press ends with must not send as well.
	const open = useRef(false);
	// The menu's popup, its change noted in `open` as it happens (the spread keeps the answer's link to its overlay).
	const popup = useMemo(
		() => ({
			...opened,
			onOpenChange: (next: boolean) => {
				open.current = next;
				opened.onOpenChange(next);
			},
		}),
		[opened],
	);
	const button = useRef<HTMLButtonElement>(null);
	// Placed against Send, not the pointer (a context menu's default).
	const anchor = useMemo(
		() => ({ getBoundingClientRect: () => button.current?.getBoundingClientRect() ?? new DOMRect() }),
		[],
	);
	const keys = /Mac|iPhone|iPad/.test(navigator.platform) ? APPLE_KEYS : OTHER_KEYS;
	const shortcut = (command: "send" | "queue" | "other") =>
		touch ? undefined : <Keys keys={keys[command]} separator={keys.separator} />;
	const explicitAgentLabel = working ? "steerPi" : "sendToPi";
	const toPeople = (
		<ContextMenu.Item
			className={styles.sendMenuItem}
			data-composer-send-to="people"
			endAdornment={shortcut(targetsAgent ? "other" : "send")}
			onClick={() => sendAs("steer", "people", true)}
		>
			{t("sendToPeople")}
		</ContextMenu.Item>
	);
	return (
		<ContextMenu.Root disabled={disabled} popup={popup}>
			<ContextMenu.Trigger render={<span className={styles.sendMenuTrigger} />}>
				{working && targetsAgent ? (
					<Button
						aria-label={t("steer")}
						className={styles.steerAction}
						data-composer-send=""
						data-composer-steer=""
						density="compact"
						disabled={disabled}
						hierarchy="primary"
						onClick={(event) => {
							if (open.current) {
								event.preventDefault();
								return;
							}
							sendAs("steer", "agent", true);
						}}
						ref={button}
						type="button"
					>
						{t("steer")}
					</Button>
				) : (
					<Composer.Submit
						aria-label={t("send")}
						data-composer-send=""
						disabled={disabled}
						onClick={(event) => {
							if (open.current) {
								event.preventDefault();
							}
						}}
						ref={button}
					/>
				)}
			</ContextMenu.Trigger>
			<ContextMenu.Portal>
				<ContextMenu.Positioner align="end" anchor={anchor} side="top" sideOffset={4}>
					<ContextMenu.Popup
						className={styles.sendMenu}
						data-composer-send-menu=""
						// Back to the text, not to Send (disabled once the message went); not on a touch screen, where the
						// focus would raise the keyboard.
						finalFocus={() => {
							if (!touch) {
								actions.focus({ at: "caret" });
							}
							return false;
						}}
					>
						{!targetsAgent && toPeople}
						<ContextMenu.Item
							className={styles.sendMenuItem}
							data-composer-send-as="steer"
							data-composer-send-to={targetsAgent ? undefined : "agent"}
							endAdornment={shortcut(targetsAgent ? "send" : "other")}
							onClick={() => sendAs("steer", "agent", true)}
						>
							{t(targetsAgent ? "steer" : explicitAgentLabel)}
						</ContextMenu.Item>
						<ContextMenu.Item
							className={styles.sendMenuItem}
							data-composer-send-as="followUp"
							data-composer-send-to={targetsAgent ? undefined : "agent"}
							endAdornment={shortcut("queue")}
							onClick={() => sendAs("followUp", "agent", true)}
						>
							{t(targetsAgent ? "queue" : "queueForPi")}
						</ContextMenu.Item>
						{targetsAgent && other === "people" && toPeople}
					</ContextMenu.Popup>
				</ContextMenu.Positioner>
			</ContextMenu.Portal>
		</ContextMenu.Root>
	);
}

/** An item's keys as keyboard keys, `separator` between them. */
function Keys({ keys, separator }: { readonly keys: readonly string[]; readonly separator: string }) {
	return (
		<KeyboardShortcut>
			{keys.map((key, at) => (
				<Fragment key={key}>
					{at === 0 ? null : separator}
					<KeyboardKey>{key}</KeyboardKey>
				</Fragment>
			))}
		</KeyboardShortcut>
	);
}
