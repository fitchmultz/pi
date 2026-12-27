import {
	Box,
	CHILD_LAYOUT,
	type ChildLayoutNode,
	type ChildLines,
	type Component,
	Container,
	isDeferredScrollLayout,
	isImageLine,
	MouseRegion,
	RENDERED_CHILD_LINES,
	Spacer,
	Text,
	type TuiMouseEvent,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { CompactView } from "../../../core/settings-manager.ts";
import { theme } from "../../../core/theme/theme.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { BashExecutionComponent } from "./bash-execution.ts";
import { BranchSummaryMessageComponent } from "./branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "./compaction-summary-message.ts";
import { CustomEntryComponent } from "./custom-entry.ts";
import { CustomMessageComponent } from "./custom-message.ts";
import { ToolExecutionComponent } from "./tool-execution.ts";

class Activity extends Container {
	readonly content = new Container();
	private expanded = false;
	private headingWidth?: number;
	private updates = 0;
	private readonly calls: (ToolExecutionComponent | BashExecutionComponent)[] = [];
	private readonly statuses: ReturnType<BashExecutionComponent["getActivityStatus"]>[] = [];
	private readonly heading = new Text("", 0, 0);
	private readonly toggle: MouseRegion;

	constructor(expanded: boolean, onExpand?: () => void) {
		super();
		this.toggle = new MouseRegion(this.heading, (event) => {
			if (event.type !== "click" || event.button !== "left") {
				return;
			}
			if (!this.expanded) {
				onExpand?.();
			}
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
		this.setExpanded(expanded);
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.children = expanded ? [this.toggle, this.content] : [this.toggle];
		this.headingWidth = undefined;
	}

	invalidateHeading(): void {
		this.headingWidth = undefined;
	}

	rebuild(): void {
		this.content.clear();
		this.calls.length = 0;
		this.statuses.length = 0;
		this.updates = 0;
		this.headingWidth = undefined;
	}

	append(spacers: Component[], child: Component): void {
		this.content.children.push(...spacers, child);
		if (child instanceof ToolExecutionComponent || child instanceof BashExecutionComponent) {
			this.calls.push(child);
		} else {
			this.updates++;
		}
	}

	override render(width: number): readonly string[] {
		// Status can change without a membership change, even when the activity is collapsed.
		for (let i = 0; i < this.calls.length; i++) {
			const status = this.calls[i].getActivityStatus();
			if (this.statuses[i] !== status) {
				this.statuses[i] = status;
				this.headingWidth = undefined;
			}
		}
		if (this.headingWidth === width) {
			return super.render(width);
		}
		this.headingWidth = width;
		this.updateHeading(width);
		return super.render(width);
	}

	private updateHeading(width: number): void {
		const calls = this.calls.length;
		const updates = this.updates;
		const { running, failed, cancelled } = this.countStatuses();
		const counts = [
			calls > 0 ? `${calls} call${calls === 1 ? "" : "s"}` : "",
			updates > 0 ? `${updates} update${updates === 1 ? "" : "s"}` : "",
			running > 0 ? `${running} running` : "",
			failed > 0 ? theme.fg("error", `${failed} failed`) : "",
			cancelled > 0 ? theme.fg("warning", `${cancelled} cancelled`) : "",
		].filter(Boolean);
		this.heading.setText(
			truncateToWidth(theme.fg("muted", `${this.expanded ? "▾" : "▸"} Activity · ${counts.join(" · ")}`), width),
		);
	}

	private countStatuses() {
		let running = 0;
		let failed = 0;
		let cancelled = 0;
		for (const status of this.statuses) {
			if (status === "running") {
				running++;
			}
			if (status === "error") {
				failed++;
			}
			if (status === "cancelled") {
				cancelled++;
			}
		}
		return { running, failed, cancelled };
	}
}

/** Keep terminal protocol handling inside Box's row cache, including while the last row streams. */
class ChatPresentation extends Box {
	static padding(width: number): number {
		return width > 4 ? 1 : 0;
	}

	protected override renderPaddedLine(line: string, width: number, cells?: number): string {
		// Image continuation rows must stay empty for offscreen anchor recovery.
		if (/^ *$/.test(line)) {
			return "";
		}
		// Prompt navigation and fullscreen filtering require semantic markers at byte zero.
		const padded =
			ChatPresentation.padding(width) > 0 ? line.replace(/^ ((?:\x1b\]133;[ABC](?:\x07|\x1b\\))+)/, "$1 ") : line;
		// Printing padding after image placement can wrap or overwrite the image's cells.
		return isImageLine(padded) ? padded.replace(/ +$/, "") : super.renderPaddedLine(padded, width, cells);
	}
}

/** Group presentation only: transcript children stay available for insertion and live updates. */
export class ChatContainer extends Container {
	/** Called only when opening an Activity by clicking its heading. */
	onActivityExpand?: () => void;
	/** Backfill sparse history during its first fullscreen layout, before the viewport is painted. */
	fillFirstPage?: (rows: number) => boolean;
	/** Only fullscreen, following the tail without an active selection or search. */
	reflowHeight?: () => number | undefined;
	private renderedWidth?: number;
	private projected: Component[] = [];
	private groupInputs: (Component | undefined)[] = [];
	private start = 0;
	private compactView: CompactView = false;
	private expanded = false;
	private readonly activity = new WeakSet<Component>();
	private groups = new Map<Component, Activity>();
	// iTerm extends colored edge cells into terminal margins and window chrome.
	private readonly presentation = new ChatPresentation(1, 0);
	private presentationPadding = 1;

	addActivity(component: Component): void {
		this.activity.add(component);
		this.addChild(component);
	}

	setCompactView(compactView: CompactView): void {
		if (this.compactView !== compactView) {
			this.groupInputs = [];
		}
		this.compactView = compactView;
		this.setExpanded(this.expanded);
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const group of this.groups.values()) {
			group.setExpanded(expanded || this.compactView === "hybrid");
		}
	}

	override clear(): void {
		super.clear();
		this.fillFirstPage = undefined;
		this.groups.clear();
		this.projected = [];
		this.groupInputs = [];
		this.start = 0;
		this.presentation.clear();
	}

	override invalidate(): void {
		super.invalidate();
		this.renderedWidth = undefined;
		// Groups aren't in the source tree. Repaint their themed headings without invalidating content twice.
		for (const group of this.groups.values()) {
			group.invalidateHeading();
		}
	}

	get hasDeferredRows(): boolean {
		return this.start > 0;
	}

	/** Caller uses the same anchored prepend as for older, not-yet-mounted session entries. */
	showOlderRows(count: number): void {
		this.start = Math.max(0, this.start - count);
		this.presentation.children = this.start > 0 ? this.projected.slice(this.start) : this.projected;
	}

	/** A short or collapsed tail can leave older turns visible even while following the end. */
	hasRowsAfter(component: Component, minimum: number): boolean {
		const layout = this.presentation[CHILD_LAYOUT]();
		if (!layout) {
			return false;
		}
		const contains = (child: Component) =>
			child === component || (child instanceof Activity && child.content.children.includes(component));
		let rows = 0;
		for (let i = layout.children.length - 1; i >= 0; i--) {
			const child = layout.children[i];
			if (contains(child)) {
				return rows >= minimum;
			}
			rows += layout.heights[i];
		}
		// A summary above the reflow window has the entire measured suffix after it.
		if (this.start > 0 && rows >= minimum) {
			for (let i = 0; i < this.start; i++) {
				const child = this.projected[i];
				if (contains(child)) {
					return true;
				}
			}
		}
		return false;
	}

	/** Keep retained groups' expansion state. Inactive groups won't be rebuilt on the next render. */
	removeTranscriptRange(start: number, count: number): void {
		const removed = this.children.splice(start, count);
		if (this.compactView !== false) {
			const discarded = new Set(removed);
			for (const child of removed) {
				const group = this.groups.get(child);
				if (!group) {
					continue;
				}
				this.groups.delete(child);
				// A summary can share the last group with a tool or update before the cutoff.
				const next = group.content.children.find((row) => !(row instanceof Spacer) && !discarded.has(row));
				if (next) {
					group.content.clear();
					this.groups.set(next, group);
				}
			}
		} else {
			this.groups.clear();
		}
		this.presentation.clear();
	}

	override render(width: number): readonly string[] {
		let lines = this.renderChat(width);
		if (this.fillFirstPage && isDeferredScrollLayout()) {
			const fill = this.fillFirstPage;
			this.fillFirstPage = undefined;
			// Collapsed activity can stay one row however many older pages we mount.
			if (fill(lines.length)) {
				lines = this.renderChat(width);
			}
		}
		return lines;
	}

	private renderChat(width: number): readonly string[] {
		// Leave Markdown its minimum usable width instead of adding over-wide gutters.
		const padding = ChatPresentation.padding(width);
		if (padding !== this.presentationPadding) {
			this.presentation.setPaddingX(padding);
			this.presentationPadding = padding;
		}
		// Compare identities, not just length: retry, hydration and diagnostics splice the source array.
		// An assistant's first visible delta can also move it into the presentation without a splice.
		const visible = (child: Component) =>
			this.compactView !== false && child instanceof AssistantMessageComponent && child.isEmpty()
				? undefined
				: child;
		if (
			this.children.length !== this.groupInputs.length ||
			this.children.some((child, i) => this.groupInputs[i] !== visible(child))
		) {
			const first = this.start > 0 ? this.projected[this.start] : undefined;
			this.groupInputs = this.children.map(visible);
			this.projected = this.compactView !== false ? this.groupActivity() : [...this.children];
			this.start = first ? Math.max(0, this.projected.indexOf(first)) : 0;
			this.presentation.children = this.start > 0 ? this.projected.slice(this.start) : this.projected;
		}
		if (isDeferredScrollLayout() && this.renderedWidth !== width) {
			this.deferOlderRows();
		}
		this.renderedWidth = width;
		return this.presentation.render(width);
	}

	private deferOlderRows(): void {
		const height = this.reflowHeight?.();
		const previous = this.presentation[CHILD_LAYOUT]();
		// Use measured child boundaries, never a cut through a wrapped paragraph or an image.
		// Render a second screen for upward scrolling. The new width may yield fewer rows.
		if (
			height !== undefined &&
			height !== 0 &&
			previous &&
			previous.children.length === this.presentation.children.length &&
			previous.children.every((child, i) => child === this.presentation.children[i])
		) {
			let rows = 0;
			let i = previous.children.length;
			while (i > 0 && rows < height * 2) {
				rows += previous.heights[--i];
			}
			if (i > 0) {
				this.start += i;
				this.presentation.children = this.projected.slice(this.start);
			}
		}
	}

	private isActivity(child: Component): boolean {
		return (
			this.activity.has(child) ||
			child instanceof ToolExecutionComponent ||
			child instanceof BashExecutionComponent ||
			child instanceof CustomMessageComponent ||
			child instanceof CustomEntryComponent ||
			child instanceof BranchSummaryMessageComponent ||
			child instanceof CompactionSummaryMessageComponent
		);
	}

	private groupActivity(): Component[] {
		const children: Component[] = [];
		const groups = new Map<Component, Activity>();
		let group: Activity | undefined;
		let spacers: Component[] = [];
		for (const child of this.groupInputs) {
			if (!child) {
				continue;
			}
			if (child instanceof Spacer) {
				spacers.push(child);
				continue;
			}
			if (this.isActivity(child)) {
				if (!group) {
					group =
						this.groups.get(child) ??
						new Activity(this.expanded || this.compactView === "hybrid", this.onActivityExpand);
					group.rebuild();
					groups.set(child, group);
					children.push(group);
				}
				group.append(spacers, child);
			} else {
				group = undefined;
				children.push(...spacers, child);
			}
			spacers = [];
		}
		children.push(...spacers);
		this.groups = groups;
		return children;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		return this.presentation.handleMouse(event);
	}

	override [CHILD_LAYOUT](): ChildLayoutNode | undefined {
		return this.presentation[CHILD_LAYOUT]();
	}

	override [RENDERED_CHILD_LINES](): ChildLines | undefined {
		return this.presentation[RENDERED_CHILD_LINES]();
	}
}
