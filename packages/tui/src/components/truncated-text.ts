import type { Component } from "../tui.ts";
import { truncateToWidth, visibleWidth } from "../utils.ts";

/**
 * Text component that truncates to fit viewport width
 */
export class TruncatedText implements Component {
	private text: string;
	private paddingX: number;
	private paddingY: number;

	constructor(text: string, paddingX: number = 0, paddingY: number = 0) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number): string[] {
		const safeWidth = Math.max(0, Math.floor(width));
		const paddingY = Math.max(0, Math.floor(this.paddingY));
		const maxPaddingX = Math.max(0, Math.floor((safeWidth - 1) / 2));
		const paddingX = Math.min(Math.max(0, Math.floor(this.paddingX)), maxPaddingX);
		const result: string[] = [];

		// Empty line padded to width
		const emptyLine = " ".repeat(safeWidth);

		// Add vertical padding above
		for (let i = 0; i < paddingY; i++) {
			result.push(emptyLine);
		}

		// Calculate available width after horizontal padding
		const availableWidth = Math.max(0, safeWidth - paddingX * 2);

		// Take only the first line (stop at newline)
		let singleLineText = this.text;
		const newlineIndex = this.text.indexOf("\n");
		if (newlineIndex !== -1) {
			singleLineText = this.text.substring(0, newlineIndex);
		}

		// Truncate text if needed (accounting for ANSI codes)
		const displayText = truncateToWidth(singleLineText, availableWidth);

		// Add horizontal padding
		const leftPadding = " ".repeat(paddingX);
		const rightPadding = " ".repeat(paddingX);
		const lineWithPadding = leftPadding + displayText + rightPadding;

		// Pad line to exactly safeWidth characters
		const lineVisibleWidth = visibleWidth(lineWithPadding);
		const paddingNeeded = Math.max(0, safeWidth - lineVisibleWidth);
		const finalLine = lineWithPadding + " ".repeat(paddingNeeded);

		result.push(finalLine);

		// Add vertical padding below
		for (let i = 0; i < paddingY; i++) {
			result.push(emptyLine);
		}

		return result;
	}
}
