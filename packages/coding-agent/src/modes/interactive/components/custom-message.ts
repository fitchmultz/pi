import type { TextContent } from "@earendil-works/pi-ai";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import {
	Box,
	Container,
	getCapabilities,
	Image,
	Markdown,
	type MarkdownTheme,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer, MessageRenderer } from "../../../core/extensions/types.ts";
import type { CustomMessage } from "../../../core/messages.ts";
import { theme } from "../../../core/theme/theme.ts";
import { getMarkdownTheme } from "../../../core/theme/widgets.ts";
import { ensureImageEncoders } from "../../../utils/image-convert.ts";
import { CompactPreview, handledMouseTarget } from "./compact-preview.ts";
import { disposeComponent } from "./dispose-component.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { attachmentLabels } from "./user-message.ts";

/**
 * Component that renders a custom message entry from extensions.
 * Uses distinct styling to differentiate from user messages.
 */
export class CustomMessageComponent extends Container {
	private message: CustomMessage<unknown>;
	private customRenderer?: MessageRenderer;
	private box: Box;
	private customComponent?: Component;
	private markdownTheme: MarkdownTheme;
	private _expanded = false;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private compactView: boolean;
	private readonly compactPreview = new CompactPreview();
	private showImages: boolean;
	private imageWidthCells: number;
	private attachmentChildren: Component[] = [];

	/**
	 * The first seven arguments are upstream's, in upstream's positions, so an extension written for upstream
	 * constructs the same component here. The fork's display options follow them.
	 */
	constructor(
		message: CustomMessage<unknown>,
		customRenderer?: MessageRenderer,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		compactView = false,
		showImages = true,
		imageWidthCells = 60,
	) {
		super();
		this.message = message;
		this.customRenderer = customRenderer;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.compactView = compactView;
		this.showImages = showImages;
		this.imageWidthCells = imageWidthCells;

		this.addChild(new Spacer(1));

		// Create box with purple background (used for default rendering)
		this.box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));

		this.rebuild();
	}

	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			this.rebuild();
		}
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad !== outputPad) {
			this.outputPad = outputPad;
			this.rebuild();
		}
	}

	override invalidate(): void {
		super.invalidate();
		this.rebuild();
	}

	setCompactView(compactView: boolean): void {
		if (this.compactView === compactView) return;
		this.compactView = compactView;
		this.rebuild();
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		this.rebuild();
	}

	setImageWidthCells(width: number): void {
		const cells = Math.max(1, Math.floor(width));
		if (this.imageWidthCells === cells) return;
		this.imageWidthCells = cells;
		this.rebuild();
	}

	/** Compact view shows an unexpanded message as its two-row preview, whatever its renderer returns. */
	override render(width: number): readonly string[] {
		const lines = super.render(width);
		return this.compactView && !this._expanded ? this.compactPreview.render(lines, width) : lines;
	}

	/** A left click that no inner control handles toggles this card, in every view, like a click on a tool card. */
	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const native = this.compactView && !this._expanded ? this.compactPreview.toNative(event) : event;
		const result = native && super.handleMouse(native);
		if (result || event.type !== "click" || event.button !== "left") return result;
		this.setExpanded(!this._expanded);
		return handledMouseTarget(this, event);
	}

	dispose(): void {
		disposeComponent(this.customComponent);
		this.customComponent = undefined;
	}

	private rebuild(): void {
		// Try custom renderer first - it handles its own styling
		let component: Component | undefined;
		try {
			component = this.customRenderer?.(
				this.message,
				{ expanded: this._expanded, outputPad: this.outputPad, compactView: this.compactView, keyText, keyHint },
				theme,
			);
		} catch {
			// Fall through to default rendering
		}

		this.compactPreview.reset();
		if (this.customComponent) {
			if (this.customComponent !== component) disposeComponent(this.customComponent);
			this.removeChild(this.customComponent);
		}
		this.customComponent = component;
		this.removeChild(this.box);
		for (const child of this.attachmentChildren) this.removeChild(child);
		this.attachmentChildren = [];
		if (component) {
			this.addChild(component);
			this.addAttachments();
			return;
		}

		// Default rendering uses our box
		this.addChild(this.box);
		this.box.clear();
		this.box.setPaddingX(this.outputPad);

		// Default rendering: label + content
		const label = theme.fg("customMessageLabel", `\x1b[1m[${this.message.customType}]\x1b[22m`);
		this.box.addChild(new Text(label, 0, 0));
		this.box.addChild(new Spacer(1));

		// Extract text content
		let text: string;
		if (typeof this.message.content === "string") {
			text = this.message.content;
		} else {
			text = this.message.content
				.filter((c): c is TextContent => c.type === "text")
				.map((c) => c.text)
				.join("\n");
		}

		this.box.addChild(
			new Markdown(
				text,
				0,
				0,
				this.markdownTheme,
				{ color: (text: string) => theme.fg("customMessageText", text) },
				{
					transform: createMarkdownTransform(
						"custom",
						() => false,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
				},
			),
		);

		this.addAttachments();
	}

	/** Attachments follow either renderer. Only image previews depend on terminal capabilities. */
	private addAttachments(): void {
		if (typeof this.message.content === "string") return;
		const mediaLabel = attachmentLabels(this.message.content);
		if (mediaLabel) {
			const label = new Text(theme.fg("dim", mediaLabel), this.outputPad, 0);
			this.attachmentChildren.push(label);
			this.addChild(label);
		}
		if (!getCapabilities().images || !this.showImages || (this.compactView && !this._expanded)) return;
		for (const block of this.message.content) {
			if (block.type !== "image" || !block.data || !block.mimeType) continue;
			const spacer = new Spacer(1);
			const image = new Image(
				block.data,
				block.mimeType,
				{ fallbackColor: (text: string) => theme.fg("customMessageText", text) },
				{ maxWidthCells: this.imageWidthCells },
			);
			ensureImageEncoders(() => this.invalidate());
			this.attachmentChildren.push(spacer, image);
			this.addChild(spacer);
			this.addChild(image);
		}
	}
}
