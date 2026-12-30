// A person's unsent message (words and chips) per draft key, with the composer's notices about it.
// The words are a stored page slot (`DraftWords`): a reload of this plugin or the page finds them, two composers of one
// draft (one transcript in two panes) show one value, kept in browser storage per person and device and given up last
// when storage is full (`evict: "last"`: the person's own words outlast every layout and width); what storage couldn't
// keep is said (`unsaved`). Typing changes the shared draft at once, but writes only after a pause, on blur, or before
// leaving the draft or page. A send and its recovery state are written synchronously.
//
// An upload's chip is never stored (a page load ends the upload): while a draft has one, the draft as the composer
// holds it is page state beside the stored words. A send is written pending before it goes out, with its request id,
// the model pick it expects and how it goes. While the page that started it lives it is not shown; once that page is
// gone, or once its outcome is unknown, it is a recovery action of its own, apart from the person's typed draft (which
// stays in the editor). Retrying it uses its original request id and how it went, so Durable's dedupe places it once; a
// message back in the editor (a known refusal) is the person's text, and sending it unchanged reuses its request id,
// while an edit makes it the person's own text with a new one. A message taken back from a queue has no identity of
// its own. A send still waiting on uploads keeps only their names, never their files: when its page goes, the names and
// words return to the editor as upload chips a page load can't send, with the composer's attach-again notice.

import { checkValue, type Host, type PersonId, type SessionId, uuidv7 } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, ModelChoice, sameModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SendTo, WhenBusy } from "@earendil-works/pi-roam/v1/sessions";
import { type SlotHandle, slotOf, useHost } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect } from "react";
import { editorWords, isAttachedQuote, isUpload, Message } from "./chips.tsx";
import type { SendHow } from "./contract.web.ts";
import { transcriptWeb } from "./web-plugin.ts";

/** A draft as the composer shows it. */
export type Draft = {
	readonly value: Message;
	/** Unacknowledged sends from another page or of unknown outcome, shown apart from `value`. */
	readonly unsent: readonly Unsent[];

	/** The last write to browser storage failed (refused, or full): the draft lasts only as long as the page. */
	readonly unsaved: boolean;
	/** Why the last send or stop failed, until it is closed or the next send. */
	readonly failure: string | undefined;
};

/** A send kept apart from the editor: its identity, its message, how it goes, and whether a retry is now out. */
export type Unsent = {
	readonly send: number;
	readonly requestId: string;
	readonly message: Message;
	readonly how: SendHow;
	readonly expectedModel?: ModelChoice;
	/** A send waiting on uploads when its page went: its files by name (never files), and no Retry. */
	readonly attachments?: readonly UnsentAttachment[];
	/** A send whose model pick was refused: retried with the current pick, or edited back into an empty draft. */
	readonly modelRefused?: true;
	/** A retry of it is out now. */
	readonly sending: boolean;
};

/** A file an interrupted upload send held, by its upload chip's id and name. */
export type UnsentAttachment = { readonly id: string; readonly label: string };

/** A send's identity, reused when a message is resent unchanged. */
export type SendRetry = {
	readonly requestId: string;
	readonly expectedModel?: ModelChoice;
	readonly how?: SendHow;
};

/** A send a submit starts: its message and how it goes, its number in the draft and its request id. */
export type SendStart = {
	readonly number: number;
	readonly message: Message;
	readonly how: SendHow;
	readonly requestId: string;
	readonly expectedModel?: ModelChoice;
};

/** One draft's store (see `Draft`), for `useSyncExternalStore`. */
export type DraftStore = {
	readonly read: () => Draft;
	readonly subscribe: (changed: () => void) => () => void;
	readonly edit: (value: Message) => void;
	/** Writes a buffered edit now. */
	readonly flush: () => void;
	/**
	 * After a send: empties the draft, clears the failure and records `message` as pending with its own request id (a
	 * single restored send sent unchanged keeps its own), for `beginSend`, `acknowledged`, `refused`, `returned` and
	 * `unresolved`. Called with no message (a draft cleared without a send), records no pending action; `recover`
	 * false (a new-session screen, whose retry could make another session) keeps no pending across a page load; an
	 * `expectedModel` (a pick the send expects, read before it waits on uploads) is kept with the pending send and
	 * identity right away.
	 */
	readonly sent: (message?: Message, how?: SendHow, recover?: boolean, expectedModel?: ModelChoice) => SendStart;
	/** Updates pending send `send`'s message just before it goes out (its uploads landed as mentions). */
	readonly beginSend: (send: number, message: Message) => void;
	/** Send `requestId` answered: drops its pending record and identity, leaving any draft written since untouched. */
	readonly acknowledged: (requestId: string) => void;
	/**
	 * Send `send`'s outcome is unknown: keeps its pending record, now shown as a recovery action. `modelRefused` marks
	 * a known model refusal, whose words may also be edited back into an empty draft.
	 */
	readonly unresolved: (send: number, modelRefused?: boolean) => void;
	/**
	 * Marks pending send `send` as retrying now (shown while its retry is out). A refused model pick is cleared from the
	 * persisted record as the retry starts, so an expected model the retry persists survives a lost answer or reload.
	 */
	readonly resume: (send: number) => void;
	/** Drops pending send `send` from the recovery actions. */
	readonly dismissed: (send: number) => void;
	/**
	 * Puts a send waiting on uploads (or refused by its model) back into an empty editor, its pending record dropped:
	 * upload files return as their lost chips, named until removed or reattached. Answers false when the editor isn't
	 * empty: the draft is never clobbered or combined.
	 */
	readonly editUnsent: (send: number) => boolean;
	/** Keeps the model pick `requestId`'s worker must apply with the pending send it belongs to. */
	readonly setExpectedModel: (requestId: string, expectedModel: ModelChoice) => void;
	/** Files an interrupted upload send lost that are still in the draft as attach-again chips. */
	readonly lost: () => readonly UnsentAttachment[];
	/** The model pick pending send `requestId` carries, if any. */
	readonly pendingExpectedModel: (requestId: string) => ModelChoice | undefined;
	/**
	 * A send of another composer handed into this draft (a new-session screen's first message): answers its number
	 * among this draft's sends, for `refused` and `returned`, the draft left as it is. Given its message, how and id,
	 * it is also recorded pending here (a page load before it answers still finds it).
	 */
	readonly handedIn: (message?: Message, how?: SendHow, requestId?: string) => number;
	/**
	 * A send refused for `reason`: puts `message` back before the current draft, on a line of its own, among the
	 * refused sends still whole at its start in the order they were sent (`send`: the number `sent` answered), keeping
	 * its request id, model expectation and how for a retry.
	 */
	readonly refused: (message: Message, reason: string, send: number, retry?: SendRetry) => void;
	/**
	 * A send that couldn't go (one of its uploads failed): puts `message` back as a refused send of number `send` (in
	 * the order sent among the others put back), with no failure (the uploads' notice says why) and no focus request.
	 */
	readonly returned: (message: Message, send: number, retry?: SendRetry) => void;
	/**
	 * A queued message taken back to edit: puts `message` back before the current draft, before the sends put back,
	 * with no failure, and asks the composer showing the draft for the focus.
	 */
	readonly takenBack: (message: Message) => void;
	/**
	 * Gives the focus back to the composer showing the draft: a control of the transcript went with the focus on it (a
	 * compaction's Cancel).
	 */
	readonly returnFocus: () => void;
	/** Calls `focus` with why its composer is asked for the focus (`takenBack`, `returnFocus`); answers how to stop. */
	readonly onFocus: (focus: (why: FocusAsked) => void) => () => void;
	/** A stop or a withdrawal failed for `reason`. */
	readonly failed: (reason: string) => void;
	/** Closes the failure's notice. */
	readonly dismiss: () => void;
};

/** Why the composer showing a draft is asked for the focus: a message taken back into it, or the focus given back. */
export type FocusAsked = "taken-back" | "returned";

/** The draft key of `session`'s `conversation` in `SessionComposer`: where a queued message taken back goes. */
export function conversationDraft(session: SessionId, conversation: ConversationKey): string {
	return `${session}/${conversation}`;
}

/**
 * The store of `person`'s draft `draft` on this page: one per draft and running code; `undefined` while `person` isn't
 * known.
 */
export function useDraftStore(person: PersonId, draft: string): DraftStore;
export function useDraftStore(person: PersonId | undefined, draft: string): DraftStore | undefined;
export function useDraftStore(person: PersonId | undefined, draft: string): DraftStore | undefined {
	const host = useHost();
	const store = person === undefined ? undefined : draftStoreOf(host, person, draft);
	useLayoutEffect(() => store?.flush, [store]);
	return store;
}

/** `person`'s draft `draft` on `host` (see `DraftStore`): one store per draft and running code. */
export function draftStoreOf(host: Host, person: PersonId, draft: string): DraftStore {
	// A person's id (a UUID) holds no `:`; the draft's key, the placing view's text, comes last.
	const part = `${person}:${draft}`;
	const words = slotOf(host, DraftWords, part);
	let store = stores.get(words);
	if (store === undefined) {
		store = draftStore(words, slotOf(host, Drafts, part));
		stores.set(words, store);
	}
	return store;
}

const EMPTY: Message = [];
const SAVE_PAUSE_MS = 200;

/** An upload chip a stored send lost its page for: its name and place among the words. */
type DraftAttachment = {
	readonly id: string;
	readonly label: string;
	/** Its place among the words (the index of the first word after it). */
	readonly at: number;
};

/**
 * A send not yet answered, kept apart from the editor until it is acknowledged, refused or dismissed. A send still
 * waiting on uploads keeps only their names (`attachments`), never their files: once its page is gone they are
 * recovery words with an upload notice, not a retry.
 */
type Pending = {
	readonly send: number;
	readonly message: Message;
	readonly requestId: string;
	readonly how: SendHow;
	readonly expectedModel?: ModelChoice;
	readonly attachments?: readonly DraftAttachment[];
	readonly modelRefused?: true;
};

/** A stored draft with pending sends or lost upload chips; without any, the words alone. */
type StoredDraft = {
	readonly words: Message;
	readonly pending: readonly Pending[];
	/** Files an edited interrupted upload send lost: its upload chips, rebuilt from these until removed or reattached. */
	readonly lost?: readonly DraftAttachment[];
};

/**
 * Every draft's words, pending sends and interrupted upload names (uploads left out), by person and draft key: stored
 * per person and device, given up last on a full storage. A record read back goes through the chips' schema (a trust
 * boundary: another version's shape is dropped), an old record's upload chips left out. A draft with neither pending
 * sends nor lost upload chips is stored as its words alone (the shape older drafts and other tests read).
 */
const DraftWords = transcriptWeb.pageSlot<Message | StoredDraft>("draft", {
	initial: EMPTY,
	stored: { version: 1, parse: draftOf, evict: "last" },
});

/**
 * A draft's state beside its stored value, page state only: uploaded chips a page holds, restored sends and the send
 * count within this page's code. Pending sends and interrupted upload names live in `DraftWords` so a page load keeps
 * them.
 */
type DraftState = {
	/**
	 * The draft as the composer holds it while it has upload chips (`undefined`: none, the stored value is the draft):
	 * live upload chips are never stored (a page load ends their uploads), so the stored value leaves them out; a lost
	 * file's chip is rebuilt from the stored record.
	 */
	readonly live: Message | undefined;
	/** The last write of the stored value: storage refused it, or couldn't fit it. */
	readonly unsaved: boolean;
	/** Why the last send or stop failed, until it is closed or the next send. */
	readonly failure: string | undefined;
	/** What was put back since the last send (refused sends, messages taken back), in the order sent: the start. */
	readonly restored: readonly Restored[];
	/** How many sends this page made: send numbers do not reuse one while the page lives. */
	readonly sends: number;
};

/** A draft's state before its first change. */
const FRESH: DraftState = { live: undefined, unsaved: false, failure: undefined, restored: [], sends: 0 };

/** Every draft's state beside its stored value (see `DraftState`), by person and draft key. */
const Drafts = transcriptWeb.pageSlot<DraftState>("drafts", { initial: FRESH });

/**
 * The stores of the running code, by the words' slot part: made again by new code after a reload of the plugin, over
 * the data the slots kept.
 */
const stores = new WeakMap<SlotHandle<Message | StoredDraft>, DraftStore>();

/** A refused send or a message taken back, put back: its send's number (0: taken back), its message and identity. */
type Restored = {
	readonly send: number;
	readonly message: Message;
	readonly requestId?: string;
	readonly expectedModel?: ModelChoice;
	readonly how?: SendHow;
};

const DEFAULT_HOW: SendHow = { whenBusy: "steer", to: "agent" };

/**
 * A draft's store over its stored value `words` and its page state `state`. The draft read is one object while neither
 * changes (what `useSyncExternalStore` compares); the focus requests (a message taken back, the focus given back) are
 * the running code's own, no data.
 */
function draftStore(words: SlotHandle<Message | StoredDraft>, state: SlotHandle<DraftState>): DraftStore {
	const focusers = new Set<(why: FocusAsked) => void>();
	const localListeners = new Set<() => void>();
	/** The pending sends this page started: a pending record any other code made is one of a dead page. */
	const active = new Set<number>();
	/** Pending sends whose recovery Retry is out now: shown while their retry is under way. */
	const retrying = new Set<number>();
	/** The sends this page started, by number, until acknowledged or refused: their identity and how they went. */
	const outgoing = new Map<number, SendRetry>();
	let edited: Message | undefined;
	let save: ReturnType<typeof setTimeout> | undefined;
	/** A local change (editing, active or retrying) that changes `read()` while the slots stay as they are. */
	let localVersion = 0;
	let shown:
		| {
				readonly stored: Message | StoredDraft;
				readonly state: DraftState;
				readonly version: number;
				readonly draft: Draft;
		  }
		| undefined;
	const bump = () => {
		localVersion++;
		for (const changed of localListeners) changed();
	};
	const read = (): Draft => {
		const stored = words.read();
		const now = state.read();
		if (shown?.stored === stored && shown.state === now && shown.version === localVersion) return shown.draft;
		const data = partsOf(stored);
		const unsent: Unsent[] = [];
		for (const each of data.pending) {
			const isActive = active.has(each.send);
			const isRetrying = isActive && retrying.has(each.send);
			if (isActive && !isRetrying) continue;
			unsent.push({
				send: each.send,
				requestId: each.requestId,
				message: each.message,
				how: each.how,
				...(each.expectedModel === undefined ? {} : { expectedModel: each.expectedModel }),
				...(each.attachments === undefined
					? {}
					: { attachments: each.attachments.map(({ id, label }) => ({ id, label })) }),
				...(each.modelRefused === true ? { modelRefused: true as const } : {}),
				sending: isRetrying,
			});
		}
		const draft: Draft = {
			value: edited ?? now.live ?? withAttachments(data.words, data.lost),
			unsent,
			unsaved: now.unsaved,
			failure: now.failure,
		};
		shown = { stored, state: now, version: localVersion, draft };
		return draft;
	};
	/** Writes `next`'s state over the current one: only what `next` names changes. */
	const change = (next: Partial<DraftState>) => {
		const now = state.read();
		const merged = { ...now, ...next };
		if (
			merged.live === now.live &&
			merged.unsaved === now.unsaved &&
			merged.failure === now.failure &&
			merged.restored === now.restored &&
			merged.sends === now.sends
		)
			return;
		state.set(merged);
	};
	/** Stores `stored` (plain words, or a record with pending/attachments), answering whether storage kept it. */
	const persist = (stored: Message | StoredDraft): boolean => {
		if (!isStoredDraft(stored)) {
			if (stored.length === 0) {
				words.remove();
				return true;
			}
			return words.set(stored);
		}
		const lost = stored.lost ?? EMPTY_LOST;
		if (stored.words.length === 0 && stored.pending.length === 0 && lost.length === 0) {
			words.remove();
			return true;
		}
		return words.set(stored);
	};
	/** Rewrites only the pending sends, keeping the draft's current words and live value. */
	const setPending = (pending: readonly Pending[]) => {
		if (edited !== undefined) {
			write(edited, undefined, { pending });
			return;
		}
		const data = partsOf(words.read());
		const stored: Message | StoredDraft =
			pending.length === 0 && data.lost.length === 0
				? data.words
				: { words: data.words, pending, ...(data.lost.length === 0 ? {} : { lost: data.lost }) };
		if (!persist(stored) && !state.read().unsaved) change({ unsaved: true });
	};
	/**
	 * Writes `value` as the draft: its words without upload chips stored (none left, or only the spaces the editor puts
	 * beside a chip: the record removed when no pending/attachments remain), the draft itself kept in page state while
	 * it has chips, and `next` with whether storage kept the words.
	 */
	const write = (
		value: Message,
		next?: Partial<DraftState>,
		override?: { readonly pending?: readonly Pending[]; readonly lost?: readonly DraftAttachment[] },
	) => {
		if (save !== undefined) {
			clearTimeout(save);
			save = undefined;
			edited = undefined;
			window.removeEventListener("pagehide", flush);
			window.removeEventListener("beforeunload", flush);
			document.removeEventListener("visibilitychange", saveWhenHidden);
		}
		const data = partsOf(words.read());
		const pending = override?.pending ?? data.pending;
		const lost = lostIn(value, override?.lost ?? data.lost);
		const stored = value.some(isUpload) ? value.filter((segment) => !isUpload(segment)) : value;
		const live = stored === value ? undefined : value;
		// With chips before or after, the draft shown changes first, so no reader (the editor) sees the new words with
		// the old chips, or the old words without them, between the two slots' changes.
		if (live !== undefined || state.read().live !== undefined) change({ live: value });
		let kept = true;
		const empty =
			pending.length === 0 &&
			lost.length === 0 &&
			(stored.length === 0 || (live !== undefined && stored.every(isSpace)));
		if (pending.length === 0 && lost.length === 0) {
			if (empty) words.remove();
			else kept = words.set(stored);
		} else {
			kept = words.set({ words: stored, pending, ...(lost.length === 0 ? {} : { lost }) });
		}
		// An edit with no chips that storage kept as it kept the last one changes nothing else: one change a keystroke.
		const now = state.read();
		if (next === undefined && now.unsaved === !kept && now.live === live) return;
		change({ ...next, live, unsaved: !kept });
	};
	const flush = () => {
		if (edited !== undefined) write(edited);
	};
	const saveWhenHidden = () => {
		if (document.hidden) flush();
	};
	/**
	 * The draft with `message` put back at its start, among the messages put back still whole there in the order they
	 * were sent (`send`: the number `sent` answered; 0: taken back, before them all), and the messages put back now.
	 */
	const putBack = (
		message: Message,
		send: number,
		retry?: SendRetry,
	): { readonly value: Message; readonly restored: Restored[] } => {
		const draft = state.read();
		// The messages put back before are kept in place while the draft still starts with them whole; an edit that
		// changed them made them the person's own text.
		const after = afterLines(read().value, draft.restored);
		const restored: Restored[] = after === undefined ? [] : [...draft.restored];
		const rest = after ?? read().value;
		const at = restored.findIndex((each) => each.send > send);
		restored.splice(at === -1 ? restored.length : at, 0, {
			send,
			message,
			...(retry === undefined
				? {}
				: {
						requestId: retry.requestId,
						...(retry.expectedModel === undefined ? {} : { expectedModel: retry.expectedModel }),
						...(retry.how === undefined ? {} : { how: retry.how }),
					}),
		});
		return { value: restored.reduceRight((below, each) => lines(each.message, below), rest), restored };
	};
	/** The request id, model expectation and how send `send` carried, from its pending record or its outgoing start. */
	const retryOf = (send: number): SendRetry | undefined => {
		const pending = partsOf(words.read()).pending.find((each) => each.send === send);
		if (pending !== undefined) {
			return {
				requestId: pending.requestId,
				...(pending.expectedModel === undefined ? {} : { expectedModel: pending.expectedModel }),
				how: pending.how,
			};
		}
		return outgoing.get(send);
	};
	const stopSend = (send: number) => {
		active.delete(send);
		retrying.delete(send);
		outgoing.delete(send);
	};
	const dropPending = (send: number) => {
		const data = partsOf(words.read());
		return data.pending.filter((each) => each.send !== send);
	};
	return {
		read,
		subscribe: (changed) => {
			const stopWords = words.subscribe(changed);
			const stopState = state.subscribe(changed);
			localListeners.add(changed);
			return () => {
				stopWords();
				stopState();
				localListeners.delete(changed);
			};
		},
		edit: (value) => {
			if (value === read().value) return;
			edited = value;
			if (save === undefined) {
				window.addEventListener("pagehide", flush);
				window.addEventListener("beforeunload", flush);
				document.addEventListener("visibilitychange", saveWhenHidden);
			} else clearTimeout(save);
			save = setTimeout(flush, SAVE_PAUSE_MS);
			bump();
		},
		flush,
		lost: () => partsOf(words.read()).lost,
		sent: (message, how, recover = true, expectedModel) => {
			const now = state.read();
			const data = partsOf(words.read());
			const target = message ?? EMPTY;
			const after = message === undefined ? undefined : afterLines(target, now.restored);
			const retained = after === undefined ? [] : now.restored;
			const kept = retained.length === 1 && after?.length === 0 ? retained[0] : undefined;
			const sendHow = how ?? kept?.how ?? DEFAULT_HOW;
			const requestId = kept?.requestId ?? uuidv7();
			const expected = message === undefined ? undefined : (kept?.expectedModel ?? expectedModel);
			const number =
				Math.max(now.sends, ...data.pending.map((each) => each.send), ...now.restored.map((each) => each.send)) + 1;
			let pending = data.pending;
			if (message !== undefined) {
				active.add(number);
				outgoing.set(number, {
					requestId,
					how: sendHow,
					...(expected === undefined ? {} : { expectedModel: expected }),
				});
				if (recover) {
					const split = splitAttachments(target);
					const record: Pending = {
						send: number,
						message: split.attachments.length === 0 ? withoutUploads(target) : split.words,
						requestId,
						how: sendHow,
						...(expected === undefined ? {} : { expectedModel: expected }),
						...(split.attachments.length === 0 ? {} : { attachments: split.attachments }),
					};
					pending = [...data.pending, record];
				} else if (data.pending.length > 0) {
					pending = data.pending;
				}
			}
			// A new-session send (recover false) never persists as pending: a page load must not retry it into another session.
			write(EMPTY, { failure: undefined, restored: [], sends: number }, { pending });
			return {
				number,
				message: target,
				how: sendHow,
				requestId,
				...(expected === undefined ? {} : { expectedModel: expected }),
			};
		},
		beginSend: (send, message) => {
			const data = partsOf(words.read());
			const at = data.pending.findIndex((each) => each.send === send);
			const pending = data.pending[at];
			const stored = withoutUploads(message);
			if (pending === undefined) return;
			if (pending.attachments === undefined && sameMessage(pending.message, stored)) return;
			// Its uploads landed (as mentions) or it is going out complete: no missing attachment to guard against now.
			const { attachments: _landed, ...rest } = pending;
			const updated: Pending = { ...rest, message: stored };
			const next = [...data.pending];
			next[at] = updated;
			setPending(next);
		},
		acknowledged: (requestId) => {
			const data = partsOf(words.read());
			const pending = data.pending.filter((each) => each.requestId !== requestId);
			const sends = new Set<number>();
			for (const each of data.pending) if (each.requestId === requestId) sends.add(each.send);
			for (const [send, start] of outgoing) if (start.requestId === requestId) sends.add(send);
			for (const send of sends) stopSend(send);
			if (pending.length !== data.pending.length) setPending(pending);
			bump();
		},
		unresolved: (send, modelRefused = false) => {
			active.delete(send);
			retrying.delete(send);
			outgoing.delete(send);
			if (modelRefused) {
				const data = partsOf(words.read());
				const at = data.pending.findIndex((each) => each.send === send);
				const current = at === -1 ? undefined : data.pending[at]!;
				if (current !== undefined && (current.modelRefused !== true || current.expectedModel !== undefined)) {
					// The refused pick is what failed: a retry uses the current pick rather than the stale one.
					const { expectedModel: _refused, ...rest } = current;
					const pending = [...data.pending];
					pending[at] = { ...rest, modelRefused: true };
					setPending(pending);
				}
			}
			bump();
		},
		resume: (send) => {
			const data = partsOf(words.read());
			const pending = data.pending.find((each) => each.send === send);
			if (pending === undefined) return;
			active.add(send);
			retrying.add(send);
			const refused = pending.modelRefused === true;
			const expectedModel = refused ? undefined : pending.expectedModel;
			outgoing.set(send, {
				requestId: pending.requestId,
				how: pending.how,
				...(expectedModel === undefined ? {} : { expectedModel }),
			});
			if (refused) {
				const { modelRefused: _refused, expectedModel: _stale, ...rest } = pending;
				setPending(data.pending.map((each) => (each.send === send ? rest : each)));
			}
			bump();
		},
		dismissed: (send) => {
			stopSend(send);
			const had = partsOf(words.read()).pending.some((each) => each.send === send);
			if (!had) {
				bump();
				return;
			}
			setPending(dropPending(send));
			bump();
		},
		editUnsent: (send) => {
			if (read().value.length > 0 || active.has(send) || retrying.has(send)) return false;
			const data = partsOf(words.read());
			const pending = data.pending.find(
				(each) => each.send === send && (each.attachments !== undefined || each.modelRefused === true),
			);
			if (pending === undefined) return false;
			stopSend(send);
			const lost = pending.attachments;
			const restored = withAttachments(pending.message, lost);
			write(
				restored,
				{ restored: [], failure: undefined },
				{ pending: dropPending(send), ...(lost === undefined ? {} : { lost }) },
			);
			bump();
			for (const focus of focusers) focus("taken-back");
			return true;
		},
		setExpectedModel: (requestId, expectedModel) => {
			let changedOutgoing = false;
			for (const [send, start] of outgoing) {
				if (start.requestId !== requestId || sameModelChoice(start.expectedModel, expectedModel)) continue;
				outgoing.set(send, { ...start, expectedModel });
				changedOutgoing = true;
			}
			const now = state.read();
			const data = partsOf(words.read());
			let changedPending = false;
			const pending = data.pending.map((each) => {
				if (each.requestId !== requestId || sameModelChoice(each.expectedModel, expectedModel)) return each;
				changedPending = true;
				return { ...each, expectedModel };
			});
			let changedRestored = false;
			const restored = now.restored.map((each) => {
				if (each.requestId !== requestId || sameModelChoice(each.expectedModel, expectedModel)) return each;
				changedRestored = true;
				return { ...each, expectedModel };
			});
			if (changedPending) write(read().value, { restored }, { pending });
			else if (changedRestored) change({ restored });
			if (changedOutgoing) bump();
		},
		pendingExpectedModel: (requestId) => {
			const pending = partsOf(words.read()).pending.find((each) => each.requestId === requestId);
			if (pending !== undefined) return pending.expectedModel;
			for (const start of outgoing.values()) if (start.requestId === requestId) return start.expectedModel;
			return undefined;
		},
		handedIn: (message, how, requestId) => {
			const now = state.read();
			const data = partsOf(words.read());
			const number =
				Math.max(now.sends, ...data.pending.map((each) => each.send), ...now.restored.map((each) => each.send)) + 1;
			if (message === undefined || how === undefined || requestId === undefined) {
				change({ sends: number });
				return number;
			}
			const split = splitAttachments(message);
			const record: Pending = {
				send: number,
				message: split.attachments.length === 0 ? withoutUploads(message) : split.words,
				requestId,
				how,
				...(split.attachments.length === 0 ? {} : { attachments: split.attachments }),
			};
			active.add(number);
			outgoing.set(number, { requestId, how });
			write(read().value, { sends: number }, { pending: [...data.pending, record] });
			return number;
		},
		refused: (message, reason, send, explicit) => {
			const retry = explicit ?? retryOf(send);
			stopSend(send);
			const put = putBack(message, send, retry);
			write(put.value, { restored: put.restored, failure: reason }, { pending: dropPending(send) });
			bump();
		},
		returned: (message, send, explicit) => {
			const retry = explicit ?? retryOf(send);
			stopSend(send);
			const put = putBack(message, send, retry);
			write(put.value, { restored: put.restored }, { pending: dropPending(send) });
			bump();
		},
		takenBack: (message) => {
			const put = putBack(message, 0);
			write(put.value, { restored: put.restored });
			for (const focus of focusers) focus("taken-back");
		},
		returnFocus: () => {
			for (const focus of focusers) focus("returned");
		},
		onFocus: (focus) => {
			focusers.add(focus);
			return () => {
				focusers.delete(focus);
			};
		},
		failed: (reason) => change({ failure: reason }),
		dismiss: () => {
			if (state.read().failure !== undefined) change({ failure: undefined });
		},
	};
}

/** A stored value split into its words, pending sends and interrupted upload names. */
function isStoredDraft(stored: Message | StoredDraft): stored is StoredDraft {
	return !Array.isArray(stored);
}

function partsOf(stored: Message | StoredDraft): {
	readonly words: Message;
	readonly pending: readonly Pending[];
	readonly lost: readonly DraftAttachment[];
} {
	if (!isStoredDraft(stored)) return { words: stored, pending: EMPTY_PENDING, lost: EMPTY_LOST };
	return { words: stored.words, pending: stored.pending, lost: stored.lost ?? EMPTY_LOST };
}

const EMPTY_PENDING: readonly Pending[] = [];
const EMPTY_LOST: readonly DraftAttachment[] = [];

/** `message` without its upload chips (never stored); the same value when it has none. */
function withoutUploads(message: Message): Message {
	return message.some(isUpload) ? message.filter((segment) => !isUpload(segment)) : message;
}

/** `message`'s words and every upload chip in it, by its place among the words. */
function splitAttachments(message: Message): { readonly words: Message; readonly attachments: DraftAttachment[] } {
	const words: Array<Message[number]> = [];
	const attachments: DraftAttachment[] = [];
	for (const segment of message) {
		if (isUpload(segment)) attachments.push({ id: segment.id, label: segment.label, at: words.length });
		else words.push(segment);
	}
	return { words, attachments };
}

/** `words` with the upload chips of `attachments` inserted at their places among them. */
function withAttachments(words: Message, attachments: readonly DraftAttachment[] = EMPTY_LOST): Message {
	if (attachments.length === 0) return words;
	const sorted = [...attachments].sort((a, b) => a.at - b.at);
	const value: Message[number][] = [];
	let next = 0;
	for (let at = 0; at <= words.length; at++) {
		while (next < sorted.length && sorted[next]!.at <= at) {
			const { id, label } = sorted[next++]!;
			value.push({ kind: "upload", id, label });
		}
		if (at < words.length) value.push(words[at]!);
	}
	for (; next < sorted.length; next++) {
		const { id, label } = sorted[next]!;
		value.push({ kind: "upload", id, label });
	}
	return value;
}

/** The lost attachments still present as upload chips in `value`, at their current places among its words. */
function lostIn(value: Message, lost: readonly DraftAttachment[]): readonly DraftAttachment[] {
	if (lost.length === 0) return lost;
	const known = new Map(lost.map((each) => [each.id, each]));
	const found = new Map<string, DraftAttachment>();
	let at = 0;
	for (const segment of value) {
		if (typeof segment === "string" || segment.kind !== "upload") {
			at++;
			continue;
		}
		const original = known.get(segment.id);
		if (original !== undefined) found.set(segment.id, { ...original, at });
	}
	return lost.flatMap((each) => {
		const current = found.get(each.id);
		return current === undefined ? [] : [current];
	});
}

/** Whether two messages are the same segments (by value for words, identity for chips). */
function sameMessage(a: Message, b: Message): boolean {
	return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

/** `first` and `second` on lines of their own (either may be empty). */
function lines(first: Message, second: Message): Message {
	if (first.length === 0) return second;
	if (second.length === 0) return first;
	const above = editorWords(first);
	const below = editorWords(second);
	// A delimiter separates two editor bodies, not two quote lists. Elanor merges adjacent strings itself.
	const words = above.length === 0 ? below : below.length === 0 ? above : [...above, "\n", ...below];
	return [...first.filter(isAttachedQuote), ...second.filter(isAttachedQuote), ...words];
}

/**
 * The draft apart from still-whole restored sends, or `undefined` once one has been edited. Restored quotes have
 * their own prefix above the editor; comparing them inline would lose send order on the next keystroke.
 */
function afterLines(value: Message, restored: readonly Restored[]): Message | undefined {
	if (restored.length === 0) return value;
	const quotes = value.filter(isAttachedQuote);
	const words: Message[] = [];
	let quoted = 0;
	for (const { message } of restored) {
		for (const segment of message) {
			if (isAttachedQuote(segment) && quotes[quoted++] !== segment) return undefined;
		}
		const body = editorWords(message);
		if (body.length > 0) words.push(body);
	}
	const rest = afterWordLines(editorWords(value), words);
	return rest === undefined ? undefined : quoted === quotes.length ? rest : [...quotes.slice(quoted), ...rest];
}

/** After the restored editor bodies, compared unit by unit because Elanor merges adjacent strings. */
function afterWordLines(value: Message, restored: readonly Message[]): Message | undefined {
	if (restored.length === 0) return value;
	let item = 0;
	let offset = 0;
	/** Whether `value` has `char` (one UTF-16 unit) at the cursor; moves past it if so. */
	const word = (char: string): boolean => {
		const at = value[item];
		if (typeof at !== "string" || at[offset] !== char) return false;
		offset++;
		if (offset === at.length) [item, offset] = [item + 1, 0];
		return true;
	};
	for (const [index, each] of restored.entries()) {
		if (index > 0 && !word("\n")) return undefined;
		for (const segment of each) {
			if (typeof segment !== "string") {
				if (offset > 0 || value[item] !== segment) return undefined;
				item++;
			} else {
				// UTF-16 units, as `word` reads them: a code point outside the BMP (an emoji) is two.
				for (let index = 0; index < segment.length; index++) if (!word(segment.charAt(index))) return undefined;
			}
		}
	}
	if (item === value.length) return EMPTY;
	if (!word("\n")) return undefined;
	if (offset === 0) return value.slice(item);
	// Inside a word: only a word moves the cursor within an item.
	return [(value[item] as string).slice(offset), ...value.slice(item + 1)];
}

/** A stored draft read back (a trust boundary: whatever any page wrote): an old array is its words; upload chips are
 * left out, the rest through the chips' schema; `undefined`: refused. */
function draftOf(value: unknown): Message | StoredDraft | undefined {
	if (Array.isArray(value)) return wordsOf(value);
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as { readonly [key: string]: unknown };
	const words = wordsOf(record.words);
	const pending = pendingOf(record.pending);
	const lost = record.lost === undefined ? [] : attachmentsOf(record.lost);
	if (words === undefined || pending === undefined || lost === undefined) return undefined;
	return pending.length === 0 && lost.length === 0
		? words
		: { words, pending, ...(lost.length === 0 ? {} : { lost }) };
}

/** Pending sends read back: each needs its request id and how it goes (a trust boundary: stored data). */
function pendingOf(value: unknown): Pending[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const pending: Pending[] = [];
	for (const each of value as readonly unknown[]) {
		if (typeof each !== "object" || each === null) return undefined;
		const record = each as { readonly [key: string]: unknown };
		const send = countOf(record.send);
		const message = wordsOf(record.message);
		const requestId = record.requestId === undefined ? undefined : requestIdOf(record.requestId);
		const expectedModel = record.expectedModel === undefined ? undefined : modelOf(record.expectedModel);
		const how = record.how === undefined ? undefined : howOf(record.how);
		const attachments = record.attachments === undefined ? [] : attachmentsOf(record.attachments);
		const modelRefused = record.modelRefused === undefined ? false : record.modelRefused === true;
		if (send === undefined || message === undefined || requestId === undefined || how === undefined) return undefined;
		if (record.expectedModel !== undefined && expectedModel === undefined) return undefined;
		if (attachments === undefined) return undefined;
		if (record.modelRefused !== undefined && !modelRefused) return undefined;
		pending.push({
			send,
			message,
			requestId,
			how,
			...(expectedModel === undefined ? {} : { expectedModel }),
			...(attachments.length === 0 ? {} : { attachments }),
			...(modelRefused ? { modelRefused: true as const } : {}),
		});
	}
	return pending;
}

/** Stored attachments read back (a trust boundary: stored data), or `undefined` when refused. */
function attachmentsOf(value: unknown): DraftAttachment[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const attachments: DraftAttachment[] = [];
	for (const each of value as readonly unknown[]) {
		if (typeof each !== "object" || each === null) return undefined;
		const record = each as { readonly [key: string]: unknown };
		const id = typeof record.id === "string" && record.id.length > 0 ? record.id : undefined;
		const label = typeof record.label === "string" ? record.label : undefined;
		const at = countOf(record.at);
		if (id === undefined || label === undefined || at === undefined) return undefined;
		attachments.push({ id, label, at });
	}
	return attachments;
}

/** A stored send number (a non-negative safe integer), or `undefined`. */
function countOf(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A stored request id (the `Send` schema's bounds), or `undefined`. */
function requestIdOf(value: unknown): string | undefined {
	return typeof value === "string" && value.length >= 1 && value.length <= 200 ? value : undefined;
}

/** A stored model expectation through its schema, or `undefined`. */
function modelOf(value: unknown): ModelChoice | undefined {
	return checkValue(ModelChoice, value) === undefined ? (value as ModelChoice) : undefined;
}

/** A stored send's how through its fields' schemas (a trust boundary: stored data), or `undefined`. */
function howOf(value: unknown): SendHow | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as { readonly [key: string]: unknown };
	if (checkValue(WhenBusy, record.whenBusy) !== undefined || checkValue(SendTo, record.to) !== undefined)
		return undefined;
	return { whenBusy: record.whenBusy as SendHow["whenBusy"], to: record.to as SendHow["to"] };
}

/**
 * A stored draft's words read back (a trust boundary: whatever any page wrote): its upload chips left out (a page
 * load ended their uploads; the chips' schema knows none), the rest through the chips' schema; `undefined`: refused.
 */
function wordsOf(value: unknown): Message | undefined {
	const kept = Array.isArray(value) ? value.filter((segment) => !isStoredUpload(segment)) : value;
	// Checked against the chips' schema just now.
	return checkValue(Message, kept) === undefined ? (kept as Message) : undefined;
}

/** Whether `segment` is words of spaces alone (the editor's beside an inserted chip): nothing to keep. */
function isSpace(segment: Message[number]): boolean {
	return typeof segment === "string" && segment.trim() === "";
}

/** Whether a stored segment is an upload's chip (a trust boundary: any value). */
function isStoredUpload(segment: unknown): boolean {
	return typeof segment === "object" && segment !== null && (segment as { kind?: unknown }).kind === "upload";
}
