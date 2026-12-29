// The streaming answer's steps before it is committed, shown alongside the run's committed steps.
// The same array until a step comes or a thought ends, so a streamed token renders nothing.

import { useCallback, useRef, useSyncExternalStore } from "react";
import type { LiveSlices, LiveStore } from "./live-store.ts";
import { type StreamingParts, streamingParts, thoughtId } from "./rows.ts";

/** A step of the streaming answer: its thinking, or a call whose arguments still stream. */
export type StreamingStep =
	| { readonly kind: "thought"; readonly at: number; readonly streaming: boolean }
	| { readonly kind: "call"; readonly at: number; readonly toolCall: string; readonly name: string };

type Side = "before" | "after";

/** The transcript keeps live steps together at detail 1, or on either side of the answer's text. */
export type StreamingPlacement = "whole" | Side;

/** When the requested step isn't streaming: extend the committed activity, or find the saved run's step. */
type LiveFallback = { readonly kind: "before" } | { readonly kind: "anchor"; readonly step: string };

/** A transcript line knows its side; a steps route can name a selected step and a fallback. */
type Selection =
	| { readonly kind: StreamingPlacement }
	| {
			readonly kind: "route";
			readonly step: string | undefined;
			readonly fallback: LiveFallback | undefined;
			readonly detail: 1 | 2;
	  };

type StreamingRun = {
	readonly side: Side;
	readonly steps: readonly StreamingStep[];
	readonly selected: string | undefined;
	readonly anchor: string | undefined;
};

/** No streaming steps. */
export const NO_STREAMING: readonly StreamingStep[] = [];

/**
 * Selects one run of the streaming answer, or none once its response is in `committedAt` (live slices lag the entries
 * by a frame).
 */
export function useStreamingRun(
	live: LiveStore,
	selection: Selection | undefined,
	committedAt: ReadonlySet<number>,
	hidden: ReadonlySet<string>,
): StreamingRun | undefined {
	const kept = useRef<StreamingRun | undefined>(undefined);
	const streams = selection !== undefined;
	const subscribe = useCallback(
		(listener: () => void) => (streams ? live.subscribe("answer", listener) : () => {}),
		[live, streams],
	);
	return useSyncExternalStore(subscribe, () => {
		const next =
			selection === undefined ? undefined : streamingRunOf(live.get("answer"), selection, committedAt, hidden);
		const before = kept.current;
		if (
			next !== undefined &&
			before?.side === next.side &&
			before.selected === next.selected &&
			before.anchor === next.anchor &&
			before.steps.length === next.steps.length &&
			before.steps.every((step, i) => sameStep(step, next.steps[i]!))
		)
			return before;
		kept.current = next;
		return next;
	});
}

/** A call part of the streaming answer, as its steps read it. */
export type StreamingCallPart = Extract<NonNullable<LiveSlices["answer"]>["content"][number], { type: "toolCall" }>;

/**
 * The part of `answer` (of time `at`) that is call `toolCall`, while it is that answer: the replica's own object, kept
 * while unchanged, so a selection of it renders only for its own tokens (`useLiveSelection`).
 */
export function streamingCallPart(
	answer: LiveSlices["answer"],
	at: number,
	toolCall: string,
): StreamingCallPart | undefined {
	if (answer?.timestamp !== at) return undefined;
	const part = answer.content.find((each) => each.type === "toolCall" && each.id === toolCall);
	return part?.type === "toolCall" ? part : undefined;
}

/** A streaming step's id, as its committed step's (`stepId`). */
export function streamingId(step: StreamingStep): string {
	return step.kind === "thought" ? thoughtId(step.at) : step.toolCall;
}

/**
 * A route follows its explicit step before its run anchor. At detail 1 both can resolve to the same live line.
 */
export function streamingRunOf(
	answer: LiveSlices["answer"],
	selection: Selection,
	committedAt: ReadonlySet<number>,
	hidden: ReadonlySet<string>,
): StreamingRun | undefined {
	if (answer === undefined || committedAt.has(answer.timestamp)) return undefined;
	const parts = streamingParts(answer, hidden);
	if (selection.kind !== "route") return projectRun(answer, parts, selection.kind, hidden);
	const { step, fallback, detail } = selection;
	const anchor = fallback?.kind === "anchor" ? fallback.step : undefined;
	const match = { step, anchor };
	const before = projectRun(answer, parts, detail === 1 ? "whole" : "before", hidden, match);
	if (before?.selected !== undefined) return before;
	const after =
		detail !== 1 && parts.text && (step !== undefined || (anchor !== undefined && before?.anchor === undefined))
			? projectRun(answer, parts, "after", hidden, match)
			: undefined;
	if (after?.selected !== undefined) return after;
	if (fallback?.kind === "before") return before;
	if (before?.anchor !== undefined) return before;
	return after?.anchor === undefined ? undefined : after;
}

/** Thinking precedes the calls; when split, the calls go after the answer's text if it has any. */
function projectRun(
	answer: NonNullable<LiveSlices["answer"]>,
	parts: StreamingParts,
	placement: StreamingPlacement,
	hidden: ReadonlySet<string>,
	match?: { readonly step: string | undefined; readonly anchor: string | undefined },
): StreamingRun | undefined {
	const steps: StreamingStep[] = [];
	const at = answer.timestamp;
	let selected: string | undefined;
	let anchor: string | undefined;
	if (placement !== "after" && parts.thinking) {
		const thought = { kind: "thought", at, streaming: answer.content.at(-1)?.type === "thinking" } as const;
		steps.push(thought);
		const id = streamingId(thought);
		if (id === match?.step) selected = id;
		if (id === match?.anchor) anchor = id;
	}
	if (placement === "whole" || (parts.text ? "after" : "before") === placement) {
		for (const part of answer.content) {
			if (part.type !== "toolCall" || hidden.has(part.name)) continue;
			steps.push({ kind: "call", at, toolCall: part.id, name: part.name });
			if (part.id === match?.step) selected = part.id;
			if (part.id === match?.anchor) anchor = part.id;
		}
	}
	return steps.length === 0
		? undefined
		: { side: placement === "after" ? "after" : "before", steps, selected, anchor };
}

/** Whether two streaming steps show the same, field by field. */
function sameStep(one: StreamingStep, other: StreamingStep): boolean {
	if (one.kind === "thought")
		return other.kind === "thought" && one.at === other.at && one.streaming === other.streaming;
	return other.kind === "call" && one.at === other.at && one.toolCall === other.toolCall && one.name === other.name;
}
