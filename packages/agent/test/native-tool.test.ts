import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { Agent } from "../src/agent.ts";
import type { AgentTool } from "../src/types.ts";

it("schedules native calls by their own tool and keeps ordinary calls on the declared tool", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const trace: string[] = [];
	const declared = {
		name: "lookup",
		label: "Lookup",
		description: "Declared lookup",
		parameters: obj({}),
		async execute() {
			trace.push("function");
			return { content: [], details: undefined };
		},
	} satisfies AgentTool;
	const parameters = obj({ key: str() });
	const native: AgentTool<typeof parameters> = {
		...declared,
		description: "Native lookup",
		parameters,
		executionMode: "sequential",
		async execute(_id, { key }) {
			trace.push(`native ${key}`);
			return { content: [], details: undefined };
		},
	};
	const agent = new Agent({
		initialState: { model: faux.getModel(), tools: [declared] },
		streamFn: (model, context, options) => models.streamSimple(model, context, options),
		resolveNativeTool: (call) => (call.thoughtSignature === "native" ? native : undefined),
		beforeToolCall: async ({ toolCall }) => {
			trace.push(`before ${toolCall.id}`);
			return toolCall.id === "blocked" ? { block: true } : undefined;
		},
		afterToolCall: async ({ toolCall }) => {
			trace.push(`after ${toolCall.id}`);
			return undefined;
		},
	});
	const signed = { ...fauxToolCall("lookup", { key: "a" }, { id: "signed" }), thoughtSignature: "native" };
	faux.setResponses([
		fauxAssistantMessage(
			[
				signed,
				fauxToolCall("lookup", {}, { id: "plain" }),
				{ ...signed, id: "invalid", arguments: {} },
				{ ...signed, id: "blocked" },
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	await agent.prompt("lookup");
	expect(trace).toEqual([
		"before signed",
		"native a",
		"after signed",
		"before plain",
		"function",
		"after plain",
		"before blocked",
	]);
	expect(getCurrentTools(agent.state.messages)).toMatchObject([{ description: "Declared lookup" }]);
	expect(
		agent.state.messages.filter((message) => message.role === "toolResult").map((result) => result.isError),
	).toEqual([false, false, true, true]);
});
