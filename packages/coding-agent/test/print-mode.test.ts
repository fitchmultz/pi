import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ImageContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { processFileArguments } from "../src/cli/file-processor.ts";
import { buildInitialMessage } from "../src/cli/initial-message.ts";
import * as outputGuard from "../src/core/output-guard.ts";
import type { WorkingSessionHost } from "../src/core/working-session.ts";
import type { AgentSessionEvent, SessionShutdownEvent } from "../src/index.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";

type EmitEvent = SessionShutdownEvent;

type FakeExtensionRunner = {
	hasHandlers: (eventType: string) => boolean;
	emit: ReturnType<typeof vi.fn<(event: EmitEvent) => Promise<void>>>;
};

type FakeSession = {
	sessionManager: { getHeader: () => object | undefined };
	agent: { waitForIdle: () => Promise<void>; subscribe: ReturnType<typeof vi.fn> };
	state: { messages: (AssistantMessage | ToolResultMessage)[] };
	extensionRunner: FakeExtensionRunner;
	bindExtensions: ReturnType<typeof vi.fn>;
	bindWorkingSessionHost: ReturnType<typeof vi.fn>;
	setWorkingSessionReady: ReturnType<typeof vi.fn>;
	workingSessionGate: { reserved: boolean };
	subscribe: ReturnType<typeof vi.fn>;
	prompt: ReturnType<typeof vi.fn>;
	reload: ReturnType<typeof vi.fn>;
};

type FakeRuntimeHost = {
	session: FakeSession;
	newSession: ReturnType<typeof vi.fn>;
	fork: ReturnType<typeof vi.fn>;
	switchSession: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	setRebindSession: ReturnType<typeof vi.fn>;
};

function createAssistantMessage(options?: {
	text?: string;
	stopReason?: AssistantMessage["stopReason"];
	rawStopReason?: string;
	outputTokens?: number;
	errorMessage?: string;
}): AssistantMessage {
	const output = options?.outputTokens ?? 0;
	return {
		role: "assistant",
		content: options?.text ? [{ type: "text", text: options.text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? "stop",
		...(options?.rawStopReason !== undefined ? { rawStopReason: options.rawStopReason } : {}),
		errorMessage: options?.errorMessage,
		timestamp: Date.now(),
	};
}

function createRuntimeHost(assistantMessage: AssistantMessage): FakeRuntimeHost {
	const extensionRunner: FakeExtensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_shutdown",
		emit: vi.fn(async () => {}),
	};

	const state = { messages: [assistantMessage] };
	let emit: (event: AgentSessionEvent) => void;

	const session: FakeSession = {
		sessionManager: { getHeader: () => undefined },
		agent: { waitForIdle: async () => {}, subscribe: vi.fn(() => () => {}) },
		state,
		extensionRunner,
		bindExtensions: vi.fn(async () => {}),
		bindWorkingSessionHost: vi.fn(),
		setWorkingSessionReady: vi.fn(),
		workingSessionGate: { reserved: false },
		subscribe: vi.fn((listener: typeof emit) => {
			emit = listener;
			return () => {};
		}),
		prompt: vi.fn(async () => {
			for (const message of state.messages) emit({ type: "message_end", message });
		}),
		reload: vi.fn(async () => {}),
	};

	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runPrintMode", () => {
	it("attaches @file media in order to only the first prompt, without PDF bytes or paths in text (PIF-409)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-print-media-"));
		try {
			const recording = join(dir, "recording.bin");
			const report = join(dir, "report.pdf");
			const picture = join(dir, "picture.png");
			const wav = "UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAAA/wAB";
			const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
			writeFileSync(recording, wav, "base64");
			writeFileSync(report, "%PDF-1.7\n% private document bytes\n%%EOF\n");
			const { size, mtimeMs } = statSync(report);
			writeFileSync(picture, png, "base64");
			const parsed = parseArgs([`@${recording}`, `@${report}`, `@${picture}`, "compare", "next"]);
			const files = await processFileArguments(parsed.fileArgs, { autoResizeImages: false });
			const initial = buildInitialMessage({
				parsed,
				fileText: files.text,
				fileAttachments: files.attachments ?? files.images,
			});
			const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
			await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
				mode: "json",
				...initial,
				messages: parsed.messages,
			});
			expect(runtimeHost.session.prompt.mock.calls).toEqual([
				[
					`<file name="${recording}"></file>\n<file name="report.pdf"></file>\n<file name="${picture}"></file>\n\ncompare`,
					{
						attachments: [
							{ type: "audio", mimeType: "audio/wav", data: wav, durationSec: 2 / 16_000 },
							{
								type: "document",
								filename: "report.pdf",
								mimeType: "application/pdf",
								source: { kind: "file", path: realpathSync(report), size, mtimeMs },
							},
							{ type: "image", mimeType: "image/png", data: png },
						],
						origin: { kind: "unknown" },
					},
				],
				["next", { origin: { kind: "unknown" } }],
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects a malformed document in a restored print buffer before delivery (PIF-409)", async () => {
		const host = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		host.session.bindWorkingSessionHost.mockImplementation((mode: WorkingSessionHost) => {
			const missingSource = { type: "document", filename: "brief.pdf", mimeType: "application/pdf" };
			mode.restore([{ text: "summarize", attachments: [missingSource] }]);
		});
		const code = await runPrintMode(host as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "continue",
		});
		expect(code).toBe(1);
		expect(error).toHaveBeenCalledWith("Invalid native print working-session buffers");
		expect(host.session.prompt).not.toHaveBeenCalled();
	});

	it("emits session_shutdown in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc" }];

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
			initialImages: images,
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("Say done", { images, origin: { kind: "unknown" } });
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("emits session_shutdown in json mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("hello", { origin: { kind: "unknown" } });
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("forwards explicit print-mode origin and preserves restored buffer origin (PIF-494)", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		session.bindWorkingSessionHost.mockImplementation((mode: WorkingSessionHost) => {
			mode.restore([{ text: "restored", origin: { kind: "job", name: "nightly" } }]);
		});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "fresh",
			origin: { kind: "automation", name: "ci" },
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenNthCalledWith(1, "restored", { origin: { kind: "job", name: "nightly" } });
		expect(session.prompt).toHaveBeenNthCalledWith(2, "fresh", { origin: { kind: "automation", name: "ci" } });
	});

	it("emits session_shutdown and returns non-zero on assistant error", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" }),
		);
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "go",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("provider failure");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	// #10799
	it("warns on stderr and returns non-zero when the response was truncated", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ stopReason: "length" }));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "go",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Response was truncated before completion.");
	});

	it("reports confirmed output token limit details on stderr for length stops", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({
				stopReason: "length",
				rawStopReason: "MAX_TOKENS",
				outputTokens: 1234,
			}),
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "go",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Response reached the output token limit (1,234 output tokens used).");
	});

	it("reports an expired deadline even when a rejected tool call ends the transcript", async () => {
		const runtimeHost = createRuntimeHost({
			...createAssistantMessage({ stopReason: "length" }),
			rawStopReason: "incomplete.reasoning_deadline_exceeded",
			content: [{ type: "toolCall", name: "read", id: "call", arguments: {} }],
		});
		runtimeHost.session.state.messages.push({
			role: "toolResult",
			toolCallId: "call",
			toolName: "read",
			isError: true,
			content: [],
			timestamp: Date.now(),
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const code = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "go",
		});
		expect(code).toBe(1);
		expect(error).toHaveBeenCalledWith(expect.stringContaining("/persistent renew"));
	});

	it.each(["text", "json"] as const)("drains %s output and reports a failed unlink only on stderr", async (mode) => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const failure = new AggregateError(
			[new Error("unlink /private/clip")],
			"Failed to remove temporary video files.",
		);
		runtimeHost.dispose.mockRejectedValueOnce(failure);
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		const drain = vi.spyOn(outputGuard, "flushRawStdout");
		const listeners = process.listeners("SIGTERM");
		const code = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode,
			initialMessage: "go",
		});
		expect(code).toBe(1);
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining(failure.message));
		expect(stderr.mock.calls.flat().join(" ")).not.toContain("/private/clip");
		expect(drain).toHaveBeenCalledOnce();
		expect(process.listeners("SIGTERM")).toEqual(listeners);
	});

	it("keeps the repeated-signal escape while a failed disposal drains stdout", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		const blocked = Promise.withResolvers<void>();
		const drain = vi.spyOn(outputGuard, "flushRawStdout").mockReturnValue(blocked.promise);
		const disposal = Promise.withResolvers<void>();
		runtimeHost.dispose.mockReturnValue(disposal.promise);
		const listeners = process.listeners("SIGHUP");
		const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "go",
		});
		try {
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledOnce());
			process.emit("SIGHUP");
			disposal.reject(new AggregateError([], "Failed to remove temporary video files."));
			await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
			expect(exit).not.toHaveBeenCalled();
			process.emit("SIGHUP");
			expect(exit).toHaveBeenCalledWith(129);
		} finally {
			blocked.resolve();
			await run;
		}
		expect(runtimeHost.dispose).toHaveBeenCalledOnce();
		expect(stderr).toHaveBeenCalledOnce();
		expect(process.listeners("SIGHUP")).toEqual(listeners);
	});

	// A signal during the final disposal used to hit no handler and kill pi mid-dispose.
	it("waits for the final disposal when SIGTERM arrives during it, and exits on a repeated SIGTERM", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		let finishDispose = () => {};
		runtimeHost.dispose.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					finishDispose = resolve;
				}),
		);
		const listenersBefore = process.listenerCount("SIGTERM");

		const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
		});
		await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
		expect(process.listenerCount("SIGTERM")).toBe(listenersBefore + 1);

		process.emit("SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(exitSpy).not.toHaveBeenCalled();
		expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);

		process.emit("SIGTERM");
		expect(exitSpy).toHaveBeenCalledWith(143);

		finishDispose();
		await run;
		expect(process.listenerCount("SIGTERM")).toBe(listenersBefore);
	});

	// Windows emits SIGHUP when the console window is closed. pi used to listen for it only on POSIX,
	// so closing the window skipped session_shutdown and left the bash tool's processes running.
	it("disposes and exits on SIGHUP on Windows", async () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
			const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
			let finishPrompt = () => {};
			runtimeHost.session.prompt.mockImplementation(
				() =>
					new Promise<void>((resolve) => {
						finishPrompt = resolve;
					}),
			);
			const listenersBefore = process.listenerCount("SIGHUP");

			const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
				mode: "text",
				initialMessage: "Say done",
			});
			await vi.waitFor(() => expect(runtimeHost.session.prompt).toHaveBeenCalledTimes(1));
			expect(process.listenerCount("SIGHUP")).toBe(listenersBefore + 1);

			process.emit("SIGHUP");
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(129));
			expect(runtimeHost.session.extensionRunner.emit).toHaveBeenCalledWith({
				type: "session_shutdown",
				reason: "quit",
			});

			finishPrompt();
			await run;
			expect(process.listenerCount("SIGHUP")).toBe(listenersBefore);
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});
});
