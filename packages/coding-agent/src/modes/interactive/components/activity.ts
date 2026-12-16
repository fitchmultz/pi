import {
	Box,
	CHILD_LAYOUT,
	type ChildLayoutNode,
	type Component,
	Container,
	isDeferredScrollLayout,
	isImageLine,
	MouseRegion,
	Spacer,
	Text,
	type TuiMouseEvent,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { CompactView } from "../../../core/settings-manager.ts";
import { theme } from "../theme/theme.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { BashExecutionComponent } from "./bash-execution.ts";
import { BranchSummaryMessageComponent } from "./branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "./compaction-summary-message.ts";
import { CustomEntryComponent } from "./custom-entry.ts";
import { CustomMessageComponent } from "./custom-message.ts";
import { ToolExecutionComponent } from "./tool-execution.ts";

class Activity extends Container {
	readonly content = new Container();
	private expanded: boolean;
	private readonly heading = new Text("", 0, 0);
	private readonly toggle = new MouseRegion(this.heading, (event) => {
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.setExpanded(!this.expanded);
		return { handled: true };
	});

	constructor(expanded: boolean) {
		super();
		this.expanded = expanded;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
	}

	override render(width: number): readonly string[] {
		let calls = 0;
		let updates = 0;
		let running = 0;
		let failed = 0;
		let cancelled = 0;
		for (const child of this.content.children) {
			if (child instanceof ToolExecutionComponent || child instanceof BashExecutionComponent) {
				calls++;
				const status = child.getActivityStatus();
				if (status === "running") running++;
				if (status === "error") failed++;
				if (status === "cancelled") cancelled++;
			} else if (!(child instanceof Spacer)) updates++;
		}
		const counts = [
			calls ? `${calls} call${calls === 1 ? "" : "s"}` : "",
			updates ? `${updates} update${updates === 1 ? "" : "s"}` : "",
			running ? `${running} running` : "",
			failed ? theme.fg("error", `${failed} failed`) : "",
			cancelled ? theme.fg("warning", `${cancelled} cancelled`) : "",
		].filter(Boolean);
		this.heading.setText(
			truncateToWidth(theme.fg("muted", `${this.expanded ? "▾" : "▸"} Activity · ${counts.join(" · ")}`), width),
		);
		this.children = this.expanded ? [this.toggle, this.content] : [this.toggle];
		return super.render(width);
	}
}

/** Keep terminal protocol handling inside Box's row cache, including while the last row streams. */
class ChatPresentation extends Box {
	static padding(width: number): number {
		return width > 4 ? 1 : 0;
	}

	protected override renderPaddedLine(line: string, width: number, cells?: number): string {
		// Image continuation rows must stay empty for offscreen anchor recovery.
		if (/^ *$/.test(line)) return "";
		// Prompt navigation and fullscreen filtering require semantic markers at byte zero.
		const padded = ChatPresentation.padding(width)
			? line.replace(/^ ((?:\x1b\]133;[ABC](?:\x07|\x1b\\))+)/, "$1 ")
			: line;
		// Printing padding after image placement can wrap or overwrite the image's cells.
		return isImageLine(padded) ? padded.replace(/ +$/, "") : super.renderPaddedLine(padded, width, cells);
	}
}

/** Group presentation only: transcript children stay available for insertion and live updates. */
export class ChatContainer extends Container {
	/** Backfill sparse history during its first fullscreen layout, before the viewport is painted. */
	fillFirstPage?: (rows: number) => boolean;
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
		this.compactView = compactView;
		this.setExpanded(this.expanded);
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const group of this.groups.values()) group.setExpanded(expanded || this.compactView === "hybrid");
	}

	override clear(): void {
		super.clear();
		this.fillFirstPage = undefined;
		this.groups.clear();
		this.presentation.clear();
	}

	/** A short or collapsed tail can leave older turns visible even while following the end. */
	hasRowsAfter(component: Component, minimum: number): boolean {
		const layout = this.presentation[CHILD_LAYOUT]();
		if (!layout) return false;
		let rows = 0;
		for (let i = layout.children.length - 1; i >= 0; i--) {
			const child = layout.children[i];
			if (child === component || (child instanceof Activity && child.content.children.includes(component))) {
				return rows >= minimum;
			}
			rows += layout.heights[i]!;
		}
		return false;
	}

	/** Keep retained groups' expansion state. Inactive groups won't be rebuilt on the next render. */
	removeTranscriptRange(start: number, count: number): void {
		const removed = this.children.splice(start, count);
		if (this.compactView) {
			const discarded = new Set(removed);
			for (const child of removed) {
				const group = this.groups.get(child);
				if (!group) continue;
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
			if (fill(lines.length)) lines = this.renderChat(width);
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
		if (!this.compactView) {
			this.presentation.children = this.children;
			return this.presentation.render(width);
		}
		const children: Component[] = [];
		const groups = new Map<Component, Activity>();
		let group: Activity | undefined;
		let spacers: Component[] = [];
		for (const child of this.children) {
			if (child instanceof Spacer) {
				spacers.push(child);
				continue;
			}
			if (child instanceof AssistantMessageComponent && child.isEmpty()) continue;
			if (
				this.activity.has(child) ||
				child instanceof ToolExecutionComponent ||
				child instanceof BashExecutionComponent ||
				child instanceof CustomMessageComponent ||
				child instanceof CustomEntryComponent ||
				child instanceof BranchSummaryMessageComponent ||
				child instanceof CompactionSummaryMessageComponent
			) {
				if (!group) {
					group = this.groups.get(child) ?? new Activity(this.expanded || this.compactView === "hybrid");
					group.content.clear();
					groups.set(child, group);
					children.push(group);
				}
				group.content.children.push(...spacers, child);
			} else {
				group = undefined;
				children.push(...spacers, child);
			}
			spacers = [];
		}
		children.push(...spacers);
		// Box checks rendered child lines itself; clear/addChild would defeat its cache.
		this.presentation.children = children;
		this.groups = groups;
		return this.presentation.render(width);
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		return this.presentation.handleMouse(event);
	}

	override [CHILD_LAYOUT](): ChildLayoutNode | undefined {
		return this.presentation[CHILD_LAYOUT]();
	}
}
