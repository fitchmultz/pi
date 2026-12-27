import {
	type Component,
	Container,
	ScrollView,
	Text,
	TuiAltScreen,
	TuiMainScreen,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { ChatContainer } from "../src/modes/interactive/components/activity.ts";

class TruncatedCard implements Component {
	readonly content: string;

	constructor(content: string) {
		this.content = content;
	}

	render(width: number): string[] {
		return [truncateToWidth(this.content, width, "...")];
	}

	invalidate(): void {
		// Stateless test component; nothing to invalidate.
	}
}

class RecordingTerminal extends VirtualTerminal {
	writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}
}

describe("ChatContainer resize anchoring", () => {
	it("keeps the top message anchored in fullscreen ScrollView when width-truncated cards precede it", () => {
		const chat = new ChatContainer();
		for (let i = 0; i < 10; i++) {
			chat.addChild(new TruncatedCard(`card-${i} ${"x".repeat(100)}`));
		}
		chat.addChild(new Text("TARGET_ROW_START", 0, 0));
		for (let i = 0; i < 30; i++) {
			chat.addChild(new Text(`after-${i}`, 0, 0));
		}

		const document = new Container();
		document.addChild(chat);
		const scrollView = new ScrollView(document, { follow: "end", primary: true });
		const terminal = new RecordingTerminal(120, 10);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(scrollView);
		tui.start();
		try {
			tui.renderNow();

			scrollView.scrollTo(10);
			tui.renderNow();
			expect(scrollView.scrollTop).toBe(10);

			terminal.resize(40, 10);
			tui.renderNow();
			expect(scrollView.scrollTop).toBe(10);

			terminal.resize(120, 10);
			tui.renderNow();
			expect(scrollView.scrollTop).toBe(10);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("preserves every newly appended message in TuiMainScreen.restorePrintedTranscript across a width narrow", () => {
		const chat = new ChatContainer();
		for (let i = 0; i < 10; i++) {
			chat.addChild(new TruncatedCard(`card-${i} ${"x".repeat(100)}`));
		}
		chat.addChild(new Text("PREV_LAST_LINE", 0, 0));

		const terminal = new RecordingTerminal(120, 20);
		const tui = new TuiMainScreen(terminal);
		tui.addChild(chat);
		tui.renderNow();

		const saved = tui.captureRenderState();
		for (let i = 0; i < 5; i++) {
			chat.addChild(new Text(`NEW_MSG_${i}`, 0, 0));
		}

		terminal.resize(40, 20);
		terminal.writes = [];
		tui.restorePrintedTranscript(saved);
		tui.renderNow();

		const output = terminal.writes.join("");
		for (let i = 0; i < 5; i++) {
			expect(output).toContain(`NEW_MSG_${i}`);
		}
	});
});
