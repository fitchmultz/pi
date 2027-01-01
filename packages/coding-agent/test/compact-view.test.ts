import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	Box,
	type Component,
	Container,
	Image,
	isImageLine,
	MouseRegion,
	resetCapabilitiesCache,
	Spacer,
	setAsyncImageTranscoder,
	setCapabilities,
	setSixelEncoder,
	Text,
	TuiAltScreen,
	TuiMainScreen,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { EntryRenderer, MessageRenderer, MessageRenderOptions } from "../src/core/extensions/types.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import type { CustomEntry } from "../src/core/session-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createPowerShellToolDefinition } from "../src/core/tools/powershell.ts";
import { canRenderCompletedToolDirectly, createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import { ChatContainer } from "../src/modes/interactive/components/activity.ts";
import {
	AssistantMessageComponent,
	assistantPresentation,
} from "../src/modes/interactive/components/assistant-message.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "../src/modes/interactive/components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { CustomEntryComponent } from "../src/modes/interactive/components/custom-entry.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { keyText } from "../src/modes/interactive/components/keybinding-hints.ts";
import { ToolExecutionComponent, type ToolRenderers } from "../src/modes/interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { createInteractiveTui } from "../src/modes/interactive/tui-renderer.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness } from "./suite/harness.ts";
import { createTestAgentSessionRuntime, createTestInteractiveView } from "./suite/ui-harness.ts";

const ui = new TuiMainScreen(new VirtualTerminal(80, 24));

function protocolPrefix(protocol: "kitty" | "iterm2" | "sixel"): string {
	if (protocol === "kitty") {
		return "\x1b_G";
	}
	if (protocol === "iterm2") {
		return "\x1b]1337;File=";
	}
	return "\x1bP0;1q";
}

function renderInitialMessages(target: object): void {
	const value: unknown = Reflect.get(target, "renderInitialMessages", target);
	if (typeof value !== "function") {
		throw new Error("Expected renderInitialMessages method");
	}
	Reflect.apply(value, target, []);
}

function getInteractiveRenderer(target: object): TuiAltScreen | TuiMainScreen {
	const value: unknown = Reflect.get(target, "renderer", target);
	if (!(value instanceof TuiAltScreen) && !(value instanceof TuiMainScreen)) {
		throw new Error("Expected interactive renderer");
	}
	return value;
}

const output = Array.from({ length: 30 }, (_, i) => `output ${i}: ${"界 wide ".repeat(10)}`).join("\n");
const args = {
	path: `directory/${"long-".repeat(30)}file.txt`,
	command: `echo ${"line ".repeat(60)}`,
	pattern: "needle",
	content: output,
};
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9foAAAAASUVORK5CYII=";

function compactRows(component: Component, width: number): readonly string[] {
	const lines = component.render(width);
	expect(lines.length).toBeGreaterThan(0);
	expect(lines.length).toBeLessThanOrEqual(2);
	for (const line of lines) {
		expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		expect(line).not.toMatch(/\x1b(?:_G|\]1337;File=|P[0-9;]*q)/);
	}
	return lines;
}

function click(component: Component, y: number, width = 40, x = 2): void {
	const height = component.render(width).length;
	expect(
		component.handleMouse?.({
			type: "click",
			button: "left",
			x,
			y,
			screenX: 10 + x,
			screenY: 20 + y,
			width,
			height,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		})?.handled,
	).toBe(true);
}

beforeAll(() => initTheme("dark"));
afterEach(() => {
	resetCapabilitiesCache();
	initTheme("dark", false);
});

describe("compact tool cards", () => {
	const custom: ToolRenderers = {
		renderCall: () => new Text(`custom call\n${output}`, 2, 3),
		renderResult: (result) =>
			new Text(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"), 1, 2),
	};
	const renderers: Array<[string, ToolRenderers | undefined]> = [
		["generic", undefined],
		["fallback", {}],
		["custom", custom],
		["self", { ...custom, renderShell: "self" }],
		...Object.entries(createAllToolRenderers()),
	];
	test.each(renderers)("two physical rows for %s pending, partial, final and error", (_name, renderer) => {
		for (const width of [1, 2, 12, 40, 120]) {
			const component = new ToolExecutionComponent(
				"tool",
				"id",
				args,
				{ compactView: true },
				renderer,
				ui,
				process.cwd(),
			);
			compactRows(component, width);
			component.markExecutionStarted();
			const result = { content: [{ type: "text", text: output }], details: { diff: output }, isError: false };
			const saved = structuredClone(result);
			component.updateResult(result, true);
			compactRows(component, width);
			component.updateResult(result);
			compactRows(component, width);
			component.updateResult({ content: [{ type: "text", text: "Error: cancelled" }], isError: true });
			compactRows(component, width);
			expect(result).toEqual(saved);
		}
	});

	test("expansion reveals nested codemode calls and script output", () => {
		const component = new ToolExecutionComponent(
			"codemode",
			"code",
			{ code: "await tools.read({ path: 'nested.txt' })" },
			{ compactView: true },
			codemodeRenderers,
			ui,
			process.cwd(),
		);
		component.markExecutionStarted();
		component.updateResult({
			content: [{ type: "text", text: "script output" }],
			details: {
				calls: [
					{ id: "code/1", name: "read", args: '{"path":"nested.txt"}', status: "ok", durationMs: 5 },
					{
						id: "code/2",
						name: "bash",
						args: '{"command":"git status --porcelain\\necho done"}',
						status: "error",
						durationMs: 12,
						error: "exit 128",
					},
					{ id: "code/3", name: "status", args: "{}", status: "ok", durationMs: 2 },
				],
			},
			isError: false,
		});
		const compact = stripAnsi(compactRows(component, 80).join("\n"));
		expect(compact).toContain("codemode read, bash, status");
		expect(compact).toContain("1 failed");
		expect(compact).toContain("✗ bash git status --porcelain");
		expect(compact).not.toContain('{"command"');
		component.setExpanded(true);
		const expanded = stripAnsi(component.render(80).join("\n"));
		expect(expanded).toContain("✓ read nested.txt 5ms");
		expect(expanded).toContain("✗ bash git status --porcelain");
		expect(expanded).toContain("exit 128");
		expect(expanded).toContain("✓ status 2ms");
		expect(expanded).not.toContain('{"path"');
		expect(expanded).not.toContain("{}");
		expect(expanded).toContain("script output");
	});

	test("wrapping calls cannot crowd out errors; result-only and hidden cards keep their content", () => {
		const component = new ToolExecutionComponent(
			"custom",
			"id",
			args,
			{ compactView: true },
			custom,
			ui,
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "Error: cancelled" }], isError: true });
		expect(stripAnsi(compactRows(component, 40).join("\n"))).toContain("Error: cancelled");
		for (const renderShell of ["default", "self"] as const) {
			const resultOnly = new ToolExecutionComponent(
				"custom",
				"id",
				{},
				{ compactView: true },
				{
					renderShell,
					renderCall: () => new Container(),
					renderResult: () => new Text("status\n\u200b \u200b\nneeds attention", 0, 0),
				},
				ui,
				process.cwd(),
			);
			expect(resultOnly.render(40)).toEqual([]);
			resultOnly.updateResult({ content: [], isError: false });
			expect(resultOnly.render(40).map((line) => stripAnsi(line).trim())).toEqual(["status", "needs attention"]);
		}
	});

	test("preserves full generic data and restores normal rendering through expansion and mode changes", () => {
		const result = { content: [{ type: "text", text: output }], isError: false };
		const ordinary = new ToolExecutionComponent("generic", "id", args, {}, undefined, ui, process.cwd());
		ordinary.updateResult(result);
		const normal = ordinary.render(40);
		ordinary.setExpanded(true);
		const full = ordinary.render(40);
		expect(full.length).toBeGreaterThan(normal.length);
		const component = new ToolExecutionComponent(
			"generic",
			"id",
			args,
			{ compactView: true },
			undefined,
			ui,
			process.cwd(),
		);
		component.updateResult(result);
		compactRows(component, 40);
		component.setExpanded(true);
		expect(component.render(40)).toEqual(full);
		component.setExpanded(false);
		component.setCompactView(false);
		expect(component.render(40)).toEqual(normal);
	});

	test.each(["kitty", "iterm2", "sixel"] as const)(
		"%s image protocols are complete only when expanded",
		(protocol) => {
			setCapabilities({ images: protocol, trueColor: true, hyperlinks: false });
			if (protocol === "sixel") {
				setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;100;0;0#0~~~\x1b\\`);
			}
			try {
				for (const renderer of [
					undefined,
					createAllToolRenderers().read,
					{
						renderShell: "self" as const,
						renderCall: () => new Text("image tool", 0, 0),
						renderResult: () =>
							new Image(png, "image/png", { fallbackColor: (text) => text }, { maxWidthCells: 30 }),
					},
				]) {
					const component = new ToolExecutionComponent(
						"image",
						"id",
						args,
						{ compactView: true },
						renderer,
						ui,
						process.cwd(),
					);
					const result = { content: [{ type: "image", data: png, mimeType: "image/png" }], isError: false };
					const saved = structuredClone(result);
					component.updateResult(result);
					for (const width of [1, 12, 40]) {
						compactRows(component, width);
					}
					component.setExpanded(true);
					expect(component.render(40).join("\n")).toContain(protocolPrefix(protocol));
					expect(result).toEqual(saved);
				}
			} finally {
				setSixelEncoder(undefined);
			}
		},
	);

	test.each(["default", "self"] as const)(
		"%s cards retain mutable child layouts and inner click priority",
		(renderShell) => {
			const events: TuiMouseEvent[] = [];
			const call = new Text("call", 0, 0);
			const inner = new Box(2, 2);
			inner.addChild(
				new MouseRegion(new Text("result\nfull detail", 0, 0), (event) => {
					events.push(event);
					return { handled: true };
				}),
			);
			const component = new ToolExecutionComponent(
				"custom",
				"id",
				{},
				{ compactView: true },
				{ renderShell, renderCall: () => call, renderResult: () => inner },
				ui,
				process.cwd(),
			);
			component.updateResult({ content: [], isError: false });
			const before = compactRows(component, 40);
			call.setText("call\nresult");
			expect(compactRows(component, 40)).toEqual(before);
			click(component, 1, 40, renderShell === "self" ? 3 : 4);
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({ x: 1, y: 0, height: 2 });
			compactRows(component, 40);
			click(component, 0, 40);
			expect(stripAnsi(component.render(40).join("\n"))).toContain("full detail");
		},
	);

	test("previews refresh after result, width and theme changes", () => {
		const component = new ToolExecutionComponent(
			"read",
			"id",
			{ path: "界.txt" },
			{ compactView: true },
			createAllToolRenderers().read,
			ui,
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "first error" }], isError: true });
		const dark = compactRows(component, 40);
		initTheme("light", false);
		component.invalidate();
		const light = compactRows(component, 40);
		expect(light).not.toEqual(dark);
		expect(light.map(stripAnsi)).toEqual(dark.map(stripAnsi));
		component.updateResult({ content: [{ type: "text", text: "new error" }], isError: true });
		expect(stripAnsi(compactRows(component, 40).join("\n"))).toContain("new error");
		compactRows(component, 12);
	});

	test.each([12, 80])("fullscreen uses physical rows and click expansion at width %i", async (width) => {
		// At narrow widths the file path wraps under the click. Test the card, not the link.
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const terminal = new VirtualTerminal(width, 16);
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			terminal,
			showHardwareCursor: false,
			logDirectory: "/tmp",
		});
		const component = new ToolExecutionComponent(
			"read",
			"id",
			{ path: "file" },
			{ compactView: true },
			createAllToolRenderers().read,
			renderer,
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "full detail" }], isError: false });
		const chat = new ChatContainer();
		chat.setCompactView("hybrid");
		chat.addChild(component);
		renderer.addChild(new Spacer(terminal.rows));
		renderer.addChild(chat);
		renderer.addChild(new Text("AFTER", 0, 0));
		const clickAt = async (column: number, row: number) => {
			terminal.sendInput(`\x1b[<0;${column};${row}M`);
			terminal.sendInput(`\x1b[<0;${column};${row}m`);
			await terminal.waitForRender(renderer);
			return terminal.getViewport();
		};
		renderer.start();
		try {
			await terminal.waitForRender(renderer);
			const viewport = terminal.getViewport();
			const heading = viewport.findIndex((line) => line.includes("▾"));
			const bottom = terminal.rows - 1;
			expect(viewport.at(-1)).toContain("AFTER");
			expect(heading).toBeGreaterThanOrEqual(bottom - 3);

			// Following the tail puts bottom padding under the same pointer after expansion.
			const expanded = await clickAt(3, bottom);
			expect(expanded.join("\n")).toMatch(/full\s+detail/);
			expect(expanded.at(-2)?.trim()).toBe("");
			expect(await clickAt(3, bottom)).toEqual(viewport);
			expect(await clickAt(2, bottom)).toEqual(expanded); // Painted left padding
			const spacer = expanded.findIndex((line) => line.includes("▾")) + 2;
			expect(await clickAt(3, spacer)).toEqual(expanded);
			expect(await clickAt(3, spacer + 1)).toEqual(viewport); // Painted top padding
			expect(await clickAt(1, bottom)).toEqual(viewport); // Chat gutter
		} finally {
			renderer.stop();
		}
	});
});

describe("compact Activity and messages", () => {
	test("five silent assistant turns leave one Activity group, no prompt zones and the last visible answer", async () => {
		const h = await createHarness({ settings: { compactView: true } });
		try {
			const path = join(h.tempDir, "note.txt");
			writeFileSync(path, "ok");
			const silent = ["\u200b", "\u2063", "\u200c\u200c\n", "\x1b[31m \x1b[0m", "\u200b \u200b"];
			h.setResponses([
				fauxAssistantMessage([
					{ type: "text", text: "\u2063" },
					{ type: "text", text: "Previous answer" },
				]),
				...silent.map((text, i) => {
					const call = i < silent.length - 1;
					return fauxAssistantMessage(
						[
							{ type: "thinking", thinking: " \u200d" },
							{ type: "text", text },
							...(call ? [fauxToolCall("read", { path })] : []),
						],
						{ stopReason: call ? "toolUse" : "stop" },
					);
				}),
			]);
			await h.session.prompt("first");
			const { view } = await createTestInteractiveView(h);
			await h.session.prompt("check the file");

			const assistants = h.session.messages.filter((m) => m.role === "assistant").slice(1);
			expect(assistants.map((m) => m.content.find((block) => block.type === "text")?.text)).toEqual(silent);
			const rows = view.chatContainer.render(80);
			const activity = rows.findIndex((line) => line.includes("Activity"));
			expect(activity).toBeGreaterThanOrEqual(0);
			expect(rows.slice(activity).map((line) => stripAnsi(line).trim())).toEqual(["▸ Activity · 4 calls"]);
			expect(rows.slice(activity).join("")).not.toContain("\x1b]133;");
			for (const message of assistants) {
				expect(new AssistantMessageComponent(message).render(80)).toEqual([]);
				expect(
					assistantPresentation(message, {
						kind: "deferred",
						hideThinking: false,
						label: "Thinking",
						compact: true,
					}).prompt,
				).toBe(false);
			}
			expect(h.session.getLastAssistantText()).toBe("Previous answer");
		} finally {
			h.cleanup();
		}
	});

	// #237: count work at the native fullscreen caller, including offscreen assistants.
	test.each([false, true, "hybrid"] as const)(
		"one assistant render per fullscreen frame (compact=%s)",
		async (mode) => {
			const terminal = new VirtualTerminal(80, 16);
			const renderer = createInteractiveTui({
				tuiMode: "fullscreen",
				terminal,
				showHardwareCursor: false,
				logDirectory: "/tmp",
			});
			const chat = new ChatContainer();
			chat.setCompactView(mode);
			const assistants = Array.from(
				{ length: 128 },
				(_, i) =>
					new AssistantMessageComponent(
						fauxAssistantMessage(`Answer ${i}: [link](https://example.com) ${"wide 界 text ".repeat(8)}`),
						false,
						undefined,
						undefined,
						1,
						[],
						undefined,
						undefined,
						Boolean(mode),
					),
			);
			for (const assistant of assistants) {
				chat.addChild(assistant);
			}
			const calls = assistants.map((assistant) => vi.spyOn(assistant, "render"));
			const documents = vi.spyOn(chat, "render");
			const frame = async () => {
				await terminal.waitForRender(renderer);
				expect(documents).toHaveBeenCalledTimes(1);
				for (const call of calls) {
					expect(call).toHaveBeenCalledTimes(1);
				}
				const rawLines: unknown = documents.mock.results[0]?.value;
				if (!Array.isArray(rawLines) || !rawLines.every((line): line is string => typeof line === "string")) {
					throw new Error("Expected rendered string lines");
				}
				const lines = rawLines;
				expect(lines.join("\n").match(/\x1b\]133;A\x07/g)).toHaveLength(128);
				expect(lines.join("\n").match(/\x1b\]133;B\x07\x1b\]133;C\x07/g)).toHaveLength(128);
				documents.mockClear();
				for (const call of calls) {
					call.mockClear();
				}
				return lines;
			};
			renderer.addChild(chat);
			renderer.start();
			try {
				const initial = await frame();
				renderer.requestRender();
				expect(await frame()).toEqual(initial);
				assistants[127].updateContent(fauxAssistantMessage("Streaming update"), true);
				renderer.requestRender();
				const updated = await frame();
				expect(updated.join("\n")).toContain("Streaming update");
				expect(terminal.getViewport().join("\n")).toContain("Streaming update");
				terminal.resize(40, 16);
				const resized = await frame();
				expect(resized).not.toEqual(updated);
				initTheme("light", false);
				chat.invalidate();
				renderer.requestRender();
				const light = await frame();
				expect(light).not.toEqual(resized);
				expect(light.map(stripAnsi)).toEqual(resized.map(stripAnsi));
			} finally {
				renderer.stop();
				documents.mockRestore();
				for (const call of calls) {
					call.mockRestore();
				}
			}
		},
	);

	// #237: emptiness follows display structure, including notices and the spacer before transformed-away text.
	test.each([true, "hybrid"] as const)(
		"assistant grouping retains empty and transformed cases (compact=%s)",
		(mode) => {
			const tool = fauxToolCall("read", { path: "file" });
			const cases = [
				{ message: undefined, empty: true },
				{ message: fauxAssistantMessage([]), empty: true },
				{ message: fauxAssistantMessage(" \n\t "), empty: true },
				{ message: fauxAssistantMessage(tool, { stopReason: "toolUse" }), empty: true },
				{ message: fauxAssistantMessage([{ type: "thinking", thinking: "private" }]), empty: true },
				{ message: fauxAssistantMessage([{ type: "thinking", thinking: " \n " }]), empty: true },
				{ message: fauxAssistantMessage([], { stopReason: "error" }), empty: false },
				{ message: fauxAssistantMessage([], { stopReason: "aborted" }), empty: false },
				{ message: fauxAssistantMessage(tool, { stopReason: "length" }), empty: false },
				{ message: fauxAssistantMessage(tool, { stopReason: "error" }), empty: true },
				{ message: fauxAssistantMessage(tool, { stopReason: "aborted" }), empty: true },
				{ message: fauxAssistantMessage("visible text"), empty: false },
				{ message: fauxAssistantMessage("transformed away"), empty: false },
			];
			for (const { message, empty } of cases) {
				const chat = new ChatContainer();
				chat.setCompactView(mode);
				chat.addActivity(new Text("before", 0, 0));
				chat.addChild(new Spacer(1));
				const assistant = new AssistantMessageComponent(
					message,
					true,
					undefined,
					undefined,
					0,
					[(markdown) => (markdown === "transformed away" ? "" : markdown)],
					undefined,
					undefined,
					true,
				);
				chat.addChild(assistant);
				chat.addChild(new Spacer(1));
				chat.addActivity(new Text("after", 0, 0));
				const children = [...chat.children];
				const render = vi.spyOn(assistant, "render");
				for (const width of [1, 40, 80]) {
					render.mockClear();
					chat.render(width);
					expect(render).toHaveBeenCalledTimes(empty ? 0 : 1);
					expect(assistant.render(width).length === 0).toBe(empty);
					expect(chat.children).toEqual(children);
				}
				for (const width of [40, 80]) {
					expect(stripAnsi(chat.render(width).join("\n")).match(/Activity/g)).toHaveLength(empty ? 1 : 2);
				}
				render.mockRestore();
			}
		},
	);

	// #237: the one presentation render still establishes native mouse layouts.
	test.each([true, "hybrid"] as const)("thinking clicks and hiding refresh assistant rows (compact=%s)", (mode) => {
		const chat = new ChatContainer();
		chat.setCompactView(mode);
		chat.addActivity(new Text("before", 0, 0));
		const assistant = new AssistantMessageComponent(
			fauxAssistantMessage([{ type: "thinking", thinking: "visible reasoning" }]),
			false,
			undefined,
			undefined,
			0,
			[],
			undefined,
			undefined,
			true,
		);
		chat.addChild(assistant);
		chat.addActivity(new Text("after", 0, 0));
		const lines = chat.render(80);
		expect(stripAnsi(lines.join("\n")).match(/Activity/g)).toHaveLength(2);
		click(
			chat,
			lines.findIndex((line) => stripAnsi(line).includes("visible reasoning")),
			80,
		);
		// The collapsed run keeps its label, which still separates the groups and expands the run when clicked.
		const collapsedLines = chat.render(80);
		const collapsed = stripAnsi(collapsedLines.join("\n"));
		expect(collapsed.match(/Activity/g)).toHaveLength(2);
		expect(collapsed).not.toContain("visible reasoning");
		click(
			chat,
			collapsedLines.findIndex((line) => stripAnsi(line).includes("Thinking...")),
			80,
		);
		expect(stripAnsi(chat.render(80).join("\n"))).toContain("visible reasoning");
		// Thinking hidden by the setting takes no rows, so the groups join.
		assistant.setHideThinkingBlock(true);
		const hidden = stripAnsi(chat.render(80).join("\n"));
		expect(hidden.match(/Activity/g)).toHaveLength(1);
		expect(hidden).not.toContain("Thinking...");
		assistant.setHideThinkingBlock(false);
		expect(stripAnsi(chat.render(80).join("\n"))).toContain("visible reasoning");
	});

	test.each([true, "hybrid"] as const)("keeps a split group's manual expansion in %s mode", (mode) => {
		const chat = new ChatContainer();
		chat.setCompactView(mode);
		chat.addActivity(new Text("old update", 0, 0));
		chat.addChild(new Spacer(1));
		chat.addChild(
			new CompactionSummaryMessageComponent({
				role: "compactionSummary",
				summary: "handoff",
				tokensBefore: 100,
				timestamp: 1,
			}),
		);
		click(chat, 0, 80);
		const heading = mode === true ? "▾ Activity" : "▸ Activity";
		expect(stripAnsi(chat.render(80)[0])).toContain(heading);
		chat.removeTranscriptRange(0, 1);
		expect(stripAnsi(chat.render(80)[0])).toContain(`${heading} · 1 update`);
	});

	test("hybrid opens groups with compact cards; heading clicks and global collapse retain mode defaults", () => {
		const chat = new ChatContainer();
		chat.setCompactView("hybrid");
		const tool = new ToolExecutionComponent(
			"read",
			"id",
			{ path: "file" },
			{ compactView: true },
			createAllToolRenderers().read,
			ui,
			process.cwd(),
		);
		tool.updateResult({ content: [{ type: "text", text: "first\nsecond\nfull detail" }], isError: false });
		chat.addChild(tool);
		expect(stripAnsi(chat.render(80).join("\n"))).toContain("▾ Activity");
		compactRows(tool, 80);
		expect(stripAnsi(chat.render(80).join("\n"))).not.toContain("full detail");
		click(chat, 0, 80);
		expect(chat.render(80)).toHaveLength(1);
		expect(stripAnsi(chat.render(80)[0])).toContain("▸ Activity");
		chat.setExpanded(true);
		tool.setExpanded(true);
		expect(stripAnsi(chat.render(80).join("\n"))).toContain("full detail");
		chat.setExpanded(false);
		tool.setExpanded(false);
		expect(stripAnsi(chat.render(80).join("\n"))).toContain("▾ Activity");
		compactRows(tool, 80);
		chat.setCompactView(true);
		expect(chat.render(80)).toHaveLength(1);
	});

	test("live counts, local expansion and invisible thinking preserve operations and transcript order", () => {
		const chat = new ChatContainer();
		chat.setCompactView(true);
		const tool = new ToolExecutionComponent(
			"pending",
			"id",
			{ detail: "arguments" },
			{ compactView: true },
			undefined,
			ui,
			process.cwd(),
		);
		const assistant = new AssistantMessageComponent(
			fauxAssistantMessage([{ type: "thinking", thinking: "private" }]),
			true,
			undefined,
			undefined,
			0,
			[],
			undefined,
			undefined,
			true,
		);
		const shell = new BashExecutionComponent("echo shell", ui, false, 1, true);
		try {
			chat.children = [tool, assistant, shell];
			expect(chat.render(80).map((line) => stripAnsi(line).trim())).toEqual(["▸ Activity · 2 calls · 2 running"]);
			tool.updateResult({ content: [{ type: "text", text: "error detail" }], isError: true });
			shell.appendOutput("shell output\nlast line");
			shell.setComplete(undefined, true);
			expect(chat.render(80).map((line) => stripAnsi(line).trim())).toEqual([
				"▸ Activity · 2 calls · 1 failed · 1 cancelled",
			]);
			click(chat, 0, 80);
			expect(stripAnsi(chat.render(80).join("\n"))).toContain("error detail");
			assistant.updateContent(fauxAssistantMessage("visible text"), true);
			const text = stripAnsi(chat.render(80).join("\n"));
			expect(text.match(/Activity/g)).toHaveLength(2);
			expect(text.indexOf("visible text")).toBeGreaterThan(text.indexOf("Activity"));
			expect(text.indexOf("visible text")).toBeLessThan(text.lastIndexOf("Activity"));
			expect(chat.children).toEqual([tool, assistant, shell]);
			chat.setCompactView(false);
			const ordinary = new Box(1, 0);
			ordinary.children = chat.children;
			expect(chat.render(80).map(stripAnsi)).toEqual(ordinary.render(80).map(stripAnsi));
		} finally {
			shell.setComplete(undefined, true);
		}
	});

	test.each([false, true])("!/!! preserves output and cancellation/error status (excluded=%s)", (excluded) => {
		for (const [code, cancelled, status] of [
			[0, false, ""],
			[2, false, "(exit 2)"],
			[undefined, true, "(cancelled)"],
		] as const) {
			const shell = new BashExecutionComponent(args.command, ui, excluded, 1, true);
			try {
				shell.appendOutput(output);
				expect(stripAnsi(compactRows(shell, 80)[1])).toContain("Running...");
				shell.setComplete(code, cancelled);
				expect(stripAnsi(compactRows(shell, 80)[1])).toContain(status);
				compactRows(shell, 1);
				click(shell, 0);
				expect(shell.render(80).length).toBeGreaterThan(2);
				expect(shell.getOutput()).toBe(output);
			} finally {
				shell.setComplete(code, cancelled);
			}
		}
	});

	test.each(["length", "error", "aborted"] as const)(
		"hidden thinking takes no rows but retains %s notices",
		(stopReason) => {
			const component = new AssistantMessageComponent(
				fauxAssistantMessage([{ type: "thinking", thinking: "private" }]),
				true,
				undefined,
				undefined,
				0,
				[],
				undefined,
				undefined,
				true,
			);
			expect(component.render(40)).toEqual([]);
			component.updateContent(fauxAssistantMessage([{ type: "thinking", thinking: "private" }], { stopReason }));
			expect(component.render(80)).toHaveLength(2);
			expect(stripAnsi(component.render(80).join("\n"))).not.toContain("Thinking...");
			component.setCompactView(false);
			expect(stripAnsi(component.render(80).join("\n"))).toContain("Thinking...");
		},
	);

	test("custom message renderers receive independent density/expansion hints and keep their own summary", () => {
		const seen: MessageRenderOptions[] = [];
		const message = {
			role: "custom" as const,
			customType: "notice",
			content: "content",
			display: true,
			timestamp: 1,
		};
		const component = new CustomMessageComponent(
			message,
			(_message, options) => {
				seen.push(options);
				return options.compactView === true && !options.expanded
					? {
							render: (width) => [truncateToWidth("ordinary status", width)],
							invalidate() {
								// Nothing to invalidate in this inline stub component.
							},
						}
					: new Text("ordinary status\nfull detail", 0, 0);
			},
			undefined,
			0,
			[],
			undefined,
			undefined,
			true,
		);
		expect(component.render(12).map(stripAnsi)).toEqual(["ordinary ..."]);
		click(component, 0);
		expect(stripAnsi(component.render(40).join("\n"))).toContain("full detail");
		expect(seen.at(-1)).toMatchObject({ compactView: true, expanded: true, outputPad: 0 });
		component.setCompactView(false);
		expect(seen.at(-1)).toMatchObject({ compactView: false, expanded: true });
	});

	// Renderers written without compact view in mind: Pi cuts the collapsed card, not the extension.
	const detail = Array.from({ length: 12 }, (_, i) => `detail ${i}`).join("\n");
	const notice: CustomMessage = {
		role: "custom",
		customType: "notice",
		content: `first paragraph\n\n${detail.replaceAll("\n", "\n\n")}`,
		display: true,
		timestamp: 1,
	};
	const progress: CustomEntry = { type: "custom", customType: "progress", id: "e1", parentId: null, timestamp: "" };
	const customMessage = (renderer: MessageRenderer | undefined) => (compactView: boolean) =>
		new CustomMessageComponent(notice, renderer, undefined, 1, [], undefined, undefined, compactView);
	const customEntry = (renderer: EntryRenderer) => (compactView: boolean) =>
		new CustomEntryComponent(progress, renderer, 1, compactView);
	const manyRows = () => {
		const box = new Box(1, 1);
		box.addChild(new Text(`Needs attention\n\n${detail}`, 0, 0));
		return box;
	};

	test.each([
		["message whose renderer ignores compactView", customMessage(manyRows), ["Needs attention", "detail 0"]],
		["message without a renderer", customMessage(undefined), ["[notice]", "first paragraph"]],
		["entry", customEntry(manyRows), ["Needs attention", "detail 0"]],
	] as const)("%s takes two rows until clicked and its full rendering otherwise", (_name, create, preview) => {
		const normal = create(false).render(40);
		expect(normal.length).toBeGreaterThan(12);
		const component = create(true);
		const collapsed = () => compactRows(component, 40).map((line) => stripAnsi(line).trim());
		expect(collapsed()).toEqual(preview);
		for (const width of [1, 12]) {
			compactRows(component, width);
		}
		click(component, 1);
		expect(component.render(40)).toEqual(normal);
		click(component, 0);
		expect(collapsed()).toEqual(preview);
		// `/compact-view` switches existing cards in place.
		component.setCompactView(false);
		expect(component.render(40)).toEqual(normal);
		component.setCompactView(true);
		expect(collapsed()).toEqual(preview);
	});

	test.each(["kitty", "iterm2", "sixel"] as const)("collapsed custom cards show no %s image", (protocol) => {
		setCapabilities({ images: protocol, trueColor: true, hyperlinks: false });
		if (protocol === "sixel") {
			setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;100;0;0#0~~~\x1b\\`);
		}
		try {
			const withImage: CustomMessage = {
				...notice,
				content: [
					{ type: "text", text: "caption" },
					{ type: "image", data: png, mimeType: "image/png" },
				],
			};
			const inline = () => new Image(png, "image/png", { fallbackColor: (text) => text }, { maxWidthCells: 30 });
			for (const component of [
				new CustomMessageComponent(withImage, undefined, undefined, 1, [], undefined, undefined, true),
				customMessage(inline)(true),
				customEntry(inline)(true),
			]) {
				for (const width of [1, 12, 40]) {
					compactRows(component, width);
				}
				component.setExpanded(true);
				expect(component.render(40).join("\n")).toContain(protocolPrefix(protocol));
			}
		} finally {
			setSixelEncoder(undefined);
		}
	});

	test("inner controls of collapsed custom cards keep click priority", () => {
		const events: TuiMouseEvent[] = [];
		const withControl = () => {
			const box = new Box(2, 1);
			box.addChild(new Text("title", 0, 0));
			box.addChild(new Spacer(1));
			box.addChild(
				new MouseRegion(new Text(`control\n${detail}`, 0, 0), (event) => {
					events.push(event);
					return { handled: true };
				}),
			);
			return box;
		};
		for (const component of [customMessage(withControl)(true), customEntry(withControl)(true)]) {
			events.length = 0;
			compactRows(component, 40);
			click(component, 1, 40, 3);
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({ x: 1, y: 0, height: 13 });
			expect(stripAnsi(compactRows(component, 40).join("\n"))).not.toContain("detail 5");
			click(component, 0, 40, 3);
			expect(stripAnsi(component.render(40).join("\n"))).toContain("detail 5");
		}
	});

	// Pi's own summary cards follow the same rule. Their two rows are the label and the summary row.
	const summary = `## Goal\n\n${detail.replaceAll("\n", "\n\n")}`;
	test.each([
		[
			"compaction summary",
			(compactView: boolean) =>
				new CompactionSummaryMessageComponent(
					{ role: "compactionSummary", summary, tokensBefore: 184320, timestamp: 1 },
					undefined,
					1,
					[],
					undefined,
					undefined,
					compactView,
				),
			"[compaction]",
			"Compacted from 184,320 tokens",
		],
		[
			"branch summary",
			(compactView: boolean) =>
				new BranchSummaryMessageComponent(
					{ role: "branchSummary", summary, fromId: "e1", timestamp: 1 },
					undefined,
					1,
					[],
					undefined,
					undefined,
					compactView,
				),
			"[branch]",
			"Branch summary",
		],
	] as const)("%s takes two rows until expanded and its normal card otherwise", (_name, create, label, what) => {
		const text = (lines: readonly string[]) => lines.map((line) => stripAnsi(line).trim());
		const preview = [label, `${what} (${keyText("app.tools.expand")} to expand)`];
		const component = create(true);
		const collapsed = () => text(compactRows(component, 60));
		expect(collapsed()).toEqual(preview);
		for (const width of [1, 12]) {
			compactRows(component, width);
		}

		// Standalone card in normal view renders only the Box without a baked-in leading blank row.
		const normal = create(false);
		const card = ["", label, "", preview[1], ""];
		expect(normal.render(60)[0]).not.toBe("");
		expect(text(normal.render(60))).toEqual(card);
		normal.setExpanded(true);
		const full = normal.render(60);
		expect(text(full).slice(0, 3)).toEqual(["", label, ""]);
		expect(text(full)).toContain("detail 11");

		// A click on either row opens the card; a click on the label of the open card closes it.
		for (const row of [0, 1]) {
			click(component, row, 60);
			expect(component.render(60)).toEqual(full);
			click(component, 1, 60);
			expect(collapsed()).toEqual(preview);
		}
		// Ctrl+O reaches the card through setExpanded.
		component.setExpanded(true);
		expect(component.render(60)).toEqual(full);
		component.setExpanded(false);
		// In an open group the two rows follow the heading directly, in "on" and in hybrid.
		for (const mode of [true, "hybrid"] as const) {
			const chat = new ChatContainer();
			chat.setCompactView(mode);
			chat.addChild(component);
			if (mode === true) {
				click(chat, 0, 60);
			}
			expect(text(chat.render(60))).toEqual(["▾ Activity · 1 update", ...preview]);
		}
		// `/compact-view` switches existing cards in place.
		component.setCompactView(false);
		expect(text(component.render(60))).toEqual(card);
		component.setCompactView(true);
		expect(collapsed()).toEqual(preview);
	});

	test("InteractiveMode adds a spacer above summary cards in normal view and collapses it in compact view", async () => {
		const h = await createHarness();
		try {
			const first = h.session.sessionManager.appendMessage({
				role: "user",
				content: "before summary",
				timestamp: 1,
			});
			h.session.sessionManager.branchWithSummary(first, "branch summary body");

			const { view, submit } = await createTestInteractiveView(h, { width: 80, height: 40 });
			renderInitialMessages(view);

			const findLabelRow = (lines: readonly string[]) =>
				lines.findIndex((line) => stripAnsi(line).includes("[branch]"));

			// Normal view: unstyled blank spacer row sits immediately above the Box's styled top padding row.
			const normalLines = view.chatContainer.render(80);
			const normalLabelRow = findLabelRow(normalLines);
			expect(normalLabelRow).toBeGreaterThanOrEqual(2);
			expect(normalLines[normalLabelRow - 2]).toBe("");
			expect(normalLines[normalLabelRow - 1]).not.toBe("");

			// Hybrid compact view: collapsed summary card sits directly below the Activity heading with no blank row.
			await submit("/compact-view hybrid");
			const hybridLines = view.chatContainer.render(80);
			const hybridLabelRow = findLabelRow(hybridLines);
			expect(hybridLabelRow).toBeGreaterThanOrEqual(1);
			expect(stripAnsi(hybridLines[hybridLabelRow - 1]).trim()).toMatch(/^▾ Activity · /);

			// Expanding the summary card in compact view restores its blank spacer row above the Box.
			view.setToolsExpanded(true);
			const expandedLines = view.chatContainer.render(80);
			const expandedLabelRow = findLabelRow(expandedLines);
			expect(expandedLabelRow).toBeGreaterThanOrEqual(2);
			expect(expandedLines[expandedLabelRow - 2]).toBe("");
			expect(expandedLines[expandedLabelRow - 1]).not.toBe("");
		} finally {
			h.cleanup();
		}
	});

	test("ChatContainer exposes child layout for fullscreen lazy image encoding without double-rendering", async () => {
		const terminal = new VirtualTerminal(80, 10);
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true, kittyPlaceholders: true });
		const encoded: string[] = [];
		setAsyncImageTranscoder(async (base64Data) => {
			encoded.push(base64Data);
			return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		});
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			terminal,
			showHardwareCursor: false,
			logDirectory: "/tmp",
		});
		const chat = new ChatContainer();
		chat.addChild(
			new Image(
				"offscreen-img",
				"image/jpeg",
				{ fallbackColor: String },
				{ maxWidthCells: 4, maxHeightCells: 2 },
				{ widthPx: 40, heightPx: 40 },
			),
		);
		for (let i = 0; i < 30; i++) {
			chat.addChild(new Text(`line ${i}`, 0, 0));
		}
		chat.addChild(
			new Image(
				"visible-img",
				"image/jpeg",
				{ fallbackColor: String },
				{ maxWidthCells: 4, maxHeightCells: 2 },
				{ widthPx: 40, heightPx: 40 },
			),
		);
		const renderSpy = vi.spyOn(chat, "render");
		renderer.addChild(chat);
		renderer.start();
		try {
			await terminal.waitForRender(renderer);
			expect(renderSpy).toHaveBeenCalledTimes(1);
			expect(encoded).toContain("visible-img");
			expect(encoded).not.toContain("offscreen-img");
		} finally {
			renderer.stop();
			setAsyncImageTranscoder(undefined);
			resetCapabilitiesCache();
		}
	});

	test("ChatContainer activates deferred MessageImagesContainer local file loads when scrolled into view", async () => {
		const h = await createHarness();
		const shotPath = join(h.tempDir, "shot.png");
		const png1x1 = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
			"base64",
		);
		writeFileSync(shotPath, png1x1);
		const terminal = new VirtualTerminal(80, 10);
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let loadCount = 0;
		let resolveLoad!: () => void;
		const loaded = new Promise<void>((resolve) => {
			resolveLoad = resolve;
		});
		const renderer = new TuiAltScreen(terminal);
		const chat = new ChatContainer();
		const userMsg = new UserMessageComponent(`See ${shotPath}`, undefined, 1, [], undefined, undefined, {
			cwd: h.tempDir,
			showImages: true,
			imageWidthCells: 10,
			deferFileLoad: true,
			onImageLoaded: () => {
				loadCount++;
				resolveLoad();
			},
		});
		chat.addChild(userMsg);
		for (let i = 0; i < 30; i++) {
			chat.addChild(new Text(`line ${i}`, 0, 0));
		}
		renderer.addChild(chat);
		renderer.start();
		try {
			await terminal.waitForRender(renderer);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 40);
			});
			expect(loadCount).toBe(0);

			renderer.scrollToTop();
			renderer.renderNow();
			await loaded;
			expect(loadCount).toBeGreaterThanOrEqual(1);
			expect(userMsg.render(80).some(isImageLine)).toBe(true);
		} finally {
			renderer.stop();
			resetCapabilitiesCache();
			h.cleanup();
		}
	});

	test("fullscreen transcript exit flushes deferred local image reads and async transcodes before printing", async () => {
		const h = await createHarness();
		const png1x1Base64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		// Write a minimal valid JPEG (SOI + SOF0 800x600 + EOI) so Kitty requires async PNG conversion.
		const jpegBytes = Buffer.from([
			0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01,
			0x03, 0x11, 0x01, 0xff, 0xd9,
		]);
		const shotPath = join(h.tempDir, "offscreen-exit.jpg");
		writeFileSync(shotPath, jpegBytes);
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let transcodeCalls = 0;
		setAsyncImageTranscoder(async () => {
			transcodeCalls++;
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 15);
			});
			return png1x1Base64;
		});

		h.session.sessionManager.appendMessage({
			role: "user",
			content: `Check ${shotPath}`,
			timestamp: 1,
		});
		for (let i = 0; i < 30; i++) {
			h.session.sessionManager.appendMessage({
				role: "user",
				content: `filler message ${i}`,
				timestamp: 2 + i,
			});
		}

		const terminal = new VirtualTerminal(80, 12);
		const mode = new InteractiveMode(createTestAgentSessionRuntime(h), { terminal, tuiMode: "fullscreen" });
		const renderer = getInteractiveRenderer(mode);
		const writes: string[] = [];
		const origWrite = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			origWrite(data);
		};
		try {
			await mode.init();
			await terminal.waitForRender(renderer);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 40);
			});
			expect(transcodeCalls).toBe(0);

			writes.length = 0;
			await mode.stop("transcript");
			expect(transcodeCalls).toBe(1);
			const printed = writes.join("");
			expect(printed).toContain("\x1b_G");
			expect(printed).not.toContain("[Image: offscreen-exit.jpg");
		} finally {
			await mode.stop("resume-hint");
			setAsyncImageTranscoder(undefined);
			resetCapabilitiesCache();
			h.cleanup();
		}
	});

	test.each(["boxed", "private"] as const)(
		"prints %s images from historical tool cards first mounted on exit",
		async (kind) => {
			const createImage = () =>
				new Image(
					`historical-${kind}`,
					"image/jpeg",
					{ fallbackColor: String },
					{ filename: `${kind}.jpg` },
					{ widthPx: 800, heightPx: 600 },
				);
			const renderResult = vi.fn<() => Component>(() => {
				if (kind === "boxed") {
					// ToolExecutionComponent puts this inside its content Box.
					return createImage();
				}
				let image: Image | undefined;
				return {
					render: (width) => {
						image ??= createImage();
						return image.render(width);
					},
					invalidate: () => image?.invalidate(),
				};
			});
			const h = await createHarness({
				settings: { quietStartup: true, compactView: false },
				extensionFactories: [
					(pi) => {
						pi.registerTool({ ...createBashToolDefinition("."), renderResult });
					},
				],
			});
			const call = fauxToolCall("bash", { command: "example" });
			h.sessionManager.appendMessage({ role: "user", content: "Show the result", timestamp: 1 });
			h.sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
			h.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "saved result" }],
				isError: false,
				timestamp: 2,
			});
			for (let i = 0; i < 30; i++) {
				h.sessionManager.appendMessage({ role: "user", content: `filler message ${i}`, timestamp: i + 3 });
			}
			const terminal = new VirtualTerminal(80, 12);
			const mode = new InteractiveMode(createTestAgentSessionRuntime(h), { terminal, tuiMode: "fullscreen" });
			const writes: string[] = [];
			const write = terminal.write.bind(terminal);
			terminal.write = (data) => {
				writes.push(data);
				write(data);
			};
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
			const transcode = vi.fn<() => Promise<string>>(async () => png);
			setAsyncImageTranscoder(transcode);
			try {
				await mode.init();
				await terminal.waitForRender(getInteractiveRenderer(mode));
				expect(renderResult).not.toHaveBeenCalled();
				writes.length = 0;
				await mode.stop("transcript");
				expect(transcode).toHaveBeenCalledTimes(1);
				expect(writes.join("")).toContain("\x1b_G");
				expect(writes.join("")).not.toContain(`[Image: ${kind}.jpg`);
			} finally {
				await mode.stop("resume-hint");
				setAsyncImageTranscoder(undefined);
				resetCapabilitiesCache();
				h.cleanup();
			}
		},
	);

	test.each([
		["bash", false],
		["powershell", false],
		["bash", true],
	] as const)(
		"builds the historical %s card with the right renderer phases (overridden: %s)",
		async (name, overridden) => {
			const definition = name === "bash" ? createBashToolDefinition(".") : createPowerShellToolDefinition(".");
			const customRenderCall = vi.fn<() => Component>(() => new Text("overridden"));
			const h = await createHarness({
				extensionFactories: [
					(pi) => {
						if (overridden) {
							pi.registerTool({ ...definition, renderCall: customRenderCall });
						} else {
							pi.registerTool(definition);
						}
					},
				],
			});
			const call = fauxToolCall(name, { command: "example" });
			h.sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
			h.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: name,
				content: [{ type: "text", text: "saved result" }],
				isError: false,
				timestamp: 2,
			});
			const setExpanded = vi.spyOn(ToolExecutionComponent.prototype, "setExpanded");
			const updateResult = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
			try {
				const { view } = await createTestInteractiveView(h);
				const registered = h.session.getToolDefinition(name);
				expect(registered).toBeDefined();
				expect(canRenderCompletedToolDirectly(name, registered)).toBe(!overridden);
				renderInitialMessages(view);
				expect(view.chatContainer.children.some((child) => child instanceof ToolExecutionComponent)).toBe(true);
				expect(setExpanded).toHaveBeenCalledTimes(overridden ? 1 : 0);
				expect(updateResult).toHaveBeenCalledTimes(1);
				expect(customRenderCall).toHaveBeenCalledTimes(overridden ? 3 : 0);
			} finally {
				setExpanded.mockRestore();
				updateResult.mockRestore();
				h.cleanup();
			}
		},
	);
});
