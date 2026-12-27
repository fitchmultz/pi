import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import type { BranchSummaryMessage } from "../../../core/messages.ts";
import { type SummaryDisplay, SummaryMessageComponent } from "./summary-message.ts";

/**
 * Component that renders a branch summary message with collapsed/expanded state.
 * Uses same background color as custom messages for visual consistency.
 */
export class BranchSummaryMessageComponent extends SummaryMessageComponent<BranchSummaryMessage> {
	/** Preserve the upstream argument order, followed by the fork's display option. */
	constructor(
		message: BranchSummaryMessage,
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
		return {
			tag: "branch",
			expandedHeader: "**Branch Summary**\n\n",
			collapsedLabel: "Branch summary",
		};
	}
}
