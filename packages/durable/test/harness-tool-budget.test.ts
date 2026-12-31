import assert from "node:assert/strict";
import { createModels, toToolDeclaration } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { estimateTextTokens, withoutContextUsageAnchor } from "@earendil-works/pi-ai/utils/estimate";
import {
	CompactionTask,
	createRegistry,
	defineTool,
	estimateContext,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { addHooks, addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";

const ORIGINAL = "original-tool-description";
const TEMPORARY = "temporary-tool-description";
const MEASURED_INPUT = 29_000;
const UPDATED_INPUT = 30_000;
const THRESHOLD = 36_000;
const RESERVE = 4_000;

function lookup(description: string) {
	return defineTool({
		name: "lookup",
		description,
		parameters: obj({}),
		execute: async () => ({ output: [{ type: "text", text: "Result" }] }),
	});
}

function mistralResponse(model: string, input: number): Response {
	const frame = {
		id: "receipt",
		model,
		choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
		usage: { prompt_tokens: input, completion_tokens: 1, total_tokens: input + 1 },
	};
	return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

function anthropicResponse(model: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "receipt",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: MEASURED_INPUT, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "OK" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

it.each([
	{ provider: "mistral", modelId: "mistral-medium-latest", inline: false, update: "failed" },
	{ provider: "mistral", modelId: "mistral-medium-latest", inline: false, update: "successful" },
	{ provider: "anthropic", modelId: "claude-opus-4-6", inline: true, update: "failed" },
] as const)(
	"budgets restored tools after a $update update on $provider",
	async ({ provider, modelId, inline, update }) => {
		const models = createModels({
			credentials: {
				read: async (name) => (name === provider ? { type: "api_key", key: "test-key" } : undefined),
				list: async () => [],
				modify: async (_name, change) => change(undefined),
				delete: async () => undefined,
			},
		});
		models.setProvider(inline ? anthropicProvider() : mistralProvider());
		const model = models.getModel(provider, modelId);
		assert(model);
		Object.assign(model, {
			baseUrl: "https://durable-tool-budget.invalid",
			contextWindow: THRESHOLD + RESERVE,
			maxTokens: RESERVE,
			...(inline && { compat: { supportsMidConvoToolChanges: true, supportsMidConvoSystemMessages: true } }),
		});
		const requests: string[] = [];
		const fetch: typeof globalThis.fetch = async (input, init) => {
			requests.push(await new Request(input, init).text());
			const updating = requests.length === 2;
			if (updating && update === "failed") {
				return new Response('{"error":{"message":"Rejected tool update"}}', {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}
			return inline
				? anthropicResponse(modelId)
				: mistralResponse(modelId, updating ? UPDATED_INPUT : MEASURED_INPUT);
		};
		const registry = createRegistry();
		let compactions = 0;
		addHooks(registry, CompactionTask, {
			beforeCompact: () => {
				compactions++;
				return { kind: "decline" };
			},
		});
		const original = lookup(ORIGINAL.padEnd(80_000, "x"));
		const temporary = lookup(TEMPORARY.padEnd(16_000, "x"));
		let installed = addTool(registry, original);
		const harness = await Harness.open(
			new MemoryStorage(),
			{
				models,
				registry,
				settings: {
					stream: { fetch, cacheRetention: "none", maxRetries: 0 },
					retry: { enabled: false },
					compaction: { enabled: true, reserveTokens: RESERVE, keepRecentTokens: 1_000, backgroundTokens: 0 },
				},
			},
			context,
		);
		try {
			const root = await harness.root(context, { agent: { model: { provider, modelId } } });
			await root.configure({ tools: [original] }, context);
			const firstInput = update === "successful" ? "cat ".repeat(13_500) : "First request";
			const first = await root.submit({ type: "input", content: firstInput }, context);
			expect((await first.wait(context)).status).toBe("done");
			installed.dispose();
			installed = addTool(registry, temporary);
			await root.configure({ tools: [temporary] }, context);
			const change = "Update the tool";
			const changed = await root.submit({ type: "input", content: change }, context);
			expect(await changed.wait(context)).toMatchObject(
				update === "failed" ? { status: "unanswered", reason: "model_error" } : { status: "done" },
			);
			installed.dispose();
			addTool(registry, original);
			await root.configure({ tools: [original] }, context);
			const view = await root.context(context);
			const planned = {
				role: "system" as const,
				content: "",
				toolsAdded: [toToolDeclaration(original)],
				timestamp: 0,
			};
			const estimated = estimateContext(view, [planned], model);
			const estimateWithoutReceipts = (exclude: (input: number) => boolean) =>
				estimateContext(
					{
						...view,
						messages: view.messages.map((message) =>
							message.role === "assistant" && exclude(message.usage.input)
								? withoutContextUsageAnchor(message)
								: message,
						),
					},
					[planned],
					model,
				);
			const earlierReceipt = estimateWithoutReceipts((input) => input === UPDATED_INPUT);
			const fresh = estimateWithoutReceipts(() => true);
			const restored = await root.submit({ type: "input", content: "Use the original tool again" }, context);
			expect((await restored.wait(context)).status).toBe("done");
			expect(requests).toHaveLength(3);
			expect(requests[0]).toContain(ORIGINAL);
			expect(requests[1]).toContain(TEMPORARY);
			expect(requests[2]).toContain(ORIGINAL);
			expect(requests[2]?.includes(TEMPORARY)).toBe(inline);
			expect(requests[2]?.includes("tool_addition")).toBe(inline);
			const suffix = estimateTextTokens(change) + (update === "successful" ? estimateTextTokens("OK") : 0);
			const stable = MEASURED_INPUT + 1 + suffix;
			const declarationEstimate = (tool: ReturnType<typeof lookup>) =>
				estimateTextTokens(JSON.stringify([toToolDeclaration(tool)]));
			const firstReceiptEstimate =
				declarationEstimate(original) + estimateTextTokens(firstInput) + estimateTextTokens("OK");
			const inlineHistory = inline ? declarationEstimate(original) + declarationEstimate(temporary) : 0;
			expect({ compactions, estimated, earlierReceipt, fresh }).toEqual({
				compactions: inline ? 1 : 0,
				estimated: stable + inlineHistory,
				earlierReceipt: stable + inlineHistory,
				fresh: firstReceiptEstimate + suffix + inlineHistory,
			});
		} finally {
			await harness.close(context);
		}
	},
);
