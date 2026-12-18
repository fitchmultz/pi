import type { ImageContent, InputContent, MediaContent } from "@earendil-works/pi-ai";
import { Container, Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { theme } from "../../../core/theme/theme.ts";
import { getMarkdownTheme } from "../../../core/theme/widgets.ts";
import { documentLabel } from "../../../core/tools/render-utils.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { type MessageImageDisplayOptions, MessageImagesContainer } from "./message-images.ts";
import { ThemedText } from "./themed-text.ts";

export interface UserMessageImageOptions extends MessageImageDisplayOptions {
	images?: readonly ImageContent[];
	attachments?: readonly MediaContent[];
}

/** In the transcript images have their own preview; queued prompts need a label for them too. */
export function attachmentLabels(content: readonly InputContent[], context: "message" | "queue" = "message"): string {
	let images = 0;
	let audio = 0;
	let videos = 0;
	let documents = 0;
	const labels: string[] = [];
	for (const part of content) {
		if (part.type === "image") images++;
		else if (part.type === "audio") audio++;
		else if (part.type === "video") videos++;
		else if (part.type === "document") {
			if (context === "queue") documents++;
			else labels.push(documentLabel(part.filename, part.options));
		}
	}
	if (context === "queue" && images) labels.push(images === 1 ? "[image]" : `[${images} images]`);
	if (audio) labels.push(audio === 1 ? "[audio]" : `[${audio} audio clips]`);
	if (videos) labels.push(videos === 1 ? "[video]" : `[${videos} videos]`);
	if (documents) labels.push(documents === 1 ? "[document]" : `[${documents} documents]`);
	return labels.join(" ");
}

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	private text: string;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private attachedImages: readonly ImageContent[];
	private readonly mediaLabel: string;
	private markdownChild?: Markdown;
	private imagesContainer: MessageImagesContainer;
	private zoneLines?: { source: readonly string[]; lines: string[] };

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		imageOptions?: UserMessageImageOptions,
	) {
		super();
		this.text = text;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		const attachments = imageOptions?.attachments ?? imageOptions?.images ?? [];
		this.attachedImages = attachments.filter((part) => part.type === "image");
		this.mediaLabel = attachmentLabels(attachments);
		this.imagesContainer = new MessageImagesContainer((s) => theme.fg("toolOutput", s), imageOptions);
		this.rebuild();
		this.imagesContainer.sync(this.text, this.attachedImages, true);
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.rebuild();
	}

	setShowImages(show: boolean): void {
		this.imagesContainer.setShowImages(show);
	}

	setImageWidthCells(widthCells: number): void {
		this.imagesContainer.setImageWidthCells(widthCells);
	}

	private rebuild(): void {
		this.clear();
		this.markdownChild = undefined;
		if (this.text.length > 0 || (this.attachedImages.length === 0 && !this.mediaLabel)) {
			// The Markdown pads and colors its own background: a Box around it would keep a second full-width copy of every
			// line, with identical output.
			this.markdownChild = new Markdown(
				this.text,
				this.outputPad,
				1,
				this.markdownTheme,
				{
					color: (content: string) => theme.fg("userMessageText", content),
					bgColor: (content: string) => theme.bg("userMessageBg", content),
				},
				{
					preserveOrderedListMarkers: true,
					preserveBackslashEscapes: true,
					transform: createMarkdownTransform(
						"user",
						() => false,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
				},
			);
			this.addChild(this.markdownChild);
		}
		if (this.mediaLabel) {
			this.addChild(new ThemedText(() => theme.fg("dim", this.mediaLabel), this.outputPad, 0));
		}
		this.addChild(this.imagesContainer);
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		if (lines.length === 0) {
			return lines;
		}
		if (!this.markdownChild) {
			return lines;
		}
		const textLineCount =
			this.mediaLabel || this.imagesContainer.hasImages() ? this.markdownChild.render(width).length : lines.length;
		if (textLineCount === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			// Attach OSC 133 end markers to the last text line so trailing image/reservation rows stay clean.
			const lastTextRow = Math.min(textLineCount, zoned.length) - 1;
			zoned[lastTextRow] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[lastTextRow];
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}
}
