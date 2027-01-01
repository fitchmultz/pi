import { Container, CURSOR_MARKER, Text, TuiAltScreen } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";
import { type PendingQueueDisplayOptions, populatePendingQueue } from "../src/modes/interactive/pending-messages.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => {
	initTheme("dark");
});

const MIXED_QUEUE: PendingQueueDisplayOptions = {
	submitted: [],
	steering: [{ text: "STEER_1: prioritize core checkout" }, { text: "STEER_2: skip dry run" }],
	followUp: [{ text: "FOLLOWUP_1: summarize diffs" }, { text: "FOLLOWUP_2: open checklist" }],
	dequeueKey: "Option+Up",
	interruptKey: "escape",
};

interface TestViewportHarness {
	terminal: VirtualTerminal;
	renderer: TuiAltScreen;
	setEditorLines: (lines: readonly string[]) => void;
	readScreen: () => Promise<string>;
}

function createHarness(
	columns: number,
	rows: number,
	queue: PendingQueueDisplayOptions,
	initialEditorLines: readonly string[],
	widgetAboveLines: readonly string[] = [""],
): TestViewportHarness {
	const terminal = new VirtualTerminal(columns, rows);
	const renderer = new TuiAltScreen(terminal, false);
	const document = new Container();
	document.addChild(new Text("transcript line", 1, 0));
	const pendingSummary = new Container();
	const pendingMessages = new Container();
	populatePendingQueue(pendingSummary, pendingMessages, queue);
	const widgetsAbove = new Container();
	for (const line of widgetAboveLines) {
		widgetsAbove.addChild(line.length === 0 ? { render: () => [""], invalidate() {} } : new Text(line, 0, 0));
	}
	let editorLines = [...initialEditorLines];
	const editor = new Container();
	editor.addChild({
		render(width: number): string[] {
			const border = "─".repeat(width);
			return [
				border,
				...editorLines.map((line, i) => (i === editorLines.length - 1 ? `${line}${CURSOR_MARKER}` : line)),
				border,
			];
		},
		invalidate() {},
	});
	const footer = new Container();
	footer.addChild(new Text("/workspace/project", 0, 0));
	footer.addChild(new Text("0.2%/128k (auto)   loopback-commander", 0, 0));
	const viewport = createChatViewport({
		document,
		pendingSummary,
		pendingMessages,
		status: new Container(),
		widgetsAbove,
		editor,
		footer,
	});
	renderer.setLayoutRoot(viewport.root);
	renderer.start();
	return {
		terminal,
		renderer,
		setEditorLines(next) {
			editorLines = [...next];
		},
		async readScreen() {
			await terminal.waitForRender(renderer);
			return terminal
				.getViewport()
				.map((line) => stripAnsi(line).trimEnd())
				.join("\n");
		},
	};
}

describe("chat viewport", () => {
	test("defaults the transcript scrollbar to auto and accepts overrides", () => {
		const base = {
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
		};
		expect(createChatViewport(base).transcript.scrollbar).toBe("auto");
		expect(createChatViewport({ ...base, scrollbar: "hidden" }).transcript.scrollbar).toBe("hidden");
	});

	test.each([
		{
			name: "55x11 tight dock",
			cols: 55,
			rows: 11,
			draft: ["Draft 1", "Draft 2", "Draft 3", "Draft 4", "Draft 5 caret"],
			widgets: [""],
			mustContain: ["2 steering, 2 follow-up · Option+Up to edit all 4", "Draft 5 caret", "0.2%/128k (auto)"],
		},
		{
			name: "60x14 small dock",
			cols: 60,
			rows: 14,
			draft: ["Draft 1", "Draft 2", "Draft 3", "Draft 4", "Draft 5 caret"],
			widgets: [""],
			mustContain: ["2 steering, 2 follow-up · Option+Up to edit all 4", "Steering: STEER_1", "Draft 5 caret"],
		},
		{
			name: "80x24 tall editor + extension widgets",
			cols: 80,
			rows: 24,
			draft: Array.from({ length: 10 }, (_, i) => `Editor line ${i + 1}`),
			widgets: ["widget 1", "widget 2", "widget 3", "widget 4", "widget 5"],
			mustContain: ["2 steering, 2 follow-up · Option+Up to edit all 4", "widget 5", "Editor line 10"],
		},
		{
			name: "55x9 extreme height",
			cols: 55,
			rows: 9,
			draft: ["Draft 1", "Draft 2", "Draft 3", "Draft 4", "Draft 5 caret"],
			widgets: [""],
			mustContain: ["2 steering, 2 follow-up · Option+Up to edit all 4", "Draft 5 caret", "0.2%/128k (auto)"],
		},
		{
			name: "120x34 wide viewport",
			cols: 120,
			rows: 34,
			draft: ["Draft 1", "Draft 2", "Draft 3", "Draft 4", "Draft 5 caret"],
			widgets: [""],
			mustContain: ["Steering: STEER_1: prioritize core checkout", "Follow-up: FOLLOWUP_2: open checklist"],
		},
	])(
		"pins summary and preserves editor caret and footer in $name",
		async ({ cols, rows, draft, widgets, mustContain }) => {
			const harness = createHarness(cols, rows, MIXED_QUEUE, draft, widgets);
			try {
				const screen = await harness.readScreen();
				for (const expected of mustContain) {
					expect(screen).toContain(expected);
				}
			} finally {
				harness.renderer.stop({ preserveScreen: true });
			}
		},
	);

	test("adapts in a single frame on same-width multiline paste and deletion", async () => {
		const harness = createHarness(55, 11, MIXED_QUEUE, ["single line draft"]);
		try {
			const initial = await harness.readScreen();
			expect(initial).toContain("Steering: STEER_1");

			harness.setEditorLines(["P1", "P2", "P3", "P4", "P5 caret"]);
			harness.renderer.requestRender();
			const afterPaste = await harness.readScreen();
			expect(afterPaste).toContain("2 steering, 2 follow-up · Option+Up to edit all 4");
			expect(afterPaste).toContain("P5 caret");

			harness.setEditorLines(["single line again"]);
			harness.renderer.requestRender();
			const afterDelete = await harness.readScreen();
			expect(afterDelete).toContain("Steering: STEER_1");
			expect(afterDelete).toContain("single line again");
		} finally {
			harness.renderer.stop({ preserveScreen: true });
		}
	});

	test("keeps Edit visible on the only queue row when a long prompt is clipped", async () => {
		const harness = createHarness(
			40,
			9,
			{
				submitted: [],
				steering: [{ text: "A long pending correction that does not fit on the line" }],
				followUp: [],
				dequeueKey: "Option+Up",
				interruptKey: "escape",
				onRestore() {},
			},
			["draft"],
		);
		try {
			const screen = await harness.readScreen();
			const queueLines = screen.split("\n").filter((line) => /\b(?:[Ss]teering|Edit)\b/.test(line));
			expect(queueLines).toEqual([expect.stringMatching(/Steering: A long.* · \[Edit\] Option\+Up$/)]);
		} finally {
			harness.renderer.stop({ preserveScreen: true });
		}
	});

	test("offers Edit for pending input without making already-sent steering editable", async () => {
		const onRestore = vi.fn<() => void>();
		const harness = createHarness(
			65,
			18,
			{
				submitted: [{ text: "Already sent" }],
				steering: [{ text: "Still pending" }],
				followUp: [],
				dequeueKey: "Option+Up",
				interruptKey: "escape",
				onRestore,
			},
			["draft"],
		);
		try {
			const screen = await harness.readScreen();
			const lines = screen.split("\n");
			const sentRow = lines.findIndex((line) => line.includes("Steering (sent): Already sent"));
			const pendingRow = lines.findIndex((line) => line.includes("Steering: Still pending"));
			expect(sentRow).toBeGreaterThanOrEqual(0);
			expect(pendingRow).toBeGreaterThanOrEqual(0);
			harness.terminal.sendInput(`\x1b[<0;12;${sentRow + 1}M`);
			harness.terminal.sendInput(`\x1b[<0;12;${sentRow + 1}m`);
			expect(onRestore).not.toHaveBeenCalled();
			harness.terminal.sendInput(`\x1b[<0;12;${pendingRow + 1}M`);
			harness.terminal.sendInput(`\x1b[<0;12;${pendingRow + 1}m`);
			expect(onRestore).toHaveBeenCalledOnce();
		} finally {
			harness.renderer.stop({ preserveScreen: true });
		}
	});

	test("covers empty queue, submitted-only escape hint, unsent recovery, and multiline previews", async () => {
		const emptySummary = new Container();
		const emptyMessages = new Container();
		populatePendingQueue(emptySummary, emptyMessages, {
			submitted: [],
			steering: [],
			followUp: [],
			dequeueKey: "Option+Up",
			interruptKey: "escape",
		});
		expect(emptySummary.children).toHaveLength(0);
		expect(emptyMessages.children).toHaveLength(0);

		const submittedOnly: PendingQueueDisplayOptions = {
			submitted: [{ text: "FIX_NOW: verify prod checksum" }],
			steering: [],
			followUp: [],
			dequeueKey: "Option+Up",
			interruptKey: "escape",
		};
		const regularSubmitted = new Container();
		populatePendingQueue(undefined, regularSubmitted, submittedOnly);
		const regularText = stripAnsi(regularSubmitted.render(80).join("\n"));
		expect(regularText).toContain("Steering (sent): FIX_NOW: verify prod checksum");
		expect(regularText).toContain("↳ escape: stop; recover if unused");
		expect(regularText).not.toContain("Option+Up");

		const submittedHarness = createHarness(55, 11, submittedOnly, ["L1", "L2", "L3", "L4", "L5"]);
		try {
			expect(await submittedHarness.readScreen()).toContain("1 steering (sent) · escape: stop; recover if unused");
		} finally {
			submittedHarness.renderer.stop({ preserveScreen: true });
		}

		const unsentMultiline: PendingQueueDisplayOptions = {
			submitted: [],
			steering: [{ text: "Very long first line across six hosts\nline 2\nline 3\nline 4" }],
			followUp: [],
			unsent: [{ text: "\nRecovered auth-failed prompt" }],
			dequeueKey: "Option+Up",
			interruptKey: "escape",
		};
		const regularMixed = new Container();
		populatePendingQueue(undefined, regularMixed, unsentMultiline);
		const narrowMixed = stripAnsi(regularMixed.render(55).join("\n"));
		expect(narrowMixed).toContain("Steering: (+3 lines) Very long");
		expect(narrowMixed).toContain("Unsent: (+1 line) Recovered auth-failed prompt");
		expect(narrowMixed).toContain("↳ Option+Up to recover all 2");
	});
});
