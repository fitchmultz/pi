import { describe, expect, it } from "vitest";
import { convertResponsesMessages } from "../src/api/openai-responses-shared.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type { AssistantMessage, ToolResultMessage, Usage } from "../src/types.ts";

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function toolResult(toolCallId: string, toolName: string, content: ToolResultMessage["content"]): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content,
		isError: false,
		timestamp: Date.now(),
	};
}

describe("OpenAI Responses tool call replay", () => {
	const model = getModel("openai-codex", "gpt-6.2-sol");
	function replay(content: ToolResultMessage["content"], target = model) {
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "calc.py" } },
				{ type: "toolCall", id: "call_2|ctc_2", name: "codemode", arguments: { code: "text(1)" } },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		const context = normalizeContext({
			messages: [
				{ role: "user", content: "Use the tools.", timestamp: Date.now() },
				assistant,
				toolResult("call_1|fc_1", "read", content),
				toolResult("call_2|ctc_2", "codemode", content),
			],
		});

		return convertResponsesMessages(target, context, new Set(["openai-codex"]), {
			grammarToolInputProperties: new Map([["codemode", "code"]]),
		});
	}

	// #12367: OpenAI returns tool calls with status "completed". Replaying them without it changes the input
	// before later reasoning items, which GPT-6.2 then drops as prefix_mismatch once a Codex WebSocket
	// continuation ends and the full input is sent again.
	it("replays function and custom tool calls with the status the API returned", () => {
		const input = replay([{ type: "text", text: "ok" }]);
		expect(input).toContainEqual({
			type: "function_call",
			id: "fc_1",
			call_id: "call_1",
			name: "read",
			arguments: '{"path":"calc.py"}',
			status: "completed",
		});
		expect(input).toContainEqual({
			type: "custom_tool_call",
			id: "ctc_2",
			call_id: "call_2",
			name: "codemode",
			input: "text(1)",
			status: "completed",
		});
	});

	const first = { type: "image", mimeType: "image/png", data: "YQ==" } as const;
	const second = { type: "image", mimeType: "image/jpeg", data: "Yg==" } as const;
	const firstImage = { type: "input_image", detail: "auto", image_url: "data:image/png;base64,YQ==" };
	const secondImage = { type: "input_image", detail: "auto", image_url: "data:image/jpeg;base64,Yg==" };

	// PIF-360: the caption and the image it describes must stay together on full replay.
	it.each(["function_call_output", "custom_tool_call_output"] as const)("keeps captions in place in %s", (type) => {
		const input = replay([
			{ type: "text", text: "Preview" },
			{ type: "text", text: "Before" },
			first,
			{ type: "text", text: "After\ud800" },
			second,
			{ type: "text", text: "\udc00Done 🐈" },
		]);
		expect(input.find((item) => item.type === type)).toMatchObject({
			output: [
				{ type: "input_text", text: "Preview\nBefore" },
				firstImage,
				{ type: "input_text", text: "After" },
				secondImage,
				{ type: "input_text", text: "Done 🐈" },
			],
		});
	});

	it("omits blank text runs around images, including after Unicode sanitization", () => {
		const input = replay([first, { type: "text", text: "\n\t" }, second, { type: "text", text: "\ud800" }]);
		expect(input.at(-1)).toMatchObject({ output: [firstImage, secondImage] });
	});

	it("keeps text-only results as newline-joined strings and consecutive images as separate blocks", () => {
		const input = replay([
			{ type: "text", text: "A" },
			{ type: "text", text: "B" },
		]);
		expect(input.at(-1)).toMatchObject({ output: "A\nB" });
		expect(replay([{ type: "text", text: "\ud800" }]).at(-1)).toMatchObject({ output: "(no tool output)" });
		expect(replay([first, second]).at(-1)).toMatchObject({ output: [firstImage, secondImage] });
	});

	it("keeps the string output and inline omission notice when the model cannot see images", () => {
		const input = replay([{ type: "text", text: "Before" }, first, { type: "text", text: "After" }], {
			...model,
			input: ["text"],
		});
		expect(input.at(-1)).toMatchObject({
			output: "Before\n(tool image omitted: model does not support images)\nAfter",
		});
	});
});
