// A call's words as a run's line and the steps view show them (Max's Ticker spec, "Label").
// The words are the tool card's (`callLabel`): the transcript knows no tool by name. A verb given its object as a
// parameter places it in the reader's language; the object is styled where it stands.

import { InlineCode } from "@earendil-works/elanor-react";
import type { MessageData } from "@earendil-works/pi-roam/v1";
import {
	AutoAwesomeIcon,
	BuildIcon,
	ChatBubbleIcon,
	CodeIcon,
	DraftIcon,
	EditIcon,
	SearchIcon,
	SmartToyIcon,
	TerminalIcon,
	useMessages,
	useMessageText,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import type { ComponentType } from "react";
import { callLabel, callResultCount, shortArgument, visibleNestedCalls } from "./cards.ts";
import {
	type CallStatus,
	type CardCall,
	type Label,
	type ToolCall,
	type ToolCard,
	type ToolCardLineProps,
	ToolCards,
} from "./contract.web.ts";
import { messages } from "./messages.ts";
import styles from "./rows/rows.module.css";
import { ToolCardLineView } from "./rows/tool-card-line.tsx";

/** Each label kind's icon: a terminal for a command, a magnifier for a search, a page for a read, a pencil for an edit. */
const ICONS: Record<Label["kind"], ComponentType> = {
	command: TerminalIcon,
	search: SearchIcon,
	read: DraftIcon,
	edit: EditIcon,
	script: CodeIcon,
	agent: SmartToyIcon,
	file: DraftIcon,
	tool: BuildIcon,
};

/** The label kinds whose object is code (a command, a pattern): set in the code typeface. */
const CODE: ReadonlySet<Label["kind"]> = new Set(["command", "search"]);

/** A thought's icon: sparkles. */
export const ThoughtIcon = AutoAwesomeIcon;

/** A tool's shared collapsed title, including its result once known. */
export function CallTitle({
	card,
	call,
	tool,
	...line
}: Pick<ToolCardLineProps, "end" | "render"> & {
	readonly card: ToolCard | undefined;
	readonly call: CardCall;
	readonly tool?: ToolCall | undefined;
}) {
	const text = useMessageText();
	const { t } = useMessages(messages);
	const cards = useRegistry(ToolCards);
	const label = callLabel(card, call);
	const Icon = ICONS[label?.kind ?? "tool"];
	const status = statusMessage(call.status);
	let summary: string | undefined;
	if (status !== undefined) {
		summary = t(status);
	} else {
		const done = tool?.status === "done" ? tool : undefined;
		const custom =
			label?.extra ??
			(done === undefined
				? undefined
				: card?.resultSummary?.(
						done.calls === undefined ? done : { ...done, calls: visibleNestedCalls(done.calls, cards) },
					));
		if (custom !== undefined) {
			summary = typeof custom === "string" ? custom : text(custom);
		} else if (done !== undefined) {
			const count = callResultCount(done, card);
			summary = count === undefined ? t("statusDone") : t(count.kind, count.count);
		}
	}
	return (
		<ToolCardLineView {...line} icon={<Icon />} status={call.status} summary={summary} durationMs={tool?.durationMs}>
			<CallWords label={label} call={call} />
		</ToolCardLineView>
	);
}

/** `call`'s words without its icon: its card's label (`callLabel`), else its tool's name and first short argument. */
function CallWords({ label, call }: { readonly label: Label | undefined; readonly call: CardCall }) {
	const text = useMessageText();
	if (label === undefined) {
		const argument = shortArgument(call);
		return (
			<>
				<span className={styles.verb}>{argument === undefined ? call.name : `${call.name} `}</span>
				{argument === undefined ? null : (
					<InlineCode className={styles.toolObject} variant="plain">
						{argument}
					</InlineCode>
				)}
			</>
		);
	}
	if (label.object === undefined) return <span className={styles.verb}>{text(label.verb)}</span>;
	const object = CODE.has(label.kind) ? (
		<InlineCode className={styles.toolObject} variant="plain">
			{label.object}
		</InlineCode>
	) : (
		<bdi className={styles.toolObject}>{label.object}</bdi>
	);
	const placed = placedObject(label.verb, label.object, text);
	if (placed === undefined)
		return (
			<>
				<span className={styles.verb}>{`${text(label.verb)} `}</span>
				{object}
			</>
		);
	return (
		<>
			{placed.before === "" ? null : <span className={styles.verb}>{placed.before}</span>}
			{object}
			{placed.after === "" ? null : <span className={styles.verb}>{placed.after}</span>}
		</>
	);
}

/** Stands for the object while its verb renders: a private use character, which no message or object writes. */
const MARK = "\uE000";

/**
 * The verb's words before and after its object, where the verb is given the object as a parameter (its first one equal
 * to it) and its text places it: rendered with a mark in the object's place, so the split is where the language put
 * the parameter, never another occurrence of the same words. `undefined`: the verb doesn't place it (the object
 * follows the verb).
 */
function placedObject(
	verb: MessageData,
	object: string,
	text: (message: MessageData) => string,
): { readonly before: string; readonly after: string } | undefined {
	const at = verb.params.indexOf(object);
	if (at === -1) return undefined;
	const words = text({ ...verb, params: verb.params.with(at, MARK) });
	const split = words.indexOf(MARK);
	if (split === -1) return undefined;
	// A language naming the object twice keeps the later ones as plain words.
	return { before: words.slice(0, split), after: words.slice(split + MARK.length).replaceAll(MARK, object) };
}

/** A thought's words: "Thinking…" while it is written, "Thought" after. */
export function ThoughtWords({ streaming }: { readonly streaming: boolean }) {
	const { t } = useMessages(messages);
	return <span className={styles.verb}>{streaming ? t("thinking") : t("thought")}</span>;
}

/** A note's icon (detail 1: a text calls follow, a step of its run): a speech bubble. */
export const NoteIcon = ChatBubbleIcon;

/** A note's words: "Note". */
export function NoteWords() {
	const { t } = useMessages(messages);
	return <span className={styles.verb}>{t("note")}</span>;
}

/**
 * A call's standing in a word: "Failed", "Interrupted", "Canceled", or "Waiting".
 * Failure specifics belong in the opened step.
 */
function statusMessage(status: CallStatus) {
	switch (status) {
		case "error":
			return "statusError";
		case "interrupted":
			return "statusInterrupted";
		case "cancelled":
			return "statusCancelled";
		case "parked":
			return "statusParked";
		default:
			return undefined;
	}
}

/** A quiet addition after a middle dot (a comma for screen readers). */
export function Extra({ negative, children }: { readonly negative?: true; readonly children: string }) {
	return (
		<span className={styles.extra} data-semantic={negative === undefined ? undefined : "negative"}>
			<span className={styles.hidden}>, </span>
			{children}
		</span>
	);
}
