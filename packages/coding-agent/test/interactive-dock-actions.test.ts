import assert from "node:assert/strict";
import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { expect, onTestFinished, test } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { createHarness, getUserTexts } from "./suite/harness.ts";
import { createTestAgentSessionRuntime, getInteractiveModeRenderer } from "./suite/ui-harness.ts";

const DRAFT_IMAGE: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9foAAAAASUVORK5CYII=",
};
const QUEUED_IMAGE: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
};
const HUMAN_SENDER = { origin: { kind: "human" } } as const;
const AGENT_SENDER = { origin: { kind: "agent", name: "reviewer" } } as const;

async function openInteractiveMode() {
	const ui = Promise.withResolvers<ExtensionUIContext>();
	const harness = await createHarness({
		settings: { quietStartup: true },
		extensionFactories: [
			(pi) => {
				pi.on("session_start", (_event, context) => {
					ui.resolve(context.ui);
				});
			},
		],
	});
	const terminal = new VirtualTerminal(65, 22);
	const mode = new InteractiveMode(createTestAgentSessionRuntime(harness), { terminal, tuiMode: "fullscreen" });
	onTestFinished(async () => {
		try {
			await mode.stop("resume-hint");
		} finally {
			harness.cleanup();
		}
	});
	await mode.init();
	const renderer = getInteractiveModeRenderer(mode);
	return {
		harness,
		terminal,
		ui: await ui.promise,
		renderer,
		screen: async () => {
			await terminal.waitForRender(renderer);
			return terminal.getViewport().join("\n");
		},
	};
}

function mouseCell(terminal: VirtualTerminal, text: string | RegExp): string {
	const screen = terminal.getViewport();
	const row = screen.findIndex((line) => line.search(text) >= 0);
	expect(row, screen.join("\n")).toBeGreaterThanOrEqual(0);
	return `${screen[row].search(text) + 1};${row + 1}`;
}

test.each(["test steering", /(?:Alt|Option)\+(?:Up|Q)/i])(
	"keyboard and tap restore human prompts with their attachments while leaving agent input queued (%s)",
	async (target) => {
		const { harness, terminal, ui, renderer } = await openInteractiveMode();
		const entered = Promise.withResolvers<boolean>();
		const finish = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		harness.setResponses([
			() => {
				entered.resolve(true);
				return finish.promise;
			},
			fauxAssistantMessage("sent unexpectedly"),
		]);
		const initial = harness.session.prompt("start", HUMAN_SENDER);
		try {
			await entered.promise;
			await harness.session.followUp("peer follow-up", undefined, AGENT_SENDER);
			await harness.session.followUp("unfinished draft", [DRAFT_IMAGE], HUMAN_SENDER);
			terminal.sendInput(process.platform === "win32" ? "\x1bq" : "\x1b[1;3A");
			expect(ui.getEditorText()).toMatch(/^\[image #\d+\]\nunfinished draft$/);
			expect(harness.session.getFollowUpMessages()).toEqual(["peer follow-up"]);

			await harness.session.steer("test steering", [QUEUED_IMAGE], HUMAN_SENDER);
			await terminal.waitForRender(renderer);
			const cell = mouseCell(terminal, target);
			terminal.sendInput(`\x1b[<0;${cell}M`);
			// New agent input doesn't replace any of the human prompts the pointer saw.
			await harness.session.steer("peer correction", undefined, AGENT_SENDER);
			await terminal.waitForRender(renderer);
			expect(terminal.getViewport().join("\n")).not.toMatch(/peer (?:correction|follow-up)/);
			terminal.sendInput(`\x1b[<0;${cell}m`);

			expect(ui.getEditorText()).toMatch(/^\[image #\d+\] \[image #\d+\]\ntest steering\n\nunfinished draft$/);
			expect(harness.session.getSteeringMessages()).toEqual(["peer correction"]);
			expect(harness.session.getFollowUpMessages()).toEqual(["peer follow-up"]);
			expect(harness.session.isStreaming).toBe(true);
			expect(harness.faux.state.callCount).toBe(1);
			terminal.sendInput("!");
			// Only an explicit submit should requeue the edited text and both attachments.
			terminal.sendInput("\r");
			await expect
				.poll(() => harness.session.getQueuedUserPrompts().steering.find(({ origin }) => origin?.kind === "human"))
				.toEqual({
					text: "test steering\n\nunfinished draft!",
					images: [QUEUED_IMAGE, DRAFT_IMAGE],
					...HUMAN_SENDER,
				});
		} finally {
			harness.session.clearQueue();
			finish.resolve(fauxAssistantMessage("finished"));
			await initial;
		}
		expect(getUserTexts(harness)).toEqual(["start"]);
		expect(harness.faux.state.callCount).toBe(1);
	},
);

test("a click never dequeues a different prompt that replaced the one pressed", async () => {
	const { harness, terminal, ui, renderer } = await openInteractiveMode();
	await harness.session.steer("old correction", undefined, HUMAN_SENDER);
	await terminal.waitForRender(renderer);
	const oldCell = mouseCell(terminal, "old correction");
	terminal.sendInput(`\x1b[<0;${oldCell}M`);

	harness.session.clearQueue("user");
	await harness.session.steer("new correction", undefined, HUMAN_SENDER);
	await terminal.waitForRender(renderer);
	terminal.sendInput(`\x1b[<0;${oldCell}m`);
	expect(harness.session.getSteeringMessages()).toEqual(["new correction"]);
	expect(ui.getEditorText()).toBe("");

	await harness.session.followUp("later question", undefined, HUMAN_SENDER);
	await terminal.waitForRender(renderer);
	expect(terminal.getViewport().join("\n")).toContain("1 steering, 1 follow-up · [Edit all]");
	const newCell = mouseCell(terminal, "Follow-up: later question");
	terminal.sendInput(`\x1b[<0;${newCell}M`);
	terminal.sendInput(`\x1b[<0;${newCell}m`);
	expect(ui.getEditorText()).toBe("new correction\n\nlater question");
	expect(harness.session.pendingMessageCount).toBe(0);
});

test("compact view confirms mode changes without posting again for an unchanged mode", async () => {
	const { harness, ui, screen } = await openInteractiveMode();
	assert(typeof ui.runSlashCommand === "function", "Interactive Pi must expose slash commands");
	expect(await ui.runSlashCommand("/cv on")).toEqual({ kind: "applied" });
	expect(harness.settingsManager.getCompactView()).toBe(true);
	ui.notify("Something happened between commands", "warning");
	expect(await ui.runSlashCommand("/compact-view on")).toEqual({ kind: "applied" });
	ui.notify("Reveal Activity to inspect both command results", "warning");
	ui.setToolsExpanded(true);
	expect((await screen()).match(/Compact view: on/g)).toHaveLength(1);

	expect(await ui.runSlashCommand("/cv")).toEqual({ kind: "applied" });
	expect(harness.settingsManager.getCompactView()).toBe("hybrid");
	expect(await screen()).toContain("Compact view: hybrid");
	expect(await ui.runSlashCommand("/cv")).toEqual({ kind: "applied" });
	expect(harness.settingsManager.getCompactView()).toBe(false);
	const off = await screen();
	expect(off).toContain("Compact view: off");
	expect(off).not.toContain("remembered for new sessions");
});
