import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Container, Markdown, Text, TuiAltScreen } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import { getMarkdownTheme } from "../src/core/theme/widgets.ts";
import { VisualLinePreview } from "../src/core/tools/visual-line-preview.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { createMermaidMarkdownTransformer } from "../src/modes/interactive/components/mermaid.ts";

describe("source selection in native renderers", () => {
	it("keeps exact visual preview rows and hidden counts when resizing", () => {
		const text = "\x1b[4mfirst\nsecond row\n短い\x1b[0m\n\nlonger-than-the-screen";
		const full = new Text(text, 0, 0);
		for (const keep of ["start", "end"] as const) {
			const preview = new VisualLinePreview({ text, maxVisualLines: 5, keep, formatHint: (n) => `+${n}` });
			for (const width of [32, 9, 5, 32]) {
				const rows = full.render(width);
				const hint = `+${rows.length - 5}`;
				let expected: readonly string[];
				if (rows.length <= 5) {
					expected = rows;
				} else if (keep === "start") {
					expected = [...rows.slice(0, 5), hint];
				} else {
					expected = [hint, ...rows.slice(-5)];
				}
				expect(preview.render(width)).toEqual(expected);
			}
		}
	});

	it("copies a transformed Mermaid diagram as visible text without ANSI source fragments", async () => {
		initTheme("dark");
		const transform = createMermaidMarkdownTransformer({ getMode: () => "streaming", theme });
		const terminal = new VirtualTerminal(40, 10);
		let copied: string | undefined;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied = text;
				return true;
			},
		});
		tui.addChild(
			new Markdown("```mermaid\ngraph LR\nA-->B\n```", 0, 0, getMarkdownTheme(), undefined, {
				transform: (markdown, availableWidth) =>
					transform(markdown, { availableWidth, isStreaming: false, messageType: "assistant" }),
			}),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;40;3M");
			terminal.sendInput("\x1b[<0;40;3m");
			await terminal.waitForRender(tui);
			expect(copied).toBe("┌───┐    ┌───┐\n│ A ├───▶│ B │\n└───┘    └───┘");
		} finally {
			tui.stop();
		}
	});

	it("keeps preview source and raw hint row boundaries after garbage collection", async () => {
		const terminal = new VirtualTerminal(24, 10);
		let copied: string | undefined;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied = text;
				return true;
			},
		});
		const container = new Container();
		container.addChild(new Text("$ ls", 0, 0));
		container.addChild(
			new VisualLinePreview({
				text: "a-long-filename-that-wraps.txt\nb.txt\nc.txt",
				maxVisualLines: 2,
				keep: "start",
				formatHint: () => "... more",
			}),
		);
		tui.addChild(container);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			setFlagsFromString("--expose-gc");
			const gc: unknown = runInNewContext("gc");
			if (typeof gc !== "function") {
				throw new Error("Expected gc function");
			}
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			Reflect.apply(gc, undefined, []);
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;24;4M");
			terminal.sendInput("\x1b[<0;24;4m");
			await terminal.waitForRender(tui);
			expect(copied).toBe("$ ls\na-long-filename-that-wraps.txt\n... more");
		} finally {
			tui.stop();
		}
	});

	// Both previews cache lines of a retained Text. The cache must not replay a frame's lines to another caller,
	// nor that caller's lines to the next frame.
	it("returns preview lines without private markers after a fullscreen frame and keeps the frame source-aware", async () => {
		initTheme("dark");
		const terminal = new VirtualTerminal(40, 12);
		let copied: string | undefined;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied = text;
				return true;
			},
		});
		const preview = new VisualLinePreview({
			text: "tool\toutput",
			maxVisualLines: 2,
			keep: "start",
			formatHint: () => "... more",
		});
		const shell = new BashExecutionComponent("printf", tui);
		shell.appendOutput("shell\toutput");
		shell.setComplete(0, false);
		const compactShell = new BashExecutionComponent("printf", tui, false, 1, true);
		compactShell.appendOutput("small\toutput");
		compactShell.setComplete(0, false);
		tui.addChild(preview);
		tui.addChild(shell);
		tui.addChild(compactShell);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			expect(preview.render(40)).toEqual([`tool   output${" ".repeat(27)}`]);
			for (const line of [...shell.render(40), ...compactShell.render(40)]) {
				expect(line).not.toContain("\x1b]pi:");
			}
			tui.requestRender();
			await terminal.waitForRender(tui);
			const copy = (first: string) => {
				const lines = terminal.getViewport();
				const row = lines.findIndex((line) => line.includes(first));
				const start = lines[row].indexOf(first);
				terminal.sendInput(`\x1b[<0;${start + 1};${row + 1}M`);
				terminal.sendInput(`\x1b[<32;${start + 14};${row + 1}M`);
				terminal.sendInput(`\x1b[<0;${start + 14};${row + 1}m`);
				return copied;
			};
			expect(copy("tool")).toBe("tool\toutput");
			expect(copy("shell")).toBe("shell\toutput");
			expect(copy("small")).toBe("small\toutput");
		} finally {
			tui.stop();
		}
	});
});
