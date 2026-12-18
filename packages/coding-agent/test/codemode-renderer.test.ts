import { rmSync } from "node:fs";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type Component, stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ToolRenderContext } from "../src/core/extensions/types.ts";
import { NESTED_CALL_LIMITS } from "../src/core/nested-tool-calls.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import { executeCodemode } from "../src/extensions/codemode/execute.ts";
import { codemodeBackgroundMessageRenderer, codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import type { CodemodeToolDetails } from "../src/extensions/codemode/tool.ts";
import { keyHint, keyText } from "../src/modes/interactive/components/keybinding-hints.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";

function render(
	result: AgentToolResult<CodemodeToolDetails | undefined>,
	isError = false,
	expanded = true,
	width = 200,
): string {
	const context = {
		args: { code: "" },
		toolCallId: "call",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded,
		showImages: false,
		isError,
		durationMs: undefined,
		outputPad: 1,
		keyText,
		keyHint,
	} satisfies ToolRenderContext;
	const component = codemodeRenderers.renderResult?.(
		result,
		{ expanded, isPartial: false },
		theme,
		context,
	) as Component;
	return stripTerminalSequences(component.render(width).join("\n"))
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.trim();
}

describe("codemode renderer", () => {
	beforeAll(() => initTheme("dark"));
	afterEach(() => vi.useRealTimers());

	it("hides the script header and shows the output", () => {
		const text = render({
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "hello" },
			],
			details: { calls: [{ id: "call/1", name: "read", args: '{"path":"a"}', status: "ok", durationMs: 5 }] },
		});
		expect(text).toBe('✓ read {"path":"a"} 5ms\n\nhello');
	});

	it("shows the script failure ahead of successful calls and partial output in compact view", () => {
		const component = new ToolExecutionComponent(
			"codemode",
			"call",
			{ code: "text(await tools.read({path:'a'})); throw new Error('missing sample')" },
			{ compactView: true },
			codemodeRenderers,
			{ requestRender() {} } as TUI,
			"/",
		);
		const rows = () => component.render(40).map((line) => stripTerminalSequences(line).trim());
		const details: CodemodeToolDetails = {
			calls: [{ id: "call/1", name: "read", args: '{"path":"a"}', status: "ok", durationMs: 5 }],
		};
		component.markExecutionStarted();
		component.updateResult({ content: [], details, isError: false }, true);
		expect(rows()).toEqual(["codemode", '✓ read {"path":"a"} 5ms']);
		component.updateResult({
			content: [
				{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
				{
					type: "text",
					text: "partial output\nScript error:\nError: missing sample\n    at <anonymous> (codemode.js:1:41)",
				},
			],
			details: { ...details, errorPreview: "Error: missing sample" },
			isError: true,
			durationMs: 100,
		});
		expect(rows()).toEqual(["codemode", "✗ Error: missing sample"]);
		component.setExpanded(true);
		expect(rows()).toEqual(
			expect.arrayContaining(['✓ read {"path":"a"} 5ms', "partial output", "Error: missing sample", "Took 0.1s"]),
		);
	});

	it("keeps the real failure when only quoted error labels survive truncation", async () => {
		const code = `// @options: {"max_output_tokens": 75}
text("Script error:\\nPrinted by script\\n" + "x".repeat(500));
throw new Error("real failure\\n" + "y".repeat(500) + "\\nScript error:\\nQuoted by the exception");`;
		const result = await executeCodemode("call", { code }, undefined, undefined, undefined);
		onTestFinished(() => {
			for (const path of [result.details.fullOutputPath, result.details.omittedOutputPath]) {
				if (path) rmSync(path, { force: true });
			}
		});
		expect(result.isError).toBe(true);
		const expanded = render(result, result.isError);
		expect(expanded).toContain("Printed by script");
		expect(expanded).toContain("Quoted by the exception");
		expect(expanded).not.toContain("real failure");
		expect(result.details.errorPreview).toBe("Error: real failure");
		expect(render(result, result.isError, false)).toMatch(/^✗ Error: real failure\n/);
	});

	it("bounds the failure line when a script cannot start", async () => {
		const signal = AbortSignal.abort(new Error(`stopped ${"x".repeat(1000)}`));
		const result = await executeCodemode("call", { code: "return 1" }, signal, undefined, undefined);
		expect(result.details.errorPreview?.length).toBeLessThanOrEqual(NESTED_CALL_LIMITS.maxErrorChars);
		expect(render(result, result.isError, false)).toMatch(/^✗ Script aborted: stopped\b/);
	});

	it.each([
		"Script error:\nError: old session without a preview",
		"Warning: truncated output (original token count: 50)\nTotal output lines: 6\n\n…50 tokens truncated…",
		"Warning: truncated output (original token count: 157)\nTotal output lines: 8\n\nScript error:\nPrinted by script\n…132 tokens truncated…mous> (codemode.js:2:69)",
		"Warning: truncated output (original token count: 285)\nTotal output lines: 9\n\nxxx…210 tokens truncated…yyy\nScript error:\nQuoted by the exception",
		"Script error:\nError: real failure\nScript error:\nQuoted by the exception",
	])("does not infer a legacy script's failure from printed labels (%#)", (output) => {
		const text = render(
			{
				content: [
					{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
					{ type: "text", text: output },
				],
				details: { calls: [] },
			},
			true,
			false,
		);
		expect(text).toMatch(/^✗ Script failed\n/);
	});

	it("shows the cost of model calls and their total", () => {
		const call = { name: "models.classify", args: "scorer/judge", status: "ok" as const, durationMs: 5 };
		const text = render({
			content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
			details: {
				calls: [
					{ ...call, id: "call/models.classify/1", cost: 0.000012936 },
					{ ...call, id: "call/models.classify/2", cost: 0.02 },
					{ ...call, id: "call/models.classify/3" },
				],
			},
		});
		expect(text).toBe(
			[
				"✓ models.classify scorer/judge 5ms $0.000013",
				"✓ models.classify scorer/judge 5ms $0.02",
				"✓ models.classify scorer/judge 5ms",
				"Model calls: $0.02",
			].join("\n"),
		);
	});

	it("shows results without a header, such as rejected options", () => {
		const text = render(
			{
				content: [{ type: "text", text: "The @options line must be followed by JavaScript source" }],
				details: undefined,
			},
			true,
		);
		expect(text).toBe("The @options line must be followed by JavaScript source");
	});

	it("limits collapsed output to wrapped lines, not logical lines", () => {
		const text = render(
			{
				content: [
					{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
					{ type: "text", text: "x".repeat(1000) },
				],
				details: { calls: [], fullOutputPath: "/tmp/out.txt" },
			},
			false,
			false,
			50,
		);
		const lines = text.split("\n");
		expect(lines).toHaveLength(7);
		expect(lines.slice(0, 5)).toEqual(Array(5).fill("x".repeat(50)));
		expect(lines[5]).toMatch(/^\.\.\. \(15 more lines,/);
		expect(lines[6]).toBe("Full output: /tmp/out.txt");
	});

	// #10708
	it("shows the elapsed time while the script runs and the total once it finished", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const tui = { requestRender: () => {} } as unknown as TUI;
		const component = new ToolExecutionComponent("codemode", "call", { code: "" }, {}, codemodeRenderers, tui, "/");
		const text = () => stripTerminalSequences(component.render(120).join("\n"));
		component.markExecutionStarted();
		component.updateResult({ content: [], details: { calls: [] }, isError: false }, true);
		vi.advanceTimersByTime(3_000);
		expect(text()).toContain("Elapsed 3.0s");

		component.updateResult({ content: [], details: { calls: [] }, isError: false, durationMs: 5_100 }, false);
		expect(text()).toContain("Took 5.1s");
		expect(text()).not.toContain("Elapsed");
	});

	it("renders a background run's completion message with its calls and output", () => {
		const calls = [{ id: "call/1", name: "read", args: '{"path":"a"}', status: "ok" as const, durationMs: 5 }];
		const message = {
			role: "custom" as const,
			customType: "codemode-background",
			content: [
				{ type: "text" as const, text: "Background run call completed.\n" },
				{ type: "text" as const, text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text" as const, text: "hello" },
			],
			display: true,
			timestamp: 0,
			details: {
				runId: "call",
				isError: false,
				resultDetails: { calls },
			},
		};
		const component = codemodeBackgroundMessageRenderer(
			message,
			{ expanded: true, outputPad: 1, keyText, keyHint },
			theme,
		);
		const text = stripTerminalSequences(component.render(200).join("\n"))
			.split("\n")
			.map((line) => line.trimEnd())
			.join("\n")
			.trim();
		expect(text).toBe(
			'codemode background completed call\n\n✓ read {"path":"a"} 5ms\n\nScript completed\nWall time 0.1 seconds\nOutput:\nhello',
		);
	});
});
