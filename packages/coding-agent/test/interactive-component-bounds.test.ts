import { TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { ArminComponent } from "../src/modes/interactive/components/armin.ts";
import { UserMessageSelectorComponent } from "../src/modes/interactive/components/user-message-selector.ts";

beforeEach(() => initTheme("dark"));

it("fits Armin's image and caption even at one column and skips zero-width rendering", () => {
	const component = new ArminComponent(new TuiMainScreen(new VirtualTerminal(20, 20)));
	try {
		expect(component.render(0)).toEqual([]);
		for (const width of [1, 2, 5, 10]) {
			const lines = component.render(width);
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
		}
	} finally {
		component.dispose();
	}
});

it("clips fork rows, metadata, and position at narrow widths", () => {
	const messages = Array.from({ length: 11 }, (_, i) => ({ id: String(i), text: `A longer message ${i}` }));
	const selector = new UserMessageSelectorComponent(messages, vi.fn<(id: string) => void>(), vi.fn<() => void>());
	for (const width of [1, 4, 7]) {
		const lines = selector.getMessageList().render(width);
		expect(lines).toHaveLength(31);
		expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
	}
});

it("handles navigation and renders a clipped empty-state message when there is nothing to fork", () => {
	vi.useFakeTimers();
	try {
		const select = vi.fn<(id: string) => void>();
		const cancel = vi.fn<() => void>();
		const list = new UserMessageSelectorComponent([], select, cancel).getMessageList();
		for (const key of ["\x1b[A", "\x1b[B", "\x1b[5~", "\x1b[6~"]) {
			list.handleInput(key);
			expect(Reflect.get(list, "selectedIndex")).toBe(0);
		}
		list.handleInput("\r");
		expect(select).not.toHaveBeenCalled();
		expect(list.render(3).every((line) => visibleWidth(line) <= 3)).toBe(true);
		vi.runOnlyPendingTimers();
		expect(cancel).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});
