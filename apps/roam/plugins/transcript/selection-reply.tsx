// The transcript's floating Reply action, anchored to a visible line of the browser's text selection.

import { Button } from "@earendil-works/elanor-react";
import { ReplyIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, type RefObject, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { TranscriptProps } from "./contract.web.ts";
import { selectedText } from "./mention-copy.ts";
import { messages } from "./messages.ts";
import { selectionMarkdown } from "./quote-text.ts";
import styles from "./transcript.module.css";

type Anchor = { readonly line: DOMRect; readonly visible: DOMRect };

/** The Reply action is offered only for a transcript with a host that can take a quote. */
export function SelectionReply({
	scroller,
	onQuote,
}: {
	readonly scroller: RefObject<HTMLElement | null>;
	readonly onQuote: NonNullable<TranscriptProps["onQuote"]>;
}): ReactElement | null {
	const { t } = useMessages(messages);
	const [anchor, setAnchor] = useState<Anchor>();
	const floating = useRef<HTMLSpanElement>(null);
	function reply() {
		const passage = transcriptSelection(scroller.current);
		if (passage === undefined) {
			return;
		}
		const { root, selection, range } = passage;
		const markdown = quotedSelection(root, selection, range);
		if (markdown === "") {
			return;
		}
		const original = selection.getRangeAt(0);
		if (onQuote({ kind: "text", markdown }) === false) {
			return;
		}
		// Focusing the composer may already have replaced the selection with a caret. Leave that new caret alone.
		if (selection.rangeCount === 1 && selection.getRangeAt(0) === original) {
			selection.removeAllRanges();
		}
		setAnchor(undefined);
	}
	const keydown = useEffectEvent((event: KeyboardEvent) => {
		const action = anchor === undefined ? undefined : shortcut(event);
		if (action === undefined || transcriptSelection(scroller.current) === undefined) {
			return;
		}
		// These keys belong to the selection. Capture them before a sibling composer can insert ® or take Escape as Stop.
		event.preventDefault();
		event.stopPropagation();
		if (action === "quote") {
			reply();
		} else {
			setAnchor(undefined);
		}
	});

	useEffect(() => {
		let selecting = false;
		const update = () => {
			if (!selecting) {
				setAnchor(anchorOf(scroller.current));
			}
		};
		const down = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Node) || floating.current?.contains(target) === true) {
				return;
			}
			selecting = event.pointerType === "mouse" && event.button === 0 && scroller.current?.contains(target) === true;
			setAnchor(undefined);
		};
		const up = () => {
			if (!selecting) {
				return;
			}
			selecting = false;
			update();
		};
		const dismiss = () => setAnchor(undefined);
		const scroll = (event: Event) => {
			const target = event.target;
			const list = scroller.current;
			if (target instanceof Node && list !== null && (list.contains(target) || target.contains(list))) {
				dismiss();
			}
		};
		document.addEventListener("selectionchange", update);
		document.addEventListener("pointerdown", down, true);
		document.addEventListener("pointerup", up, true);
		document.addEventListener("pointercancel", up, true);
		document.addEventListener("scroll", scroll, true);
		window.addEventListener("keydown", keydown, true);
		window.addEventListener("resize", dismiss);
		return () => {
			document.removeEventListener("selectionchange", update);
			document.removeEventListener("pointerdown", down, true);
			document.removeEventListener("pointerup", up, true);
			document.removeEventListener("pointercancel", up, true);
			document.removeEventListener("scroll", scroll, true);
			window.removeEventListener("keydown", keydown, true);
			window.removeEventListener("resize", dismiss);
		};
	}, [scroller]);
	useLayoutEffect(() => {
		const element = floating.current;
		if (anchor === undefined || element === null) {
			return;
		}
		const parent = element.parentElement;
		if (parent === null) {
			return;
		}
		const { line, visible } = anchor;
		const { x, y } = parent.getBoundingClientRect();
		const { width, height } = element.getBoundingClientRect();
		const left = Math.max(visible.left, Math.min(line.left, visible.right - width));
		const above = line.top - height;
		const top = above >= visible.top ? above : Math.min(line.bottom, visible.bottom - height);
		element.style.left = `${left - x}px`;
		element.style.top = `${Math.max(visible.top, top) - y}px`;
	}, [anchor]);
	return anchor === undefined ? null : (
		<span className={styles.selectionReply} ref={floating}>
			<Button
				aria-keyshortcuts="Alt+R"
				data-transcript-selection-reply=""
				density="compact"
				hierarchy="secondary"
				iconStart={<ReplyIcon aria-hidden="true" />}
				onClick={reply}
				onMouseDown={keepSelection}
				onPointerDown={keepSelection}
				type="button"
			>
				{t("reply")}
			</Button>
		</span>
	);
}

/** A press on Reply must not collapse the selection before its click reads it. */
function keepSelection(event: { readonly preventDefault: () => void }): void {
	event.preventDefault();
}

function shortcut(event: KeyboardEvent): "quote" | "dismiss" | undefined {
	if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) {
		return undefined;
	}
	// A newer modal takes its own keys even if its opening left a selection visible behind it.
	if (event.target instanceof Element && event.target.closest('[role="dialog"]') !== null) {
		return undefined;
	}
	if (event.altKey) {
		// macOS Option+R types ®, so match the physical key.
		return event.code === "KeyR" ? "quote" : undefined;
	}
	return event.key === "Escape" ? "dismiss" : undefined;
}

const INELIGIBLE =
	"[data-composer], input, textarea, select, [contenteditable]:not([contenteditable='false']), button, [role='dialog']";

function isIneligible(node: Node): boolean {
	const element = node instanceof Element ? node : node.parentElement;
	return element !== null && element.closest(INELIGIBLE) !== null;
}

/** Only a nonempty selection entirely in this scroller's transcript content can be quoted. */
function transcriptSelection(
	root: HTMLElement | null,
): { readonly root: HTMLElement; readonly selection: Selection; readonly range: Range } | undefined {
	const selection = document.getSelection();
	if (root === null || selection === null || selection.isCollapsed || selection.rangeCount !== 1) {
		return undefined;
	}
	const range = selection.getRangeAt(0);
	const { startContainer, endContainer } = range;
	if (!root.contains(startContainer) || !root.contains(endContainer)) {
		return undefined;
	}
	if (isIneligible(startContainer) || isIneligible(endContainer) || selection.toString().trim() === "") {
		return undefined;
	}
	return { root, selection, range };
}

/** Keep browser paragraphs and chip copy text in prose; quote only the selected contents of each code block. */
function quotedSelection(root: HTMLElement, selection: Selection, range: Range): string {
	const blocks = [...root.querySelectorAll("pre")].filter(
		(pre) => range.intersectsNode(pre.closest("[data-code-snippet]") ?? pre) && pre.checkVisibility(),
	);
	if (blocks.length === 0) {
		return selectionMarkdown(selectedText(root, selection, range), "text");
	}
	const parts: string[] = [];
	const rest = range.cloneRange();
	for (const pre of blocks) {
		// Elanor puts the language and Copy outside <pre>. Exclude that chrome even if the range crosses it.
		const snippet = pre.closest("[data-code-snippet]") ?? pre;
		const before = rest.cloneRange();
		before.setEndBefore(snippet);
		parts.push(selectionMarkdown(selectedText(root, selection, before), "text"));
		const code = document.createRange();
		code.selectNodeContents(pre);
		if (rest.compareBoundaryPoints(Range.START_TO_START, code) > 0) {
			code.setStart(rest.startContainer, rest.startOffset);
		}
		if (rest.compareBoundaryPoints(Range.END_TO_END, code) < 0) {
			code.setEnd(rest.endContainer, rest.endOffset);
		}
		parts.push(selectionMarkdown(code.toString(), "code"));
		rest.setStartAfter(snippet);
	}
	parts.push(selectionMarkdown(selectedText(root, selection, rest), "text"));
	return parts.filter((part) => part !== "").join("\n\n");
}

/** The first selected line still visible in the transcript, not a rect hidden above the scroller. */
function anchorOf(scroller: HTMLElement | null): Anchor | undefined {
	const passage = transcriptSelection(scroller);
	if (passage === undefined) {
		return undefined;
	}
	const { root, range } = passage;
	const bounds = root.getBoundingClientRect();
	const left = Math.max(0, bounds.left);
	const top = Math.max(0, bounds.top);
	const right = Math.min(document.documentElement.clientWidth, bounds.right);
	const bottom = Math.min(document.documentElement.clientHeight, bounds.bottom);
	if (right <= left || bottom <= top) {
		return undefined;
	}
	const line = [...range.getClientRects()].find(
		(rect) => rect.width > 0 && rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top,
	);
	return line === undefined ? undefined : { line, visible: new DOMRect(left, top, right - left, bottom - top) };
}
