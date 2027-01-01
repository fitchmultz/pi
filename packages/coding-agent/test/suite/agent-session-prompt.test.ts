import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PromptDisposition, PromptOptions } from "../../src/core/agent-session.ts";
import type { BeforeAgentStartEvent, ExtensionAPI, InputEvent } from "../../src/core/extensions/index.ts";
import type { PromptTemplate } from "../../src/core/prompt-templates.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";

const processImage = vi.hoisted(() =>
	vi.fn(async (_bytes: Uint8Array, mimeType: string) => ({
		ok: true as const,
		data: Buffer.from("normalized").toString("base64"),
		mimeType,
		hints: [],
	})),
);
vi.mock("../../src/utils/image-process.ts", () => ({ processImage }));

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const audio = {
	type: "audio" as const,
	mimeType: "audio/wav",
	data: "UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQIAAACAgA==",
};

describe("AgentSession prompt characterization", () => {
	const harnesses: Harness[] = [];
	const tempDirs: string[] = [];

	afterEach(() => {
		processImage.mockClear();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (tempDirs.length > 0) {
			const tempDir = tempDirs.pop();
			if (tempDir) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("prompts while idle and records a single text response", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("hello")]);

		await harness.session.prompt("hi");

		expect(harness.session.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
		expect(getMessageText(harness.session.messages[1]!)).toBe("hi");
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("handles a tool call turn and waits for the follow-up LLM response", async () => {
		const toolRuns: string[] = [];
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				toolRuns.push(text);
				return {
					content: [{ type: "text", text: `echo:${text}` }],
					details: { text },
				};
			},
		};
		const harness = await createHarness({ tools: [echoTool] });
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hello" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("start");

		expect(toolRuns).toEqual(["hello"]);
		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(harness.session.messages[3]?.role).toBe("toolResult");
		expect(harness.session.messages[4]?.role).toBe("assistant");
	});

	it("executes multiple tool calls from one response and continues with a single follow-up response", async () => {
		const toolRuns: string[] = [];
		const makeTool = (name: string, delayMs: number): AgentTool => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: Type.Object({ value: Type.String() }),
			execute: async (_toolCallId, params) => {
				const value =
					typeof params === "object" && params !== null && "value" in params ? String(params.value) : "";
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				toolRuns.push(`${name}:${value}`);
				return {
					content: [{ type: "text", text: `${name}:${value}` }],
					details: { value },
				};
			},
		});
		const harness = await createHarness({ tools: [makeTool("slow", 25), makeTool("fast", 0)] });
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", { value: "a" }), fauxToolCall("fast", { value: "b" })], {
				stopReason: "toolUse",
			}),
			(context) => {
				const toolResults = context.messages.filter((message) => message.role === "toolResult");
				return fauxAssistantMessage(`tool results: ${toolResults.length}`);
			},
		]);

		await harness.session.prompt("run tools");

		expect(toolRuns.sort()).toEqual(["fast:b", "slow:a"]);
		expect(harness.session.messages.filter((message) => message.role === "toolResult")).toHaveLength(2);
		expect(harness.session.messages[harness.session.messages.length - 1]?.role).toBe("assistant");
	});

	it("preserves image attachments in the provider context", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let sawImage = false;

		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				sawImage =
					user?.role === "user" &&
					typeof user.content !== "string" &&
					user.content.some((part) => part.type === "image");
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.prompt("describe", {
			images: [
				{
					type: "image",
					mimeType: "image/png",
					data: "ZmFrZQ==",
				},
			],
		});

		expect(sawImage).toBe(true);
	});

	it("preserves ordered audio and documents through image-only and mixed input transforms", async () => {
		const image = { type: "image" as const, data: TINY_PNG_BASE64, mimeType: "image/png" };
		const replacement = { ...image, mimeType: "image/jpeg" };
		const doc = {
			type: "document" as const,
			filename: "dispatch.docx",
			mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			source: { kind: "uri" as const, uri: "https://example.org/dispatch.docx" },
		};
		const events: (InputEvent | BeforeAgentStartEvent)[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						events.push(event);
						return { action: "transform", text: event.text, images: [replacement] };
					});
					pi.on("input", (event) => {
						events.push(event);
						return { action: "transform", text: event.text, attachments: [...(event.attachments ?? []), audio] };
					});
					pi.on("before_agent_start", (event) => {
						events.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("compare", { attachments: [audio, image, doc], images: [image] });

		expect(events).toMatchObject([
			{ attachments: [audio, image, doc], images: [image] },
			{ attachments: [audio, replacement, doc], images: [replacement] },
			{ attachments: [audio, replacement, doc, audio], images: [replacement] },
		]);
		expect(processImage).toHaveBeenCalledTimes(1);
		expect(harness.session.messages.find((message) => message.role === "user")?.content).toEqual([
			{ type: "text", text: "compare" },
			audio,
			{ ...replacement, data: Buffer.from("normalized").toString("base64") },
			doc,
			audio,
		]);
	});

	it("keeps video through image-only edits and a model switch before the request (PIF-406)", async () => {
		const video = {
			type: "video" as const,
			mimeType: "video/mp4",
			data: "AAAAFGZ0eXBpc29tAAAAAGlzb20=",
			options: { startSec: 3, endSec: 5, fps: 2 },
		};
		let selected: Model<string> | undefined;
		const harness = await createHarness({
			models: [
				{ id: "text", input: ["text"] },
				{ id: "video", input: ["text", "video"] },
			],
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => ({ action: "transform", text: event.text, images: [] }));
					pi.on("before_agent_start", async (event) => {
						if (event.messageType === "user" && event.attachments?.[0]?.type === "video" && selected) {
							await pi.setModel(selected);
						}
					});
				},
			],
		});
		harnesses.push(harness);
		selected = harness.getModel("video");
		let sent: unknown;
		harness.setResponses([
			(context) => {
				sent = context.messages.find((message) => message.role === "user")?.content;
				return fauxAssistantMessage("ok");
			},
		]);
		const text = { type: "text" as const, text: "inspect clip" };
		await harness.session.sendUserMessage([
			text,
			video,
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		]);
		expect(harness.session.model?.id).toBe("video");
		expect(sent).toEqual([
			{ type: "text", text: "[extension]" },
			text,
			video,
			{ type: "text", text: "[/extension]" },
		]);
		expect(harness.session.messages.find((message) => message.role === "user")?.content).toEqual([text, video]);
	});

	// Regression test for https://github.com/earendil-works/pi/issues/9631
	it("uses the model selected by before_agent_start for image normalization", async () => {
		let strictModel: Model<string> | undefined;
		const harness = await createHarness({
			models: [{ id: "wide" }, { id: "strict" }],
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						if (!strictModel) throw new Error("Expected strict model");
						await pi.setModel(strictModel);
					});
				},
			],
		});
		harnesses.push(harness);
		strictModel = harness.getModel("strict");
		if (!strictModel) throw new Error("Expected strict model");
		const resizeOptions = { maxWidth: 1000, maxHeight: 1000, maxBytes: 500000, jpegQuality: 70 };
		strictModel.inputLimits = { images: { resize: resizeOptions } };
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("inspect", {
			images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
		});

		expect(harness.session.model?.id).toBe("strict");
		expect(processImage).toHaveBeenCalledWith(expect.any(Uint8Array), "image/png", {
			autoResizeImages: true,
			resizeOptions,
		});
		const userMessage = harness.session.messages.find((message) => message.role === "user");
		expect(userMessage?.content).toContainEqual({
			type: "image",
			data: Buffer.from("normalized").toString("base64"),
			mimeType: "image/png",
		});
	});

	it("expands skill commands before sending the prompt", async () => {
		const tempDir = join(tmpdir(), `pi-skill-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		tempDirs.push(tempDir);
		const skillPath = join(tempDir, "test-skill.md");
		writeFileSync(skillPath, "# Test Skill\n\nUse the skill body.");

		const resourceLoader = {
			...createTestResourceLoader(),
			getSkills: () => ({
				skills: [
					{
						name: "test",
						description: "Test skill",
						filePath: skillPath,
						disableModelInvocation: false,
						baseDir: tempDir,
						sourceInfo: createSyntheticSourceInfo(skillPath, {
							source: "local",
							scope: "project",
							origin: "top-level",
							baseDir: tempDir,
						}),
					},
				],
				diagnostics: [],
			}),
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		let expandedPrompt = "";

		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				expandedPrompt = user ? getMessageText(user) : "";
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.prompt("/skill:test explain this");

		expect(expandedPrompt).toContain('<skill name="test" location="');
		expect(expandedPrompt).toContain("Use the skill body.");
		expect(expandedPrompt).toContain("explain this");
	});

	it("expands prompt templates before sending the prompt", async () => {
		const template: PromptTemplate = {
			name: "review",
			description: "Review template",
			content: "Review this code: $1",
			filePath: "/virtual/review.md",
			sourceInfo: createSyntheticSourceInfo("/virtual/review.md", {
				source: "local",
				scope: "temporary",
				origin: "top-level",
			}),
		};
		const resourceLoader = {
			...createTestResourceLoader(),
			getPrompts: () => ({ prompts: [template], diagnostics: [] }),
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		let expandedPrompt = "";

		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				expandedPrompt = user ? getMessageText(user) : "";
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.prompt("/review src/index.ts");

		expect(expandedPrompt).toBe("Review this code: src/index.ts");
	});

	it("sendUserMessage can opt into prompt template expansion", async () => {
		const template: PromptTemplate = {
			name: "review",
			description: "Review template",
			content: "Review this code: $1",
			filePath: "/virtual/review.md",
			sourceInfo: createSyntheticSourceInfo("/virtual/review.md", {
				source: "local",
				scope: "temporary",
				origin: "top-level",
			}),
		};
		const resourceLoader = {
			...createTestResourceLoader(),
			getPrompts: () => ({ prompts: [template], diagnostics: [] }),
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		let expandedPrompt = "";

		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				expandedPrompt = user ? getMessageText(user) : "";
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.sendUserMessage("/review src/index.ts", { expandPromptTemplates: true });

		expect(expandedPrompt).toBe("[extension] Review this code: src/index.ts [/extension]");
	});

	it("dispatches extension commands without consuming a provider response", async () => {
		const commandRuns: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args) => {
							commandRuns.push(args);
						},
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("should stay queued")]);

		await harness.session.prompt("/testcmd hello world");

		expect(commandRuns).toEqual(["hello world"]);
		expect(harness.session.messages).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("extension sendUserMessage can opt into extension command dispatch", async () => {
		let extensionApi: ExtensionAPI | undefined;
		let resolveCommandRun: (args: string) => void = () => {};
		const commandRun = new Promise<string>((resolve) => {
			resolveCommandRun = resolve;
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args) => {
							resolveCommandRun(args);
						},
					});
				},
			],
		});
		harnesses.push(harness);
		expect(extensionApi).toBeDefined();

		extensionApi?.sendUserMessage("/testcmd hello world", { expandPromptTemplates: true });

		await expect(commandRun).resolves.toBe("hello world");
		expect(harness.session.messages).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("sendUserMessage while idle triggers a turn", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("response")]);

		await harness.session.sendUserMessage("from extension");

		expect(harness.session.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
		expect(getMessageText(harness.session.messages[1]!)).toBe("from extension");
	});

	it("does not report streamingBehavior to input handlers while idle", async () => {
		const inputEvents: InputEvent[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						inputEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);

		await harness.session.prompt("idle", { streamingBehavior: "followUp" });

		expect(inputEvents).toHaveLength(1);
		expect(inputEvents[0]?.streamingBehavior).toBeUndefined();
	});

	it("reports streamingBehavior to input handlers while streaming", async () => {
		let releaseToolExecution: (() => void) | undefined;
		const toolRelease = new Promise<void>((resolve) => {
			releaseToolExecution = resolve;
		});
		const inputEvents: InputEvent[] = [];
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				await toolRelease;
				return {
					content: [{ type: "text", text: "released" }],
					details: {},
				};
			},
		};
		const harness = await createHarness({
			tools: [waitTool],
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						inputEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const sawToolStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "tool_execution_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("start");
		await sawToolStart;
		await harness.session.prompt("queued", { streamingBehavior: "followUp" });

		expect(inputEvents.map((event) => event.streamingBehavior)).toEqual([undefined, "followUp"]);

		releaseToolExecution?.();
		await promptPromise;
	});

	it("throws when an idle-only prompt is submitted during streaming", async () => {
		let releaseToolExecution: (() => void) | undefined;
		const toolRelease = new Promise<void>((resolve) => {
			releaseToolExecution = resolve;
		});
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				await toolRelease;
				return {
					content: [{ type: "text", text: "released" }],
					details: {},
				};
			},
		};
		const harness = await createHarness({ tools: [waitTool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const sawToolStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "tool_execution_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("start");
		await sawToolStart;

		await expect(harness.session.prompt("second", { rejectWhenBusy: true })).rejects.toThrow(
			"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
		);

		releaseToolExecution?.();
		await promptPromise;
	});

	// Issue #12186: two prompts reaching an idle session in the same tick both started a run.
	describe("concurrent prompts on an idle session", () => {
		it("queues the second prompt into the run the first one started", async () => {
			const harness = await createHarness();
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			let agentStarts = 0;
			harness.session.subscribe((event) => {
				if (event.type === "agent_start") agentStarts++;
			});
			const verdicts: string[] = [];

			await Promise.all([
				harness.session.prompt("first", {
					streamingBehavior: "followUp",
					preflightResult: (verdict) => verdicts.push(verdict),
				}),
				harness.session.prompt("second", {
					streamingBehavior: "followUp",
					preflightResult: (verdict) => verdicts.push(verdict),
				}),
			]);

			expect(verdicts.sort()).toEqual(["queued", "started"]);
			expect(agentStarts).toBe(1);
			expect(
				harness.session.messages
					.filter((message) => message.role === "user" || message.role === "assistant")
					.map(getMessageText),
			).toEqual(["first", "one", "second", "two"]);
			expect(harness.getPendingResponseCount()).toBe(0);
		});

		it("queues prompts released together from async input handlers", async () => {
			let releaseInput = () => {};
			const inputReleased = new Promise<void>((resolve) => {
				releaseInput = resolve;
			});
			let heldInputs = 0;
			let markBothHeld = () => {};
			const bothHeld = new Promise<void>((resolve) => {
				markBothHeld = resolve;
			});
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("input", async () => {
							if (++heldInputs === 2) markBothHeld();
							await inputReleased;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			const verdicts: string[] = [];

			const prompts = Promise.all([
				harness.session.prompt("first", {
					streamingBehavior: "followUp",
					preflightResult: (verdict) => verdicts.push(verdict),
				}),
				harness.session.prompt("second", {
					streamingBehavior: "followUp",
					preflightResult: (verdict) => verdicts.push(verdict),
				}),
			]);
			await bothHeld;
			releaseInput();
			await prompts;

			expect(verdicts.sort()).toEqual(["queued", "started"]);
			expect(harness.getPendingResponseCount()).toBe(0);
		});

		it("rejects the second idle-only prompt and keeps the first run", async () => {
			const harness = await createHarness();
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("one")]);

			const [first, second] = await Promise.allSettled([
				harness.session.prompt("first"),
				harness.session.prompt("second", { rejectWhenBusy: true }),
			]);

			expect(first.status).toBe("fulfilled");
			expect(second.status).toBe("rejected");
			expect((second as PromiseRejectedResult).reason).toBeInstanceOf(Error);
			expect(((second as PromiseRejectedResult).reason as Error).message).toBe(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
			expect(harness.session.isIdle).toBe(true);
			expect(harness.getPendingResponseCount()).toBe(0);
		});
	});

	it("rejects an idle-only prompt during manual compaction", async () => {
		let markCompactionStarted = () => {};
		const compactionStarted = new Promise<void>((resolve) => {
			markCompactionStarted = resolve;
		});
		let releaseCompaction = () => {};
		const compactionReleased = new Promise<void>((resolve) => {
			releaseCompaction = resolve;
		});
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						markCompactionStarted();
						await compactionReleased;
						return {
							compaction: {
								summary: "manual compacted",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const compactPromise = harness.session.compact();
		await compactionStarted;

		try {
			await expect(harness.session.prompt("third", { rejectWhenBusy: true })).rejects.toThrow(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		} finally {
			releaseCompaction();
			await compactPromise;
		}
	});

	it("queues extension sendUserMessage prompts with deliverAs during manual compaction and runs them once compaction finishes", async () => {
		const compactionStarted = Promise.withResolvers<void>();
		const compactionReleased = Promise.withResolvers<void>();
		const extensionErrors: string[] = [];
		const queueUpdates: Array<{ steering: readonly string[]; followUp: readonly string[] }> = [];

		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await compactionReleased.promise;
						return {
							compaction: {
								summary: "manual compacted",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
					// Mirrors /draft: runs as an extension command during compaction and submits via sendUserMessage.
					pi.registerCommand("draft", {
						description: "Submit drafted prompt",
						handler: async (args, ctx) => {
							if (ctx.isIdle()) {
								pi.sendUserMessage(args);
							} else {
								pi.sendUserMessage(args, { deliverAs: "steer" });
							}
						},
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			onError: (err) => extensionErrors.push(`${err.extensionPath}: ${err.error}`),
		});
		harness.session.subscribe((event) => {
			if (event.type === "queue_update") {
				queueUpdates.push({ steering: [...event.steering], followUp: [...event.followUp] });
			}
		});

		harness.setResponses([
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
			fauxAssistantMessage("answered drafted prompt"),
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const compactPromise = harness.session.compact();
		await compactionStarted.promise;

		try {
			await harness.session.prompt("/draft drafted during compaction");
			// Give fire-and-forget sendUserMessage a microtask turn to settle.
			await Promise.resolve();
			expect(extensionErrors).toEqual([]);
			expect(harness.session.getSteeringMessages()).toEqual(["drafted during compaction"]);
			expect(harness.session.pendingMessageCount).toBe(1);
			expect(queueUpdates.at(-1)).toEqual({ steering: ["drafted during compaction"], followUp: [] });
		} finally {
			compactionReleased.resolve();
			await compactPromise;
		}

		await harness.session.waitForIdle();
		expect(extensionErrors).toEqual([]);
		expect(harness.session.pendingMessageCount).toBe(0);
		expect(getUserTexts(harness)).toContain("drafted during compaction");
		expect(harness.session.getLastAssistantText()).toBe("answered drafted prompt");
	});

	it("preserves images and FIFO order for multiple prompts queued during manual compaction, and supports clearQueue", async () => {
		const compactionStarted = Promise.withResolvers<void>();
		const compactionReleased = Promise.withResolvers<void>();

		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await compactionReleased.promise;
						return {
							compaction: {
								summary: "manual compacted",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
			fauxAssistantMessage("reply 1"),
			fauxAssistantMessage("reply 2"),
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		// First verify clearQueue() cancels prompts queued during compaction.
		const compact1 = harness.session.compact();
		await compactionStarted.promise;
		const dispositions: PromptDisposition[] = [];
		await harness.session.prompt("cancelled prompt", {
			streamingBehavior: "steer",
			preflightResult: (d) => dispositions.push(d),
		});
		expect(dispositions).toEqual(["queued"]);
		expect(harness.session.clearQueue()).toEqual({ steering: ["cancelled prompt"], followUp: [] });
		expect(harness.session.pendingMessageCount).toBe(0);
		compactionReleased.resolve();
		await compact1;
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).not.toContain("cancelled prompt");

		// Now seed a second manual compaction and queue two prompts (first with image, second as followUp).
		const compaction2Started = Promise.withResolvers<void>();
		const compaction2Released = Promise.withResolvers<void>();
		const harness2 = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compaction2Started.resolve();
						await compaction2Released.promise;
						return {
							compaction: {
								summary: "manual compacted 2",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness2);
		harness2.setResponses([
			fauxAssistantMessage("a"),
			fauxAssistantMessage("b"),
			fauxAssistantMessage("first queued reply"),
			fauxAssistantMessage("second queued reply"),
		]);
		await harness2.session.prompt("seed 1");
		await harness2.session.prompt("seed 2");

		const compact2 = harness2.session.compact();
		await compaction2Started.promise;
		const tinyPngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
		const image = { type: "image" as const, data: tinyPngBase64, mimeType: "image/png" };
		await harness2.session.sendUserMessage([{ type: "text", text: "queued with image" }, audio, image], {
			deliverAs: "steer",
		});
		expect(harness2.session.getQueuedUserPrompts().steering).toEqual([
			{ text: "queued with image", attachments: [audio, image], origin: { kind: "extension" } },
		]);
		await harness2.session.sendUserMessage("queued follow up", { deliverAs: "followUp" });
		expect(harness2.session.getSteeringMessages()).toEqual(["queued with image"]);
		expect(harness2.session.getFollowUpMessages()).toEqual(["queued follow up"]);
		expect(harness2.session.pendingMessageCount).toBe(2);

		compaction2Released.resolve();
		await compact2;
		await harness2.session.waitForIdle();

		const userMessages = harness2.session.messages.filter((m) => m.role === "user");
		const imageMsg = userMessages.find(
			(m) => Array.isArray(m.content) && m.content.some((c) => c.type === "text" && c.text === "queued with image"),
		);
		expect(imageMsg).toBeDefined();
		expect(imageMsg?.content).toMatchObject([{ type: "text" }, audio, { type: "image" }]);
		expect(getUserTexts(harness2).slice(-2)).toEqual(["queued with image", "queued follow up"]);
		expect(harness2.session.getLastAssistantText()).toBe("second queued reply");
	});

	it("flushes queued prompts on abortCompaction (Escape) but not on session.abort()", async () => {
		const createCompactingHarness = async () => {
			const started = Promise.withResolvers<void>();
			const harness = await createHarness({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async (event) => {
							started.resolve();
							await new Promise<void>((resolve) => {
								if (event.signal.aborted) resolve();
								else event.signal.addEventListener("abort", () => resolve(), { once: true });
							});
							return { cancel: true };
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("one"),
				fauxAssistantMessage("two"),
				fauxAssistantMessage("ran after cancel"),
			]);
			await harness.session.prompt("first");
			await harness.session.prompt("second");
			return { harness, started };
		};

		// abortCompaction() (Escape during compaction) cancels compaction and still runs queued prompt.
		const escapeCase = await createCompactingHarness();
		const compactEscape = escapeCase.harness.session.compact().catch(() => undefined);
		await escapeCase.started.promise;
		await escapeCase.harness.session.sendUserMessage("run after escape", { deliverAs: "steer" });
		escapeCase.harness.session.abortCompaction();
		await compactEscape;
		await escapeCase.harness.session.waitForIdle();
		expect(getUserTexts(escapeCase.harness)).toContain("run after escape");
		expect(escapeCase.harness.session.getLastAssistantText()).toBe("ran after cancel");

		// session.abort() stops the session without starting a new turn, while keeping queued prompts recoverable.
		const abortCase = await createCompactingHarness();
		const compactAbort = abortCase.harness.session.compact().catch(() => undefined);
		await abortCase.started.promise;
		await abortCase.harness.session.sendUserMessage("do not run after session abort", { deliverAs: "steer" });
		await abortCase.harness.session.abort();
		await compactAbort;
		expect(getUserTexts(abortCase.harness)).not.toContain("do not run after session abort");
		expect(abortCase.harness.session.pendingMessageCount).toBe(1);
		expect(abortCase.harness.session.isIdle).toBe(true);
		expect(abortCase.harness.session.clearQueue()).toEqual({
			steering: ["do not run after session abort"],
			followUp: [],
		});
	});

	it("cancels a flushed compaction prompt if session.abort() runs during its input hook", async () => {
		const compactionStarted = Promise.withResolvers<void>();
		const compactionReleased = Promise.withResolvers<void>();
		const inputStarted = Promise.withResolvers<void>();
		const inputReleased = Promise.withResolvers<void>();

		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await compactionReleased.promise;
						return {
							compaction: {
								summary: "manual compacted",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
					pi.on("input", async (event) => {
						if (event.text !== "queued first") return { action: "continue" };
						inputStarted.resolve();
						await inputReleased.promise;
						return { action: "continue" };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
			fauxAssistantMessage("unexpected"),
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		const callsBeforeCompact = harness.faux.state.callCount;

		const compactPromise = harness.session.compact();
		await compactionStarted.promise;
		await harness.session.sendUserMessage("queued first", { deliverAs: "steer" });
		await harness.session.sendUserMessage("queued second", { deliverAs: "steer" });
		compactionReleased.resolve();
		await compactPromise;

		await inputStarted.promise;
		// Neither prompt has reached a run while the first input hook is pending.
		expect(harness.session.pendingMessageCount).toBe(2);
		expect(harness.session.getSteeringMessages()).toEqual(["queued first", "queued second"]);

		const abortPromise = harness.session.abort();
		inputReleased.resolve();
		await abortPromise;

		expect(harness.session.isIdle).toBe(true);
		expect(harness.faux.state.callCount).toBe(callsBeforeCompact);
		expect(getUserTexts(harness)).not.toContain("queued first");
		expect(getUserTexts(harness)).not.toContain("queued second");
		expect(harness.session.clearQueue()).toEqual({ steering: ["queued first", "queued second"], followUp: [] });
	});

	it("keeps later compaction-queued prompts visible to clearQueue() while the first is in before_agent_start", async () => {
		const compactionStarted = Promise.withResolvers<void>();
		const compactionReleased = Promise.withResolvers<void>();
		const beforeStartEntered = Promise.withResolvers<void>();
		const beforeStartReleased = Promise.withResolvers<void>();

		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await compactionReleased.promise;
						return {
							compaction: {
								summary: "manual compacted",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
					pi.on("before_agent_start", async (event) => {
						if (event.messageType !== "user" || event.prompt !== "queued first") return;
						beforeStartEntered.resolve();
						await beforeStartReleased.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
			fauxAssistantMessage("unexpected"),
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const compactPromise = harness.session.compact();
		await compactionStarted.promise;
		await harness.session.sendUserMessage("queued first", { deliverAs: "steer" });
		await harness.session.sendUserMessage("queued second", { deliverAs: "steer" });
		compactionReleased.resolve();
		await compactPromise;

		await beforeStartEntered.promise;
		expect(harness.session.isStreaming).toBe(true);
		expect(harness.session.pendingMessageCount).toBe(1);
		expect(harness.session.getSteeringMessages()).toEqual(["queued second"]);

		// InteractiveMode Escape/Alt+Up path: clearQueue() recovers the second prompt before abort().
		expect(harness.session.clearQueue()).toEqual({ steering: ["queued second"], followUp: [] });
		expect(harness.session.pendingMessageCount).toBe(0);

		const abortPromise = harness.session.abort();
		beforeStartReleased.resolve();
		await abortPromise;

		expect(harness.session.isIdle).toBe(true);
		const last = harness.session.messages.at(-1);
		expect(last?.role).toBe("assistant");
		expect(last?.role === "assistant" && last.stopReason).toBe("aborted");
		expect(getUserTexts(harness)).not.toContain("queued second");
	});

	it("does not flush compaction-queued prompts after session.abort() even when session_compact_failed yields", async () => {
		const compactionStarted = Promise.withResolvers<void>();
		const compactFailedYield = Promise.withResolvers<void>();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await new Promise<void>((resolve) => {
							if (event.signal.aborted) resolve();
							else event.signal.addEventListener("abort", () => resolve(), { once: true });
						});
						return { cancel: true };
					});
					pi.on("session_compact_failed", async () => {
						await compactFailedYield.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
			fauxAssistantMessage("should not run"),
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		const callsBeforeCompact = harness.faux.state.callCount;

		const compactPromise = harness.session.compact().catch(() => undefined);
		await compactionStarted.promise;
		await harness.session.sendUserMessage("queued before abort", { deliverAs: "steer" });

		// session.abort() resolves as soon as _clearManualCompactionState() runs, before session_compact_failed finishes.
		await harness.session.abort();
		compactFailedYield.resolve();
		await compactPromise;
		await harness.session.waitForIdle();

		expect(harness.faux.state.callCount).toBe(callsBeforeCompact);
		expect(getUserTexts(harness)).not.toContain("queued before abort");
		expect(harness.session.clearQueue()).toEqual({ steering: ["queued before abort"], followUp: [] });
	});

	it("does not livelock when sendCustomMessage(triggerTurn: true) runs during manual compaction with a queued steer prompt", async () => {
		const compactionStarted = Promise.withResolvers<void>();
		const compactionReleased = Promise.withResolvers<void>();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await compactionReleased.promise;
						return {
							compaction: {
								summary: "manual compacted",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		let firstRequest: string[] | undefined;
		const receive = (context: TranscriptContext) => {
			firstRequest ??= context.messages.map(getMessageText);
			return fauxAssistantMessage("continued");
		};
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), receive, receive]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const compactPromise = harness.session.compact();
		await compactionStarted.promise;
		await harness.session.sendUserMessage("queued during compaction", { deliverAs: "steer" });
		await harness.session.sendCustomMessage(
			{ customType: "trigger", content: "background trigger", display: true },
			{ triggerTurn: true },
		);
		expect(harness.session.getSteeringMessages()).toEqual(["queued during compaction"]);

		compactionReleased.resolve();
		await compactPromise;
		await harness.session.waitForIdle();

		expect(firstRequest?.slice(-2)).toEqual([
			"[extension] queued during compaction [/extension]",
			"[extension] background trigger [/extension]",
		]);
		expect(harness.session.getLastAssistantText()).toBe("continued");
		expect(harness.session.hasPendingMessages).toBe(false);
	});

	it("throws when prompting without a model", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.agent.state.model = undefined as unknown as Model<any>;

		await expect(harness.session.prompt("hi")).rejects.toThrow("No model selected.");
	});

	it("throws when prompting without configured auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);

		await expect(harness.session.prompt("hi")).rejects.toThrow(
			`No API key found for ${harness.getModel().provider}.`,
		);
	});

	// Two prompts can both finish their asynchronous preparation before either starts a run.
	describe("a prompt prepared while another prompt starts its run", () => {
		/** Submit two prompts whose input handling overlaps; the first response waits for release or abort. */
		async function submitOverlappingPrompts(secondOptions: PromptOptions) {
			const inputs: string[] = [];
			const bothReceived = Promise.withResolvers<void>();
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("input", async (event) => {
							inputs.push(event.text);
							if (inputs.length === 2) bothReceived.resolve();
							await bothReceived.promise;
							return { action: "transform", text: `${event.text} (prepared)` };
						});
					},
				],
			});
			harnesses.push(harness);
			const response = Promise.withResolvers<void>();
			harness.setResponses([
				async (_context, options) => {
					options?.signal?.addEventListener("abort", () => response.resolve(), { once: true });
					await response.promise;
					return fauxAssistantMessage("one");
				},
				fauxAssistantMessage("two"),
			]);
			const dispositions: PromptDisposition[] = [];
			const first = harness.session.prompt("first");
			const second = harness.session
				.prompt("second", { ...secondOptions, preflightResult: (disposition) => dispositions.push(disposition) })
				.then(
					() => "accepted",
					(error: Error) => error.message,
				);
			await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(1));
			return { harness, inputs, dispositions, first, second, releaseResponse: () => response.resolve() };
		}

		it.each([
			{
				streamingBehavior: "followUp" as const,
				admission: { second: "accepted", dispositions: ["queued"] },
				transcript: ["user: first (prepared)", "assistant: one", "user: second (prepared)", "assistant: two"],
			},
			{
				streamingBehavior: "steer" as const,
				admission: { second: "accepted", dispositions: ["queued"] },
				// Steering queued while a run starts goes into its first request.
				transcript: ["user: first (prepared)", "user: second (prepared)", "assistant: one"],
			},
			{
				streamingBehavior: undefined,
				rejectWhenBusy: true,
				admission: {
					second:
						"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
					dispositions: [],
				},
				transcript: ["user: first (prepared)", "assistant: one"],
			},
		])(
			"admits the second prompt during the first run (streamingBehavior $streamingBehavior)",
			async ({ streamingBehavior, rejectWhenBusy, admission, transcript }) => {
				const { harness, inputs, dispositions, first, second, releaseResponse } = await submitOverlappingPrompts({
					streamingBehavior,
					rejectWhenBusy,
				});

				// The first prompt's run keeps the session busy until it settles.
				expect({ idle: harness.session.isIdle, settled: harness.eventsOfType("agent_settled").length }).toEqual({
					idle: false,
					settled: 0,
				});
				expect({ second: await second, dispositions }).toEqual(admission);

				releaseResponse();
				await first;
				// Input handlers ran once per prompt: a queued prompt is not prepared again.
				expect(inputs).toEqual(["first", "second"]);
				expect(
					harness.session.messages.flatMap((message) =>
						message.role === "user" || message.role === "assistant"
							? [`${message.role}: ${getMessageText(message)}`]
							: [],
					),
				).toEqual(transcript);
				expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: false }]);
			},
		);

		it("lets abort stop the run the first prompt started", async () => {
			const { harness, first, second } = await submitOverlappingPrompts({ streamingBehavior: "followUp" });

			await harness.session.abort();

			expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
			await first;
			expect(await second).toBe("accepted");
			expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		});
	});

	// Issue #10267, #5581: a run started by sendMessage(..., { triggerTurn: true }) skipped
	// before_agent_start, so its second request patched away the sections handlers had added.
	describe("runs started by a custom message", () => {
		it("keeps the same system prompt for every request of the run", async () => {
			const events: BeforeAgentStartEvent[] = [];
			const noopTool: AgentTool = {
				name: "noop",
				label: "Noop",
				description: "Does nothing",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			};
			const harness = await createHarness({
				tools: [noopTool],
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", (event) => {
							events.push(event);
							event.systemPromptOptions.sections.extension_rules = "Answer in one word.";
						});
					},
				],
			});
			harnesses.push(harness);
			const prompts: string[] = [];
			const record = (response: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				return response;
			};
			harness.setResponses([
				record(fauxAssistantMessage("hi")),
				record(fauxAssistantMessage([fauxToolCall("noop", {})], { stopReason: "toolUse" })),
				record(fauxAssistantMessage("done")),
			]);

			await harness.session.prompt("hello");
			await harness.session.sendCustomMessage(
				{ customType: "task-done", content: "background task finished", display: true },
				{ triggerTurn: true },
			);

			expect(prompts).toHaveLength(3);
			expect(prompts[0]).toContain("Answer in one word.");
			expect(new Set(prompts).size).toBe(1);
			expect(events.map((event) => event.messageType)).toEqual(["user", "custom"]);
			const customEvent = events[1];
			expect(customEvent.messageType === "custom" && customEvent.message.customType).toBe("task-done");
		});

		it("queues a custom message sent while before_agent_start runs into the starting run", async () => {
			let releaseHandler: () => void = () => {};
			const handlerStarted = Promise.withResolvers<void>();
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", async (event) => {
							if (event.messageType !== "custom" || event.message.customType !== "first") return;
							handlerStarted.resolve();
							await new Promise<void>((resolve) => {
								releaseHandler = resolve;
							});
						});
					},
				],
			});
			harnesses.push(harness);
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("handled both");
				},
			]);

			const first = harness.session.sendCustomMessage(
				{ customType: "first", content: "task one finished", display: true },
				{ triggerTurn: true },
			);
			await handlerStarted.promise;
			expect(harness.session.isIdle).toBe(false);
			const second = harness.session.sendCustomMessage(
				{ customType: "second", content: "task two finished", display: true },
				{ triggerTurn: true },
			);
			releaseHandler();
			await Promise.all([first, second]);

			expect(requests).toHaveLength(1);
			const texts = requests[0].messages.filter((message) => message.role === "user").map(getMessageText);
			expect(texts).toEqual([
				"[extension] task one finished [/extension]",
				"[extension] task two finished [/extension]",
			]);
		});

		it("includes a custom message sent without triggerTurn while the run starts in its first request", async () => {
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", () => {
							pi.sendMessage(
								{ customType: "note", content: "context from handler", display: true },
								{ triggerTurn: false },
							);
						});
					},
				],
			});
			harnesses.push(harness);
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("done");
				},
			]);

			await harness.session.prompt("hello");

			expect(requests).toHaveLength(1);
			expect(JSON.stringify(requests[0].messages)).toContain("context from handler");
		});

		it("aborts a run when abort is requested while before_agent_start runs", async () => {
			let releaseHandler: () => void = () => {};
			const handlerStarted = Promise.withResolvers<void>();
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", async () => {
							handlerStarted.resolve();
							await new Promise<void>((resolve) => {
								releaseHandler = resolve;
							});
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("should not complete")]);

			const run = harness.session.sendCustomMessage(
				{ customType: "task-done", content: "background task finished", display: true },
				{ triggerTurn: true },
			);
			await handlerStarted.promise;
			const aborted = harness.session.abort();
			releaseHandler();
			await Promise.all([run, aborted]);

			const last = harness.session.messages.at(-1);
			expect(last?.role).toBe("assistant");
			expect(last?.role === "assistant" && last.stopReason).toBe("aborted");
			expect(harness.session.isIdle).toBe(true);
		});
	});
});
