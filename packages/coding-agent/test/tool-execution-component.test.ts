// vitest: isolated (installs the syntax renderer in module state)
import { join, resolve } from "node:path";
import {
	CHILD_LAYOUT,
	Container,
	Image,
	resetCapabilitiesCache,
	Spacer,
	setAsyncImageTranscoder,
	setCapabilities,
	setKeybindings,
	Text,
	type TUI,
	TuiAltScreen,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { getReadmePath } from "../src/config.ts";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { setCodeRenderer } from "../src/core/theme/code.ts";
import { syntaxRenderer } from "../src/core/theme/highlight.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import { type BashOperations, createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createReadTool, createReadToolDefinition } from "../src/core/tools/read.ts";
import { withBuiltInRenderers } from "../src/core/tools/renderers/index.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";
import { ToolExecutionComponent, type ToolRenderers } from "../src/modes/interactive/components/tool-execution.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createBaseToolDefinition(name = "custom_tool"): ToolDefinition {
	return {
		name,
		label: name,
		description: "custom tool",
		parameters: Type.Any(),
		execute: async () => ({
			content: [{ type: "text", text: "ok" }],
			details: {},
		}),
	};
}

// Small 2x2 blue JPEG image
const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

function createFakeTui(): TUI {
	return {
		requestRender: () => {},
	} as unknown as TUI;
}

describe("ToolExecutionComponent parity", () => {
	beforeAll(() => {
		initTheme("dark");
		// The default keys, so a hint names ctrl+o.
		setKeybindings(new KeybindingsManager());
	});
	afterEach(() => {
		resetCapabilitiesCache();
		setAsyncImageTranscoder(undefined);
		vi.useRealTimers();
	});

	test("builds a historical card once with its saved result and expansion state", () => {
		const renderers: ToolRenderers = {
			renderCall: vi.fn(
				(_args, _theme, context) =>
					new Text(`${context.expanded ? "expanded" : "collapsed"} ${context.isPartial ? "pending" : "saved"}`),
			),
			renderResult: vi.fn(() => new Text("saved output")),
		};
		const result = { content: [{ type: "text" as const, text: "saved output" }], isError: false };
		const previous = new ToolExecutionComponent("example", "id", {}, {}, renderers, createFakeTui(), ".");
		previous.setExpanded(true);
		previous.updateResult(result);
		const expected = previous.render(80);
		vi.clearAllMocks();
		const historical = new ToolExecutionComponent(
			"example",
			"id",
			{},
			{ expanded: true, deferDisplay: true },
			renderers,
			createFakeTui(),
			".",
		);
		historical.updateResult(result);
		expect(historical.render(80)).toEqual(expected);
		expect(renderers.renderCall).toHaveBeenCalledTimes(1);
		expect(renderers.renderResult).toHaveBeenCalledTimes(1);
	});

	test("disposes replaced renderer rows, including on throw, but keeps reused rows alive", () => {
		const row = (text: string) => Object.assign(new Text(text), { dispose: vi.fn() });
		const oldCall = row("old call");
		const oldResult = row("old result");
		const newCall = row("new call");
		const newResult = row("new result");
		let phase: "reuse" | "replace" | "throw" = "reuse";
		const renderers: ToolRenderers = {
			renderCall: (_args, _theme, { lastComponent }) => {
				if (phase === "throw") throw new Error("call render failed");
				return phase === "replace" ? newCall : (lastComponent ?? oldCall);
			},
			renderResult: (_result, _options, _theme, { lastComponent }) => {
				if (phase === "throw") throw new Error("result render failed");
				return phase === "replace" ? newResult : (lastComponent ?? oldResult);
			},
		};
		const component = new ToolExecutionComponent("example", "id", {}, {}, renderers, createFakeTui(), ".");
		component.updateResult({ content: [{ type: "text", text: "fallback result" }], isError: false });
		component.setExpanded(true);
		expect(oldCall.dispose).not.toHaveBeenCalled();
		expect(oldResult.dispose).not.toHaveBeenCalled();

		phase = "replace";
		component.setExpanded(false);
		expect(oldCall.dispose).toHaveBeenCalledOnce();
		expect(oldResult.dispose).toHaveBeenCalledOnce();
		expect(newCall.dispose).not.toHaveBeenCalled();
		expect(newResult.dispose).not.toHaveBeenCalled();

		phase = "throw";
		component.setExpanded(true);
		expect(newCall.dispose).toHaveBeenCalledOnce();
		expect(newResult.dispose).toHaveBeenCalledOnce();
		expect(stripAnsi(component.render(80).join("\n"))).toContain("fallback result");
		component.dispose();
		expect(newCall.dispose).toHaveBeenCalledOnce();
		expect(newResult.dispose).toHaveBeenCalledOnce();
	});

	test("activates self-shell tool images at their rendered rows", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const encoded: string[] = [];
		setAsyncImageTranscoder((data) => {
			encoded.push(data);
			return Promise.resolve(null);
		});
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderShell: "self",
			renderCall: () => new Text("call\nsecond", 0, 0),
		};
		const component = new ToolExecutionComponent("custom_tool", "id", {}, {}, toolDefinition, createFakeTui(), ".");
		component.updateResult({ content: [{ type: "image", data: TINY_JPEG, mimeType: "image/jpeg" }], isError: false });
		const transcript = new Container();
		transcript.addChild(component);
		transcript.addChild(new Spacer(30));
		const tui = new TuiAltScreen(new VirtualTerminal(80, 3));
		tui.addChild(transcript);
		tui.start();
		try {
			tui.renderNow();
			expect(encoded).toEqual([]);
			const layout = component[CHILD_LAYOUT]()!;
			const index = layout.children.findIndex((child) => child instanceof Image);
			expect(index).toBeGreaterThanOrEqual(0);
			const imageRow = layout.paddingTop + layout.heights.slice(0, index).reduce((sum, height) => sum + height, 0);
			expect(imageRow).toBe(4);
			tui.scrollToTop();
			tui.renderNow();
			expect(encoded).toEqual([TINY_JPEG]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	// Issue #10292: the component loads the PNG transcoder itself, so this works in any TUI host.
	// Issue #8577: a replaced partial image must not resurface.
	test("converts non-PNG tool images once the transcoder loads", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const component = new ToolExecutionComponent("tool", "id", {}, {}, undefined, createFakeTui(), process.cwd());
		component.updateResult(
			{ content: [{ type: "image", data: "cGFydGlhbA==", mimeType: "image/jpeg" }], isError: false },
			true,
		);
		component.updateResult({ content: [{ type: "image", data: TINY_JPEG, mimeType: "image/jpeg" }], isError: false });

		await vi.waitFor(() => expect(component.render(120).join("\n")).toContain(";iVBORw0KGgo"));
		const rendered = component.render(120).join("\n");
		expect(rendered).not.toContain("cGFydGlhbA==");

		// Invalidation reuses the converted Image, so the Kitty image ID stays the same.
		component.invalidate();
		expect(component.render(120).join("\n")).toBe(rendered);

		// Collapsing and re-expanding in compact view also preserves the Image and Kitty image ID.
		component.setCompactView(true);
		component.setExpanded(false);
		expect(component.render(120).join("\n")).not.toContain(";iVBORw0KGgo");
		component.setExpanded(true);
		expect(component.render(120).join("\n")).toBe(rendered);

		// Replacing the result while collapsed discards the retained Image.
		component.setExpanded(false);
		component.updateResult({ content: [{ type: "text", text: "replaced" }], isError: false });
		component.setExpanded(true);
		expect(component.render(120).join("\n")).not.toContain(";iVBORw0KGgo");
	});

	test("coalesces invalidations until a hidden tool's next render", () => {
		let label = "first";
		const renderResult = vi.fn(() => new Text(label, 0, 0));
		const definition = { ...createBaseToolDefinition(), renderResult };
		const component = new ToolExecutionComponent("custom_tool", "id", {}, {}, definition, createFakeTui(), ".");
		component.updateResult({ content: [], isError: false });
		expect(component.render(80).join("\n")).toContain("first");
		renderResult.mockClear();
		label = "second";
		component.invalidate();
		component.invalidate();
		expect(renderResult).not.toHaveBeenCalled();
		expect(component.render(80).join("\n")).toContain("second");
		expect(renderResult).toHaveBeenCalledTimes(1);
	});

	test("stacks custom call and result renderers like the old implementation", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderCall: () => new Text("custom call", 0, 0),
			renderResult: () => new Text("custom result", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-1",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		expect(stripAnsi(component.render(120).join("\n"))).toContain("custom call");

		component.updateResult(
			{
				content: [{ type: "text", text: "done" }],
				details: {},
				isError: false,
			},
			false,
		);

		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("custom call");
		expect(rendered).toContain("custom result");
	});

	test("self-rendered empty tool rows take no layout space", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderShell: "self",
			renderCall: () => new Text("", 0, 0),
			renderResult: () => new Text("", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-empty-self-render",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		expect(component.render(120)).toEqual([]);

		component.updateResult(
			{
				content: [],
				details: {},
				isError: false,
			},
			false,
		);

		expect(component.render(120)).toEqual([]);
	});

	test("uses built-in rendering for built-in overrides without custom renderers", () => {
		const overrideDefinition: ToolDefinition = {
			...createBaseToolDefinition("edit"),
		};

		const component = new ToolExecutionComponent(
			"edit",
			"tool-2",
			{ path: "README.md", oldText: "before", newText: "after" },
			{},
			withBuiltInRenderers("edit", overrideDefinition),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [], details: { diff: "+1 after", firstChangedLine: 1 }, isError: false });
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("edit");
		expect(rendered).toContain("README.md");
		expect(rendered).not.toContain(":1");
	});

	test("preserves legacy file_path rendering compatibility for built-in tools", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-3",
			{ file_path: "README.md" },
			{},
			undefined,
			createFakeTui(),
			process.cwd(),
		);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("read");
		expect(rendered).toContain("README.md");
	});

	test("bash execute emits an initial empty partial update before output arrives", async () => {
		const updates: Array<{ content: Array<{ type: string; text?: string }>; details?: unknown }> = [];
		const operations: BashOperations = {
			exec: async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				return { exitCode: 0 };
			},
		};
		const tool = createBashToolDefinition(process.cwd(), { operations, exposeSessionEnvironment: false });
		const promise = tool.execute(
			"tool-bash-1",
			{ command: "sleep 10" },
			undefined,
			(update) => updates.push(update as { content: Array<{ type: string; text?: string }>; details?: unknown }),
			{} as never,
		);
		expect(updates).toEqual([{ content: [], details: undefined }]);
		await promise;
	});

	test("bash renderer does not duplicate final full output truncation details", async () => {
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (let i = 1; i <= 4000; i++) {
					onData(Buffer.from(`line-${String(i).padStart(4, "0")}\n`));
				}
				return { exitCode: 0 };
			},
		};
		const tool = createBashToolDefinition(process.cwd(), { operations, exposeSessionEnvironment: false });
		const result = await tool.execute(
			"tool-bash-1b",
			{ command: "generate output" },
			undefined,
			undefined,
			{} as never,
		);
		const component = new ToolExecutionComponent(
			"bash",
			"tool-bash-1b",
			{ command: "generate output" },
			{},
			tool,
			createFakeTui(),
			process.cwd(),
		);
		component.setExpanded(true);
		component.updateResult({ ...result, isError: false }, false);

		const rendered = stripAnsi(component.render(200).join("\n"));
		expect(rendered.match(/Full output:/g)?.length ?? 0).toBe(1);
		expect(rendered).toMatch(/line-4000[^\n]*\n[^\S\n]*\n \[Full output:/);
		expect(rendered).not.toMatch(/line-4000[^\n]*\n[^\S\n]*\n[^\S\n]*\n \[Full output:/);
		expect(rendered).toContain("Truncated: showing 2000 of 4000 lines");
		expect(rendered).not.toContain("[Showing lines 2001-4000 of 4000. Full output:");
	});

	// Issue #9628: keep short durations precise and make long shell durations readable.
	test.each([
		{ ms: 0, formatted: "0.0s" },
		{ ms: 4_200, formatted: "4.2s" },
		{ ms: 59_900, formatted: "59.9s" },
		{ ms: 59_999, formatted: "60.0s" },
		{ ms: 60_000, formatted: "1m 0s" },
		{ ms: 90_900, formatted: "1m 30s" },
		{ ms: 1_592_200, formatted: "26m 32s" },
		{ ms: 3_599_999, formatted: "59m 59s" },
		{ ms: 3_600_000, formatted: "1h 0m 0s" },
		{ ms: 7_384_900, formatted: "2h 3m 4s" },
	])("bash renderer formats $ms ms as $formatted while running and after completion", ({ ms, formatted }) => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const component = new ToolExecutionComponent(
			"bash",
			"tool-bash-duration",
			{ command: "long-running-command" },
			{},
			createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false }),
			createFakeTui(),
			process.cwd(),
		);
		component.markExecutionStarted();
		component.updateResult({ content: [], isError: false }, true);

		vi.advanceTimersByTime(ms);
		component.invalidate();
		const running = stripAnsi(component.render(120).join("\n"));

		component.updateResult({ content: [], isError: false }, false);
		const completed = stripAnsi(component.render(120).join("\n"));

		vi.advanceTimersByTime(1_000);
		component.invalidate();
		expect(stripAnsi(component.render(120).join("\n"))).toBe(completed);
		expect(running).toContain(`Elapsed ${formatted}`);
		expect(completed).toContain(`Took ${formatted}`);
	});

	// #10549
	test("bash renderer shows a result's recorded duration, also for a result restored without a live start", () => {
		const render = (live: boolean): string => {
			vi.useFakeTimers();
			vi.setSystemTime(0);
			const component = new ToolExecutionComponent(
				"bash",
				"tool-bash-recorded",
				{ command: "sleep 4" },
				{},
				createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false }),
				createFakeTui(),
				process.cwd(),
			);
			if (live) {
				component.markExecutionStarted();
				component.updateResult({ content: [], isError: false }, true);
				// The wall clock jumps; the recorded duration does not.
				vi.advanceTimersByTime(3_600_000);
			}
			component.updateResult({ content: [], isError: false, durationMs: 4_200 }, false);
			return stripAnsi(component.render(120).join("\n"));
		};
		expect(render(true)).toContain("Took 4.2s");
		expect(render(false)).toContain("Took 4.2s");
	});

	test("dispose() stops live tool timer intervals and prevents setExpanded() from restarting them", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		let renderRequests = 0;
		const ui = createFakeTui();
		ui.requestRender = () => {
			renderRequests++;
		};
		const component = new ToolExecutionComponent(
			"bash",
			"tool-bash-dispose",
			{ command: "sleep 10" },
			{},
			createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false }),
			ui,
			process.cwd(),
		);
		component.markExecutionStarted();
		component.updateResult({ content: [{ type: "text", text: "running..." }], isError: false }, true);

		const beforeTick = renderRequests;
		vi.advanceTimersByTime(1_000);
		expect(renderRequests).toBeGreaterThan(beforeTick);

		component.dispose();
		const afterDispose = renderRequests;
		vi.advanceTimersByTime(5_000);
		expect(renderRequests).toBe(afterDispose);

		// Expanding a disposed row that remained in the transcript must not restart the 1s timer.
		component.setExpanded(true);
		const afterExpand = renderRequests;
		vi.advanceTimersByTime(5_000);
		expect(renderRequests).toBe(afterExpand);
	});

	test("does not duplicate built-in headers when passed the active built-in definition", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-4",
			{ path: "README.md" },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered.match(/\bread\b/g)?.length ?? 0).toBe(1);
	});

	// Issue #9996: strict tool schemas make models send null for omitted optional fields.
	test("renders read calls with null offset and limit as full-file reads", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-read-null-range",
			{ path: "src/example.ts", offset: null, limit: null },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("read src/example.ts");
		expect(rendered).not.toContain("src/example.ts:");
	});

	test("inherits missing built-in result renderer slot from the built-in tool", () => {
		const overrideDefinition: ToolDefinition = {
			...createBaseToolDefinition("read"),
			renderCall: () => new Text("override call", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"read",
			"tool-4b",
			{ path: "notes.txt" },
			{},
			withBuiltInRenderers("read", overrideDefinition),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		component.setExpanded(true);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("override call");
		expect(rendered).toContain("hello");
	});

	test("inherits missing built-in call renderer slot from the built-in tool", () => {
		const overrideDefinition: ToolDefinition = {
			...createBaseToolDefinition("read"),
			renderResult: () => new Text("override result", 0, 0),
		};

		const component = new ToolExecutionComponent(
			"read",
			"tool-4c",
			{ path: "README.md" },
			{},
			withBuiltInRenderers("read", overrideDefinition),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("read");
		expect(rendered).toContain("README.md");
		expect(rendered).toContain("override result");
	});

	test("uses custom renderers for built-in overrides that reuse built-in definition parameters", () => {
		const builtInDefinition = createReadToolDefinition(process.cwd());
		const component = new ToolExecutionComponent(
			"read",
			"tool-4d",
			{ path: "README.md" },
			{},
			{
				...builtInDefinition,
				renderCall: () => new Text("override call", 0, 0),
				renderResult: () => new Text("override result", 0, 0),
			},
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("override call");
		expect(rendered).toContain("override result");
		expect(rendered).not.toContain("read README.md");
	});

	test("uses custom renderers for built-in overrides that reuse wrapped built-in tool parameters", () => {
		const builtInTool = createReadTool(process.cwd());
		const component = new ToolExecutionComponent(
			"read",
			"tool-4e",
			{ path: "README.md" },
			{},
			{
				...createBaseToolDefinition("read"),
				parameters: builtInTool.parameters,
				renderCall: () => new Text("wrapped override call", 0, 0),
				renderResult: () => new Text("wrapped override result", 0, 0),
			},
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "hello" }], details: undefined, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("wrapped override call");
		expect(rendered).toContain("wrapped override result");
	});

	test("shares renderer state across custom call and result slots", () => {
		type RenderState = { token?: string };
		const toolDefinition: ToolDefinition<any, unknown, RenderState> = {
			...createBaseToolDefinition(),
			renderCall: (_args, _theme, context) => {
				context.state.token ??= "shared-token";
				return new Text(`custom call ${context.state.token}`, 0, 0);
			},
			renderResult: (_result, _options, _theme, context) => {
				return new Text(`custom result ${context.state.token}`, 0, 0);
			},
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-5",
			{},
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "done" }], details: {}, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("custom call shared-token");
		expect(rendered).toContain("custom result shared-token");
	});

	test("exposes args in render result context", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
			renderCall: () => new Text("call", 0, 0),
			renderResult: (_result, _options, _theme, context) =>
				new Text(`arg:${String((context.args as { foo: string }).foo)}`, 0, 0),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-5b",
			{ foo: "bar" },
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "done" }], details: {}, isError: false }, false);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("arg:bar");
	});

	test("shows arguments in the fallback call header", () => {
		const longValue = "x".repeat(200);
		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-args",
			{ query: "pi", long: longValue, text: "line one\nline two" },
			{},
			createBaseToolDefinition(),
			createFakeTui(),
			process.cwd(),
		);

		const collapsed = stripAnsi(component.render(300).join("\n"));
		expect(collapsed).toContain('custom_tool query="pi" long="xxx');
		expect(collapsed).toContain("...");
		expect(collapsed).not.toContain(longValue);
		// The header hides argument text, so the row below it names the key that shows it.
		const textRows = (card: ToolExecutionComponent) =>
			card
				.render(300)
				.map((line) => stripAnsi(line).trim())
				.filter((line) => line !== "");
		expect(textRows(component)).toEqual([`custom_tool query="pi" long="${"x".repeat(80)}...`, "(ctrl+o to expand)"]);

		component.setExpanded(true);
		const expanded = stripAnsi(component.render(300).join("\n"));
		expect(expanded).toContain("  query: pi");
		expect(expanded).toContain(longValue);
		expect(expanded).not.toContain("to expand");
		const expandedLines = expanded.split("\n").map((line) => line.trimEnd());
		const textLine = expandedLines.findIndex((line) => line.endsWith("  text: line one"));
		expect(textLine).toBeGreaterThan(-1);
		expect(expandedLines[textLine + 1]).toMatch(/^\s+ {4}line two$/);

		// A header that shows every argument hides nothing: no hint.
		const whole = new ToolExecutionComponent(
			"custom_tool",
			"tool-short-args",
			{ query: "pi", text: "line one\nline two" },
			{},
			createBaseToolDefinition(),
			createFakeTui(),
			process.cwd(),
		);
		expect(textRows(whole)).toEqual(['custom_tool query="pi" text="line one\\nline two"']);
	});

	test("collapses fallback results until expanded", () => {
		const toolDefinition: ToolDefinition = {
			...createBaseToolDefinition(),
		};

		const component = new ToolExecutionComponent(
			"custom_tool",
			"tool-6",
			{ foo: "bar" },
			{},
			toolDefinition,
			createFakeTui(),
			process.cwd(),
		);
		const output = Array.from({ length: 15 }, (_, index) => `line-${index + 1}`).join("\n");
		component.updateResult({ content: [{ type: "text", text: output }], details: {}, isError: false }, false);

		const collapsed = stripAnsi(component.render(120).join("\n"));
		expect(collapsed).toContain("custom_tool");
		expect(collapsed).toContain("line-10");
		expect(collapsed).not.toContain("line-11");
		expect(collapsed).toContain("5 more lines");
		expect(collapsed).toContain("to expand");

		component.setExpanded(true);
		const expanded = stripAnsi(component.render(120).join("\n"));
		expect(expanded).toContain("line-15");
		expect(expanded).not.toContain("more lines");
	});

	// The preview counts screen rows, as the cards with a renderer do: a long line wraps, so ten text lines
	// can fill the screen.
	test("limits a collapsed fallback result to ten rows after wrapping", () => {
		const throwing: ToolRenderers = {
			renderCall: () => {
				throw new Error("call renderer failed");
			},
			renderResult: () => {
				throw new Error("result renderer failed");
			},
		};
		const create = (definition: ToolRenderers | undefined, text: string, isError = false) => {
			const component = new ToolExecutionComponent(
				"custom_tool",
				"tool-rows",
				{},
				{},
				definition,
				createFakeTui(),
				process.cwd(),
			);
			component.updateResult({ content: [{ type: "text", text }], isError }, false);
			return component;
		};
		const rows = (component: ToolExecutionComponent) => component.render(80).map((line) => stripAnsi(line).trimEnd());
		// Four text lines of 60 words: each wraps over several rows of the 78 columns inside the card.
		const line = (index: number) => Array.from({ length: 60 }, (_, word) => `w${index}-${word}`).join(" ");
		const wrapping = [0, 1, 2, 3].map(line).join("\n");
		const whole = create({}, wrapping);
		whole.setExpanded(true);
		// The expanded card: a blank row, a padding row, the title, the output and a padding row.
		const wrappedRows = rows(whole).length - 4;
		expect(wrappedRows).toBeGreaterThan(10);

		for (const definition of [{}, undefined, throwing]) {
			for (const isError of [false, true]) {
				const component = create(definition, wrapping, isError);
				// A blank row, a padding row, the title, ten output rows, the hint and a padding row.
				const collapsed = rows(component);
				expect(collapsed).toHaveLength(15);
				expect(collapsed[2]).toBe(" custom_tool");
				expect(collapsed[3]).toMatch(/^ w0-0 w0-1 /);
				expect(collapsed[13]).toBe(` ... (${wrappedRows - 10} more lines, ctrl+o to expand)`);

				component.setExpanded(true);
				const expanded = rows(component);
				expect(expanded).toHaveLength(wrappedRows + 4);
				expect(expanded.slice(0, 13)).toEqual(collapsed.slice(0, 13));
				expect(expanded.join("\n")).toContain("w3-59");
				expect(expanded.join("\n")).not.toContain("to expand");
			}
		}

		// Ten rows hide nothing: the collapsed card is the expanded card, without a hint.
		const tenLines = Array.from({ length: 10 }, (_, index) => `line-${index + 1}`).join("\n");
		const short = create({}, tenLines);
		const collapsed = rows(short);
		expect(collapsed).toHaveLength(14);
		expect(collapsed.join("\n")).not.toContain("to expand");
		short.setExpanded(true);
		expect(rows(short)).toEqual(collapsed);
	});

	// A saved call of a tool that is no longer registered has no definition in the session that shows it.
	test("draws a tool without a definition like a definition without renderers", () => {
		// Shape of recorded `agent_browser_code` calls: a script on one long line and a long text result.
		const script = `const page = await browser.open("https://example.com/${"path/".repeat(60)}"); return page.title();`;
		const args = { code: script, timeoutMs: 30000 };
		const output = Array.from({ length: 40 }, (_, index) => `step ${index + 1}: ok`).join("\n");
		const create = (definition: ToolRenderers | undefined, toolArgs: unknown = args) =>
			new ToolExecutionComponent(
				"agent_browser_code",
				"tool-retired",
				toolArgs,
				{},
				definition,
				createFakeTui(),
				process.cwd(),
			);
		const states = (definition: ToolRenderers | undefined) => {
			const component = create(definition);
			const pending = component.render(120);
			component.updateResult({ content: [{ type: "text", text: output }], isError: false }, false);
			const collapsed = component.render(120);
			component.setExpanded(true);
			const expanded = component.render(120);
			component.setExpanded(false);
			component.updateResult({
				content: [{ type: "text", text: "Tool agent_browser_code not found" }],
				isError: true,
			});
			return { pending, collapsed, expanded, error: component.render(120) };
		};
		const card = states(undefined);
		expect(card).toEqual(states({}));

		// Collapsed: a blank row, two padding rows, the cut arguments on two title rows, their hint, ten output rows
		// and the hint.
		const collapsed = stripAnsi(card.collapsed.join("\n"));
		expect(card.collapsed).toHaveLength(17);
		expect(collapsed).toContain('agent_browser_code code="const page');
		expect(collapsed).not.toContain("page.title()");
		expect(stripAnsi(card.collapsed[4]).trim()).toBe("(ctrl+o to expand)");
		expect(stripAnsi(card.pending.join("\n"))).toContain("(ctrl+o to expand)");
		expect(collapsed).toContain("step 10: ok");
		expect(collapsed).not.toContain("step 11: ok");
		expect(collapsed).toContain("... (30 more lines,");
		expect(collapsed).toContain("to expand)");

		const expanded = stripAnsi(card.expanded.join("\n")).replace(/\s+/g, "");
		expect(expanded).toContain(script.replace(/\s+/g, ""));
		expect(expanded).toContain("timeoutMs:30000");
		expect(expanded).toContain("step40:ok");
		expect(expanded).not.toContain("toexpand");

		// Nothing hidden: no hint.
		const short = create(undefined, { enable: ["browser"] });
		short.updateResult({ content: [{ type: "text", text: "Enabled 1 tool" }], isError: false });
		const shortLines = short.render(120);
		expect(stripAnsi(shortLines.join("\n"))).toContain('agent_browser_code enable=["browser"]');
		expect(stripAnsi(shortLines.join("\n"))).toContain("Enabled 1 tool");
		expect(stripAnsi(shortLines.join("\n"))).not.toContain("to expand");

		// A click expands the card, like Ctrl+O.
		const clicked = create(undefined);
		clicked.updateResult({ content: [{ type: "text", text: output }], isError: false });
		const lines = clicked.render(120);
		const row = lines.findIndex((line) => stripAnsi(line).includes("step 1: ok"));
		const event: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 2,
			y: row,
			screenX: 2,
			screenY: row,
			width: 120,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		};
		expect(clicked.handleMouse(event)?.handled).toBe(true);
		expect(clicked.render(120)).toEqual(card.expanded);
	});

	test("trims trailing blank display lines from write previews", () => {
		const component = new ToolExecutionComponent(
			"write",
			"tool-7",
			{ path: "README.md", content: "one\ntwo\n" },
			{},
			createWriteToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("one");
		expect(rendered).toContain("two");
		expect(rendered).not.toContain("two\n\n");
	});

	test("preserves collapsed write colors that depend on syntax after the preview", () => {
		setCodeRenderer(syntaxRenderer);
		const component = new ToolExecutionComponent(
			"write",
			"write-preview",
			{ path: "file.js", content: `${"// filler\n".repeat(9)}const foo\n = (x) => x;` },
			{ deferDisplay: true },
			createWriteToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [], isError: false });
		const rendered = component.render(120).join("\n");
		expect(rendered).toContain(theme.fg("syntaxFunction", "foo"));
		expect(rendered).not.toContain("= (x) => x;");
	});

	test("reuses expanded read highlighting across collapse and re-expansion", () => {
		setCodeRenderer(syntaxRenderer);
		const highlight = vi.spyOn(syntaxRenderer, "highlight");
		try {
			const component = new ToolExecutionComponent(
				"read",
				"read-preview",
				{ path: "file.js" },
				{ expanded: true, deferDisplay: true },
				createReadToolDefinition(process.cwd()),
				createFakeTui(),
				process.cwd(),
			);
			component.updateResult({ content: [{ type: "text", text: "const x = 2;" }], isError: false });
			const expanded = component.render(120);
			component.setExpanded(false);
			expect(component.render(120)).not.toEqual(expanded);
			component.setExpanded(true);
			expect(component.render(120)).toEqual(expanded);
			expect(highlight).toHaveBeenCalledTimes(1);
		} finally {
			highlight.mockRestore();
		}
	});

	// #9265: every argument delta re-ran the call renderer; a streamed `write` re-highlighted its whole content each time.
	test("renders streamed partial arguments once per frame, with the latest arguments", () => {
		const write = createWriteToolDefinition(process.cwd());
		let renderCalls = 0;
		const counted: typeof write = {
			...write,
			renderCall: (...args) => {
				renderCalls++;
				return write.renderCall!(...args);
			},
		};
		let renderRequests = 0;
		const tui = { requestRender: () => renderRequests++ } as unknown as TUI;
		const component = new ToolExecutionComponent("write", "tool-9", {}, {}, counted, tui, ".");
		const lines = Array.from({ length: 200 }, (_, index) => `const line${index} = ${index};`);
		const callsBefore = renderCalls;
		let content = "";
		for (const line of lines) {
			content += `${line}\n`;
			component.updateArgs({ path: "src/file.ts", content });
		}
		expect(renderCalls).toBe(callsBefore);
		expect(renderRequests).toBeGreaterThan(0);

		const streamed = stripAnsi(component.render(120).join("\n"));
		expect(renderCalls - callsBefore).toBe(1);
		// The same preview as rendering the final arguments directly.
		const direct = new ToolExecutionComponent(
			"write",
			"tool-10",
			{ path: "src/file.ts", content },
			{},
			write,
			tui,
			".",
		);
		expect(streamed).toBe(stripAnsi(direct.render(120).join("\n")));

		// More deltas before the next frame: one more renderer run, which shows them all.
		component.updateArgs({ path: "src/file.ts", content: `${content}const tail = 1;\n` });
		const final = { path: "src/file.ts", content: `${content}const tail = 2;\n` };
		component.updateArgs(final);
		const next = stripAnsi(component.render(120).join("\n"));
		expect(renderCalls - callsBefore).toBe(2);
		expect(next).toContain("201 total");
		expect(next).toBe(
			stripAnsi(new ToolExecutionComponent("write", "t", final, {}, write, tui, ".").render(120).join("\n")),
		);
		// Rendering again without new arguments does not run the renderer.
		component.render(120);
		expect(renderCalls - callsBefore).toBe(2);
	});

	test("trims trailing blank display lines from read results", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-8",
			{ path: "notes.txt" },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult(
			{ content: [{ type: "text", text: "one\ntwo\n" }], details: undefined, isError: false },
			false,
		);
		component.setExpanded(true);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("one");
		expect(rendered).toContain("two");
		expect(rendered).not.toContain("two\n\n");
	});

	test("does not syntax-highlight read errors based on the requested file path", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-read-error-highlighting",
			{ path: "config.exs", offset: 120, limit: 130 },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		const error = "Offset 120 is beyond end of file (96 lines total)";
		component.updateResult({ content: [{ type: "text", text: error }], details: undefined, isError: true }, false);

		const rendered = component.render(120).join("\n");
		expect(stripAnsi(rendered)).toContain(error);
		expect(rendered).toContain(theme.fg("toolOutput", error));
	});

	test("expands a collapsed tool result when clicked", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-click-expand",
			{ path: "notes.txt" },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult(
			{ content: [{ type: "text", text: "hidden content" }], details: undefined, isError: false },
			false,
		);
		const width = 120;
		const lines = component.render(width);
		const resultRow = lines.findIndex((line) => stripAnsi(line).includes("notes.txt"));
		expect(resultRow).toBeGreaterThanOrEqual(0);
		const event: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 2,
			y: resultRow,
			screenX: 2,
			screenY: resultRow,
			width,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		};
		expect(component.handleMouse(event)?.handled).toBe(true);
		expect(stripAnsi(component.render(width).join("\n"))).toContain("hidden content");
	});

	test("shows the reason a selected page was omitted and keeps the saved document label on expansion", () => {
		const component = new ToolExecutionComponent(
			"read",
			"read-page",
			{ path: "notes.pdf", offset: 3, limit: 1 },
			{ showImages: false },
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		const doc = {
			type: "document" as const,
			filename: "/private/notes.pdf",
			mimeType: "application/pdf",
			options: { startPage: 3, endPage: 3 },
			data: "JVBERi0=",
		};
		component.updateResult({
			content: [doc],
			details: {
				documentUnsupportedByModel: "example",
				documentUnsupportedReason: "document page ranges require Gemini",
			},
			isError: false,
		});
		const collapsed = stripAnsi(component.render(160).join("\n"));
		expect(collapsed).toContain("example");
		expect(collapsed).toContain("document page ranges require Gemini");
		component.setExpanded(true);
		const expanded = stripAnsi(component.render(160).join("\n"));
		expect(expanded).toContain("[Document: notes.pdf, page 3]");
		expect(expanded).not.toMatch(/JVBERi0=|\/private\//);
	});

	test("renders video labels without opening files and keeps the read warning visible while collapsed", () => {
		const video = {
			type: "video",
			mimeType: "video/mp4",
			source: { kind: "file", path: "/private/canonical.mp4", size: 10, mtimeMs: 123 },
		};
		for (const definition of [createReadToolDefinition(process.cwd()), createBaseToolDefinition()]) {
			const component = new ToolExecutionComponent(
				definition.name,
				"video-result",
				{ path: "clip.mp4" },
				{ showImages: false },
				definition,
				createFakeTui(),
				process.cwd(),
			);
			component.updateResult({
				content: [video],
				details: { videoUnsupportedByModel: "test-model" },
				isError: false,
			});
			if (definition.name === "read") {
				expect(stripAnsi(component.render(120).join("\n"))).toContain(
					"[test-model does not support video; it saw a placeholder instead]",
				);
			}
			component.setExpanded(true);
			const expanded = stripAnsi(component.render(120).join("\n"));
			expect(expanded).toContain("[Video: video/mp4]");
			expect(expanded).not.toContain(video.source.path);
		}
	});

	test("collapses ordinary read results until expanded", () => {
		const component = new ToolExecutionComponent(
			"read",
			"tool-ordinary-read-collapsed",
			{ path: "notes.txt" },
			{},
			createReadToolDefinition(process.cwd()),
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult(
			{ content: [{ type: "text", text: "hidden content" }], details: undefined, isError: false },
			false,
		);

		const collapsed = stripAnsi(component.render(120).join("\n"));
		expect(collapsed).toContain("read");
		expect(collapsed).toContain("notes.txt");
		expect(collapsed).not.toContain("hidden content");

		component.setExpanded(true);
		const expanded = stripAnsi(component.render(120).join("\n"));
		expect(expanded).toContain("hidden content");
	});

	for (const scenario of [
		{
			title: "SKILL.md",
			path: join(process.cwd(), "attio", "SKILL.md"),
			content: "---\nname: attio\ndescription: CRM helper\n---\n\n# Hidden skill instructions",
			compact: "[skill] attio",
			hidden: "Hidden skill instructions",
			absent: "read skill attio",
		},
		{
			title: "AGENTS.md",
			path: join(process.cwd(), ".pi", "AGENTS.md"),
			content: "Hidden resource instructions",
			compact: "read resource .pi/AGENTS.md",
			hidden: "Hidden resource instructions",
			absent: undefined,
		},
		{
			title: "AGENTS.override.md",
			path: join(process.cwd(), ".pi", "AGENTS.override.md"),
			content: "Hidden override instructions",
			compact: "read resource .pi/AGENTS.override.md",
			hidden: "Hidden override instructions",
			absent: undefined,
		},
		{
			title: "outside AGENTS.md",
			path: resolve(process.cwd(), "..", "AGENTS.md"),
			content: "Hidden outside resource instructions",
			compact: `read resource ${resolve(process.cwd(), "..", "AGENTS.md").replace(/\\/g, "/")}`,
			hidden: "Hidden outside resource instructions",
			absent: undefined,
		},
		{
			title: "Pi documentation",
			path: getReadmePath(),
			content: "Hidden docs content",
			compact: "read docs README.md",
			hidden: "Hidden docs content",
			absent: undefined,
		},
	] as const) {
		test(`renders ${scenario.title} read results compactly until expanded`, () => {
			const component = new ToolExecutionComponent(
				"read",
				`tool-compact-${scenario.title}`,
				{ path: scenario.path },
				{},
				createReadToolDefinition(process.cwd()),
				createFakeTui(),
				process.cwd(),
			);
			component.updateResult(
				{ content: [{ type: "text", text: scenario.content }], details: undefined, isError: false },
				false,
			);

			const collapsed = stripAnsi(component.render(120).join("\n"));
			expect(collapsed).toContain(scenario.compact);
			expect(collapsed).not.toContain(scenario.hidden);
			if (scenario.absent) {
				expect(collapsed).not.toContain(scenario.absent);
			}

			component.setExpanded(true);
			const expanded = stripAnsi(component.render(120).join("\n"));
			expect(expanded).toContain(scenario.hidden);
		});
	}

	for (const scenario of [
		{ title: "SKILL.md", path: join(process.cwd(), "attio", "SKILL.md"), compact: "[skill] attio:120-329" },
		{ title: "Pi documentation", path: getReadmePath(), compact: "read docs README.md:120-329" },
	] as const) {
		test(`shows the read line range in compact ${scenario.title} reads before the expand hint`, () => {
			const component = new ToolExecutionComponent(
				"read",
				`tool-compact-range-${scenario.title}`,
				{ path: scenario.path, offset: 120, limit: 210 },
				{},
				createReadToolDefinition(process.cwd()),
				createFakeTui(),
				process.cwd(),
			);

			const collapsed = stripAnsi(component.render(120).join("\n"));
			expect(collapsed).toContain(scenario.compact);
			expect(collapsed.indexOf(":120-329")).toBeLessThan(collapsed.indexOf("to expand"));
		});
	}
});
