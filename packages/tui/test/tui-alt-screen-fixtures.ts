import type { TestContext } from "node:test";
import type { TuiBase } from "../src/tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

export const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

export function numberedLines(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `line ${index + 1}`);
}

export function setTerminalEnv(t: TestContext, overrides: Record<string, string | undefined>): void {
	const original = process.env;
	process.env = { ...original };
	t.after(() => {
		process.env = original;
	});
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
}

export function startTui(t: TestContext, tui: TuiBase): void {
	t.after(() => tui.stop({ preserveScreen: true }));
	tui.start();
}

export class InputOverlay {
	focused = false;
	inputs: string[] = [];

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	render(): string[] {
		return ["overlay"];
	}

	invalidate(): void {}
}

export class RecordingTerminal extends VirtualTerminal {
	readonly supportsInsertDeleteLines = true;
	readonly events: Array<{ type: "write"; data: string } | { type: "start" } | { type: "stop" }> = [];

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.events.push({ type: "start" });
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.events.push({ type: "write", data });
		super.write(data);
	}

	writesFrom(event = 0): string {
		return this.events
			.slice(event)
			.filter((item) => item.type === "write")
			.map((item) => item.data)
			.join("");
	}

	override stop(): void {
		this.events.push({ type: "stop" });
		super.stop();
	}
}
