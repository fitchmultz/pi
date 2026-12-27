import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resetCapabilitiesCache, setCapabilities, Text, TuiAltScreen } from "@earendil-works/pi-tui";
import xtermPkg from "@xterm/headless";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { ChatContainer } from "../src/modes/interactive/components/activity.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { createInteractiveTui } from "../src/modes/interactive/tui-renderer.ts";

beforeAll(() => initTheme("dark"));
afterEach(() => {
	resetCapabilitiesCache();
	initTheme("dark", false);
});

class RecordingTerminal extends VirtualTerminal {
	output = "";
	override write(data: string): void {
		this.output += data;
		super.write(data);
	}
}

// #243: native iTerm 3.7.6 extends colored edge cells into margins and Minimal chrome.
// Parse actual renderer writes: reset bytes alone cannot establish cell backgrounds.
describe.each(["regular", "fullscreen"] as const)("%s chat background boundary", (tuiMode) => {
	test.each([false, true, "hybrid"] as const)(
		"cards retain colors inside default-background gutters (compact=%s)",
		async (compactView) => {
			const terminal = new VirtualTerminal(100, 60);
			const renderer = createInteractiveTui({ tuiMode, terminal, showHardwareCursor: false, logDirectory: "/tmp" });
			const chat = new ChatContainer();
			chat.setCompactView(compactView);
			chat.setExpanded(true);
			const tools = Array.from({ length: 36 }, (_, n) => {
				const tool = new ToolExecutionComponent(
					"fixture",
					`fixture-${n}`,
					{},
					{ compactView: Boolean(compactView) },
					{
						renderCall: () => new Text(`Card ${n}: ${"wide 界 call ".repeat(12)}`, 0, 0),
						renderResult: (result) =>
							new Text(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"), 0, 0),
					},
					renderer,
					process.cwd(),
				);
				tool.markExecutionStarted();
				tool.updateResult(
					{ content: [{ type: "text", text: `Card ${n}: streaming\nSecond detail` }], isError: false },
					n === 35,
				);
				chat.addChild(tool);
				return tool;
			});
			chat.addChild(new Text("AFTER CARDS", 0, 0));
			renderer.addChild(chat);
			const assertFrame = () => {
				const xterm: unknown = Reflect.get(terminal, "xterm");
				if (!(xterm instanceof xtermPkg.Terminal)) {
					throw new Error("Expected VirtualTerminal xterm instance");
				}
				const buffer = xterm.buffer.active;
				let coloredInterior = 0;
				for (let row = 0; row < terminal.rows; row++) {
					const line = buffer.getLine(buffer.viewportY + row);
					expect(line?.getCell(0)?.isBgDefault(), `left edge row ${row}`).toBe(true);
					expect(line?.getCell(terminal.columns - 1)?.isBgDefault(), `right edge row ${row}`).toBe(true);
					for (let column = 1; column < terminal.columns - 1; column++) {
						if (line?.getCell(column)?.isBgDefault() === false) {
							coloredInterior++;
						}
					}
				}
				expect(coloredInterior).toBeGreaterThan(terminal.columns);
			};
			renderer.start();
			try {
				await terminal.waitForRender(renderer);
				assertFrame();
				tools[35].updateResult({
					content: [{ type: "text", text: "Final output\nSecond detail" }],
					isError: false,
				});
				renderer.requestRender();
				await terminal.waitForRender(renderer);
				assertFrame();
				expect(terminal.getViewport().join("\n")).toContain("AFTER CARDS");
				if (renderer instanceof TuiAltScreen) {
					renderer.scrollToTop();
					await terminal.waitForRender(renderer);
					assertFrame();
					renderer.scrollToBottom();
					await terminal.waitForRender(renderer);
					assertFrame();
				}
				terminal.resize(52, 24);
				await terminal.waitForRender(renderer);
				assertFrame();
				terminal.resize(100, 60);
				await terminal.waitForRender(renderer);
				assertFrame();
			} finally {
				renderer.stop();
			}
		},
	);
});

// Gutters must not hide semantic prefixes or replace image continuation rows.
describe.each([false, "hybrid"] as const)("chat gutter protocol compatibility (compact=%s)", (compactView) => {
	test("reuses the rendered transcript until a row changes", () => {
		const chat = new ChatContainer();
		chat.setCompactView(compactView);
		chat.addChild(new UserMessageComponent("First"));
		const tail = new Text("typing", 0, 0);
		chat.addChild(tail);
		const initial = chat.render(40);
		expect(chat.render(40)).toBe(initial);
		tail.setText("finished");
		const updated = chat.render(40);
		expect(updated.at(-1)).toContain("finished");
		expect(initial.at(-1)).toContain("typing");
		expect(chat.render(40)).toBe(updated);
		expect(chat.render(20).at(-1)).toHaveLength(20);
	});

	test("keeps native prompt navigation and fullscreen OSC 133 suppression", async () => {
		const terminal = new RecordingTerminal(40, 3);
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			terminal,
			showHardwareCursor: false,
			logDirectory: "/tmp",
		});
		const chat = new ChatContainer();
		chat.setCompactView(compactView);
		for (let n = 0; n < 4; n++) {
			chat.addChild(new UserMessageComponent(`Prompt ${n}`));
		}
		expect(chat.render(40).filter((line) => line.startsWith("\x1b]133;A\x07"))).toHaveLength(4);
		renderer.addChild(chat);
		renderer.start();
		try {
			await terminal.waitForRender(renderer);
			const top = renderer.viewportTop;
			terminal.sendInput("\x1b[1;6A");
			await terminal.waitForRender(renderer);
			expect(renderer.viewportTop).toBeLessThan(top);
			expect(terminal.output).not.toContain("\x1b]133;");
		} finally {
			renderer.stop();
		}
	});

	test("keeps a native Kitty image visible when its anchor scrolls offscreen", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		// Valid 100×100 PNG, shared with image-processing.test.ts.
		const png =
			"iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAAAAABVicqIAAAAAmJLR0QA/4ePzL8AAAAHdElNRQfqAQ4AMzkN2iH/AAAAP0lEQVRo3u3NQQEAAAQEMASXXYrz2gqst/Lm4ZBIJBKJRCKRSCQSiUQikUgkEolEIpFIJBKJRCKRSCQSiSTsAP1cAUZeKtreAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAw6crMeAAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMJiXdMQAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDDPglUbAAAAAElFTkSuQmCC";
		const terminal = new RecordingTerminal(100, 5);
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			terminal,
			showHardwareCursor: false,
			logDirectory: "/tmp",
		});
		const chat = new ChatContainer();
		chat.setCompactView(compactView);
		chat.setExpanded(true);
		const tool = new ToolExecutionComponent(
			"read",
			"image",
			{},
			{ compactView: Boolean(compactView), imageWidthCells: 12 },
			undefined,
			renderer,
			process.cwd(),
		);
		tool.updateResult({ content: [{ type: "image", data: png, mimeType: "image/png" }], isError: false });
		tool.setExpanded(true);
		chat.addChild(tool);
		chat.addChild(new Text("AFTER IMAGE", 0, 0));
		const lines = chat.render(100);
		const anchor = lines.findIndex((line) => line.includes("\x1b_G"));
		expect(anchor).toBeGreaterThanOrEqual(0);
		const nativeAnchor = tool.render(98).find((line) => line.includes("\x1b_G"));
		expect(nativeAnchor).toBeDefined();
		if (nativeAnchor === undefined) {
			throw new Error("Expected native anchor");
		}
		expect(lines[anchor].endsWith(nativeAnchor)).toBe(true);
		expect(lines.slice(anchor + 1, anchor + 4)).toEqual(["", "", ""]);
		renderer.addChild(chat);
		renderer.start();
		try {
			await terminal.waitForRender(renderer);
			expect(renderer.viewportTop).toBeGreaterThan(anchor + 1);
			expect(terminal.output).toContain(png);
		} finally {
			renderer.stop();
		}
	});
});

// #243: exercise differential rendering; the overflow throws from the real render timer.
describe.each(["regular", "fullscreen"] as const)("%s narrow chat renderer", (tuiMode) => {
	describe.each([
		[3, "Z"],
		[4, "界"],
	] as const)("width=%s item=%s", (width, item) => {
		test.each(["update", "append"] as const)("settles after %s without a fatal timer error", (operation) => {
			const logDirectory = mkdtempSync(join(tmpdir(), "pi-narrow-renderer-"));
			try {
				const result = spawnSync(
					process.execPath,
					[
						"--import",
						fileURLToPath(new URL("../src/experimental/source-resolver.ts", import.meta.url)),
						fileURLToPath(new URL("./fixtures/terminal-card-narrow-renderer.mjs", import.meta.url)),
						String(width),
						item,
						operation,
						tuiMode,
						logDirectory,
					],
					{ encoding: "utf8", timeout: 10_000 },
				);
				const crashLogPath = join(logDirectory, "pi-tui-crash.log");
				const crashLog = existsSync(crashLogPath) ? readFileSync(crashLogPath, "utf8") : "";
				const diagnostics = [result.error?.stack, result.stdout, result.stderr, crashLog]
					.filter(Boolean)
					.join("\n");
				expect(result.error, diagnostics).toBeUndefined();
				expect(result.signal, diagnostics).toBeNull();
				expect(result.status, diagnostics).toBe(0);
				expect(crashLog, diagnostics).toBe("");
				expect(result.stdout, diagnostics).toContain("initial frame settled");
				expect(result.stdout, diagnostics).toContain("narrow renderer lifecycle completed");
			} finally {
				rmSync(logDirectory, { recursive: true, force: true });
			}
		});
	});
});
