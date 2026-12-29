// One attention queue for session asks and the signed-in person's actionable requests.

import {
	type EpochMs,
	type FacetSelf,
	Question,
	type RequestId,
	type RequestView,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	ActionRow,
	type Command,
	command,
	ErrorLine,
	InboxIcon,
	RowList,
	RowSheet,
	useCommand,
	useLinks,
	useMessages,
	type ViewRoute,
} from "@earendil-works/pi-roam/v1/web";
import { usePhoneNavigation } from "@earendil-works/pi-roam/v1/web/chrome";
import { askOf } from "@earendil-works/pi-roam/v1/web/sessions";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { type CodingRoute, codingRoute, INBOX } from "./app-route.ts";
import type { InboxData, InboxPageData } from "./inbox-data.ts";
import { useWaitingRequests, waitingRequestsPending } from "./inbox-data.ts";
import { messages } from "./messages.ts";
import { CodingApp, codingPlugin } from "./plugin.ts";
import styles from "./rail.module.css";
import { hostOf, useAttentionSessions } from "./session-list-data.ts";

export const OpenInbox: Command = {
	id: codingPlugin.id("open-inbox"),
	title: messages.message("needsYou"),
	icon: InboxIcon,
};
export const NextAttention: Command = {
	id: codingPlugin.id("next-attention"),
	title: messages.message("nextAttention"),
	icon: InboxIcon,
	keys: ["shift+mod+u"],
};

export function inboxCommand(self: FacetSelf): void {
	command(self, OpenInbox);
	command(self, NextAttention);
}

const RailAttention = createContext<
	| {
			readonly count: number;
			readonly open: () => void;
			readonly bySession: ReadonlyMap<WorkspaceId, RequestView>;
	  }
	| undefined
>(undefined);

export function useRequestAt(workspace: WorkspaceId | undefined): RequestView | undefined {
	const queue = useContext(RailAttention);
	return workspace === undefined ? undefined : queue?.bySession.get(workspace);
}

type AttentionItem = { readonly at: EpochMs; readonly title: string; readonly hint?: string } & (
	| { readonly kind: "session"; readonly id: WorkspaceId }
	| { readonly kind: "request"; readonly id: RequestId }
);

/** The question and reason are already projected for this person by RequestInbox. */
export function requestPrompt(request: RequestView): string {
	return (request.type === Question.name ? request.description : request.why || request.description)
		.replace(/\s+/gu, " ")
		.trim();
}

export function NeedsYou({
	root,
	focus,
	route,
	inbox,
	waiting,
	children,
}: {
	readonly root: WorkspaceId;
	readonly focus: WorkspaceId | undefined;
	readonly route: ViewRoute<CodingRoute>;
	readonly inbox: InboxData;
	readonly waiting: InboxPageData;
	readonly children: ReactNode;
}) {
	const links = useLinks();
	const { t } = useMessages(messages);
	const { list: sessions, pending: sessionsPending, next: moreSessions } = useAttentionSessions(root);
	const [open, setOpen] = useState(false);
	const requests = useWaitingRequests(
		waiting,
		inbox,
		open || route.value.kind !== "inbox" || route.value.request !== undefined,
	);
	const bySession = useMemo(() => {
		const map = new Map<WorkspaceId, RequestView>();
		for (const request of requests) {
			const session = request.conversation?.session;
			if (session !== undefined && !map.has(session)) map.set(session, request);
		}
		return map;
	}, [requests]);
	const sessionRows = sessions.kind === "ready" ? sessions.rows : undefined;
	const items = useMemo(() => {
		const all: AttentionItem[] = [];
		for (const row of sessionRows ?? []) {
			const hint = [askOf(row), hostOf(row.summary)].filter(Boolean).join(" · ");
			all.push({ kind: "session", id: row.row, title: row.name, hint, at: row.touchedAt });
		}
		for (const request of requests) {
			all.push({
				kind: "request",
				id: request.request,
				title: requestPrompt(request) || request.asker,
				hint: request.place,
				at: request.raisedAt,
			});
		}
		return all.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
	}, [requests, sessionRows]);
	const shown = route.value.kind === "inbox" ? route.value.request : focus;
	const next = items[(items.findIndex(({ id }) => id === shown) + 1) % items.length];
	const count = (sessionRows?.length ?? 0) + (inbox.count ?? requests.length);
	const retryRequests = inbox.hold.kind === "failed" ? inbox.retake : waiting.retry;
	const hasInbox = inbox.person !== undefined;
	const unavailable = hasInbox && (!inbox.connected || inbox.hold.kind === "unavailable");
	const pending =
		sessionsPending ||
		(hasInbox && (inbox.count !== 0 || waiting.current !== undefined) && waitingRequestsPending(inbox, waiting));
	const sessionError = sessions.kind === "unavailable" ? (sessions.why ?? t("notAvailable")) : moreSessions.error;
	const state = useMemo(() => ({ count, open: () => setOpen(true), bySession }), [count, bySession]);
	const destination = (item: AttentionItem) => {
		if (item.kind === "session") links.open({ kind: "workspace", workspace: item.id });
		else route.go({ kind: "inbox", request: item.id });
	};
	useCommand(OpenInbox, open ? undefined : state.open);
	useCommand(
		NextAttention,
		count === 0
			? undefined
			: () => {
					if (next === undefined) state.open();
					else destination(next);
				},
	);
	return (
		<RailAttention value={state}>
			{children}
			{open ? (
				<RowSheet
					data={{ "data-coding-needs-you-sheet": "" }}
					Icon={InboxIcon}
					line={null}
					onClose={() => setOpen(false)}
					title={t("needsYou")}
				>
					{() => (
						<RowList>
							{sessionError === undefined ? null : (
								<>
									<li>
										<ErrorLine text={sessionError} />
									</li>
									{moreSessions.retry === undefined ? null : (
										<ActionRow label={t("inboxRetry")} onChoose={moreSessions.retry} />
									)}
								</>
							)}
							{unavailable ? (
								<li className={styles.quiet}>{t("inboxUnavailable")}</li>
							) : retryRequests !== undefined ? (
								<>
									<li>
										<ErrorLine text={t("inboxLoadFailed")} />
									</li>
									<ActionRow label={t("inboxRetry")} onChoose={retryRequests} />
								</>
							) : items.length === 0 && sessionError === undefined ? (
								<li className={styles.quiet}>{t(pending ? "loading" : "nothingNeedsYou")}</li>
							) : null}
							{items.map((item) => (
								<ActionRow
									Icon={InboxIcon}
									key={`${item.kind}:${item.id}`}
									label={item.hint ? `${item.title} · ${item.hint}` : item.title}
									// Navigation consumes the sheet's history entry and closes the entire stack.
									onChoose={() => destination(item)}
									plain
								/>
							))}
							{hasInbox ? (
								<ActionRow
									data={{ "data-coding-request-history": "" }}
									Icon={InboxIcon}
									label={t("openInbox")}
									onChoose={() => route.go(INBOX)}
									plain
								/>
							) : null}
						</RowList>
					)}
				</RowSheet>
			) : null}
		</RailAttention>
	);
}

export function NeedsYouButton({ compact = false }: { readonly compact?: boolean }) {
	const queue = useContext(RailAttention);
	const { t, locale } = useMessages(messages);
	if (queue === undefined) return null;
	const count = queue.count.toLocaleString(locale);
	return (
		<button
			aria-label={t("needsYouCount", count)}
			className={styles.attentionButton}
			data-coding-needs-you=""
			data-compact={compact ? "" : undefined}
			onClick={queue.open}
			title={compact ? t("needsYouCount", count) : undefined}
			type="button"
		>
			<InboxIcon />
			{compact ? null : <span>{t("needsYou")}</span>}
			{queue.count > 0 ? (
				<span aria-hidden="true" className={styles.attentionBadge} data-coding-needs-you-count={queue.count}>
					{count}
				</span>
			) : null}
		</button>
	);
}

/** The shared bar can open the same sheet from its menu, without a separate notice badge. */
export function SharedNavigation({ rail }: { readonly rail: ReactNode }) {
	const row = useMemo(
		() => (
			<li>
				<NeedsYouButton />
			</li>
		),
		[],
	);
	usePhoneNavigation({ rail, row, notice: undefined });
	return null;
}

export function inboxDestination(request: RequestId) {
	return { kind: "app" as const, app: CodingApp, piece: codingRoute.format({ kind: "inbox", request }) };
}
