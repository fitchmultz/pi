// The host's labelled code and output panel, used by steps and tool-card details.

import { Button, CodeSnippet, CopyButton } from "@earendil-works/elanor-react";
import { CodeText, ExpandLessIcon, ExpandMoreIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { StepCode, ToolCardPanelProps } from "./contract.web.ts";
import { messages } from "./messages.ts";
import styles from "./step-code.module.css";

const PREVIEW_LINES = 12;

/** A step's labelled input, output, or error. */
export function CodeSection({
	label,
	code,
	error,
}: {
	readonly label: ReactNode;
	readonly code: StepCode;
	readonly error?: boolean;
}) {
	return <ToolCardPanelView {...code} label={label} error={error} />;
}

/** Draw at most twelve source lines until opened, and also cap the height if those lines wrap. */
export function ToolCardPanelView(props: ToolCardPanelProps) {
	const { label, code, language, error, keep = "start", prompt, copy, renderCode, className, ...section } = props;
	const { t } = useMessages(messages);
	const [open, setOpen] = useState(false);
	const [wrapped, setWrapped] = useState(false);
	const content = useRef<HTMLSpanElement>(null);
	const id = useId();
	const lines = useMemo(() => {
		if (code === "") return [];
		// A terminal newline ends the last line; it does not start a line of its own.
		return (code.endsWith("\n") ? code.slice(0, -1) : code).split("\n");
	}, [code]);
	const cut = lines.length > PREVIEW_LINES;
	const shown = useMemo(
		() => (open || !cut ? lines : keep === "start" ? lines.slice(0, PREVIEW_LINES) : lines.slice(-PREVIEW_LINES)),
		[open, cut, lines, keep],
	);
	useEffect(() => {
		const element = content.current;
		if (cut || element === null) return;
		const resize = new ResizeObserver(([entry]) => {
			const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
			const nextWrapped = entry!.contentRect.height > PREVIEW_LINES * lineHeight + 0.5;
			setWrapped(nextWrapped);
			if (!nextWrapped) setOpen(false);
		});
		resize.observe(element);
		return () => resize.disconnect();
	}, [cut]);
	useEffect(() => {
		const element = content.current;
		const preview = element?.parentElement;
		if (open || element === null || preview === undefined || preview === null) return;
		// A link in a wrapped line can receive focus beyond the visible preview.
		const reveal = (event: FocusEvent) => {
			if (!(event.target instanceof HTMLElement)) return;
			const target = event.target.getBoundingClientRect();
			const view = preview.getBoundingClientRect();
			if (target.bottom > view.bottom || target.top < view.top) setOpen(true);
		};
		element.addEventListener("focusin", reveal);
		return () => element.removeEventListener("focusin", reveal);
	}, [open]);
	const more = cut || wrapped;
	return (
		<section
			{...section}
			className={className === undefined ? styles.panel : `${styles.panel} ${className}`}
			data-tool-card-panel=""
			data-step-error={error === true ? "" : undefined}
		>
			<div className={styles.head}>
				<span className={styles.label}>{label}</span>
				<CopyButton
					className={styles.copy}
					value={copy ?? code}
					aria-label={t("copy")}
					density="compact"
					hierarchy="tertiary"
				/>
			</div>
			<CodeSnippet className={styles.snippet} data-language={language}>
				{prompt}
				<span
					id={id}
					className={styles.preview}
					data-keep={keep}
					data-step-code={open ? "open" : more ? "cut" : "whole"}
				>
					<span ref={content} className={styles.code}>
						{renderCode === undefined ? (
							<CodeText code={shown.join("\n")} language={language} />
						) : (
							renderCode(shown)
						)}
					</span>
				</span>
			</CodeSnippet>
			{more || open ? (
				<Button
					className={styles.toggle}
					hierarchy="tertiary"
					semantic="neutral"
					density="compact"
					iconEnd={open ? <ExpandLessIcon /> : <ExpandMoreIcon />}
					aria-controls={id}
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					{open ? t("showLess") : t("showAll")}
				</Button>
			) : null}
		</section>
	);
}
