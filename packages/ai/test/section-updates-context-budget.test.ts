import { expect, it } from "vitest";
import { streamSimple as anthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as responses } from "../src/api/openai-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, StreamFunction } from "../src/types.ts";
import { renderSystemMessageUpdate } from "../src/utils/text.ts";
import { getAddedBulletOffsets, normalizeContext } from "../src/utils/transcript.ts";

const base = `# Tools\n${Array.from({ length: 800 }, (_, i) => `- tool${i}: ${"x".repeat(40)}\n`).join("")}`;
const tool = (name: string) => ({
	name,
	description: "tool",
	parameters: { type: "object", properties: {}, additionalProperties: false },
});

function sectionUpdate(current: string, next: string, timestamp: number) {
	const offsets = getAddedBulletOffsets(current, next);
	if (!offsets) {
		throw new Error("Expected an added bullet");
	}
	return {
		role: "system",
		content: "",
		sections: { tools: next },
		sectionAdditions: { tools: offsets },
		timestamp,
	} satisfies Message;
}

function history(model: Model<Api>, updates: number) {
	let current = base;
	const messages: Message[] = [
		{ role: "system", content: "", sections: { tools: base }, toolsAdded: [tool("initial_tool")], timestamp: 1 },
	];
	for (let i = 0; i < updates; i++) {
		const next = `${current}- extra${i}: ${"y".repeat(40)}\n`;
		messages.push({ ...sectionUpdate(current, next, i + 2), toolsAdded: [tool(`load${i}`)] });
		current = next;
	}
	const reply: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "Done." }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 6500,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 6502,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: updates + 3,
	};
	messages.push({ role: "user", content: "continue", timestamp: updates + 2 }, reply);
	const update = sectionUpdate(current, `${current}- final: z\n`, updates + 4);
	const next = { role: "user", content: "next", timestamp: updates + 5 } satisfies Message;
	return { messages, update, next };
}

async function capture<TApi extends Api>(
	stream: StreamFunction<TApi, SimpleStreamOptions>,
	model: Model<TApi>,
	messages: Message[],
) {
	let payload: unknown;
	const reply = await stream(model, normalizeContext({ messages }), {
		apiKey: "offline-test-key",
		cacheRetention: "none",
		transport: "sse",
		onPayload: (request) => {
			payload = request;
			throw new Error("Captured before dispatch");
		},
		fetch: async () => {
			throw new Error("Unexpected network request");
		},
	}).result();
	expect(payload, reply.errorMessage).toBeDefined();
	return payload;
}

it("prices inline Responses section additions on both request replay and a measured suffix", async () => {
	const model = getBuiltinModel("cloudflare-ai-gateway", "gpt-5.4-mini");
	const { messages, update, next } = history(model, 20);
	const withTool = { ...update, toolsAdded: [tool("new_tool")] };
	const replay = [...messages, withTool, next];
	const body = await capture(responses, model, replay);
	const literal = [replay[0]];
	for (const message of replay.slice(1)) {
		if (message.role === "system") {
			const { sections: _sections, sectionAdditions: _additions, ...rest } = message;
			literal.push({ ...rest, content: renderSystemMessageUpdate(message) });
		} else {
			literal.push(message);
		}
	}
	const emittedUpdate = 'Added to system prompt section "tools":\n\n- final: z';
	expect(body).toHaveProperty(
		"input",
		expect.arrayContaining([
			expect.objectContaining({ content: base }),
			expect.objectContaining({ content: emittedUpdate }),
		]),
	);
	expect(body).toHaveProperty("tools", expect.arrayContaining([expect.objectContaining({ name: "new_tool" })]));
	expect(body).toEqual(await capture(responses, model, literal));

	const measured = await capture(responses, model, [...messages, update, next]);
	// Keep the 6,502-token receipt, price the 15-token update and two-token user message, and reserve 4,096.
	expect(measured).toHaveProperty("max_output_tokens", 117_385);
});

it("does not discount missing section bases or sections folded into the leading Responses prompt", async () => {
	const model = getBuiltinModel("cloudflare-ai-gateway", "gpt-5.4-mini");
	const { update, next } = history(model, 1);
	const user = { role: "user", content: "continue", timestamp: 1 } satisfies Message;
	const missing = await capture(responses, model, [user, update, next]);
	const fullUpdate = `Updated system prompt section "tools":\n\n${update.sections.tools}`;
	expect(missing).toEqual(
		await capture(responses, model, [
			user,
			{ role: "system", content: fullUpdate, timestamp: update.timestamp },
			next,
		]),
	);
	expect(missing).toHaveProperty("input", expect.arrayContaining([expect.objectContaining({ content: fullUpdate })]));

	const collapsed = { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: false } };
	const initial = { role: "system", content: "", sections: { tools: base }, timestamp: 0 } satisfies Message;
	const body = await capture(responses, collapsed, [initial, user, update, next]);
	expect(body).toEqual(
		await capture(responses, collapsed, [
			{ role: "system", content: update.sections.tools, timestamp: 0 },
			user,
			next,
		]),
	);
	expect(body).toHaveProperty(
		"input",
		expect.arrayContaining([expect.objectContaining({ content: update.sections.tools })]),
	);
});

it("does not exhaust an Anthropic context by charging complete historical section replacements", async () => {
	const model = getBuiltinModel("opencode", "claude-sonnet-5-5");
	const { messages, update, next } = history(model, 90);
	const body = await capture(anthropic, model, [...messages, { ...update, toolsAdded: [tool("new_tool")] }, next]);
	expect(body).toHaveProperty("system", [{ type: "text", text: base }]);
	expect(body).toHaveProperty(
		"messages",
		expect.arrayContaining([
			{ role: "system", content: [{ type: "text", text: 'Added to system prompt section "tools":\n\n- final: z' }] },
		]),
	);
	expect(body).toHaveProperty("tools", expect.arrayContaining([expect.objectContaining({ name: "new_tool" })]));
	expect(body).toHaveProperty("max_tokens", model.maxTokens);
});
