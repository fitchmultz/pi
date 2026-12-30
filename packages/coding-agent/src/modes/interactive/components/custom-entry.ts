import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { Box, Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { EntryRenderer } from "../../../core/extensions/types.ts";
import type { CustomEntry } from "../../../core/session-manager.ts";
import { theme } from "../../../core/theme/theme.ts";
import { CompactPreview, handledMouseTarget } from "./compact-preview.ts";
import { disposeComponent } from "./dispose-component.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

/**
 * Component that renders a custom session entry from extensions.
 * The host owns transcript spacing; renderer output should provide only its content.
 */
export class CustomEntryComponent extends Container {
	private entry: CustomEntry<unknown>;
	private renderer: EntryRenderer;
	private customComponent?: Component;
	private _expanded = false;
	private compactView: boolean;
	private readonly compactPreview = new CompactPreview();
	private outputPad: number;

	constructor(entry: CustomEntry<unknown>, renderer: EntryRenderer, outputPad = 1, compactView = false) {
		super();
		this.entry = entry;
		this.compactView = compactView;
		this.renderer = renderer;
		this.outputPad = outputPad;
		this.rebuild();
	}

	hasContent(): boolean {
		return this.customComponent !== undefined;
	}

	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			this.rebuild();
		}
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.rebuild();
	}

	override invalidate(): void {
		super.invalidate();
		this.rebuild();
	}

	setCompactView(compactView: boolean): void {
		this.compactView = compactView;
	}

	/** Compact view shows an unexpanded entry as its two-row preview, whatever its renderer returns. */
	override render(width: number): readonly string[] {
		const lines = super.render(width);
		return this.compactView && !this._expanded ? this.compactPreview.render(lines, width) : lines;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const native = this.compactView && !this._expanded ? this.compactPreview.toNative(event) : event;
		const result = native && super.handleMouse(native);
		if (result || !this.compactView || event.type !== "click" || event.button !== "left") return result;
		this.setExpanded(!this._expanded);
		return handledMouseTarget(this, event);
	}

	dispose(): void {
		disposeComponent(this.customComponent);
		this.customComponent = undefined;
	}

	private rebuild(): void {
		let component: Component | undefined;
		try {
			component = this.renderer(this.entry, { expanded: this._expanded, keyText, keyHint }, theme);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const box = new Box(this.outputPad, 1, (text) => theme.bg("customMessageBg", text));
			box.addChild(new Text(theme.fg("error", `[${this.entry.customType}] renderer failed: ${message}`), 0, 0));
			component = box;
		}

		if (this.customComponent !== component) disposeComponent(this.customComponent);
		this.compactPreview.reset();
		this.clear();
		this.customComponent = component;
		if (!component) return;
		this.addChild(new Spacer(1));
		this.addChild(component);
	}
}
