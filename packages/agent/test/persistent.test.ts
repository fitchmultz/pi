import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { Agent } from "../src/agent.ts";

it("pauses fixed effort and consumes a deadline renewal only once across tool continuations", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: SimpleStreamOptions[] = [];
	const agent = new Agent({
		initialState: {
			model: faux.getModel(),
			thinkingLevel: "high",
			tools: [
				{
					name: "noop",
					label: "Noop",
					description: "Noop",
					parameters: obj({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
				},
			],
		},
		streamFn(model, context, options) {
			requests.push(options ?? {});
			return models.streamSimple(model, context, options);
		},
	});
	expect(agent.state.persistent).toBe(false);
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
		fauxAssistantMessage("fixed"),
	]);
	agent.setPersistent(true);
	agent.queuePersistentDeadlineRenewal();
	await agent.prompt("start");
	expect(agent.state.messages.at(-1)).toMatchObject({ persistent: true, thinkingLevel: "high" });
	agent.setPersistent(false);
	await agent.prompt("next");
	expect(requests.map((opts) => [opts.reasoning, !!opts.persistent, !!opts.renewPersistentDeadline])).toEqual([
		[undefined, true, true],
		[undefined, true, false],
		["high", false, false],
	]);
});
