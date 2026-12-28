// Message and result attachments share the transcript's URL cache and cancellation with the picture grid.

import { Button, FileCard, IconButton } from "@earendil-works/elanor-react";
import { lastName } from "@earendil-works/pi-roam/v1";
import type { MediaReference } from "@earendil-works/pi-roam/v1/sessions";
import { DescriptionIcon, DownloadIcon, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import {
	type MouseEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { attachmentsOf, type Content, imagesOf } from "../content.ts";
import { messages } from "../messages.ts";
import { type AttachmentIntent as Intent, occurrence } from "../picture-urls.ts";
import { useTranscript } from "../transcript-context.ts";
import { Images } from "./images.tsx";
import styles from "./media.module.css";

/** A message's pictures, players, and documents. */
export function Media({ content }: { readonly content: Content | undefined }): ReactNode {
	return (
		<>
			<Images images={imagesOf(content)} />
			<Attachments items={attachmentsOf(content)} />
		</>
	);
}

/** Playable media and documents from a message or a tool result. */
export function Attachments({
	items,
	file,
}: {
	readonly items: readonly MediaReference[] | undefined;
	readonly file?: string | undefined;
}): ReactNode {
	return items?.map((item) => {
		return <Attachment key={occurrence(item)} item={item} file={file} />;
	});
}

function canPreview(item: MediaReference): boolean {
	// Older browsers don't advertise viewer support. Only explicit refusal rules it out.
	const browser: Partial<Pick<Navigator, "pdfViewerEnabled">> = navigator;
	return item.mimeType === "application/pdf" && browser.pdfViewerEnabled !== false;
}

function playerFor(item: MediaReference) {
	return item.type === "audio" || item.type === "video" ? item.type : undefined;
}

/** Hold the keyboard's place when this action is about to be replaced. */
function anchorFocus(event: MouseEvent, card: RefObject<HTMLElement | null>) {
	if (event.detail === 0 && event.currentTarget === document.activeElement) {
		card.current?.focus({ preventScroll: true });
	}
}

function Attachment({ item, file }: { readonly item: MediaReference; readonly file: string | undefined }) {
	const { t } = useMessages(messages);
	const { pictureUrls } = useTranscript();
	const [requested, setRequested] = useState(() => pictureUrls.pending(item));
	const card = useRef<HTMLElement>(null);
	const request = (intent: Intent) => (event: MouseEvent) => {
		anchorFocus(event, card);
		setRequested(intent);
	};
	const name = item.filename ?? (file === undefined ? undefined : lastName(file));
	const label = name ?? item.mimeType;
	return (
		<FileCard.Root
			ref={card}
			tabIndex={-1}
			className={styles.card}
			data-transcript-attachment={item.type}
			defaultExpanded
		>
			<FileCard.Icon>
				<DescriptionIcon />
			</FileCard.Icon>
			<FileCard.Title>{label}</FileCard.Title>
			{item.size !== undefined && <FileCard.Description>{t("fileSize", item.size)}</FileCard.Description>}
			{requested !== undefined ? (
				<LoadedAttachment card={card} item={item} label={label} name={name} intent={requested} />
			) : (
				<FileCard.Actions>
					{playerFor(item) !== undefined && (
						<Button density="compact" hierarchy="secondary" data-media-action="play" onClick={request("play")}>
							{t("playMedia")}
						</Button>
					)}
					{canPreview(item) && (
						<Button
							density="compact"
							hierarchy="secondary"
							data-media-action="preview"
							onClick={request("preview")}
						>
							{t("previewPdf")}
						</Button>
					)}
					<IconButton
						hierarchy="tertiary"
						aria-label={t("pictureDownload")}
						data-media-action="download"
						onClick={request("download")}
					>
						<DownloadIcon />
					</IconButton>
				</FileCard.Actions>
			)}
		</FileCard.Root>
	);
}

function PdfAction({
	src,
	preview,
	show,
}: {
	readonly src: string;
	readonly preview: boolean;
	readonly show: (event: MouseEvent) => void;
}) {
	const { t } = useMessages(messages);
	return preview ? (
		<a href={src} className={styles.open} target="_blank" rel="noopener noreferrer">
			{t("pictureOpen")}
		</a>
	) : (
		<Button density="compact" hierarchy="secondary" data-media-action="preview" onClick={show}>
			{t("previewPdf")}
		</Button>
	);
}

function LoadedAttachment({
	card,
	item,
	label,
	name,
	intent,
}: {
	readonly card: RefObject<HTMLElement | null>;
	readonly item: MediaReference;
	readonly label: string;
	readonly name: string | undefined;
	readonly intent: Intent;
}) {
	const { t } = useMessages(messages);
	const { pictureUrls: urls, feed } = useTranscript();
	const action = useAction(feed);
	const run = useEffectEvent(action.overlap.bind(action));
	useEffect(() => urls.holdAttachment(item, run, intent), [urls, item, intent]);
	const state = useSyncExternalStore(urls.subscribe, () => urls.state(item));
	const [decodeFailure, setDecodeFailure] = useState<string>();
	const player = useRef<HTMLVideoElement>(null);
	const [preview, setPreview] = useState(intent === "preview");
	const download = useRef<HTMLAnchorElement>(null);
	const performed = useRef(false);
	useEffect(() => {
		const root = card.current;
		if (root !== null && document.activeElement === root && state.kind !== "loading") {
			const control = root.querySelector<HTMLElement>('button, a[target="_blank"]');
			const ready = intent === "play" && decodeFailure === undefined ? player.current : download.current;
			const target = preview ? control : (ready ?? control);
			target?.focus({ preventScroll: true });
		}
	}, [card, intent, preview, state, decodeFailure]);
	useEffect(() => {
		if (state.kind !== "media" || performed.current) {
			return;
		}
		performed.current = true;
		urls.performed(item);
		switch (intent) {
			case "download":
				download.current?.click();
				break;
			case "play":
				// A browser may require another gesture after a long fetch. The native controls remain available.
				player.current?.play().catch(() => undefined);
				break;
			case "preview":
				break;
		}
	}, [state, intent, urls, item]);
	if (state.kind === "failed") {
		return (
			<>
				<FileCard.Actions>
					<Button
						density="compact"
						hierarchy="secondary"
						onClick={(event) => {
							anchorFocus(event, card);
							urls.retry(item, action.overlap.bind(action));
						}}
					>
						{t("retry")}
					</Button>
				</FileCard.Actions>
				<FileCard.Media>
					<output className={styles.notice} data-transcript-media="failed">
						{state.placeholder ?? t("statusError")}
					</output>
				</FileCard.Media>
			</>
		);
	}
	if (state.kind !== "media") {
		return (
			<FileCard.Actions>
				<output className={styles.loading}>{t("loading")}</output>
			</FileCard.Actions>
		);
	}
	const Player = playerFor(item);
	const failed = decodeFailure === state.src;
	return (
		<>
			<FileCard.Actions data-transcript-media={item.type}>
				{canPreview(item) && (
					<PdfAction
						src={state.src}
						preview={preview}
						show={(event) => {
							anchorFocus(event, card);
							setPreview(true);
						}}
					/>
				)}
				<a
					className={styles.download}
					ref={download}
					href={state.src}
					download={name ?? ""}
					aria-label={t("pictureDownload")}
				>
					<DownloadIcon />
				</a>
			</FileCard.Actions>
			{(Player !== undefined || preview) && (
				<FileCard.Media showLessLabel={t("showLess")} showMoreLabel={t("showMore")}>
					<div className={styles.media} data-transcript-media={failed ? "failed" : item.type}>
						{failed && (
							<output className={styles.notice}>
								{t(Player === "audio" ? "audioDecodeFailed" : "videoDecodeFailed")}
							</output>
						)}
						{Player !== undefined && !failed && (
							<Player
								ref={player}
								aria-label={label}
								controls
								playsInline
								preload="metadata"
								src={state.src}
								onError={() => {
									if (document.activeElement === player.current) {
										card.current?.focus({ preventScroll: true });
									}
									setDecodeFailure(state.src);
								}}
							/>
						)}
						{preview && <iframe className={styles.preview} title={label} src={state.src} />}
					</div>
				</FileCard.Media>
			)}
		</>
	);
}
