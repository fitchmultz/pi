import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Image } from "../src/components/image.ts";
import { Input } from "../src/components/input.ts";
import { registerKittyUnicodeImage, renderKittyUnicodePlaceholderLines } from "../src/kitty-unicode.ts";
import type { Terminal } from "../src/terminal.ts";
import {
	deleteKittyImage,
	encodeKitty,
	getCellDimensions,
	getMaxKittyImageRows,
	registerKittyImageMetadata,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	setSixelEncoder,
} from "../src/terminal-image.ts";
import { type Component, CURSOR_MARKER, renderFakeCursor, type TUI } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { sliceByColumn } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class TestComponent implements Component {
	lines: string[] = [];
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

class InputComponent extends TestComponent {
	renderCount = 0;

	override render(width: number): string[] {
		this.renderCount += 1;
		return super.render(width);
	}

	handleInput(data: string): void {
		this.lines = [data];
	}
}

/** Stops its TUI on any key, like the CLI's suspend and external-editor keys. */
class StopOnInputComponent extends TestComponent {
	private readonly tui: TUI;

	constructor(tui: TUI) {
		super();
		this.tui = tui;
	}

	handleInput(_data: string): void {
		this.tui.stop();
	}
}

const MAX_RENDER_WRITE_CHARS = 1024 * 1024;

class BoundedWriteTerminal implements Terminal {
	readonly writes: string[] = [];
	columns = 80;
	rows = 24;
	readonly kittyProtocolActive = false;

	start(_onInput: (data: string) => void, _onResize: () => void): void {}
	stop(): void {}
	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
	setProgramStatus(): void {}
}

class LoggingVirtualTerminal extends VirtualTerminal {
	private writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	getWrites(): string {
		return this.writes.join("");
	}

	clearWrites(): void {
		this.writes = [];
	}
}

async function withEnv<T>(updates: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const previousValues = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(updates)) {
		previousValues.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await run();
	} finally {
		for (const [key, value] of previousValues) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

async function withMainTui(
	lines: string[],
	fn: (ctx: { terminal: LoggingVirtualTerminal; tui: TuiMainScreen; component: TestComponent }) => Promise<void>,
	{ cols = 40, rows = 10, clearOnShrink }: { cols?: number; rows?: number; clearOnShrink?: boolean } = {},
): Promise<void> {
	const terminal = new LoggingVirtualTerminal(cols, rows);
	const tui = new TuiMainScreen(terminal);
	if (clearOnShrink !== undefined) tui.setClearOnShrink(clearOnShrink);
	const component = new TestComponent();
	component.lines = lines;
	tui.addChild(component);
	tui.start();
	try {
		await terminal.waitForRender(tui);
		await fn({ terminal, tui, component });
	} finally {
		tui.stop();
	}
}

const nextTick = (): Promise<void> => new Promise((resolve) => process.nextTick(resolve));

const pendingRenderStops: Array<{ name: string; stop: (tui: TUI, terminal: VirtualTerminal) => Promise<void> }> = [
	{
		name: "a frame requested before stop()",
		stop: async (tui) => {
			tui.requestRender();
			tui.stop();
			await nextTick();
		},
	},
	{
		name: "a throttled frame armed at stop()",
		stop: async (tui) => {
			tui.requestRender();
			await nextTick();
			tui.stop();
		},
	},
	{
		name: "a frame requested while stopped",
		stop: async (tui) => {
			tui.stop();
			tui.requestRender();
			await nextTick();
		},
	},
	{
		name: "a key whose handler stopped the TUI",
		stop: async (_tui, terminal) => {
			terminal.sendInput("x");
			await nextTick();
		},
	},
];

describe("TUI render scheduling", () => {
	it("renders keyboard input without waiting for a throttled frame", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new InputComponent();
		component.lines = ["initial"];
		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
		try {
			tui.renderNow();
			const renderCountBeforeInput = component.renderCount;
			component.lines = ["pending"];
			tui.requestRender();
			terminal.sendInput("first");
			terminal.sendInput("second");
			terminal.sendInput("typed");
			await nextTick();

			assert.strictEqual(component.renderCount, renderCountBeforeInput + 1);
			assert.deepStrictEqual(component.lines, ["typed"]);
		} finally {
			tui.stop();
		}
	});

	for (const Renderer of [TuiMainScreen, TuiAltScreen]) {
		for (const { name, stop } of pendingRenderStops) {
			it(`${Renderer.name} draws the current frame after stop() and start() with ${name}`, async () => {
				const terminal = new VirtualTerminal(40, 6);
				const tui = new Renderer(terminal);
				const component = new StopOnInputComponent(tui);
				component.lines = ["a1", "b2", "c3", "d4"];
				tui.addChild(component);
				tui.setFocus(component);
				tui.start();
				try {
					await terminal.waitForRender(tui);
					component.lines = ["A1", "b2", "c3", "d4"];
					await stop(tui, terminal);
					tui.start();
					await terminal.waitForRender(tui);
					assert.deepStrictEqual(terminal.getViewport(), ["A1", "b2", "c3", "d4", "", ""]);

					component.lines = ["A1", "b2", "c3", "D4"];
					tui.requestRender();
					await terminal.waitForRender(tui);
					assert.deepStrictEqual(terminal.getViewport(), ["A1", "b2", "c3", "D4", "", ""]);
				} finally {
					tui.stop();
				}
			});
		}
	}

	it("TuiMainScreen hands a preserved screen to a restored renderer without redrawing it", async () => {
		const terminal = new VirtualTerminal(40, 6);
		terminal.write("shell prompt\r\n");
		const component = new TestComponent();
		component.lines = ["a1", "b2", "c3", "d4"];
		const first = new TuiMainScreen(terminal);
		first.addChild(component);
		first.start();
		await terminal.waitForRender(first);

		const state = first.captureRenderState();
		first.stop({ preserveScreen: true });
		const next = new TuiMainScreen(terminal);
		next.restoreRenderState(state);
		next.addChild(component);
		component.lines = ["A1", "b2", "c3", "d4"];
		next.start();
		try {
			await terminal.waitForRender(next);
			assert.deepStrictEqual(terminal.getViewport(), ["shell prompt", "A1", "b2", "c3", "d4", ""]);
		} finally {
			next.stop();
		}
	});

	it("paces content frames by median cost and lets view changes run at the minimum interval", async (t) => {
		const runCase = async (
			name: string,
			costs: number[] | undefined,
			trigger: (tui: ViewChangeTui, component: SlowComponent) => Promise<void>,
			expectedMs: number,
		) => {
			await t.test(name, async (st) => {
				const { tui, component, clock } = startSlowTui(st, costs);
				try {
					await trigger(tui, component);
					assert.strictEqual(await nextFrameDelay(component, clock), expectedMs);
				} finally {
					tui.stop();
				}
			});
		};

		await runCase(
			"twice median cost",
			undefined,
			async (tui, component) => {
				component.lines = ["next"];
				tui.requestRender();
			},
			80,
		);

		await runCase(
			"ignores single slow frame",
			[160, 2, 2, 2, 2],
			async (tui, component) => {
				component.lines = ["next"];
				tui.requestRender();
			},
			16,
		);

		await runCase(
			"view change at minimum interval",
			undefined,
			async (tui) => {
				tui.requestViewChange();
			},
			16,
		);

		await runCase(
			"view change preempts delayed content frame",
			undefined,
			async (tui, component) => {
				component.lines = ["next"];
				tui.requestRender();
				await nextTick();
				tui.requestViewChange();
			},
			16,
		);
	});
});

class FakeClock {
	private readonly timers: TestContext["mock"]["timers"];
	private now = 1000;

	constructor(t: TestContext) {
		this.timers = t.mock.timers;
		this.timers.enable({ apis: ["setTimeout"] });
		t.mock.method(performance, "now", () => this.now);
	}

	block(ms: number): void {
		this.now += ms;
	}

	advance(ms: number): void {
		this.now += ms;
		this.timers.tick(ms);
	}
}

class SlowComponent extends TestComponent {
	costMs = 40;
	renderStarts: number[] = [];
	private readonly clock: FakeClock;

	constructor(clock: FakeClock) {
		super();
		this.clock = clock;
	}

	override render(width: number): string[] {
		this.renderStarts.push(performance.now());
		this.clock.block(this.costMs);
		return super.render(width);
	}
}

class ViewChangeTui extends TuiMainScreen {
	requestViewChange(): void {
		this.requestViewRender();
	}
}

function startSlowTui(
	t: TestContext,
	costs = [30, 40, 80, 40, 2],
): { tui: ViewChangeTui; component: SlowComponent; clock: FakeClock } {
	const clock = new FakeClock(t);
	const tui = new ViewChangeTui(new VirtualTerminal(40, 10));
	const component = new SlowComponent(clock);
	component.lines = ["initial"];
	tui.addChild(component);
	tui.start();
	for (const cost of costs) {
		component.costMs = cost;
		tui.renderNow();
	}
	component.costMs = 0;
	return { tui, component, clock };
}

async function nextFrameDelay(component: SlowComponent, clock: FakeClock): Promise<number> {
	const count = component.renderStarts.length;
	const lastFrameStart = component.renderStarts[count - 1]!;
	await nextTick();
	clock.advance(0);
	for (let ms = 0; component.renderStarts.length === count; ms++) {
		assert.ok(ms < 1000, "no frame within a second");
		clock.advance(1);
	}
	return component.renderStarts[count]! - lastFrameStart;
}

describe("TUI debug logging", () => {
	it("writes redraw logs to the provided directory", async () => {
		const logDir = mkdtempSync(join(tmpdir(), "pi-tui-log-"));
		try {
			await withEnv({ PI_TUI_DEBUG_REDRAW: "1" }, async () => {
				const terminal = new VirtualTerminal(40, 10);
				const tui = new TuiMainScreen(terminal, undefined, logDir);
				const component = new TestComponent();
				tui.addChild(component);
				component.lines = ["test"];
				tui.start();
				try {
					await terminal.waitForRender(tui);
					assert.match(readFileSync(join(logDir, "pi-tui-debug.log"), "utf-8"), /fullRender: first render/);
				} finally {
					tui.stop();
				}
			});
		} finally {
			rmSync(logDir, { recursive: true, force: true });
		}
	});
});

describe("TUI bounded render output", () => {
	// Regression for #9257
	it("strips duplicate cursor markers on the same line and other visible or scrollback lines", () => {
		const terminal1 = new BoundedWriteTerminal();
		const tui1 = new TuiMainScreen(terminal1);
		const comp1 = new TestComponent();
		comp1.lines = [`\x1b[31m界🙂\x1b[0m${CURSOR_MARKER} world${CURSOR_MARKER}`];
		tui1.addChild(comp1);
		tui1.renderNow();

		const out1 = terminal1.writes.join("");
		assert.ok(out1.includes("\x1b[31m界🙂\x1b[0m world"));
		assert.ok(!out1.includes(CURSOR_MARKER));
		assert.ok(out1.includes("\x1b[5G"));

		const terminal2 = new BoundedWriteTerminal();
		terminal2.rows = 2;
		const tui2 = new TuiMainScreen(terminal2);
		const comp2 = new TestComponent();
		comp2.lines = [`offscreen${CURSOR_MARKER}`, `a${CURSOR_MARKER}`, `visible-b${CURSOR_MARKER}`];
		tui2.addChild(comp2);
		tui2.renderNow();

		const out2 = terminal2.writes.join("");
		assert.ok(out2.includes("offscreen") && out2.includes("a"));
		assert.ok(!out2.includes(CURSOR_MARKER));
		assert.ok(out2.includes("\x1b[10G"));
	});

	it("splits large full renders and differential updates across bounded writes", () => {
		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(1_200_000)}\x1b\\`;

		const fullTerm = new BoundedWriteTerminal();
		const fullTui = new TuiMainScreen(fullTerm);
		const fullComp = new TestComponent();
		fullComp.lines = [kittyLine, kittyLine];
		fullTui.addChild(fullComp);
		fullTui.renderNow();
		assert.ok(fullTerm.writes.length > 2);
		assert.ok(fullTerm.writes.every((w) => w.length <= MAX_RENDER_WRITE_CHARS));
		assert.strictEqual(fullTerm.writes.join(""), `\x1b[?2026h${kittyLine}\r\n${kittyLine}\x1b[?2026l`);

		const diffTerm = new BoundedWriteTerminal();
		const diffTui = new TuiMainScreen(diffTerm);
		const diffComp = new TestComponent();
		diffTui.addChild(diffComp);
		diffComp.lines = ["before"];
		diffTui.renderNow();
		diffTerm.writes.length = 0;

		diffComp.lines = ["before", kittyLine, kittyLine];
		diffTui.renderNow();
		assert.ok(diffTerm.writes.length > 2);
		assert.ok(diffTerm.writes.every((w) => w.length <= MAX_RENDER_WRITE_CHARS));
		const diffOut = diffTerm.writes.join("");
		assert.ok(diffOut.startsWith("\x1b[?2026h") && diffOut.endsWith("\x1b[?2026l") && !diffOut.includes("\x1b[2J"));
	});

	it("ends a partially written synchronized update before restoring the terminal on width overflow", (t) => {
		const logDirectory = mkdtempSync(join(tmpdir(), "pi-tui-crash-"));
		t.after(() => rmSync(logDirectory, { recursive: true, force: true }));
		const terminal = new BoundedWriteTerminal();
		const stop = t.mock.method(terminal, "stop", () => {
			const output = terminal.writes.join("");
			assert.ok(output.startsWith("\x1b[?2026h"));
			assert.ok(output.endsWith("\x1b[?2026l \x1b[1A\r\n"));
		});
		const tui = new TuiMainScreen(terminal, false, logDirectory);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["before"];
		tui.renderNow();
		terminal.writes.length = 0;

		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(MAX_RENDER_WRITE_CHARS)}\x1b\\`;
		component.lines = ["before", kittyLine, "x".repeat(terminal.columns + 1)];
		assert.throws(() => tui.renderNow(), /exceeds terminal width/);
		assert.equal(stop.mock.callCount(), 1);
	});

	it("checks whether Sixel fits before a large Kitty upload can flush an abandoned differential frame", (t) => {
		setCapabilities({ images: "kitty", kittyPlaceholders: true, trueColor: true, hyperlinks: true });
		t.after(resetCapabilitiesCache);
		const terminal = new BoundedWriteTerminal();
		terminal.rows = 3;
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["before", "middle", "bottom"];
		tui.renderNow();
		terminal.writes.length = 0;

		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(MAX_RENDER_WRITE_CHARS)}\x1b\\`;
		const buildUpload = t.mock.fn(() => kittyLine);
		const imageId = 84752;
		registerKittyUnicodeImage(component, imageId, buildUpload, 4, false);
		const [placeholder] = renderKittyUnicodePlaceholderLines(imageId, 1, 1);
		const sixel = `\x1bPq"1;1;9;${getCellDimensions().heightPx * 2}~\x1b\\`;
		component.lines = ["before", placeholder, sixel, "reserved"];
		tui.renderNow();

		const output = terminal.writes.join("");
		assert.equal(tui.fullRedraws, 2);
		assert.equal(output.split("\x1b[?2026h").length, 2);
		assert.equal(output.split(kittyLine).length, 2);
		assert.equal(buildUpload.mock.callCount(), 1);
		assert.ok(output.endsWith("\x1b[?2026l"));
	});
});

describe("TUI OSC 133 markers", () => {
	it("does not write OSC 133 prompt markers to the terminal", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["\x1b]133;A\x07prompt", "\x1b]133;B\x07\x1b]133;C\x07output"];
		tui.renderNow();
		component.lines = [...component.lines, "\x1b]133;A\x1b\\reply", "\x1b]133;B\x1b\\\x1b]133;C\x1b\\done"];
		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(!output.includes("\x1b]133;"));
		for (const text of ["prompt", "output", "reply", "done"]) assert.ok(output.includes(text));
	});
});

describe("TUI crash dump without configured log directory", () => {
	it("writes the crash dump to the OS temp directory instead of a home-directory default", async () => {
		const crashDir = mkdtempSync(join(tmpdir(), "pi-tui-crash-"));
		const crashLogPath = join(crashDir, "pi-tui-crash.log");
		try {
			await withEnv({ TMPDIR: crashDir, TEMP: crashDir, TMP: crashDir }, async () => {
				await withMainTui(["ok"], async ({ tui, component }) => {
					component.lines = ["ok", "x".repeat(60)];
					assert.throws(
						() => tui.renderNow(),
						(error: unknown) => {
							assert.ok(error instanceof Error && error.message.includes(crashLogPath));
							return true;
						},
					);
					assert.match(readFileSync(crashLogPath, "utf-8"), /Terminal width: 40/);
				});
			});
		} finally {
			rmSync(crashDir, { recursive: true, force: true });
		}
	});

	// #10585: a full or unwritable temp dir must not replace the width error.
	it("reports the width error when the crash dump cannot be written", async () => {
		const crashDir = mkdtempSync(join(tmpdir(), "pi-tui-crash-"));
		const logDirectory = join(crashDir, "not-a-directory");
		writeFileSync(logDirectory, "");
		try {
			const terminal = new VirtualTerminal(40, 10);
			let terminalStops = 0;
			const stopTerminal = terminal.stop.bind(terminal);
			terminal.stop = () => {
				terminalStops++;
				stopTerminal();
			};
			const tui = new TuiMainScreen(terminal, false, logDirectory);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = ["ok"];
			tui.start();
			try {
				await terminal.waitForRender(tui);
				component.lines = ["ok", "x".repeat(60)];
				assert.throws(
					() => tui.renderNow(),
					(error: unknown) => {
						assert.ok(error instanceof Error);
						assert.match(error.message, /exceeds terminal width/);
						assert.match(error.message, /Could not write debug log to /);
						return true;
					},
				);
				assert.equal(terminalStops, 1);
			} finally {
				tui.stop();
			}
		} finally {
			rmSync(crashDir, { recursive: true, force: true });
		}
	});
});

describe("TUI Kitty image cleanup", () => {
	async function withImageSetup(
		protocol: "kitty" | "sixel",
		rows: number,
		initialLines: string[],
		fn: (ctx: { terminal: LoggingVirtualTerminal; tui: TuiMainScreen; component: TestComponent }) => Promise<void>,
	): Promise<void> {
		const originalDims = getCellDimensions();
		setCapabilities({ images: protocol, trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		if (protocol === "sixel") {
			setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;100;0;0#0~~~\x1b\\`);
		}
		try {
			await withMainTui(
				initialLines,
				async (ctx) => {
					ctx.terminal.clearWrites();
					await fn(ctx);
				},
				{ rows },
			);
		} finally {
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
			setCellDimensions(originalDims);
		}
	}

	function makeSquareImage(cells: number): readonly string[] {
		return new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: cells },
			{ widthPx: cells * 10, heightPx: cells * 10 },
		).render(40);
	}

	it("clears reserved Kitty image rows before drawing appended image placements", async () => {
		await withImageSetup("kitty", 10, ["before"], async ({ terminal, tui, component }) => {
			const imageLines = makeSquareImage(2);
			const seq = imageLines[0]!;
			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender(tui);

			const writes = terminal.getWrites();
			assert.ok(writes.includes(`\x1b[2K\r\n\x1b[2K\x1b[1A${seq}\x1b[1B`));
			assert.ok(!writes.includes(`${seq}\r\n\x1b[2K`));
		});
	});

	it("clears reserved Sixel image rows before drawing and preserves cursor with DECSC/DECRC", async () => {
		await withImageSetup("sixel", 10, ["before"], async ({ terminal, tui, component }) => {
			const imageLines = makeSquareImage(2);
			assert.strictEqual(imageLines.length, 2);
			const seq = imageLines[0]!;
			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender(tui);

			const writes = terminal.getWrites();
			assert.ok(writes.includes(`\x1b[2K\r\n\x1b[2K\x1b[1A\x1b7${seq}\x1b8\x1b[1B`));
			assert.ok(!writes.includes(`\x1b7${seq}\x1b8\r\n\x1b[2K`));
		});
	});

	it("falls back to full redraw when a Kitty image is taller than the screen", async () => {
		await withImageSetup("kitty", 2, ["before"], async ({ terminal, tui, component }) => {
			const redrawsBefore = tui.fullRedraws;
			component.lines = ["before", ...makeSquareImage(3), "after"];
			tui.requestRender();
			await terminal.waitForRender(tui);

			assert.ok(tui.fullRedraws > redrawsBefore);
			assert.ok(terminal.getWrites().includes("\x1b[2J"));
		});
	});

	// #12548
	it("appends Kitty images that scroll the screen without a full redraw", async () => {
		await withImageSetup("kitty", 5, ["l0", "l1", "l2", "l3", "l4"], async ({ terminal, tui, component }) => {
			const redrawsBefore = tui.fullRedraws;
			const imageLines = makeSquareImage(3);
			const seq = imageLines[0]!;
			component.lines = ["l0", "l1", "l2", "l3", "l4", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender(tui);

			const writes = terminal.getWrites();
			assert.strictEqual(tui.fullRedraws, redrawsBefore);
			assert.ok(!writes.includes("\x1b[2J") && !writes.includes("\x1b[3J"));
			assert.ok(writes.includes(`\x1b[2K\r\n\x1b[2K\r\n\x1b[2K\x1b[2A${seq}\x1b[2B`));
			assert.strictEqual(terminal.getViewport()[0]?.trim(), "l4");
			assert.strictEqual(terminal.getViewport()[4]?.trim(), "after");

			component.lines = [...component.lines, "more"];
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.fullRedraws, redrawsBefore);
			assert.strictEqual(terminal.getViewport()[4]?.trim(), "more");
		});
	});

	it("reserves Kitty image rows before drawing during full redraws and avoids cursor-up when taller than viewport", async () => {
		await withImageSetup("kitty", 5, ["l0", "l1", "l2", "l3", "l4"], async ({ terminal, tui, component }) => {
			const redrawsBefore = tui.fullRedraws;
			const imageLines = makeSquareImage(3);
			const seq = imageLines[0]!;
			component.lines = ["l0", "l1", "l2", "l3", "l4", ...imageLines, "after"];
			tui.requestRender(true);
			await terminal.waitForRender(tui);

			const writes = terminal.getWrites();
			assert.ok(tui.fullRedraws > redrawsBefore);
			assert.ok(writes.includes(`\r\n\r\n\x1b[2A${seq}\x1b[2B`));
			assert.ok(!writes.includes(`${seq}\r\n\x1b[0m`));
		});

		await withImageSetup("kitty", 5, ["before"], async ({ terminal, tui, component }) => {
			const imageLines = makeSquareImage(6);
			const seq = imageLines[0]!;
			assert.ok(imageLines.length > terminal.rows);
			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender(true);
			await terminal.waitForRender(tui);

			const writes = terminal.getWrites();
			assert.ok(writes.includes(seq));
			assert.ok(!writes.includes(`\x1b[${imageLines.length - 1}A${seq}`));
		});
	});

	it("deletes changed, covered, and full-redraw image ids before redrawing", async () => {
		const oldImage = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 42, moveCursor: false });
		await withMainTui(["top", oldImage], async ({ terminal, tui, component }) => {
			terminal.clearWrites();
			const newImage = encodeKitty("BBBB", { columns: 2, rows: 1, imageId: 42, moveCursor: false });
			component.lines = [newImage, ""];
			tui.requestRender();
			await terminal.waitForRender(tui);
			const writes = terminal.getWrites();
			assert.ok(writes.indexOf(deleteKittyImage(42)) >= 0);
			assert.ok(writes.indexOf(deleteKittyImage(42)) < writes.indexOf(newImage));
		});

		const coveredImage = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 88, moveCursor: false });
		await withMainTui(["", coveredImage], async ({ terminal, tui, component }) => {
			terminal.clearWrites();
			component.lines = ["covered", coveredImage];
			tui.requestRender();
			await terminal.waitForRender(tui);
			const writes = terminal.getWrites();
			assert.ok(writes.indexOf(deleteKittyImage(88)) >= 0);
			assert.ok(writes.indexOf(deleteKittyImage(88)) < writes.indexOf(coveredImage));
			assert.ok(!writes.includes("\x1b[2J"));
		});

		await withMainTui(
			[encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 77, moveCursor: false })],
			async ({ terminal, tui, component }) => {
				terminal.clearWrites();
				component.lines = ["plain text"];
				tui.requestRender(true);
				await terminal.waitForRender(tui);
				const writes = terminal.getWrites();
				assert.ok(writes.indexOf(deleteKittyImage(77)) >= 0);
				assert.ok(writes.indexOf(deleteKittyImage(77)) < writes.indexOf("\x1b[2J"));
			},
		);
	});
});

describe("TUI resize handling", () => {
	it("triggers full re-render on height change outside Termux and on width change", async () => {
		await withEnv({ TERMUX_VERSION: undefined }, async () => {
			await withMainTui(["Line 0", "Line 1", "Line 2"], async ({ terminal, tui }) => {
				const beforeHeight = tui.fullRedraws;
				terminal.resize(40, 15);
				await terminal.waitForRender(tui);
				assert.ok(tui.fullRedraws > beforeHeight);
				assert.ok(terminal.getViewport()[0]?.includes("Line 0"));

				const beforeWidth = tui.fullRedraws;
				terminal.resize(60, 15);
				await terminal.waitForRender(tui);
				assert.ok(tui.fullRedraws > beforeWidth);
			});
		});
	});

	it("skips full re-render on height changes in Termux", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const lines = Array.from({ length: 20 }, (_, i) => `Line ${i}`);
			await withMainTui(lines, async ({ terminal, tui }) => {
				terminal.clearWrites();
				const initialRedraws = tui.fullRedraws;
				for (const height of [15, 8, 14, 11]) {
					terminal.resize(40, height);
					await terminal.waitForRender(tui);
				}
				assert.strictEqual(tui.fullRedraws, initialRedraws);
				assert.ok(!terminal.getWrites().includes("\x1b[2J") && !terminal.getWrites().includes("\x1b[3J"));
				assert.ok(terminal.getViewport().join("\n").includes("Line 19"));
			});
		});
	});
});

describe("TUI content shrinkage", () => {
	it("clears empty rows when content shrinks with clearOnShrink enabled", async () => {
		const cases: Array<{ name: string; from: string[]; to: string[]; expectFullRedraw?: boolean }> = [
			{
				name: "shrink to fewer lines",
				from: ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4", "Line 5"],
				to: ["Line 0", "Line 1"],
				expectFullRedraw: true,
			},
			{
				name: "shrink to single line",
				from: ["Line 0", "Line 1", "Line 2", "Line 3"],
				to: ["Only line"],
			},
			{
				name: "shrink to empty",
				from: ["Line 0", "Line 1", "Line 2"],
				to: [],
			},
		];

		for (const { name, from, to, expectFullRedraw } of cases) {
			await withMainTui(
				from,
				async ({ terminal, tui, component }) => {
					const initialRedraws = tui.fullRedraws;
					component.lines = to;
					tui.requestRender();
					await terminal.waitForRender(tui);
					if (expectFullRedraw) {
						assert.ok(tui.fullRedraws > initialRedraws, name);
					}
					const viewport = terminal.getViewport();
					for (let i = 0; i < from.length; i++) {
						assert.strictEqual(viewport[i]?.trim(), to[i] ?? "", `${name} row ${i}`);
					}
				},
				{ clearOnShrink: true },
			);
		}
	});

	it("clears all rendered lines when tui.clear() shrinks content to zero", async () => {
		await withMainTui(["first", "second", "third"], async ({ terminal, tui }) => {
			for (const word of ["first", "second", "third"]) {
				assert.ok(terminal.getViewport().some((line) => line.includes(word)));
			}
			tui.clear();
			tui.requestRender();
			await terminal.waitForRender(tui);
			for (const word of ["first", "second", "third"]) {
				assert.ok(!terminal.getViewport().some((line) => line.includes(word)), `${word} should be cleared`);
			}
		});
	});
});

describe("TUI differential rendering", () => {
	it("tracks cursor correctly when content shrinks with unchanged remaining lines", async () => {
		await withMainTui(["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"], async ({ terminal, tui, component }) => {
			component.lines = ["Line 0", "Line 1", "Line 2"];
			tui.requestRender();
			await terminal.waitForRender(tui);

			component.lines = ["Line 0", "CHANGED", "Line 2"];
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.ok(terminal.getViewport()[1]?.includes("CHANGED"));
		});
	});

	it("renders spinner updates, single-line changes, and non-adjacent changes accurately", async () => {
		await withMainTui(["Header", "Working...", "Footer"], async ({ terminal, tui, component }) => {
			for (const frame of ["|", "/", "-", "\\"]) {
				component.lines = ["Header", `Working ${frame}`, "Footer"];
				tui.requestRender();
				await terminal.waitForRender(tui);
				const viewport = terminal.getViewport();
				assert.ok(
					viewport[0]?.includes("Header") &&
						viewport[1]?.includes(`Working ${frame}`) &&
						viewport[2]?.includes("Footer"),
				);
			}
		});

		const cases: Array<{ from: string[]; to: string[] }> = [
			{ from: ["Line 0", "Line 1", "Line 2", "Line 3"], to: ["CHANGED", "Line 1", "Line 2", "Line 3"] },
			{ from: ["Line 0", "Line 1", "Line 2", "Line 3"], to: ["Line 0", "Line 1", "Line 2", "CHANGED"] },
			{
				from: ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"],
				to: ["Line 0", "CHANGED 1", "Line 2", "CHANGED 3", "Line 4"],
			},
		];
		for (const { from, to } of cases) {
			await withMainTui(from, async ({ terminal, tui, component }) => {
				component.lines = to;
				tui.requestRender();
				await terminal.waitForRender(tui);
				const viewport = terminal.getViewport();
				for (const [i, expected] of to.entries()) {
					assert.ok(viewport[i]?.includes(expected), `row ${i}: expected ${expected}, got ${viewport[i]}`);
				}
			});
		}
	});

	it("resets styles after each rendered line", async () => {
		await withMainTui(
			["\x1b[3mItalic", "Plain"],
			async ({ terminal }) => {
				assert.strictEqual(terminal.getCell(1, 0).isItalic(), 0);
			},
			{ cols: 20, rows: 6 },
		);
	});

	it("handles transition from content to empty and back to content", async () => {
		await withMainTui(["Line 0", "Line 1", "Line 2"], async ({ terminal, tui, component }) => {
			assert.ok(terminal.getViewport()[0]?.includes("Line 0"));
			component.lines = [];
			tui.requestRender();
			await terminal.waitForRender(tui);

			component.lines = ["New Line 0", "New Line 1"];
			tui.requestRender();
			await terminal.waitForRender(tui);
			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("New Line 0") && viewport[1]?.includes("New Line 1"));
		});
	});

	it("full re-renders when deleted lines move the viewport upward and stays differential on subsequent appends", async () => {
		await withMainTui(
			Array.from({ length: 12 }, (_, i) => `Line ${i}`),
			async ({ terminal, tui, component }) => {
				const initialRedraws = tui.fullRedraws;
				component.lines = Array.from({ length: 7 }, (_, i) => `Line ${i}`);
				tui.requestRender();
				await terminal.waitForRender(tui);
				assert.ok(tui.fullRedraws > initialRedraws);
				assert.deepStrictEqual(terminal.getViewport(), ["Line 2", "Line 3", "Line 4", "Line 5", "Line 6"]);
			},
			{ cols: 20, rows: 5 },
		);

		await withMainTui(
			Array.from({ length: 8 }, (_, i) => `Line ${i}`),
			async ({ terminal, tui, component }) => {
				const initialRedraws = tui.fullRedraws;
				component.lines = ["Line 0", "Line 1"];
				tui.requestRender();
				await terminal.waitForRender(tui);
				assert.ok(tui.fullRedraws > initialRedraws);
				const redrawsAfterShrink = tui.fullRedraws;

				component.lines = ["Line 0", "Line 1", "Line 2"];
				tui.requestRender();
				await terminal.waitForRender(tui);
				assert.strictEqual(tui.fullRedraws, redrawsAfterShrink);
				assert.deepStrictEqual(terminal.getViewport(), ["Line 0", "Line 1", "Line 2", "", ""]);
			},
			{ cols: 20, rows: 5 },
		);
	});

	it("clears stale content when maxLinesRendered was inflated by a transient component", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const chat = new TestComponent();
		const editor = new TestComponent();
		tui.addChild(chat);
		tui.addChild(editor);

		chat.lines = Array.from({ length: 15 }, (_, i) => `Chat ${i}`);
		const editorLines = ["Editor 0", "Editor 1", "Editor 2"];
		editor.lines = editorLines;
		tui.start();
		try {
			await terminal.waitForRender(tui);
			editor.lines = Array.from({ length: 8 }, (_, i) => `Selector ${i}`);
			tui.requestRender();
			await terminal.waitForRender(tui);

			editor.lines = editorLines;
			tui.requestRender();
			await terminal.waitForRender(tui);

			const redrawsBeforeSwitch = tui.fullRedraws;
			chat.lines = Array.from({ length: 12 }, (_, i) => `Chat ${i}`);
			tui.requestRender();
			await terminal.waitForRender(tui);

			assert.ok(tui.fullRedraws > redrawsBeforeSwitch);
			assert.deepStrictEqual(terminal.getViewport(), [
				"Chat 5",
				"Chat 6",
				"Chat 7",
				"Chat 8",
				"Chat 9",
				"Chat 10",
				"Chat 11",
				"Editor 0",
				"Editor 1",
				"Editor 2",
			]);
		} finally {
			tui.stop();
		}
	});
});

class CountingTuiMainScreen extends TuiMainScreen {
	preparedLines = 0;

	protected override prepareTextLine(line: string): string {
		this.preparedLines += 1;
		return super.prepareTextLine(line);
	}
}

// #6665: a frame must not process every transcript line again.
describe("TUI line reuse", () => {
	it("prepares only changed rows and the bottom screen", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new CountingTuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			tui.preparedLines = 0;
			component.lines = [...component.lines.slice(0, 29), "Status"];
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.preparedLines, 5);
			assert.deepStrictEqual(terminal.getViewport(), ["Line 25", "Line 26", "Line 27", "Line 28", "Status"]);

			tui.preparedLines = 0;
			terminal.clearWrites();
			component.lines = ["Changed 0", ...component.lines.slice(1)];
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.preparedLines, 6);
			assert.ok(terminal.getWrites().includes("Changed 0"));
		} finally {
			tui.stop();
		}
	});

	it("clears a removed trailing empty line and appends after it", async () => {
		await withMainTui(
			["top", "a", ""],
			async ({ terminal, tui, component }) => {
				terminal.clearWrites();
				component.lines = ["top", "a"];
				tui.requestRender();
				await terminal.waitForRender(tui);
				assert.ok(terminal.getWrites().includes("\x1b[2K"));

				component.lines = ["top", "a", "b"];
				tui.requestRender();
				await terminal.waitForRender(tui);
				assert.deepStrictEqual(terminal.getViewport(), ["top", "a", "b", "", ""]);
			},
			{ cols: 20, rows: 5 },
		);
	});

	it("resolves fake cursors above the screen again when the hardware cursor setting changes", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new TuiMainScreen(terminal);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01");
		const filler = new TestComponent();
		filler.lines = Array.from({ length: 10 }, (_, i) => `Line ${i}`);
		tui.addChild(input);
		tui.addChild(filler);
		tui.setFocus(input);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			tui.requestRender();
			await terminal.waitForRender(tui);
			terminal.clearWrites();
			tui.setShowHardwareCursor(true);
			await terminal.waitForRender(tui);
			assert.ok(terminal.getWrites().includes("> abc"));
			assert.ok(!terminal.getWrites().includes("\x1b[7m"));
		} finally {
			tui.stop();
		}
	});

	it("restores the rows an overlay covered once it closes", async () => {
		await withMainTui(
			Array.from({ length: 30 }, (_, i) => `Line ${i}`),
			async ({ terminal, tui }) => {
				const overlay = new TestComponent();
				overlay.lines = ["OVERLAY"];
				const handle = tui.showOverlay(overlay, { width: 10, anchor: "top-left" });
				await terminal.waitForRender(tui);
				assert.ok(terminal.getViewport()[0]?.startsWith("OVERLAY"));

				handle.hide();
				await terminal.waitForRender(tui);
				assert.deepStrictEqual(terminal.getViewport(), ["Line 25", "Line 26", "Line 27", "Line 28", "Line 29"]);
			},
			{ cols: 20, rows: 5 },
		);
	});

	it("draws an image above the screen again after an overlay that registered a taller image hid it", async () => {
		const reach = getMaxKittyImageRows() + 3;
		const image = encodeKitty("AAAA", { columns: 2, rows: reach, imageId: 93, moveCursor: false });
		const filler = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		const imageRow = filler.length - 5 - (reach - 1);
		const lines = [...filler.slice(0, imageRow), image, ...filler.slice(imageRow + 1)];

		await withMainTui(
			lines,
			async ({ terminal, tui }) => {
				const overlay: Component = {
					render: () => {
						registerKittyImageMetadata({ imageId: 94, columns: 2, rows: reach, widthPx: 20, heightPx: 20 });
						return ["OVERLAY"];
					},
					invalidate: () => {},
				};
				const handle = tui.showOverlay(overlay, { width: 10, anchor: "top-left" });
				await terminal.waitForRender(tui);

				terminal.clearWrites();
				handle.hide();
				await terminal.waitForRender(tui);
				assert.ok(terminal.getWrites().includes(image));
			},
			{ cols: 40, rows: 5 },
		);
	});

	it("redraws former image rows after restoring render state, also when they became empty", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const first = new TuiMainScreen(terminal);
		const component = new TestComponent();
		first.addChild(component);
		component.lines = ["top", encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 95, moveCursor: false })];
		first.start();
		await terminal.waitForRender(first);
		const state = first.captureRenderState();
		first.stop({ preserveScreen: true });

		const second = new TuiMainScreen(terminal);
		second.addChild(component);
		second.restoreRenderState(state);
		component.lines = ["top", ""];
		terminal.clearWrites();
		second.start();
		try {
			await terminal.waitForRender(second);
			assert.ok(terminal.getWrites().includes("\x1b[2K"));
		} finally {
			second.stop();
		}
	});

	it("deletes images of reused rows above the screen during full redraws", async () => {
		const image = encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 91, moveCursor: false });
		const lines = [image, ...Array.from({ length: 10 }, (_, i) => `Line ${i}`)];
		await withMainTui(
			lines,
			async ({ terminal, tui, component }) => {
				component.lines = [...lines.slice(0, 10), "Status"];
				tui.requestRender();
				await terminal.waitForRender(tui);

				terminal.clearWrites();
				terminal.resize(50, 5);
				await terminal.waitForRender(tui);
				assert.ok(terminal.getWrites().includes(deleteKittyImage(91)));
			},
			{ cols: 40, rows: 5 },
		);
	});
});

describe("TUI fake cursor", () => {
	it("draws focused fake cursor in reverse video, omits with hardware cursor, and keeps unfocused fake cursor", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new TuiMainScreen(terminal);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01");
		tui.addChild(input);
		tui.setFocus(input);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.ok(terminal.getWrites().includes("> \x1b[7ma\x1b[27mbc"));

			terminal.clearWrites();
			tui.setShowHardwareCursor(true);
			await terminal.waitForRender(tui);
			assert.ok(!terminal.getWrites().includes("\x1b[7m"));
			assert.ok(!terminal.getWrites().includes("\x1b_pi:"));
		} finally {
			tui.stop();
		}

		const unfocusedTerm = new LoggingVirtualTerminal(20, 5);
		const unfocusedTui = new TuiMainScreen(unfocusedTerm, true);
		const unfocusedInput = new Input();
		unfocusedInput.setValue("abc");
		unfocusedInput.handleInput("\x01");
		unfocusedTui.addChild(unfocusedInput);
		unfocusedTui.start();
		try {
			await unfocusedTerm.waitForRender(unfocusedTui);
			assert.ok(unfocusedTerm.getWrites().includes("> \x1b[7ma\x1b[27mbc"));
		} finally {
			unfocusedTui.stop();
		}
	});

	it("omits the focused fake cursor when truncation dropped its end marker", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new TuiMainScreen(terminal, true);
		const base = new TestComponent();
		base.lines = [sliceByColumn(`ab${CURSOR_MARKER}${renderFakeCursor("c")}def`, 0, 3, true)];
		tui.addChild(base);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.ok(!terminal.getWrites().includes("\x1b[7m"));
			assert.ok(terminal.getWrites().endsWith("\x1b[3G"));
		} finally {
			tui.stop();
		}
	});

	it("keeps the cursor when an overlay ends directly left of it", async () => {
		for (const showHardwareCursor of [false, true]) {
			const terminal = new LoggingVirtualTerminal(20, 5);
			const tui = new TuiMainScreen(terminal, showHardwareCursor);
			const base = new TestComponent();
			base.lines = [`abc${CURSOR_MARKER}${renderFakeCursor("d")}ef`];
			tui.addChild(base);
			const overlay = new TestComponent();
			overlay.lines = ["XXX"];
			tui.showOverlay(overlay, { row: 0, col: 0, width: 3 });
			tui.start();
			try {
				await terminal.waitForRender(tui);
				const writes = terminal.getWrites();
				assert.ok(writes.includes("XXX"));
				assert.strictEqual(writes.includes("\x1b[7md"), !showHardwareCursor);
				assert.ok(writes.endsWith("\x1b[4G"));
			} finally {
				tui.stop();
			}
		}
	});
});
