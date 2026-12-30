import type { InputContent } from "@earendil-works/pi-ai";
import {
	Box,
	CHILD_LAYOUT,
	type ChildLayoutNode,
	type Component,
	Container,
	getCapabilities,
	Image,
	MouseRegion,
	Spacer,
	Text,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { ToolDefinition, ToolRenderContext, ToolRenderers } from "../../../core/extensions/types.ts";

/** What this component needs from a tool: how to draw it, without executing it. */
export type { ToolRenderers };

import { theme } from "../../../core/theme/theme.ts";
import {
	disposeToolTimer,
	formatExpandMoreHint,
	formatToolCallWithArgs,
	getTextOutput as getRenderedTextOutput,
	type ToolOutputBlock,
} from "../../../core/tools/render-utils.ts";
import { editRenderers } from "../../../core/tools/renderers/edit.ts";
import { VisualLinePreview } from "../../../core/tools/visual-line-preview.ts";
import { ensureImageEncoders } from "../../../utils/image-convert.ts";
import { CompactPreview } from "./compact-preview.ts";
import { disposeComponent } from "./dispose-component.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

const FALLBACK_PREVIEW_LINES = 10;

export interface ToolExecutionOptions {
	compactView?: boolean;
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
	expanded?: boolean;
	/** Historical rows receive their complete result before the first frame. */
	deferDisplay?: boolean;
}

export class ToolExecutionComponent extends Container {
	private contentBox: Box;
	private selfRenderContainer: Container;
	private selfRenderHeight = 0;
	private selfChildLayout?: ChildLayoutNode;
	// Self-rendered output for the content lines it was built from, so an unchanged tool returns the same array.
	private selfLines?: { source: readonly string[]; lines: readonly string[] };
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private rendererState: any = {};
	private imageComponents: Image[] = [];
	/** Retained across compact-view collapse/re-expand so Kitty image IDs and encoded PNGs stay cached. */
	private retainedImages: Array<{ data: string; mimeType: string; widthCells: number; component: Image }> = [];
	private imageSpacers: Spacer[] = [];
	private toolName: string;
	private toolCallId: string;
	private args: any;
	private expanded = false;
	private compactView: boolean;
	private readonly compactPreview = new CompactPreview();
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	/** Partial arguments and invalidations can both wait for the next visible render. */
	private displayPending = false;
	private result?: {
		content: ToolOutputBlock[];
		isError: boolean;
		details?: any;
		durationMs?: number;
	};

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.expanded = options.expanded ?? false;
		this.compactView = options.compactView ?? false;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.ui = ui;
		this.cwd = cwd;

		this.addChild(new Spacer(1));

		// Always create both shell variants. contentBox is used for default renderer-based composition.
		// selfRenderContainer is used when the tool renders its own framing.
		// A tool without a definition, such as a saved call of a tool that is no longer registered,
		// is drawn like a definition without renderers: the fallback call header and result preview.
		this.contentBox = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.selfRenderContainer = new Container();

		// The painted padding belongs to the card, but the spacer above it does not.
		this.addChild(this.isSelfRenderShell() ? this.selfRenderContainer : this.createToggleRegion(this.contentBox));

		if (options.deferDisplay) this.displayPending = true;
		else this.updateDisplay();
	}

	private isSelfRenderShell(): boolean {
		return this.toolDefinition?.renderShell === "self";
	}

	willRenderInlineImages(): boolean {
		return this.showImages && (!this.compactView || this.expanded) && getCapabilities().images !== null;
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
			keyText,
			keyHint,
		};
	}

	private createCallFallback(): Component {
		return new Text(
			formatToolCallWithArgs(this.toolName, this.args, theme, { expanded: this.expanded, keyHint }),
			0,
			0,
		);
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}

		const text = output
			.split("\n")
			.map((line) => theme.fg("toolOutput", line))
			.join("\n");
		if (this.expanded) {
			return new Text(text, 0, 0);
		}
		// Limit wrapped rows, not text lines: one long line can wrap over the whole screen.
		return new VisualLinePreview({
			text,
			maxVisualLines: FALLBACK_PREVIEW_LINES,
			keep: "start",
			formatHint: (hidden) => formatExpandMoreHint(theme, `${hidden} more lines`, keyHint),
		});
	}

	private createToggleRegion(component: Component): MouseRegion {
		return new MouseRegion(component, (event) => {
			if ((!this.result && !this.compactView) || event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
	}

	/**
	 * Show new partial arguments. Applied at the next render, so a call streaming many argument deltas between two
	 * frames runs its renderer once per frame, not once per delta (#9265).
	 */
	updateArgs(args: any): void {
		this.args = args;
		this.displayPending = true;
		this.ui.requestRender();
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(
		result: {
			content: ToolOutputBlock[];
			details?: any;
			isError: boolean;
			/** Execution time of a final result. */
			durationMs?: number;
		},
		isPartial = false,
	): void {
		this.result = result;
		this.isPartial = isPartial;
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		// The built-in edit shows the full diff in both states. A custom renderer, fallback or compact
		// preview can still change on expansion, even for a tool named "edit".
		if (
			!this.isPartial &&
			!this.compactView &&
			!this.displayPending &&
			this.callRendererComponent &&
			this.resultRendererComponent &&
			this.toolDefinition?.renderCall === editRenderers.renderCall &&
			this.toolDefinition?.renderResult === editRenderers.renderResult
		) {
			return;
		}
		this.updateDisplay();
	}

	getActivityStatus(): "running" | "error" | "complete" {
		return this.isPartial ? "running" : this.result?.isError ? "error" : "complete";
	}

	setCompactView(compactView: boolean): void {
		if (this.compactView === compactView) return;
		this.compactView = compactView;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	/** Stop any live renderer timers or disposers owned by this tool row. */
	dispose(): void {
		this.isPartial = false;
		disposeToolTimer(this.rendererState);
		disposeComponent(this.callRendererComponent);
		if (this.resultRendererComponent !== this.callRendererComponent) disposeComponent(this.resultRendererComponent);
		this.callRendererComponent = undefined;
		this.resultRendererComponent = undefined;
	}

	override invalidate(): void {
		super.invalidate();
		if (this.imageComponents.length === 0) {
			for (const entry of this.retainedImages) entry.component.invalidate();
		}
		// Invalidate image and child caches now, but don't run renderers for hidden history.
		this.displayPending = true;
	}

	override render(width: number): readonly string[] {
		if (this.displayPending) this.updateDisplay();

		if (this.compactView && !this.expanded) {
			// Keep native child layouts live for inner card clicks and asynchronous renderers.
			const source = super.render(width);
			const self = this.isSelfRenderShell();
			const paddingX = self ? 0 : this.outputPad;
			const container = self ? this.selfRenderContainer : this.contentBox;
			const resultStart = this.result
				? 1 + (self ? 0 : 1) + (container.children[0]?.render(Math.max(1, width - paddingX * 2)).length ?? 0)
				: 0;
			return this.compactPreview.render(source, width, resultStart);
		}

		if (this.isSelfRenderShell()) {
			const contentLines = this.selfRenderContainer.render(width);
			this.selfRenderHeight = contentLines.length;
			const layoutChildren: Component[] = [this.selfRenderContainer];
			const heights = [contentLines.length];
			if (contentLines.length === 0 && this.imageComponents.length === 0) {
				this.selfChildLayout = { paddingTop: 0, children: layoutChildren, heights };
				this.selfLines = undefined;
				return [];
			}
			if (this.imageComponents.length === 0 && this.selfLines?.source === contentLines) return this.selfLines.lines;

			const lines: string[] = [];
			if (contentLines.length > 0) {
				lines.push("");
				// Append in a loop: spreading hundreds of thousands of wrapped lines exceeds V8's argument limit.
				for (const line of contentLines) lines.push(line);
			}
			for (let i = 0; i < this.imageComponents.length; i++) {
				const spacer = this.imageSpacers[i];
				if (spacer) {
					const spacerLines = spacer.render(width);
					lines.push(...spacerLines);
					layoutChildren.push(spacer);
					heights.push(spacerLines.length);
				}
				const imageComponent = this.imageComponents[i];
				if (imageComponent) {
					const imageLines = imageComponent.render(width);
					lines.push(...imageLines);
					layoutChildren.push(imageComponent);
					heights.push(imageLines.length);
				}
			}
			this.selfChildLayout = { paddingTop: contentLines.length > 0 ? 1 : 0, children: layoutChildren, heights };
			// Image lines depend on the image components, not on contentLines, so they are not kept.
			this.selfLines = this.imageComponents.length === 0 ? { source: contentLines, lines } : undefined;
			return lines;
		}

		return super.render(width);
	}

	override [CHILD_LAYOUT](): ChildLayoutNode | undefined {
		if (this.isSelfRenderShell() && (!this.compactView || this.expanded)) return this.selfChildLayout;
		return super[CHILD_LAYOUT]();
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (this.compactView && !this.expanded) {
			const native = this.compactPreview.toNative(event);
			return native && super.handleMouse(native);
		}
		if (!this.isSelfRenderShell()) return super.handleMouse(event);
		if (event.y <= 0 || event.y > this.selfRenderHeight) return undefined;
		return this.selfRenderContainer.handleMouse({
			...event,
			y: event.y - 1,
			height: this.selfRenderHeight,
		});
	}

	private updateDisplay(): void {
		this.compactPreview.reset();
		this.displayPending = false;
		const bgFn = this.isPartial
			? (text: string) => theme.bg("toolPendingBg", text)
			: this.result?.isError
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		const selfRender = this.isSelfRenderShell();
		if (!selfRender) {
			this.contentBox.setBgFn(bgFn);
			this.contentBox.setPaddingX(this.outputPad);
		}
		const renderContainer = selfRender ? this.selfRenderContainer : this.contentBox;
		renderContainer.clear();
		const addRenderer = (component: Component) =>
			renderContainer.addChild(selfRender ? this.createToggleRegion(component) : component);

		const previousCall = this.callRendererComponent;
		const previousResult = this.resultRendererComponent;
		this.callRendererComponent = undefined;
		this.resultRendererComponent = undefined;
		const callRenderer = this.toolDefinition?.renderCall;
		if (!callRenderer) {
			addRenderer(this.createCallFallback());
		} else {
			try {
				const component = callRenderer(this.args, theme, this.getRenderContext(previousCall));
				this.callRendererComponent = component;
				addRenderer(component);
			} catch {
				this.callRendererComponent = undefined;
				addRenderer(this.createCallFallback());
			}
		}

		if (this.result) {
			const resultRenderer = this.toolDefinition?.renderResult;
			if (!resultRenderer) {
				const component = this.createResultFallback();
				if (component) {
					addRenderer(component);
				}
			} else {
				try {
					const component = resultRenderer(
						{ content: this.result.content as InputContent[], details: this.result.details },
						{ expanded: this.expanded, isPartial: this.isPartial },
						theme,
						this.getRenderContext(previousResult),
					);
					this.resultRendererComponent = component;
					addRenderer(component);
				} catch {
					this.resultRendererComponent = undefined;
					const component = this.createResultFallback();
					if (component) {
						addRenderer(component);
					}
				}
			}
		}

		if (previousCall !== this.callRendererComponent && previousCall !== this.resultRendererComponent) {
			disposeComponent(previousCall);
		}
		if (
			previousResult !== previousCall &&
			previousResult !== this.callRendererComponent &&
			previousResult !== this.resultRendererComponent
		) {
			disposeComponent(previousResult);
		}

		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		const imageBlocks = this.result?.content.filter((c) => c.type === "image") ?? [];
		if (!this.showImages || imageBlocks.length === 0) {
			this.retainedImages = [];
		} else if (this.compactView && !this.expanded) {
			const validBlocks = imageBlocks.filter((img) => Boolean(img.data && img.mimeType));
			const retainedMatches =
				this.retainedImages.length === validBlocks.length &&
				validBlocks.every(
					(img, index) =>
						this.retainedImages[index]?.data === img.data &&
						this.retainedImages[index]?.mimeType === img.mimeType,
				);
			if (!retainedMatches) this.retainedImages = [];
		} else if (this.willRenderInlineImages()) {
			const previousRetained = this.retainedImages;
			const nextRetained: Array<{ data: string; mimeType: string; widthCells: number; component: Image }> = [];
			for (const img of imageBlocks) {
				if (img.data && img.mimeType) {
					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const index = nextRetained.length;
					const previous = previousRetained[index];
					const imageComponent =
						previous?.data === img.data &&
						previous.mimeType === img.mimeType &&
						previous.widthCells === this.imageWidthCells
							? previous.component
							: new Image(
									img.data,
									img.mimeType,
									{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
									{ maxWidthCells: this.imageWidthCells },
								);
					ensureImageEncoders(() => {
						this.invalidate();
						this.ui.requestRender();
					});
					this.imageComponents.push(imageComponent);
					nextRetained.push({
						data: img.data,
						mimeType: img.mimeType,
						widthCells: this.imageWidthCells,
						component: imageComponent,
					});
					this.addChild(imageComponent);
				}
			}
			this.retainedImages = nextRetained;
		} else {
			this.retainedImages = [];
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages && (!this.compactView || this.expanded));
	}
}
