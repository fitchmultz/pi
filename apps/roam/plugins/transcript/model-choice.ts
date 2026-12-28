// A conversation's model choice as the composer's `ModelPicker` shows it: a pick shows before the server takes it.
// If refused, the previous choice shows again with a notice saying why. The picker never hands over the choice it
// shows: picked again, it changes nothing.

import { awaitWithContext, type Context } from "@earendil-works/pi-roam/v1";
import { type ModelChoice, sameModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { type Owned, useAction, useErrorText, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComposerProps } from "./contract.web.ts";
import { messages } from "./messages.ts";

/** What sets the composer's conversation's model: the agent thing's `setModel` where the person has Configure. */
export type ModelSetter = (model: ModelChoice, context: Context) => Promise<unknown>;

/** A model pick's write refused before a waiting send could name it; its cause is the error the setter threw. */
export class ModelRefused extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ModelRefused";
	}
}

/** Waits for a pick's write and sends the model it names for the worker to confirm. */
type PickGuard = (send: (model: ModelChoice) => Promise<void>, context: Context) => Promise<void>;

/** The choice to show, the notice of refused picks, and the picks. */
export type ShownModelChoice = {
	/**
	 * The last pick until the session's row moves on from the choices it was made over or the server refuses it; else
	 * the row's (`undefined` while it loads).
	 */
	readonly chosen: ModelChoice | null | undefined;
	/** The refusals since the last pick, each named, for the composer's `notice`; cleared by its `onClose`. */
	readonly notice: ComposerProps["notice"];
	/** Picks a choice: a model, or a thinking level for the shown model (`ModelPicker`'s `onChange`). */
	readonly choose: (choice: ModelChoice) => void;
	/** Until a send confirms the shown pick at the worker, wait for its write and send with that expectation. */
	readonly afterPick: PickGuard | undefined;
	/** The model pick a waiting send must confirm at the worker; `undefined` when none waits. */
	readonly expected: ModelChoice | undefined;
};

/**
 * The last pick, and the session's choices it shows over: the one it was made over and the earlier picks still in
 * flight, any of which the server may take first.
 */
export type Pending = { readonly choice: ModelChoice; readonly over: readonly (ModelChoice | null | undefined)[] };

/** A pick and the guard that waits for its write until a send confirms it at the worker. */
type GuardedPick = { readonly choice: ModelChoice; readonly afterPick: PickGuard };

/**
 * The choice to show: `saved`, or the pick in flight through `setter` (`undefined`: the person may not choose);
 * `models` names a refused model. Keep `owner` held while a pick waits or writes. The worker follows separately, so even
 * after the saved choice catches up, a send still needs to name the pick until the worker confirms it.
 */
export function useModelChoice(
	saved: ModelChoice | null | undefined,
	setter: ModelSetter | undefined,
	models: readonly ProviderRows[] | undefined,
	owner?: Owned,
): ShownModelChoice {
	const [pending, setPending] = useState<Pending>();
	const [pick, setPick] = useState<GuardedPick>();
	// The latest write the server took keeps its guard through later refused picks until a send confirms it.
	const [accepted, setAccepted] = useState<GuardedPick>();
	const [notice, setNotice] = useState<ComposerProps["notice"]>();
	// Cleared during render, not in an effect, so no frame shows the stale pick.
	const showing = shownPick(pending, saved);
	if (pending !== undefined && showing === undefined) setPending(undefined);
	const chosen = showing === undefined ? saved : showing.choice;
	if (pick !== undefined && !sameChoice(pick.choice, chosen)) setPick(undefined);
	const dismiss = useCallback(() => setNotice(undefined), []);
	// A pick's calls: two picks may be in flight (each one counts), a refusal in the reader's words.
	const { overlap } = useAction(owner);
	const errorText = useErrorText();
	// `t` may be a new function each render; read through a ref when a pick fails, so `choose` keeps its identity while
	// an answer streams (the footer is memoized on it).
	const { t } = useMessages(messages);
	const latest = useRef({ t, models, errorText });
	useLayoutEffect(() => {
		latest.current = { t, models, errorText };
	});
	const choose = useCallback(
		(next: ModelChoice) => {
			if (setter === undefined) return;
			const level = levelPicked(chosen ?? null, next);
			const mine: Pending = {
				choice: next,
				over: showing === undefined ? [saved] : [...showing.over, showing.choice],
			};
			setPending(mine);
			setNotice(undefined);
			let sending = false;
			const write = overlap(async (ctx) => {
				try {
					await setter(next, ctx);
					return { ok: true as const };
				} catch (error) {
					return { ok: false as const, error };
				}
			}).then((result) => {
				const outcome =
					result.kind === "done"
						? result.value
						: { ok: false as const, error: new Error(result.error) as unknown };
				if (outcome.ok) {
					setAccepted({ choice: next, afterPick });
					// Taken: drop the pick's own choice from `over`. Else after picks medium, high, medium the pick stays
					// pending while the row is medium and hides a later change back to high from outside.
					setPending((now) =>
						now === mine ? { ...mine, over: mine.over.filter((each) => !sameChoice(each, mine.choice)) } : now,
					);
					return undefined;
				}
				setPending((now) => (now === mine ? undefined : now));
				setPick((now) => (now?.afterPick === afterPick ? undefined : now));
				// Names the pick: two picks in flight may both be refused, or one after a later pick was taken.
				const { t, models, errorText } = latest.current;
				const reason = errorText(outcome.error);
				const line = level
					? t("levelRefused", next.thinking, reason)
					: t("modelRefused", modelName(models, next), reason);
				// A waiting send puts its draft back with the refusal. Don't show the same notice twice.
				if (!sending)
					setNotice((now) => ({ text: now === undefined ? line : `${now.text}; ${line}`, onClose: dismiss }));
				return { line, error: outcome.error };
			});
			const afterPick = async (send: (model: ModelChoice) => Promise<void>, context: Context) => {
				sending = true;
				const refused = await awaitWithContext(write, context);
				if (refused !== undefined) throw new ModelRefused(refused.line, { cause: refused.error });
				await send(next);
				setPick((now) => (now?.afterPick === afterPick ? undefined : now));
				setAccepted((now) => (now?.afterPick === afterPick ? undefined : now));
			};
			setPick({ choice: next, afterPick });
		},
		[setter, chosen, saved, showing, dismiss, overlap],
	);
	const guard =
		pick !== undefined && sameChoice(pick.choice, chosen)
			? pick
			: accepted !== undefined && sameChoice(accepted.choice, chosen)
				? accepted
				: undefined;
	// One answer while its parts are: a caller may key a memo on it.
	return useMemo(
		() => ({ chosen, expected: guard?.choice, notice, choose, afterPick: guard?.afterPick }),
		[chosen, notice, choose, guard],
	);
}

/**
 * The pick to show over `saved`: while the saved choice is one it was made over; any other means the server took it,
 * or someone changed the choice since (then none).
 */
export function shownPick(pending: Pending | undefined, saved: ModelChoice | null | undefined): Pending | undefined {
	return pending?.over.some((each) => sameChoice(saved, each)) ? pending : undefined;
}

/**
 * Whether `next` picks only another thinking level for the model `current` names: the model the same, the level not.
 */
export function levelPicked(current: ModelChoice | null, next: ModelChoice): boolean {
	return (
		current !== null &&
		current.provider === next.provider &&
		current.model === next.model &&
		current.persistence === next.persistence &&
		current.renewPersistentDeadline === next.renewPersistentDeadline &&
		current.thinking !== next.thinking
	);
}

/** The name of the model `choice` names among `models`, else its id (a model no longer offered). */
function modelName(models: readonly ProviderRows[] | undefined, choice: ModelChoice): string {
	const row = models?.find(({ provider }) => provider === choice.provider);
	return row?.models.find(({ model }) => model === choice.model)?.name ?? choice.model;
}

/** Whether two choices are the same, field by field (`null`: the agent's default; `undefined`: not loaded). */
function sameChoice(a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean {
	return sameModelChoice(a, b);
}
