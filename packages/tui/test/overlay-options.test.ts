import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component, OverlayOptions, TuiBase } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { visibleWidth } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class StaticLines implements Component {
	private readonly lines: string[];
	requestedWidth?: number;

	constructor(lines: string[], requestedWidth?: number) {
		this.lines = lines;
		this.requestedWidth = requestedWidth;
	}

	render(width: number): string[] {
		this.requestedWidth = width;
		return this.lines;
	}

	invalidate(): void {}
}

class CursorTrackingTerminal extends VirtualTerminal {
	cursorVisible = true;

	override hideCursor(): void {
		this.cursorVisible = false;
		super.hideCursor();
	}

	override showCursor(): void {
		this.cursorVisible = true;
		super.showCursor();
	}
}

async function renderAndFlush(tui: TuiBase, terminal: VirtualTerminal): Promise<void> {
	tui.requestRender(true);
	await new Promise<void>((resolve) => process.nextTick(resolve));
	await terminal.waitForRender(tui);
}

async function withOverlayTui(
	run: (tui: TuiMainScreen, terminal: VirtualTerminal) => Promise<void>,
	{ width = 80, height = 24, base }: { width?: number; height?: number; base?: Component } = {},
): Promise<void> {
	const terminal = new VirtualTerminal(width, height);
	const tui = new TuiMainScreen(terminal);
	tui.addChild(base ?? new StaticLines([]));
	tui.start();
	try {
		await run(tui, terminal);
	} finally {
		tui.stop();
	}
}

async function renderOverlay(
	overlayLines: string[],
	options: OverlayOptions,
	config?: { width?: number; height?: number; base?: Component },
): Promise<{ viewport: string[]; requestedWidth?: number }> {
	const overlay = new StaticLines(overlayLines);
	let viewport: string[] = [];
	await withOverlayTui(async (tui, terminal) => {
		tui.showOverlay(overlay, options);
		await renderAndFlush(tui, terminal);
		viewport = terminal.getViewport();
	}, config);
	return { viewport, requestedWidth: overlay.requestedWidth };
}

describe("TUI overlay options", () => {
	describe("width overflow protection", () => {
		it("should truncate overlay lines that exceed declared width", async () => {
			const { viewport } = await renderOverlay(["X".repeat(100)], { anchor: "top-left", width: 20 });
			for (const line of viewport) {
				assert.ok(visibleWidth(line) <= 80, `Line exceeded terminal width: ${line}`);
			}
			assert.strictEqual(viewport[0]?.trimEnd(), "X".repeat(20));
		});

		it("should handle overlay with complex ANSI sequences without overflowing", async () => {
			const complexLine =
				"\x1b[48;2;40;50;40m \x1b[38;2;128;128;128mSome styled content\x1b[39m\x1b[49m" +
				"\x1b]8;;http://example.com\x07link\x1b]8;;\x07" +
				" more content ".repeat(10);
			const { viewport } = await renderOverlay([complexLine, complexLine, complexLine], { width: 60 });
			for (const line of viewport) {
				assert.ok(visibleWidth(line) <= 80);
			}
			assert.ok(viewport.some((line) => line.includes("Some styled content")));
		});

		it("should handle overlay composited on styled base content", async () => {
			const base: Component = {
				render: (width) => {
					const styledLine = `\x1b[1m\x1b[38;2;255;0;0m${"X".repeat(width)}\x1b[0m`;
					return [styledLine, styledLine, styledLine];
				},
				invalidate: () => {},
			};
			const { viewport } = await renderOverlay(["OVERLAY"], { width: 20, anchor: "center" }, { base });
			assert.ok(
				viewport.some((line) => line.includes("OVERLAY")),
				"Overlay should be visible",
			);
		});

		it("should handle wide characters at overlay boundary", async () => {
			const { viewport } = await renderOverlay(["中文日本語한글テスト漢字"], { anchor: "top-left", width: 15 });
			for (const line of viewport) {
				assert.ok(visibleWidth(line) <= 80);
			}
			const firstLine = viewport[0]?.trimEnd() ?? "";
			assert.ok(firstLine.startsWith("中文日本語한글"), `Expected wide chars in overlay, got: ${firstLine}`);
			assert.ok(visibleWidth(firstLine) <= 15, `Overlay exceeded declared width 15: ${firstLine}`);
		});

		it("should handle overlay positioned at terminal edge", async () => {
			const { viewport } = await renderOverlay(["X".repeat(50)], { row: 0, col: 60, width: 20 });
			for (const line of viewport) {
				assert.ok(visibleWidth(line) <= 80);
			}
			assert.strictEqual(viewport[0]?.slice(60).trimEnd(), "X".repeat(20));
		});

		it("should handle overlay on base content with OSC sequences", async () => {
			const base: Component = {
				render: (width) => {
					const link = "\x1b]8;;file:///path/to/file.ts\x07file.ts\x1b]8;;\x07";
					const line = `See ${link} for details ${"X".repeat(width - 30)}`;
					return [line, line, line];
				},
				invalidate: () => {},
			};
			const { viewport } = await renderOverlay(["OVERLAY-TEXT"], { anchor: "center", width: 20 }, { base });
			assert.ok(
				viewport.some((line) => line.includes("OVERLAY-TEXT")),
				"Overlay should render over OSC 8 base",
			);
		});
	});

	describe("width percentage", () => {
		for (const [label, options, expectedWidth] of [
			["renders overlay at percentage of terminal width", { width: "50%" }, 50],
			["respects minWidth when percentage is smaller", { width: "10%", minWidth: 30 }, 30],
		] as const) {
			it(label, async () => {
				const { requestedWidth } = await renderOverlay(["test"], options, { width: 100 });
				assert.strictEqual(requestedWidth, expectedWidth);
			});
		}
	});

	describe("positioning (anchors, margins, offsets, percentages, absolute)", () => {
		it("positions overlays at anchors and applies margins, offsets, and absolute overrides", async () => {
			const cases: Array<{
				name: string;
				label: string;
				options: OverlayOptions;
				row: number;
				checkCol: (col: number, line: string) => void;
			}> = [
				{
					name: "top-left anchor",
					label: "TOP-LEFT",
					options: { anchor: "top-left", width: 10 },
					row: 0,
					checkCol: (col) => assert.strictEqual(col, 0),
				},
				{
					name: "bottom-right anchor",
					label: "BTM-RIGHT",
					options: { anchor: "bottom-right", width: 10 },
					row: 23,
					checkCol: (_col, line) => assert.ok(line.trimEnd().endsWith("BTM-RIGHT")),
				},
				{
					name: "top-center anchor",
					label: "CENTERED",
					options: { anchor: "top-center", width: 10 },
					row: 0,
					checkCol: (col) => assert.ok(col >= 30 && col <= 40, `Expected centered, got col ${col}`),
				},
				{
					name: "clamps negative margins to zero",
					label: "NEG-MARGIN",
					options: { anchor: "top-left", width: 12, margin: { top: -5, left: -10, right: 0, bottom: 0 } },
					row: 0,
					checkCol: (col) => assert.strictEqual(col, 0),
				},
				{
					name: "numeric margin",
					label: "MARGIN",
					options: { anchor: "top-left", width: 10, margin: 5 },
					row: 5,
					checkCol: (col) => assert.strictEqual(col, 5),
				},
				{
					name: "object margin",
					label: "MARGIN",
					options: { anchor: "top-left", width: 10, margin: { top: 2, left: 3, right: 0, bottom: 0 } },
					row: 2,
					checkCol: (col) => assert.strictEqual(col, 3),
				},
				{
					name: "offsetX and offsetY from anchor",
					label: "OFFSET",
					options: { anchor: "top-left", width: 10, offsetX: 10, offsetY: 5 },
					row: 5,
					checkCol: (col) => assert.strictEqual(col, 10),
				},
				{
					name: "rowPercent 0%",
					label: "TOP",
					options: { width: 10, row: "0%" },
					row: 0,
					checkCol: (col) => assert.ok(col >= 0),
				},
				{
					name: "rowPercent 100%",
					label: "BOTTOM",
					options: { width: 10, row: "100%" },
					row: 23,
					checkCol: (col) => assert.ok(col >= 0),
				},
				{
					name: "absolute row/col override anchor",
					label: "ABSOLUTE",
					options: { anchor: "bottom-right", row: 3, col: 5, width: 10 },
					row: 3,
					checkCol: (col) => assert.strictEqual(col, 5),
				},
			];

			for (const testCase of cases) {
				const { viewport } = await renderOverlay([testCase.label], testCase.options);
				const line = viewport[testCase.row] ?? "";
				const col = line.indexOf(testCase.label);
				assert.ok(col >= 0, `${testCase.name}: expected ${testCase.label} on row ${testCase.row}, got: ${line}`);
				testCase.checkCol(col, line);
			}
		});

		it("positions with 50% rowPercent and colPercent near terminal center", async () => {
			const { viewport } = await renderOverlay(["PCT"], { width: 10, row: "50%", col: "50%" });
			const foundRow = viewport.findIndex((line) => line.includes("PCT"));
			assert.ok(foundRow >= 10 && foundRow <= 13, `Expected centered row, got ${foundRow}`);
		});

		it("renders centered overlay when base content is shorter than terminal height", async () => {
			const { viewport } = await renderOverlay(
				["OVERLAY_TOP", "OVERLAY_MID", "OVERLAY_BOT"],
				{},
				{ base: new StaticLines(["Line 1", "Line 2", "Line 3"]) },
			);
			assert.ok(viewport.some((line) => line.includes("OVERLAY_TOP")));
			assert.ok(viewport.some((line) => line.includes("OVERLAY_MID")));
			assert.ok(viewport.some((line) => line.includes("OVERLAY_BOT")));
		});
	});

	describe("maxHeight", () => {
		it("truncates overlay to fixed maxHeight and percentage maxHeight", async () => {
			const fixed = await renderOverlay(["Line 1", "Line 2", "Line 3", "Line 4", "Line 5"], { maxHeight: 3 });
			const fixedText = fixed.viewport.join("\n");
			assert.ok(fixedText.includes("Line 1") && fixedText.includes("Line 2") && fixedText.includes("Line 3"));
			assert.ok(!fixedText.includes("Line 4") && !fixedText.includes("Line 5"));

			const pct = await renderOverlay(
				["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9", "L10"],
				{ maxHeight: "50%" },
				{ height: 10 },
			);
			const pctText = pct.viewport.join("\n");
			assert.ok(pctText.includes("L1") && pctText.includes("L5"));
			assert.ok(!pctText.includes("L6"));
		});
	});

	describe("stacked overlays", () => {
		it("renders later overlays on top and restores lower overlays on hideOverlay()", async () => {
			await withOverlayTui(async (tui, terminal) => {
				tui.showOverlay(new StaticLines(["FIRST-OVERLAY"]), { anchor: "top-left", width: 20 });
				tui.showOverlay(new StaticLines(["SECOND"]), { anchor: "top-left", width: 10 });
				await renderAndFlush(tui, terminal);
				assert.ok(terminal.getViewport()[0]?.includes("SECOND"));

				tui.hideOverlay();
				await renderAndFlush(tui, terminal);
				assert.ok(terminal.getViewport()[0]?.includes("FIRST-OVERLAY"));
			});
		});

		it("renders non-overlapping overlays independently", async () => {
			await withOverlayTui(async (tui, terminal) => {
				tui.showOverlay(new StaticLines(["TOP-LEFT"]), { anchor: "top-left", width: 15 });
				tui.showOverlay(new StaticLines(["BTM-RIGHT"]), { anchor: "bottom-right", width: 15 });
				await renderAndFlush(tui, terminal);
				const viewport = terminal.getViewport();
				assert.ok(viewport[0]?.includes("TOP-LEFT"));
				assert.ok(viewport[23]?.includes("BTM-RIGHT"));
			});
		});
	});

	// https://github.com/earendil-works/pi/issues/10026
	describe("hiding after stop", () => {
		for (const method of ["hideOverlay", "handle.hide"] as const) {
			it(`${method} leaves the cursor visible`, () => {
				const terminal = new CursorTrackingTerminal(80, 24);
				const tui = new TuiMainScreen(terminal);
				tui.start();
				const handle = tui.showOverlay(new StaticLines(["OVERLAY"]), { nonCapturing: true });
				tui.stop();
				if (method === "hideOverlay") tui.hideOverlay();
				else handle.hide();
				assert.strictEqual(terminal.cursorVisible, true);
			});
		}
	});
});
