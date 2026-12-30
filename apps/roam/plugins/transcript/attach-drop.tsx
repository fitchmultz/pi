// `AttachDrop`: a conversation's view as a drop zone for files and mentions (Max's Composer spec).
// A drop of files on the composer's field is Elanor's own (it takes it first). Mentions from this page's origin are
// taken while the drop is captured, before Elanor's field would insert the drag's text; mentions it can't read (from
// another origin) are left to the field. The scrim takes no pointer: the drag's events reach what is under it, and
// leaving the view is a leave whose next element is outside it.

import type { MentionPart } from "@earendil-works/pi-roam/v1/mentions";
import { LinkIcon, UploadFileIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { carriesMentions, droppedMentions } from "@earendil-works/pi-roam/v1/web/mentions";
import {
	type DragEvent,
	type ClipboardEvent as ReactClipboardEvent,
	useCallback,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import styles from "./attach-drop.module.css";
import { mentionChip } from "./chips.tsx";
import type { AttachDropProps, ComposerHandle, ComposerSegment } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { normalizePastedFiles } from "./uploads.ts";

/** What is dragged over the zone that it takes: files to attach, or mentions to insert. */
type Taken = "files" | "mentions";

type MountedZone = {
	readonly visible: () => boolean;
	readonly canAttach: () => boolean;
};

/** Mounted `AttachDropZone` instances and their most-recently-interacted order (latest last). */
const mountedZones = new Map<symbol, MountedZone>();
let activeOrder: symbol[] = [];

/** The drop and view-level paste zone (see the file's head). */
export function AttachDropZone({ to, children }: AttachDropProps) {
	const { t } = useMessages(messages);
	const zoneRef = useRef<HTMLDivElement>(null);
	const zoneId = useRef<symbol | undefined>(undefined);
	if (zoneId.current === undefined) zoneId.current = Symbol("attach-drop-zone");
	const id = zoneId.current;
	// What is dragged over the zone (`undefined`: nothing it takes).
	const [over, setOver] = useState<Taken>();
	const handlePaste = useCallback(
		(event: ClipboardEvent | ReactClipboardEvent<HTMLDivElement>) => {
			if (event.defaultPrevented) return;
			const attach = to.current?.attach;
			if (attach === undefined || isEditableTarget(event.target)) return;
			const files = clipboardFiles(event.clipboardData);
			if (files.length === 0) return;
			event.preventDefault();
			attach(normalizePastedFiles(files));
		},
		[to],
	);
	useLayoutEffect(() => {
		const zone = zoneRef.current;
		const isVisible = () => {
			const current = zoneRef.current;
			if (!current?.isConnected || current.closest("[hidden], [inert]") !== null) return false;
			return typeof current.checkVisibility === "function"
				? current.checkVisibility({ visibilityProperty: true })
				: getComputedStyle(current).display !== "none" && getComputedStyle(current).visibility !== "hidden";
		};
		mountedZones.set(id, {
			visible: isVisible,
			canAttach: () => to.current?.attach !== undefined,
		});
		const markActive = () => {
			activeOrder = [...activeOrder.filter((entry) => entry !== id), id];
		};
		const onDocumentPaste = (event: ClipboardEvent) => {
			if (event.target !== document.body && event.target !== document.documentElement) return;
			if (!isVisible() || to.current?.attach === undefined) return;
			let activeTarget: symbol | undefined;
			for (let i = activeOrder.length - 1; i >= 0; i--) {
				const candidate = activeOrder[i]!;
				const entry = mountedZones.get(candidate);
				if (entry?.visible()) {
					if (!entry.canAttach()) return;
					activeTarget = candidate;
					break;
				}
			}
			if (activeTarget !== undefined) {
				if (activeTarget !== id) return;
			} else {
				let attachableVisible = 0;
				for (const entry of mountedZones.values()) {
					if (entry.visible() && entry.canAttach()) attachableVisible += 1;
				}
				if (attachableVisible !== 1) return;
			}
			handlePaste(event);
		};
		zone?.addEventListener("pointerdown", markActive, true);
		zone?.addEventListener("focusin", markActive, true);
		document.addEventListener("paste", onDocumentPaste);
		return () => {
			zone?.removeEventListener("pointerdown", markActive, true);
			zone?.removeEventListener("focusin", markActive, true);
			document.removeEventListener("paste", onDocumentPaste);
			mountedZones.delete(id);
			activeOrder = activeOrder.filter((entry) => entry !== id);
		};
	}, [handlePaste, id, to]);
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: a drop/paste zone for the view; Attach and `@` are the keyboard's ways.
		<div
			className={styles.zone}
			data-attach-drop=""
			ref={zoneRef}
			onDragLeave={(event) => {
				// Leaving the zone itself, not crossing its children.
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(undefined);
			}}
			onDragOverCapture={(event) => {
				// An ancestor already claimed this location, e.g. the pane's split edge.
				if (!event.defaultPrevented) return;
				setOver(undefined);
				event.stopPropagation();
			}}
			onDragOver={(event) => {
				// The composer no longer attaching mid-drag (its attach part gone, or no composer): the scrim goes too.
				const taken = takes(event, to.current);
				setOver(taken);
				if (taken === undefined) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "copy";
			}}
			onDropCapture={(event) => {
				const composer = to.current;
				const mentions = composer === null ? undefined : droppedMentions(event.dataTransfer)?.mentions;
				if (mentions === undefined) return;
				// Taken before Elanor's field, whose own drop would insert the drag's text.
				event.preventDefault();
				event.stopPropagation();
				setOver(undefined);
				composer?.insert(chipsOf(mentions));
			}}
			onDrop={(event) => {
				setOver(undefined);
				if (event.defaultPrevented || takes(event, to.current) !== "files") return;
				event.preventDefault();
				to.current?.attach?.([...event.dataTransfer.files]);
			}}
			onPaste={handlePaste}
		>
			{children}
			<div
				aria-hidden="true"
				className={styles.scrim}
				data-attach-drop-scrim={over ?? ""}
				data-shown={over === undefined ? undefined : ""}
			>
				<div className={styles.outline}>
					{over === "mentions" ? <LinkIcon /> : <UploadFileIcon />}
					<span>{t(over === "mentions" ? "dropMentions" : "dropFiles")}</span>
				</div>
			</div>
		</div>
	);
}

/**
 * What the zone takes of the drag `event` for composer `composer`: mentions first, then files the composer attaches.
 */
function takes(event: DragEvent, composer: ComposerHandle | null): Taken | undefined {
	if (composer === null) return undefined;
	if (carriesMentions(event.dataTransfer)) return "mentions";
	return event.dataTransfer.types.includes("Files") && composer.attach !== undefined ? "files" : undefined;
}

/** Dropped mentions as the composer's chips, in their order, a space between them. */
function chipsOf(mentions: readonly MentionPart[]): readonly ComposerSegment[] {
	return mentions.flatMap((mention, at) => {
		const chip = mentionChip(mention);
		return at === 0 ? [chip] : [" ", chip];
	});
}

const NON_TEXT_INPUT_TYPES = new Set([
	"button",
	"checkbox",
	"color",
	"file",
	"hidden",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
]);

/** Whether `target` is inside an editable control whose own paste behavior should not be overridden. */
function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof Element)) return false;
	if (target.closest('[contenteditable]:not([contenteditable="false"])') !== null) return true;
	const field = target.closest("input, textarea, select");
	if (field instanceof HTMLInputElement) {
		return !field.disabled && !field.readOnly && !NON_TEXT_INPUT_TYPES.has(field.type);
	}
	if (field instanceof HTMLTextAreaElement) return !field.disabled && !field.readOnly;
	return field instanceof HTMLSelectElement && !field.disabled;
}

/** Files carried on a clipboard paste event (`files` first, falling back to `items` for screenshot pastes). */
function clipboardFiles(data: DataTransfer | null): File[] {
	if (data === null) return [];
	if (data.files.length > 0) return [...data.files];
	const items: File[] = [];
	for (const item of data.items ?? []) {
		if (item.kind !== "file") continue;
		const file = item.getAsFile();
		if (file !== null) items.push(file);
	}
	return items;
}
