import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import type { CompactionSummaryMessage } from "../../../core/messages.ts";
import { type SummaryDisplay, SummaryMessageComponent } from "./summary-message.ts";

/**
 * Component that renders a compaction message with collapsed/expanded state.
 * Uses same background color as custom messages for visual consistency.
 */
export class CompactionSummaryMessageComponent extends SummaryMessageComponent<CompactionSummaryMessage> {
	/** Preserve the upstream argument order, followed by the fork's display option. */
	constructor(
		message: CompactionSummaryMessage,
		markdownTheme?: MarkdownTheme,
		outputPad?: number,
		markdownTransformers?: readonly MarkdownTransformer[],
		messageId?: string,
		timestamp?: string,
		compactView?: boolean,
	) {
		super({ message, markdownTheme, outputPad, markdownTransformers, messageId, timestamp, compactView });
	}

	protected override getSummaryDisplay(): SummaryDisplay {
		const tokenStr = this.message.tokensBefore.toLocaleString();
		return {
			tag: "compaction",
			expandedHeader: `**Compacted from ${tokenStr} tokens**\n\n`,
			collapsedLabel: `Compacted from ${tokenStr} tokens`,
		};
	}
}
