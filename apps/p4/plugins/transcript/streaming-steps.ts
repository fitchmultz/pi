// The streaming answer's steps, before it is committed: its thinking (one thought, streaming while its last part is
// thinking) and its calls whose arguments still stream, as a run's line and the steps view show them alongside the
// run's committed steps. The same array until a step comes or a thought ends, so a streamed token renders nothing.

import { useCallback, useRef, useSyncExternalStore } from "react";
import type { LiveSlices, LiveStore } from "./live-store.ts";
import { type StreamingParts, streamingParts, thoughtId } from "./rows.ts";

/** A step of the streaming answer: its thinking, or a call whose arguments still stream. */
export type StreamingStep =
	| { readonly kind: "thought"; readonly at: number; readonly streaming: boolean }
	| { readonly kind: "call"; readonly at: number; readonly toolCall: string; readonly name: string };

type Side = "before" | "after";

/** A transcript line knows its side; a steps route names a live run by its first step. */
type Selection = { readonly kind: Side } | { readonly kind: "first"; readonly step: string; readonly detail: 1 | 2 };

const NO_STREAMING: readonly StreamingStep[] = [];

/**
 * Selects one run of the streaming answer, or none once its response is in `committedAt` (live slices lag the entries
 * by a frame).
 */
export function useStreamingSteps(
	live: LiveStore,
	selection: Selection | undefined,
	committedAt: ReadonlySet<number>,
): readonly StreamingStep[] {
	const kept = useRef<readonly StreamingStep[]>(NO_STREAMING);
	const streams = selection !== undefined;
	const subscribe = useCallback(
		(listener: () => void) => (streams ? live.subscribe("answer", listener) : () => {}),
		[live, streams],
	);
	return useSyncExternalStore(subscribe, () => {
		const next =
			selection === undefined ? NO_STREAMING : streamingStepsOf(live.get("answer"), selection, committedAt);
		const before = kept.current;
		if (before.length === next.length && before.every((step, i) => sameStep(step, next[i]!))) return before;
		kept.current = next;
		return next;
	});
}

/** The streaming run's id: its first step's id, as the transcript names it in the steps route. */
export function firstStreamingId(steps: readonly StreamingStep[]): string | undefined {
	const first = steps[0];
	return first === undefined ? undefined : streamingId(first);
}

/** A streaming step's id, as its committed step's (`stepId`). */
export function streamingId(step: StreamingStep): string {
	return step.kind === "thought" ? thoughtId(step.at) : step.toolCall;
}

/**
 * A route can select either live line, but at detail 1 no line after the text shows until the answer is committed.
 */
function streamingStepsOf(
	answer: LiveSlices["answer"],
	selection: Selection,
	committedAt: ReadonlySet<number>,
): readonly StreamingStep[] {
	if (answer === undefined || committedAt.has(answer.timestamp)) return NO_STREAMING;
	const parts = streamingParts(answer);
	if (selection.kind !== "first") return stepsOnSide(answer, parts, selection.kind);
	const before = stepsOnSide(answer, parts, "before");
	if (firstStreamingId(before) === selection.step) return before;
	if (selection.detail === 1 || !parts.text) return NO_STREAMING;
	const after = stepsOnSide(answer, parts, "after");
	return firstStreamingId(after) === selection.step ? after : NO_STREAMING;
}

/** Thinking goes before the answer's text; calls go after it, or before it if the answer has no text yet. */
function stepsOnSide(
	answer: NonNullable<LiveSlices["answer"]>,
	parts: StreamingParts,
	side: Side,
): readonly StreamingStep[] {
	const steps: StreamingStep[] = [];
	const at = answer.timestamp;
	if (side === "before" && parts.thinking)
		steps.push({ kind: "thought", at, streaming: answer.content.at(-1)?.type === "thinking" });
	if ((parts.text ? "after" : "before") === side) {
		for (const part of answer.content)
			if (part.type === "toolCall") steps.push({ kind: "call", at, toolCall: part.id, name: part.name });
	}
	return steps;
}

/** Whether two streaming steps show the same, field by field. */
function sameStep(one: StreamingStep, other: StreamingStep): boolean {
	if (one.kind === "thought")
		return other.kind === "thought" && one.at === other.at && one.streaming === other.streaming;
	return other.kind === "call" && one.at === other.at && one.toolCall === other.toolCall && one.name === other.name;
}
