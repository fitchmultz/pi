import { type Container, Spacer, TruncatedText } from "@earendil-works/pi-tui";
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

function formatAction(
	sent: number,
	queued: number,
	unsent: number,
	dequeueKey: string,
	interruptKey: string,
): string | undefined {
	const recoverable = queued + unsent;
	if (recoverable > 0 && dequeueKey.length > 0) {
		const verb = unsent > 0 ? "recover" : "edit";
		return recoverable === 1 ? `${dequeueKey} to ${verb}` : `${dequeueKey} to ${verb} all ${recoverable}`;
	}
	if (sent > 0 && interruptKey.length > 0) {
		return `${interruptKey}: stop; recover if unused`;
	}
	return undefined;
}

/** Pin counts above shrinkable previews in fullscreen, or add the action below the list in regular mode. */
export function populatePendingQueue(
	summaryContainer: Container | undefined,
	previewsContainer: Container,
	options: PendingQueueDisplayOptions,
): void {
	const unsent = options.unsent ?? [];
	const sent = options.submitted.length;
	const steering = options.steering.length;
	const followUp = options.followUp.length;
	if (sent === 0 && steering === 0 && followUp === 0 && unsent.length === 0) {
		return;
	}

	const action = formatAction(sent, steering + followUp, unsent.length, options.dequeueKey, options.interruptKey);
	if (summaryContainer) {
		const counts = formatModeCounts(sent, steering, followUp, unsent.length);
		const header = action === undefined ? counts : counts + theme.fg("dim", ` · ${action}`);
		summaryContainer.addChild(new TruncatedText(header, 1, 0));
	} else {
		previewsContainer.addChild(new Spacer(1));
	}

	function add(prompts: readonly QueuedPrompt[], label: string, color: "muted" | "dim" | "warning"): void {
		for (const prompt of prompts) {
			const text = theme.fg(color, `${label}: ${queuedMessagePreview(prompt)}`);
			previewsContainer.addChild(new TruncatedText(text, 1, 0));
		}
	}
	add(options.submitted, "Steering (sent)", "muted");
	add(options.steering, "Steering", "dim");
	add(options.followUp, "Follow-up", "dim");
	add(unsent, "Unsent", "warning");
	if (!summaryContainer && action !== undefined) {
		previewsContainer.addChild(new TruncatedText(theme.fg("dim", `↳ ${action}`), 1, 0));
	}
}
