// The composer wired to a conversation (`SessionComposer`, target §18), with its model picker, where it works (a computer
// icon, its tooltip saying where; a press moves it with Configure) and figures in its footer row (`ComposerFooterView`).
// Nothing for a reader without Send (no disabled composer). On an archived subagent, a send by a reader with Archive
// restores it first; a reader without Archive gets no composer there. Its model choice, the subagent's name and whether
// it is archived are the conversation's own (`ConversationChoice`), so another conversation's activity renders it not.
//
// A send waits for a pick, naming it for the worker to check. A send goes after the messages handed into its
// conversation still on their way (`handed-sends.tsx`: a new session's first message).
//
// `/compact [instructions]` sent by a reader with Configure compacts the conversation's context instead of reaching the
// agent (pi's built-in command); Compact context… in the command menu does the same. Both run through the composer's
// action on the feed's Configure, which keeps the feed held while the compaction is out (10-60 s): leaving the session
// meanwhile lets no linger release the feed, which would cut the call and put the text back though it compacts.
//
// It holds the same feed as the transcript. The field's `check` over the conversation's `Mentions` is held only while
// the feed is held with Send, so asking never starts a worker the feed hadn't.

import { Chip, Composer as ElanorComposer, Notice } from "@earendil-works/elanor-react";
import { type Context, isChordError, type SessionId, uuidv7 } from "@earendil-works/pi-roam/v1";
import { type ModelChoice, sameModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { Mentions, type MentionWhere } from "@earendil-works/pi-roam/v1/mentions";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import {
	type AgentConversation,
	type AgentKind,
	ConversationChoice,
	mentionsOwnAgent,
	type PersistentStatus,
	remainingPersistentMs,
	type SendPart,
} from "@earendil-works/pi-roam/v1/sessions";
import {
	type Access,
	ErrorLine,
	type Held,
	useAction,
	useErrorText,
	useHeld,
	useHost,
	useMe,
	useMessages,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import {
	ModelCommands,
	ModelPicker,
	type ModelPickerHandle,
	useModelNotice,
	useSessionModels,
} from "@earendil-works/pi-roam/v1/web/providers";
import {
	LocationCommand,
	MakeDefaultCommand,
	SessionLocation,
	useMainConversation,
	useSessionAgent,
} from "@earendil-works/pi-roam/v1/web/sessions";
import {
	type ReactNode,
	type Ref,
	type RefObject,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { ChatPending, DecideChatMode, useChatMode, useOtherSender } from "./chat-mode.tsx";
import { compactAsked } from "./compact-command.ts";
import { ComposerButtons } from "./composer-buttons.tsx";
import { ComposerFooterImpl } from "./composer-footer.tsx";
import {
	Composer,
	ComposerFooterView,
	type ComposerHandle,
	type ComposerPart,
	ComposerParts,
	type ComposerProps,
	type SendHow,
	type SessionComposerHandle,
	type SessionComposerProps,
} from "./contract.web.ts";
import type { ActiveModel } from "./conversation-figures.ts";
import { useConversationHold } from "./conversation-hold.ts";
import type { ConversationModel, ConversationModels } from "./conversation-model.ts";
import { conversationDraft, draftStoreOf, useDraftStore } from "./draft.ts";
import { ConversationFigures } from "./figures.tsx";
import { forkAsked, useBranchActions } from "./fork-command.ts";
import { handedOut } from "./handed-sends.tsx";
import { type Compacting, useCompactContext, useStopRun, useSwitchBranch } from "./menu-commands.tsx";
import { messages } from "./messages.ts";
import { ModelRefused, type ModelSetter, useModelChoice } from "./model-choice.ts";
import { useTakenBack } from "./taken-back.ts";
import { useTouch } from "./touch.ts";
import { useSliceSubscribe } from "./transcript-context.ts";

/** A hold reading no member: `Mentions` has none. */
const NO_READ = [] as const;

const CHOICE_READ = ["model", "applied", "persistent", "name", "archived"] as const;

/** Slots handled directly by `Composer` inside `SessionComposerView`; `"status"` is hosted inside `ComposerFooterView`. */
const SESSION_COMPOSER_SLOTS: readonly ComposerPart["slot"][] = [
	"controls",
	"voice",
	"footer",
	"below",
	"suggestions",
	"attach",
];

/** Only the pill ticks, and only while a persistent reasoning deadline is counting down. */
export function PersistentCountdown({ status }: { readonly status: PersistentStatus }) {
	const { t } = useMessages(messages);
	const [now, setNow] = useState(Date.now);
	const remaining = remainingPersistentMs(status, now);
	useEffect(() => {
		if (!remaining) return;
		const timer = setTimeout(() => setNow(Date.now()), remaining % 1000 || 1000);
		return () => clearTimeout(timer);
	}, [remaining]);
	if (remaining === undefined) return null;
	return (
		<Chip.Root data-persistent-countdown="" density="compact" variant="soft">
			<Chip.Label>{t("persistentRemaining", t("elapsed", Math.ceil(remaining / 1000)))}</Chip.Label>
		</Chip.Root>
	);
}

/** The session's composer (see the file's head). */
export function SessionComposerView(props: SessionComposerProps & { readonly models: ConversationModels }) {
	const hold = useConversationHold(props.models, props.session, props.conversation);
	const sender = hold.kind === "ready" ? hold.feed.can.send : undefined;
	// Loading, a refusal and a failure are the transcript's to say: no composer meanwhile.
	if (hold.kind !== "ready" || sender === undefined) return null;
	return (
		<Wired
			key={`${props.session}:${props.conversation}`}
			{...props}
			model={hold.model}
			feed={hold.feed}
			sender={sender}
		/>
	);
}

/**
 * The field over a feed granted Send (`sender`; and Read), with the session's agent thing's pickers in its footer,
 * once the agent thing and the conversation's choice are held: one composer from then on (a remount would lose the
 * focus).
 */
function Wired(
	props: SessionComposerProps & {
		readonly model: ConversationModel;
		readonly feed: Held<typeof AgentConversation>;
		readonly sender: Sender;
	},
) {
	const { model, feed, sender, session, conversation } = props;
	// `busy` as the conversation's live slice tells it (the composer's own hold of the feed keeps the model following).
	const busy = useSyncExternalStore(useSliceSubscribe(model.live, "busy"), () => model.live.get("busy"));
	// The session's own agent thing, held once per page: what the reader may do (Configure, Archive), no member read.
	const hold = useSessionAgent(session, NO_READ);
	const agent = hold.kind === "ready" ? hold.held : undefined;
	const configure = agent?.can.configure;
	// This conversation's choice (its own, else the session's for the main one, else its reported model), its subagent's
	// name and whether it is archived: an object of its own, so another conversation's activity renders it not.
	const own = useHeld(ConversationChoice, { session, conversation }, CHOICE_READ);
	const known = own.kind === "ready" ? own.held.data : undefined;
	const restore = useRestore(agent?.can.archive, known?.archived);
	const saved = known?.model;
	// Each pick shows at once, but the server checks the offer before writing. A slower check for the first
	// model must not undo a thinking level picked on top of it. A refusal still lets the next choice through.
	const writing = useRef<Promise<unknown>>(undefined);
	const setter = useMemo<ModelSetter | undefined>(() => {
		if (configure === undefined) return undefined;
		return async (choice, ctx) => {
			const save = () => configure.setModel({ conversation, model: choice }, ctx);
			const write = writing.current?.then(save, save) ?? save();
			writing.current = write;
			try {
				await write;
			} finally {
				if (writing.current === write) writing.current = undefined;
			}
		};
	}, [configure, conversation]);
	const offered = useSessionModels(session, "own");
	const models = offered.kind === "ready" ? offered.rows : undefined;
	// The models refused or failed: said above the field, instead of waiting for them for good.
	const unoffered =
		offered.kind === "failed" ? offered.error : offered.kind === "unavailable" ? offered.why : undefined;
	const choice = useModelChoice(saved, setter, models, configure);
	// The choice loads with the agent thing: until then, as the models loading.
	const shownModels = saved === undefined ? undefined : models;
	const { t } = useMessages(messages);
	// Some model offered here to choose: the providers' rule (`modelOffer(models, null) !== "none"`), which their page
	// contract doesn't export.
	const modelsOffered = shownModels?.some((row) => row.models.length !== 0) === true;
	// No model to answer: none offered or the choice gone (the providers' words), or none chosen while some is offered.
	const unanswered = useModelNotice(shownModels, choice.chosen);
	const noModel = unanswered ?? (modelsOffered && choice.chosen === null ? t("noModelChosen") : undefined);
	// Announced only when it starts while the person watches: one there as the models and the choice arrive is no news.
	const [answering, setAnswering] = useState(false);
	if (!answering && models !== undefined && choice.chosen !== undefined && noModel === undefined) setAnswering(true);
	// A subagent's composer names it: its registry name.
	const name = known?.name ?? undefined;
	const picker = useRef<ModelPickerHandle>(null);
	// Above the field, one state: an archived subagent's note first (a send restores it before anything answers), then
	// the models refused or failed, then why no model answers, with Choose model for a reader who can change the choice
	// while some model is offered (none offered: nothing to choose). Each keyed by its words, so new words are a new
	// notice, announced when live.
	const restores = restore?.kind === "archived";
	const choosable = setter !== undefined && modelsOffered;
	const header = useMemo(() => {
		if (restores) return <StateNotice key="archived" live={false} text={t("restoresSubagent")} />;
		if (unoffered !== undefined) return <StateNotice key={unoffered} live={false} text={unoffered} />;
		if (noModel === undefined) return undefined;
		const action = choosable ? <ChooseModel picker={picker} /> : undefined;
		return <StateNotice action={action} key={noModel} live={answering} text={noModel} />;
	}, [restores, unoffered, noModel, answering, choosable, t]);
	const field = useRef<ComposerHandle>(null);
	// A fill asked before the field shows (it waits for the holds above): kept, then made once the field's handle comes.
	const pendingFill = useRef<string | undefined>(undefined);
	const onField = useCallback((handle: ComposerHandle | null) => {
		field.current = handle;
		const text = pendingFill.current;
		if (handle === null || text === undefined) return;
		pendingFill.current = undefined;
		handle.fill(text);
	}, []);
	// The feed's Configure, whose `compact` runs through an action of its own on it: the feed stays held while a
	// compaction is out (the composer's own action, which runs `send`, names no object). `overlap`: a second one while
	// one is out reaches the worker, which refuses it. One function while Configure stays.
	const host = useHost();
	const compactor = feed.can.configure;
	const { overlap: compacting } = useAction(compactor);
	const compact = useMemo<Compacting | undefined>(
		() => compactor && ((args) => compacting((ctx) => compactor.compact(args, ctx))),
		[compactor, compacting],
	);
	// Compact context…'s and context-popover Compact now's refusal ("Nothing to compact yet"), said above the field as
	// a refused pick is.
	const [refused, setRefused] = useState<string>();
	const active = useMainConversation(session);
	const branchFeed = active.kind === "ready" && active.main === conversation ? compactor : undefined;
	const { actions: branches } = useBranchActions(branchFeed, configure);
	const fork = branches?.fork;
	useSwitchBranch(branchFeed, conversation, branches?.select, setRefused);
	const where = useMemo<MentionWhere>(() => ({ workspace: session, session, conversation }), [session, conversation]);
	const parts = useRegistry(ComposerParts);
	const hasStatusPart = useMemo(
		() => [...(parts?.values() ?? [])].some(({ value }) => value.slot === "status"),
		[parts],
	);
	const size = contextWindow(shownModels, choice.chosen);
	const activeModel = useMemo(() => activeModelOf(shownModels, choice.chosen), [shownModels, choice.chosen]);
	const footer = useMemo(
		() => (
			<ComposerFooterView
				BuiltIn={ComposerFooterImpl}
				figures={
					<>
						{known?.persistent && (
							<PersistentCountdown key={known.persistent.deadlineAt} status={known.persistent} />
						)}
						<ConversationFigures
							activeModel={activeModel}
							compact={compact}
							conversation={conversation}
							model={model}
							onCompactRefused={setRefused}
							session={session}
							size={size}
						/>
					</>
				}
				location={<SessionLocation conversation={conversation} look="icon" session={session} />}
				pickers={
					<FooterPicker
						applied={known?.applied}
						models={shownModels}
						onChange={setter === undefined ? undefined : choice.choose}
						picker={picker}
						session={session}
						value={choice.chosen ?? null}
					/>
				}
				status={hasStatusPart ? <ComposerButtons slot="status" where={where} /> : undefined}
			/>
		),
		[
			shownModels,
			setter,
			choice.chosen,
			choice.choose,
			session,
			conversation,
			model,
			size,
			activeModel,
			known?.applied,
			known?.persistent,
			compact,
			hasStatusPart,
			where,
		],
	);
	const reader = useMe();
	const person = reader?.kind === "person" ? reader.person : undefined;
	// The reader's own queued messages a Stop withdrew come back into this draft.
	const draft = conversationDraft(session, conversation);
	const draftStore = useDraftStore(person, draft);
	useTakenBack(session, conversation, sender, person, draft);
	// Chat mode, the reader's own: in the main conversation only (a subagent's has a name), where people talk.
	const mode = useChatMode(session, person);
	const main = known !== undefined && known.name === null;
	// Keep the choice, but don't send to people or offer the switch while only the reader can send.
	const access = useOtherSender(session, main ? person : undefined);
	const chat = access.kind === "shared" ? mode : undefined;
	// A pending check isn't a solo session. Keep the composer mounted so typing, focus and uploads survive it.
	const pending = mode?.on === true && access.kind === "loading";
	const { afterPick, expected: expectedPick } = choice;
	const { run: retryRun, overlap: sending } = useAction(sender);
	const errorText = useErrorText();
	const send = useCallback(
		async (
			parts: readonly SendPart[],
			{ whenBusy, to, requestId: given, expectedModel, recovery }: SendHow,
			ctx: Context,
		) => {
			// A replacement Composer may submit even while the built-in one disables Send.
			if (pending) throw new Error(t("loading"));
			if (recovery !== true && fork !== undefined && forkAsked(parts)) {
				const result = await fork();
				if (result.kind === "failed") throw new Error(result.error);
				return;
			}
			// Without Configure the text goes to the agent as typed. A recovered retry always submits its literal text:
			// the original send was not intercepted, even if Configure was granted since.
			const asked = recovery === true ? undefined : compactAsked(parts);
			if (asked !== undefined && compact !== undefined) {
				const result = await compact(asked);
				// Refused: the composer puts the text back with the refusal's words.
				if (result.kind === "failed") throw new Error(result.error);
				return;
			}
			const requestId = given ?? uuidv7();
			const waitsForPick = afterPick !== undefined && !(to === "people" && !mentionsOwnAgent(parts, session));
			const expected = expectedModel ?? (waitsForPick ? expectedPick : undefined);
			// Persist the pick the send will name before waiting for its write, so recovery after a reload keeps it.
			if (expected !== undefined && person !== undefined)
				draftStoreOf(host, person, draft).setExpectedModel(requestId, expected);
			// An archived subagent is restored before it gets the message (a refused restore sends nothing).
			if (restore?.kind === "archived") await restore.archive.archiveAgent({ conversation, archived: false }, ctx);
			// After the messages handed into this conversation before it (a new session's first one, on its way).
			await handedOut(host, session, conversation, ctx);
			const input = { parts: [...parts], whenBusy, to, requestId };
			const submit = async (pick?: ModelChoice) => {
				try {
					return await sender.submit(pick === undefined ? input : { ...input, expectedModel: pick }, ctx);
				} catch (error) {
					if (modelNotApplied(error)) throw new ModelRefused(errorText(error), { cause: error });
					throw error;
				}
			};
			// A recovered send already carries the model pick its original send expected: the worker checks it. A new
			// send's pick waits for its write to land first, even when its pending record already names it.
			const confirmsPick =
				expectedModel !== undefined &&
				afterPick !== undefined &&
				waitsForPick &&
				expectedPick !== undefined &&
				sameModelChoice(expectedPick, expectedModel);
			if (expectedModel !== undefined && !confirmsPick) return submit(expectedModel);
			if (afterPick === undefined || !waitsForPick) return submit();
			// Keep the feed held across both waits, even if the person leaves the session.
			const result = await sending(() =>
				afterPick(async (expectedModel) => {
					await submit(expectedModel);
				}, ctx).then(
					() => ({ ok: true as const }),
					(error: unknown) => ({ ok: false as const, error }),
				),
			);
			if (result.kind === "failed") throw new Error(result.error);
			if (!result.value.ok) throw result.value.error;
		},
		[
			sender,
			restore,
			conversation,
			compact,
			fork,
			host,
			session,
			pending,
			t,
			afterPick,
			expectedPick,
			sending,
			person,
			draft,
			errorText,
		],
	);
	const recovers = useCallback(
		(parts: readonly SendPart[]) =>
			(compact === undefined || compactAsked(parts) === undefined) && (fork === undefined || !forkAsked(parts)),
		[compact, fork],
	);
	const expectedModelAtSubmit = useCallback(
		(parts: readonly SendPart[], how: SendHow) =>
			afterPick !== undefined && !(how.to === "people" && !mentionsOwnAgent(parts, session))
				? expectedPick
				: undefined,
		[afterPick, expectedPick, session],
	);
	const checkSent = useMemo<ComposerProps["checkSent"]>(
		() => (sender === undefined ? undefined : (request, ctx) => sender.sent(request, ctx)),
		[sender],
	);
	const retry = useCallback(() => {
		// Without a known restore state (an archived subagent without Archive, or while the choice loads), never skip the
		// restore and continue: the composer's Retry is withdrawn until this resolves.
		if (restore === undefined) return;
		const restoring = restore;
		const call = async (ctx: Context): Promise<void> => {
			// An archived subagent is restored before it continues, as it is before a send.
			if (restoring.kind === "archived")
				await restoring.archive.archiveAgent({ conversation, archived: false }, ctx);
			if (afterPick === undefined) await sender.continueRun({}, ctx);
			else
				await afterPick(async (expectedModel) => {
					await sender.continueRun({ expectedModel }, ctx);
				}, ctx);
		};
		void retryRun(call).then((result) => {
			if (result.kind === "failed") draftStore?.failed(result.error);
		});
	}, [afterPick, conversation, draftStore, restore, sender, retryRun]);
	const handle = useMemo<SessionComposerHandle>(
		() => ({
			quote: (quote) => {
				const composer = field.current;
				return composer === null ? false : composer.quote(quote);
			},
			insert: (value) => field.current?.insert(value),
			fill: (text) => {
				if (field.current === null) pendingFill.current = text;
				else field.current.fill(text);
			},
			// Read when asked: the field's handle answers it only while files can attach there.
			get attach() {
				return field.current?.attach;
			},
			pickModel: () => picker.current?.open(),
			retry,
		}),
		[retry],
	);
	const mentions = useHeld(Mentions, { session, conversation }, NO_READ);
	// Send's `check`: the reference's own method, one function while Send stays.
	const checker = mentions.kind === "ready" ? mentions.held.can.send?.check : undefined;
	const check = useMemo<ComposerProps["check"]>(
		() => checker && ((asked, ctx) => checker({ mentions: [...asked] }, ctx)),
		[checker],
	);
	// Stop's `abort`: the reference's own method, one function while Stop stays.
	const stop = feed.can.stop?.abort;
	useStopRun(busy ? stop : undefined);
	const notice = useMemo(
		() => (refused === undefined ? choice.notice : { text: refused, onClose: () => setRefused(undefined) }),
		[refused, choice.notice],
	);
	useCompactContext(compact, setRefused);
	// A subagent's composer names it.
	const placeholder = name === undefined ? undefined : t("placeholderTo", name);
	// Where the composer goes, a refused or failed agent thing or choice says so (the transcript's hold is ready).
	const missing = hold.kind === "ready" ? own : hold;
	if (missing?.kind === "failed") return <ErrorLine text={missing.error} />;
	if (missing?.kind === "unavailable") return <ErrorLine text={missing.why ?? t("composerUnavailable")} />;
	// Both held first: the field never shows before what the reader may do there is known (Configure, Archive).
	if (hold.kind !== "ready" || restore === undefined) return null;
	if (mode?.on && access.kind === "failed") return <ErrorLine text={access.error} />;
	if (mode?.on && access.kind === "unavailable") return <ErrorLine text={access.why ?? t("composerUnavailable")} />;
	return (
		<>
			<ComposerHandleAttachment handle={handle} ref={props.ref} />
			{setter === undefined ? null : (
				<ModelCommands
					applied={known?.applied}
					models={shownModels}
					onChange={choice.choose}
					savedThinking
					value={choice.chosen ?? null}
				/>
			)}
			<MakeDefaultCommand models={shownModels} value={choice.chosen} workspace={session} />
			{main && mode === undefined && person !== undefined ? (
				<DecideChatMode person={person} session={session} />
			) : null}
			{configure === undefined ? null : (
				<LocationCommand conversation={conversation} kind="conversation" session={session} />
			)}
			<ChatPending value={pending}>
				<Composer
					draft={draft}
					where={where}
					slots={SESSION_COMPOSER_SLOTS}
					send={send}
					checkSent={checkSent}
					recovers={recovers}
					expectedModel={expectedModelAtSubmit}
					check={check}
					stop={busy ? stop : undefined}
					footer={footer}
					notice={notice}
					placeholder={pending ? t("loading") : chat?.on === true ? t("placeholderChat") : placeholder}
					chat={chat}
					header={header}
					ref={onField}
				/>
			</ChatPending>
		</>
	);
}

/** Whether `error` is the harness refusing `expectedModel` at submit/follow-up: a model refusal, not a send refusal. */
function modelNotApplied(error: unknown): boolean {
	if (!isChordError(error, "invalid") || error.reason !== "args") return false;
	const details = error.details;
	if (typeof details !== "object" || details === null || !("message" in details)) return false;
	const message = (details as { readonly message?: unknown }).message;
	if (typeof message !== "object" || message === null) return false;
	const record = message as { readonly namespace?: unknown; readonly key?: unknown };
	return record.namespace === "pi.harness" && record.key === "modelNotApplied";
}

/**
 * Gives the host the composer's handle only while the wired composer itself renders, after its agent, choice and
 * restore gates pass: an archived subagent without Archive or a pending restore attaches no handle, so its Retry is
 * never exposed. A replacement composer keeps its own existing handle contract.
 */
function ComposerHandleAttachment({
	handle,
	ref,
}: {
	readonly handle: SessionComposerHandle;
	readonly ref: Ref<SessionComposerHandle> | undefined;
}) {
	useImperativeHandle(ref, () => handle, [handle]);
	return null;
}

/** A state above the composer's field: Elanor's warning notice without a ×, announced when `live`, with `action`. */
function StateNotice(props: { readonly text: string; readonly live: boolean; readonly action?: ReactNode }) {
	return (
		<Notice.Root data-composer-state="" live={props.live} semantic="warning">
			<Notice.Icon />
			<Notice.Title>{props.text}</Notice.Title>
			{props.action === undefined ? null : <Notice.Actions>{props.action}</Notice.Actions>}
		</Notice.Root>
	);
}

/**
 * The no-model notice's action: opens the footer's model picker. On a touch screen the field gives up the focus first:
 * the press kept it in the text (the composer's `keepFocusOnControls`), and the footer, with the picker, shows only
 * while the keyboard is down.
 */
function ChooseModel({ picker }: { readonly picker: RefObject<ModelPickerHandle | null> }) {
	const { t } = useMessages(messages);
	const actions = ElanorComposer.useActions();
	const touch = useTouch();
	const choose = () => {
		if (touch) actions.blur();
		picker.current?.open();
	};
	return (
		<Notice.Action data-composer-state-action="" onClick={choose}>
			{t("chooseModel")}
		</Notice.Action>
	);
}

/**
 * `ModelPicker` in the composer's footer, a toolbar's ghost triggers: inside `Composer.Root`, so a pick or a close puts
 * the focus back in its text at the caret; not on a touch screen, where that would raise the keyboard.
 */
function FooterPicker(props: {
	readonly applied: ModelChoice | null | undefined;
	/** Where its empty list adds a model provider: the session. */
	readonly session: SessionId;
	readonly models: readonly ProviderRows[] | undefined;
	readonly value: ModelChoice | null;
	readonly onChange: ((choice: ModelChoice) => void) | undefined;
	/** Receives the picker's handle while it can change the choice (the composer's `pickModel`). */
	readonly picker: RefObject<ModelPickerHandle | null>;
}) {
	const actions = ElanorComposer.useActions();
	const touch = useTouch();
	const returnFocus = useCallback(() => actions.focus({ at: "caret" }), [actions]);
	return (
		<ModelPicker
			addProvidersAt={props.session}
			applied={props.applied}
			models={props.models}
			onChange={props.onChange}
			ref={props.picker}
			returnFocus={touch ? undefined : returnFocus}
			savedThinking
			value={props.value}
			variant="ghost"
		/>
	);
}

/**
 * The context window of the model `choice` names among `models`: `undefined` while either loads, `null` without a
 * model or for one no longer offered.
 */
function contextWindow(
	models: readonly ProviderRows[] | undefined,
	choice: ModelChoice | null | undefined,
): number | null | undefined {
	if (models === undefined || choice === undefined) return undefined;
	if (choice === null) return null;
	const row = models.find(({ provider }) => provider === choice.provider);
	return row?.models.find((info) => info.model === choice.model)?.contextWindow ?? null;
}

/** Active model identity for context estimation (excludes incompatible prior model usage/signatures on model switch). */
function activeModelOf(
	models: readonly ProviderRows[] | undefined,
	choice: ModelChoice | null | undefined,
): ActiveModel | undefined {
	if (choice === undefined || choice === null) return undefined;
	const info = models
		?.find(({ provider }) => provider === choice.provider)
		?.models.find((each) => each.model === choice.model);
	const provider = info?.provider;
	const api =
		info?.api ??
		(info?.googleApi === "interactions"
			? "google-interactions"
			: info?.googleApi === "generate-content"
				? "google-generative-ai"
				: undefined);
	return {
		model: choice.model,
		...(provider === undefined ? {} : { provider }),
		...(api === undefined ? {} : { api }),
	};
}

/**
 * Whether a send restores its conversation first (`archived`, its choice's flag: the main conversation never is):
 * `live`, it isn't archived; `archived` with what Archive gives (`archive`), which restores it; `undefined` while that
 * isn't known or for a reader without Archive.
 */
function useRestore(
	archive: Archiver | undefined,
	archived: boolean | undefined,
): { readonly kind: "live" } | { readonly kind: "archived"; readonly archive: Archiver } | undefined {
	return useMemo(() => {
		if (archived === undefined) return undefined;
		if (!archived) return LIVE;
		return archive === undefined ? undefined : { kind: "archived", archive };
	}, [archived, archive]);
}

/** A conversation not archived. */
const LIVE = { kind: "live" } as const;

/** What Archive gives of the agent thing. */
type Archiver = Access<typeof AgentKind.contract, "archive">;

/** What Send gives of the feed. */
type Sender = Access<typeof AgentConversation, "send">;
