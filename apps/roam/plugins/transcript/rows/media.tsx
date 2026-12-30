// Message and result attachments share the transcript's URL cache and cancellation with the picture grid.

import { Button, Chip, FileCard, IconButton, SegmentedControl } from "@earendil-works/elanor-react";
import { lastName } from "@earendil-works/pi-roam/v1";
import type { MediaReference } from "@earendil-works/pi-roam/v1/sessions";
import {
	AudioFileIcon,
	DescriptionIcon,
	DownloadIcon,
	PictureAsPdfIcon,
	useAction,
	useMessages,
	VideoFileIcon,
} from "@earendil-works/pi-roam/v1/web";
import {
	type MouseEvent,
	type ReactNode,
	type RefObject,
	type SyntheticEvent,
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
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

function fileIcon(item: MediaReference) {
	switch (item.type) {
		case "audio":
			return <AudioFileIcon />;
		case "video":
			return <VideoFileIcon />;
		case "document":
			return item.mimeType === "application/pdf" ? <PictureAsPdfIcon /> : <DescriptionIcon />;
		case "image":
			return <DescriptionIcon />;
	}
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
	const [duration, setDuration] = useState<number>();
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
			<FileCard.Icon>{fileIcon(item)}</FileCard.Icon>
			<div className={styles.header}>
				<FileCard.Title className={styles.title}>{label}</FileCard.Title>
				<Metadata item={item} duration={duration} />
			</div>
			{requested !== undefined ? (
				<LoadedAttachment
					card={card}
					item={item}
					label={label}
					name={name}
					intent={requested}
					onDuration={setDuration}
				/>
			) : (
				<FileCard.Actions>
					{playerFor(item) !== undefined && (
						<Button
							className={styles.action}
							density="compact"
							hierarchy="secondary"
							data-media-action="play"
							onClick={request("play")}
						>
							{t("playMedia")}
						</Button>
					)}
					{canPreview(item) && (
						<Button
							className={styles.action}
							density="compact"
							hierarchy="secondary"
							data-media-action="preview"
							onClick={request("preview")}
						>
							{t("previewPdf")}
						</Button>
					)}
					<IconButton
						className={styles.action}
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

function Metadata({ item, duration }: { readonly item: MediaReference; readonly duration: number | undefined }) {
	const { t } = useMessages(messages);
	const seconds = duration ?? item.durationSec;
	const metadata: string[] = [];
	if (playerFor(item) !== undefined && seconds !== null && seconds !== undefined) {
		metadata.push(t("mediaDuration", seconds));
	}
	if (item.mimeType === "application/pdf" && item.pageCount !== null && item.pageCount !== undefined) {
		metadata.push(t("pdfPages", item.pageCount));
	}
	if (item.size !== undefined) {
		metadata.push(t("fileSize", item.size));
	}
	return metadata.length === 0 ? null : (
		<FileCard.Description className={styles.metadata}>
			{metadata.map((text) => (
				<Chip.Root key={text} variant="soft" density="compact">
					<Chip.Label>{text}</Chip.Label>
				</Chip.Root>
			))}
		</FileCard.Description>
	);
}

function PdfAction({
	src,
	preview,
	show,
	open,
}: {
	readonly src: string;
	readonly preview: boolean;
	readonly show: (event: MouseEvent) => void;
	readonly open: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
	const { t } = useMessages(messages);
	return preview ? (
		<a href={src} className={styles.open} target="_blank" rel="noopener noreferrer" onClick={open} onAuxClick={open}>
			{t("pictureOpen")}
		</a>
	) : (
		<Button
			className={styles.action}
			density="compact"
			hierarchy="secondary"
			data-media-action="preview"
			onClick={show}
		>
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
	onDuration,
}: {
	readonly card: RefObject<HTMLElement | null>;
	readonly item: MediaReference;
	readonly label: string;
	readonly name: string | undefined;
	readonly intent: Intent;
	readonly onDuration: (seconds: number | undefined) => void;
}) {
	const { t } = useMessages(messages);
	const { pictureUrls: urls } = useTranscript();
	const action = useAction(urls.owner);
	const run = useEffectEvent(action.overlap.bind(action));
	useEffect(() => urls.holdAttachment(item, run, intent), [urls, item, intent]);
	const state = useSyncExternalStore(urls.subscribe, () => urls.state(item));
	const [decodeFailure, setDecodeFailure] = useState<string>();
	const playerRef = useRef<HTMLMediaElement>(null);
	const [preview, setPreview] = useState(false);
	const download = useRef<HTMLAnchorElement>(null);
	const performed = useRef(false);
	const pendingDownload = useRef(false);
	const pendingPreview = useRef(false);
	const pendingTab = useRef<Window | null>(null);
	const previewPdf = useCallback(() => {
		pendingPreview.current = urls.refreshLink(item);
		if (!pendingPreview.current) {
			setPreview(true);
		}
	}, [urls, item]);
	function follow(event: MouseEvent<HTMLAnchorElement>) {
		if (event.button > 1 || !urls.refreshLink(item)) {
			return;
		}
		event.preventDefault();
		if (event.currentTarget === download.current) {
			pendingDownload.current = true;
		} else if (!pendingTab.current || pendingTab.current.closed) {
			// Reserve the tab during the gesture. Browsers may block window.open after the address arrives.
			const tab = window.open("about:blank", "_blank");
			if (tab) {
				tab.opener = null;
			}
			pendingTab.current = tab;
		}
	}
	useEffect(() => () => pendingTab.current?.close(), []);
	useEffect(() => {
		if (state.kind === "loading") {
			return;
		}
		const tab = pendingTab.current;
		pendingTab.current = null;
		if (tab && !tab.closed) {
			if (state.kind === "media") {
				tab.location.replace(state.src);
			} else {
				tab.close();
			}
		}
		if (pendingDownload.current) {
			pendingDownload.current = false;
			download.current?.click();
		}
		if (pendingPreview.current && state.kind === "media") {
			pendingPreview.current = false;
			setPreview(true);
		}
	}, [state]);
	useEffect(() => {
		const root = card.current;
		if (root !== null && document.activeElement === root && state.kind !== "loading") {
			if (intent === "preview" && !preview && state.kind === "media") {
				return;
			}
			const control = root.querySelector<HTMLElement>('button, a[target="_blank"]');
			const ready = intent === "play" && decodeFailure === undefined ? playerRef.current : download.current;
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
				playerRef.current?.play().catch(() => undefined);
				break;
			case "preview":
				previewPdf();
				break;
		}
	}, [state, intent, urls, item, previewPdf]);
	if (state.kind === "failed") {
		return (
			<>
				<FileCard.Actions>
					<Button
						className={styles.action}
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
	const kind = playerFor(item);
	const failed = decodeFailure === state.src;
	return (
		<>
			<FileCard.Actions data-transcript-media={item.type}>
				{canPreview(item) && (
					<PdfAction
						src={state.src}
						preview={preview}
						open={follow}
						show={(event) => {
							anchorFocus(event, card);
							previewPdf();
						}}
					/>
				)}
				<a
					className={styles.download}
					ref={download}
					href={state.src}
					download={name ?? ""}
					onClick={follow}
					onAuxClick={follow}
					aria-label={t("pictureDownload")}
				>
					<DownloadIcon />
				</a>
			</FileCard.Actions>
			{(kind !== undefined || preview) && (
				<FileCard.Media showLessLabel={t("showLess")} showMoreLabel={t("showMore")}>
					<div className={styles.media} data-transcript-media={failed ? "failed" : item.type}>
						{failed && (
							<output className={styles.notice}>
								{t(kind === "audio" ? "audioDecodeFailed" : "videoDecodeFailed")}
							</output>
						)}
						{kind !== undefined && !failed && (
							<Playback
								kind={kind}
								playerRef={playerRef}
								label={label}
								src={state.src}
								onDuration={onDuration}
								onError={(event) => {
									if (urls.recover(item, state.src)) {
										return;
									}
									if (event.currentTarget.parentElement?.contains(document.activeElement) === true) {
										card.current?.focus({ preventScroll: true });
									}
									setDecodeFailure(state.src);
								}}
							/>
						)}
						{preview && (
							<iframe
								className={styles.preview}
								title={label}
								src={state.src}
								onError={() => urls.recover(item, state.src)}
							/>
						)}
					</div>
				</FileCard.Media>
			)}
		</>
	);
}

function Playback({
	kind: Player,
	playerRef,
	label,
	src,
	onDuration,
	onError,
}: {
	readonly kind: "audio" | "video";
	readonly playerRef: RefObject<HTMLMediaElement | null>;
	readonly label: string;
	readonly src: string;
	readonly onDuration: (seconds: number | undefined) => void;
	readonly onError: (event: SyntheticEvent<HTMLMediaElement>) => void;
}) {
	const { t } = useMessages(messages);
	const [speed, setSpeed] = useState(1);
	// A withdrawn upload can make the browser reopen the same bytes through another signed address.
	// Read the old player before changing src: changing it resets the seek position and playback rate.
	useLayoutEffect(() => {
		const element = playerRef.current;
		if (element === null) {
			return;
		}
		const { currentTime, playbackRate, paused } = element;
		element.src = src;
		if (currentTime > 0) {
			element.currentTime = currentTime;
		}
		element.playbackRate = playbackRate;
		if (!paused) {
			void element.play().catch(() => undefined);
		}
	}, [playerRef, src]);
	function readDuration({ currentTarget }: SyntheticEvent<HTMLMediaElement>) {
		onDuration(Number.isFinite(currentTarget.duration) ? currentTarget.duration : undefined);
	}
	return (
		<>
			<Player
				ref={(element) => {
					playerRef.current = element;
				}}
				aria-label={label}
				controls
				playsInline
				preload="metadata"
				onLoadedMetadata={readDuration}
				onDurationChange={readDuration}
				onRateChange={(event) => setSpeed(event.currentTarget.playbackRate)}
				onError={onError}
			/>
			<div className={styles.speed}>
				<span>{t("playbackSpeed")}</span>
				<SegmentedControl.Root
					aria-label={t("playbackSpeed")}
					value={[String(speed)]}
					onValueChange={(selection) => {
						const next = selection.at(0);
						if (next === undefined || playerRef.current === null) {
							return;
						}
						const rate = Number(next);
						if (!Number.isFinite(rate)) {
							return;
						}
						playerRef.current.preservesPitch = true;
						playerRef.current.playbackRate = rate;
					}}
				>
					{[1, 1.25, 1.5, 2].map((rate) => (
						<SegmentedControl.Item key={rate} value={String(rate)}>
							{t("playbackRate", rate)}
						</SegmentedControl.Item>
					))}
				</SegmentedControl.Root>
			</div>
		</>
	);
}
