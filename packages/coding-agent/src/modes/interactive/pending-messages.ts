import {
	type Component,
	type Container,
	MouseRegion,
	Spacer,
	TruncatedText,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { QueuedPrompt } from "../../core/agent-session.ts";
import { parseReplyBlock } from "../../core/reply-block.ts";
import { theme } from "../../core/theme/theme.ts";
import { attachmentLabels } from "./components/user-message.ts";

export interface PendingQueueDisplayOptions {
	readonly submitted: readonly QueuedPrompt[];
	readonly steering: readonly QueuedPrompt[];
	readonly followUp: readonly QueuedPrompt[];
	readonly unsent?: readonly QueuedPrompt[];
	readonly dequeueKey: string;
	readonly interruptKey: string;
	readonly onRestore?: () => void;
}

function queuedMessagePreview({ text: message, images, attachments }: QueuedPrompt): string {
	const labels = attachmentLabels(attachments ?? images ?? [], "queue");
	const prefix = labels.length > 0 ? `${labels} ` : "";
	const block = parseReplyBlock(message);
	if (block) {
		const reply = block.reply.trim().replace(/\s+/g, " ");
		const quote = block.quote.trim().replace(/\s+/g, " ");
		return prefix + (reply.length > 0 ? `${reply} · “${quote}”` : `“${quote}”`);
	}
	const lines = message.split(/\r\n?|\n/);
	if (lines.length <= 1) {
		return prefix + message;
	}
	const firstLine = lines[0] ?? "";
	const lead = (firstLine.trim().length > 0 ? firstLine : (lines.find((line) => line.trim().length > 0) ?? "")).trim();
	const extra = lines.length - 1;
	return `${prefix}(+${extra} ${extra === 1 ? "line" : "lines"}) ${lead}`;
}

function formatModeCounts(sent: number, steering: number, followUp: number, unsent: number): string {
	if (sent > 0 && steering === 0 && followUp === 0 && unsent === 0) {
		return theme.fg("muted", `${sent} steering (sent)`);
	}
	const parts: string[] = [];
	if (sent > 0) {
		parts.push(theme.fg("muted", `${sent} sent`));
	}
	if (steering > 0) {
		parts.push(theme.fg("accent", `${steering} steering`));
	}
	if (followUp > 0) {
		parts.push(theme.fg("dim", `${followUp} follow-up`));
	}
	if (unsent > 0) {
		parts.push(theme.fg("warning", `${unsent} unsent`));
	}
	return parts.join(theme.fg("dim", ", "));
}

function formatAction(options: PendingQueueDisplayOptions, recoverable: number, unsent: number): string | undefined {
	const { dequeueKey, interruptKey, onRestore, submitted } = options;
	if (recoverable > 0 && onRestore) {
		const verb = unsent > 0 ? "Recover" : "Edit";
		const label = theme.fg("accent", `[${verb}${recoverable > 1 ? " all" : ""}]`);
		return dequeueKey.length > 0 ? label + theme.fg("dim", ` ${dequeueKey}`) : label;
	}
	if (recoverable > 0 && dequeueKey.length > 0) {
		const verb = unsent > 0 ? "recover" : "edit";
		return theme.fg(
			"dim",
			recoverable === 1 ? `${dequeueKey} to ${verb}` : `${dequeueKey} to ${verb} all ${recoverable}`,
		);
	}
	if (submitted.length > 0 && interruptKey.length > 0) {
		return theme.fg("dim", `${interruptKey}: stop; recover if unused`);
	}
	return undefined;
}

function queueRow(text: string, action?: string, onRestore?: () => void): Component {
	const row: Component =
		action === undefined
			? new TruncatedText(text, 1, 0)
			: {
					render(width) {
						const padding = width > 2 ? " " : "";
						const available = width - 2 * padding.length;
						const separator = " · ";
						const previewWidth = available - visibleWidth(action) - separator.length;
						const preview =
							previewWidth > 0 ? truncateToWidth(text, previewWidth) + theme.fg("dim", separator) : "";
						return [`${padding}${preview}${truncateToWidth(action, available)}`];
					},
					invalidate() {
						// Width-dependent lines aren't cached.
					},
				};
	if (!onRestore) {
		return row;
	}
	return new MouseRegion(row, (event) => {
		if (event.button === "left") {
			if (event.type === "press") {
				return { handled: true, render: false };
			}
			if (event.type === "click") {
				onRestore();
				return { handled: true };
			}
		}
	});
}

/** Pin one editable prompt or the summary above overflow previews in fullscreen. */
export function populatePendingQueue(
	summaryContainer: Container | undefined,
	previewsContainer: Container,
	options: PendingQueueDisplayOptions,
): void {
	const unsent = options.unsent ?? [];
	const sent = options.submitted.length;
	const steering = options.steering.length;
	const followUp = options.followUp.length;
	const recoverable = steering + followUp + unsent.length;
	if (sent + recoverable === 0) {
		return;
	}

	const onRestore = recoverable > 0 ? options.onRestore : undefined;
	const action = formatAction(options, recoverable, unsent.length);
	const groups = [
		{ prompts: options.submitted, label: "Steering (sent)", color: "muted", onRestore: undefined },
		{ prompts: options.steering, label: "Steering", color: "dim", onRestore },
		{ prompts: options.followUp, label: "Follow-up", color: "dim", onRestore },
		{ prompts: unsent, label: "Unsent", color: "warning", onRestore },
	] as const;

	const single = sent === 0 && recoverable === 1;
	if (!summaryContainer) {
		previewsContainer.addChild(new Spacer(1));
	} else if (!single) {
		const counts = formatModeCounts(sent, steering, followUp, unsent.length);
		summaryContainer.addChild(queueRow(counts, action, onRestore));
	}

	const previewContainer = single && summaryContainer ? summaryContainer : previewsContainer;
	for (const { prompts, label, color, onRestore: onRestoreRow } of groups) {
		for (const prompt of prompts) {
			const text = theme.fg(color, `${label}: ${queuedMessagePreview(prompt)}`);
			previewContainer.addChild(queueRow(text, single ? action : undefined, onRestoreRow));
		}
	}
	if (!summaryContainer && !single && action !== undefined) {
		previewsContainer.addChild(queueRow(`${theme.fg("dim", "↳ ")}${action}`, undefined, onRestore));
	}
}
