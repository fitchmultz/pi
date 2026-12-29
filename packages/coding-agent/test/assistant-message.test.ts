import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container, type TuiMouseEvent } from "@earendil-works/pi-tui";
import hljs from "highlight.js/lib/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import { initTheme } from "../src/core/theme/theme.ts";
import { getMarkdownTheme } from "../src/core/theme/widgets.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import * as syntaxHighlight from "../src/utils/syntax-highlight.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

function createAssistantMessage(
	content: AssistantMessage["content"],
	overrides: Partial<Pick<AssistantMessage, "stopReason" | "rawStopReason" | "errorMessage">> & {
		usage?: Partial<AssistantMessage["usage"]>;
	} = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			...overrides.usage,
		},
		stopReason: overrides.stopReason ?? "stop",
		...(overrides.rawStopReason !== undefined ? { rawStopReason: overrides.rawStopReason } : {}),
		...(overrides.errorMessage !== undefined ? { errorMessage: overrides.errorMessage } : {}),
		timestamp: Date.now(),
	};
}

describe("AssistantMessageComponent", () => {
	afterEach(() => vi.restoreAllMocks());

	test.each(["close", "abort"])("bounds open-fence parsing and restores Python multiline colors on %s", (end) => {
		initTheme("dark");
		const parse = vi.spyOn(hljs, "highlight");
		const component = new AssistantMessageComponent();
		const block = { type: "text" as const, text: "~~~~python\nmessage = '''start" };
		const message = createAssistantMessage([block]);
		for (let i = 0; i < 52; i++) {
			block.text += `\n${"if True: pass\n".repeat(9)}value = ${i}`;
			component.updateContent(message, true);
			component.render(80);
		}
		for (const chunk of ["\n```", "\n~~~", "\nend'''\nprint(message)"]) {
			block.text += chunk;
			component.updateContent(message, true);
			component.render(80);
		}
		const code = block.text.slice(block.text.indexOf("\n") + 1);
		expect(parse.mock.calls.reduce((sum, [text]) => sum + text.length, 0)).toBeLessThan(code.length * 3);
		parse.mockClear();
		if (end === "close") block.text += "\n  ~~~~~";
		else message.stopReason = "aborted";
		component.updateContent(message, end === "close");
		const rendered = component.render(80);
		expect(parse.mock.calls.map(([text]) => text)).toEqual([code]);
		expect(rendered).toEqual(new AssistantMessageComponent(message).render(80));
	});

	test.each(["render", "isEmpty"])("applies only the latest streaming update when consumed by %s", (consumer) => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		const content = component.children[0];
		if (!(content instanceof Container)) throw new Error("Missing assistant content container");
		const rebuild = vi.spyOn(content, "clear");

		expect(component.isEmpty()).toBe(true);
		component.updateContent(createAssistantMessage([{ type: "text", text: "partial" }]), true);
		component.updateContent(createAssistantMessage([{ type: "text", text: "latest text" }]), true);
		expect(rebuild).not.toHaveBeenCalled();

		if (consumer === "isEmpty") expect(component.isEmpty()).toBe(false);
		expect(stripAnsi(component.render(80).join("\n"))).toContain("latest text");
		expect(rebuild).toHaveBeenCalledOnce();
	});

	test("reuses its Markdown across streaming and its end, and renders like a new component after a theme change", () => {
		initTheme("dark");
		const highlight = vi.spyOn(syntaxHighlight, "highlight");
		const streaming: boolean[] = [];
		const code = "```ts\nconst a = 1;\n```";
		const content = (text: string): AssistantMessage["content"] => [
			{ type: "thinking", thinking: "Thinking with **bold** text" },
			{ type: "text", text },
		];
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, { isStreaming }) => {
				streaming.push(isStreaming);
				return markdown;
			},
		]);
		component.updateContent(createAssistantMessage(content(code)), true);
		component.render(80);
		const message = createAssistantMessage(content(`${code}\n\nThe end.`));
		component.updateContent(message, false);
		component.render(80);
		expect(highlight).toHaveBeenCalledTimes(1);
		expect(streaming.at(-1)).toBe(false);

		initTheme("light");
		component.invalidate();
		expect(component.render(80)).toEqual(new AssistantMessageComponent(message).render(80));
		initTheme("dark");
	});

	test("adds OSC 133 zone markers to assistant messages without tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const lines = component.render(40);

		expect(lines).not.toHaveLength(0);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[lines.length - 1].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
	});

	// #9549: container output is reused across frames, so markers must not be added to it in place.
	test("adds OSC 133 zone markers once across repeated renders", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const first = component.render(40);
		const second = component.render(40);

		expect(second).toBe(first);
		expect(second[0]!.split(OSC133_ZONE_START)).toHaveLength(2);
		expect(second[second.length - 1]!.split(OSC133_ZONE_END)).toHaveLength(2);
	});

	test("does not add OSC 133 zone markers when assistant message contains tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
			]),
		);
		const rendered = component.render(60).join("\n");

		expect(rendered.includes(OSC133_ZONE_START)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_END)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_FINAL)).toBe(false);
	});

	test("renders length stops with shared truncation diagnostics", () => {
		initTheme("dark");

		const generic = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "private reasoning" }], { stopReason: "length" }),
			true,
		);
		const genericRendered = generic.render(80).join("\n");
		expect(genericRendered).toContain("Thinking...");
		expect(genericRendered).toContain("Response was truncated before completion.");

		const maxTokens = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "partial" }], {
				stopReason: "length",
				rawStopReason: "MAX_TOKENS",
				usage: { output: 1234 },
			}),
		);
		expect(stripAnsi(maxTokens.render(80).join("\n"))).toContain(
			"Response reached the output token limit (1,234 output tokens used).",
		);

		const unknownStatus = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "partial" }], {
				stopReason: "length",
				rawStopReason: "incomplete",
				usage: { output: 1234 },
			}),
		);
		expect(stripAnsi(unknownStatus.render(100).join("\n"))).toContain(
			"Response was truncated before completion (incomplete, 1,234 output tokens used).",
		);

		const contextWindow = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "partial" }], {
				stopReason: "length",
				rawStopReason: "MODEL_CONTEXT_WINDOW_EXCEEDED",
				usage: { output: 500 },
			}),
		);
		expect(stripAnsi(contextWindow.render(100).join("\n"))).toContain(
			"Response stopped because the model context window was exceeded (500 output tokens used).",
		);

		const explicit = new AssistantMessageComponent(
			createAssistantMessage([{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } }], {
				stopReason: "length",
				errorMessage: "Provider truncated output mid-tool-call.",
			}),
		);
		expect(stripAnsi(explicit.render(80).join("\n"))).toContain("Provider truncated output mid-tool-call.");

		const persistent = new AssistantMessageComponent(
			createAssistantMessage([], {
				stopReason: "length",
				rawStopReason: "incomplete.reasoning_deadline_exceeded",
			}),
		);
		expect(stripAnsi(persistent.render(80).join("\n"))).toContain(
			"Persistent deadline reached. Run /persistent renew to continue.",
		);
	});

	test("coalesces adjacent thinking blocks into one hidden thinking label", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "first thought" },
				{ type: "thinking", thinking: "" },
				{ type: "thinking", thinking: "second thought" },
				{ type: "text", text: "answer" },
			]),
			true,
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered.match(/Thinking\.\.\./g)).toHaveLength(1);
		expect(rendered).toContain("answer");
	});

	test("renders nothing for hidden thinking with an empty label", () => {
		initTheme("dark");

		const thinkingOnly = new AssistantMessageComponent(
			createAssistantMessage(
				[
					{ type: "thinking", thinking: "reasoning" },
					{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
				],
				{ stopReason: "toolUse" },
			),
			true,
			undefined,
			"",
		);
		expect(thinkingOnly.render(80)).toEqual([]);

		const withText = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			]),
			true,
			undefined,
			"",
		);
		expect(withText.render(80).map((line) => stripAnsi(line).trim())).toEqual(["", "answer"]);
	});

	test("keeps label row and spacing for hidden thinking with a label", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			]),
			true,
		);
		expect(component.render(80).map((line) => stripAnsi(line).trim())).toEqual(["", "Thinking...", "", "answer"]);
	});

	test("collapses individual thinking runs when clicked", () => {
		initTheme("dark");
		const answer = { type: "text" as const, text: "answer" };
		const message = createAssistantMessage([
			{ type: "thinking", thinking: "first reasoning" },
			answer,
			{ type: "thinking", thinking: "second reasoning" },
		]);
		const component = new AssistantMessageComponent(message);
		const width = 80;
		component.render(width);
		answer.text += "\n\nlater paragraph";
		component.updateContent(message);
		const lines = component.render(width);
		const firstThinkingRow = lines.findIndex((line) => stripAnsi(line).includes("first reasoning"));
		expect(firstThinkingRow).toBeGreaterThanOrEqual(0);
		const event: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 1,
			y: firstThinkingRow,
			screenX: 1,
			screenY: firstThinkingRow,
			width,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		};
		expect(component.handleMouse(event)?.handled).toBe(true);

		const collapsed = stripAnsi(component.render(width).join("\n"));
		expect(collapsed).not.toContain("first reasoning");
		expect(collapsed).toContain("Thinking...");
		expect(collapsed).toContain("second reasoning");

		component.setHiddenThinkingLabel("Reasoning hidden");
		// A run collapsed by a click keeps its label in compact view: the label is where a click expands it again.
		component.setCompactView(true);
		const clickRow = (text: string) => {
			const rows = component.render(width);
			const y = rows.findIndex((line) => stripAnsi(line).includes(text));
			expect(y).toBeGreaterThanOrEqual(0);
			return component.handleMouse({ ...event, y, screenY: y, height: rows.length });
		};
		const compact = stripAnsi(component.render(width).join("\n"));
		expect(compact).toContain("Reasoning hidden");
		expect(compact).not.toContain("first reasoning");
		expect(compact).toContain("second reasoning");
		expect(compact).toContain("later paragraph");
		expect(clickRow("Reasoning hidden")?.handled).toBe(true);
		expect(stripAnsi(component.render(width).join("\n"))).toContain("first reasoning");

		// With an empty label a collapsed run has no row to click, so a click leaves the run open.
		component.setHiddenThinkingLabel("");
		expect(clickRow("first reasoning")?.handled).not.toBe(true);
		expect(stripAnsi(component.render(width).join("\n"))).toContain("first reasoning");

		component.setHiddenThinkingLabel("Reasoning hidden");
		expect(clickRow("first reasoning")?.handled).toBe(true);
		component.setCompactView(false);
		expect(stripAnsi(component.render(width).join("\n"))).toContain("Reasoning hidden");
		component.setHideThinkingBlock(false);
		expect(stripAnsi(component.render(width).join("\n"))).toContain("first reasoning");
	});

	test("uses configured output padding for text and thinking", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "hello" },
				{ type: "thinking", thinking: "reasoning" },
			]),
			false,
			undefined,
			"Thinking...",
			1,
		);
		const lines = component.render(80).map((line) => stripAnsi(line));

		expect(lines.some((line) => line.includes(" hello"))).toBe(true);
		expect(lines.some((line) => line.includes(" reasoning"))).toBe(true);

		component.setOutputPad(0);
		const updatedLines = component.render(80).map((line) => stripAnsi(line));
		expect(updatedLines.some((line) => line.startsWith("hello"))).toBe(true);
		expect(updatedLines.some((line) => line.startsWith("reasoning"))).toBe(true);
	});

	test("chains Markdown transformers in registration order", () => {
		initTheme("dark");
		const calls: string[] = [];
		const message = createAssistantMessage([{ type: "text", text: "The result is $x^2$." }]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				calls.push("formula");
				expect(context).toEqual({ messageType: "assistant", isStreaming: false, availableWidth: 78 });
				return markdown.replace("$x^2$", "x²");
			},
			(markdown) => {
				calls.push("suffix");
				return `${markdown} Done.`;
			},
		]);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("The result is x². Done.");
		expect(calls).toEqual(["formula", "suffix"]);
	});

	test("identifies partial assistant Markdown as streaming", () => {
		initTheme("dark");
		const streamingStates: boolean[] = [];
		const message = createAssistantMessage([{ type: "text", text: "partial" }]);
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				streamingStates.push(context.isStreaming);
				return context.isStreaming ? markdown : `${markdown} transformed`;
			},
		]);

		component.updateContent(message, true);
		expect(stripAnsi(component.render(80).join("\n"))).not.toContain("transformed");

		component.updateContent(message, false);
		expect(stripAnsi(component.render(80).join("\n"))).toContain("partial transformed");
		expect(streamingStates).toEqual([true, false]);
	});

	test("retains unchanged run highlighting while later content grows and observes in-place edits", () => {
		initTheme("dark");
		const highlighted: string[] = [];
		const thinking = { type: "thinking" as const, thinking: "```ts\nretained thought\n```" };
		const introduction = { type: "text" as const, text: "```ts\nretained introduction\n```" };
		const answer = { type: "text" as const, text: "partial answer" };
		const message = createAssistantMessage([thinking, introduction, answer]);
		const component = new AssistantMessageComponent(undefined, false, {
			...getMarkdownTheme(),
			highlightCode: (code) => {
				highlighted.push(code);
				return code.split("\n");
			},
		});

		component.updateContent(message, true);
		component.render(80);
		answer.text += " 漢字 👨‍👩‍👧‍👦 é";
		component.updateContent(message, true);
		const grown = stripAnsi(component.render(80).join("\n"));
		expect(grown).toContain("partial answer 漢字 👨‍👩‍👧‍👦 é");
		expect(grown).toContain("retained thought");
		expect(grown).toContain("retained introduction");
		expect(highlighted).toEqual(["retained thought", "retained introduction"]);

		thinking.thinking = "```ts\nedited thought\n```";
		component.updateContent(message, true);
		const edited = stripAnsi(component.render(80).join("\n"));
		expect(edited).toContain("edited thought");
		expect(edited).not.toContain("retained thought");
		expect(highlighted).toEqual(["retained thought", "retained introduction", "edited thought"]);
	});

	test("refreshes retained runs on finalization and invalidation, and removes replaced content", () => {
		initTheme("dark");
		const states: string[] = [];
		let suffix = "final";
		const message = createAssistantMessage([
			{ type: "thinking", thinking: "reasoning" },
			{ type: "text", text: "answer" },
		]);
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				states.push(`${context.messageType}:${context.isStreaming}`);
				return context.isStreaming ? markdown : `${markdown} ${suffix}`;
			},
		]);

		component.updateContent(message, true);
		component.render(80);
		component.updateContent(message, true);
		component.render(80);
		component.updateContent(message, false);
		const finalized = stripAnsi(component.render(80).join("\n"));
		expect(finalized).toContain("reasoning final");
		expect(finalized).toContain("answer final");
		expect(states).toEqual([
			"assistant-thinking:true",
			"assistant:true",
			"assistant-thinking:false",
			"assistant:false",
		]);

		suffix = "refreshed";
		component.invalidate();
		const refreshed = stripAnsi(component.render(80).join("\n"));
		expect(refreshed).toContain("reasoning refreshed");
		expect(refreshed).toContain("answer refreshed");

		message.content.splice(0, 2, { type: "text", text: "replacement" });
		message.stopReason = "error";
		message.errorMessage = "failure";
		component.updateContent(message);
		const replaced = stripAnsi(component.render(80).join("\n"));
		expect(replaced).toContain("replacement refreshed");
		expect(replaced).toContain("Error: failure");
		expect(replaced).not.toContain("reasoning");
		expect(replaced).not.toContain("answer");
	});

	test("reapplies Markdown transformers when available width changes", () => {
		initTheme("dark");
		const availableWidths: number[] = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "answer" }]),
			false,
			undefined,
			"Thinking...",
			1,
			[
				(markdown, context) => {
					availableWidths.push(context.availableWidth);
					return `${markdown} (${context.availableWidth})`;
				},
			],
		);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("answer (78)");
		component.render(80);
		expect(stripAnsi(component.render(60).join("\n"))).toContain("answer (58)");
		expect(availableWidths).toEqual([78, 58]);
	});

	test("continues the Markdown transformer chain when a transformer throws", () => {
		initTheme("dark");
		const calls: string[] = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "still visible" }]),
			false,
			undefined,
			"Thinking...",
			1,
			[
				(markdown) => {
					calls.push("first");
					return markdown.replace("still", "remains");
				},
				() => {
					calls.push("throw");
					throw new Error("broken transformer");
				},
				(markdown) => {
					calls.push("last");
					return `${markdown} after error`;
				},
			],
		);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("remains visible after error");
		expect(calls).toEqual(["first", "throw", "last"]);
	});

	test("transforms text and thinking Markdown without mutating the original message", () => {
		initTheme("dark");
		const message = createAssistantMessage([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning" },
		]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			(markdown, { messageType }) => {
				return `${messageType}:${markdown}`;
			},
		]);

		const rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).toContain("assistant:answer");
		expect(rendered).toContain("assistant-thinking:reasoning");
		expect(message.content).toEqual([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning" },
		]);
	});

	test("uses configured output padding for user messages", () => {
		initTheme("dark");

		const paddedComponent = new UserMessageComponent("hello", undefined, 1);
		const paddedLines = paddedComponent.render(40).map((line) => stripAnsi(line));
		expect(paddedLines.some((line) => line.startsWith(" hello"))).toBe(true);

		const unpaddedComponent = new UserMessageComponent("hello", undefined, 0);
		const unpaddedLines = unpaddedComponent.render(40).map((line) => stripAnsi(line));
		expect(unpaddedLines.some((line) => line.startsWith("hello"))).toBe(true);
	});
});
