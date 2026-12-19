import {
	createAssistantMessageEventStream,
	type DocumentAttachment,
	fauxAssistantMessage,
	type ImageContent,
	type MediaContent,
	type SimpleStreamOptions,
	type UserMessage,
	type VideoContent,
} from "@earendil-works/pi-ai";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext } from "../../../src/core/extensions/index.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { parseWorkingSession } from "../../../src/core/working-session.ts";
import { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";

const image: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
};

const audio = {
	type: "audio" as const,
	mimeType: "audio/wav",
	data: "UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAAA/wAB",
};

const otherImage = {
	...image,
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPw9vYGAAHGAOKcuPGPAAAAAElFTkSuQmCC",
};

async function openTerminal(session: Harness["session"], agentDir: string, initialAttachments?: MediaContent[]) {
	const terminal = new VirtualTerminal(90, 24);
	const mode = new InteractiveMode(
		{
			session,
			services: { agentDir },
			setBeforeSessionInvalidate() {},
			setRebindSession() {},
		} as unknown as AgentSessionRuntime,
		{ terminal, tuiMode: "regular", initialAttachments },
	);
	await mode.init();
	void mode.run();
	const view = mode as unknown as { editor: CustomEditor; defaultEditor: CustomEditor };
	return {
		key: (data: string) => terminal.sendInput(data),
		screen: () => terminal.getViewport().join("\n"),
		draft: () => view.editor.getExpandedText(),
		setDraft: (text: string) => view.editor.setText(text),
		customEditor: () => view.editor !== view.defaultEditor,
		stop: () => mode.stop("resume-hint"),
	};
}

async function busyTerminal(options: HarnessOptions = {}) {
	vi.stubEnv("PI_OFFLINE", "1");
	const h = await createHarness({ models: [{ id: "vision", input: ["text", "image"] }], ...options });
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
	return {
		...ui,
		session,
		agentDir: h.tempDir,
		release: release.resolve,
		delivered: delivered.promise,
		appendResponses: h.appendResponses,
	};
}

describe("editing queued media prompts", () => {
	test.each(["commit", "abort", "commit racing abort"])("restores only uncommitted steering (%s)", async (outcome) => {
		const h = await createHarness({ models: [{ id: "vision", input: ["text", "image"] }] });
		const { session } = h;
		const started = Promise.withResolvers<SimpleStreamOptions>();
		const stream = createAssistantMessageEventStream();
		const parent = fauxAssistantMessage("before", { responseId: "parent" });
		const normalStream = session.agent.streamFunction;
		session.agent.streamFunction = (_model, _context, options) => {
			stream.push({ type: "start", partial: parent });
			started.resolve(options!);
			return stream;
		};
		const ui = await openTerminal(session, h.tempDir);
		onTestFinished(async () => {
			stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("", { stopReason: "aborted" }) });
			await session.abort();
			ui.stop();
			h.cleanup();
		});
		ui.key("start");
		ui.key("\r");
		const { steering, signal } = await started.promise;
		const original = { ...image, mimeType: "image/png; charset=binary" };
		await session.steer("same", [original]);
		const send = vi.fn((_input: UserMessage[], _restore: () => void) => true);
		await steering!.offer(send);
		expect(send).toHaveBeenCalledOnce();
		const [input, restore] = send.mock.calls[0];
		expect(input[0].content).toEqual([{ type: "text", text: "same" }, image]);
		expect(session.getQueuedUserPrompts().steering).toEqual([]);
		expect(session.pendingMessageCount).toBe(0);
		expect(h.eventsOfType("queue_update").at(-1)?.steering).toEqual([]);
		await vi.waitFor(() => expect(ui.screen()).toContain("Steering (sent): [image] same"));
		expect(ui.screen()).not.toContain("to edit queued prompts");
		expect(session.clearQueue()).toEqual({ steering: [], followUp: [] });
		await session.followUp("same", [otherImage]);

		const successor = fauxAssistantMessage("after", { responseId: "successor" });
		if (outcome !== "abort") stream.push({ type: "steered", message: parent, input, partial: successor });
		if (outcome !== "commit") {
			ui.key("\x1b");
			expect(signal?.aborted).toBe(true);
			if (outcome === "abort") restore();
			stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("", { stopReason: "aborted" }) });
			await session.waitForIdle();
			expect(session.getQueuedUserPrompts()).toEqual({ steering: [], followUp: [] });
			expect(session.getSteeringMessages()).toEqual([]);
			expect(h.eventsOfType("agent_settled")).toMatchObject([{ aborted: true }]);
		} else {
			await vi.waitFor(() => expect(session.messages.filter((message) => message.role === "user")).toHaveLength(2));
			await vi.waitFor(() => expect(ui.screen()).not.toContain("Steering (sent)"));
			expect(session.getFollowUpMessages()).toEqual(["same"]);
			expect(session.pendingMessageCount).toBe(1);
			ui.key("\x1b[1;3A");
			stream.push({ type: "done", reason: "stop", message: successor });
			await session.waitForIdle();
			expect(h.eventsOfType("agent_settled")).toMatchObject([{ aborted: false }]);
		}
		if (outcome === "abort") expect(ui.draft()).toMatch(/^\[image #\d+\] \[image #\d+\]\nsame\n\nsame$/);
		else expect(ui.draft()).toBe("[image #1]\nsame");
		await vi.waitFor(() => expect(ui.screen()).not.toContain("Steering (sent)"));
		const hold = await session.acquireWorkingSession();
		try {
			const users = session.sessionManager
				.buildSessionContext()
				.messages.filter((message) => message.role === "user");
			expect(users).toHaveLength(outcome === "abort" ? 1 : 2);
			if (outcome !== "abort") expect(users[1].content).toEqual(input[0].content);
			expect(hold.state.steeringText).toEqual([]);
			expect(hold.state.followUp).toEqual([]);
		} finally {
			await hold.release();
		}
		if (outcome === "abort") {
			session.agent.streamFunction = normalStream;
			h.setResponses([fauxAssistantMessage("received")]);
			ui.key(" revised");
			ui.key("\r");
			await vi.waitFor(() =>
				expect(session.messages.at(-2)).toMatchObject({
					role: "user",
					content: [{ type: "text", text: "same\n\nsame revised" }, image, otherImage],
				}),
			);
		}
	});

	test("an editable document marker survives undo and sends the document in the edited order", async () => {
		const { session, screen, key, draft, setDraft, release, delivered } = await busyTerminal({
			models: [{ id: "docs", input: ["text", "image", "document"] }],
		});
		const doc: DocumentAttachment = {
			type: "document",
			filename: "brief.pdf",
			mimeType: "application/pdf",
			data: "JVBERi0=",
		};
		await session.steer("", [image, doc]);
		await vi.waitFor(() => expect(screen()).toContain("Steering: [image] [document]"));
		key("\x1b[1;3A");
		expect(draft()).toBe("[image #1] [document #2]");
		key("\x7f");
		expect(draft().trim()).toBe("[image #1]");
		key("\x1f");
		expect(draft()).toBe("[image #1] [document #2]");
		setDraft("[document #2] [image #1]");
		key("\x1b\r");
		await vi.waitFor(() => expect(session.getFollowUpMessages()).toEqual([""]));
		release();
		expect(await delivered).toEqual([{ type: "text", text: "" }, doc, image]);
	});

	test("video queue previews, marker editing and resubmission never turn a video into an image or audio", async () => {
		const { session, screen, key, draft, release, delivered } = await busyTerminal({
			models: [{ id: "vision", input: ["text", "video"] }],
		});
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "dmlkZW8=" };
		await session.steer("", [video]);
		await vi.waitFor(() => expect(screen()).toContain("Steering: [video]"));
		key("\x1b[1;3A");
		expect(draft()).toBe("[video #1]");
		key("\x7f");
		expect(draft()).toBe("");
		key("\x1f");
		key("\x1b\r");
		await vi.waitFor(() => expect(session.getFollowUpMessages()).toEqual([""]));
		release();
		expect(await delivered).toEqual([{ type: "text", text: "" }, video]);
	});

	test("startup delivers and displays an audio-only prompt with no image protocol", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const h = await createHarness({ models: [{ id: "audio", input: ["text", "audio"] }] });
		const delivered = Promise.withResolvers<unknown>();
		h.setResponses([
			(context) => {
				delivered.resolve(context.messages.findLast((message) => message.role === "user")?.content);
				return fauxAssistantMessage("received");
			},
		]);
		const ui = await openTerminal(h.session, h.tempDir, [audio]);
		try {
			expect(await delivered.promise).toEqual([{ type: "text", text: "" }, audio]);
			await vi.waitFor(() => expect(ui.screen()).toContain("[audio]"));
			expect(ui.screen()).not.toContain(audio.data);
		} finally {
			await h.session.waitForIdle();
			ui.stop();
			h.cleanup();
			vi.unstubAllEnvs();
		}
	});

	test("Alt+Up, Backspace and undo keep an audio-only prompt editable for Alt+Enter", async () => {
		const { session, key, draft, release, delivered } = await busyTerminal({
			models: [{ id: "audio", input: ["text", "audio"] }],
		});
		await session.steer("", [audio]);
		key("\x1b[1;3A");
		expect(draft()).toBe("[audio #1]");
		key("\x7f");
		expect(draft()).toBe("");
		key("\x1f");
		expect(draft()).toBe("[audio #1]");
		key("\x1b\r");
		await vi.waitFor(() => expect(session.getFollowUpMessages()).toEqual([""]));
		release();
		expect(await delivered).toEqual([{ type: "text", text: "" }, audio]);
	});

	test.each(["idle", "streaming", "compacting", "custom", "switched", "reused"])(
		"undo stops at Alt+Enter instead of binding an old caption to a new image (%s)",
		async (state) => {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			let ui!: ExtensionUIContext;
			let custom: CustomEditor | undefined;
			const install = () =>
				ui.setEditorComponent((tui, theme, keys) => {
					custom ??= new CustomEditor(tui, theme, keys);
					return custom;
				});
			const { session, key, release, delivered, draft, appendResponses, customEditor } = await busyTerminal({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_start", (_, ctx) => {
							ui = ctx.ui;
							if (state === "custom" || state === "reused") install();
						});
						pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
							started.resolve();
							await finish.promise;
							return { compaction: { summary: "summary", firstKeptEntryId, tokensBefore, details: {} } };
						});
					},
				],
			});
			await session.steer("caption A", [image]);
			key("\x1b[1;3A");
			if (state === "switched") install();
			if (state === "reused") ui.setEditorComponent(undefined);
			expect(customEditor()).toBe(state === "custom" || state === "switched");
			if (state !== "streaming") {
				release();
				await session.waitForIdle();
			}
			const compact = state === "compacting" ? session.compact() : undefined;
			try {
				if (compact) await started.promise;
				key("\x1b\r");
				if (state === "streaming")
					await vi.waitFor(() => expect(session.getFollowUpMessages()).toEqual(["caption A"]));
			} finally {
				release();
				finish.resolve();
				await compact;
			}
			expect(await delivered).toEqual([{ type: "text", text: "caption A" }, image]);
			await session.waitForIdle();
			if (state === "switched") ui.setEditorComponent(undefined);
			if (state === "reused") install();
			expect(customEditor()).toBe(state === "custom" || state === "reused");
			await session.steer("caption B", [otherImage]);
			key("\x1b[1;3A");
			expect(draft()).toContain("caption B");
			key("\x1f"); // Undo restoring B.
			expect(draft()).toBe("");
			key("\x1f"); // Must not reach behind the Alt+Enter submission.
			const next = Promise.withResolvers<unknown>();
			appendResponses([
				(context) => {
					next.resolve(context.messages.findLast((message) => message.role === "user")?.content);
					return fauxAssistantMessage("done");
				},
			]);
			key("updated");
			key("\r");
			expect(await next.promise).toEqual([{ type: "text", text: "updated" }]);
		},
	);

	test("Alt+Enter keeps plain prompts in history and subsequent edits undoable", async () => {
		const { session, key, release, delivered, draft } = await busyTerminal();
		key("original");
		key("\x1b\r");
		await vi.waitFor(() => expect(session.getFollowUpMessages()).toEqual(["original"]));
		release();
		expect(await delivered).toEqual([{ type: "text", text: "original" }]);
		key("\x1b[A");
		expect(draft()).toBe("original");
		key("\x1b[200~edited \x1b[201~");
		expect(draft()).toBe("edited original");
		key("\x1f");
		expect(draft()).toBe("original");
	});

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

	test("a saved draft keeps mixed media in queue order and leaves literal markers alone", async () => {
		const { session, agentDir, key, release, delivered } = await busyTerminal({
			models: [{ id: "multimodal", input: ["text", "image", "audio", "video"] }],
		});
		const video: VideoContent = {
			type: "video",
			mimeType: "video/mp4",
			source: { kind: "file", path: "/clips/example.mp4", size: 30, mtimeMs: 123 },
			options: { startSec: 1, endSec: 2, fps: 4 },
		};
		const document: DocumentAttachment = {
			type: "document",
			filename: "brief.pdf",
			mimeType: "application/pdf",
			source: { kind: "file", path: "/reports/brief.pdf", size: 90, mtimeMs: 456 },
			options: { startPage: 1, endPage: 2 },
		};
		await session.followUp("later", [otherImage, document]);
		await session.steer("first", [image, audio, video]);
		key("literal [image #1] [audio #3] [video #5]");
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
			expect(ui.draft()).toContain("[image #2] [audio #4] [video #6] [image #7] [document #8]");
			const snapshot = await restored.acquireWorkingSession();
			await snapshot.release();
			expect(snapshot.state.mode?.data).toMatchObject({
				draftAttachments: expect.arrayContaining([
					["[video #6]", video],
					["[document #8]", document],
				]),
			});
			// Delete file markers before submission: the draft should never open the files.
			ui.setDraft(ui.draft().replace("[video #6]", "").replace("[document #8]", ""));
			ui.key("\r");
			expect(await delivered).toEqual([
				{ type: "text", text: "first\n\nlater\n\nliteral [image #1] [audio #3] [video #5]" },
				image,
				audio,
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
