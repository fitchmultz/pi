// The live tail's rows besides the streaming answer: a queued input, a run ended without an answer, a failed answer.

import type { PersonId } from "@earendil-works/pi-roam/v1";
import { drawnInput, inputAuthor, type SentMention } from "@earendil-works/pi-roam/v1/harness";
import {
	CompatibleKind,
	configurableKindOf,
	ModelProvider,
	type ProviderId,
} from "@earendil-works/pi-roam/v1/providers";
import { ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import {
	type AssistantMessage,
	CloseIcon,
	EditIcon,
	type EntryRecord,
	formatTruncatedResponseNotice,
	useAction,
	useHeld,
	useLinks,
	useMe,
	useMessages,
	useRegistry,
	useThing,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { useFailureWords, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ComponentProps, use } from "react";
import { saidValue } from "../chips.tsx";
import { saidOf, textOf } from "../content.ts";
import { EntryRenderers, type NoticeStripAction, useSessionSide } from "../contract.web.ts";
import { conversationDraft, useDraftStore } from "../draft.ts";
import { type QueuedInput, showsQueuedInput } from "../live-store.ts";
import { useMessageLabels } from "../message-labels.ts";
import { messages } from "../messages.ts";
import { failureDetail, isInternalUpdateAuthor } from "../rows.ts";
import { SendersContext, SOMEONE, sameAuthor, senderOf } from "../senders.ts";
import { type TranscriptShared, useLiveSelection, useLiveSlice, useTranscript } from "../transcript-context.ts";
import { DrawnBody } from "./entry-row.tsx";
import { Media } from "./media.tsx";
import { NoticeStripView } from "./notice-strip.tsx";
import styles from "./rows.module.css";
import { QueuedUpdateStrip } from "./swarm-row.tsx";
import { type MessageAction, UserMessage } from "./user-row.tsx";

/**
 * Queued input `item`, while it is queued, by its sender: faded, no time; the last of a run queued the same way by one
 * sender carries the run's note (steer, follow-up, or sending). The reader's own, with Send, has Edit and Cancel
 * (`OwnQueued`) until a live steer is reserved for delivery.
 */
export function QueuedRow({ item }: { readonly item: number }) {
	const labels = useMessageLabels();
	const senders = use(SendersContext);
	const { withdraw } = useTranscript();
	const me = useMe();
	const renderers = useRegistry(EntryRenderers);
	// Its own input and whether it shares the next one's note, each selected: another input queued or taken back
	// renders this row only when that changes what it shows.
	const queued = useLiveSelection("queued", (inputs) => shownInput(inputs, item));
	const shared = useLiveSelection("queued", (inputs) => sharesNext(inputs, item));
	if (queued === undefined) return null;
	const { author, content, mentions } = saidOf(queued.entry, queued.content);
	const drawn = drawnInput(queued.entry);
	const Render = drawn === undefined ? undefined : renderers?.get(queued.entry!.kind)?.value.component;
	const sending = queued.reserved !== undefined;
	const note = shared ? undefined : sending ? labels.sending : labels.queued(queued.mode);
	const message = {
		// An entry of another plugin's kind (no harness author): "Someone", as once committed; no entry at all is a
		// plain input, placed as Durable's own `pi.user`.
		sender: queued.entry !== undefined && author === undefined ? SOMEONE : senderOf(author, senders),
		text: textOf(content),
		mentions,
		media: <Media content={content} />,
		pending: true,
		note,
		// A drawn input (a page's send) shows its renderer's body, without the words its model message holds.
		...(drawn === undefined || Render === undefined
			? {}
			: {
					text: "",
					media: undefined,
					body: <DrawnBody committed={undefined} data={drawn.data} kind={queued.entry!.kind} Render={Render} />,
				}),
	};
	if (isInternalUpdateAuthor(author)) {
		return (
			<QueuedUpdateStrip author={author} note={note}>
				<UserMessage {...message} note={undefined} agentOutput={author.kind === "subagent"} />
			</QueuedUpdateStrip>
		);
	}
	if (message.sender.kind !== "reader" || withdraw === undefined || me?.kind !== "person")
		return <UserMessage {...message} />;
	// A drawn input holds no words of the reader's to edit. A reserved steer cannot be withdrawn.
	const takeBack = sending ? undefined : drawn === undefined ? "edit-cancel" : "cancel";
	return <OwnQueued item={item} message={message} person={me.person} takeBack={takeBack} withdraw={withdraw} />;
}

/** A queued input as the transcript shows it: a steer or a follow-up (a write is drawn once committed). */
type ShownInput = QueuedInput & { readonly mode: "steer" | "followUp" };

/** Queued input `item` among `inputs`, while it is shown: the inbox's own object, kept while unchanged. */
function shownInput(inputs: readonly QueuedInput[], item: number): ShownInput | undefined {
	const input = inputs.find((each) => each.id === item);
	return input !== undefined && showsQueuedInput(input) ? input : undefined;
}

/** Whether the next input has the same sender and status as `item` and can carry their note. */
function sharesNext(inputs: readonly QueuedInput[], item: number): boolean {
	const shown = inputs.filter(showsQueuedInput);
	const at = shown.findIndex((input) => input.id === item);
	const queued = shown[at];
	const next = shown[at + 1];
	if (
		queued === undefined ||
		next === undefined ||
		next.mode !== queued.mode ||
		(next.reserved === undefined) !== (queued.reserved === undefined)
	)
		return false;
	return sameAuthor(saidOf(queued.entry, queued.content).author, inputAuthor(next.entry));
}

/**
 * The reader's own queued message `item` with Edit and Cancel, each taking it back through the feed's `withdraw`
 * (only its sender may): Edit puts its words and mentions back into the composer's draft, before what is written
 * there, and the focus in the field; Cancel does the same, as Pi's TUI puts queued messages back into the editor
 * rather than dropping them, so a Cancel loses nothing written (a drawn input, with no words to put back, is
 * dropped). Taken back, it leaves the queue (the view). A live reservation may beat the call while it is out, as may
 * placement or Stop. In that case `withdraw` changes nothing, and the composer shows that it couldn't take it back.
 */
function OwnQueued(props: {
	readonly message: Omit<ComponentProps<typeof UserMessage>, "actions">;
	readonly item: number;
	readonly person: PersonId;
	readonly withdraw: NonNullable<TranscriptShared["withdraw"]>;
	/** What the reader may do: Edit and Cancel, Cancel alone (drawn input), or neither during a reservation. */
	readonly takeBack: "edit-cancel" | "cancel" | undefined;
}) {
	const { t } = useMessages(messages);
	const action = useAction();
	const { session, conversation } = useTranscript();
	const draft = useDraftStore(props.person, conversationDraft(session, conversation));
	const { message, item, withdraw } = props;
	if (props.takeBack === undefined) return <UserMessage {...message} />;
	const takeBack = async () => {
		const result = await action.run((ctx) => withdraw(item, ctx));
		// Busy: the take-back pressed before is still out (its buttons show it), and its outcome is what counts.
		if (result.kind === "busy") return;
		if (result.kind === "failed") draft.failed(result.error);
		else if (result.value === "gone") draft.failed(t("queuedGone"));
		else if (props.takeBack === "edit-cancel")
			draft.takenBack(saidValue(message.text, message.mentions ?? NO_MENTIONS));
	};
	const taking = action.pending;
	const edit: readonly MessageAction[] = [
		{
			key: "edit",
			label: t("editQueued"),
			icon: <EditIcon />,
			disabled: taking,
			onPress: () => void takeBack(),
		},
	];
	const actions: readonly MessageAction[] = [
		...(props.takeBack === "edit-cancel" ? edit : []),
		{
			key: "cancel",
			label: t("cancelQueued"),
			icon: <CloseIcon />,
			disabled: taking,
			onPress: () => void takeBack(),
		},
	];
	return <UserMessage {...message} actions={actions} />;
}

const NO_MENTIONS: readonly SentMention[] = [];

/**
 * The newest run that ended without an answer, with legible failure words (`useFailureWords`) and inline recovery
 * actions when applicable (sign in again, pick a model, retry). Nothing switches the model or signs in by itself.
 */
export function RunFailedRow() {
	const { t } = useMessages(messages);
	const failure = useLiveSlice("failure");
	const words = useFailureWords(failure);
	if (failure === undefined) return null;
	return (
		<ActiveFailure
			detail={words}
			rawDetail={failure.detail}
			provider={undefined}
			reason={failure.reason}
			text={t("runFailed")}
		/>
	);
}

/** The generation's diagnostics stay together; only a confirmed terminal error gets the failure treatment. */
export function FailedRow({
	entry,
	earlier,
	latest = false,
}: {
	readonly entry: EntryRecord;
	readonly earlier?: readonly EntryRecord[] | undefined;
	readonly latest?: boolean;
}) {
	const { t } = useMessages(messages);
	const message = entry.model![0] as AssistantMessage;
	const detail = failureDetail(entry);
	const words = (diagnostic: string | undefined) => {
		const signIn = parseSignInError(diagnostic);
		return signIn === undefined
			? diagnostic?.trim()
			: signIn.providerName === undefined
				? t("signInFailed")
				: t("signInProviderFailed", signIn.providerName);
	};
	const prior = [
		...new Set(
			earlier?.flatMap((attempt) => {
				const raw = failureDetail(attempt);
				if (raw === detail) return [];
				const shown = words(raw);
				return shown === undefined || shown.trim() === "" ? [] : [shown];
			}),
		),
	];
	if (latest) {
		return (
			<ActiveFailure
				detail={detail}
				rawDetail={detail}
				earlier={prior}
				provider={message.provider}
				reason="model_error"
				text={t("answerFailed")}
			/>
		);
	}
	const shown = words(detail);
	const diagnostics = shown === undefined || shown.trim() === "" || prior.includes(shown) ? prior : [...prior, shown];
	return diagnostics.length === 0 ? (
		<NoticeStripView text={t("answerAttemptFailed")} />
	) : (
		<DiagnosticDetails label={t("answerAttemptDetails")} diagnostics={diagnostics} />
	);
}

/** The worker scheduled automatic recovery. Its backoff diagnostic may not be in the committed transcript. */
export function RetryingRow({ detail }: { readonly detail: string | undefined }) {
	const { t } = useMessages(messages);
	return detail === undefined ? (
		<NoticeStripView text={t("retryingAnswer")} />
	) : (
		<DiagnosticDetails label={t("retryingAnswer")} diagnostics={[detail]} />
	);
}

function DiagnosticDetails({
	label,
	diagnostics,
}: {
	readonly label: string;
	readonly diagnostics: readonly string[];
}) {
	return (
		<details className={styles.diagnosticDetails} data-answer-diagnostics="">
			<summary>{label}</summary>
			<ul>
				{diagnostics.map((diagnostic) => (
					<li key={diagnostic}>{diagnostic}</li>
				))}
			</ul>
		</details>
	);
}

/** An answer cut off before completion: its warning notice from pi-ai's shared formatter. */
export function TruncatedRow({ entry }: { readonly entry: EntryRecord }) {
	const message = entry.model![0] as AssistantMessage;
	return (
		<NoticeStripView
			data-transcript-truncated=""
			live={false}
			text={formatTruncatedResponseNotice(message)}
			tone="warning"
		/>
	);
}
const NO_READ = [] as const;
const CHOICE_MODEL = ["model"] as const;
const PROVIDER_READ = ["info", "source"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDERS_SIGN_IN_RE = /^providers:\s+(.+?)\s+needs\s+(?:a\s+)?sign-in(?:\s+again)?\.?$/i;
const LOCALIZED_SIGN_IN_RE = /^Sign in to (.+?) again\.?$/i;

/** Whether `text` is a provider sign-in-again refusal, and the provider id or name it carries (if any). */
export function parseSignInError(
	text: string | undefined,
): { readonly providerId?: string; readonly providerName?: string } | undefined {
	if (text === undefined) return undefined;
	const trimmed = text.trim();
	const raw = PROVIDERS_SIGN_IN_RE.exec(trimmed);
	if (raw !== null) {
		const target = raw[1]!.trim();
		return UUID_RE.test(target) ? { providerId: target } : { providerName: target };
	}
	const localized = LOCALIZED_SIGN_IN_RE.exec(trimmed);
	if (localized !== null) {
		const target = localized[1]!.trim();
		if (target.toLowerCase() === "this provider") return {};
		return UUID_RE.test(target) ? { providerId: target } : { providerName: target };
	}
	if (/^Sign in again:/i.test(trimmed)) return {};
	return undefined;
}

/**
 * Active trailing failure (`RunFailedRow` or latest `FailedRow`): cleans provider sign-in error text, checks live
 * provider status and permissions, and offers at most two applicable inline actions (Sign in again, Pick a model,
 * Retry) without touching the composer draft.
 */
function ActiveFailure({
	text,
	detail,
	rawDetail,
	earlier,
	reason,
	provider: assistantProvider,
}: {
	readonly text: string;
	readonly detail: string | undefined;
	/** The failure's original error text, before any translation; parsed for provider actions. */
	readonly rawDetail: string | undefined;
	readonly earlier?: readonly string[] | undefined;
	readonly reason: string;
	readonly provider: string | undefined;
}) {
	const { t } = useMessages(messages);
	const { feed, session, conversation, pickModel, retry } = useTranscript();
	const side = useSessionSide();
	const links = useLinks();
	const send = feed?.can.send;
	const retryAction = useAction(send);
	const choiceHold = useHeld(ConversationChoice, { session, conversation }, CHOICE_MODEL);
	const chosen = choiceHold.kind === "ready" ? choiceHold.held.data.model : undefined;
	const agentHold = useSessionAgent(session, NO_READ);
	const canConfigure = agentHold.kind !== "ready" || agentHold.held.can.configure !== undefined;
	const signIn = parseSignInError(rawDetail);
	const concreteProviderId =
		signIn?.providerId ??
		(assistantProvider !== undefined && UUID_RE.test(assistantProvider) ? assistantProvider : undefined);
	const things = useThings(session);
	const providerRow =
		things.kind !== "ready"
			? undefined
			: ((concreteProviderId !== undefined
					? things.rows.find((row) => row.implements === ModelProvider.name && row.thing === concreteProviderId)
					: undefined) ??
				(signIn?.providerName !== undefined
					? things.rows.find((row) => row.implements === ModelProvider.name && row.name === signIn.providerName)
					: undefined));
	const kind = providerRow === undefined ? undefined : configurableKindOf(providerRow.kind);
	const providerHold = useThing(
		kind ?? CompatibleKind,
		session,
		kind === undefined || providerRow === undefined ? undefined : (providerRow.thing as ProviderId),
		PROVIDER_READ,
	);
	const providerInfo = providerHold.kind === "ready" ? providerHold.held.data : undefined;
	const failedProviderId = providerRow?.thing ?? concreteProviderId;
	const switchedAway =
		failedProviderId !== undefined && chosen !== undefined && chosen !== null && chosen.provider !== failedProviderId;
	const needsSignInNow =
		signIn !== undefined &&
		!switchedAway &&
		(providerInfo !== undefined ? providerInfo.info.status === "signInAgain" : true);
	const canSignIn =
		providerRow !== undefined &&
		(providerHold.kind === "ready"
			? !(providerHold.held.data.source.kind === "config-value" && providerHold.held.data.source.where === "file") &&
				(providerHold.held.can.signIn?.signInAt !== undefined ||
					providerHold.held.can.manage?.signInAgain !== undefined)
			: kind === undefined && providerRow.letIn);
	const providerName = providerRow?.name ?? providerInfo?.info.providerName ?? signIn?.providerName;
	const canPick = pickModel !== undefined && canConfigure;
	const canSend = send !== undefined;
	const fallbackRetry =
		send === undefined ? undefined : () => void retryAction.run((ctx) => send.continueRun({}, ctx));
	const onRetry =
		canSend && reason !== "nothing_to_answer" && reason !== "reset" && retry !== null
			? (retry ?? fallbackRetry)
			: undefined;
	const openSignIn =
		providerRow === undefined
			? undefined
			: () => {
					if (side !== undefined) side.open(providerRow.thing);
					else links.open({ kind: "thing", workspace: session, thing: providerRow.thing }, { kind: "settings" });
				};
	const signInAction = needsSignInNow && canSignIn && openSignIn !== undefined ? openSignIn : undefined;
	const shownDetail =
		signIn === undefined
			? detail
			: signInAction === undefined
				? providerName === undefined
					? t("signInFailed")
					: t("signInProviderFailed", providerName)
				: providerName === undefined
					? t("signInAgainDetail")
					: t("signInProviderAgain", providerName);
	const actions: NoticeStripAction[] = [];
	if (reason === "no_model") {
		if (chosen !== undefined && chosen !== null && onRetry !== undefined)
			actions.push({ key: "retry", label: t("retry"), onPress: onRetry });
		if (canPick) actions.push({ key: "pick-model", label: t("pickModel"), onPress: pickModel });
	} else if (signInAction !== undefined) {
		actions.push({ key: "sign-in", label: t("signInAgain"), onPress: signInAction });
		if (canPick) actions.push({ key: "pick-model", label: t("pickModel"), onPress: pickModel });
	} else if (reason === "model_error") {
		if (onRetry !== undefined) actions.push({ key: "retry", label: t("retry"), onPress: onRetry });
		if (canPick) actions.push({ key: "pick-model", label: t("pickModel"), onPress: pickModel });
	} else if (onRetry !== undefined) {
		actions.push({ key: "retry", label: t("retry"), onPress: onRetry });
	}
	return (
		<FailureNotice
			actions={actions}
			detail={shownDetail}
			earlier={earlier}
			retryError={retry === undefined ? retryAction.error : undefined}
			text={text}
		/>
	);
}

/**
 * A row's failure: negative, its detail shown below it, and the way out when there is one (`actions`). Never live: rows
 * mount and unmount as the reader scrolls, and each would be announced again.
 */
function FailureNotice({
	text,
	detail,
	earlier,
	retryError,
	actions,
}: {
	readonly text: string;
	readonly detail: string | undefined;
	readonly earlier?: readonly string[] | undefined;
	readonly retryError?: string | undefined;
	readonly actions?: readonly NoticeStripAction[] | undefined;
}) {
	const { t } = useMessages(messages);
	const diagnostic = detail?.trim();
	const diagnostics = earlier === undefined ? [] : [...new Set([...earlier, ...(diagnostic ? [diagnostic] : [])])];
	return (
		<NoticeStripView
			blocked
			text={text}
			actions={actions}
			detail={
				diagnostics.length === 0 &&
				(earlier !== undefined || detail === undefined) &&
				retryError === undefined ? undefined : (
					<>
						{earlier === undefined && detail !== undefined ? <div>{detail}</div> : null}
						{diagnostics.length === 0 ? null : (
							<DiagnosticDetails label={t("answerAttemptDetails")} diagnostics={diagnostics} />
						)}
						{retryError === undefined ? null : <div data-notice-error="">{retryError}</div>}
					</>
				)
			}
		/>
	);
}
