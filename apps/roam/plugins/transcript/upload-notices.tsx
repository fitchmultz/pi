// The composer's notices about a draft's files (Max's Composer spec, "Files"): failed uploads and files left out.
// Each × closes its notice; the failed chips stay negative.
// While a send waits on its files, an active information notice says so with how far they went.

import { Notice } from "@earendil-works/elanor-react";
import { useMessages, useMessageText } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useSyncExternalStore } from "react";
import type { UploadFailure } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { ATTACH_MAX, type DraftUploads } from "./uploads.ts";

/** The limit as people read it; asked for as it is shown: `uploads.ts` and this file import each other. */
const limit = () => {
	const mib = ATTACH_MAX / (1024 * 1024);
	return mib >= 1024 && mib % 1024 === 0 ? `${mib / 1024} GiB` : `${mib} MiB`;
};

const NONE: readonly string[] = [];

/**
 * The notices about `uploads`; `focus` puts the focus back in the field after a ×; `retry` is the failures' Retry
 * (every failed upload again, or for held files a send again).
 */
export function UploadNotices({
	uploads,
	focus,
	retry,
}: {
	readonly uploads: DraftUploads;
	readonly focus: () => void;
	readonly retry: () => void;
}) {
	const { t } = useMessages(messages);
	const failure = useFailureText();
	const { failed, leftOut, stranded = NONE, unheld = NONE } = useSyncExternalStore(uploads.subscribe, uploads.notices);
	const active = useSyncExternalStore(uploads.subscribe, uploads.active);
	const waiting = useSyncExternalStore(uploads.subscribe, uploads.waiting);
	const activeSent = active.reduce((sum, item) => sum + item.sent, 0);
	const activeSize = active.reduce((sum, item) => sum + item.size, 0);
	const canCancelWaiting = waiting !== undefined && uploads.canCancelWaiting();
	return (
		<>
			{waiting === undefined ? null : (
				<Notice.Root active data-upload-waiting="" live semantic="information">
					<Notice.Icon />
					<Notice.Title>{t("sendingOnce", waiting.files)}</Notice.Title>
					<Notice.Count data-upload-progress="">
						{waiting.size > 0 ? t("uploadBytes", waiting.sent, waiting.size) : t("share", 0)}
					</Notice.Count>
					{canCancelWaiting ? (
						<Notice.Actions>
							<Notice.Action
								data-upload-cancel-waiting=""
								onClick={() => {
									uploads.cancelWaiting();
									focus();
								}}
							>
								{t("cancelUploadAction")}
							</Notice.Action>
						</Notice.Actions>
					) : null}
				</Notice.Root>
			)}
			{active.length === 0 ? null : (
				<Notice.Root active data-upload-active="" live semantic="information">
					<Notice.Icon />
					<Notice.Title>
						{active.length === 1 ? t("uploading", active[0]!.name) : t("uploadingFiles", active.length)}
					</Notice.Title>
					<Notice.Count data-upload-progress="">
						{activeSize > 0 ? t("uploadBytes", activeSent, activeSize) : t("fileSize", activeSent)}
					</Notice.Count>
					<Notice.Actions>
						<Notice.Action
							data-upload-cancel-all=""
							onClick={() => {
								uploads.cancelActive();
								focus();
							}}
						>
							{t("cancelUploadAction")}
						</Notice.Action>
					</Notice.Actions>
				</Notice.Root>
			)}
			{unheld.length === 0 ? null : (
				<Notice.Root
					data-notice="warning"
					data-upload-unheld=""
					live
					onClose={() => {
						uploads.dismissUnheld();
						focus();
					}}
					semantic="warning"
				>
					<Notice.Icon />
					<Notice.Title>{t("uploadUnheld", unheld)}</Notice.Title>
					<Notice.Close aria-label={t("close")} />
				</Notice.Root>
			)}
			{stranded.length === 0 ? null : (
				<Notice.Root
					data-notice="warning"
					data-upload-stranded=""
					live
					onClose={() => {
						uploads.dismissStranded();
						focus();
					}}
					semantic="warning"
				>
					<Notice.Icon />
					<Notice.Title>{t("uploadStranded", stranded)}</Notice.Title>
					<Notice.Close aria-label={t("close")} />
				</Notice.Root>
			)}
			{leftOut.length === 0 ? null : (
				<Notice.Root
					data-notice="warning"
					data-upload-left-out=""
					live
					onClose={() => {
						uploads.dismissLeftOut();
						focus();
					}}
					semantic="warning"
				>
					<Notice.Icon />
					<Notice.Title>{t("leftOut", leftOut, limit())}</Notice.Title>
					<Notice.Close aria-label={t("close")} />
				</Notice.Root>
			)}
			{failed.length === 0 ? null : (
				<Notice.Root
					data-notice="negative"
					data-upload-failed=""
					live
					onClose={() => {
						uploads.dismissFailed();
						focus();
					}}
					semantic="negative"
				>
					<Notice.Icon />
					<Notice.Title>
						{t(
							"uploadsFailed",
							failed.map(({ name, why }) => failure(name, why)),
						)}
					</Notice.Title>
					<Notice.Actions>
						<Notice.Action data-upload-retry="" onClick={retry}>
							{t("retry")}
						</Notice.Action>
					</Notice.Actions>
					<Notice.Close aria-label={t("close")} />
				</Notice.Root>
			)}
		</>
	);
}

/**
 * A failed upload as one sentence (`UploadFailure`): its attaching plugin's message whole, else its text inside the
 * composer's own (`didntUpload`). One function per language, as `useMessageText`'s.
 */
export function useFailureText(): (name: string, why: UploadFailure) => string {
	const { t } = useMessages(messages);
	const text = useMessageText();
	return useCallback(
		(name: string, why: UploadFailure) => (typeof why === "string" ? t("didntUpload", name, why) : text(why)),
		[t, text],
	);
}
