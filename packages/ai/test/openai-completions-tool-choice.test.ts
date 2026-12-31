import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { isRecord } from "../src/api/json-request.ts";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { normalizeContext } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Tool } from "../src/types.ts";
import {
	captureRequest,
	captureSimpleRequest,
	localCompletionsModel,
	openAICompletionsModel,
	userContext,
} from "./openai-completions-fixtures.ts";

const ping: Tool = {
	name: "ping",
	description: "Ping tool",
	parameters: Type.Object({ required: Type.String(), optional: Type.Optional(Type.String()) }),
	constrainedSampling: { type: "json_schema", strict: "prefer" },
};
const withTool = { ...userContext, tools: [ping] };
const expectedPing = { type: "function", function: { name: "ping" } };

describe("openai-completions tool choice", () => {
	it("forwards the simple tool choice alongside the declared tools", async () => {
		const payload = await captureSimpleRequest(openAICompletionsModel, { toolChoice: "auto" }, withTool);

		expect(payload).toMatchObject({ tool_choice: "auto", tools: [expectedPing] });
	});

	it("forwards none without adding a tools field", async () => {
		const payload = await captureSimpleRequest(openAICompletionsModel, { toolChoice: "none" });

		expect(payload).toHaveProperty("tool_choice", "none");
		expect(payload).not.toHaveProperty("tools");
	});

	it("forwards the provider-specific required choice", async () => {
		const context = normalizeContext(withTool);
		const payload = await captureRequest((fetch) =>
			streamOpenAICompletions(openAICompletionsModel, context, { apiKey: "test", fetch, toolChoice: "required" }),
		);

		expect(payload).toMatchObject({ tool_choice: "required", tools: [expectedPing] });
	});
});

describe("openai-completions tool schema", () => {
	it.each([
		// #9816: OpenAI-compatible endpoints must opt in to strict tools.
		{ name: "unconfigured endpoint", model: localCompletionsModel, strict: undefined },
		{ name: "Groq", model: getBuiltinModel("groq", "openai/gpt-oss-20b"), strict: false },
		{ name: "DeepSeek", model: getBuiltinModel("deepseek", "deepseek-v4-pro"), strict: true },
	])("respects strict-schema support on $name", async ({ model, strict }) => {
		expect(model.compat?.supportsStrictMode).toBe(strict);
		const payload = await captureSimpleRequest(model, {}, withTool);
		const usesStrictSchema = strict === true;
		const tools = payload.tools;
		const firstTool: unknown = Array.isArray(tools) ? tools[0] : undefined;
		const definition = isRecord(firstTool) ? firstTool.function : undefined;

		expect(payload).toMatchObject({ tools: [expectedPing] });
		expect(definition).toMatchObject({
			parameters: { required: usesStrictSchema ? ["required", "optional"] : ["required"] },
		});
		expect(isRecord(definition) ? definition.strict : undefined).toBe(usesStrictSchema ? true : undefined);
	});
});

describe("Z.AI tool streaming", () => {
	const model = getBuiltinModel("zai-coding-cn", "glm-5.4");

	it.each(["glm-5.3", "glm-5.3-flash", "glm-5.4"] as const)("enables tool streaming for %s in the catalog", (id) => {
		expect(getBuiltinModel("zai-coding-cn", id).compat?.zaiToolStream).toBe(true);
	});

	it.each([
		{ name: "advertised tools", model, context: withTool, enabled: true },
		{ name: "no tools", model, context: userContext, enabled: false },
		{
			name: "explicit opt-out",
			model: { ...model, compat: { ...model.compat, zaiToolStream: false } },
			context: withTool,
			enabled: false,
		},
	])("sends tool_stream only when supported and needed: $name", async ({ model: target, context, enabled }) => {
		const payload = await captureSimpleRequest(target, {}, context);

		expect(payload.tool_stream).toBe(enabled ? true : undefined);
	});
});
