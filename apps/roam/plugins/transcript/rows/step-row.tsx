// A call as a row of its own (detail 4): the same compact title as the steps view and a `standalone` tool's row
// (`call-row.tsx`, `nested-row.tsx`).

import { ChevronRightIcon, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useMemo } from "react";
import { CallTitle } from "../call-words.tsx";
import { toolCallOf } from "../cards.ts";
import { type ToolCall, type ToolCard, ToolCards } from "../contract.web.ts";
import type { CallRef } from "../rows.ts";
import { useOpenSteps } from "../steps-sheet.tsx";
import { useRunShown } from "../steps-shown.ts";
import { useCallSlots, useCallStatus, useTranscript } from "../transcript-context.ts";

/** `call`'s line. */
export function StepRow({ call }: { readonly call: CallRef }) {
	const { session } = useTranscript();
	const [slot, nested] = useCallSlots(call);
	const status = useCallStatus(call);
	const cards = useRegistry(ToolCards);
	// A call known only by its result has no arguments its tool's card could read: the generic words.
	const card = call.kind === "call" ? cards?.get(call.name)?.value.card : undefined;
	const tool = useMemo(() => toolCallOf(call, slot, nested, status, session), [call, slot, nested, status, session]);
	return <CallLine card={card} call={tool} step={call.toolCall} />;
}

/**
 * A call's compact title and result, opening the steps view at `step` (a nested call opens its script).
 * A step's row (detail 4) and a `standalone` tool's call, a row of its own, draw it.
 */
export function CallLine({
	card,
	call,
	step,
}: {
	readonly card: ToolCard | undefined;
	readonly call: ToolCall;
	readonly step: string;
}) {
	const { session, conversation } = useTranscript();
	const openSteps = useOpenSteps();
	// The steps view names the run by the step pressed; it finds the run holding it.
	const open = useRunShown(session, conversation, step);
	const press = openSteps === undefined ? undefined : () => openSteps({ conversation, run: step, step });
	return (
		<CallTitle
			card={card}
			call={call}
			tool={call}
			end={press === undefined ? undefined : <ChevronRightIcon />}
			render={
				press === undefined ? (
					<span data-transcript-step-row={call.name} data-value={step} />
				) : (
					<button
						type="button"
						data-transcript-step-row={call.name}
						data-value={step}
						aria-expanded={open}
						onClick={press}
					/>
				)
			}
		/>
	);
}
