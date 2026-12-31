import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component, TuiBase } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class StaticLines implements Component {
	private readonly lines: string[];

	constructor(lines: string[]) {
		this.lines = lines;
	}

	render(): string[] {
		return this.lines;
	}

	invalidate(): void {}
}

async function renderAndFlush(tui: TuiBase, terminal: VirtualTerminal): Promise<void> {
	tui.requestRender(true);
	await new Promise<void>((resolve) => process.nextTick(resolve));
	await terminal.waitForRender(tui);
}

describe("TUI overlay compositing", () => {
	for (const withOverlay of [false, true]) {
		it(
			withOverlay
				? "does not leak styles when overlay slicing drops trailing SGR resets"
				: "does not leak styles when a trailing reset sits beyond the last visible column (no overlay)",
			async () => {
				const width = 20;
				const baseLine = `\x1b[3m${"X".repeat(width)}\x1b[23m`;
				const terminal = new VirtualTerminal(width, 6);
				const tui = new TuiMainScreen(terminal);
				tui.addChild(new StaticLines([baseLine, "INPUT"]));
				if (withOverlay) {
					tui.showOverlay(new StaticLines(["OVR"]), { row: 0, col: 5, width: 3 });
				}
				tui.start();
				try {
					await renderAndFlush(tui, terminal);
					assert.strictEqual(terminal.getCell(1, 0).isItalic(), 0);
				} finally {
					tui.stop();
				}
			},
		);
	}
});
