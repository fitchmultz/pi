/**
 * Test that BashExecutionComponent's collapsed output respects the render-time width,
 * not a stale captured width. Regression test for #2569.
 */
import { setKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import * as truncation from "../src/core/tools/truncate.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";

describe("BashExecutionComponent width handling (#2569)", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("collapsed preview lines respect render-time width, not construction-time width", () => {
		const wideWidth = 200;
		const narrowWidth = 80;

		const component = new BashExecutionComponent("pwd", new TuiMainScreen(new VirtualTerminal(wideWidth)));

		// Add output with long lines that will wrap differently at different widths
		const longLine = "x".repeat(150);
		component.appendOutput(`${longLine}\n${longLine}\n`);

		// Complete the command so it enters collapsed mode
		component.setComplete(0, false);

		// Render at the narrow width (simulating a resize or split pane)
		const lines = component.render(narrowWidth);

		// Every rendered line must fit within the narrow width
		for (let i = 0; i < lines.length; i++) {
			const w = visibleWidth(lines[i]);
			expect(w, `Line ${i} visibleWidth=${w} > ${narrowWidth}`).toBeLessThanOrEqual(narrowWidth);
		}
	});

	it("re-computes lines when width changes between renders", () => {
		const component = new BashExecutionComponent("echo hello", new TuiMainScreen(new VirtualTerminal(200)));

		const longLine = "abcdefghij".repeat(20); // 200 chars
		component.appendOutput(`${longLine}\n`);
		component.setComplete(0, false);

		// First render at width 200
		const lines200 = component.render(200);
		for (const line of lines200) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(200);
		}

		// Second render at width 60 (split pane scenario)
		const lines60 = component.render(60);
		for (let i = 0; i < lines60.length; i++) {
			const w = visibleWidth(lines60[i]);
			expect(w, `Line ${i} visibleWidth=${w} > 60`).toBeLessThanOrEqual(60);
		}
	});
});

describe("BashExecutionComponent display tail", () => {
	beforeAll(() => initTheme(undefined, false));

	it.each([
		{
			name: "UTF-8 byte limit and incomplete lines",
			chunks: ["preamble\r\n", "é".repeat(120_000), "😀".repeat(500), "\r\n\n"],
		},
		{ name: "nonblank prefix well before blank suffix", chunks: ["prefix", " ".repeat(110_000), "\n\n"] },
		{ name: "whitespace-only oversized line", chunks: [" ".repeat(110_000), "\n\n"] },
		{ name: "many short lines", chunks: Array.from({ length: 30 }, (_, i) => `chunk-${i}\n`.repeat(500)) },
	])("bounds display work while matching full-output truncation: $name", ({ chunks }) => {
		const ui = new TuiMainScreen(new VirtualTerminal(120));
		const component = new BashExecutionComponent("stream", ui);
		const reference = new BashExecutionComponent("stream", ui);
		const full = chunks.join("").replace(/\r\n?/g, "\n");
		const expected = truncation.truncateTail(full);
		const truncateTail = vi.spyOn(truncation, "truncateTail");
		try {
			for (const chunk of chunks) component.appendOutput(chunk);
			expect(Math.max(...truncateTail.mock.calls.map(([input]) => input.length))).toBeLessThan(full.length);
		} finally {
			truncateTail.mockRestore();
		}
		expect(component.getOutput()).toBe(full);
		reference.appendOutput(expected.content);
		component.setComplete(0, false);
		reference.setComplete(0, false, expected);
		expect(component.render(120)).toEqual(reference.render(120));
		component.setExpanded(true);
		reference.setExpanded(true);
		expect(component.render(120)).toEqual(reference.render(120));
	});

	it("keeps the last nonblank logical line in compact view after a blank display tail", () => {
		const component = new BashExecutionComponent(
			"stream",
			new TuiMainScreen(new VirtualTerminal(120)),
			false,
			1,
			true,
		);
		component.appendOutput("\x1b[32mLast nonblank");
		component.appendOutput(" line\x1b[0m\r\n");
		component.appendOutput("\n".repeat(110_000));
		component.setComplete(0, false);
		expect(component.render(120).join("\n")).toContain("Last nonblank line");
	});
});

// Regression test for https://github.com/earendil-works/pi/issues/12517
describe("BashExecutionComponent cancel hint", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	afterEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	function runningHint(): string | undefined {
		const component = new BashExecutionComponent("sleep 30", new TuiMainScreen(new VirtualTerminal(120)));
		const hint = component.render(120).find((line) => line.includes("Running..."));
		component.setComplete(0, false);
		return hint;
	}

	it("names the interrupt key, which is the key that cancels the command", () => {
		setKeybindings(new KeybindingsManager());

		expect(runningHint()).toContain("Running... (escape to cancel)");
	});

	it("follows a remapped interrupt key", () => {
		setKeybindings(new KeybindingsManager({ "app.interrupt": "ctrl+g" }));

		expect(runningHint()).toContain("Running... (ctrl+g to cancel)");
	});
});
