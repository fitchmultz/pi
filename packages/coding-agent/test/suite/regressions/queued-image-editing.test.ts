import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { parseWorkingSession } from "../../../src/core/working-session.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness } from "../harness.ts";

const image: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
};

const otherImage = {
	...image,
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPw9vYGAAHGAOKcuPGPAAAAAElFTkSuQmCC",
};

async function openTerminal(session: Harness["session"], agentDir: string) {
	const terminal = new VirtualTerminal(90, 24);
	const mode = new InteractiveMode(
		{
			session,
			services: { agentDir },
			setBeforeSessionInvalidate() {},
			setRebindSession() {},
		} as unknown as AgentSessionRuntime,
		{ terminal, tuiMode: "regular" },
	);
	await mode.init();
	void mode.run();
	const { defaultEditor } = mode as unknown as { defaultEditor: { getExpandedText(): string } };
	return {
		key: (data: string) => terminal.sendInput(data),
		draft: () => defaultEditor.getExpandedText(),
		stop: () => mode.stop("resume-hint"),
	};
}

async function busyTerminal() {
	vi.stubEnv("PI_OFFLINE", "1");
	const h = await createHarness({ models: [{ id: "vision", input: ["text", "image"] }] });
	const { session } = h;
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const delivered = Promise.withResolvers<unknown>();
	h.setResponses([
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("finished");
		},
		(context) => {
			delivered.resolve(context.messages.findLast((message) => message.role === "user")?.content);
			return fauxAssistantMessage("received");
		},
	]);
	const ui = await openTerminal(session, h.tempDir);
	onTestFinished(async () => {
		release.resolve();
		await session.waitForIdle();
		ui.stop();
		h.cleanup();
		vi.unstubAllEnvs();
	});
	const { key } = ui;
	key("start");
	key("\r");
	await started.promise;
	return { ...ui, session, agentDir: h.tempDir, release: release.resolve, delivered: delivered.promise };
}

describe("editing queued image prompts", () => {
	test("Alt+Up keeps the caption, the existing draft and the image when steering again", async () => {
		const { session, key, release, delivered, draft } = await busyTerminal();
		await session.sendUserMessage([{ type: "text", text: "diagram" }, image], { deliverAs: "steer" });
		key("draft");
		key("\x1b[1;3A");
		expect(draft()).toContain("[image #1]");
		key(" revised");
		key("\r");
		await vi.waitFor(() => expect(session.pendingMessageCount).toBe(1));
		release();
		expect(await delivered).toEqual([{ type: "text", text: "diagram\n\ndraft revised" }, image]);
	});

	test("Escape restores an image-only follow-up for the next idle Enter", async () => {
		const { session, key, release, delivered, draft } = await busyTerminal();
		await session.sendUserMessage([image], { deliverAs: "followUp" });
		key("\x1b");
		release();
		await session.waitForIdle();
		expect(draft()).toBe("[image #1]");
		key("\r");
		expect(await delivered).toContainEqual(image);
	});

	test.each(["\x03", "\x7f"])("clearing an image with %j makes a later label literal", async (clear) => {
		const { session, key, release, delivered, draft } = await busyTerminal();
		await session.steer("", [image]);
		key("\x1b[1;3A");
		key(clear);
		expect(draft()).toBe("");
		key("explain [image #1]");
		key("\r");
		await vi.waitFor(() => expect(session.pendingMessageCount).toBe(1));
		release();
		expect(await delivered).toEqual([{ type: "text", text: "explain [image #1]" }]);
	});

	test("undo restores the attachment as well as the marker", async () => {
		const { session, key, release, delivered, draft } = await busyTerminal();
		await session.steer("", [image]);
		key("\x1b[1;3A");
		key("\x7f");
		key("\x1f");
		expect(draft()).toBe("[image #1]");
		key("\r");
		await vi.waitFor(() => expect(session.pendingMessageCount).toBe(1));
		release();
		expect(await delivered).toContainEqual(image);
	});

	test("a saved draft keeps steering images before follow-up images and leaves literal markers alone", async () => {
		const { session, agentDir, key, release, delivered } = await busyTerminal();
		await session.followUp("later", [otherImage]);
		await session.steer("first", [image]);
		key("literal [image #1]");
		key("\x1b");
		release();
		await session.waitForIdle();
		const hold = await session.acquireWorkingSession();
		await hold.release();
		const { session: restored } = await createAgentSession({
			workingSession: parseWorkingSession(JSON.stringify(hold.state)),
			modelRuntime: session.modelRuntime,
			resourceLoader: session.resourceLoader,
		});
		const ui = await openTerminal(restored, agentDir);
		try {
			expect(ui.draft()).toContain("[image #2] [image #3]");
			ui.key("\r");
			expect(await delivered).toEqual([
				{ type: "text", text: "first\n\nlater\n\nliteral [image #1]" },
				image,
				otherImage,
			]);
		} finally {
			await restored.waitForIdle();
			ui.stop();
			restored.dispose();
		}
	});

	test("Backspace removes just one image and Alt+Enter queues the remaining one", async () => {
		const { session, key, release, delivered, draft } = await busyTerminal();
		await session.sendUserMessage([image, otherImage], { deliverAs: "followUp" });
		key("\x1b[1;3A");
		key("\x7f");
		expect(draft().trim()).toBe("[image #1]");
		key("\x1b\r");
		await vi.waitFor(() => expect(session.getFollowUpMessages()).toEqual([""]));
		release();
		expect(await delivered).toEqual([{ type: "text", text: "" }, image]);
	});
});
