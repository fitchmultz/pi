import { describe, expect, it } from "vitest";
import { getMidConvoToolSupport } from "../src/models.ts";
import type { AnyModel, ImageModel } from "../src/types.ts";
import { testModel } from "./models-runtime-fixtures.ts";

const model = testModel("test", "model");
const image: ImageModel<"openrouter-images"> = {
	type: "image",
	id: model.id,
	name: model.name,
	api: "openrouter-images",
	provider: model.provider,
	baseUrl: model.baseUrl,
	input: ["text"],
	output: ["image"],
	cost: model.cost,
};
const system = { supportsMidConvoSystemMessages: true };
const toolChanges = { supportsMidConvoToolChanges: true };
const toolAdditions = { supportsMidConvoToolAdditions: true };
const responsesChanges = { ...system, supportsAdditionalTools: true };

describe("mid-conversation tool support", () => {
	it.each<{
		name: string;
		model: AnyModel | undefined;
		expected: ReturnType<typeof getMidConvoToolSupport>;
	}>([
		{ name: "no model", model: undefined, expected: "none" },
		{ name: "an image model", model: image, expected: "none" },
		{ name: "Google Generate Content", model: { ...model, api: "google-generative-ai" }, expected: "none" },
		{ name: "Vertex", model: { ...model, api: "google-vertex" }, expected: "none" },
		{ name: "Bedrock", model: { ...model, api: "bedrock-converse-stream" }, expected: "none" },
		{
			name: "Anthropic with system and tool changes",
			model: { ...model, api: "anthropic-messages", compat: { ...system, ...toolChanges } },
			expected: "changes",
		},
		{
			name: "Anthropic without system changes",
			model: { ...model, api: "anthropic-messages", compat: toolChanges },
			expected: "none",
		},
		{
			name: "Responses with additional tools and system changes",
			model: { ...model, api: "openai-responses", compat: responsesChanges },
			expected: "changes",
		},
		{
			name: "Responses with tool search",
			model: { ...model, api: "openai-responses", compat: { supportsToolSearch: true } },
			expected: "additions",
		},
		{
			name: "Completions with tool additions",
			model: { ...model, api: "openai-completions", compat: { ...system, ...toolAdditions } },
			expected: "additions",
		},
		{
			name: "Completions with tool changes",
			model: { ...model, api: "openai-completions", compat: { ...system, ...toolChanges } },
			expected: "changes",
		},
	])("reports $expected for $name", ({ model: candidate, expected }) => {
		expect(getMidConvoToolSupport(candidate)).toBe(expected);
	});

	it("uses an adapter's resolved flags even when the model has none", () => {
		expect(getMidConvoToolSupport({ ...model, api: "openai-completions" }, { ...system, ...toolAdditions })).toBe(
			"additions",
		);
	});

	it.each([
		{ name: "empty", compat: {}, expected: "changes" },
		{ name: "partial", compat: { supportsAdditionalTools: true }, expected: "changes" },
		{ name: "explicit false", compat: { supportsAdditionalTools: false }, expected: "none" },
	])("merges a $name compat override", ({ compat, expected }) => {
		expect(getMidConvoToolSupport({ ...model, api: "openai-responses", compat: responsesChanges }, compat)).toBe(
			expected,
		);
	});
});
