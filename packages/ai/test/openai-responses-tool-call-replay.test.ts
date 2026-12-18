import { describe, expect, it } from "vitest";
import {
	OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
	prepareResponsesPrompt,
	recordSignedToolOutputs,
} from "../src/api/openai-responses-shared.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type { Api, AssistantMessage, Model, ToolResultMessage, Usage } from "../src/types.ts";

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
	function prepare(content: ToolResultMessage["content"], target: Model<Api> = model, ...replies: AssistantMessage[]) {
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "calc.py" } },
				{ type: "toolCall", id: "call_2|ctc_2", name: "codemode", arguments: { code: "text(1)" } },
			],
			api: target.api,
			provider: target.provider,
			model: target.id,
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
				...replies,
			],
		});

		return prepareResponsesPrompt(target, context, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS, {
			grammarToolInputProperties: new Map([["codemode", "code"]]),
		});
	}

	function replay(...args: Parameters<typeof prepare>) {
		return prepare(...args).input;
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

	function sign(content: ToolResultMessage["content"], target: Model<Api> = model): AssistantMessage {
		const thinkingSignature = JSON.stringify({
			type: "reasoning",
			id: "rs_example",
			summary: [],
			encrypted_content: "signed",
		});
		const reply: AssistantMessage = {
			role: "assistant",
			api: target.api,
			model: target.id,
			provider: target.provider,
			usage,
			stopReason: "stop",
			timestamp: Date.now(),
			content: [{ type: "thinking", thinking: "", thinkingSignature }],
		};
		recordSignedToolOutputs(reply, prepare(content, target).interleavedToolOutputs);
		return reply;
	}

	it("replays the layout that signed each prefix, even when independent histories reuse call IDs", () => {
		const caption = { type: "text", text: "After" } as const;
		const mixed = [first, caption, second];
		const ordered = replay(mixed);
		const grouped = replay([caption, first, second]);
		const prior = sign([caption, first, second]);
		const current = sign(mixed);
		expect(prior.openaiResponsesReplay).toBeUndefined();
		expect(replay(mixed, model, prior).slice(0, grouped.length)).toEqual(grouped);
		expect(replay(mixed, model, current).slice(0, ordered.length)).toEqual(ordered);
		expect(replay(mixed, model, prior, current).slice(0, grouped.length)).toEqual(grouped);
		expect(replay(mixed, model, { ...prior, model: "other" })).toEqual(ordered);
		expect(replay(mixed, model, { ...prior, content: [] })).toEqual(ordered);
		expect(prepare(mixed, model, current).interleavedToolOutputs).toBeUndefined();
		const edited = [first, { ...caption, text: "Edited" }, second];
		expect(replay(edited, model, current).slice(0, ordered.length)).toEqual(replay(edited));
	});

	it("PIF-405: replays signed audio, captions and images in both tool output types", () => {
		const astra = getModel("openai-codex", "gpt-6.3-astra");
		const mixed: ToolResultMessage["content"] = [
			{ type: "audio", mimeType: "audio/x-wav", data: "Yw==" },
			{ type: "text", text: "Waveform" },
			first,
			{ type: "audio", mimeType: "audio/ogg", data: "ZA==" },
		];
		const initial = replay(mixed, astra);
		for (const type of ["function_call_output", "custom_tool_call_output"]) {
			expect(initial.find((item) => item.type === type)).toMatchObject({
				output: [
					{ type: "input_audio", audio_url: "data:audio/wav;base64,Yw==" },
					{ type: "input_text", text: "Waveform" },
					firstImage,
					{ type: "input_audio", audio_url: "data:audio/ogg;base64,ZA==" },
				],
			});
		}
		const reply = sign(mixed, astra);
		expect(reply.openaiResponsesReplay?.interleavedToolOutputs).toEqual(["call_1|fc_1", "call_2|ctc_2"]);
		expect(replay(mixed, astra, reply).slice(0, initial.length)).toEqual(initial);
	});

	it("PIF-409: preserves documents in signed function and custom tool output without extra user turns", () => {
		const astra = getModel("openai", "gpt-6.3-astra");
		const mimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
		const mixed: ToolResultMessage["content"] = [
			{ type: "document", filename: "C:\\private\\news.docx", mimeType, data: "UEs=" },
			{ type: "text", text: "Preview" },
			first,
		];
		const initial = replay(mixed, astra);
		expect(initial.filter((item) => "role" in item && item.role === "user")).toHaveLength(1);
		for (const type of ["function_call_output", "custom_tool_call_output"]) {
			expect(initial.find((item) => item.type === type)).toMatchObject({
				output: [
					{ type: "input_file", filename: "news.docx", file_data: `data:${mimeType};base64,UEs=` },
					{ type: "input_text", text: "Preview" },
					firstImage,
				],
			});
		}
		expect(replay(mixed, astra, sign(mixed, astra)).slice(0, initial.length)).toEqual(initial);
	});

	it("keeps the signed prefix stable when filtering an empty block would change a joined caption", () => {
		const mixed = [{ type: "text" as const, text: "Before" }, first, { type: "text" as const, text: "" }];
		const initial = replay(mixed);
		expect(initial.at(-1)).toMatchObject({ output: [{ type: "input_text", text: "Before" }, firstImage] });
		expect(replay(mixed, model, sign(mixed)).slice(0, initial.length)).toEqual(initial);
	});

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
