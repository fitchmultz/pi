import assert from "node:assert";
import { type TestContext, test } from "node:test";
import { CancellableLoader } from "../src/components/cancellable-loader.ts";
import { Loader } from "../src/components/loader.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function startLoader(t: TestContext): Loader {
	const tui = new TuiAltScreen(new VirtualTerminal());
	const loader = new Loader(
		tui,
		(s) => s,
		(s) => s,
		"Working",
	);
	t.after(() => {
		loader.stop();
		tui.stop({ preserveScreen: true });
	});
	return loader;
}

function frame(loader: Loader): string {
	return loader.render(40)[1].trim();
}

await test("Loader", async (suite) => {
	await suite.test("keeps the full first interval, then aligns staggered ticks without aligning glyphs", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 79 });
		const first = startLoader(t);
		assert.equal(frame(first), "⠋ Working");
		t.mock.timers.tick(79);
		assert.equal(frame(first), "⠋ Working");
		t.mock.timers.tick(1);
		assert.equal(frame(first), "⠙ Working");

		t.mock.timers.tick(10);
		const second = startLoader(t);
		t.mock.timers.tick(71); // 240 ms: only the first loader is on the grid yet.
		assert.equal(frame(first), "⠹ Working");
		assert.equal(frame(second), "⠋ Working");
		t.mock.timers.tick(9);
		assert.equal(frame(second), "⠙ Working");
		t.mock.timers.tick(70);
		assert.equal(frame(first), "⠹ Working");
		assert.equal(frame(second), "⠙ Working");
		t.mock.timers.tick(1); // 320 ms: both advance once.
		assert.equal(frame(first), "⠸ Working");
		assert.equal(frame(second), "⠹ Working");
	});

	await suite.test(
		"advances once after a stall, skips no glyphs, and cancels pending ticks on stop or restart",
		(t) => {
			t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
			const loader = startLoader(t);
			t.mock.timers.tick(80);
			t.mock.timers.setTime(479);
			t.mock.timers.tick(0);
			assert.equal(frame(loader), "⠹ Working");
			t.mock.timers.tick(80);
			assert.equal(frame(loader), "⠹ Working");
			t.mock.timers.tick(1);
			assert.equal(frame(loader), "⠸ Working");

			loader.stop();
			t.mock.timers.tick(100);
			assert.equal(frame(loader), "⠸ Working");
			loader.start();
			t.mock.timers.tick(40);
			loader.start();
			t.mock.timers.tick(79);
			assert.equal(frame(loader), "⠸ Working");
			t.mock.timers.tick(1);
			assert.equal(frame(loader), "⠼ Working");
		},
	);

	await suite.test("CancellableLoader invokes onAbort at most once on repeated or re-entrant Escape", (t) => {
		const tui = new TuiAltScreen(new VirtualTerminal());
		const loader = new CancellableLoader(
			tui,
			(s) => s,
			(s) => s,
			"Working",
		);
		t.after(() => {
			loader.dispose();
			tui.stop({ preserveScreen: true });
		});

		let abortCount = 0;
		loader.onAbort = () => {
			abortCount++;
			// Re-entrant Escape during callback must also be ignored.
			loader.handleInput("\x1b");
		};

		assert.equal(loader.aborted, false);
		loader.handleInput("\x1b");
		loader.handleInput("\x1b");
		loader.handleInput("\x1b");

		assert.equal(loader.aborted, true);
		assert.equal(loader.signal.aborted, true);
		assert.equal(abortCount, 1);
	});
});
