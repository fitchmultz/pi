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
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext } from "../../../src/core/extensions/index.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { parseWorkingSession } from "../../../src/core/working-session.ts";
import { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function assertEditorView(value: unknown): asserts value is { editor: CustomEditor; defaultEditor: CustomEditor } {
	if (!isRecord(value) || !(value.editor instanceof CustomEditor) || !(value.defaultEditor instanceof CustomEditor)) {
		throw new Error("InteractiveMode did not expose editor and defaultEditor");
	}
}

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
	const runtime = new AgentSessionRuntime(
		session,
		{
			cwd: session.sessionManager.getCwd(),
			agentDir,
			modelRuntime: session.modelRuntime,
			settingsManager: session.settingsManager,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("runtime replacement is not used in this test");
		},
	);
	const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", initialAttachments });
	await mode.init();
	const stopSentinel = new Error("stop interactive input loop");
	let stopped = false;
	const rejectWaiters: Array<() => void> = [];
	const realGetUserInput = mode.getUserInput.bind(mode);
	vi.spyOn(mode, "getUserInput").mockImplementation(() => {
		if (stopped) {
			return Promise.reject(stopSentinel);
		}
		const cancel = new Promise<never>((_resolve, reject) => {
			rejectWaiters.push(() => {
				reject(stopSentinel);
			});
		});
		return Promise.race([realGetUserInput("prompt"), cancel]);
	});
	let runRejection: { reason: unknown } | undefined;
	const runPromise = mode.run().catch((reason: unknown) => {
		if (reason !== stopSentinel) {
			runRejection = { reason };
		}
	});
	const view: unknown = mode;
	assertEditorView(view);
	return {
		key: (data: string) => terminal.sendInput(data),
		screen: () => terminal.getViewport().join("\n"),
		draft: () => view.editor.getExpandedText(),
		setDraft: (text: string) => view.editor.setText(text),
		customEditor: () => view.editor !== view.defaultEditor,
		stop: async () => {
			stopped = true;
			for (const rejectWaiter of rejectWaiters) {
				rejectWaiter();
			}
			await runPromise;
			await mode.stop("resume-hint");
			if (runRejection !== undefined) {
				throw runRejection.reason instanceof Error ? runRejection.reason : new Error(String(runRejection.reason));
			}
		},
	};
}

async function busyTerminal(options: HarnessOptions = {}) {
	vi.stubEnv("PI_OFFLINE", "1");
	const h = await createHarness({ models: [{ id: "vision", input: ["text", "image"] }], ...options });
	const { session } = h;
	const started = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const delivered = Promise.withResolvers<unknown>();
	h.setResponses([
		async () => {
			started.resolve(undefined);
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
		release.resolve(undefined);
		await session.waitForIdle();
		await ui.stop();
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
		release: () => release.resolve(undefined),
		delivered: delivered.promise,
		appendResponses: h.appendResponses,
	};
}

async function setupSteeringRace() {
	const h = await createHarness({ models: [{ id: "vision", input: ["text", "image"] }] });
	const { session } = h;
	const started = Promise.withResolvers<SimpleStreamOptions>();
	const stream = createAssistantMessageEventStream();
	const parent = fauxAssistantMessage("before", { responseId: "parent" });
	const normalStream = session.agent.streamFunction;
	session.agent.streamFunction = (_model, _context, options) => {
		stream.push({ type: "start", partial: parent });
		if (!options) {
			const error = new Error("expected stream options");
			started.reject(error);
			throw error;
		}
		started.resolve(options);
		return stream;
	};
	const ui = await openTerminal(session, h.tempDir);
	onTestFinished(async () => {
		stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("", { stopReason: "aborted" }) });
		await session.abort();
		await ui.stop();
		h.cleanup();
	});
	ui.key("start");
	ui.key("\r");
	const { steering, signal } = await started.promise;
	const original = { ...image, mimeType: "image/png; charset=binary" };
	await session.steer("same", [original]);
	const send = vi.fn<(_input: UserMessage[], _restore: () => void) => boolean>(() => true);
	if (!steering) {
		throw new Error("expected steering controller");
	}
	await steering.offer(send);
	expect(send).toHaveBeenCalledOnce();
	const [input, restore] = send.mock.calls[0];
	expect(input[0].content).toEqual([{ type: "text", text: "same" }, image]);
	expect(session.getQueuedUserPrompts().steering).toEqual([]);
	expect(session.pendingMessageCount).toBe(0);
	expect(h.eventsOfType("queue_update").at(-1)?.steering).toEqual([]);
	await vi.waitFor(() => expect(ui.screen()).toContain("Steering (sent): [image] same"));
	expect(ui.screen()).not.toContain("to edit queued prompts");
	expect(ui.screen()).toContain("Escape: stop; recover if unused");
	expect(session.clearQueue()).toEqual({ steering: [], followUp: [] });
	await session.followUp("same", [otherImage]);

	const successor = fauxAssistantMessage("after", { responseId: "successor" });
	return { h, session, stream, parent, normalStream, ui, signal, input, restore, successor };
}

describe("editing queued media prompts", () => {
	test("restores only uncommitted steering (commit)", async () => {
		const { h, session, stream, parent, ui, input, successor } = await setupSteeringRace();
		stream.push({ type: "steered", message: parent, input, partial: successor });
		await vi.waitFor(() => expect(session.messages.filter((message) => message.role === "user")).toHaveLength(2));
		await vi.waitFor(() => expect(ui.screen()).not.toContain("Steering (sent)"));
		expect(session.getFollowUpMessages()).toEqual(["same"]);
		expect(session.pendingMessageCount).toBe(1);
		ui.key("\x1b[1;3A");
		stream.push({ type: "done", reason: "stop", message: successor });
		await session.waitForIdle();
		expect(h.eventsOfType("agent_settled")).toMatchObject([{ aborted: false }]);
		expect(ui.draft()).toBe("[image #1]\nsame");
		await vi.waitFor(() => expect(ui.screen()).not.toContain("Steering (sent)"));
		const hold = await session.acquireWorkingSession();
		try {
			const users = session.sessionManager
				.buildSessionContext()
				.messages.filter((message) => message.role === "user");
			expect(users).toHaveLength(2);
			expect(users[1].content).toEqual(input[0].content);
			expect(hold.state.steeringText).toEqual([]);
			expect(hold.state.followUp).toEqual([]);
		} finally {
			await hold.release();
		}
	});

	test("restores only uncommitted steering (abort)", async () => {
		const { h, session, stream, normalStream, ui, signal, restore } = await setupSteeringRace();
		ui.key("\x1b");
		expect(signal?.aborted).toBe(true);
		restore();
		stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("", { stopReason: "aborted" }) });
		await session.waitForIdle();
		expect(session.getQueuedUserPrompts()).toEqual({ steering: [], followUp: [] });
		expect(session.getSteeringMessages()).toEqual([]);
		expect(h.eventsOfType("agent_settled")).toMatchObject([{ aborted: true }]);
		expect(ui.draft()).toMatch(/^\[image #\d+\] \[image #\d+\]\nsame\n\nsame$/);
		await vi.waitFor(() => expect(ui.screen()).not.toContain("Steering (sent)"));
		const hold = await session.acquireWorkingSession();
		try {
			const users = session.sessionManager
				.buildSessionContext()
				.messages.filter((message) => message.role === "user");
			expect(users).toHaveLength(1);
			expect(hold.state.steeringText).toEqual([]);
			expect(hold.state.followUp).toEqual([]);
		} finally {
			await hold.release();
		}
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
	});

	test("restores only uncommitted steering (commit racing abort)", async () => {
		const { h, session, stream, parent, ui, signal, input, successor } = await setupSteeringRace();
		stream.push({ type: "steered", message: parent, input, partial: successor });
		ui.key("\x1b");
		expect(signal?.aborted).toBe(true);
		stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("", { stopReason: "aborted" }) });
		await session.waitForIdle();
		expect(session.getQueuedUserPrompts()).toEqual({ steering: [], followUp: [] });
		expect(session.getSteeringMessages()).toEqual([]);
		expect(h.eventsOfType("agent_settled")).toMatchObject([{ aborted: true }]);
		expect(ui.draft()).toBe("[image #1]\nsame");
		await vi.waitFor(() => expect(ui.screen()).not.toContain("Steering (sent)"));
		const hold = await session.acquireWorkingSession();
		try {
			const users = session.sessionManager
				.buildSessionContext()
				.messages.filter((message) => message.role === "user");
			expect(users).toHaveLength(2);
			expect(users[1].content).toEqual(input[0].content);
			expect(hold.state.steeringText).toEqual([]);
			expect(hold.state.followUp).toEqual([]);
		} finally {
			await hold.release();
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
			expect(await delivered.promise).toEqual([
				{ type: "text", text: "[unknown]" },
				{ type: "text", text: "" },
				audio,
				{ type: "text", text: "[/unknown]" },
			]);
			await vi.waitFor(() => expect(ui.screen()).toContain("[audio]"));
			expect(ui.screen()).not.toContain(audio.data);
			expect(ui.screen()).not.toContain("[unknown]");
		} finally {
			await h.session.waitForIdle();
			await ui.stop();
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
			const started = Promise.withResolvers<undefined>();
			const finish = Promise.withResolvers<undefined>();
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
							if (state === "custom" || state === "reused") {
								install();
							}
						});
						pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
							started.resolve(undefined);
							await finish.promise;
							return { compaction: { summary: "summary", firstKeptEntryId, tokensBefore, details: {} } };
						});
					},
				],
			});
			await session.steer("caption A", [image]);
			key("\x1b[1;3A");
			if (state === "switched") {
				install();
			}
			if (state === "reused") {
				ui.setEditorComponent(undefined);
			}
			expect(customEditor()).toBe(state === "custom" || state === "switched");
			if (state !== "streaming") {
				release();
				await session.waitForIdle();
			}
			const compact = state === "compacting" ? session.compact() : undefined;
			try {
				if (compact) {
					await started.promise;
				}
				key("\x1b\r");
				if (state === "streaming") {
					await vi.waitFor(() => {
						const followUps = session.getFollowUpMessages();
						if (followUps.length !== 1 || followUps[0] !== "caption A") {
							throw new Error(`expected ["caption A"], got ${JSON.stringify(followUps)}`);
						}
					});
				}
			} finally {
				release();
				finish.resolve(undefined);
				await compact;
			}
			expect(await delivered).toEqual([{ type: "text", text: "caption A" }, image]);
			await session.waitForIdle();
			if (state === "switched") {
				ui.setEditorComponent(undefined);
			}
			if (state === "reused") {
				install();
			}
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
		await session.steer("diagram", [image]);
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
		await session.followUp("", [image]);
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
			const modeData = snapshot.state.mode?.data;
			if (!isRecord(modeData) || !Array.isArray(modeData.draftAttachments)) {
				throw new Error("expected saved mode draftAttachments");
			}
			expect(modeData.draftAttachments).toContainEqual(["[video #6]", video]);
			expect(modeData.draftAttachments).toContainEqual(["[document #8]", document]);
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
			await ui.stop();
			await restored.dispose();
		}
	});

	test("Backspace removes just one image and Alt+Enter queues the remaining one", async () => {
		const { session, key, release, delivered, draft } = await busyTerminal();
		await session.followUp("", [image, otherImage]);
		key("\x1b[1;3A");
		key("\x7f");
		expect(draft().trim()).toBe("[image #1]");
		key("\x1b\r");
		await vi.waitFor(() => expect(session.getFollowUpMessages()).toEqual([""]));
		release();
		expect(await delivered).toEqual([{ type: "text", text: "" }, image]);
	});

	test("Alt+Up and Escape reclaim only human drafts while retaining queued nonhuman messages (PIF-494)", async () => {
		const { session, key, release, draft } = await busyTerminal();
		await session.sendUserMessage("peer report", {
			deliverAs: "steer",
			origin: { kind: "agent", name: "reviewer" },
		});
		await session.steer("human draft", [image]);
		key("\x1b[1;3A");
		expect(draft()).toContain("human draft");
		expect(draft()).toContain("[image #1]");
		expect(draft()).not.toContain("peer report");
		expect(session.agent.getQueuedMessages().steering).toMatchObject([
			{
				role: "user",
				content: [{ type: "text", text: "peer report" }],
				origin: { kind: "agent", name: "reviewer" },
			},
		]);

		key("\x1b");
		release();
		await session.waitForIdle();
		expect(draft()).not.toContain("peer report");
		expect(session.agent.getQueuedMessages().steering).toMatchObject([
			{
				role: "user",
				content: [{ type: "text", text: "peer report" }],
				origin: { kind: "agent", name: "reviewer" },
			},
		]);
	});
});
