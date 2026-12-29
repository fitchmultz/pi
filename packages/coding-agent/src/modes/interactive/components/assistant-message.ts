import { type AssistantMessage, isPersistentDeadlineExceeded } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	hasVisibleText,
	Markdown,
	type MarkdownOptions,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { theme } from "../../../core/theme/theme.ts";
import { getMarkdownTheme } from "../../../core/theme/widgets.ts";
import { isHiddenTranscriptTool } from "../../../core/tool-presentation.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { type MessageImageDisplayOptions, MessageImagesContainer } from "./message-images.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

function omitThinking(hidden: boolean, label: string, compact: boolean): boolean {
	return hidden && (compact || !hasVisibleText(label));
}

/** The same prompt boundary for deferred history and the rendered message, including failure notices. */
export function assistantPresentation(
	message: AssistantMessage,
	content:
		| { kind: "mounted"; visible: boolean }
		| { kind: "deferred"; hideThinking: boolean; label: string; compact: boolean },
	isHiddenTool: (name: string) => boolean = isHiddenTranscriptTool,
) {
	const blocks = message.content ?? [];
	const hasToolCalls = blocks.some((block) => block.type === "toolCall" && !isHiddenTool(block.name));
	let notice: string | undefined;
	// A length stop can truncate a tool call. Other tool errors appear on the tool rows.
	if (message.stopReason === "length") {
		notice = isPersistentDeadlineExceeded(message)
			? "Persistent deadline reached. Run /persistent renew to continue."
			: "Response was truncated before completion.";
	} else if (!hasToolCalls && message.stopReason === "aborted") {
		notice =
			message.errorMessage && message.errorMessage !== "Request was aborted"
				? message.errorMessage
				: "Operation aborted";
	} else if (!hasToolCalls && message.stopReason === "error") {
		notice = `Error: ${message.errorMessage || "Unknown error"}`;
	}
	if (hasToolCalls || notice) return { notice, prompt: !hasToolCalls, hasToolCalls };
	if (content.kind === "mounted") return { notice, prompt: content.visible, hasToolCalls };
	const prompt = blocks.some(
		(block) =>
			(block.type === "text" && hasVisibleText(block.text)) ||
			(block.type === "thinking" &&
				hasVisibleText(block.thinking) &&
				!omitThinking(content.hideThinking, content.label, content.compact)),
	);
	return { notice, prompt, hasToolCalls };
}

/**
 * A Markdown block of the last update. The next update reuses it at the same position for the same kind of content, so
 * a streamed answer keeps the blocks it already rendered, also once the stream ends.
 */
interface MarkdownSlot {
	kind: "text" | "thinking";
	markdown: Markdown;
	/** Source and stream state the block last rendered from; an update with both unchanged keeps its rendered lines. */
	text: string;
	isStreaming: boolean;
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private imagesContainer: MessageImagesContainer;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private compactView: boolean;
	private markdownTransformers: readonly MarkdownTransformer[];
	private createMarkdownDecorators: MarkdownOptions["decorators"];
	private readonly isHiddenTool: (name: string) => boolean;
	private lastMessage?: AssistantMessage;
	private contentPending = false;
	private prompt = false;
	private isStreaming = false;
	private messageId?: string;
	private timestamp?: string;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	private markdownSlots: MarkdownSlot[] = [];
	private zoneLines?: { source: readonly string[]; lines: string[] };

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		compactView = false,
		imageOptions?: MessageImageDisplayOptions,
		createMarkdownDecorators?: MarkdownOptions["decorators"],
		isHiddenTool: (name: string) => boolean = isHiddenTranscriptTool,
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.compactView = compactView;
		this.markdownTransformers = markdownTransformers;
		this.createMarkdownDecorators = createMarkdownDecorators;
		this.isHiddenTool = isHiddenTool;
		this.messageId = messageId;
		this.timestamp = timestamp;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);
		this.imagesContainer = new MessageImagesContainer((s) => theme.fg("toolOutput", s), imageOptions);
		this.addChild(this.imagesContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHideThinkingBlock(hide: boolean): void {
		this.hideThinkingBlock = hide;
		this.thinkingVisibilityOverrides.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHiddenThinkingLabel(label: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		// Markdown takes its padding at construction.
		this.markdownSlots = [];
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setCompactView(compactView: boolean): void {
		if (this.compactView === compactView) return;
		this.compactView = compactView;
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	setShowImages(show: boolean): void {
		this.imagesContainer.setShowImages(show);
	}

	setImageWidthCells(widthCells: number): void {
		this.imagesContainer.setImageWidthCells(widthCells);
	}

	isEmpty(): boolean {
		this.applyPendingContent();
		// Spacers precede visible blocks only, so an empty container means nothing is displayed.
		return this.contentContainer.children.length === 0 && !this.imagesContainer.hasImages();
	}

	override render(width: number): readonly string[] {
		this.applyPendingContent();
		const lines = super.render(width);
		if (!this.prompt || lines.length === 0) {
			return lines;
		}
		const contentLineCount = this.imagesContainer.hasImages()
			? this.contentContainer.render(width).length
			: lines.length;
		if (contentLineCount === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			// Keep OSC 133 end markers on the last text row so appended image/reservation lines stay untouched.
			const lastTextRow = Math.min(contentLineCount, zoned.length) - 1;
			zoned[lastTextRow] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[lastTextRow];
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		this.lastMessage = message;
		this.isStreaming = isStreaming;
		// Streaming deltas share the next render; final messages still initialize their images immediately.
		this.contentPending = true;
		if (!isStreaming) this.applyPendingContent();
	}

	private applyPendingContent(): void {
		const message = this.lastMessage;
		if (!this.contentPending || !message) return;
		this.contentPending = false;
		const isStreaming = this.isStreaming;

		// Clear content container
		this.contentContainer.clear();
		const previousSlots = this.markdownSlots;
		this.markdownSlots = [];
		const markdownBlock = (kind: MarkdownSlot["kind"], text: string, create: () => Markdown): Markdown => {
			const slot = previousSlots[this.markdownSlots.length];
			const markdown = slot?.kind === kind ? slot.markdown : create();
			// setText() re-runs the transformers on the next render, which read isStreaming; skip it for blocks a stream
			// has not changed. Snapshots, not the message's blocks: providers can mutate those in place.
			if (slot?.markdown === markdown && (slot.text !== text || slot.isStreaming !== isStreaming))
				markdown.setText(text);
			this.markdownSlots.push({ kind, markdown, text, isStreaming });
			return markdown;
		};

		// Spacers are added lazily, right before the next visible content block. This puts a blank
		// line before the first visible block and after each visible thinking run that is followed
		// by more visible content, while hidden thinking runs without a label contribute nothing.
		let needsSpacer = true;
		const addVisibleChild = (child: Component) => {
			if (needsSpacer) {
				this.contentContainer.addChild(new Spacer(1));
				needsSpacer = false;
			}
			this.contentContainer.addChild(child);
		};

		// Render content in order
		let thinkingRunIndex = 0;
		const assistantTextParts: string[] = [];
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && hasVisibleText(content.text)) {
				// Assistant text messages with no background - trim the text
				// Set paddingY=0 to avoid extra spacing before tool executions
				const text = content.text.trim();
				assistantTextParts.push(text);
				addVisibleChild(
					markdownBlock(
						"text",
						text,
						() =>
							new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, {
								isStreaming: () => this.isStreaming,
								decorators: this.createMarkdownDecorators,
								transform: createMarkdownTransform(
									"assistant",
									() => this.isStreaming,
									this.markdownTransformers,
									this.messageId,
									this.timestamp,
								),
							}),
					),
				);
			} else if (content.type === "thinking") {
				const thinkingBlocks: string[] = [];
				for (; i < message.content.length; i++) {
					const thinkingContent = message.content[i];
					if (thinkingContent.type !== "thinking") {
						break;
					}
					const thinking = thinkingContent.thinking.trim();
					if (hasVisibleText(thinking)) {
						thinkingBlocks.push(thinking);
					}
				}
				i--;

				if (thinkingBlocks.length === 0) {
					continue;
				}

				const runIndex = thinkingRunIndex++;
				const override = this.thinkingVisibilityOverrides.get(runIndex);
				const hidden = override ?? this.hideThinkingBlock;
				const hasLabel = hasVisibleText(this.hiddenThinkingLabel);
				// A hidden run with an empty label renders nothing, including no spacing. So does a run the
				// setting hides in compact view. A run collapsed by a click keeps its label there: the label
				// is the only place a click can expand it again.
				if (omitThinking(hidden, this.hiddenThinkingLabel, this.compactView && override === undefined)) {
					continue;
				}
				const thinking = thinkingBlocks.join("\n\n");
				const thinkingComponent = hidden
					? new Text(theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)), this.outputPad, 0)
					: markdownBlock(
							"thinking",
							thinking,
							() =>
								new Markdown(
									thinking,
									this.outputPad,
									0,
									this.markdownTheme,
									{
										color: (text: string) => theme.fg("thinkingText", text),
										italic: true,
									},
									{
										isStreaming: () => this.isStreaming,
										transform: createMarkdownTransform(
											"assistant-thinking",
											() => this.isStreaming,
											this.markdownTransformers,
											this.messageId,
											this.timestamp,
										),
									},
								),
						);
				addVisibleChild(
					new MouseRegion(thinkingComponent, (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						// Without a label a collapsed run has no row, so a click could not bring it back.
						if (!hidden && !hasLabel) return undefined;
						this.thinkingVisibilityOverrides.set(runIndex, !hidden);
						if (this.lastMessage) this.updateContent(this.lastMessage);
						return { handled: true };
					}),
				);
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				needsSpacer = true;
			}
		}

		const presentation = assistantPresentation(
			message,
			{ kind: "mounted", visible: this.contentContainer.children.length > 0 },
			this.isHiddenTool,
		);
		this.prompt = presentation.prompt;
		if (presentation.notice) {
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(new Text(theme.fg("error", presentation.notice), this.outputPad, 0));
		}

		// Resolve and render local image references once streaming finishes.
		this.imagesContainer.sync(assistantTextParts.join("\n\n"), [], !this.isStreaming);
	}
}
