import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Model, normalizeContext, resolveTranscript } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { describe, expect, it, vi } from "vitest";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createHarness } from "./suite/harness.ts";

const model: Model<"openai-completions"> = {
	id: "context-usage-fixture",
	name: "Context usage fixture",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://context-usage.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 32_000,
};

type Payload = { messages: unknown; max_completion_tokens: number; tools?: unknown };

function parseRequest(body: RequestInit["body"]): Payload {
	if (typeof body !== "string") {
		throw new Error("Expected JSON request body");
	}
	const value: unknown = JSON.parse(body);
	if (
		typeof value !== "object" ||
		value === null ||
		!("messages" in value) ||
		!("max_completion_tokens" in value) ||
		typeof value.max_completion_tokens !== "number"
	) {
		throw new Error("Expected Chat Completions messages and max_completion_tokens");
	}
	return {
		messages: value.messages,
		max_completion_tokens: value.max_completion_tokens,
		...("tools" in value ? { tools: value.tools } : {}),
	};
}

function completionResponse(inputTokens: number): Response {
	const chunk = {
		id: "chatcmpl-context-usage",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
	};
	const events = [
		{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "Done." } }] },
		{
			...chunk,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: inputTokens, completion_tokens: 2, total_tokens: inputTokens + 2 },
		},
	];
	return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

async function request(session: SessionManager, inputTokens: number) {
	const messages = structuredClone(convertToLlm(session.buildSessionProjection().messages));
	const payloads: Payload[] = [];
	const assistant = await streamSimple(model, normalizeContext({ messages }), {
		apiKey: "offline-test-key",
		fetch: async (_input, init) => {
			payloads.push(parseRequest(init?.body));
			return completionResponse(inputTokens);
		},
	}).result();
	expect(assistant.stopReason).toBe("stop");
	expect(payloads).toHaveLength(1);
	return { assistant, payload: payloads[0] };
}

describe("provider output cap after context edits", () => {
	it("uses the edited prefix when a turn-end omission passes through a mutable context hook", async () => {
		let calls = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("context_with_system", (event) => ({ messages: event.messages }));
					pi.on("turn_end", (_event, ctx) => {
						if (calls !== 1) {
							return;
						}
						const target = ctx.sessionManager
							.getBranch()
							.find((entry) => entry.type === "message" && entry.message.role === "user");
						if (!target) {
							throw new Error("missing original user message");
						}
						return { entries: [{ type: "context_edit", targetId: target.id, replacement: null }] };
					});
				},
			],
		});
		try {
			harness.session.agent.state.model = model;
			await harness.authStorage.modify("openai", async () => ({ type: "api_key", key: "offline-test-key" }));
			const payloads: Payload[] = [];
			harness.session.agent.streamFunction = (target, context, options) => {
				expect(target.id).toBe(model.id);
				return streamSimple(model, context, {
					...options,
					fetch: async (_input, init) => {
						payloads.push(parseRequest(init?.body));
						return completionResponse(++calls === 1 ? 126_998 : 10);
					},
				});
			};

			const original = "底".repeat(126_998);
			await harness.session.prompt(original);
			await harness.session.prompt("Continue.");
			expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
			expect(payloads).toHaveLength(2);
			expect(payloads[0].messages).toContainEqual({
				role: "user",
				content: [{ type: "text", text: original }],
			});
			expect(payloads[1].messages).not.toContainEqual({
				role: "user",
				content: [{ type: "text", text: original }],
			});
			expect(payloads[1].max_completion_tokens).toBe(32_000);
			const reply = harness.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "assistant");
			expect(
				reply?.type === "message" && reply.message.role === "assistant" && reply.message.usage.totalTokens,
			).toBe(127_000);
		} finally {
			harness.cleanup();
		}
	});

	it.each([
		{ edit: "replacement", replacement: { content: "Short." } },
		{ edit: "omission", replacement: null },
	])("ignores the usage of a reply whose input changed by $edit", async ({ replacement }) => {
		const session = SessionManager.inMemory();
		const original = "底".repeat(126_998);
		const targetId = session.appendMessage({ role: "user", content: original, timestamp: 1 });
		const { assistant } = await request(session, 126_998);
		const replyId = session.appendMessage(assistant);
		const next = { role: "user" as const, content: "Continue.", timestamp: assistant.timestamp };
		const uneditedLeaf = session.appendMessage(next);
		expect((await request(session, 127_001)).payload.max_completion_tokens).toBe(1);

		session.branch(replyId);
		session.appendContextEdit(targetId, replacement);
		session.appendMessage(next);
		const { payload } = await request(session, 10);
		expect(payload.messages).toEqual([
			...(replacement ? [{ role: "user", content: replacement.content }] : []),
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "Continue." },
		]);
		expect(payload.max_completion_tokens).toBe(32_000);
		expect(session.getEntry(targetId)).toMatchObject({ message: { content: original, timestamp: 1 } });
		const entry = session.getEntry(replyId);
		expect(entry?.type === "message" && entry.message).toEqual(assistant);

		session.branch(uneditedLeaf);
		expect((await request(session, 127_001)).payload.max_completion_tokens).toBe(1);
	});

	it("keeps a valid receipt before the edit target and uses the next actual receipt", async () => {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: " hi".repeat(99_998), timestamp: 1 });
		const { assistant: earlier } = await request(session, 99_998);
		session.appendMessage(earlier);
		const targetId = session.appendMessage({
			role: "user",
			content: "底".repeat(26_998),
			timestamp: earlier.timestamp,
		});
		const { assistant: stale } = await request(session, 126_998);
		session.appendMessage(stale);
		session.appendContextEdit(targetId, null);
		session.appendMessage({ role: "user", content: "Next.", timestamp: stale.timestamp });
		const { assistant: fresh, payload } = await request(session, 100_012);

		// Earlier receipt (100,000) + replay of "Done." and "Next." (two tokens each) + 4,096 reserve.
		expect(payload.max_completion_tokens).toBe(23_900);
		session.appendMessage(fresh);
		session.appendMessage({ role: "user", content: "Next.", timestamp: fresh.timestamp });
		// Fresh receipt (100,014) + "Next." (two tokens) + 4,096 reserve.
		expect((await request(session, 100_021)).payload.max_completion_tokens).toBe(23_888);
	});

	it("reuses the matching measurement when an edit restores earlier content", async () => {
		const session = SessionManager.inMemory();
		const original = " hi".repeat(99_998);
		const targetId = session.appendMessage({ role: "user", content: original, timestamp: 1 });
		const { assistant: originalReceipt } = await request(session, 99_998);
		session.appendMessage(originalReceipt);

		session.appendContextEdit(targetId, { content: "Short." });
		session.appendMessage({ role: "user", content: "Next.", timestamp: originalReceipt.timestamp });
		const { assistant: shortReceipt, payload } = await request(session, 10);
		expect(payload.max_completion_tokens).toBe(32_000);
		session.appendMessage(shortReceipt);

		session.appendContextEdit(targetId, { content: original });
		session.appendMessage({ role: "user", content: "Next.", timestamp: shortReceipt.timestamp });
		// The original receipt is valid again; the newer one was measured with "Short.".
		expect((await request(session, 100_012)).payload.max_completion_tokens).toBe(23_898);
	});

	it("keeps the receipt when a custom message edit makes no replay change", async () => {
		const session = SessionManager.inMemory();
		const text = "底".repeat(126_998);
		const targetId = session.appendCustomMessageEntry("note", text, false);
		const { assistant } = await request(session, 126_998);
		const replyId = session.appendMessage(assistant);
		const next = { role: "user" as const, content: "Next.", timestamp: assistant.timestamp };
		session.appendMessage(next);
		const before = await request(session, 127_001);
		expect(before.payload.max_completion_tokens).toBe(1);

		session.branch(replyId);
		session.appendContextEdit(targetId, { content: [{ type: "text", text }] });
		session.appendMessage(next);
		expect((await request(session, 127_001)).payload).toEqual(before.payload);
	});

	it("keeps invalidation when projected replies are appended to a new journal and reopened", async () => {
		const session = SessionManager.inMemory();
		const targetId = session.appendMessage({ role: "user", content: "底".repeat(126_998), timestamp: 1 });
		const { assistant } = await request(session, 126_998);
		session.appendMessage(assistant);
		session.appendContextEdit(targetId, { content: "Short." });
		session.appendMessage({ role: "user", content: "Next.", timestamp: assistant.timestamp });

		const dir = mkdtempSync(join(tmpdir(), "context-usage-"));
		try {
			const copy = SessionManager.create(dir, dir, { agentDir: dir });
			for (const message of convertToLlm(session.buildSessionProjection().messages)) {
				copy.appendMessage(message);
			}
			const file = copy.getSessionFile();
			if (file === undefined) {
				throw new Error("Expected copied journal");
			}
			const reopened = SessionManager.open(file, dir, dir, { agentDir: dir });
			expect((await request(reopened, 10)).payload.max_completion_tokens).toBe(32_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects a retained pre-compaction receipt but trusts a later one in the same millisecond", async () => {
		const timestamp = Date.now();
		vi.setSystemTime(timestamp);
		try {
			const session = SessionManager.inMemory();
			session.appendMessage({ role: "user", content: "底".repeat(27_000), timestamp });
			const retained = session.appendMessage({ role: "user", content: "底".repeat(99_998), timestamp });
			const { assistant: prior } = await request(session, 126_998);
			session.appendMessage(prior);
			session.appendCompaction("A short summary.", retained, prior.usage.totalTokens);
			session.appendMessage({ role: "user", content: "Next.", timestamp });

			const { assistant: fresh, payload } = await request(session, 99_998);
			expect(fresh.timestamp).toBe(prior.timestamp);
			expect(payload.max_completion_tokens).toBe(32_000);
			session.appendMessage(fresh);
			session.appendMessage({ role: "user", content: "Next.", timestamp });
			expect((await request(session, 100_012)).payload.max_completion_tokens).toBe(23_902);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("provider output cap after tool visibility changes", () => {
	it.each(["on", "only"] as const)("prices the resolved Codemode transcript after resuming mode %s", async (mode) => {
		const dir = mkdtempSync(join(tmpdir(), "codemode-receipt-"));
		const target = { ...model, maxTokens: 8192, contextWindow: 20_000 };
		const send = async (manager: SessionManager, requestMode: "on" | "only", prompt: string) => {
			const harness = await createHarness({
				sessionManager: manager,
				initialActiveToolNames: ["codemode", "read", "write", "edit", "bash", "grep", "ls", "find"],
				settings: { codemode: { mode: requestMode }, compaction: { enabled: false } },
				extensionFactories: [createCodemodeExtension()],
			});
			try {
				harness.session.agent.state.model = target;
				await harness.authStorage.modify(target.provider, async () => ({
					type: "api_key",
					key: "offline-test-key",
				}));
				await harness.session.bindExtensions({});
				let result:
					| { payload: Payload; rawCap: number; resolvedCap: number; stableCap: number; stale: boolean }
					| undefined;
				harness.session.agent.streamFunction = (_target, context, options) =>
					streamSimple(target, context, {
						...options,
						fetch: async (_input, init) => {
							const payload = parseRequest(init?.body);
							const resolved = resolveTranscript(context, false);
							const receipt = context.messages.findLastIndex((message) => message.role === "assistant");
							const stableMessages = context.messages.map((message, index) => {
								if (index > receipt && message.role === "system") {
									const { toolsAdded: _added, toolsRemoved: _removed, ...system } = message;
									return system;
								}
								return message;
							});
							result = {
								payload,
								rawCap: clampMaxTokensToContext(target, context, target.maxTokens),
								resolvedCap: clampMaxTokensToContext(target, resolved, target.maxTokens),
								stableCap: clampMaxTokensToContext(
									target,
									{ ...context, messages: stableMessages },
									target.maxTokens,
								),
								stale: context.messages.some(
									(message) => message.role === "assistant" && message.contextUsage === "stale-prefix",
								),
							};
							return completionResponse(Math.ceil(JSON.stringify(payload.messages).length / 4));
						},
					});
				await harness.session.prompt(prompt);
				expect(harness.session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
				if (result === undefined) {
					throw new Error("Expected request");
				}
				return result;
			} finally {
				harness.cleanup();
			}
		};
		try {
			const manager = SessionManager.create(dir, dir, { agentDir: dir });
			const first = await send(manager, mode, " cat".repeat(5900));
			const file = manager.getSessionFile();
			const receipt = manager.getLeafId();
			if (file === undefined || receipt === null) {
				throw new Error("Expected persisted receipt");
			}
			const stable = SessionManager.open(file, dir, dir, { agentDir: dir });
			const unchanged = await send(stable, mode, "Continue.");
			expect(unchanged.stale).toBe(false);
			// Resuming redeclares the tools in the journal; the wire still sends the same list once.
			expect(first.payload.tools).toBeDefined();
			expect(unchanged.payload.tools).toEqual(first.payload.tools);
			expect(unchanged.stableCap).toBeGreaterThan(unchanged.rawCap);
			expect(unchanged.payload.max_completion_tokens).toBe(unchanged.stableCap);
			const reopened = SessionManager.open(file, dir, dir, { agentDir: dir });
			reopened.branch(receipt);
			const changed = await send(reopened, mode === "on" ? "only" : "on", "Continue.");
			expect(changed.stale).toBe(true);
			expect(changed.resolvedCap).toBeGreaterThan(1);
			expect(changed.resolvedCap).not.toBe(changed.rawCap);
			expect(changed.payload.max_completion_tokens).toBe(changed.resolvedCap);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
