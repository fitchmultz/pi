// The composer (`Composer` of contract.web.ts) on Elanor's Composer (Max's Composer spec): words and chips in a field.
// While the agent works, Escape stops only with the field empty: something written, even a space, keeps the run going.
// A send empties the field at once, so one can go on writing; a refused one comes back, chips and all, before what was
// written since. A send holding uploads under way leaves the field at once and goes once they landed; one holding a
// failed upload sends nothing. The draft is per person and draft key; a reload of the plugin or the page keeps it.
// A press on a control above the field (a notice's, the placing view's header's) keeps the focus in the text (a phone's
// keyboard stays up). Outside a session (a new-session screen), files are held as pending chips until a send; its host
// hands the send over to the session it made (`HandOver`), and the page sends it there from then on
// (`handed-sends.tsx`), its held files uploaded into that session; a send waiting on its files says so above the field.

import {
	Button,
	Composer,
	type ComposerActions,
	type ComposerAttachDetails,
	type ComposerSubmitDetails,
	Message as ElanorMessage,
	IconButton,
	Notice,
} from "@earendil-works/elanor-react";
import { type Context, checkValue, isChordError, type PersonId, type SessionId } from "@earendil-works/pi-roam/v1";
import type { MentionWhere } from "@earendil-works/pi-roam/v1/mentions";
import { mentionsOwnAgent, type SendPart, type SendTo, type WhenBusy } from "@earendil-works/pi-roam/v1/sessions";
import {
	CloseIcon,
	EditIcon,
	RefreshIcon,
	useAction,
	useErrorText,
	useHost,
	useKeyMatch,
	useMe,
	useMessages,
	useMessageText,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { mayTakeFocus } from "@earendil-works/pi-roam/v1/web/kit";
import { MentionTypes, pastedMentionParts } from "@earendil-works/pi-roam/v1/web/mentions";
import {
	type KeyboardEvent,
	memo,
	type ReactNode,
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Attachers, PARTS_LOADING, type PartsReport, useAttachParts } from "./attachers.tsx";
import { ChatPending } from "./chat-mode.tsx";
import { ChatToggle } from "./chat-toggle.tsx";
import { useChipScopes } from "./chip-scopes.ts";
import {
	ChipPlaceContext,
	chipDeletion,
	chipSelectable,
	editorWords,
	isAttachedQuote,
	isUpload,
	type Message,
	type MessageChip,
	pastedValue,
	placedSaid,
	quotedValue,
	renderChip,
	spokenLabel,
	toParts,
	toText,
	type UploadChip,
	withAttachedQuotes,
} from "./chips.tsx";
import styles from "./composer.module.css";
import { ComposerButtons, keepFocusOnControls } from "./composer-buttons.tsx";
import { ChatMode, Queue, Send, SendOther, Stop } from "./composer-keys.ts";
import {
	type ComposerChat,
	type ComposerPart,
	ComposerParts,
	type ComposerProps,
	type HandOver,
} from "./contract.web.ts";
import { DictateButton } from "./dictate-button.tsx";
import { type DraftStore, type SendStart, type Unsent, useDraftStore } from "./draft.ts";
import { handOver } from "./handed-sends.tsx";
import { useKeyboardUp } from "./keyboard.ts";
import { ChipsProvider } from "./mention-chip.tsx";
import { type MentionMarks, mentionMarks } from "./mention-marks.ts";
import { messages } from "./messages.ts";
import { ModelRefused } from "./model-choice.ts";
import { withChipAt } from "./named-mention.ts";
import { UserMessage } from "./rows/user-row.tsx";
import { SendMenu } from "./send-menu.tsx";
import { MessageSuggestions, type TriggerNamed } from "./suggestions.tsx";
import { useTouch } from "./touch.ts";
import { UploadNotices } from "./upload-notices.tsx";
import {
	type AttachPartNow,
	type Deferred,
	type DraftUploads,
	normalizePastedFiles,
	useDraftUploads,
} from "./uploads.ts";

/** The slots a composer takes unless its placing view picks (`ComposerProps.slots`): all of them. */
const ALL_SLOTS: readonly ComposerPart["slot"][] = [
	"controls",
	"voice",
	"footer",
	"status",
	"below",
	"suggestions",
	"attach",
];

/** Where no `attach` part is (the slot dropped): no part attaches. */
const NOWHERE: AttachPartNow = () => undefined;

/**
 * Unacknowledged sends kept apart from the editor (a page load or an unknown outcome left them): each a pending message
 * of its own with Retry and Dismiss, checked once by its request id so one Durable already has disappears.
 */
function UnsentSends(props: {
	readonly store: DraftStore;
	readonly checkSent: ComposerProps["checkSent"];
	readonly onRetry: (entry: Unsent) => void;
	readonly onEdit: (entry: Unsent) => void;
	readonly onDismiss: (entry: Unsent) => void;
}) {
	const { t } = useMessages(messages);
	const { overlap: checkOverlap } = useAction();
	const draft = useSyncExternalStore(props.store.subscribe, () => props.store.read());
	const unsent = draft.unsent;
	const empty = draft.value.length === 0;
	const checked = useRef(new Set<string>());
	useEffect(() => {
		const check = props.checkSent;
		if (check === undefined) return;
		for (const entry of unsent) {
			if (entry.attachments !== undefined || entry.sending || checked.current.has(entry.requestId)) continue;
			checked.current.add(entry.requestId);
			void checkOverlap((ctx) => check({ requestId: entry.requestId }, ctx)).then((result) => {
				if (result.kind === "done" && result.value) props.store.acknowledged(entry.requestId);
			});
		}
	}, [checkOverlap, unsent, props.checkSent, props.store]);
	if (unsent.length === 0) return null;
	return (
		<div className={styles.unsent} data-composer-unsent="">
			{unsent.map((entry) => {
				const said = placedSaid(toParts(entry.message));
				const actions = [
					...(entry.attachments === undefined
						? [
								{
									key: "retry",
									label: t("retry"),
									icon: <RefreshIcon />,
									disabled: entry.sending,
									onPress: () => props.onRetry(entry),
								},
							]
						: []),
					...((entry.attachments !== undefined || entry.modelRefused === true) && empty
						? [
								{
									key: "edit",
									label: t("editUnsent"),
									icon: <EditIcon />,
									disabled: entry.sending,
									onPress: () => props.onEdit(entry),
								},
							]
						: []),
					{
						key: "dismiss",
						label: t("dismissUnsent"),
						icon: <CloseIcon />,
						disabled: entry.sending,
						onPress: () => props.onDismiss(entry),
					},
				];
				return (
					<div data-composer-unsent-send={entry.requestId} key={entry.requestId}>
						{entry.attachments === undefined ? null : (
							<Notice.Root data-notice="warning" data-upload-unheld="" live semantic="warning">
								<Notice.Icon />
								<Notice.Title>
									{t(
										"uploadUnheld",
										entry.attachments.map(({ label }) => label),
									)}
								</Notice.Title>
							</Notice.Root>
						)}
						<UserMessage
							actions={actions}
							footer={entry.sending ? t("handedSending") : t("unsent")}
							mentions={said.mentions}
							pending
							sender={READER}
							text={said.text}
						/>
					</div>
				);
			})}
		</div>
	);
}

const READER = { kind: "reader" } as const;

/** Whether a failed send may have reached the server: only a definite refusal puts its message back as text. */
function sendUnconfirmed(error: unknown): boolean {
	if (error instanceof ModelRefused) return error.cause === undefined ? false : sendUnconfirmed(error.cause);
	if (!isChordError(error)) return false;
	switch (error.code) {
		case "invalid":
		case "forbidden":
		case "gone":
		case "too_large":
			return false;
		default:
			return true;
	}
}

/** The composer, rendered once the person is known: the draft is theirs. */
export function MessageComposer(props: ComposerProps) {
	const me = useMe();
	return me?.kind === "person" ? <PersonComposer {...props} person={me.person} /> : null;
}

/**
 * `person`'s composer. The placing view renders it again on each change of its own (each piece of a streaming answer)
 * with new `send` and `stop` functions. Those are read when used, and the field, prompt and suggestions are memoized,
 * so such a render reaches only the view's footer.
 */
function PersonComposer(props: ComposerProps & { readonly person: PersonId }) {
	const { t } = useMessages(messages);
	// The calls the composer makes (a send, a stop): each one counts, a send while the one before is out included (they
	// overlap, never busy); their refusals in the reader's words go to the draft.
	const { overlap } = useAction();
	const errorText = useErrorText();
	const touch = useTouch();
	// The footer hides only while the keyboard is up, not whenever the field has the focus (`keyboard.ts`).
	const keyboardUp = useKeyboardUp(touch);
	const store = useDraftStore(props.person, props.draft);
	const uploads = useDraftUploads(props.person, props.draft, store);
	// While the composer shows: an upload whose chip left the draft is cancelled, a landed one becomes its mention.
	useEffect(() => uploads.follow(), [uploads]);
	const actions = useRef<ComposerActions<MessageChip>>(null);
	// The latest props for the handlers below, so the handlers keep their identity and the memoized parts do not render.
	const chatPending = useContext(ChatPending);
	const latest = useRef({ props, overlap, chatPending });
	useLayoutEffect(() => {
		latest.current = { props, overlap, chatPending };
	});
	const stoppable = props.stop !== undefined;
	const stop = useCallback(() => {
		const { props, overlap } = latest.current;
		const { stop } = props;
		if (stop === undefined) return;
		void overlap(stop).then((result) => {
			if (result.kind === "failed") store.failed(result.error);
		});
	}, [store]);
	type Attempt =
		| { readonly ok: true }
		| { readonly ok: false; readonly why: string; readonly unconfirmed: boolean; readonly modelRefused: boolean };
	// Keeps the raw failure long enough to tell a definite refusal from an unconfirmed send after a disconnect; the
	// action still holds what the call reached while it is out.
	const attemptSend = useCallback(
		async (call: (ctx: Context) => Promise<unknown>): Promise<Attempt> => {
			const result = await latest.current.overlap(async (ctx) => {
				try {
					await call(ctx);
					return { ok: true } as const;
				} catch (error) {
					if (error instanceof ModelRefused)
						return {
							ok: false as const,
							why: error.message,
							unconfirmed: sendUnconfirmed(error),
							modelRefused: true,
						};
					return {
						ok: false as const,
						why: errorText(error),
						unconfirmed: sendUnconfirmed(error),
						modelRefused: false,
					};
				}
			});
			if (result.kind === "done") return result.value;
			return { ok: false, why: result.error, unconfirmed: true, modelRefused: false };
		},
		[errorText],
	);
	// A failed send: when its server can say whether the request id was admitted, dismiss it if it was, put a known
	// refusal back in the editor, and keep an unknown outcome as a recovery action of its own. Without that check (a
	// host's own composer) or without a pending record (`recover` false, an intercepted command) a failure comes back
	// into the editor as before.
	const classifyFailure = useCallback(
		async (
			start: SendStart,
			message: Message,
			reason: string,
			returnToDraft: boolean,
			unconfirmed: boolean,
			modelRefused: boolean,
			recover: boolean,
		) => {
			const { overlap, props } = latest.current;
			const check = props.checkSent;
			if (!recover) {
				store.refused(message, reason, start.number);
				return;
			}
			if (check === undefined) {
				if (returnToDraft) store.refused(message, reason, start.number);
				else {
					store.unresolved(start.number);
					store.failed(reason);
				}
				return;
			}
			// Only a definite model refusal is known not to have been admitted. Return it to an empty live prompt so the
			// person can pick another model and resend immediately; keep it as a model-refused recovery card if a newer
			// draft is already in the box or this was a retry. An unconfirmed disconnect while awaiting the model setter's
			// reply keeps the pick on the pending send so Retry honors it.
			if (modelRefused && !unconfirmed) {
				if (returnToDraft && store.read().value.length === 0) {
					store.refused(message, reason, start.number);
					return;
				}
				store.unresolved(start.number, true);
				store.failed(reason);
				return;
			}
			const result = await overlap((ctx) => check({ requestId: start.requestId }, ctx));
			if (result.kind === "done" && result.value) {
				store.acknowledged(start.requestId);
				return;
			}
			if (result.kind === "done" && returnToDraft && !unconfirmed) {
				store.refused(message, reason, start.number);
				return;
			}
			store.unresolved(start.number);
			store.failed(reason);
		},
		[store],
	);
	const retryUnsent = useCallback(
		(entry: Unsent) => {
			// Clears any model refusal on the persisted record as the retry starts: a replacement pick this attempt
			// persists then survives a lost answer or reload for the next retry.
			store.resume(entry.send);
			const { props } = latest.current;
			// A refused model pick is what failed: retry with the current pick, never the stale refused one.
			const expectedModel = entry.modelRefused === true ? undefined : entry.expectedModel;
			const start: SendStart = {
				number: entry.send,
				message: entry.message,
				how: entry.how,
				requestId: entry.requestId,
				...(expectedModel === undefined ? {} : { expectedModel }),
			};
			const how = {
				...entry.how,
				requestId: entry.requestId,
				...(expectedModel === undefined ? {} : { expectedModel }),
				recovery: true as const,
			};
			void attemptSend((ctx) => props.send(toParts(entry.message), how, ctx)).then((result) => {
				if (result.ok) store.acknowledged(entry.requestId);
				else
					void classifyFailure(
						start,
						entry.message,
						result.why,
						false,
						result.unconfirmed,
						result.modelRefused,
						true,
					);
			});
		},
		[store, classifyFailure, attemptSend],
	);
	const dismissUnsent = useCallback((entry: Unsent) => store.dismissed(entry.send), [store]);
	const editUnsent = useCallback(
		(entry: Unsent) => {
			if (!store.editUnsent(entry.send)) return;
			if (entry.attachments !== undefined) uploads.warnLost(entry.attachments);
		},
		[store, uploads],
	);
	// Where a send outside a session goes on once its host handed it over: the page, so it goes on when the composer goes.
	const host = useHost();
	// The mention the text at the open trigger names: a send makes it a chip.
	const [named, setNamed] = useState<TriggerNamed>();
	// How a send goes while Send's menu, Queue/Steer buttons, or a key submits it (`sendAs`); else a press of Send
	// steers, to whom chat mode says.
	const picked = useRef<
		{ readonly whenBusy: WhenBusy; readonly to: SendTo | undefined; readonly fromClick?: boolean } | undefined
	>(undefined);
	// Incremented whenever a draft submits so built-in voice dictation cancels cleanly before the next message.
	const [submitCount, setSubmitCount] = useState(0);
	const onSubmit = useCallback(
		(value: Message, details: ComposerSubmitDetails) => {
			// A shortcut or form can submit even with Send disabled. Don't clear or queue this draft.
			if (latest.current.chatPending) return;
			setNamed(undefined);
			// Elanor sends on no key of its own (`onPromptKey`): a press of Send and a form's submit steer, to whom chat mode
			// says.
			const whenBusy = picked.current?.whenBusy ?? "steer";
			const requested = picked.current?.to ?? modeTo(latest.current.props.chat);
			const message = withAttachedQuotes(withNamedMention(value, named), store.read().value);
			// Enter submits even when the send button is disabled: drop an empty message here. A file is something sent,
			// whatever its name (its chip reads as its name until it lands).
			const parts = toParts(message);
			const session = latest.current.props.where.session;
			const to =
				requested === "people" && session !== undefined && mentionsOwnAgent(parts, session) ? "agent" : requested;
			const how = { whenBusy, to };
			if (!message.some(isUpload) && parts.every((part) => typeof part === "string" && part.trim() === "")) return;
			// A failed upload sends nothing: its notice stays (spec, "Send with a failed file"); nor one the code before a
			// reload started: its notice says to wait or remove it.
			const sending = uploads.sending(message);
			if (sending.kind === "failed" || sending.kind === "stranded") return;
			if (details.event?.type === "click" || picked.current?.fromClick === true) {
				// A tap on Send/Steer/Queue closes a phone's keyboard (spec row). Pressed with a keyboard, Send turns disabled as the
				// field empties, so the focus goes back to the text.
				if (touch) actions.current?.blur();
				else actions.current?.focus({ at: "end" });
			}
			actions.current?.clearHistory();
			setSubmitCount((count) => count + 1);
			const recover =
				latest.current.props.where.session !== undefined && latest.current.props.recovers?.(parts) !== false;
			const expectedModel = latest.current.props.expectedModel?.(parts, how);
			const start = store.sent(message, how, recover, expectedModel);
			uploads.dismissLeftOut();
			// Keep the model pick at submit, including a refusal while attachments are still uploading.
			const { props } = latest.current;
			const sendHow = {
				...start.how,
				requestId: start.requestId,
				...(start.expectedModel === undefined ? {} : { expectedModel: start.expectedModel }),
			};
			const send = (sent: Message, sentParts: readonly SendPart[]) => {
				store.beginSend(start.number, sent);
				void attemptSend((ctx) => props.send(sentParts, sendHow, ctx)).then((result) => {
					if (result.ok) store.acknowledged(start.requestId);
					else
						void classifyFailure(start, sent, result.why, true, result.unconfirmed, result.modelRefused, recover);
				});
			};
			// Outside a session: once its host handed it over to the session it made, the page sends it there; until then a
			// refusal puts it back here, its held files held again.
			const sendOutside = (files: Deferred | undefined) => {
				let handed = false;
				const over: HandOver = (session) => {
					if (handed) return;
					handed = true;
					store.acknowledged(start.requestId);
					handOver(
						{ person: props.person, session, message, how: start.how, files, source: store, sent: start.number },
						host,
						t("handedNotSent"),
					);
				};
				void attemptSend((ctx) => props.send(parts, sendHow, ctx, over)).then((result) => {
					if (handed) return;
					// Answered without a handover: its host sent it itself, and its held files are let go.
					if (result.ok) {
						files?.handOver();
						store.acknowledged(start.requestId);
						return;
					}
					files?.back();
					store.refused(message, result.why, start.number, {
						requestId: start.requestId,
						how: start.how,
					});
				});
			};
			latest.current.props.notice?.onClose();
			switch (sending.kind) {
				case "ready":
					if (latest.current.props.where.session === undefined) sendOutside(undefined);
					else send(message, parts);
					return;
				case "waiting":
					// Sent once its files landed; one failing puts it back where it was sent, its failed chip saying so
					// with its notice (no focus taken: the person may be writing elsewhere).
					void sending.landed.then((landed) =>
						landed === undefined ? store.returned(message, start.number) : send(landed, toParts(landed)),
					);
					return;
				case "deferred":
					// Its held files go over with it into the session its host made.
					sendOutside(sending.files);
			}
		},
		[store, uploads, touch, t, host, classifyFailure, attemptSend, named],
	);
	// Elanor's `submit` calls `onSubmit` at once, or not at all. `to` left out: to whom chat mode says.
	const sendAs = useCallback((whenBusy: WhenBusy, to?: SendTo, fromClick?: boolean) => {
		picked.current = { whenBusy, to, fromClick };
		try {
			actions.current?.submit();
		} finally {
			picked.current = undefined;
		}
	}, []);
	const isSend = useKeyMatch(Send);
	const isQueue = useKeyMatch(Queue);
	const isSendOther = useKeyMatch(SendOther);
	const isChatMode = useKeyMatch(ChatMode);
	// The field's own keys, the person's to change: Queue queues, Send steers (not on a touch screen, where Enter adds a
	// line and only the send button sends); with chat mode, Send other sends the other way unless the draft names @Pi,
	// which always goes to Pi, and Chat mode switches it. Elanor's own key (`submitShortcut`, mod+Enter) is held
	// back when it is none of them, so only the person's keys send; any other key goes on to Elanor's editor (a line, a
	// chip's Backspace).
	const onPromptKey = useCallback(
		(event: KeyboardEvent<HTMLDivElement>) => {
			const native = event.nativeEvent;
			// An input method's keys are its own (229: WebKit can deliver the one that ends a composition with `isComposing`
			// false), and an open list at the caret takes Enter first.
			if (native.isComposing || native.keyCode === 229 || event.defaultPrevented) return;
			if (event.currentTarget.hasAttribute("data-popup-open")) return;
			const chat = latest.current.props.chat;
			const queue = isQueue(native);
			// Send and Queue first: a person who moved Send onto Send other's key sends with it.
			// Queue always explicitly targets Pi (matching the visible Queue button and SendMenu), even in chat mode.
			if (queue || (!touch && isSend(native))) {
				event.preventDefault();
				sendAs(queue ? "followUp" : "steer", queue ? "agent" : undefined);
			} else if (chat !== undefined && isChatMode(native)) {
				event.preventDefault();
				chat.toggle();
			} else if (chat !== undefined && isSendOther(native)) {
				event.preventDefault();
				sendAs("steer", otherTo(chat.on));
			} else if (native.key === "Enter" && !native.shiftKey && (native.metaKey || native.ctrlKey))
				event.preventDefault();
		},
		[isSend, isQueue, isSendOther, isChatMode, touch, sendAs],
	);
	// Not on a touch screen: the focus would raise the keyboard unasked.
	const focusText = useCallback(() => {
		if (!touch) actions.current?.focus({ at: "caret" });
	}, [touch]);
	const slots = props.slots ?? ALL_SLOTS;
	const attaching = slots.includes("attach");
	// Outside a session, files are held until a send makes one, while any `attach` part could take them there.
	const holding = attaching && props.where.session === undefined;
	const attachParts = useAttachParts();
	// How files attach here: the `attach` parts' report while the slot is taken in a session (none attaching: the
	// composer takes no files; the slot dropped, its parts' last report is ignored).
	const [reported, onReport] = useState<PartsReport>(PARTS_LOADING);
	const report = attaching && !holding ? reported : undefined;
	const attach = report?.kind === "attach" ? report : undefined;
	const attachable = holding ? attachParts.length > 0 : attach !== undefined;
	const onAttach = useCallback(
		(files: File[], details: ComposerAttachDetails<MessageChip>) => {
			const normalized = details.reason === "paste" ? normalizePastedFiles(files) : files;
			const chips = holding
				? uploads.hold(normalized)
				: attach === undefined
					? []
					: uploads.attach(normalized, attach);
			if (chips.length > 0) details.insert(spaced(chips));
		},
		[attach, holding, uploads],
	);
	// The failures' Retry: every failed upload again, through the part it went through (its current code); one whose
	// part loads stays as it was; one whose part left, or another plugin's in its place, retries nothing and says so.
	// Held files never fail here: they upload in the session their send was handed over to.
	const retry = useCallback(() => uploads.retry(report?.now ?? NOWHERE), [uploads, report]);
	useImperativeHandle(
		props.ref,
		() => ({
			attach: attachable ? (files) => actions.current?.attach([...files]) : undefined,
			quote: (quote) => {
				const composer = actions.current;
				if (composer === null) return false;
				const draft = store.read().value;
				const value = quotedValue(quote, draft);
				let accepted = value.length > 0;
				if (accepted && quote.kind === "text")
					store.edit(withAttachedQuotes(editorWords(draft), [...draft, ...value]));
				else if (accepted) accepted = composer.insert(value, { startLine: true });
				// Not `focusText`: focus on a touch screen too, as the person asked to reply (spec, "Focus and keyboard").
				composer.focus({ at: "caret" });
				return accepted;
			},
			insert: (value) => {
				const content = typeof value === "string" ? value : [...value];
				if (actions.current?.insert(content, { space: true })) focusText();
			},
			fill: (text) => {
				// The draft's whole value: an empty text is no segment (a value holds no empty strings).
				store.edit(text === "" ? [] : [text]);
				// As a message taken back: the caret at the end, but no focus on a touch screen (no keyboard unasked).
				if (!touch) actions.current?.focus({ at: "end" });
			},
		}),
		[attachable, focusText, store, touch],
	);
	// A queued message taken back to edit: the focus to the field's end, on a touch screen too, as the person asked to
	// edit. The focus given back by a control of the transcript that went (a compaction's Cancel): at the caret, not on
	// a touch screen.
	useEffect(
		() => store.onFocus((why) => (why === "taken-back" ? actions.current?.focus({ at: "end" }) : focusText())),
		[store, focusText],
	);
	const onClose = useCallback(() => {
		store.dismiss();
		focusText();
	}, [store, focusText]);
	// The placing view's notice by its fields: a new object of the same words renders nothing; its `onClose` read when
	// its × is pressed.
	const { footer, header, where, placeholder } = props;
	const noticeText = props.notice?.text;
	const closeNotice = useCallback(() => {
		latest.current.props.notice?.onClose();
		focusText();
	}, [focusText]);
	const [dictateError, setDictateError] = useState<string | undefined>(undefined);
	const closeDictateError = useCallback(() => {
		setDictateError(undefined);
		focusText();
	}, [focusText]);
	const controls = slots.includes("controls");
	const voice = slots.includes("voice");
	const footers = slots.includes("footer");
	const statusSlot = slots.includes("status");
	const belows = slots.includes("below");
	const suggesting = slots.includes("suggestions");
	// Steering or queueing means something only to a session's agent.
	const menu = where.session === undefined ? undefined : sendAs;
	const { chat } = props;
	const chatOn = chat?.on;
	const chatToggle = chat?.toggle;
	const parts = useRegistry(ComposerParts);
	const hasVoicePart = useMemo(
		() => voice && [...(parts?.values() ?? [])].some(({ value }) => value.slot === "voice"),
		[voice, parts],
	);
	const hasStatusPart = useMemo(
		() => statusSlot && [...(parts?.values() ?? [])].some(({ value }) => value.slot === "status"),
		[statusSlot, parts],
	);
	// The row below the field shows only with something in it.
	const footed = useMemo(
		() =>
			footer !== undefined ||
			hasStatusPart ||
			(footers && [...(parts?.values() ?? [])].some(({ value }) => value.slot === "footer")),
		[footer, footers, hasStatusPart, parts],
	);
	// The row under the frame shows only with a part of its slot registered.
	const below = useMemo(
		() => belows && [...(parts?.values() ?? [])].some(({ value }) => value.slot === "below"),
		[belows, parts],
	);
	const field = useMemo(
		() => (
			<Composer.InputGroup data-composer-field="">
				<Composer.Prompt
					aria-label={t("message")}
					data-message=""
					onBlur={store.flush}
					onKeyDown={onPromptKey}
					placeholder={placeholder ?? t("placeholder")}
				/>
				<Composer.Controls className={styles.controls}>
					{attachable ? (
						<Composer.Attach
							aria-label={t("attach")}
							className={styles.attach}
							data-composer-attach=""
							multiple
						/>
					) : null}
					{chatOn === undefined || chatToggle === undefined ? null : (
						<ChatToggle on={chatOn} toggle={chatToggle} />
					)}
					{controls ? <ComposerButtons slot="controls" where={where} /> : null}
					{voice ? (
						hasVoicePart ? (
							<ComposerButtons slot="voice" where={where} />
						) : (
							<DictateButton onError={setDictateError} submitCount={submitCount} />
						)
					) : null}
					<SendOrStop
						chatOn={chatOn === true}
						named={named}
						other={chatOn === undefined ? undefined : otherTo(chatOn)}
						sendAs={menu}
						session={where.session}
						stop={stoppable ? stop : undefined}
						store={store}
					/>
				</Composer.Controls>
			</Composer.InputGroup>
		),
		[
			t,
			stoppable,
			stop,
			where,
			controls,
			voice,
			hasVoicePart,
			submitCount,
			placeholder,
			attachable,
			menu,
			onPromptKey,
			chatOn,
			chatToggle,
			store,
			named,
		],
	);
	// The completions look in the composer's place and in the places the draft's chips add.
	const { location } = props;
	const scopes = useChipScopes(store, where, location);
	const suggestions = useMemo(
		() => (suggesting ? <MessageSuggestions onNamed={setNamed} scopes={scopes} where={where} /> : null),
		[where, scopes, suggesting],
	);
	const marks = useMemo(
		() =>
			mentionMarks(
				() => latest.current.props.check,
				() => latest.current.overlap,
			),
		[],
	);
	useEffect(() => marks.close, [marks]);
	// A check that arrives or changes (the hold went live, a reload) asks again, a restored draft's chips included; one
	// that goes (Send withdrawn) clears the marks and drops an ask under way.
	const { check } = props;
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs at each change of `check`, which `marks` reads through `latest`.
	useEffect(() => marks.recheck(), [check, marks]);
	const content = useMemo(
		() => (
			<>
				<StoppingPanel
					keyboardUp={keyboardUp}
					stop={stoppable ? stop : undefined}
					onFocus={marks.recheck}
					store={store}
				>
					{/* A press on a notice's ×, Retry or action keeps the focus in the text: a phone's keyboard stays up, and
					    nothing moves under the tap. */}
					<Composer.Header className={styles.notices} onMouseDown={keepFocusOnControls}>
						<UnsentSends
							checkSent={props.checkSent}
							onDismiss={dismissUnsent}
							onEdit={editUnsent}
							onRetry={retryUnsent}
							store={store}
						/>
						{header}
						{noticeText === undefined ? null : <EventNotice onClose={closeNotice} text={noticeText} />}
						{dictateError === undefined ? null : <EventNotice onClose={closeDictateError} text={dictateError} />}
						<DraftNotices onClose={onClose} store={store} />
						<UploadNotices focus={focusText} retry={retry} uploads={uploads} />
						<ReplyingTo focus={focusText} store={store} />
					</Composer.Header>
					{field}
					{footed ? (
						<Composer.Footer data-composer-footer="">
							{footers ? <ComposerButtons slot="footer" where={where} /> : null}
							{footer}
							{hasStatusPart ? (
								<div data-composer-status="">
									<ComposerButtons slot="status" where={where} />
								</div>
							) : null}
						</Composer.Footer>
					) : null}
				</StoppingPanel>
				{below ? (
					<div className={styles.below} data-composer-below="">
						<ComposerButtons slot="below" where={where} />
					</div>
				) : null}
				{suggestions}
				{attaching && !holding ? <Attachers onReport={onReport} where={where} /> : null}
			</>
		),
		[
			field,
			footer,
			footed,
			footers,
			hasStatusPart,
			below,
			header,
			noticeText,
			closeNotice,
			dictateError,
			closeDictateError,
			suggestions,
			store,
			stoppable,
			stop,
			keyboardUp,
			onClose,
			focusText,
			where,
			marks,
			uploads,
			attaching,
			holding,
			retry,
			props.checkSent,
			retryUnsent,
			dismissUnsent,
			editUnsent,
		],
	);
	return (
		<DraftRoot
			actions={actions}
			draft={props.draft}
			marks={marks}
			onAttach={attachable ? onAttach : undefined}
			onSubmit={onSubmit}
			store={store}
			touch={touch}
			uploads={uploads}
			where={where}
		>
			{content}
		</DraftRoot>
	);
}

/** The composer's root over draft `store`, memoized: typing renders only it and the prompt, never `children`. */
const DraftRoot = memo(function DraftRoot(props: {
	readonly store: DraftStore;
	/** The draft's key; each draft has its own undo history. */
	readonly draft: string;
	readonly touch: boolean;
	readonly actions: RefObject<ComposerActions<MessageChip> | null>;
	readonly onSubmit: (message: Message, details: ComposerSubmitDetails) => void;
	/** Takes files pasted, dropped or picked; none: the composer takes no files. */
	readonly onAttach: ((files: File[], details: ComposerAttachDetails<MessageChip>) => void) | undefined;
	readonly where: MentionWhere;
	readonly marks: MentionMarks;
	readonly uploads: DraftUploads;
	readonly children: ReactNode;
}) {
	const { t } = useMessages(messages);
	const text = useMessageText();
	const types = useRegistry(MentionTypes);
	const { store, actions, marks, where, uploads } = props;
	const value = useSyncExternalStore(store.subscribe, () => store.read().value);
	const words = useMemo(() => editorWords(value), [value]);
	const marked = useSyncExternalStore(marks.subscribe, marks.read);
	useEffect(() => marks.track(value), [marks, value]);
	const place = useMemo(() => ({ where, marks: marked, uploads }), [where, marked, uploads]);
	const describe = (chip: MessageChip): string => {
		switch (chip.kind) {
			case "mention": {
				const entry = types?.get(chip.type)?.value;
				// A trust boundary: a draft's subject is stored data, from before its type changed or written by hand. A
				// chip of a type this page doesn't have, or a subject its schema refuses, shows as words: say its label.
				if (entry === undefined || checkValue(entry.type.subject, chip.subject) !== undefined) return chip.label;
				// Checked against the type's schema just above: the subject the type's `describe` takes.
				return text(entry.page.describe?.(chip.subject) ?? entry.page.title);
			}
			case "paste":
				return t("pastedText");
			case "quote":
				return t("quotedResponse");
			case "upload":
				return t("uploadedFile");
		}
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: focused once, when the composer comes.
	useEffect(() => {
		// The reader may already be using another control by the time the conversation arrives.
		if (!props.touch && mayTakeFocus()) actions.current?.focus({ at: "end" });
	}, []);
	// Around the root: Elanor renders the chips beside its children, inside its own contexts only.
	return (
		<ChipPlaceContext value={place}>
			<ChipsProvider>
				<Composer.Root<MessageChip>
					actionsRef={actions}
					chipDeletion={chipDeletion}
					chipSelectable={chipSelectable}
					getChipDescription={describe}
					getChipRemovedMessage={(chip) => t("chipRemoved", spokenLabel(chip))}
					getChipSelectedMessage={(chip, key) => t("chipSelected", spokenLabel(chip), describe(chip), key)}
					getPastedValue={(text, { event }) =>
						pastedValue(
							text,
							(lines) => t("lines", lines),
							event.clipboardData === null ? undefined : pastedMentionParts(event.clipboardData),
						)
					}
					historyKey={props.draft}
					onAttach={props.onAttach}
					onSubmit={props.onSubmit}
					onValueChange={(words) => store.edit(withAttachedQuotes(words, store.read().value))}
					renderChip={renderChip}
					// Elanor's own key, which the field holds back unless it is Send or Queue (`onPromptKey`): Enter adds a line
					// unless the person's Send is Enter.
					submitShortcut="mod-enter"
					toText={toText}
					value={words}
				>
					{props.children}
				</Composer.Root>
			</ChipsProvider>
		</ChipPlaceContext>
	);
});

/**
 * The composer's panel, where Escape stops the run under Stop's own rule: only when `stop` is given (the agent works,
 * the holder has Stop) and the field is empty (Elanor's `empty`, the same the button reads: a space is something
 * written). An open popup (the suggestions) takes Escape first: it is handled on bubbling. An input method's Escape is
 * its own (it cancels the composition): a composing key event is left to it, as Elanor's editor does.
 */
function StoppingPanel({
	stop,
	keyboardUp,
	onFocus,
	store,
	children,
}: {
	readonly stop: (() => void) | undefined;
	/** Whether an on-screen keyboard takes room from the page: `data-keyboard-up`, read with the field's focus by CSS. */
	readonly keyboardUp: boolean;
	readonly onFocus: () => void;
	readonly store: DraftStore;
	readonly children: ReactNode;
}) {
	const { empty } = Composer.useStatus();
	const hasQuote = useSyncExternalStore(store.subscribe, () => store.read().value.some(isAttachedQuote));
	const isStop = useKeyMatch(Stop);
	return (
		<Composer.Panel
			className={styles.panel}
			data-composer=""
			data-keyboard-up={keyboardUp ? "" : undefined}
			onFocus={(event) => {
				// Focus moving inside the panel (a button, the field) is no new visit: only one from outside asks again.
				if (!event.currentTarget.contains(event.relatedTarget)) onFocus();
			}}
			onKeyDown={(event) => {
				const { isComposing, keyCode } = event.nativeEvent;
				if (!isStop(event.nativeEvent) || isComposing || keyCode === 229 || event.defaultPrevented) return;
				if (stop === undefined || !empty || hasQuote) return;
				event.preventDefault();
				stop();
			}}
		>
			{children}
		</Composer.Panel>
	);
}

/**
 * While the agent works (`stop !== undefined`), Stop stays always visible in a dedicated fixed slot at the end.
 * When text or attachments are present while working, explicit Queue (always targeting Pi) and Steer/Send controls
 * appear beside Stop. When chat mode is on and the draft doesn't mention Pi, the primary button stays `Send` (matching
 * the room/people default recipient) instead of falsely claiming `Steer`. When idle, Send is unchanged.
 */
function SendOrStop({
	stop,
	sendAs,
	other: alternate,
	chatOn,
	named,
	session,
	store,
}: {
	readonly stop: (() => void) | undefined;
	readonly sendAs: ((whenBusy: WhenBusy, to?: SendTo, fromClick?: boolean) => void) | undefined;
	/** Whom Send's menu offers to send to the other way, with chat mode (`ComposerProps.chat`). */
	readonly other: SendTo | undefined;
	readonly chatOn: boolean;
	readonly named: TriggerNamed | undefined;
	readonly session: SessionId | undefined;
	readonly store: DraftStore;
}) {
	const { t } = useMessages(messages);
	const { empty } = Composer.useStatus();
	const hasQuote = useSyncExternalStore(store.subscribe, () => store.read().value.some(isAttachedQuote));
	const ready = !empty || hasQuote;
	const disabled = useContext(ChatPending) || !ready;
	// Match submission, including a completion that will become a chip when Send is pressed.
	const mentionsPi = useSyncExternalStore(
		store.subscribe,
		() =>
			session !== undefined &&
			mentionsOwnAgent(toParts(withNamedMention(editorWords(store.read().value), named)), session),
	);
	const targetsAgent = !chatOn || mentionsPi;
	const other = mentionsPi ? undefined : alternate;
	if (stop !== undefined) {
		return (
			<div className={styles.workingActions} data-composer-working-actions="">
				{ready ? (
					sendAs === undefined ? (
						<Composer.Submit
							aria-label={t("send")}
							className={styles.workingSend}
							data-composer-send=""
							disabled={disabled}
							key="send"
						/>
					) : (
						<>
							<Button
								aria-label={t("queue")}
								className={styles.queueAction}
								data-composer-queue=""
								density="compact"
								disabled={disabled}
								hierarchy="secondary"
								key="queue"
								onClick={() => sendAs("followUp", "agent", true)}
								type="button"
							>
								{t("queue")}
							</Button>
							<SendMenu
								disabled={disabled}
								key="steer"
								other={other}
								sendAs={sendAs}
								targetsAgent={targetsAgent}
								working
							/>
						</>
					)
				) : null}
				{/* Stop stays anchored in its dedicated rightmost slot for the entire run. */}
				<Composer.Stop
					aria-label={t("stop")}
					className={styles.stopAction}
					data-composer-stop=""
					key="stop"
					onClick={stop}
					render={<button data-hierarchy="tertiary" type="button" />}
					semantic="negative"
				/>
			</div>
		);
	}
	return sendAs === undefined ? (
		<Composer.Submit aria-label={t("send")} data-composer-send="" disabled={disabled} key="send" />
	) : (
		<SendMenu
			disabled={disabled}
			key="send"
			other={other}
			sendAs={sendAs}
			targetsAgent={targetsAgent}
			working={false}
		/>
	);
}

/** Selected passages attached to the draft above the editor, each removable without changing the typed reply. */
function ReplyingTo({ store, focus }: { readonly store: DraftStore; readonly focus: () => void }) {
	const { t } = useMessages(messages);
	const draft = useSyncExternalStore(store.subscribe, () => store.read().value);
	const quotes = draft.filter(isAttachedQuote);
	if (quotes.length === 0) return null;
	return (
		<section aria-label={t("replyingTo")} className={styles.replyingTo} data-composer-reply="">
			<div className={styles.replyingToLabel}>{t("replyingTo")}</div>
			{quotes.map((quote) => (
				<div className={styles.replyingToRow} key={quote.id}>
					<ElanorMessage.Quote className={styles.replyingToText}>{quote.label}</ElanorMessage.Quote>
					<IconButton
						aria-label={t("removeReplyQuote", spokenLabel(quote))}
						density="compact"
						hierarchy="tertiary"
						onClick={() => {
							store.edit(
								store.read().value.filter((segment) => !isAttachedQuote(segment) || segment.id !== quote.id),
							);
							focus();
						}}
						type="button"
					>
						<CloseIcon />
					</IconButton>
				</div>
			))}
		</section>
	);
}

/** The notices above the field for draft `store`: the draft not saved (a state, no ×), the last failure. */
function DraftNotices({ store, onClose }: { readonly store: DraftStore; readonly onClose: () => void }) {
	const { t } = useMessages(messages);
	const unsaved = useSyncExternalStore(store.subscribe, () => store.read().unsaved);
	const failure = useSyncExternalStore(store.subscribe, () => store.read().failure);
	return (
		<>
			{unsaved ? (
				<Notice.Root data-notice="warning" semantic="warning">
					<Notice.Icon />
					<Notice.Title>{t("draftNotSaved")}</Notice.Title>
				</Notice.Root>
			) : null}
			{failure === undefined ? null : <EventNotice onClose={onClose} text={failure} />}
		</>
	);
}

/** An event above the field (a refused send or pick): negative, with a ×, which calls `onClose` once it has closed. */
function EventNotice({ text, onClose }: { readonly text: string; readonly onClose: () => void }) {
	const { t } = useMessages(messages);
	return (
		<Notice.Root data-notice="negative" onClose={onClose} semantic="negative">
			<Notice.Icon />
			<Notice.Title>{text}</Notice.Title>
			<Notice.Close aria-label={t("close")} />
		</Notice.Root>
	);
}

/** Apply the completion only if its text still occupies the original editor range. */
function withNamedMention(value: Message, named: TriggerNamed | undefined): Message {
	return named === undefined ? value : (withChipAt(value, named.at, named.chip) ?? value);
}

/** Whom a send goes to as chat mode says: the people while it is on, else (none given too) the agent. */
function modeTo(chat: ComposerChat | undefined): SendTo {
	return chat?.on === true ? "people" : "agent";
}

/** Whom Send other sends to, chat mode on or off (`on`): the other way from the mode's. */
function otherTo(on: boolean): SendTo {
	return on ? "agent" : "people";
}

/** Upload chips as they go in together: in their order, a space between them. */
function spaced(chips: readonly UploadChip[]): (string | MessageChip)[] {
	return chips.flatMap((chip, at) => (at === 0 ? [chip] : [" ", chip]));
}
