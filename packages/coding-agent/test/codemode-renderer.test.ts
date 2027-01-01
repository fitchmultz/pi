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
import { codemodeRenderers as exportedCodemodeRenderers } from "../src/index.ts";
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

	it("exports the renderer for other SDK transcript consumers", () => {
		expect(exportedCodemodeRenderers).toBe(codemodeRenderers);
	});

	it("hides the script header and shows the output", () => {
		const text = render({
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "hello" },
			],
			details: {
				calls: [
					{ id: "call/1", name: "read", args: '{"path":"a"}', status: "ok", durationMs: 5 },
					{ id: "call/2", name: "intercom", args: '{"action":"list","children":true}', status: "ok" },
				],
			},
		});
		expect(text).toBe("Calls (2)\n✓ read a 5ms\n✓ intercom list children=true\n\nOutput\nhello");
	});

	it("shows the script failure ahead of successful calls and partial output in compact view", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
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
		expect(rows()).toEqual(["codemode read · 1 ok · Elapsed 0.0s", "✓ read a 5ms"]);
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
		expect(rows()[0]).toMatch(/^codemode failed read · 1 ok/);
		expect(rows()[1]).toBe("✗ Error: missing sample");
		component.setExpanded(true);
		expect(rows()).toEqual(
			expect.arrayContaining(["✓ read a 5ms", "partial output", "Error: missing sample", "Took 0.1s"]),
		);
	});

	it("summarizes running and completed multi-call work cleanly in narrow compact view without raw JSON", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const code = [
			'// @options: {"timeout_ms": 60000}',
			"// Check dirty git repos",
			"const main = `node <<'JS'",
			"const dirs = run('fd', ['-H', '.git']);",
			"JS`;",
			"await show(tools.bash({ command: main, timeout: 28 }), tools.read({ path: 'truesight/.cursor/.git', limit: 1 }));",
		].join("\n");
		const component = new ToolExecutionComponent(
			"codemode",
			"call",
			{ code },
			{ compactView: true },
			codemodeRenderers,
			{ requestRender() {} } as TUI,
			"/",
		);
		const rows = (width = 58) => component.render(width).map((line) => stripTerminalSequences(line).trim());

		component.markExecutionStarted();
		component.updateResult(
			{
				content: [],
				details: {
					calls: [
						{
							id: "call/0",
							name: "bash",
							args: '{"command":"git status --porcelain\\necho done"}',
							status: "running",
						},
						...Array.from({ length: 9 }, (_, i) => ({
							id: `call/${i + 1}`,
							name: "read",
							args: `{"path":"src/file-${i}.ts"}`,
							status: "ok" as const,
							durationMs: 4,
						})),
					],
				},
				isError: false,
			},
			true,
		);
		vi.advanceTimersByTime(3_000);
		// Keep the running call visible even though it is older than the recent calls preview.
		expect(rows()).toEqual([
			"codemode bash, read · 1 running, 9 ok · Elapsed 3.0s",
			"… bash git status --porcelain …",
		]);

		// Completed with truncated multiline bash JSON and a ranged read call: no raw JSON blobs.
		const finalResult = {
			content: [
				{ type: "text" as const, text: "Script completed\nWall time 2.8 seconds\nOutput:\n" },
				{ type: "text" as const, text: "==> text 1/2 <==\n[152,[],50]\n==> text 2/2 <==\nno gitdir pointer" },
			],
			details: {
				calls: [
					{
						id: "call/1",
						name: "bash",
						args: "{\"command\":\"node <<'JS'\\nconst {execFileSync:run}=require('node:child_process');\\nconst dirs=run('fd',['-...",
						status: "ok" as const,
						durationMs: 2810,
					},
					{
						id: "call/2",
						name: "read",
						args: '{"path":"truesight/.cursor/.git","limit":1}',
						status: "ok" as const,
						durationMs: 14,
					},
				],
			},
			isError: false,
			durationMs: 2840,
		};
		const saved = structuredClone(finalResult);
		component.updateResult(finalResult, false);
		expect(rows()).toEqual(["codemode bash, read · 2 ok · Took 2.8s", "✓ bash node <<'JS' … 2.8s"]);
		expect(finalResult).toEqual(saved);

		component.setExpanded(true);
		const expanded = stripTerminalSequences(component.render(120).join("\n"));
		expect(expanded).toContain("Calls (2)");
		expect(expanded).toContain("✓ bash node <<'JS' 2.8s");
		expect(expanded).toContain("const {execFileSync:run}=require('node:child_process');");
		expect(expanded).toContain("✓ read truesight/.cursor/.git:1-1 14ms");
		expect(expanded).not.toContain('{"command"');
		expect(expanded).not.toContain('{"path"');
		expect(expanded).toContain("Output");
		expect(expanded).toContain("==> text 1/2 <==");
		expect(expanded).toContain("no gitdir pointer");
	});

	it("preserves output and falls back to script intent when details are missing on replay", () => {
		const component = new ToolExecutionComponent(
			"codemode",
			"replay",
			{ code: '// @options: {"timeout_ms": 5000}\n// Inspect the index\nawait tools.read({ path: "a.ts" });' },
			{ compactView: true },
			codemodeRenderers,
			{ requestRender() {} } as TUI,
			"/",
		);
		component.updateResult(
			{
				content: [
					{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\n" },
					{ type: "text", text: "a.ts:1: foo" },
				],
				details: undefined,
				isError: false,
				durationMs: 200,
			},
			false,
		);
		const compact = component.render(60).map((line) => stripTerminalSequences(line).trim());
		expect(compact).toEqual(["codemode · Inspect the index · Took 0.2s", "a.ts:1: foo"]);
		component.setExpanded(true);
		const expanded = stripTerminalSequences(component.render(100).join("\n"));
		expect(expanded).toContain("Output");
		expect(expanded).toContain("a.ts:1: foo");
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
				"Calls (3)",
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
		expect(text).toBe("codemode background completed call · 0.1s\n\nCalls (1)\n✓ read a 5ms\n\nOutput\nhello");
	});
});
