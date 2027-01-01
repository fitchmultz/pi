import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	type ImageContent,
	type Message,
} from "@earendil-works/pi-ai";
import { transformMessages } from "@earendil-works/pi-ai/utils/transform-messages";
import { Type } from "typebox";
import { expect, it, onTestFinished } from "vitest";
import {
	computeEntryTokenWeights,
	estimateTokens,
	findPendingTurnStart,
	prepareCompaction,
} from "../../src/core/compaction/compaction.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { createHarness, getMessageText } from "./harness.ts";

const image: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=",
};

function user(content: string) {
	return { role: "user" as const, content, timestamp: 1 };
}

// PSA-330: cancel in a real streamed toolcall_delta, not a fabricated stop or context edit.
it("does not roll over on a partial tool call cancelled with Esc", async () => {
	const h = await createHarness({
		models: [{ id: "esc-replay", contextWindow: 100_000 }],
		settings: { compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 15_000 } },
	});
	onTestFinished(h.cleanup);
	// Faux has no wire adapter; meter its requests after the same replay pass.
	const stream = h.session.agent.streamFunction;
	h.session.agent.streamFunction = (model, context, options) =>
		stream(model, { ...context, messages: transformMessages(context.messages, model) }, options);
	h.sessionManager.appendMessage(user("old ".repeat(64_000)));
	h.session.refreshContext();
	const model = h.getModel();
	h.setResponses([
		fauxAssistantMessage([fauxToolCall("read", { path: "cancelled", payload: "p".repeat(100_000) })], {
			stopReason: "toolUse",
		}),
	]);
	let abort: Promise<void> | undefined;
	const unsubscribe = h.session.subscribe((event) => {
		if (event.type !== "message_update" || event.assistantMessageEvent.type !== "toolcall_delta" || abort) {
			return;
		}
		const call = event.assistantMessageEvent.partial.content.find((block) => block.type === "toolCall");
		if (call && JSON.stringify(call.arguments).length >= 80_000) {
			abort = h.session.abort();
		}
	});
	await h.session.prompt("start partial tool call");
	unsubscribe();
	await abort;
	const projection = h.sessionManager.buildSessionProjection();
	const cancelled = projection.messages.at(-1);
	expect(cancelled).toMatchObject({ role: "assistant", stopReason: "aborted" });
	expect(JSON.stringify(cancelled).length).toBeGreaterThan(80_000);
	const replay = transformMessages(convertToLlm([...projection.messages]), model);
	expect(replay.some((message) => message.role === "assistant")).toBe(false);
	expect(h.session.getContextUsage()?.tokens).toBe(
		replay.reduce((tokens, message) => tokens + estimateTokens(message, undefined, model), 0),
	);

	let delivered: Message[] | undefined;
	h.setResponses([
		(ctx) => {
			delivered = ctx.messages;
			return fauxAssistantMessage("follow-up answered");
		},
	]);
	await h.session.prompt("follow up");
	expect(h.eventsOfType("compaction_start")).toEqual([]);
	expect(delivered?.map(getMessageText)).toEqual(expect.arrayContaining(["start partial tool call", "follow up"]));
	expect(h.session.getLastAssistantText()).toBe("follow-up answered");
});

it.each(["aborted", "error", "length"] as const)(
	"keeps the recent user request and valid call/result through automatic compaction after %s",
	async (stopReason) => {
		let firstKept: string | undefined;
		const h = await createHarness({
			models: [{ id: "retain-valid-pair", contextWindow: 100_000, reasoning: true }],
			settings: { compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 15_000 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => {
						firstKept = preparation.firstKeptEntryId;
						return {
							compaction: {
								firstKeptEntryId: firstKept,
								summary: "checkpoint",
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		onTestFinished(h.cleanup);
		await h.session.bindExtensions({});
		const { session, sessionManager } = h;
		const model = h.getModel();
		sessionManager.appendMessage(user(`old history ${"o".repeat(296_000)}`));
		const recent = `recent request ${"r".repeat(60_000)}`;
		const recentId = sessionManager.appendMessage(user(recent));
		const validCall: AssistantMessage = {
			...fauxAssistantMessage([{ ...fauxToolCall("read", { path: "real.txt" }), id: "valid" }], {
				stopReason: "toolUse",
			}),
			api: model.api,
			model: model.id,
			provider: model.provider,
		};
		sessionManager.appendMessage(validCall);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "valid",
			toolName: "read",
			content: [{ type: "text", text: "real tool receipt" }],
			isError: false,
			timestamp: 1,
		});
		const attempt = fauxAssistantMessage(
			stopReason === "length"
				? [{ type: "thinking", thinking: "p".repeat(80_000) }]
				: [{ ...fauxToolCall("read", { path: "unused.txt", payload: "p".repeat(80_000) }), id: "partial" }],
			{ stopReason, ...(stopReason === "error" ? { errorMessage: "incomplete" } : {}) },
		);
		const attemptId = sessionManager.appendMessage({
			...attempt,
			api: model.api,
			model: model.id,
			provider: model.provider,
		});
		session.refreshContext();
		let delivered: Message[] | undefined;
		h.setResponses([
			(ctx) => {
				delivered = transformMessages([...ctx.messages], model);
				return fauxAssistantMessage("done");
			},
		]);
		await session.prompt("continue");
		expect(firstKept).toBe(recentId);
		expect(delivered?.map(getMessageText)).toEqual(expect.arrayContaining([recent, "real tool receipt", "continue"]));
		expect(delivered?.filter((message) => message.role === "toolResult")).toEqual([
			expect.objectContaining({ toolCallId: "valid", isError: false }),
		]);
		expect(delivered?.filter((message) => message.role === "assistant")).toEqual([
			expect.objectContaining({ content: [expect.objectContaining({ type: "toolCall", id: "valid" })] }),
		]);
		expect(sessionManager.getEntry(attemptId)).toMatchObject({ type: "message", message: { stopReason } });
	},
);

it.each([
	{ stopReason: "aborted", input: 0, output: 0 },
	{ stopReason: "length", input: 25_000, output: 20_000 },
	{ stopReason: "length", input: 0, output: 20_000 },
] as const)(
	"charges measured image growth after non-replayed $stopReason with $input measured prompt tokens",
	async ({ stopReason, input, output }) => {
		const h = await createHarness({ models: [{ id: "image-metering", input: ["text", "image"] }] });
		onTestFinished(h.cleanup);
		const { sessionManager } = h;
		const model = h.getModel();
		function receipt(prompt: number): AssistantMessage {
			const reply = fauxAssistantMessage("ok");
			return {
				...reply,
				api: model.api,
				model: model.id,
				provider: model.provider,
				usage: { ...reply.usage, input: prompt, output: 10, totalTokens: prompt + 10 },
			};
		}
		sessionManager.appendMessage(user("before image"));
		sessionManager.appendMessage(receipt(10_000));
		const imageId = sessionManager.appendMessage({ role: "user", content: [image], timestamp: 1 });
		const attempt = fauxAssistantMessage(
			stopReason === "length"
				? [{ type: "thinking", thinking: "p".repeat(80_000) }]
				: [fauxToolCall("read", { path: "unused.txt", payload: "p".repeat(80_000) })],
			{ stopReason },
		);
		const skipped = sessionManager.appendMessage({
			...attempt,
			api: model.api,
			model: model.id,
			provider: model.provider,
			usage: { ...attempt.usage, input, output, totalTokens: input + output },
		});
		const pending = sessionManager.buildSessionProjection();
		expect(pending.entries[findPendingTurnStart(pending.entries)]?.sourceEntry.id).toBe(imageId);
		h.session.refreshContext();
		expect(h.session.getContextUsage()?.tokens).toBe(input > 0 ? input : 11_210);
		sessionManager.appendMessage(receipt(25_000));
		const { entries } = sessionManager.buildSessionProjection();
		const imageIndex = entries.findIndex(({ sourceEntry }) => sourceEntry.id === imageId);
		const control = entries.filter(({ sourceEntry }) => sourceEntry.id !== skipped);
		const weights = computeEntryTokenWeights(entries, model);
		expect(weights[imageIndex + 1]).toBe(0);
		expect(weights[imageIndex]).toBe(14_999);
		expect(weights[imageIndex]).toBe(computeEntryTokenWeights(control, model)[imageIndex]);
	},
);

it.each([false, true])(
	"recovers an empty length stop when the oldest entry exceeds retention, image=%s",
	async (media) => {
		let firstKept: string | undefined;
		const h = await createHarness({
			models: [{ id: "length-cut", contextWindow: 200_000 }],
			settings: { compaction: { enabled: true, reserveTokens: 32_000 }, images: { autoResize: false } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => {
						firstKept = preparation.firstKeptEntryId;
						return {
							compaction: {
								firstKeptEntryId: firstKept,
								summary: "checkpoint",
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		onTestFinished(h.cleanup);
		await h.session.bindExtensions({});
		const { session, sessionManager } = h;
		const model = h.getModel();
		sessionManager.appendMessage(user(`old request ${"o".repeat(496_000)}`));
		const retainedReply = `recent reply ${"r".repeat(10_000)}`;
		const replyId = sessionManager.appendMessage({
			...fauxAssistantMessage(retainedReply),
			api: model.api,
			model: model.id,
			provider: model.provider,
		});
		const retainedUser = `recent task ${"u".repeat(20_000)}`;
		sessionManager.appendMessage(user(retainedUser));
		session.refreshContext();
		expect(
			prepareCompaction(
				sessionManager.getBranch(),
				h.settingsManager.getCompactionSettings(model),
				undefined,
				undefined,
				model,
				"manual",
			),
		).toBeUndefined();

		let delivered: Message[] | undefined;
		h.setResponses([
			fauxAssistantMessage([], { stopReason: "length" }),
			(ctx) => {
				delivered = transformMessages([...ctx.messages], model);
				return fauxAssistantMessage("recovered");
			},
		]);
		const current = `current request ${"c".repeat(20_000)}`;
		await session.prompt(current, media ? { images: [image] } : undefined);
		expect(h.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["overflow"]);
		expect(firstKept).toBe(replyId);
		expect(delivered?.map(getMessageText)).toEqual(expect.arrayContaining([retainedReply, retainedUser, current]));
		expect(
			delivered?.some((message) => message.role === "user" && getMessageText(message).startsWith("old request")),
		).toBe(false);
		const active = delivered?.find((message) => message.role === "user" && getMessageText(message) === current);
		expect(active?.content).toMatchObject([
			{ type: "text", text: current },
			...(media ? [{ type: "image", data: image.data }] : []),
		]);
		expect(session.getLastAssistantText()).toBe("recovered");
	},
);

it.each([false, true])("recovers after a tool call in the only oversized user turn, image=%s", async (media) => {
	const resultContent = [{ type: "text" as const, text: "pending tool receipt" }, ...(media ? [image] : [])];
	const h = await createHarness({
		models: [{ id: "length-after-tool", contextWindow: 200_000, input: ["text", "image"] }],
		settings: { compaction: { enabled: true, reserveTokens: 32_000 }, images: { autoResize: false } },
		tools: [
			{
				name: "inspect",
				label: "Inspect",
				description: "Return the pending tool receipt",
				parameters: Type.Object({}),
				execute: async () => ({ content: resultContent, details: {} }),
			},
		],
	});
	onTestFinished(h.cleanup);
	const { session, sessionManager } = h;
	const model = h.getModel();
	const owner = { ...fauxToolCall("inspect", {}), id: "original-call" };
	let summaryPrompt: string | undefined;
	let delivered: Message[] | undefined;
	h.setResponses([
		fauxAssistantMessage([owner], { stopReason: "toolUse" }),
		fauxAssistantMessage([], { stopReason: "length" }),
		(ctx) => {
			summaryPrompt = ctx.messages.map(getMessageText).join("\n");
			return fauxAssistantMessage("checkpoint of original request");
		},
		(ctx) => {
			delivered = transformMessages(ctx.messages, model);
			return fauxAssistantMessage("recovered after inspecting");
		},
	]);
	await session.prompt(`original oversized request ${"o".repeat(496_000)}`);
	expect(h.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["overflow"]);
	expect(summaryPrompt).toContain("original oversized request");
	expect(summaryPrompt).not.toContain("pending tool receipt");
	const winningCall = delivered?.find((message) => message.role === "assistant");
	const results = delivered?.filter((message) => message.role === "toolResult");
	expect(winningCall?.content).toEqual([owner]);
	expect(results).toMatchObject([{ toolCallId: owner.id, content: resultContent, isError: false }]);
	const boundary = sessionManager.getBranch().find((entry) => entry.type === "compaction");
	expect(boundary?.summary).toContain("checkpoint of original request");
	expect(delivered?.map(getMessageText).join("\n")).not.toContain("original oversized request");
	expect(session.getLastAssistantText()).toBe("recovered after inspecting");
});

it("keeps a sole oversized request intact on dispatch and after its successful reply", async () => {
	const h = await createHarness({
		models: [{ id: "single-completed-turn", contextWindow: 140_000 }],
		settings: { compaction: { enabled: true, reserveTokens: 32_000 } },
	});
	onTestFinished(h.cleanup);
	const prompt = "o".repeat(496_000);
	let delivered: string | undefined;
	h.setResponses([
		(ctx) => {
			delivered = ctx.messages
				.filter((message) => message.role === "user")
				.map(getMessageText)
				.join("\n");
			return fauxAssistantMessage("answered");
		},
	]);
	await h.session.prompt(prompt);
	expect(delivered).toBe(prompt);
	expect(h.session.getContextUsage()?.tokens).toBeGreaterThan(108_000);
	expect(h.eventsOfType("compaction_start")).toEqual([]);
	expect(h.session.getLastAssistantText()).toBe("answered");
});
