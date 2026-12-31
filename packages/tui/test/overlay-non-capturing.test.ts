import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component, Focusable } from "../src/tui.ts";
import { Container, type TuiBase } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class StaticOverlay implements Component {
	private readonly lines: string[];

	constructor(lines: string[]) {
		this.lines = lines;
	}

	render(): string[] {
		return this.lines;
	}

	invalidate(): void {}
}

class FocusableOverlay implements Component, Focusable {
	focused = false;
	inputs: string[] = [];
	private readonly lines: string[];

	constructor(lines: string[]) {
		this.lines = lines;
	}

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	render(): string[] {
		return this.lines;
	}

	invalidate(): void {}
}

async function renderAndFlush(tui: TuiBase, terminal: VirtualTerminal): Promise<void> {
	tui.requestRender(true);
	await new Promise<void>((resolve) => process.nextTick(resolve));
	await terminal.waitForRender(tui);
}

interface OverlayHarness {
	terminal: VirtualTerminal;
	tui: TuiMainScreen;
	editor: FocusableOverlay;
	flush: () => Promise<void>;
	sendAndFlush: (data: string) => Promise<void>;
}

async function withHarness(
	run: (harness: OverlayHarness) => Promise<void>,
	options: { width?: number; height?: number; focusEditor?: boolean; child?: Component } = {},
): Promise<void> {
	const terminal = new VirtualTerminal(options.width ?? 80, options.height ?? 24);
	const tui = new TuiMainScreen(terminal);
	const editor = new FocusableOverlay(["EDITOR"]);
	tui.addChild(options.child ?? new StaticOverlay([]));
	if (options.focusEditor !== false) {
		tui.setFocus(editor);
	}
	tui.start();
	const flush = () => renderAndFlush(tui, terminal);
	const sendAndFlush = async (data: string) => {
		terminal.sendInput(data);
		await flush();
	};
	try {
		await run({ terminal, tui, editor, flush, sendAndFlush });
	} finally {
		tui.stop();
	}
}

describe("TUI overlay non-capturing", () => {
	describe("focus management", () => {
		it("non-capturing overlay preserves focus on creation, focus(), unfocus(), setHidden(), and hide()", async () => {
			await withHarness(async ({ tui, editor, flush }) => {
				const overlay = new FocusableOverlay(["OVERLAY"]);
				const handle = tui.showOverlay(overlay, { nonCapturing: true });
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(overlay.focused, false);

				handle.focus();
				await flush();
				assert.strictEqual(editor.focused, false);
				assert.strictEqual(overlay.focused, true);
				assert.strictEqual(handle.isFocused(), true);

				handle.unfocus();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(overlay.focused, false);
				assert.strictEqual(handle.isFocused(), false);

				handle.setHidden(true);
				handle.setHidden(false);
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(overlay.focused, false);

				handle.hide();
				await flush();
				assert.strictEqual(editor.focused, true);
			});
		});

		it("hide() when focused restores focus correctly", async () => {
			await withHarness(async ({ tui, editor, flush }) => {
				const overlay = new FocusableOverlay(["OVERLAY"]);
				const handle = tui.showOverlay(overlay, { nonCapturing: true });
				handle.focus();
				handle.hide();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(overlay.focused, false);
			});
		});

		it("capturing overlay removed with non-capturing below restores focus to editor", async () => {
			await withHarness(async ({ tui, editor, flush }) => {
				const nonCapturing = new FocusableOverlay(["NC"]);
				const capturing = new FocusableOverlay(["CAP"]);
				tui.showOverlay(nonCapturing, { nonCapturing: true });
				const handle = tui.showOverlay(capturing);
				assert.strictEqual(capturing.focused, true);
				handle.hide();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(nonCapturing.focused, false);
			});
		});

		it("sub-overlay cleanup then hideOverlay restores focus and input to editor", async () => {
			await withHarness(async ({ tui, editor, flush, sendAndFlush }) => {
				const timer = new FocusableOverlay(["TIMER"]);
				const controller = new FocusableOverlay(["CTRL"]);
				const timerHandle = tui.showOverlay(timer, { nonCapturing: true });
				tui.showOverlay(controller);
				assert.strictEqual(controller.focused, true);
				assert.strictEqual(editor.focused, false);
				timerHandle.hide();
				tui.hideOverlay();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(controller.focused, false);
				assert.strictEqual(timer.focused, false);
				await sendAndFlush("x");
				assert.deepStrictEqual(editor.inputs, ["x"]);
				assert.deepStrictEqual(controller.inputs, []);
				assert.deepStrictEqual(timer.inputs, []);
			});
		});

		it("removed focused child overlay does not become parent overlay fallback", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const child = new FocusableOverlay(["CHILD"]);
				const parent = new FocusableOverlay(["PARENT"]);
				const childHandle = tui.showOverlay(child, { nonCapturing: true });
				childHandle.focus();
				const parentHandle = tui.showOverlay(parent);
				assert.strictEqual(parent.focused, true);

				childHandle.hide();
				parentHandle.hide();
				await sendAndFlush("x");

				assert.deepStrictEqual(editor.inputs, ["x"]);
				assert.deepStrictEqual(child.inputs, []);
				assert.deepStrictEqual(parent.inputs, []);
				assert.strictEqual(editor.focused, true);
			});
		});

		it("microtask-deferred sub-overlay pattern (showExtensionCustom simulation) restores focus", async () => {
			await withHarness(async ({ tui, editor, flush, sendAndFlush }) => {
				const timer = new FocusableOverlay(["TIMER"]);
				const controller = new FocusableOverlay(["CTRL"]);
				let timerHandle: ReturnType<typeof tui.showOverlay> | null = null;
				let doneFn: () => void = () => {
					throw new Error("doneFn was not initialized");
				};

				const overlayPromise = new Promise<void>((resolve) => {
					doneFn = () => {
						if (!timerHandle) throw new Error("timerHandle was not initialized");
						timerHandle.hide();
						tui.hideOverlay();
						resolve();
					};
					timerHandle = tui.showOverlay(timer, { nonCapturing: true });
					Promise.resolve(controller).then((c) => {
						tui.showOverlay(c);
					});
				});

				await Promise.resolve();
				await flush();
				assert.strictEqual(controller.focused, true);
				assert.strictEqual(editor.focused, false);

				doneFn();
				await overlayPromise;
				await flush();
				assert.strictEqual(editor.focused, true, "editor should regain focus");
				assert.strictEqual(controller.focused, false);
				assert.strictEqual(timer.focused, false);

				await sendAndFlush("x");
				assert.deepStrictEqual(editor.inputs, ["x"], "editor should receive input after close");
				assert.deepStrictEqual(controller.inputs, []);
			});
		});

		it("handleInput redirection skips non-capturing overlays when focused overlay becomes invisible", async () => {
			await withHarness(async ({ tui, sendAndFlush }) => {
				const fallbackCapturing = new FocusableOverlay(["FALLBACK"]);
				const nonCapturing = new FocusableOverlay(["NC"]);
				const primary = new FocusableOverlay(["PRIMARY"]);
				let isVisible = true;
				tui.showOverlay(fallbackCapturing);
				tui.showOverlay(nonCapturing, { nonCapturing: true });
				tui.showOverlay(primary, { visible: () => isVisible });
				assert.strictEqual(primary.focused, true);
				isVisible = false;
				await sendAndFlush("x");
				assert.deepStrictEqual(primary.inputs, []);
				assert.deepStrictEqual(nonCapturing.inputs, []);
				assert.deepStrictEqual(fallbackCapturing.inputs, ["x"]);
				assert.strictEqual(fallbackCapturing.focused, true);
			});
		});

		it("active base focus replacement receives close input before overlay restore", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const replacement = new FocusableOverlay(["REPLACEMENT"]);
				const overlay = new FocusableOverlay(["OVERLAY"]);
				overlay.handleInput = (data: string) => {
					overlay.inputs.push(data);
					if (data === "b") tui.setFocus(replacement);
				};
				replacement.handleInput = (data: string) => {
					replacement.inputs.push(data);
					if (data === "\r") tui.setFocus(editor);
				};
				tui.showOverlay(overlay);
				assert.strictEqual(overlay.focused, true);
				await sendAndFlush("b");
				assert.strictEqual(replacement.focused, true);

				await sendAndFlush("\r");
				assert.deepStrictEqual(replacement.inputs, ["\r"]);
				assert.deepStrictEqual(overlay.inputs, ["b"]);
				assert.strictEqual(overlay.focused, true);

				await sendAndFlush("x");
				assert.deepStrictEqual(overlay.inputs, ["b", "x"]);
			});
		});

		it("active replacement still receives input when it is another overlay preFocus", async () => {
			await withHarness(async ({ tui, editor, terminal, sendAndFlush }) => {
				const replacement = new FocusableOverlay(["REPLACEMENT"]);
				const passive = new FocusableOverlay(["PASSIVE"]);
				const overlay = new FocusableOverlay(["OVERLAY"]);
				overlay.handleInput = (data: string) => {
					overlay.inputs.push(data);
					if (data === "b") tui.setFocus(replacement);
				};
				replacement.handleInput = (data: string) => {
					replacement.inputs.push(data);
					if (data === "\r") tui.setFocus(editor);
				};
				tui.setFocus(replacement);
				tui.showOverlay(passive, { nonCapturing: true });
				tui.setFocus(editor);
				tui.showOverlay(overlay);
				await sendAndFlush("b");
				assert.strictEqual(replacement.focused, true);

				terminal.sendInput("1");
				await sendAndFlush("\r");
				assert.deepStrictEqual(replacement.inputs, ["1", "\r"]);
				assert.deepStrictEqual(overlay.inputs, ["b"]);
				assert.strictEqual(overlay.focused, true);
			});
		});

		it("blocked replacement can move focus internally before overlay restore", async () => {
			const base = new Container();
			await withHarness(
				async ({ tui, editor, terminal, sendAndFlush }) => {
					const firstReplacement = new FocusableOverlay(["FIRST"]);
					const secondReplacement = new FocusableOverlay(["SECOND"]);
					const overlay = new FocusableOverlay(["OVERLAY"]);
					overlay.handleInput = (data: string) => {
						overlay.inputs.push(data);
						if (data === "b") tui.setFocus(firstReplacement);
					};
					firstReplacement.handleInput = (data: string) => {
						firstReplacement.inputs.push(data);
						if (data === "n") tui.setFocus(secondReplacement);
					};
					secondReplacement.handleInput = (data: string) => {
						secondReplacement.inputs.push(data);
						if (data === "\r") {
							base.clear();
							base.addChild(editor);
							tui.setFocus(editor);
						}
					};
					base.addChild(editor);
					base.addChild(firstReplacement);
					base.addChild(secondReplacement);

					tui.showOverlay(overlay);
					await sendAndFlush("b");
					await sendAndFlush("n");
					terminal.sendInput("2");
					await sendAndFlush("\r");

					assert.deepStrictEqual(overlay.inputs, ["b"]);
					assert.deepStrictEqual(firstReplacement.inputs, ["n"]);
					assert.deepStrictEqual(secondReplacement.inputs, ["2", "\r"]);
					assert.strictEqual(overlay.focused, true);
				},
				{ child: base },
			);
		});

		it("removed replacement restores overlay even when overlay preFocus differs from next focus", async () => {
			const base = new Container();
			await withHarness(
				async ({ tui, editor, terminal, sendAndFlush }) => {
					const palette = new FocusableOverlay(["PALETTE"]);
					const replacement = new FocusableOverlay(["REPLACEMENT"]);
					const overlay = new FocusableOverlay(["OVERLAY"]);
					overlay.handleInput = (data: string) => {
						overlay.inputs.push(data);
						if (data === "b") tui.setFocus(replacement);
					};
					replacement.handleInput = (data: string) => {
						replacement.inputs.push(data);
						if (data === "\r") {
							base.clear();
							base.addChild(editor);
							tui.setFocus(editor);
						}
					};
					base.addChild(editor);
					base.addChild(palette);
					base.addChild(replacement);
					tui.setFocus(palette);

					tui.showOverlay(overlay);
					await sendAndFlush("b");
					terminal.sendInput("\r");
					await sendAndFlush("x");

					assert.deepStrictEqual(overlay.inputs, ["b", "x"]);
					assert.deepStrictEqual(replacement.inputs, ["\r"]);
					assert.deepStrictEqual(editor.inputs, []);
					assert.strictEqual(overlay.focused, true);
				},
				{ child: base, focusEditor: false },
			);
		});

		it("unfocus target releases a blocked overlay while replacement remains focused", async () => {
			await withHarness(
				async ({ tui, terminal, sendAndFlush }) => {
					const fallback = new FocusableOverlay(["FALLBACK"]);
					const target = new FocusableOverlay(["TARGET"]);
					const replacement = new FocusableOverlay(["REPLACEMENT"]);
					const overlay = new FocusableOverlay(["OVERLAY"]);
					replacement.handleInput = (data: string) => {
						replacement.inputs.push(data);
						if (data === "\r") tui.setFocus(fallback);
					};
					const overlayHandle = tui.showOverlay(overlay);
					overlay.handleInput = (data: string) => {
						overlay.inputs.push(data);
						if (data === "b") {
							tui.setFocus(replacement);
							overlayHandle.unfocus({ target });
						}
					};

					await sendAndFlush("b");
					assert.strictEqual(replacement.focused, true);
					terminal.sendInput("\r");
					await sendAndFlush("x");

					assert.deepStrictEqual(overlay.inputs, ["b"]);
					assert.deepStrictEqual(replacement.inputs, ["\r"]);
					assert.deepStrictEqual(fallback.inputs, []);
					assert.deepStrictEqual(target.inputs, ["x"]);
				},
				{ focusEditor: false },
			);
		});

		it("handleInput restores focus to a visible focused overlay after base focus steal", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const replacement = new FocusableOverlay(["REPLACEMENT"]);
				const overlay = new FocusableOverlay(["OVERLAY"]);
				tui.showOverlay(overlay);
				assert.strictEqual(overlay.focused, true);
				tui.setFocus(replacement);
				tui.setFocus(editor);
				await sendAndFlush("x");
				assert.deepStrictEqual(overlay.inputs, ["x"]);
				assert.deepStrictEqual(editor.inputs, []);
				assert.strictEqual(overlay.focused, true);
			});
		});

		it("handleInput restores focus to explicitly focused raw sub-overlay after base focus steal", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const controller = new FocusableOverlay(["CONTROLLER"]);
				const subOverlay = new FocusableOverlay(["SUB"]);
				tui.showOverlay(controller);
				const subHandle = tui.showOverlay(subOverlay, { nonCapturing: true });
				subHandle.focus();
				tui.setFocus(editor);
				await sendAndFlush("x");
				assert.deepStrictEqual(subOverlay.inputs, ["x"]);
				assert.deepStrictEqual(controller.inputs, []);
				assert.deepStrictEqual(editor.inputs, []);
			});
		});

		it("passive non-capturing overlay does not regain input after base focus", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const passive = new FocusableOverlay(["PASSIVE"]);
				tui.showOverlay(passive, { nonCapturing: true });
				await sendAndFlush("x");
				assert.deepStrictEqual(editor.inputs, ["x"]);
				assert.deepStrictEqual(passive.inputs, []);
				assert.strictEqual(editor.focused, true);
			});
		});

		it("explicitly focused non-capturing overlay regains input after base focus steal", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const overlay = new FocusableOverlay(["NC"]);
				const handle = tui.showOverlay(overlay, { nonCapturing: true });
				handle.focus();
				tui.setFocus(editor);
				await sendAndFlush("x");
				assert.deepStrictEqual(overlay.inputs, ["x"]);
				assert.deepStrictEqual(editor.inputs, []);
			});
		});

		it("unfocus() prevents visible overlay from regaining input", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const overlay = new FocusableOverlay(["OVERLAY"]);
				const handle = tui.showOverlay(overlay);
				handle.unfocus();
				await sendAndFlush("x");
				assert.deepStrictEqual(editor.inputs, ["x"]);
				assert.deepStrictEqual(overlay.inputs, []);
				assert.strictEqual(editor.focused, true);
			});
		});

		it("setFocus(null) explicitly clears visible overlay restore", async () => {
			await withHarness(
				async ({ tui, sendAndFlush }) => {
					const overlay = new FocusableOverlay(["OVERLAY"]);
					tui.showOverlay(overlay);
					tui.setFocus(null);
					await sendAndFlush("x");
					assert.deepStrictEqual(overlay.inputs, []);
					assert.strictEqual(overlay.focused, false);
				},
				{ focusEditor: false },
			);
		});

		it("blocked replacement setFocus(null) resumes the visible overlay", async () => {
			await withHarness(
				async ({ tui, terminal, sendAndFlush }) => {
					const replacement = new FocusableOverlay(["REPLACEMENT"]);
					const overlay = new FocusableOverlay(["OVERLAY"]);
					replacement.handleInput = (data: string) => {
						replacement.inputs.push(data);
						if (data === "\r") tui.setFocus(null);
					};
					overlay.handleInput = (data: string) => {
						overlay.inputs.push(data);
						if (data === "b") tui.setFocus(replacement);
					};
					tui.showOverlay(overlay);
					await sendAndFlush("b");
					terminal.sendInput("\r");
					await sendAndFlush("x");
					assert.deepStrictEqual(replacement.inputs, ["\r"]);
					assert.deepStrictEqual(overlay.inputs, ["b", "x"]);
					assert.strictEqual(overlay.focused, true);
				},
				{ focusEditor: false },
			);
		});

		it("temporarily invisible focused overlay falls back without losing restore eligibility", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const overlay = new FocusableOverlay(["OVERLAY"]);
				let visible = true;
				tui.showOverlay(overlay, { visible: () => visible });
				tui.setFocus(editor);
				visible = false;
				await sendAndFlush("x");
				assert.deepStrictEqual(editor.inputs, ["x"]);
				assert.deepStrictEqual(overlay.inputs, []);
				visible = true;
				await sendAndFlush("y");
				assert.deepStrictEqual(editor.inputs, ["x"]);
				assert.deepStrictEqual(overlay.inputs, ["y"]);
			});
		});

		it("temporarily invisible focused overlay with null preFocus restores when visible again", async () => {
			await withHarness(
				async ({ tui, sendAndFlush }) => {
					const overlay = new FocusableOverlay(["OVERLAY"]);
					let visible = true;
					tui.showOverlay(overlay, { visible: () => visible });
					visible = false;
					await sendAndFlush("x");
					assert.deepStrictEqual(overlay.inputs, []);
					visible = true;
					await sendAndFlush("y");
					assert.deepStrictEqual(overlay.inputs, ["y"]);
				},
				{ focusEditor: false },
			);
		});

		it("cyclic overlay preFocus ancestry does not hang focus changes", async () => {
			await withHarness(
				async ({ tui, editor, sendAndFlush }) => {
					const overlay = new FocusableOverlay(["OVERLAY"]);
					tui.setFocus(overlay);
					const handle = tui.showOverlay(overlay, { nonCapturing: true });
					handle.focus();
					tui.setFocus(editor);
					await sendAndFlush("x");
					assert.deepStrictEqual(editor.inputs, ["x"]);
					assert.deepStrictEqual(overlay.inputs, []);
				},
				{ focusEditor: false },
			);
		});

		it("handleInput restores the focus-order top overlay after base focus steal", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const lower = new FocusableOverlay(["LOWER"]);
				const upper = new FocusableOverlay(["UPPER"]);
				const lowerHandle = tui.showOverlay(lower);
				tui.showOverlay(upper);
				lowerHandle.focus();
				tui.setFocus(editor);
				await sendAndFlush("x");
				assert.deepStrictEqual(lower.inputs, ["x"]);
				assert.deepStrictEqual(upper.inputs, []);
				assert.deepStrictEqual(editor.inputs, []);
			});
		});

		it("hideOverlay() does not reassign focus when topmost overlay is non-capturing", async () => {
			await withHarness(async ({ tui, flush }) => {
				const capturing = new FocusableOverlay(["CAP"]);
				const nonCapturing = new FocusableOverlay(["NC"]);
				tui.showOverlay(capturing);
				tui.showOverlay(nonCapturing, { nonCapturing: true });
				assert.strictEqual(capturing.focused, true);
				tui.hideOverlay();
				await flush();
				assert.strictEqual(capturing.focused, true);
			});
		});

		it("multiple capturing and non-capturing overlays restore focus through removals", async () => {
			await withHarness(async ({ tui, editor, flush }) => {
				const c1 = new FocusableOverlay(["C1"]);
				const n1 = new FocusableOverlay(["N1"]);
				const c2 = new FocusableOverlay(["C2"]);
				const n2 = new FocusableOverlay(["N2"]);
				const c1Handle = tui.showOverlay(c1);
				tui.showOverlay(n1, { nonCapturing: true });
				const c2Handle = tui.showOverlay(c2);
				tui.showOverlay(n2, { nonCapturing: true });
				assert.strictEqual(c2.focused, true);
				c2Handle.hide();
				await flush();
				assert.strictEqual(c1.focused, true);
				c1Handle.hide();
				await flush();
				assert.strictEqual(editor.focused, true);
			});
		});

		it("capturing overlay unfocus() on topmost capturing overlay falls back to preFocus", async () => {
			await withHarness(async ({ tui, editor, flush }) => {
				const capturing = new FocusableOverlay(["CAP"]);
				const handle = tui.showOverlay(capturing);
				assert.strictEqual(capturing.focused, true);
				handle.unfocus();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(capturing.focused, false);
			});
		});
	});

	describe("no-op guards", () => {
		it("focus() on hidden or closed overlay and unfocus() on unfocused overlay are no-ops", async () => {
			await withHarness(async ({ tui, editor, flush }) => {
				const overlay = new FocusableOverlay(["OVERLAY"]);
				const handle = tui.showOverlay(overlay, { nonCapturing: true });

				handle.unfocus();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(overlay.focused, false);

				handle.setHidden(true);
				handle.focus();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(handle.isFocused(), false);

				handle.setHidden(false);
				handle.hide();
				handle.focus();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(handle.isFocused(), false);
			});
		});

		it("unfocus() with null preFocus clears focus and does not route input back to overlay", async () => {
			await withHarness(
				async ({ tui, sendAndFlush }) => {
					const overlay = new FocusableOverlay(["OVERLAY"]);
					const handle = tui.showOverlay(overlay);
					assert.strictEqual(overlay.focused, true);
					handle.unfocus();
					assert.strictEqual(overlay.focused, false);
					await sendAndFlush("x");
					assert.deepStrictEqual(overlay.inputs, []);
					assert.strictEqual(handle.isFocused(), false);
				},
				{ focusEditor: false },
			);
		});
	});

	describe("focus cycle prevention", () => {
		it("toggle focus between non-capturing overlays then unfocus returns to editor", async () => {
			await withHarness(async ({ tui, editor, flush }) => {
				const a = new FocusableOverlay(["A"]);
				const b = new FocusableOverlay(["B"]);
				const aHandle = tui.showOverlay(a, { nonCapturing: true });
				const bHandle = tui.showOverlay(b, { nonCapturing: true });
				aHandle.focus();
				bHandle.focus();
				aHandle.focus();
				aHandle.unfocus();
				await flush();
				assert.strictEqual(editor.focused, true);
				assert.strictEqual(a.focused, false);
				assert.strictEqual(b.focused, false);
			});
		});

		it("explicit unfocus target supports cycling between three overlays and editor", async () => {
			await withHarness(async ({ tui, editor, sendAndFlush }) => {
				const a = new FocusableOverlay(["A"]);
				const b = new FocusableOverlay(["B"]);
				const c = new FocusableOverlay(["C"]);
				const aHandle = tui.showOverlay(a);
				const bHandle = tui.showOverlay(b);
				const cHandle = tui.showOverlay(c);

				aHandle.focus();
				await sendAndFlush("a");
				bHandle.focus();
				await sendAndFlush("b");
				cHandle.focus();
				await sendAndFlush("c");
				cHandle.unfocus({ target: editor });
				await sendAndFlush("e");
				aHandle.focus();
				await sendAndFlush("A");
				aHandle.unfocus({ target: editor });
				await sendAndFlush("E");

				assert.deepStrictEqual(a.inputs, ["a", "A"]);
				assert.deepStrictEqual(b.inputs, ["b"]);
				assert.deepStrictEqual(c.inputs, ["c"]);
				assert.deepStrictEqual(editor.inputs, ["e", "E"]);
				assert.strictEqual(editor.focused, true);
			});
		});

		it("explicit null unfocus target clears focus without restoring overlays", async () => {
			await withHarness(
				async ({ tui, sendAndFlush }) => {
					const overlay = new FocusableOverlay(["OVERLAY"]);
					const handle = tui.showOverlay(overlay);
					handle.unfocus({ target: null });
					await sendAndFlush("x");
					assert.deepStrictEqual(overlay.inputs, []);
					assert.strictEqual(handle.isFocused(), false);
				},
				{ focusEditor: false },
			);
		});

		it("hiding focused overlay falls back to next visual-frontmost overlay", async () => {
			await withHarness(async ({ tui, sendAndFlush }) => {
				const a = new FocusableOverlay(["A"]);
				const b = new FocusableOverlay(["B"]);
				const c = new FocusableOverlay(["C"]);
				const aHandle = tui.showOverlay(a);
				const bHandle = tui.showOverlay(b);
				tui.showOverlay(c);
				aHandle.focus();
				bHandle.focus();
				bHandle.setHidden(true);
				await sendAndFlush("x");
				assert.deepStrictEqual(a.inputs, ["x"]);
				assert.deepStrictEqual(c.inputs, []);
				assert.strictEqual(a.focused, true);
			});
		});
	});

	describe("rendering order", () => {
		const cellOpts = { row: 0, col: 0, width: 1, nonCapturing: true } as const;

		it("focus() bumps visual order, preserves relative order on hide, and unfocus() keeps order", async () => {
			await withHarness(
				async ({ tui, terminal, flush }) => {
					const a = tui.showOverlay(new StaticOverlay(["A"]), cellOpts);
					const b = tui.showOverlay(new StaticOverlay(["B"]), cellOpts);
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "B");

					a.focus();
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "A");

					a.unfocus();
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "A");

					const c = tui.showOverlay(new StaticOverlay(["C"]), cellOpts);
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "C");

					a.focus();
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "A");
					assert.strictEqual(a.isFocused(), true);

					b.focus();
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "B");

					b.hide();
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "A");

					a.hide();
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "C");
					c.hide();
				},
				{ width: 20, height: 6 },
			);
		});

		it("capturing overlay hidden and shown again renders on top after unhide", async () => {
			await withHarness(
				async ({ tui, terminal, flush }) => {
					tui.showOverlay(new StaticOverlay(["A"]), cellOpts);
					const capturing = tui.showOverlay(new StaticOverlay(["B"]), { row: 0, col: 0, width: 1 });
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "B");
					capturing.setHidden(true);
					tui.showOverlay(new StaticOverlay(["C"]), cellOpts);
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "C");
					capturing.setHidden(false);
					await flush();
					assert.strictEqual(terminal.getViewport()[0]?.charAt(0), "B");
				},
				{ width: 20, height: 6, focusEditor: false },
			);
		});
	});
});
