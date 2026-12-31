// Renders inline transcript notices and blocked states with room for recovery actions.

import { Notice } from "@earendil-works/elanor-react";
import { ExpandMoreIcon, InfoIcon, WarningIcon } from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useId, useLayoutEffect, useState } from "react";
import type { NoticeStripProps } from "../contract.web.ts";
import styles from "./rows.module.css";

/** Short notices keep the reading flow; failures keep enough room for the explanation and recovery. */
export function NoticeStripView(props: NoticeStripProps): ReactElement {
	if (props.blocked === true) {
		return <BlockedNotice {...props} />;
	}
	const { blocked: _, tone = "information", text, icon, action, className, live = false, ...rest } = props;
	return (
		<div
			{...rest}
			className={className === undefined ? styles.noticeStrip : `${styles.noticeStrip} ${className}`}
			data-notice={tone}
			data-notice-strip="status"
			role={live ? "status" : rest.role}
		>
			<span className={styles.noticeIcon} aria-hidden="true">
				{icon ?? (tone === "warning" ? <WarningIcon /> : <InfoIcon />)}
			</span>
			<NoticeText text={text} />
			{action === undefined ? null : (
				<button
					type="button"
					className={styles.noticeAction}
					data-notice-action={action.key}
					onClick={action.onPress}
				>
					{action.label}
				</button>
			)}
		</div>
	);
}

function BlockedNotice(props: Extract<NoticeStripProps, { blocked: true }>) {
	const { blocked: _, tone = "negative", text, icon, detail, actions, className, live = false, ...rest } = props;
	return (
		<Notice.Root
			{...rest}
			className={className === undefined ? styles.noticeBox : `${styles.noticeBox} ${className}`}
			data-notice={tone}
			data-notice-strip="blocked"
			defaultOpen
			live={live}
			semantic={tone}
		>
			<Notice.Icon>{icon}</Notice.Icon>
			<Notice.Title>{text}</Notice.Title>
			{actions === undefined || actions.length === 0 ? null : (
				<Notice.Actions>
					{actions.map((action) => (
						<Notice.Action key={action.key} data-notice-action={action.key} onClick={action.onPress}>
							{action.label}
						</Notice.Action>
					))}
				</Notice.Actions>
			)}
			{detail === null || detail === undefined ? null : <Notice.Detail>{detail}</Notice.Detail>}
		</Notice.Root>
	);
}

/** Only a notice that runs out of room needs a disclosure. The words themselves remain its accessible name. */
function NoticeText({ text }: { readonly text: string }) {
	const [label, setLabel] = useState<HTMLSpanElement | null>(null);
	const [cut, setCut] = useState(false);
	const [open, setOpen] = useState(false);
	const id = useId();
	useLayoutEffect(() => {
		if (label === null) {
			return;
		}
		const measure = () => {
			// Measure as one line, using the space the words would have without the chevron.
			label.removeAttribute("data-open");
			const parent = label.parentElement;
			const clipped =
				text !== "" &&
				label.scrollWidth > (parent instanceof HTMLButtonElement ? parent.clientWidth : label.clientWidth);
			if (open) {
				label.setAttribute("data-open", "true");
				if (!clipped) {
					setOpen(false);
				}
			}
			setCut(clipped);
		};
		measure();
		const resize = new ResizeObserver(measure);
		resize.observe(label);
		return () => resize.disconnect();
	}, [label, open, text]);
	const words = (
		<span id={id} ref={setLabel} className={styles.noticeText} data-open={open || undefined}>
			{text}
		</span>
	);
	return cut || open ? (
		<button
			type="button"
			className={styles.noticeTextToggle}
			aria-expanded={open}
			aria-controls={id}
			onClick={() => setOpen(!open)}
		>
			{words}
			<ExpandMoreIcon aria-hidden="true" className={styles.fold} />
		</button>
	) : (
		words
	);
}
